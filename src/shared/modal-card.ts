import type { ExtensionContext, KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import {
	CURSOR_MARKER,
	Input,
	isKeyRelease,
	matchesKey,
	renderFakeCursor,
	truncateToWidth,
	visibleWidth,
	type Component,
	type OverlayOptions,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import {
	fgRgb,
	getThemeSurfacePalette,
	paintThemeSurfaceRow,
	renderCloseButton,
	renderPill,
	themeFgRgb,
	type HitBox,
	type PillVariant,
	type RgbTuple,
	type ThemeSurfacePalette,
} from "./ansi.ts";
import { createBracketedPasteTracker, matchesLayoutChord } from "./keyboard-layout.ts";
import { claimHover } from "./runtime-hooks.ts";
import { requestRender } from "./ui-action-bridge.ts";

export { getThemeSurfacePalette, type PillVariant, type RgbTuple };

type OverlayInspectableTui = TUI & {
	getTopmostVisibleOverlay?: () => unknown;
};

const BLOCKING_DIALOG_COUNT_SYMBOL = Symbol.for("conarti.pi-ui.blocking-dialog-count.v1");

function getBlockingDialogCount(): number {
	const value = (globalThis as Record<PropertyKey, unknown>)[BLOCKING_DIALOG_COUNT_SYMBOL];
	return typeof value === "number" && value > 0 ? value : 0;
}

function setBlockingDialogCount(next: number): void {
	(globalThis as Record<PropertyKey, unknown>)[BLOCKING_DIALOG_COUNT_SYMBOL] = Math.max(0, next);
}

/**
 * Registers a non-overlay blocking dialog (such as the model-driven questionnaire)
 * while it is mounted so user-invoked Modal Cards treat it as an active blocking modal.
 */
export function registerBlockingDialog(): () => void {
	setBlockingDialogCount(getBlockingDialogCount() + 1);
	let released = false;
	return () => {
		if (released) return;
		released = true;
		setBlockingDialogCount(getBlockingDialogCount() - 1);
	};
}

/**
 * Returns true when a capturing modal overlay or registered blocking dialog is currently visible.
 * Non-capturing overlays (such as Hover Popup previews) and hidden overlays are ignored.
 */
export function hasBlockingModalOverlay(tui: TUI): boolean {
	if (getBlockingDialogCount() > 0) return true;
	const inspectable = tui as OverlayInspectableTui;
	if (typeof inspectable.getTopmostVisibleOverlay === "function") {
		return Boolean(inspectable.getTopmostVisibleOverlay());
	}
	return false;
}

const NOOP_COMPONENT: Component = {
	invalidate() {},
	render() {
		return [];
	},
};

/**
 * Opens a centered Modal Card overlay. If another blocking Modal Card or questionnaire
 * is already visible, performs a quiet no-op and resolves to `undefined` without stacking.
 */
export async function openModalCard<T>(
	ctx: ExtensionContext,
	factory: (
		tui: TUI,
		theme: Theme,
		kb: KeybindingsManager,
		done: (result: T | undefined) => void,
	) => Component,
	overlayOptions?: OverlayOptions,
): Promise<T | undefined> {
	if (ctx.mode !== "tui") return undefined;
	let blocked = false;
	return await ctx.ui.custom<T | undefined>(
		(tui, theme, kb, done) => {
			if (hasBlockingModalOverlay(tui)) {
				blocked = true;
				done(undefined);
				return NOOP_COMPONENT;
			}
			return factory(tui, theme, kb, done);
		},
		{
			overlay: true,
			overlayOptions,
			onHandle: (handle) => {
				if (blocked) handle.hide();
			},
		},
	);
}

export interface SingleLineInputResult {
	handled: boolean;
	changed: boolean;
	cleared?: boolean;
}

export interface SingleLineInput {
	getValue(): string;
	setValue(next: string): void;
	clear(): void;
	isCursorAtStart(): boolean;
	isCursorAtEnd(): boolean;
	handlePaste(data: string): SingleLineInputResult | undefined;
	handleInput(data: string): SingleLineInputResult;
	handleMouse?(event: TuiMouseEvent): TuiMouseEventResult | undefined;
	render(opts: {
		theme: Theme;
		focused: boolean;
		maxWidth: number;
		placeholder?: string;
	}): string;
}

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function firstSingleLineGrapheme(text: string): string {
	const first = graphemeSegmenter.segment(text)[Symbol.iterator]().next();
	return first.done ? (text[0] ?? " ") : first.value.segment;
}

/**
 * Однострочный ввод поверх хостового `Input` с поддержкой навигации (`←/→`, `Home/End`, `Alt+←/→`),
 * вставки, Undo/Redo (`Ctrl+Z` / `Ctrl+Shift+Z` / `Ctrl+Y`) и явного блочного курсора `CURSOR_MARKER + renderFakeCursor`.
 */
export function createSingleLineInput(initialValue = ""): SingleLineInput {
	const input = new Input({ prompt: "", placeholder: "" });
	input.setValue(initialValue);

	interface InputSnapshot {
		readonly value: string;
		readonly cursor: number;
	}

	const getCursorPos = (): number => {
		const raw = (input as unknown as { cursor?: number }).cursor;
		return typeof raw === "number" ? raw : input.getValue().length;
	};
	const setCursorPos = (pos: number): void => {
		const clamped = Math.max(0, Math.min(input.getValue().length, pos));
		(input as unknown as { cursor: number }).cursor = clamped;
	};

	const undoStack: InputSnapshot[] = [];
	const redoStack: InputSnapshot[] = [];

	const captureSnapshot = (): InputSnapshot => ({
		value: input.getValue(),
		cursor: getCursorPos(),
	});

	const restoreSnapshot = (snap: InputSnapshot): void => {
		input.setValue(snap.value);
		setCursorPos(snap.cursor);
	};

	const pasteTracker = createBracketedPasteTracker();
	let pendingPasteStart = "";
	const forwardInput = (data: string): SingleLineInputResult => {
		const before = captureSnapshot();
		input.handleInput(data);
		const changed = input.getValue() !== before.value;
		if (changed) {
			undoStack.push(before);
			if (undoStack.length > 100) undoStack.shift();
			redoStack.length = 0;
		}
		return { changed, handled: changed || getCursorPos() !== before.cursor };
	};
	const handlePaste = (data: string): SingleLineInputResult | undefined => {
		const hadPendingStart = pendingPasteStart.length > 0;
		if (hadPendingStart) {
			data = pendingPasteStart + data;
			pendingPasteStart = "";
			pasteTracker.reset();
		}
		if (data === "\x1b" && !pasteTracker.isInPaste) return undefined;
		const segments = pasteTracker.split(data);
		const trailing = segments.at(-1)?.trailingStartPrefixLength ?? 0;
		if (!trailing && !hadPendingStart && !segments.some((segment) => segment.inPaste)) return undefined;

		/* Хостовый Input буферизует тело вставки, но ожидает начальный маркер одним фрагментом. */
		let changed = false;
		for (const segment of segments) {
			const prefix = trailing ? segment.trailingStartPrefixLength : 0;
			const text = prefix ? segment.text.slice(0, -prefix) : segment.text;
			if (text) changed = forwardInput(text).changed || changed;
			if (prefix) pendingPasteStart = segment.text.slice(-prefix);
		}
		return { handled: true, changed };
	};

	return {
		getValue() {
			return input.getValue();
		},
		setValue(next: string) {
			input.setValue(next);
			setCursorPos(next.length);
			undoStack.length = 0;
			redoStack.length = 0;
		},
		clear() {
			input.setValue("");
			setCursorPos(0);
			undoStack.length = 0;
			redoStack.length = 0;
		},
		isCursorAtStart() {
			return getCursorPos() <= 0;
		},
		isCursorAtEnd() {
			return getCursorPos() >= input.getValue().length;
		},
		handlePaste,
		handleInput(data: string): SingleLineInputResult {
			if (
				!data || isKeyRelease(data) ||
				matchesKey(data, "enter") ||
				matchesKey(data, "return") ||
				matchesKey(data, "escape") ||
				matchesKey(data, "up") ||
				matchesKey(data, "down") ||
				matchesKey(data, "tab") ||
				matchesKey(data, "shift+tab") ||
				matchesKey(data, "pageUp") ||
				matchesKey(data, "pageDown")
			) {
				return { handled: false, changed: false };
			}

			if (matchesLayoutChord(data, "ctrl+shift+z") || matchesLayoutChord(data, "ctrl+y")) {
				const next = redoStack.pop();
				if (!next) return { handled: true, changed: false };
				undoStack.push(captureSnapshot());
				const before = input.getValue();
				restoreSnapshot(next);
				return { handled: true, changed: input.getValue() !== before };
			}

			if (matchesLayoutChord(data, "ctrl+z")) {
				const prev = undoStack.pop();
				if (!prev) return { handled: true, changed: false };
				redoStack.push(captureSnapshot());
				const before = input.getValue();
				restoreSnapshot(prev);
				return { handled: true, changed: input.getValue() !== before };
			}

			if (matchesKey(data, "ctrl+u")) {
				const before = input.getValue();
				if (before.length > 0) {
					undoStack.push(captureSnapshot());
					redoStack.length = 0;
					input.setValue("");
					setCursorPos(0);
				}
				return { handled: true, changed: before.length > 0, cleared: true };
			}

			const result = forwardInput(data);
			if (result.handled) return result;
			const isEditKey =
				matchesKey(data, "backspace") ||
				matchesKey(data, "delete") ||
				matchesKey(data, "left") ||
				matchesKey(data, "right") ||
				matchesKey(data, "home") ||
				matchesKey(data, "end") ||
				matchesKey(data, "ctrl+a") ||
				matchesKey(data, "ctrl+e") ||
				matchesKey(data, "ctrl+w") ||
				matchesKey(data, "ctrl+k") ||
				matchesKey(data, "alt+left") ||
				matchesKey(data, "alt+right") ||
				matchesKey(data, "alt+b") ||
				matchesKey(data, "alt+f");
			return { handled: isEditKey, changed: false };
		},
		handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
			return input.handleMouse(event);
		},
		render(opts): string {
			const safeWidth = Math.max(2, opts.maxWidth);
			const value = input.getValue();
			if (!value) {
				const marker = opts.focused ? CURSOR_MARKER : "";
				const placeholder = opts.placeholder
					? truncateToWidth(opts.placeholder, safeWidth, "…")
					: "";
				if (!placeholder) {
					return `${marker}${renderFakeCursor(" ")}`;
				}
				const head = firstSingleLineGrapheme(placeholder);
				const rest = placeholder.slice(head.length);
				const cursor = renderFakeCursor(opts.theme.fg("dim", head));
				return `${marker}${cursor}${rest ? opts.theme.fg("dim", rest) : ""}`;
			}

			input.focused = opts.focused;
			const rendered = input.render(safeWidth)[0] ?? "";
			const palette = getThemeSurfacePalette(opts.theme);
			return fgRgb(palette.inputText, rendered);
		},
	};
}

export interface ModalActionPill {
	id: string;
	label: string;
	variant?: PillVariant;
	active?: boolean;
	rgb?: RgbTuple;
	onClick: () => void;
}

export interface ModalCardTabSpec {
	readonly id: string;
	readonly label: string;
	readonly active: boolean;
	readonly onSelect: () => void;
}

export interface ModalCardRenderSpec {
	title: string;
	headerMeta?: string;
	closable?: boolean;
	onClose?: () => void;
	tabs?: readonly ModalCardTabSpec[];
	maxBodyRows?: number;
	bodyLines: string[];
	footerText?: string;
	footerPills?: ModalActionPill[];
	borderVariant?: "primary" | "warning" | "info";
	borderRgb?: RgbTuple;
}

export interface ModalCardMouseOutcome {
	handled: boolean;
	render: boolean;
	triggered?: boolean;
}

export interface ModalCardController {
	readonly hoveredId: string | null;
	readonly scrollOffset: number;
	readonly activeFlashId: string | null;
	resetScroll(): void;
	handleScrollInput(input: string, pageStep?: number): boolean;
	flash(id: string, onUpdate: () => void, durationMs?: number): void;
	dispose(): void;
	render(width: number, theme: Theme, spec: ModalCardRenderSpec): string[];
	handleMouse(event: TuiMouseEvent): ModalCardMouseOutcome;
}

function resolveBorderRgb(palette: ThemeSurfacePalette, spec: ModalCardRenderSpec): RgbTuple {
	if (spec.borderRgb) return spec.borderRgb;
	switch (spec.borderVariant) {
		case "warning":
			return palette.warning;
		case "info":
			return palette.info;
		case "primary":
		default:
			return palette.border;
	}
}

function buildModalTopBorder(opts: {
	safeWidth: number;
	theme: Theme;
	bColor: (s: string) => string;
	hoveredId: string | null;
	spec: ModalCardRenderSpec;
	headerMeta: string | undefined;
}): { topLine: string; closeHit: HitBox | null } {
	const { safeWidth, theme, bColor, hoveredId, spec, headerMeta } = opts;
	const closable = spec.closable !== false && typeof spec.onClose === "function";
	const closeGlyph = renderCloseButton(theme, hoveredId === "top-close");
	const closeW = visibleWidth(closeGlyph);

	/* Сборка верхней рамки с гарантией видимости кнопки [×] справа */
	let metaPart = headerMeta ? `${headerMeta}  ` : "";
	if (closable && metaPart) {
		const maxMetaW = Math.max(0, safeWidth - 9 - closeW);
		if (maxMetaW < 4) {
			metaPart = "";
		} else if (visibleWidth(metaPart) > maxMetaW) {
			const trimmedMeta = truncateToWidth(headerMeta!, Math.max(1, maxMetaW - 2), "…");
			metaPart = trimmedMeta ? `${trimmedMeta}  ` : "";
		}
	}
	const rightContent = closable ? `${metaPart}${closeGlyph}` : (headerMeta ?? "");
	const rightPart = rightContent ? ` ${rightContent} ` : "";
	const rightWidth = visibleWidth(rightPart);

	/* Резервируем "╭─" (2) + rightPart + "╮" (1) + минимум 1 тире рамки */
	const maxLeftWidth = Math.max(2, safeWidth - 3 - rightWidth - (rightWidth > 0 ? 1 : 0));
	const leftTitle = truncateToWidth(` ${spec.title} `, maxLeftWidth, "…");
	const leftWidth = visibleWidth(leftTitle);
	const fillCount = Math.max(0, safeWidth - 3 - leftWidth - rightWidth);

	const topPrefix = `${bColor("╭─")}${leftTitle}${bColor("─".repeat(fillCount))}`;
	const topLine = truncateToWidth(`${topPrefix}${rightPart}${bColor("╮")}`, safeWidth, "");

	if (closable && spec.onClose) {
		const closeCol = visibleWidth(topPrefix) + 1 + visibleWidth(metaPart);
		return {
			topLine,
			closeHit: {
				id: "top-close",
				xStart: Math.max(0, closeCol),
				xEnd: Math.min(safeWidth - 1, closeCol + closeW),
				y: 0,
				onClick: spec.onClose,
			},
		};
	}
	return { topLine, closeHit: null };
}

function buildModalTabHeaderRows(opts: {
	tabs: readonly ModalCardTabSpec[];
	innerWidth: number;
	theme: Theme;
	palette: ThemeSurfacePalette;
	hoveredId: string | null;
}): { rows: string[]; hits: HitBox[] } {
	const { tabs, innerWidth, theme, palette, hoveredId } = opts;
	const hits: HitBox[] = [];
	const parts: string[] = [];
	let cursorX = 0;

	for (const tab of tabs) {
		const hitId = `tab:${tab.id}`;
		const styled = tab.active
			? theme.bold(themeFgRgb(theme, palette.accentBright, tab.label))
			: hoveredId === hitId
				? theme.fg("text", tab.label)
				: themeFgRgb(theme, palette.codeMetaFg, tab.label);
		const labelW = visibleWidth(tab.label);
		/* Модальная рамка добавляет "│ " слева (2 колонки), верхняя рамка занимает y = 0 */
		hits.push({
			id: hitId,
			xStart: 2 + cursorX,
			xEnd: 2 + cursorX + labelW,
			y: 1,
			onClick: tab.onSelect,
		});
		parts.push(styled);
		cursorX += labelW + 3;
	}

	return {
		rows: [parts.join("   "), theme.fg("borderMuted", "─".repeat(innerWidth))],
		hits,
	};
}

function appendFramedRows(
	out: string[],
	rawLines: readonly string[],
	innerWidth: number,
	bColor: (s: string) => string,
): void {
	for (const raw of rawLines) {
		const clipped = truncateToWidth(raw, innerWidth, "…");
		const pad = " ".repeat(Math.max(0, innerWidth - visibleWidth(clipped)));
		out.push(`${bColor("│")} ${clipped}${pad} ${bColor("│")}`);
	}
}

function buildModalPillRows(opts: {
	pills: readonly ModalActionPill[];
	innerWidth: number;
	footerStartRow: number;
	hoveredId: string | null;
	theme: Theme;
}): { rows: string[]; hits: HitBox[] } {
	const { pills, innerWidth, footerStartRow, hoveredId, theme } = opts;
	const gap = "  ";
	const gapW = 2;
	const rows: string[] = [];
	const hits: HitBox[] = [];
	let currentRowText = "";
	let currentRowWidth = 0;
	let rowIdx = 0;

	for (const pill of pills) {
		const rendered = renderPill(pill.label, {
			hovered: hoveredId === pill.id,
			active: pill.active,
			variant: pill.variant,
			rgb: pill.rgb,
			theme,
		});
		const pillW = visibleWidth(rendered);

		/* Переносим пилюлю на следующую строку футера при нехватке ширины */
		if (currentRowWidth > 0 && currentRowWidth + gapW + pillW > innerWidth) {
			rows.push(currentRowText);
			rowIdx += 1;
			currentRowText = "";
			currentRowWidth = 0;
		}

		const prefixOffset = currentRowWidth > 0 ? currentRowWidth + gapW : 0;
		const clippedPill = pillW > innerWidth ? truncateToWidth(rendered, innerWidth, "…") : rendered;
		const actualW = visibleWidth(clippedPill);

		hits.push({
			id: pill.id,
			xStart: 2 + prefixOffset,
			xEnd: 2 + prefixOffset + actualW,
			y: footerStartRow + rowIdx,
			onClick: pill.onClick,
		});

		currentRowText = currentRowWidth > 0 ? `${currentRowText}${gap}${clippedPill}` : clippedPill;
		currentRowWidth = prefixOffset + actualW;
	}
	if (currentRowText) rows.push(currentRowText);
	return { rows, hits };
}

interface ModalCardInternalState {
	hoveredId: string | null;
	closeHit: HitBox | null;
	tabHits: HitBox[];
	pillHits: HitBox[];
	scrollOffset: number;
	maxScrollOffset: number;
	hasScrollViewport: boolean;
}

function renderModalCardFrame(
	state: ModalCardInternalState,
	width: number,
	theme: Theme,
	spec: ModalCardRenderSpec,
): string[] {
	const palette = getThemeSurfacePalette(theme);
	const safeWidth = Math.max(20, width);
	const innerWidth = Math.max(1, safeWidth - 4);
	const borderRgb = resolveBorderRgb(palette, spec);
	const bColor = (s: string) => fgRgb(borderRgb, s);
	const dimBorder = (s: string) => theme.fg("borderMuted", s);

	state.hasScrollViewport = spec.maxBodyRows !== undefined;
	let visibleBodyLines = spec.bodyLines;
	let effectiveHeaderMeta = spec.headerMeta;

	if (spec.maxBodyRows !== undefined) {
		const limit = Math.max(1, spec.maxBodyRows);
		state.maxScrollOffset = Math.max(0, spec.bodyLines.length - limit);
		state.scrollOffset = Math.max(0, Math.min(state.scrollOffset, state.maxScrollOffset));
		visibleBodyLines = spec.bodyLines.slice(state.scrollOffset, state.scrollOffset + limit);
		if (effectiveHeaderMeta === undefined && state.maxScrollOffset > 0) {
			const endRow = Math.min(spec.bodyLines.length, state.scrollOffset + limit);
			effectiveHeaderMeta = themeFgRgb(
				theme,
				palette.codeMetaFg,
				`${state.scrollOffset + 1}..${endRow}/${spec.bodyLines.length}`,
			);
		}
	} else {
		state.maxScrollOffset = 0;
	}

	const topBuilt = buildModalTopBorder({
		safeWidth,
		theme,
		bColor,
		hoveredId: state.hoveredId,
		spec,
		headerMeta: effectiveHeaderMeta,
	});
	state.closeHit = topBuilt.closeHit;

	const out: string[] = [topBuilt.topLine];
	if (spec.tabs && spec.tabs.length > 0) {
		const builtTabs = buildModalTabHeaderRows({
			tabs: spec.tabs,
			innerWidth,
			theme,
			palette,
			hoveredId: state.hoveredId,
		});
		state.tabHits = builtTabs.hits;
		appendFramedRows(out, builtTabs.rows, innerWidth, bColor);
	} else {
		state.tabHits = [];
	}

	appendFramedRows(out, visibleBodyLines, innerWidth, bColor);

	state.pillHits = [];
	const hasPills = Boolean(spec.footerPills && spec.footerPills.length > 0);
	const hasFooterText = spec.footerText !== undefined;

	if (hasPills || hasFooterText) {
		out.push(`${bColor("├")}${dimBorder("─".repeat(Math.max(0, safeWidth - 2)))}${bColor("┤")}`);
		if (hasPills && spec.footerPills) {
			const builtPills = buildModalPillRows({
				pills: spec.footerPills,
				innerWidth,
				footerStartRow: out.length,
				hoveredId: state.hoveredId,
				theme,
			});
			state.pillHits = builtPills.hits;
			appendFramedRows(out, builtPills.rows, innerWidth, bColor);
		} else if (hasFooterText && spec.footerText !== undefined) {
			appendFramedRows(out, [spec.footerText], innerWidth, bColor);
		}
	}

	out.push(`${bColor("╰")}${bColor("─".repeat(Math.max(0, safeWidth - 2)))}${bColor("╯")}`);
	return out.map((row) => paintThemeSurfaceRow(theme, row, safeWidth, palette.popupSurfaceBg, true));
}

export function createModalCard(): ModalCardController {
	const hoverOwner = {};
	const state: ModalCardInternalState = {
		hoveredId: null,
		closeHit: null,
		tabHits: [],
		pillHits: [],
		scrollOffset: 0,
		maxScrollOffset: 0,
		hasScrollViewport: false,
	};
	let activeFlashId: string | null = null;
	let flashTimer: ReturnType<typeof setTimeout> | undefined;

	const clearFlashTimer = (): void => {
		if (flashTimer !== undefined) {
			clearTimeout(flashTimer);
			flashTimer = undefined;
		}
	};

	const clampScroll = (next: number): boolean => {
		const clamped = Math.max(0, Math.min(state.maxScrollOffset, next));
		const changed = clamped !== state.scrollOffset;
		state.scrollOffset = clamped;
		return changed;
	};

	const findHit = (x: number, y: number): HitBox | undefined => {
		if (state.closeHit && y === state.closeHit.y && x >= state.closeHit.xStart && x < state.closeHit.xEnd) {
			return state.closeHit;
		}
		const tabHit = state.tabHits.find((h) => h.y === y && x >= h.xStart && x < h.xEnd);
		if (tabHit) return tabHit;
		return state.pillHits.find((h) => h.y === y && x >= h.xStart && x < h.xEnd);
	};

	return {
		get hoveredId() {
			return state.hoveredId;
		},
		get scrollOffset() {
			return state.scrollOffset;
		},
		get activeFlashId() {
			return activeFlashId;
		},
		resetScroll(): void {
			state.scrollOffset = 0;
		},
		handleScrollInput(input: string, pageStep = 6): boolean {
			if (matchesKey(input, "up")) {
				clampScroll(state.scrollOffset - 1);
				return true;
			}
			if (matchesKey(input, "down")) {
				clampScroll(state.scrollOffset + 1);
				return true;
			}
			if (matchesKey(input, "pageUp")) {
				clampScroll(state.scrollOffset - pageStep);
				return true;
			}
			if (matchesKey(input, "pageDown")) {
				clampScroll(state.scrollOffset + pageStep);
				return true;
			}
			return false;
		},
		flash(id: string, onUpdate: () => void, durationMs = 1500): void {
			clearFlashTimer();
			activeFlashId = id;
			onUpdate();
			flashTimer = setTimeout(() => {
				if (activeFlashId === id) {
					activeFlashId = null;
					onUpdate();
				}
				flashTimer = undefined;
			}, durationMs);
		},
		dispose(): void {
			clearFlashTimer();
			activeFlashId = null;
		},
		render(width: number, theme: Theme, spec: ModalCardRenderSpec): string[] {
			return renderModalCardFrame(state, width, theme, spec);
		},
		handleMouse(event: TuiMouseEvent): ModalCardMouseOutcome {
			if (state.hasScrollViewport && event.type === "wheel" && event.wheelDelta) {
				const delta = event.wheelDelta < 0 ? -2 : 2;
				return { handled: true, render: clampScroll(state.scrollOffset + delta) };
			}

			if (event.type === "move") {
				const hit = findHit(event.x, event.y);
				const nextHover = hit?.id ?? null;
				if (nextHover !== null) {
					claimHover(hoverOwner, () => {
						if (state.hoveredId !== null) {
							state.hoveredId = null;
							requestRender();
						}
					});
				}
				if (nextHover !== state.hoveredId) {
					state.hoveredId = nextHover;
					return { handled: true, render: true };
				}
				return { handled: Boolean(hit), render: false };
			}

			if (event.button === "left") {
				const hit = findHit(event.x, event.y);
				if (event.type === "press" && hit) {
					return { handled: true, render: false };
				}
				if (event.type === "click" && hit) {
					hit.onClick();
					return { handled: true, render: true, triggered: true };
				}
			}

			return { handled: false, render: false };
		},
	};
}
