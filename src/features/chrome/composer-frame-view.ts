import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import type { TUI, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import { fgRgb, isLightTheme, type HitBox } from "../../shared/ansi.ts";
import * as port from "../../shared/composer-port.ts";
import { claimHover } from "../../shared/runtime-hooks.ts";
import {
	fitExactComposerWidth,
	renderComposerBottomBorder,
	renderComposerEmptyPlaceholderCell,
	renderComposerTopBorder,
} from "./chrome-projection.ts";
import * as core from "./composer-draft-core.ts";
import * as ei from "./composer-editor-internals.ts";
import {
	tryHandleComposerSkillChipClick,
	type EditingSkillTokenRange,
} from "./composer-skill-chips.ts";

interface ComposerBoxLayout {
	readonly compact: boolean;
	readonly leftOffset: number;
	readonly innerWidth: number;
	readonly visualLines: readonly core.ComposerVisualLineEntry[];
}

interface ComposerFrameRenderHost {
	readonly editor: port.ComposerEditorPort;
	readonly tui: TUI;
	readonly pi: ExtensionAPI;
	readonly ctx: ExtensionContext;
	readonly theme: Theme;
	readonly focused: boolean;
	readonly manualScrollActive: boolean;
	readonly hoveredBadge: string | null;
	readonly transientHint: core.ComposerTransientHint | undefined;
	readonly isDraftCompletelyEmpty: () => boolean;
	readonly paintBorder: (text: string) => string;
	readonly renderBase: (width: number) => string[];
	readonly resolveBoxLayout: (width: number) => ComposerBoxLayout;
	readonly onAbortActiveTurn: () => void;
	readonly onScrollDraftBy: (delta: number) => boolean;
}

interface ComposerFrameRenderResult {
	readonly lines: string[];
	readonly totalVisualLineCount: number;
	readonly topHits?: HitBox[];
	readonly bottomHits?: HitBox[];
}

function renderComposerBodyCell(params: {
	readonly editor: port.ComposerEditorPort;
	readonly focused: boolean;
	readonly rowIdx: number;
	readonly visualIdx: number;
	readonly rawLine: string;
	readonly visualLines: readonly core.ComposerVisualLineEntry[];
	readonly innerWidth: number;
	readonly isEmpty: boolean;
	readonly activePlaceholder: string | undefined;
	readonly theme: Theme;
}): string {
	if (params.isEmpty && params.rowIdx === 0) {
		return renderComposerEmptyPlaceholderCell({
			innerWidth: params.innerWidth,
			theme: params.theme,
			focused: params.focused,
			placeholderText: params.activePlaceholder ?? port.COMPOSER_PLACEHOLDER,
		});
	}
	const decorated = ei.decorateComposerBodyLine({
		editor: params.editor,
		rawLine: params.rawLine,
		visualIdx: params.visualIdx,
		visualLines: params.visualLines,
		theme: params.theme,
	});
	return fitExactComposerWidth(decorated, params.innerWidth);
}

export function renderComposerFrame(
	host: ComposerFrameRenderHost,
	width: number,
): ComposerFrameRenderResult {
	if (width <= 0) return { lines: [], totalVisualLineCount: 1 };
	if (width < 9) {
		const compact = ei.renderComposerCompactBox({
			editor: host.editor,
			width,
			paintBorder: host.paintBorder,
			renderBase: host.renderBase,
		});
		return { lines: compact.lines, totalVisualLineCount: compact.visCount };
	}

	const { outerPad, boxWidth, innerWidth } = core.computeComposerBoxGeometry(width);
	const outerMargin = " ".repeat(outerPad);
	const plan = ei.buildComposerBodyRenderPlan({
		editor: host.editor,
		innerWidth,
		maxVisibleLines: core.computeComposerMaxVisibleLines(host.tui?.terminal?.rows ?? 24),
		manualScrollActive: host.manualScrollActive,
		focused: host.focused,
		renderBase: host.renderBase,
	});
	const chevron = isLightTheme(host.theme)
		? fgRgb(37, 99, 235, "›")
		: fgRgb(125, 207, 255, "›");
	const isEmpty = ei.callEditorIsEmpty(host.editor);
	const activePlaceholder = host.isDraftCompletelyEmpty()
		? port.resolveComposerEmptyPlaceholder(host.editor)
		: undefined;
	const scrollOffset = ei.getEditorScrollOffset(host.editor);

	const topRendered = renderComposerTopBorder({
		boxWidth,
		outerPad,
		pi: host.pi,
		ctx: host.ctx,
		theme: host.theme,
		paintBorder: host.paintBorder,
		hoveredBadge: host.hoveredBadge,
		transientHint: host.transientHint,
		statusProbe: ei.getEditorWorkingIndicatorProbe(host.editor),
		scrollOffset,
		visibleRows: plan.visibleRows,
		onAbortActiveTurn: host.onAbortActiveTurn,
		onScrollUp: (step) => host.onScrollDraftBy(step),
	});

	const out: string[] = [topRendered.line];
	const { visualLines } = host.resolveBoxLayout(width);
	for (let i = 0; i < plan.visibleRows; i += 1) {
		const visualIdx = scrollOffset + i;
		const leftPrefix =
			visualIdx === 0
				? `${outerMargin}${host.paintBorder("│")} ${chevron} `
				: `${outerMargin}${host.paintBorder("│")}   `;
		const cell = renderComposerBodyCell({
			editor: host.editor,
			focused: host.focused,
			rowIdx: i,
			visualIdx,
			rawLine: plan.visibleBodyRawLines[i] ?? "",
			visualLines,
			innerWidth,
			isEmpty,
			activePlaceholder,
			theme: host.theme,
		});
		out.push(`${leftPrefix}${cell} ${host.paintBorder("│")}${outerMargin}`);
	}

	const bottomRendered = renderComposerBottomBorder({
		boxWidth,
		outerPad,
		hiddenBelow: plan.hiddenBelow,
		bottomRowY: plan.visibleRows + 1,
		visibleRows: plan.visibleRows,
		pi: host.pi,
		ctx: host.ctx,
		theme: host.theme,
		paintBorder: host.paintBorder,
		hoveredBadge: host.hoveredBadge,
		onScrollDown: (step) => host.onScrollDraftBy(step),
	});
	out.push(bottomRendered.line);

	const acLeftPad = " ".repeat(outerPad + 4);
	const acRightPad = " ".repeat(outerPad + 2);
	for (const acLine of plan.autocompleteLines) {
		out.push(`${acLeftPad}${fitExactComposerWidth(acLine, innerWidth)}${acRightPad}`);
	}

	return {
		lines: out,
		totalVisualLineCount: plan.totalVisualLineCount,
		topHits: topRendered.hits,
		bottomHits: bottomRendered.hits,
	};
}

interface ComposerMouseHost {
	readonly editor: port.ComposerEditorPort;
	readonly tui: TUI;
	readonly cwd: string;
	readonly topHits: HitBox[];
	readonly bottomHits: HitBox[];
	readonly getEditorHovered: () => boolean;
	readonly setEditorHovered: (value: boolean) => void;
	readonly getHoveredBadge: () => string | null;
	readonly setHoveredBadge: (value: string | null) => void;
	readonly setManualScrollActive: (value: boolean) => void;
	readonly getEditingSkillToken: () => EditingSkillTokenRange | undefined;
	readonly clearEditingSkillToken: () => void;
	readonly isDraftCompletelyEmpty: () => boolean;
	readonly resolveBoxLayout: (width: number) => ComposerBoxLayout;
	readonly emitPointerOrCursorChange: (
		pointerUpdate: core.ComposerPointerSnapshot | "clear-pointer" | "clear-hover",
	) => void;
	readonly setTextWithUndoSnapshot: (text: string, snapshot?: unknown) => void;
	readonly forwardToBase: (event: TuiMouseEvent) => TuiMouseEventResult | undefined;
}

function handleComposerMouseMove(params: {
	readonly host: ComposerMouseHost;
	readonly event: TuiMouseEvent;
	readonly inBox: boolean;
	readonly bottomBorderRow: number;
	readonly totalWidth: number;
}): boolean {
	const { host, event, inBox, bottomBorderRow, totalWidth } = params;
	if (!inBox) {
		if (!host.getEditorHovered() && !host.getHoveredBadge()) return false;
		host.setHoveredBadge(null);
		host.emitPointerOrCursorChange("clear-hover");
		return true;
	}
	claimHover(host.editor, () => {
		if (!host.getEditorHovered() && !host.getHoveredBadge()) return;
		host.setHoveredBadge(null);
		host.emitPointerOrCursorChange("clear-hover");
		host.tui.requestRender();
	});
	const hit = core.findComposerBorderHit(
		event.x,
		event.y,
		bottomBorderRow,
		host.topHits,
		host.bottomHits,
	);
	const nextBadge = hit?.id ?? null;
	const changed = !host.getEditorHovered() || nextBadge !== host.getHoveredBadge();
	host.setEditorHovered(true);
	host.setHoveredBadge(nextBadge);
	host.emitPointerOrCursorChange({
		x: event.x,
		y: event.y,
		screenX: event.screenX,
		screenY: event.screenY,
		width: totalWidth,
	});
	return changed;
}

function handleComposerMouseWheel(params: {
	readonly host: ComposerMouseHost;
	readonly event: TuiMouseEvent;
	readonly inBox: boolean;
	readonly visibleRows: number;
	readonly visualLineCount: number;
}): TuiMouseEventResult | undefined {
	const { host, event, inBox, visibleRows, visualLineCount } = params;
	if (event.type !== "wheel" || !event.wheelDelta || !inBox || visualLineCount <= visibleRows) {
		return undefined;
	}
	const { nextScroll, changed } = core.computeComposerWheelScroll(
		ei.getEditorScrollOffset(host.editor),
		event.wheelDelta,
		visibleRows,
		visualLineCount,
	);
	host.setManualScrollActive(true);
	if (changed) ei.setEditorScrollOffset(host.editor, nextScroll);
	return { handled: true, render: changed };
}

export function dispatchComposerMouse(
	host: ComposerMouseHost,
	event: TuiMouseEvent,
): TuiMouseEventResult | undefined {
	const totalWidth = event.width ?? 80;
	const { compact, leftOffset, innerWidth, visualLines } = host.resolveBoxLayout(totalWidth);
	const visibleRows = ei.getEditorRenderedVisibleLineCount(host.editor) ?? 1;
	const bottomBorderRow = visibleRows + 1;
	const inBox = event.y >= 0 && event.y < visibleRows + 2;

	const wheelResult = handleComposerMouseWheel({
		host,
		event,
		inBox,
		visibleRows,
		visualLineCount: visualLines.length,
	});
	if (wheelResult) return wheelResult;

	let hoverStateChanged = false;
	if (event.type === "move") {
		hoverStateChanged = handleComposerMouseMove({
			host,
			event,
			inBox,
			bottomBorderRow,
			totalWidth,
		});
		if (inBox) return hoverStateChanged ? { handled: true, render: true } : undefined;
	}

	const borderResult = core.resolveComposerBorderMouseAction({
		event,
		bottomBorderRow,
		topHits: host.topHits,
		bottomHits: host.bottomHits,
	});
	if (borderResult) return borderResult;

	const skillChipClick = tryHandleComposerSkillChipClick({
		editor: host.editor,
		event,
		leftOffset,
		visibleRows,
		scrollOffset: ei.getEditorScrollOffset(host.editor),
		lines: ei.getEditorState(host.editor).lines,
		visualLines,
		editingToken: host.getEditingSkillToken(),
		cwd: host.cwd,
		onRemoveSpan: (nextLines, lineIdx, nextCol, undoSnap) => {
			host.clearEditingSkillToken();
			host.setTextWithUndoSnapshot(nextLines.join("\n"), undoSnap);
			const st = ei.getEditorState(host.editor);
			st.cursorLine = Math.max(0, Math.min(st.lines.length - 1, lineIdx));
			ei.callEditorSetCursorCol(host.editor, nextCol);
			host.tui.requestRender();
		},
	});
	if (skillChipClick) {
		return { handled: true, focus: true, render: skillChipClick === "click" };
	}

	const bodyResult = core.resolveComposerBodyOrMarginMouseAction({
		event,
		visibleRows,
		leftOffset,
		innerWidth,
		hoverStateChanged,
		onBodyClick: () => host.setManualScrollActive(false),
		onEmptyPlaceholderClick: () =>
			host.isDraftCompletelyEmpty() && port.dispatchComposerEmptyPlaceholderClick(host.editor),
	});
	if (bodyResult) return bodyResult;

	const translatedWidth = compact ? Math.max(3, innerWidth) : innerWidth;
	const translatedX = Math.max(0, Math.min(innerWidth, event.x - leftOffset));
	const superResult = host.forwardToBase({ ...event, x: translatedX, width: translatedWidth });
	if (event.type === "click") {
		host.clearEditingSkillToken();
		host.emitPointerOrCursorChange({
			x: event.x,
			y: event.y,
			screenX: event.screenX,
			screenY: event.screenY,
			width: totalWidth,
		});
	}
	return hoverStateChanged
		? { ...(superResult ?? { handled: true }), handled: true, render: true }
		: superResult;
}
