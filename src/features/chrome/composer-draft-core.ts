import {
	CURSOR_MARKER,
	matchesKey,
	visibleWidth,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import type { HitBox } from "../../shared/ansi.ts";
import type {
	ComposerAtomicTokenHit,
	ComposerEditorPort,
	ComposerPointerInfo,
} from "../../shared/composer-port.ts";
import { computeOuterCanvasMargin } from "../../shared/host-margins.ts";

export {
	computeAtomicChipSpaceCollapseDelete,
	computeChipAutoSpaceInsertion,
} from "./composer-atomic-nav.ts";

export type ComposerTransientHintKind = "esc-clear" | "ctrl-c-stop";

export interface ComposerTransientHint {
	readonly kind: ComposerTransientHintKind;
	readonly text: string;
	readonly expiresAt: number;
}

export interface ComposerVisualLineEntry {
	readonly logicalLine: number;
	readonly startCol: number;
	readonly length: number;
}

export interface ComposerVisualSlice {
	readonly logicalLineIndex: number;
	readonly logicalLine: string;
	readonly startCol: number;
	readonly length: number;
	readonly cursorLine: number;
	readonly cursorCol: number;
}

export interface ComposerPointerSnapshot {
	readonly x: number;
	readonly y: number;
	readonly screenX?: number;
	readonly screenY?: number;
	readonly width?: number;
}

/**
 * Internal editor interface for `chrome` slice modules (`chrome-projection`, `composer-popovers`),
 * avoiding a circular import on `composer.ts` without expanding the shared `ComposerEditorPort`.
 */
export interface ChromeComposerAccess extends ComposerEditorPort {
	insertTextWithUndoSnapshot(text: string, preCapturedSnapshot?: unknown): void;
	clearDraftWithUndo(): void;
	performUndo(): void;
	isDraftCompletelyEmpty(): boolean;
	getRenderedBoxHeight(): number;
	clearPopoverHoverState(): void;
	addToHistory?(text: string): void;
	getTransientHint(): ComposerTransientHint | undefined;
	triggerMidTurnAction(action: "steer" | "queue" | "send-now"): void;
}

export interface ComposerBoxGeometry {
	readonly compact: boolean;
	readonly outerPad: number;
	readonly boxWidth: number;
	readonly leftOffset: number;
	readonly innerWidth: number;
	readonly fallbackWrapWidth: number;
}

export type ComposerEnterChord =
	| { readonly kind: "ctrl-enter" }
	| { readonly kind: "alt-enter" }
	| { readonly kind: "shift-enter" }
	| { readonly kind: "plain-enter" }
	| { readonly kind: "other" };

export type ComposerMidTurnDecision =
	| { readonly kind: "passthrough" }
	| { readonly kind: "noop" }
	| { readonly kind: "send-now-draft"; readonly expanded: string }
	| { readonly kind: "send-now-queued" }
	| { readonly kind: "queue-followup" }
	| { readonly kind: "submit-steer"; readonly expanded: string }
	| { readonly kind: "submit-idle" }
	| { readonly kind: "insert-newline" };

const BRACKETED_PASTE_START = "\x1b[200~";
const BRACKETED_PASTE_END = "\x1b[201~";

/**
 * Computes the maximum visible line count for a multiline Composer draft:
 * `clamp(4, floor(termRows * 0.35), 10)`.
 */
export function computeComposerMaxVisibleLines(termRows: number): number {
	const safeRows = Number.isFinite(termRows) ? Math.max(1, Math.floor(termRows)) : 24;
	return Math.max(4, Math.min(10, Math.floor(safeRows * 0.35)));
}

/**
 * Checks whether the Composer top-border transient hint is still active at the given timestamp.
 */
export function resolveActiveTransientHint(
	hint: ComposerTransientHint | undefined,
	now: number,
): { readonly active: ComposerTransientHint | undefined; readonly expired: boolean } {
	if (!hint) return { active: undefined, expired: false };
	if (now > hint.expiresAt) return { active: undefined, expired: true };
	return { active: hint, expired: false };
}

function splitTrailingPasteStartPrefix(data: string): {
	readonly data: string;
	readonly nextPendingPrefix: string;
} {
	for (
		let prefixLen = Math.min(BRACKETED_PASTE_START.length - 1, data.length);
		prefixLen >= 2;
		prefixLen -= 1
	) {
		if (data.endsWith(BRACKETED_PASTE_START.slice(0, prefixLen))) {
			return {
				data: data.slice(0, -prefixLen),
				nextPendingPrefix: data.slice(-prefixLen),
			};
		}
	}
	return { data, nextPendingPrefix: "" };
}

/**
 * Reassembles `\x1b[200~` prefixes split across chunk boundaries so the host `Editor`
 * enters `isInPaste` mode cleanly without leaking control bytes into the draft.
 */
export function reassemblePasteStartPrefix(
	rawData: string,
	isInPaste: boolean,
	pendingPrefix: string,
): { readonly data: string; readonly nextPendingPrefix: string } {
	if (isInPaste) {
		return { data: rawData, nextPendingPrefix: pendingPrefix };
	}
	const combined = pendingPrefix.length > 0 ? `${pendingPrefix}${rawData}` : rawData;
	if (combined.length === 0 || combined.includes(BRACKETED_PASTE_START)) {
		return { data: combined, nextPendingPrefix: "" };
	}
	return splitTrailingPasteStartPrefix(combined);
}

/**
 * Splits a chunk that combines the end of the current paste (`\x1b[201~`) with trailing
 * subsequent input/paste data, preventing the host `Editor` from discarding `pasteBuffer`.
 */
export function splitInPasteChunkAtEndMarker(
	data: string,
): { readonly upToEnd: string; readonly tail: string } | undefined {
	const endIdx = data.indexOf(BRACKETED_PASTE_END);
	if (endIdx !== -1 && endIdx + BRACKETED_PASTE_END.length < data.length) {
		return {
			upToEnd: data.slice(0, endIdx + BRACKETED_PASTE_END.length),
			tail: data.slice(endIdx + BRACKETED_PASTE_END.length),
		};
	}
	return undefined;
}

/**
 * Computes the horizontal margin and inner width geometry of the Composer frame.
 */
export function computeComposerBoxGeometry(totalWidth: number): ComposerBoxGeometry {
	const outerPad = computeOuterCanvasMargin(totalWidth);
	const boxWidth = Math.max(1, totalWidth - outerPad * 2);
	const compact = boxWidth < 9;
	const leftOffset = outerPad + (compact ? 1 : 4);
	const innerWidth = Math.max(1, compact ? boxWidth - 2 : boxWidth - 6);
	const fallbackWrapWidth = Math.max(1, (compact ? Math.max(3, innerWidth) : innerWidth) - 1);
	return { compact, outerPad, boxWidth, leftOffset, innerWidth, fallbackWrapWidth };
}

export function buildComposerVisualSlice(
	lines: readonly string[],
	cursorLine: number,
	cursorCol: number,
	visualLines: readonly ComposerVisualLineEntry[],
	visualLineIndex: number,
): ComposerVisualSlice | undefined {
	const vl = visualLines[visualLineIndex];
	if (!vl) return undefined;
	return {
		logicalLineIndex: vl.logicalLine,
		logicalLine: lines[vl.logicalLine] ?? "",
		startCol: vl.startCol,
		length: vl.length,
		cursorLine,
		cursorCol,
	};
}

export interface ComposerVisualSliceGeometry<
	TSpan extends { readonly start: number; readonly end: number } = {
		readonly start: number;
		readonly end: number;
	},
> {
	readonly leftOffset: number;
	readonly visibleRows: number;
	readonly scrollOffset: number;
	readonly lines: readonly string[];
	readonly visualLines: readonly ComposerVisualLineEntry[];
	readonly findSpans: (logicalLine: string) => ReadonlyArray<TSpan>;
}

/**
 * Finds the chip span and its screen coordinates `(col, rowOffset)` under the mouse pointer in a multiline draft.
 */
export function hitTestComposerSpanAtMouse<
	TSpan extends { readonly start: number; readonly end: number },
>(
	params: ComposerVisualSliceGeometry<TSpan> & {
		readonly mouseX: number;
		readonly mouseY: number;
	},
): { readonly span: TSpan; readonly col: number; readonly rowOffset: number } | undefined {
	const { mouseX, mouseY, leftOffset, visibleRows, scrollOffset, lines, visualLines, findSpans } =
		params;
	if (mouseY < 1 || mouseY > visibleRows) return undefined;

	const vl = visualLines[scrollOffset + (mouseY - 1)];
	if (!vl) return undefined;

	const logicalLine = lines[vl.logicalLine] ?? "";
	const vlEnd = vl.startCol + vl.length;
	for (const span of findSpans(logicalLine)) {
		if (span.end <= vl.startCol || span.start >= vlEnd) continue;
		const sliceStart = Math.max(vl.startCol, span.start);
		const sliceEnd = Math.min(vlEnd, span.end);
		const colStart = leftOffset + visibleWidth(logicalLine.slice(vl.startCol, sliceStart));
		const colEnd = colStart + visibleWidth(logicalLine.slice(sliceStart, sliceEnd));
		if (mouseX >= colStart && mouseX < colEnd) {
			return { span, col: colStart, rowOffset: mouseY };
		}
	}
	return undefined;
}

function findSpanMatchingCursor<TSpan extends { readonly start: number; readonly end: number }>(
	spans: ReadonlyArray<TSpan>,
	line: string,
	cursorCol: number,
): TSpan | undefined {
	const inside = spans.find((s) => s.start <= cursorCol && cursorCol < s.end);
	if (inside) return inside;
	return spans.find(
		(s) =>
			s.end === cursorCol ||
			(cursorCol === s.end + 1 && line[s.end] === " " && cursorCol === line.length),
	);
}

/**
 * Finds the chip span and its screen coordinates `(col, rowOffset)` adjacent to the text caret in a multiline draft.
 */
export function hitTestComposerSpanAtCursor<
	TSpan extends { readonly start: number; readonly end: number },
>(
	params: ComposerVisualSliceGeometry<TSpan> & {
		readonly focused: boolean;
		readonly cursorLine: number;
		readonly cursorCol: number;
	},
): { readonly span: TSpan; readonly col: number; readonly rowOffset: number } | undefined {
	const {
		focused,
		leftOffset,
		visibleRows,
		scrollOffset,
		lines,
		cursorLine,
		cursorCol,
		visualLines,
		findSpans,
	} = params;
	if (!focused) return undefined;
	const line = lines[cursorLine] ?? "";
	if (!line) return undefined;
	const matched = findSpanMatchingCursor(findSpans(line), line, cursorCol);
	if (!matched) return undefined;

	const targetVlIdx = visualLines.findIndex(
		(vl) =>
			vl.logicalLine === cursorLine &&
			matched.start >= vl.startCol &&
			matched.start < vl.startCol + Math.max(1, vl.length),
	);
	const sliceFrom = targetVlIdx >= 0 ? visualLines[targetVlIdx]!.startCol : 0;
	const rawRowOffset = targetVlIdx >= 0 ? targetVlIdx - scrollOffset + 1 : 1;
	const rowOffset = Math.max(1, Math.min(visibleRows, rawRowOffset));
	return {
		span: matched,
		col: leftOffset + visibleWidth(line.slice(sliceFrom, matched.start)),
		rowOffset,
	};
}

const CTRL_ENTER_SEQUENCES = new Set([
	"\x1b[13;5u",
	"\x1b[27;5;13~",
	"\x1b[13;9u",
	"\x1b[27;9;13~",
]);
const ALT_ENTER_SEQUENCES = new Set(["\x1b\r", "\x1b\n"]);
const SHIFT_ENTER_SEQUENCES = new Set(["\x1b[13;2u", "\x1b[27;2;13~"]);

function isCtrlEnterData(data: string): boolean {
	return (
		CTRL_ENTER_SEQUENCES.has(data) ||
		matchesKey(data, "ctrl+enter") ||
		matchesKey(data, "ctrl+return") ||
		matchesKey(data, "super+enter") ||
		matchesKey(data, "super+return")
	);
}

function isAltEnterData(data: string): boolean {
	return (
		ALT_ENTER_SEQUENCES.has(data) ||
		matchesKey(data, "alt+enter") ||
		matchesKey(data, "alt+return")
	);
}

function isShiftEnterData(data: string): boolean {
	return (
		SHIFT_ENTER_SEQUENCES.has(data) ||
		matchesKey(data, "shift+enter") ||
		matchesKey(data, "shift+return")
	);
}

const HOST_EXACT_BUILTIN_SLASH_COMMANDS = new Set([
	"/settings",
	"/scoped-models",
	"/share",
	"/copy",
	"/session",
	"/changelog",
	"/hotkeys",
	"/fork",
	"/clone",
	"/tree",
	"/trust",
	"/logout",
	"/new",
	"/reload",
	"/debug",
	"/arminsayshi",
	"/dementedelves",
	"/resume",
	"/quit",
]);

const HOST_ARG_BUILTIN_SLASH_COMMANDS = new Set([
	"/model",
	"/thinking",
	"/export",
	"/import",
	"/bug",
	"/name",
	"/login",
	"/compact",
]);

/**
 * Returns `true` only for host `InteractiveMode` built-in slash commands handled directly in
 * `defaultEditor.onSubmit` (excluding skills `/skill:*`, prompt templates, extension commands,
 * and slash-prefixed paths/comments, which must route through `followUp` when queueing).
 */
export function isHostBuiltinInteractiveCommand(trimmedText: string): boolean {
	if (!trimmedText.startsWith("/")) return false;
	const spaceIdx = trimmedText.indexOf(" ");
	if (spaceIdx === -1) {
		return (
			HOST_EXACT_BUILTIN_SLASH_COMMANDS.has(trimmedText) ||
			HOST_ARG_BUILTIN_SLASH_COMMANDS.has(trimmedText)
		);
	}
	return HOST_ARG_BUILTIN_SLASH_COMMANDS.has(trimmedText.slice(0, spaceIdx));
}

/**
 * Returns `true` for `!cmd` / `!!cmd` interactive bash commands handled directly in `onSubmit`.
 */
export function isHostBashCommand(trimmedText: string): boolean {
	if (!trimmedText.startsWith("!")) return false;
	const command = trimmedText.startsWith("!!") ? trimmedText.slice(2).trim() : trimmedText.slice(1).trim();
	return command.length > 0;
}

/**
 * Classifies terminal `Enter` key chords with modifiers, respecting custom `tui.input.submit`
 * and `tui.input.newLine` keybindings when provided.
 */
export function classifyComposerEnterChord(
	data: string,
	options?: {
		readonly isSubmitKey?: boolean;
		readonly isNewLineKey?: boolean;
	},
): ComposerEnterChord {
	if (isCtrlEnterData(data)) return { kind: "ctrl-enter" };
	if (isAltEnterData(data)) return { kind: "alt-enter" };
	if (options?.isNewLineKey && !options?.isSubmitKey) return { kind: "shift-enter" };
	if (options?.isSubmitKey) return { kind: "plain-enter" };
	if (isShiftEnterData(data)) return { kind: "shift-enter" };
	if (data === "\r" || matchesKey(data, "enter") || matchesKey(data, "return")) {
		return { kind: "plain-enter" };
	}
	return { kind: "other" };
}

function resolveBusyTurnEnterDecision(params: {
	readonly chord: ComposerEnterChord;
	readonly expandedText: string;
	readonly hasQueuedMessages: boolean;
	readonly msSinceLastQueue: number;
	readonly midTurnEnterBehavior: "queue" | "steer";
}): ComposerMidTurnDecision {
	const { chord, expandedText, hasQueuedMessages, msSinceLastQueue, midTurnEnterBehavior } =
		params;
	const canSendQueued = hasQueuedMessages && msSinceLastQueue >= 1000;
	if (chord.kind === "ctrl-enter") {
		if (expandedText.length > 0) return { kind: "send-now-draft", expanded: expandedText };
		return canSendQueued ? { kind: "send-now-queued" } : { kind: "noop" };
	}
	if (chord.kind === "alt-enter") {
		if (expandedText.length === 0) return { kind: "noop" };
		return midTurnEnterBehavior === "steer"
			? { kind: "queue-followup" }
			: { kind: "submit-steer", expanded: expandedText };
	}
	if (chord.kind === "plain-enter") {
		if (expandedText.length === 0) {
			return canSendQueued ? { kind: "send-now-queued" } : { kind: "noop" };
		}
		if (!isHostBuiltinInteractiveCommand(expandedText) && midTurnEnterBehavior === "queue") {
			return { kind: "queue-followup" };
		}
	}
	return { kind: "passthrough" };
}

/**
 * Pure decision logic for handling `Enter` / `Ctrl+Enter` / `Alt+Enter` when idle or mid-turn.
 */
export function resolveComposerEnterDecision(params: {
	readonly chord: ComposerEnterChord;
	readonly isShowingAutocomplete: boolean;
	readonly hasBlockingModal: boolean;
	readonly isSessionIdle: boolean;
	readonly expandedText: string;
	readonly hasQueuedMessages: boolean;
	readonly msSinceLastQueue: number;
	readonly midTurnEnterBehavior: "queue" | "steer";
}): ComposerMidTurnDecision {
	const { chord, isShowingAutocomplete, hasBlockingModal, isSessionIdle, expandedText } = params;

	if (chord.kind === "other" || chord.kind === "shift-enter") {
		return { kind: "passthrough" };
	}
	if (isShowingAutocomplete || hasBlockingModal) {
		return chord.kind === "alt-enter" ? { kind: "insert-newline" } : { kind: "passthrough" };
	}
	if (!isSessionIdle) {
		return resolveBusyTurnEnterDecision(params);
	}
	if (chord.kind === "ctrl-enter") {
		return expandedText.length > 0 ? { kind: "submit-idle" } : { kind: "passthrough" };
	}
	if (chord.kind === "alt-enter") {
		return { kind: "insert-newline" };
	}
	return { kind: "passthrough" };
}

export function findComposerBorderHit(
	x: number,
	y: number,
	bottomBorderRow: number,
	topHits: readonly HitBox[],
	bottomHits: readonly HitBox[],
): HitBox | undefined {
	if (y === 0) return topHits.find((h) => x >= h.xStart && x < h.xEnd);
	if (y === bottomBorderRow) return bottomHits.find((h) => x >= h.xStart && x < h.xEnd);
	return undefined;
}

export function computeComposerWheelScroll(
	prevScroll: number,
	wheelDelta: number,
	visibleRows: number,
	visualLineCount: number,
): { readonly nextScroll: number; readonly changed: boolean } {
	const maxScroll = Math.max(0, visualLineCount - visibleRows);
	const nextScroll = Math.max(0, Math.min(maxScroll, prevScroll + wheelDelta));
	return { nextScroll, changed: nextScroll !== prevScroll };
}

const FAKE_CURSOR_START = "\x1b_pi:fc\x07";
const FAKE_CURSOR_END = "\x1b_pi:/fc\x07";

function consumeComposerCursorMarker(rawInner: string, rawIdx: number): string | undefined {
	if (rawInner.startsWith(CURSOR_MARKER, rawIdx)) return CURSOR_MARKER;
	if (rawInner.startsWith(FAKE_CURSOR_START, rawIdx)) return FAKE_CURSOR_START;
	if (rawInner.startsWith(FAKE_CURSOR_END, rawIdx)) return FAKE_CURSOR_END;
	return undefined;
}

/**
 * Decorates a visible wrapped Composer line slice with atomic tokens,
 * keeping cursor marker sequences outside styled spans.
 */
export function decorateComposerVisualSliceWithAtomicTokens(params: {
	readonly rawInner: string;
	readonly slice: ComposerVisualSlice | undefined;
	readonly findSpans: (logicalLine: string) => ReadonlyArray<{ readonly start: number; readonly end: number }>;
	readonly styleToken: (ctx: {
		readonly text: string;
		readonly token: string;
		readonly active: boolean;
	}) => string;
}): string {
	const { rawInner, slice, findSpans, styleToken } = params;
	if (!slice || !slice.logicalLine || slice.length <= 0) {
		return rawInner;
	}
	const vlEnd = slice.startCol + slice.length;
	const overlapping = findSpans(slice.logicalLine).filter(
		(span) => span.end > slice.startCol && span.start < vlEnd,
	);
	if (overlapping.length === 0) {
		return rawInner;
	}

	let out = "";
	let rawIdx = 0;
	let logicalOffset = 0;
	let spanPtr = 0;
	let styledRun = "";
	let styledSpan: { readonly start: number; readonly end: number } | undefined;

	const flushStyledRun = (): void => {
		if (!styledRun || !styledSpan) return;
		out += styleToken({
			text: styledRun,
			token: slice.logicalLine.slice(styledSpan.start, styledSpan.end),
			active: slice.cursorLine === slice.logicalLineIndex && slice.cursorCol === styledSpan.start,
		});
		styledRun = "";
	};

	while (rawIdx < rawInner.length && logicalOffset < slice.length) {
		const marker = consumeComposerCursorMarker(rawInner, rawIdx);
		if (marker) {
			flushStyledRun();
			out += marker;
			rawIdx += marker.length;
			continue;
		}
		const absCol = slice.startCol + logicalOffset;
		while (spanPtr < overlapping.length && overlapping[spanPtr]!.end <= absCol) {
			spanPtr += 1;
		}
		const candidate = overlapping[spanPtr];
		const activeSpan =
			candidate && absCol >= candidate.start && absCol < candidate.end ? candidate : undefined;
		if (activeSpan !== styledSpan) {
			flushStyledRun();
			styledSpan = activeSpan;
		}
		const ch = rawInner[rawIdx]!;
		if (styledSpan) styledRun += ch;
		else out += ch;
		rawIdx += 1;
		logicalOffset += 1;
	}

	flushStyledRun();
	return rawIdx < rawInner.length ? out + rawInner.slice(rawIdx) : out;
}

function buildHoverAtomicTokenHit(
	params: ComposerVisualSliceGeometry & {
		readonly pointer: ComposerPointerSnapshot;
		readonly topRow: number;
	},
): ComposerAtomicTokenHit | undefined {
	const hit = hitTestComposerSpanAtMouse({
		mouseX: params.pointer.x,
		mouseY: params.pointer.y,
		leftOffset: params.leftOffset,
		visibleRows: params.visibleRows,
		scrollOffset: params.scrollOffset,
		lines: params.lines,
		visualLines: params.visualLines,
		findSpans: params.findSpans,
	});
	if (!hit) return undefined;
	const vl = params.visualLines[params.scrollOffset + (hit.rowOffset - 1)];
	const token = vl ? (params.lines[vl.logicalLine] ?? "").slice(hit.span.start, hit.span.end) : "";
	if (!token) return undefined;
	const screenY = params.pointer.screenY ?? params.topRow + hit.rowOffset;
	return {
		start: hit.span.start,
		end: hit.span.end,
		token,
		col: hit.col,
		screenY,
		triggerBounds: {
			xStart: hit.col,
			xEnd: hit.col + visibleWidth(token),
			y: screenY,
		},
	};
}

function buildCaretAtomicTokenHit(
	params: ComposerVisualSliceGeometry & {
		readonly focused: boolean;
		readonly topRow: number;
		readonly cursorLine: number;
		readonly cursorCol: number;
	},
): ComposerAtomicTokenHit | undefined {
	const hit = hitTestComposerSpanAtCursor({
		focused: params.focused,
		leftOffset: params.leftOffset,
		visibleRows: params.visibleRows,
		scrollOffset: params.scrollOffset,
		lines: params.lines,
		cursorLine: params.cursorLine,
		cursorCol: params.cursorCol,
		visualLines: params.visualLines,
		findSpans: params.findSpans,
	});
	if (!hit) return undefined;
	const token = (params.lines[params.cursorLine] ?? "").slice(hit.span.start, hit.span.end);
	if (!token) return undefined;
	return {
		start: hit.span.start,
		end: hit.span.end,
		token,
		col: hit.col,
		screenY: params.topRow + hit.rowOffset,
	};
}

/**
 * Computes a consistent hover/caret snapshot for Composer atomic tokens,
 * preserving screen pointer coordinates for the `Hover Popup` safe-triangle corridor.
 */
export function resolveComposerAtomicTokenHits(
	params: Omit<ComposerVisualSliceGeometry, "findSpans"> & {
		readonly hovered: boolean;
		readonly pointer?: ComposerPointerSnapshot;
		readonly topRow: number;
		readonly focused: boolean;
		readonly cursorLine: number;
		readonly cursorCol: number;
		readonly findSpans?: ComposerVisualSliceGeometry["findSpans"];
	},
): ComposerPointerInfo {
	const { hovered, pointer, findSpans } = params;
	const hoveredToken =
		hovered && pointer && findSpans
			? buildHoverAtomicTokenHit({ ...params, pointer, findSpans })
			: undefined;
	const caretToken = findSpans ? buildCaretAtomicTokenHit({ ...params, findSpans }) : undefined;
	return {
		hovered,
		screenX: hovered ? pointer?.screenX : undefined,
		screenY: hovered ? pointer?.screenY : undefined,
		hoveredToken,
		caretToken,
	};
}

export function resolveComposerBorderMouseAction(params: {
	readonly event: TuiMouseEvent;
	readonly bottomBorderRow: number;
	readonly topHits: readonly HitBox[];
	readonly bottomHits: readonly HitBox[];
}): TuiMouseEventResult | undefined {
	const { event, bottomBorderRow, topHits, bottomHits } = params;
	if (event.button !== "left" || (event.y !== 0 && event.y !== bottomBorderRow)) {
		return undefined;
	}
	const hit = findComposerBorderHit(event.x, event.y, bottomBorderRow, topHits, bottomHits);
	if (event.type === "press") return hit ? { handled: true, focus: true, render: false } : undefined;
	if (event.type === "click") {
		if (hit) {
			hit.onClick();
			return { handled: true, focus: true, render: true };
		}
		return { handled: true, focus: true };
	}
	return undefined;
}

export function resolveComposerBodyOrMarginMouseAction(params: {
	readonly event: TuiMouseEvent;
	readonly visibleRows: number;
	readonly leftOffset: number;
	readonly innerWidth: number;
	readonly hoverStateChanged: boolean;
	readonly onBodyClick: () => void;
	readonly onEmptyPlaceholderClick: () => boolean;
}): TuiMouseEventResult | undefined {
	const {
		event,
		visibleRows,
		leftOffset,
		innerWidth,
		hoverStateChanged,
		onBodyClick,
		onEmptyPlaceholderClick,
	} = params;
	if (event.type === "click" && event.y >= 1 && event.y <= visibleRows) {
		onBodyClick();
		if (event.button === "left" && event.y === 1 && onEmptyPlaceholderClick()) {
			return { handled: true, focus: true, render: true };
		}
	}
	const outsideAutocomplete = event.x < leftOffset || event.x >= leftOffset + innerWidth;
	if (event.y >= visibleRows + 2 && event.type !== "wheel" && outsideAutocomplete) {
		if (event.type === "click") {
			return { handled: true, focus: true, ...(hoverStateChanged ? { render: true } : {}) };
		}
		return hoverStateChanged ? { handled: true, render: true } : undefined;
	}
	return undefined;
}
