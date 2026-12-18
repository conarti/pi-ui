import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import {
	AssistantMessageComponent,
	SkillInvocationMessageComponent,
	ToolExecutionComponent,
	UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import {
	Container,
	Spacer,
	sliceByColumn,
	stripTerminalSequences,
	visibleWidth,
	type Component,
	type ScrollView,
	type TUI,
} from "@earendil-works/pi-tui";
import {
	getActiveViewportGeometry,
	type ActiveViewportGeometry,
} from "../../src/shared/fullscreen-layout.ts";
import { computeOuterCanvasMargin } from "../../src/shared/host-margins.ts";
import { getActiveHostRuntime } from "../../src/shared/host-runtime.ts";
import {
	findScrollViewLayoutBox,
	getContainerChildLines,
	getFocusedHostComponent,
	getRenderedOverlayLayouts,
	isSameHostTui,
	readLayoutRoot,
	type ContainerChildLinesLayout,
	type RenderedOverlayLayout,
} from "../../src/shared/host-tui-tree.ts";
import { withPiUiConfigRenderPass } from "../../src/shared/pi-ui-config.ts";
import { isTurnComponent, isWalkableTurnContainer } from "../../src/shared/turn-session.ts";
import { isSlotOwnedByPiUi } from "../../src/features/slot-arbitration/index.ts";
import { hasRunningBackgroundCardSubscribers } from "../../src/features/subagent/background.ts";
import { getActiveComposerEditor } from "../../src/features/chrome/composer.ts";
import { parseTerminalFrame } from "./terminal-screen.ts";

export interface FrameInvariantContext {
	readonly tui: TUI;
	readonly columns: number;
	readonly rows: number;
	readonly loadDefaultExtension: boolean;
	readonly trueColor: boolean;
	readonly closedOverlayComponents: WeakSet<object>;
}

const OUTLINE_RAIL_GLYPH_RE = /^[\s▲▼─━]*$/u;

function isCellCoveredByOverlay(
	overlays: readonly RenderedOverlayLayout[],
	col: number,
	row: number,
): boolean {
	for (const ov of overlays) {
		if (
			col >= ov.col &&
			col < ov.col + ov.width &&
			row >= ov.row &&
			row < ov.row + ov.height
		) {
			return true;
		}
	}
	return false;
}

function isRowTouchedByOverlay(overlays: readonly RenderedOverlayLayout[], row: number): boolean {
	for (const ov of overlays) {
		if (row >= ov.row && row < ov.row + ov.height) {
			return true;
		}
	}
	return false;
}

function assertMarginSliceBlank(
	line: string,
	startCol: number,
	sliceWidth: number,
	overlays: readonly RenderedOverlayLayout[],
	row: number,
	zoneLabel: string,
	allowOutlineGlyphs = false,
): void {
	for (let c = startCol; c < startCol + sliceWidth; c += 1) {
		if (isCellCoveredByOverlay(overlays, c, row)) return;
	}
	const plain = stripTerminalSequences(sliceByColumn(line, startCol, sliceWidth, true));
	if (allowOutlineGlyphs && OUTLINE_RAIL_GLYPH_RE.test(plain)) {
		return;
	}
	if (plain.trim().length > 0) {
		throw new Error(
			`[FrameInvariant] ${zoneLabel} margin (x=${startCol}..${startCol + sliceWidth - 1}) polluted at row ${row}: ${JSON.stringify(plain)}`,
		);
	}
}

function assertOuterMarginCellsDefaultBg(
	snapshot: ReturnType<typeof parseTerminalFrame>,
	overlays: readonly RenderedOverlayLayout[],
	row: number,
	outerPad: number,
	columns: number,
	zoneLabel: string,
): void {
	for (let c = 0; c < outerPad; c += 1) {
		if (isCellCoveredByOverlay(overlays, c, row)) continue;
		const leftCell = snapshot.cellAt(row, c);
		if (leftCell && leftCell.bg.kind !== "default") {
			throw new Error(
				`[FrameInvariant] ${zoneLabel} background leaked into left outer margin at (${c},${row})`,
			);
		}
	}
	for (let c = columns - outerPad; c < columns; c += 1) {
		if (isCellCoveredByOverlay(overlays, c, row)) continue;
		const rightCell = snapshot.cellAt(row, c);
		if (rightCell && rightCell.bg.kind !== "default") {
			throw new Error(
				`[FrameInvariant] ${zoneLabel} background leaked into right outer margin at (${c},${row})`,
			);
		}
	}
}

function assertTranscriptViewportMargins(params: {
	readonly lines: readonly string[];
	readonly snapshot: ReturnType<typeof parseTerminalFrame>;
	readonly overlays: readonly RenderedOverlayLayout[];
	readonly boxRect: { readonly y: number; readonly height: number };
	readonly stickyRect?: { readonly y: number; readonly height: number };
	readonly rows: number;
	readonly columns: number;
	readonly outerPad: number;
}): void {
	const { lines, snapshot, overlays, boxRect, stickyRect, rows, columns, outerPad } = params;
	const imageRows = new Set<number>();
	for (const img of snapshot.images) {
		imageRows.add(img.row);
	}
	const boxStart = Math.max(0, boxRect.y);
	const boxEnd = Math.min(rows - 1, boxRect.y + boxRect.height - 1);
	const stickyStart = stickyRect ? Math.max(0, stickyRect.y) : -1;
	const stickyEnd = stickyRect ? Math.min(rows - 1, stickyRect.y + stickyRect.height - 1) : -1;

	for (let r = boxStart; r <= boxEnd; r += 1) {
		if (stickyStart !== -1 && r >= stickyStart && r <= stickyEnd) continue;
		if (imageRows.has(r)) continue;
		const line = lines[r] ?? "";
		if (line.includes("\x1b_G") || line.includes("\x1b]1337;File=")) continue;
		assertMarginSliceBlank(line, 0, outerPad, overlays, r, "Transcript left");
		assertMarginSliceBlank(line, columns - outerPad, outerPad, overlays, r, "Transcript right", true);
		assertOuterMarginCellsDefaultBg(snapshot, overlays, r, outerPad, columns, "Transcript");
	}
}

interface GroundTruthTurnSpan {
	readonly component: Component;
	readonly start: number;
	readonly end: number;
	readonly lines: readonly string[];
}

function collectGroundTruthTurnSpans(doc: Component): GroundTruthTurnSpan[] | undefined {
	if (!(doc instanceof Container)) return undefined;
	const rootLayout = getContainerChildLines(doc);
	if (!rootLayout) return undefined;
	const spans: GroundTruthTurnSpan[] = [];

	const walk = (layout: ContainerChildLinesLayout, baseRow: number): void => {
		let row = baseRow;
		for (let i = 0; i < layout.children.length; i += 1) {
			const child = layout.children[i]!;
			const part = layout.parts[i];
			const partHeight = part?.length ?? 0;
			if (partHeight <= 0 || !part) continue;
			if (isTurnComponent(child)) {
				spans.push({ component: child, start: row, end: row + partHeight, lines: part });
			} else if (isWalkableTurnContainer(child)) {
				const nested = getContainerChildLines(child);
				if (nested && nested.lines.length === partHeight) {
					walk(nested, row);
				}
			}
			row += partHeight;
		}
	};

	walk(rootLayout, 0);
	return spans;
}

function assertStickyTurnAlignment(params: {
	readonly tui: TUI;
	readonly scroll: ScrollView | undefined;
	readonly activeTurn: NonNullable<ActiveViewportGeometry["sticky"]>["activeTurn"];
}): void {
	const { tui, scroll, activeTurn } = params;
	if (!scroll || !activeTurn) return;
	const doc = scroll.children[0];
	if (!doc) return;
	const scrollLines = findScrollViewLayoutBox(readLayoutRoot(tui), scroll)?.scrollContentLines;
	if (!scrollLines) return;

	if (
		activeTurn.start < 0 ||
		activeTurn.end > scrollLines.length ||
		activeTurn.height !== activeTurn.end - activeTurn.start
	) {
		throw new Error(
			`[FrameInvariant] StickyPrompt activeTurn span [${activeTurn.start}..${activeTurn.end}] (height=${activeTurn.height}) is out of ScrollView bounds (0..${scrollLines.length})`,
		);
	}

	const groundTruth = collectGroundTruthTurnSpans(doc);
	if (!groundTruth || groundTruth.length === 0) return;

	const idMatch = groundTruth.find(
		(span) => String(Reflect.get(span.component, "messageId") ?? "") === activeTurn.id,
	);
	const matched =
		idMatch ??
		groundTruth.find((span) => span.start === activeTurn.start && span.end === activeTurn.end);
	if (!matched || matched.start !== activeTurn.start || matched.end !== activeTurn.end) {
		throw new Error(
			`[FrameInvariant] StickyPrompt activeTurn #${activeTurn.index} (${activeTurn.id}) span [${activeTurn.start}..${activeTurn.end}] drifted from rendered ScrollView card span ${matched ? `[${matched.start}..${matched.end}]` : "<not found>"}`,
		);
	}
	if (
		scrollLines[activeTurn.start] !== matched.lines[0] ||
		scrollLines[activeTurn.end - 1] !== matched.lines[matched.lines.length - 1]
	) {
		throw new Error(
			`[FrameInvariant] StickyPrompt activeTurn #${activeTurn.index} span [${activeTurn.start}..${activeTurn.end}] does not match rendered ScrollView document lines`,
		);
	}
}

/**
 * Гарантирует, что на каждом кадре `InteractiveHarness` переменная `PI_CODING_AGENT_DIR`
 * остаётся заданной и не указывает в реальный `~/.pi/agent` разработчика (ADR-0009).
 */
const MAX_SAMPLED_SETTLED_CHILDREN = 6;
const MAX_FULL_CHAT_RERENDER_CHILDREN = 200;

function hasMockedRenderMethod(target: unknown): boolean {
	if (typeof target !== "object" || target === null) return false;
	const renderFn: unknown = Reflect.get(target, "render");
	return typeof renderFn === "function" && Reflect.get(renderFn, "_isMockFunction") === true;
}

function isTranscriptSettled(
	runtime: NonNullable<ReturnType<typeof getActiveHostRuntime>>,
	chat: Container,
): boolean {
	if (hasMockedRenderMethod(chat)) return false;
	if (typeof runtime.ctx.isIdle === "function" && !runtime.ctx.isIdle()) {
		return false;
	}
	if (hasRunningBackgroundCardSubscribers()) {
		return false;
	}
	for (const rawChild of chat.children) {
		if (hasMockedRenderMethod(rawChild)) return false;
		if (rawChild instanceof AssistantMessageComponent) {
			if (Reflect.get(rawChild, "isStreaming") === true) return false;
		} else if (rawChild instanceof ToolExecutionComponent) {
			if (
				!Reflect.get(rawChild, "result") ||
				Reflect.get(rawChild, "isPartial") === true ||
				Reflect.get(rawChild, "argsPending") === true
			) {
				return false;
			}
		}
	}
	return true;
}

function shouldAssertDirectChildRef(child: Component): boolean {
	if (
		child instanceof Spacer ||
		child instanceof ToolExecutionComponent ||
		child instanceof UserMessageComponent ||
		child instanceof AssistantMessageComponent ||
		child instanceof SkillInvocationMessageComponent
	) {
		return true;
	}
	const ctorName = child.constructor?.name ?? "";
	if (ctorName === "ToolGroupComponent" || ctorName === "InsetHostComponent") {
		return true;
	}
	if (ctorName === "CustomEntryComponent") {
		const inner: unknown = Reflect.get(child, "customComponent");
		return (
			typeof inner === "object" &&
			inner !== null &&
			inner.constructor?.name === "ResponseMetricsRowComponent"
		);
	}
	return false;
}

function unwrapMouseRegionChild(node: Component): Component {
	if (node.constructor?.name !== "MouseRegion") return node;
	const inner: unknown = Reflect.get(node, "child");
	if (
		typeof inner === "object" &&
		inner !== null &&
		typeof Reflect.get(inner, "render") === "function"
	) {
		return inner as Component;
	}
	return node;
}

function assertSelfRenderedToolInnerCache(tool: ToolExecutionComponent, width: number): void {
	const getShell: unknown = Reflect.get(tool, "getRenderShell");
	if (typeof getShell !== "function" || Reflect.apply(getShell, tool, []) !== "self") {
		return;
	}
	const selfContainer: unknown = Reflect.get(tool, "selfRenderContainer");
	if (!(selfContainer instanceof Container)) return;
	for (const rawSub of selfContainer.children) {
		const sub = unwrapMouseRegionChild(rawSub);
		const subName = sub.constructor?.name ?? "";
		if (subName !== "DensityLiveLines") continue;
		const firstLines = sub.render(width);
		const secondLines = sub.render(width);
		if (secondLines !== firstLines) {
			throw new Error(
				`[FrameInvariant] Settled tool sub-component ${subName} (${String(Reflect.get(tool, "toolName") ?? "unknown")}) allocated a new string[] reference at width=${width} (ADR-0008)`,
			);
		}
	}
}

function collectSampleIndices(total: number): number[] {
	if (total <= MAX_SAMPLED_SETTLED_CHILDREN) {
		return Array.from({ length: total }, (_, idx) => idx);
	}
	const half = Math.floor(MAX_SAMPLED_SETTLED_CHILDREN / 2);
	const indices: number[] = [];
	for (let i = 0; i < half; i += 1) indices.push(i);
	for (let i = total - half; i < total; i += 1) indices.push(i);
	return indices;
}

/**
 * Verifies referential render idempotency (ADR-0008) on settled fullscreen transcripts:
 * re-rendering `chatContainer` and its settled children at the active viewport width without
 * intervening state changes must return the exact cached `string[]` references.
 */
export function assertSettledTranscriptReferentialCache(
	runtime: NonNullable<ReturnType<typeof getActiveHostRuntime>>,
): void {
	const chat = runtime.chatContainer;
	if (!chat || chat.children.length === 0) return;
	const layout = getContainerChildLines(chat);
	if (!layout || layout.width <= 0 || layout.children.length === 0) return;
	if (!isTranscriptSettled(runtime, chat)) return;

	const width = layout.width;
	if (chat.children.length <= MAX_FULL_CHAT_RERENDER_CHILDREN) {
		const previousLines = layout.lines;
		const reRendered = chat.render(width);
		if (reRendered !== previousLines) {
			throw new Error(
				`[FrameInvariant] Settled chatContainer.render(${width}) returned a new string[] reference instead of reusing cached childLines (ADR-0008)`,
			);
		}
	}

	const childrenToSample = getContainerChildLines(chat)?.children ?? layout.children;
	const sampleIndices = collectSampleIndices(childrenToSample.length);
	withPiUiConfigRenderPass(() => {
		for (const idx of sampleIndices) {
			const child = childrenToSample[idx]!;
			if (child instanceof ToolExecutionComponent) {
				assertSelfRenderedToolInnerCache(child, width);
			}
			if (!shouldAssertDirectChildRef(child)) continue;
			const firstPart = child.render(width);
			const secondPart = child.render(width);
			if (secondPart !== firstPart) {
				const label = child.constructor?.name || "Component";
				throw new Error(
					`[FrameInvariant] Settled transcript component ${label} at index ${idx} allocated a new string[] reference at width=${width} (ADR-0008)`,
				);
			}
		}
	});
}

export function assertIsolatedAgentDirInvariant(): void {
	const currentAgentDir = process.env.PI_CODING_AGENT_DIR?.trim();
	if (!currentAgentDir) {
		throw new Error(
			"[FrameInvariant] PI_CODING_AGENT_DIR must stay set during InteractiveHarness frames to prevent leaking config writes into ~/.pi/agent",
		);
	}
	const userAgentDir = resolve(join(homedir(), ".pi", "agent"));
	const resolvedCurrent = resolve(currentAgentDir);
	if (
		resolvedCurrent === userAgentDir ||
		resolvedCurrent.startsWith(`${userAgentDir}${sep}`)
	) {
		throw new Error(
			`[FrameInvariant] PI_CODING_AGENT_DIR points inside real user agent dir (${userAgentDir}): ${resolvedCurrent}`,
		);
	}
}

/**
 * Проверяет глобальные структурные инварианты каждого отрендеренного кадра TUI (ADR-0009):
 * 0) изоляцию `PI_CODING_AGENT_DIR` от реального `~/.pi/agent`;
 * 1) размер кадра, отсутствие горизонтального переполнения и скрытый нативный скроллбар;
 * 2) 3-строчную закреплённую шапку (`y = 0..2`: пустые отступы `0` и `2`, контент и внешние поля на `1`);
 * 3) внешние поля карточек транскрипта и `Sticky Prompt` (`x = 2 .. width - 3`, в правом поле только `Outline Rail`);
 * 4) выравнивание и поля рамки `Composer` (`╭..╮`, `│..│`, `╰..╯` строго на `x = 2 .. width - 3`);
 * 5) границы и неперекрытие `Sticky Prompt`, сплошной RGB-фон оверлеев и отсутствие фокуса на закрытом оверлее.
 */
export function assertFrameInvariants(ctx: FrameInvariantContext): void {
	assertIsolatedAgentDirInvariant();
	const { tui, columns, rows, loadDefaultExtension, trueColor, closedOverlayComponents } = ctx;

	/* Инвариант фокуса: закрытый оверлей никогда не остаётся текущим focusedComponent */
	const focused = getFocusedHostComponent(tui);
	if (focused && typeof focused === "object" && closedOverlayComponents.has(focused)) {
		throw new Error(
			"[FrameInvariant] Closed overlay component still holds TUI focus after dismissal",
		);
	}

	const tuiWithMode = tui as TUI & { mode?: string; getScreenLines?: () => string[] };
	if (tuiWithMode.mode === "regular" || typeof tuiWithMode.getScreenLines !== "function") {
		return;
	}

	const lines = tuiWithMode.getScreenLines();
	if (lines.length === 0) {
		return;
	}

	/* 1. Точная высота кадра и отсутствие горизонтального переполнения строк */
	if (lines.length !== rows) {
		throw new Error(
			`[FrameInvariant] Fullscreen frame height mismatch: expected ${rows} rows, got ${lines.length}`,
		);
	}
	for (let r = 0; r < lines.length; r += 1) {
		const w = visibleWidth(lines[r] ?? "");
		if (w > columns) {
			throw new Error(
				`[FrameInvariant] Row ${r} exceeds viewport width: visibleWidth=${w} > columns=${columns}`,
			);
		}
	}

	const runtime = getActiveHostRuntime();
	if (!loadDefaultExtension || !runtime || !isSameHostTui(runtime.tui, tui) || !runtime.isFullscreen) {
		return;
	}

	/* Скрытый нативный скроллбар хоста (ADR-0002) */
	if (runtime.scroll && runtime.scroll.scrollbar !== "hidden") {
		throw new Error(
			`[FrameInvariant] ScrollView native scrollbar must stay "hidden" in fullscreen mode, got "${runtime.scroll.scrollbar}"`,
		);
	}

	assertSettledTranscriptReferentialCache(runtime);

	const overlays = getRenderedOverlayLayouts(tui);
	const outerPad = computeOuterCanvasMargin(columns);
	const geo = getActiveViewportGeometry(tui);
	const boxRect = geo?.boxRect;
	const stickyRect = geo?.stickyRect;

	/* 2. Трёхстрочная закреплённая шапка (y = 0..2) и её симметричные внешние поля */
	if (
		rows >= 8 &&
		columns >= 24 &&
		outerPad > 0 &&
		isSlotOwnedByPiUi("header") &&
		boxRect &&
		boxRect.y === 3 &&
		!isRowTouchedByOverlay(overlays, 0) &&
		!isRowTouchedByOverlay(overlays, 1) &&
		!isRowTouchedByOverlay(overlays, 2)
	) {
		const row0Plain = stripTerminalSequences(lines[0] ?? "").trim();
		const row1 = lines[1] ?? "";
		const row1Plain = stripTerminalSequences(row1).trim();
		const row2Plain = stripTerminalSequences(lines[2] ?? "").trim();
		if (row0Plain.length > 0 && row0Plain !== "✓ Copied") {
			throw new Error(
				`[FrameInvariant] Header top spacer row (y=0) must be blank, got ${JSON.stringify(row0Plain)}`,
			);
		}
		if (row1Plain.length === 0) {
			throw new Error("[FrameInvariant] Pinned header content row (y=1) rendered blank");
		}
		assertMarginSliceBlank(row1, 0, outerPad, overlays, 1, "Header left");
		if (!row1Plain.endsWith("✓ Copied")) {
			assertMarginSliceBlank(row1, columns - outerPad, outerPad, overlays, 1, "Header right");
		}
		if (row2Plain.length > 0 && row2Plain !== "✓ Copied") {
			throw new Error(
				`[FrameInvariant] Header bottom spacer row (y=2) must be blank, got ${JSON.stringify(row2Plain)}`,
			);
		}
	}

	/* 3. Sticky Prompt geometry bounds and auto-mode non-self-overlap invariant */
	if (geo?.sticky) {
		const {
			fullHeight: fullH,
			visibleHeight: visH,
			pushOffset: push,
			mode,
			activeTurn,
		} = geo.sticky;
		if (push < 0 || push > fullH) {
			throw new Error(
				`[FrameInvariant] StickyPrompt pushOffset out of bounds: pushOffset=${push}, fullHeight=${fullH}`,
			);
		}
		if (visH < 0 || visH > fullH - push) {
			throw new Error(
				`[FrameInvariant] StickyPrompt visibleHeight out of bounds: visibleHeight=${visH}, fullHeight=${fullH}, pushOffset=${push}`,
			);
		}
		const scrollTop = runtime.scroll?.scrollTop ?? 0;
		if (
			mode === "auto" &&
			activeTurn &&
			visH > 0 &&
			activeTurn.start <= scrollTop &&
			activeTurn.end - scrollTop >= fullH
		) {
			throw new Error(
				`[FrameInvariant] StickyPrompt in auto mode overlaps its own prompt card (scrollTop=${scrollTop}, turn=[${activeTurn.start}..${activeTurn.end}], stickyHeight=${fullH})`,
			);
		}
		if (activeTurn && visH > 0) {
			assertStickyTurnAlignment({ tui, scroll: runtime.scroll, activeTurn });
		}
	}

	/* 4. Клеточная проверка карточек ScrollView, рамки Composer и фона оверлеев */
	const activeComposer = getActiveComposerEditor();
	const checkFocusedComposer =
		Boolean(activeComposer) &&
		columns >= 24 &&
		outerPad > 0 &&
		isSlotOwnedByPiUi("composer.editorSlot") &&
		overlays.length === 0 &&
		getFocusedHostComponent(tui) === activeComposer;
	const checkScrollSticky = Boolean(stickyRect && outerPad > 0 && columns >= 24);
	const checkScrollViewport = Boolean(
		boxRect && outerPad > 0 && columns >= 24 && isSlotOwnedByPiUi("header"),
	);

	if (!checkFocusedComposer && !checkScrollSticky && !checkScrollViewport && overlays.length === 0) {
		return;
	}

	const snapshot = parseTerminalFrame(lines, columns);

	/* Внешние поля и чистота фона всех строк транскрипта в ScrollView (x = 2 .. width - 3, справа только Outline Rail) */
	if (checkScrollViewport && boxRect) {
		assertTranscriptViewportMargins({
			lines,
			snapshot,
			overlays,
			boxRect,
			stickyRect,
			rows,
			columns,
			outerPad,
		});
	}

	/* Внешние поля и чистота фона плашки Sticky Prompt (x = 2 .. width - 3, справа допускается только Outline Rail) */
	if (stickyRect && outerPad > 0 && columns >= 24) {
		const stickyStart = Math.max(0, stickyRect.y);
		const stickyEnd = Math.min(rows - 1, stickyRect.y + stickyRect.height - 1);
		for (let r = stickyStart; r <= stickyEnd; r += 1) {
			const line = lines[r] ?? "";
			assertMarginSliceBlank(line, 0, outerPad, overlays, r, "StickyPrompt left");
			assertMarginSliceBlank(
				line,
				columns - outerPad,
				outerPad,
				overlays,
				r,
				"StickyPrompt right",
				true,
			);

			for (let c = 0; c < outerPad; c += 1) {
				if (isCellCoveredByOverlay(overlays, c, r)) continue;
				const leftCell = snapshot.cellAt(r, c);
				if (leftCell && leftCell.bg.kind !== "default") {
					throw new Error(
						`[FrameInvariant] StickyPrompt background leaked into left outer margin at (${c},${r})`,
					);
				}
			}
			for (let c = columns - outerPad; c < columns; c += 1) {
				if (isCellCoveredByOverlay(overlays, c, r)) continue;
				const rightCell = snapshot.cellAt(r, c);
				if (rightCell && rightCell.bg.kind !== "default") {
					throw new Error(
						`[FrameInvariant] StickyPrompt/OutlineRail background leaked into right outer margin at (${c},${r})`,
					);
				}
			}
		}
	}

	/* Проверка выравнивания рамки Composer (╭..╮, │..│, ╰..╯ на x = 2 .. columns - 3) и её внешних полей */
	if (checkFocusedComposer) {
		const leftBorderCol = outerPad;
		const rightBorderCol = columns - outerPad - 1;
		let topBorderRow = -1;
		let bottomBorderRow = -1;
		for (let r = rows - 1; r >= 3; r -= 1) {
			const leftCh = snapshot.cellAt(r, leftBorderCol)?.char;
			const rightCh = snapshot.cellAt(r, rightBorderCol)?.char;
			if (bottomBorderRow === -1 && leftCh === "╰" && rightCh === "╯") {
				bottomBorderRow = r;
				continue;
			}
			if (bottomBorderRow !== -1 && leftCh === "╭" && rightCh === "╮") {
				topBorderRow = r;
				break;
			}
		}
		if (topBorderRow === -1 || bottomBorderRow === -1 || bottomBorderRow <= topBorderRow) {
			throw new Error(
				`[FrameInvariant] Focused Composer rounded frame not aligned at x=${leftBorderCol}..${rightBorderCol} (top=${topBorderRow}, bottom=${bottomBorderRow})`,
			);
		}
		for (let r = topBorderRow; r <= bottomBorderRow; r += 1) {
			const rowLine = lines[r] ?? "";
			assertMarginSliceBlank(rowLine, 0, outerPad, overlays, r, "Composer left");
			assertMarginSliceBlank(
				rowLine,
				columns - outerPad,
				outerPad,
				overlays,
				r,
				"Composer right",
			);
			if (r > topBorderRow && r < bottomBorderRow) {
				const leftCh = snapshot.cellAt(r, leftBorderCol)?.char;
				const rightCh = snapshot.cellAt(r, rightBorderCol)?.char;
				if (leftCh !== "│" || rightCh !== "│") {
					throw new Error(
						`[FrameInvariant] Composer side border misaligned at row ${r}: left=${JSON.stringify(leftCh)}, right=${JSON.stringify(rightCh)}`,
					);
				}
			}
		}
	}

	/* Проверка сплошной заливки фона видимых рамок Hover Popup / Modal Card */
	for (const ov of overlays) {
		if (ov.width < 3 || ov.height < 2) continue;
		const x0 = Math.max(0, ov.col);
		const y0 = Math.max(0, ov.row);
		const x1 = Math.min(columns - 1, ov.col + ov.width - 1);
		const y1 = Math.min(rows - 1, ov.row + ov.height - 1);
		if (x1 <= x0 || y1 < y0) continue;

		const topLeft = snapshot.cellAt(y0, x0);
		if (!topLeft) continue;
		const isFramedCard = topLeft.char === "╭" || topLeft.bg.kind !== "default";
		if (!isFramedCard) continue;

		const imageRows = new Set<number>();
		for (const img of snapshot.images) {
			imageRows.add(img.row);
		}

		for (let r = y0; r <= y1; r += 1) {
			if (imageRows.has(r)) continue;
			for (let c = x0; c <= x1; c += 1) {
				const cell = snapshot.cellAt(r, c);
				if (!cell || cell.width === 0) continue;
				if (cell.bg.kind === "default") {
					throw new Error(
						`[FrameInvariant] Overlay at (${ov.col},${ov.row} ${ov.width}x${ov.height}) has unpainted default background at cell (${c},${r}) char=${JSON.stringify(cell.char)}`,
					);
				}
				if (trueColor && cell.bg.kind !== "rgb") {
					throw new Error(
						`[FrameInvariant] Overlay at (${ov.col},${ov.row} ${ov.width}x${ov.height}) expected truecolor RGB background at cell (${c},${r}), got ${cell.bg.kind}`,
					);
				}
			}
		}
	}
}
