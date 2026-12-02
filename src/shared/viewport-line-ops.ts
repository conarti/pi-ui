import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	compositeTuiLine,
	getPngDimensions,
	sliceByColumn,
	stripTerminalSequences,
	visibleWidth,
	type TUI,
	type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { getThemeSurfacePalette, themeFgRgb } from "./ansi.ts";
import {
	getRenderedOverlayLayouts,
	getTopmostVisibleOverlay,
	type LayoutRect,
	type RenderedOverlayLayout,
} from "./host-tui-tree.ts";

const KITTY_IMAGE_SEQ_RE = /\x1b_G[^\x1b]*\x1b\\/g;
const ITERM2_IMAGE_SEQ_RE = /(?:\x1b\[\d+A)?\x1b\]1337;File=[^\x07]*\x07/g;
const GRAPH_SEG = new Intl.Segmenter("en", { granularity: "grapheme" });
const ANCHOR_LINES = 2;
const TIE_BREAK_LINES = 200;

function applyColonSubParams(tok: string, currentBg: string): string {
	const sub = tok.split(":").map((s) => (s === "" ? 0 : Number(s)));
	const lead = sub[0] ?? 0;
	if (lead === 0 || lead === 49) return "";
	if (lead === 48 && sub[1] === 5 && sub[2] !== undefined) {
		return `\x1b[48;5;${sub[2]}m`;
	}
	if (lead === 48 && sub[1] === 2) {
		const baseIdx = sub.length >= 6 ? 3 : 2;
		const r = sub[baseIdx];
		const g = sub[baseIdx + 1];
		const b = sub[baseIdx + 2];
		if (r !== undefined && g !== undefined && b !== undefined) {
			return `\x1b[48;2;${r};${g};${b}m`;
		}
	}
	return currentBg;
}

function applyExtendedColorToken(
	code: number,
	tokens: readonly string[],
	index: number,
	currentBg: string,
): { bg: string; step: number } {
	const mode = tokens[index + 1] !== undefined ? Number(tokens[index + 1]) : -1;
	if (mode === 5 && tokens[index + 2] !== undefined) {
		const bg = code === 48 ? `\x1b[48;5;${Number(tokens[index + 2])}m` : currentBg;
		return { bg, step: 3 };
	}
	if (
		mode === 2 &&
		tokens[index + 2] !== undefined &&
		tokens[index + 3] !== undefined &&
		tokens[index + 4] !== undefined
	) {
		const bg =
			code === 48
				? `\x1b[48;2;${Number(tokens[index + 2])};${Number(tokens[index + 3])};${Number(tokens[index + 4])}m`
				: currentBg;
		return { bg, step: 5 };
	}
	return { bg: currentBg, step: 1 };
}

function applySgrSequence(rawParams: string, currentBg: string): string {
	let activeBg = currentBg;
	const tokens = rawParams.length === 0 ? ["0"] : rawParams.split(";");
	let k = 0;
	while (k < tokens.length) {
		const tok = tokens[k] ?? "";
		if (tok.includes(":")) {
			activeBg = applyColonSubParams(tok, activeBg);
			k += 1;
			continue;
		}
		const code = tok === "" ? 0 : Number(tok);
		if (code === 0 || code === 49) {
			activeBg = "";
			k += 1;
		} else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) {
			activeBg = `\x1b[${code}m`;
			k += 1;
		} else if (code === 38 || code === 48 || code === 58) {
			const next = applyExtendedColorToken(code, tokens, k, activeBg);
			activeBg = next.bg;
			k += next.step;
		} else {
			k += 1;
		}
	}
	return activeBg;
}

function consumeEscapeAt(
	line: string,
	index: number,
	currentBg: string,
): { nextIndex: number; activeBg: string } {
	const next = line[index + 1];
	const tail = line.slice(index);
	if (next === "[") {
		const csi = /^\x1b\[([0-9;:?<=>]*)([A-Za-z])/.exec(tail);
		if (csi) {
			const raw = csi[1] ?? "";
			const activeBg =
				csi[2] === "m" && !/^[?<=>]/.test(raw) ? applySgrSequence(raw, currentBg) : currentBg;
			return { nextIndex: index + csi[0].length, activeBg };
		}
	} else if (next === "]") {
		const osc = /^\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/.exec(tail);
		if (osc) return { nextIndex: index + osc[0].length, activeBg: currentBg };
	} else if (next === "_") {
		const apc = /^\x1b_[^\x1b]*\x1b\\/.exec(tail);
		if (apc) return { nextIndex: index + apc[0].length, activeBg: currentBg };
	}
	return { nextIndex: index + Math.min(2, line.length - index), activeBg: currentBg };
}

export function extractActiveBgSgrAtColumn(line: string, targetCol: number): string {
	if (!line.includes("\x1b[")) return "";
	let activeBg = "";
	let col = 0;
	let i = 0;

	while (i < line.length) {
		if (line.charCodeAt(i) === 0x1b) {
			const consumed = consumeEscapeAt(line, i, activeBg);
			activeBg = consumed.activeBg;
			i = consumed.nextIndex;
			continue;
		}
		if (col >= targetCol) break;

		const nextEsc = line.indexOf("\x1b", i);
		const plainSlice = nextEsc === -1 ? line.slice(i) : line.slice(i, nextEsc);
		for (const seg of GRAPH_SEG.segment(plainSlice)) {
			if (col >= targetCol) return activeBg;
			col += visibleWidth(seg.segment);
		}
		i = nextEsc === -1 ? line.length : nextEsc;
	}

	return activeBg;
}

export function stripInlineImageSequences(line: string): string {
	return line.replace(KITTY_IMAGE_SEQ_RE, "").replace(ITERM2_IMAGE_SEQ_RE, "");
}

function resolveKittyVerticalBounds(
	controlsRaw: string,
	line: string,
	payloadStart: number,
): { curY: number; curH: number | undefined } {
	const yMatch = /(?:^|,)y=(\d+)(?:,|$)/.exec(controlsRaw);
	const hMatch = /(?:^|,)h=(\d+)(?:,|$)/.exec(controlsRaw);
	const curY = yMatch ? Number.parseInt(yMatch[1]!, 10) : 0;
	const curH = hMatch ? Number.parseInt(hMatch[1]!, 10) : undefined;
	if (curH !== undefined) return { curY, curH };

	const payloadEnd = line.indexOf("\x1b\\", payloadStart);
	if (payloadEnd <= payloadStart) return { curY, curH: undefined };
	const headerSlice = line.slice(payloadStart, Math.min(payloadEnd, payloadStart + 64));
	const dims = getPngDimensions(headerSlice);
	if (dims && dims.heightPx > 0) {
		return { curY: 0, curH: dims.heightPx };
	}
	return { curY, curH: undefined };
}

export function cropKittyLineBelowSticky(
	line: string,
	coveredRows: number,
	maxVisibleRows: number,
): string | undefined {
	if (coveredRows <= 0 || maxVisibleRows <= 0 || !line.includes("\x1b_G")) {
		return undefined;
	}
	const match = /\x1b_G([^;]*);/.exec(line);
	if (!match) return undefined;

	const controlsRaw = match[1] ?? "";
	const rowsMatch = /(?:^|,)r=(\d+)(?:,|$)/.exec(controlsRaw);
	const currentRows = rowsMatch ? Number.parseInt(rowsMatch[1]!, 10) : 0;
	if (currentRows <= coveredRows) return undefined;

	const uncoveredRows = Math.min(maxVisibleRows, currentRows - coveredRows);
	if (uncoveredRows <= 0) return undefined;

	const { curY, curH } = resolveKittyVerticalBounds(
		controlsRaw,
		line,
		match.index + match[0].length,
	);
	const controls = controlsRaw.split(",").filter((c) => c.length > 0 && !/^[yhr]=/.test(c));
	if (curH !== undefined && curH > 0) {
		const nextY = curY + Math.floor((curH * coveredRows) / currentRows);
		const nextEnd = curY + Math.ceil((curH * (coveredRows + uncoveredRows)) / currentRows);
		const nextH = Math.max(1, Math.min(curY + curH, nextEnd) - nextY);
		controls.push(`y=${nextY}`, `h=${nextH}`);
	}
	controls.push(`r=${uncoveredRows}`);

	return `${line.slice(0, match.index)}\x1b_G${controls.join(",")};${line.slice(match.index + match[0].length)}`;
}

function stripItermUpwardBleed(line: string, rowOffsetFromStickyBottom: number): string {
	const itermIdx = line.indexOf("\x1b]1337;File=");
	if (itermIdx === -1) return line;
	const moveUpMatch = /\x1b\[(\d+)A$/.exec(line.slice(0, itermIdx));
	const moveUpRows = moveUpMatch ? Number.parseInt(moveUpMatch[1]!, 10) : 0;
	return moveUpRows > rowOffsetFromStickyBottom ? stripInlineImageSequences(line) : line;
}

function isInlineImageLine(line: string): boolean {
	return line.includes("\x1b_G") || line.includes("\x1b]1337;File=");
}

export interface StickyCompositeInput {
	readonly screen: readonly string[];
	readonly visibleLines: readonly string[];
	readonly boxRect: LayoutRect;
	readonly stickyWidth: number;
	readonly totalWidth: number;
}

function relocateKittyBelowSticky(
	result: string[],
	relocatedKittyLine: string | undefined,
	stickyBottom: number,
	boxBottom: number,
	input: StickyCompositeInput,
): void {
	if (!relocatedKittyLine || stickyBottom < 0 || stickyBottom >= boxBottom) return;
	const targetLine = result[stickyBottom] ?? "";
	if (
		!isInlineImageLine(targetLine) &&
		stripTerminalSequences(sliceByColumn(targetLine, input.boxRect.x, input.stickyWidth, true)).trim() === ""
	) {
		result[stickyBottom] = relocatedKittyLine;
	}
}

export function compositeStickyLines(input: StickyCompositeInput): string[] {
	const { screen, visibleLines, boxRect, stickyWidth, totalWidth } = input;
	const visibleCount = Math.min(visibleLines.length, boxRect.height);
	const result = [...screen];
	const boxBottom = Math.min(result.length, boxRect.y + boxRect.height);
	const stickyBottom = boxRect.y + visibleCount;
	let relocatedKittyLine: string | undefined;

	for (let i = 0; i < visibleCount; i++) {
		const row = boxRect.y + i;
		if (row < 0 || row >= result.length) continue;
		const origRow = result[row] ?? "";
		if (stickyBottom < boxBottom && origRow.includes("\x1b_G")) {
			const cropped = cropKittyLineBelowSticky(origRow, stickyBottom - row, boxBottom - stickyBottom);
			if (cropped) relocatedKittyLine = cropped;
		}
		result[row] = compositeTuiLine(
			stripInlineImageSequences(origRow),
			visibleLines[i]!,
			boxRect.x,
			stickyWidth,
			totalWidth,
		);
	}

	relocateKittyBelowSticky(result, relocatedKittyLine, stickyBottom, boxBottom, input);

	for (let row = stickyBottom; row < boxBottom; row++) {
		const line = result[row];
		if (line && line.includes("\x1b]1337;File=")) {
			result[row] = stripItermUpwardBleed(line, row - stickyBottom);
		}
	}
	return result;
}

function applyRailBg(seg: string, bg: string): string {
	return bg ? `${bg}${seg.replace(/\x1b\[(?:0|49)m/g, (m) => `${m}${bg}`)}` : `\x1b[49m${seg}`;
}

export function compositeRailLineOverBase(
	baseRow: string,
	rawRailLine: string,
	railStartCol: number,
	railColumns: number,
	totalWidth: number,
): string {
	const isImgRow = isInlineImageLine(baseRow);
	const plainRail = stripTerminalSequences(rawRailLine);
	const leadingBlank = plainRail.startsWith(" ") && plainRail.length >= 2;
	const targetCol = leadingBlank ? railStartCol + 1 : railStartCol;
	const targetWidth = leadingBlank ? railColumns - 1 : railColumns;
	const trimmedRail = leadingBlank ? sliceByColumn(rawRailLine, 1, targetWidth, true) : rawRailLine;
	const bgStart = !isImgRow ? extractActiveBgSgrAtColumn(baseRow, targetCol) : "";
	const bgSecond =
		!isImgRow && !leadingBlank ? extractActiveBgSgrAtColumn(baseRow, targetCol + 1) : bgStart;
	/* pi-tui extractSegments does not reset trailing SGR without a printable char before beforePad */
	const safeBaseRow =
		!isImgRow && baseRow.includes("\x1b[") && visibleWidth(baseRow) < targetCol
			? `${baseRow}${bgStart ? `\x1b[0m${bgStart}` : "\x1b[0m"} `
			: baseRow;
	let railOverlay: string;
	if (bgStart === bgSecond) {
		railOverlay = bgStart ? applyRailBg(trimmedRail, bgStart) : trimmedRail;
	} else {
		const left = applyRailBg(sliceByColumn(rawRailLine, 0, 1, true), bgStart);
		const right = applyRailBg(sliceByColumn(rawRailLine, 1, 1, true), bgSecond);
		railOverlay = `${left}${right}`;
	}
	return compositeTuiLine(safeBaseRow, railOverlay, targetCol, targetWidth, totalWidth);
}

export interface ScrollArrowsCompositeInput {
	readonly baseScreen: readonly string[];
	readonly existingResult: string[] | undefined;
	readonly boxRect: LayoutRect;
	readonly stickyRect: (LayoutRect & { readonly pushOffset: number }) | undefined;
	readonly scrollTop: number;
	readonly contentHeight: number;
	readonly bottomArrowHovered: boolean;
	readonly theme: Theme | undefined;
	readonly totalWidth: number;
}

export interface ScrollArrowsCompositeResult {
	readonly result: string[] | undefined;
	readonly bottomArrowHit?: {
		readonly x: number;
		readonly y: number;
		readonly xStart: number;
		readonly xEnd: number;
	};
	readonly notAtBottom: boolean;
}

function buildIndicatorGlyph(
	arrow: "▲" | "▼",
	bgAtArrow: string,
	theme: Theme | undefined,
	hovered: boolean,
): string {
	const prefix = bgAtArrow || "\x1b[49m";
	if (!theme) return `${prefix}\x1b[38;2;104;118;142m${arrow}\x1b[39m`;
	if (arrow === "▲") return `${prefix}${theme.fg("dim", arrow)}`;
	if (hovered) {
		const palette = getThemeSurfacePalette(theme);
		return `${prefix}${themeFgRgb(theme, palette.accentBright, arrow)}`;
	}
	return `${prefix}${theme.fg("muted", arrow)}`;
}

function compositeSingleArrow(
	input: ScrollArrowsCompositeInput,
	existingResult: string[] | undefined,
	row: number,
	arrowCol: number,
	arrow: "▲" | "▼",
): { result: string[] | undefined; applied: boolean } {
	const lines = existingResult ?? input.baseScreen;
	if (row < 0 || row >= lines.length) return { result: existingResult, applied: false };
	const baseRow = lines[row] ?? "";
	if (isInlineImageLine(baseRow)) return { result: existingResult, applied: false };
	const result = existingResult ?? [...input.baseScreen];
	const hovered = arrow === "▼" && input.bottomArrowHovered;
	const glyph = buildIndicatorGlyph(arrow, extractActiveBgSgrAtColumn(baseRow, arrowCol), input.theme, hovered);
	result[row] = compositeTuiLine(baseRow, glyph, arrowCol, 1, input.totalWidth);
	return { result, applied: true };
}

function resolveTopArrowRow(
	boxRect: LayoutRect,
	stickyRect: (LayoutRect & { readonly pushOffset: number }) | undefined,
): number {
	if (!stickyRect) return boxRect.y;
	return stickyRect.pushOffset === 0 ? stickyRect.y + stickyRect.height : -1;
}

export function compositeScrollArrowLines(
	input: ScrollArrowsCompositeInput,
): ScrollArrowsCompositeResult {
	const { boxRect, stickyRect, scrollTop, contentHeight } = input;
	let result = input.existingResult;
	const arrowCol = boxRect.x + Math.floor((boxRect.width - 1) / 2);
	const bottomRow = boxRect.y + boxRect.height - 1;
	const canShow = boxRect.width >= 16 && boxRect.height >= 4;

	if (canShow && scrollTop > 0) {
		const topArrowRow = resolveTopArrowRow(boxRect, stickyRect);
		if (topArrowRow >= boxRect.y && topArrowRow < bottomRow) {
			result = compositeSingleArrow(input, result, topArrowRow, arrowCol, "▲").result;
		}
	}

	let bottomArrowHit: ScrollArrowsCompositeResult["bottomArrowHit"];
	const notAtBottom = contentHeight > boxRect.height && scrollTop < contentHeight - boxRect.height;
	if (canShow && notAtBottom) {
		const bottomPass = compositeSingleArrow(input, result, bottomRow, arrowCol, "▼");
		result = bottomPass.result;
		if (bottomPass.applied) {
			bottomArrowHit = {
				x: arrowCol,
				y: bottomRow,
				xStart: Math.max(boxRect.x, arrowCol - 1),
				xEnd: Math.min(boxRect.x + boxRect.width - 1, arrowCol + 1),
			};
		}
	}

	return { result, bottomArrowHit, notAtBottom };
}

function maskSingleRowOverlays(
	preLine: string,
	postLine: string,
	row: number,
	overlayLayouts: readonly RenderedOverlayLayout[],
	totalWidth: number,
): string | undefined {
	let line = postLine;
	let patched = false;
	for (const ov of overlayLayouts) {
		if (!ov || ov.width <= 0 || row < ov.row || row >= ov.row + ov.height) continue;
		const col = Math.max(0, ov.col);
		const span = Math.min(ov.width, totalWidth - col);
		if (span <= 0) continue;
		line = compositeTuiLine(line, sliceByColumn(preLine, col, span, true), col, span, totalWidth);
		patched = true;
	}
	return patched ? line : undefined;
}

export function maskOverlaySelectionLines(
	preSelection: readonly string[],
	postSelection: string[],
	overlayLayouts: readonly RenderedOverlayLayout[],
	totalWidth: number,
): string[] {
	if (overlayLayouts.length === 0) return postSelection;
	let out: string[] | undefined;
	for (let row = 0; row < postSelection.length; row++) {
		const preLine = preSelection[row];
		const postLine = postSelection[row];
		if (preLine === undefined || postLine === undefined || preLine === postLine) continue;
		const masked = maskSingleRowOverlays(preLine, postLine, row, overlayLayouts, totalWidth);
		if (masked !== undefined) {
			if (!out) out = [...postSelection];
			out[row] = masked;
		}
	}
	return out ?? postSelection;
}

export interface ChromeSelectionMaskInput {
	readonly preSelection: readonly string[];
	readonly postSelection: string[];
	readonly boxRect: LayoutRect;
	readonly stickyRect: LayoutRect | undefined;
	readonly railRect: LayoutRect | undefined;
	readonly railColumns: number;
	readonly totalWidth: number;
}

function maskChromeSelectionRow(
	row: number,
	preLine: string,
	postLine: string,
	input: ChromeSelectionMaskInput,
): string | undefined {
	const { boxRect, stickyRect, railRect, railColumns, totalWidth } = input;
	if (stickyRect && row >= stickyRect.y && row < stickyRect.y + stickyRect.height) {
		return stickyRect.width >= boxRect.width
			? preLine
			: compositeTuiLine(
					postLine,
					sliceByColumn(preLine, stickyRect.x, stickyRect.width, true),
					stickyRect.x,
					stickyRect.width,
					totalWidth,
				);
	}
	if (railRect && row >= railRect.y && row < railRect.y + railRect.height) {
		const span = Math.min(railColumns, totalWidth - railRect.x);
		if (span > 0) {
			return compositeTuiLine(
				postLine,
				sliceByColumn(preLine, railRect.x, span, true),
				railRect.x,
				span,
				totalWidth,
			);
		}
	}
	return undefined;
}

export function maskChromeSelectionLines(input: ChromeSelectionMaskInput): string[] {
	const { preSelection, postSelection, boxRect, stickyRect, railRect } = input;
	if (!stickyRect && !railRect) return postSelection;

	let out: string[] | undefined;
	const startRow = Math.max(0, boxRect.y);
	const endRow = Math.min(postSelection.length, boxRect.y + boxRect.height);

	for (let row = startRow; row < endRow; row++) {
		const preLine = preSelection[row];
		const postLine = postSelection[row];
		if (preLine === undefined || postLine === undefined || preLine === postLine) continue;
		const masked = maskChromeSelectionRow(row, preLine, postLine, input);
		if (masked !== undefined) {
			if (!out) out = [...postSelection];
			out[row] = masked;
		}
	}

	return out ?? postSelection;
}

function hasText(line: string | undefined): boolean {
	return line !== undefined && stripTerminalSequences(line).trim().length > 0;
}

function matchingRun(
	before: readonly string[],
	row: number,
	after: readonly string[],
	start: number,
	limit: number,
): number {
	let length = 0;
	while (
		length < limit &&
		row + length < before.length &&
		before[row + length] === after[start + length]
	) {
		length++;
	}
	return length;
}

function bestAnchorStart(
	before: readonly string[],
	row: number,
	after: readonly string[],
	candidates: readonly number[],
): number | undefined {
	let best: number | undefined;
	let bestRun = 0;
	for (const start of candidates) {
		const run = matchingRun(before, row, after, start, TIE_BREAK_LINES);
		if (run < ANCHOR_LINES) continue;
		const closerTie =
			run === bestRun && best !== undefined && Math.abs(start - row) < Math.abs(best - row);
		if (best === undefined || run > bestRun || closerTie) {
			best = start;
			bestRun = run;
		}
	}
	return best;
}

/**
 * Computes the new `scrollTop` that keeps an anchored reading line at the same screen row
 * after cards above it collapse or expand.
 */
export function findAnchorTop(
	before: readonly string[],
	top: number,
	height: number,
	after: readonly string[],
): number | undefined {
	const starts = new Map<string, number[]>();
	after.forEach((line, index) => {
		const list = starts.get(line);
		if (list) list.push(index);
		else starts.set(line, [index]);
	});
	const bottom = Math.min(before.length, top + Math.max(1, height));
	for (let candidate = 0; candidate < bottom; candidate++) {
		const row = candidate < bottom - top ? top + candidate : bottom - candidate - 1;
		if (row + ANCHOR_LINES > before.length) continue;
		if (!hasText(before[row]) && !hasText(before[row + 1])) continue;
		const best = bestAnchorStart(before, row, after, starts.get(before[row]!) ?? []);
		if (best !== undefined) return Math.max(0, best - (row - top));
	}
	return undefined;
}

export interface RawSgrMouse {
	readonly button: number;
	readonly x: number;
	readonly y: number;
	readonly release: boolean;
}

export interface WheelMouseEventLike {
	readonly type?: string;
	readonly screenX?: number;
	readonly screenY?: number;
	readonly wheelDelta?: number;
	readonly button?: string;
	readonly shift?: boolean;
	readonly alt?: boolean;
	readonly ctrl?: boolean;
}

export type AltScreenHookTarget = TUI & {
	scrollToEndIndicatorRect?: { readonly row: number; readonly column: number; readonly width: number };
	mouseCapture?: unknown;
	mousePressTarget?: unknown;
	scrollbarDrag?: unknown;
	selectionPressActive?: boolean;
	clearTextSelection?(): void;
	getSelectionBounds?(): { start?: { scrollView?: unknown } } | undefined;
};

export interface ChromeMouseEventParams {
	readonly type: TuiMouseEvent["type"];
	readonly button: TuiMouseEvent["button"];
	readonly localX: number;
	readonly localY: number;
	readonly raw: RawSgrMouse;
	readonly width: number;
	readonly height: number;
}

export function isPointInRect(rect: LayoutRect | undefined, x: number, y: number): boolean {
	return Boolean(
		rect && x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height,
	);
}

export function decodeButtonName(button: number): "left" | "middle" | "right" | "none" {
	const code = button & 3;
	return code === 0 ? "left" : code === 1 ? "middle" : code === 2 ? "right" : "none";
}

export function createChromeMouseEvent(params: ChromeMouseEventParams): TuiMouseEvent {
	const { type, button, localX, localY, raw, width, height } = params;
	return {
		type,
		button,
		x: localX,
		y: localY,
		screenX: raw.x,
		screenY: raw.y,
		width,
		height,
		shift: (raw.button & 4) !== 0,
		alt: (raw.button & 8) !== 0,
		ctrl: (raw.button & 16) !== 0,
		...(type === "click" ? { clickCount: 1 } : {}),
	};
}

export function isCoveredByScrollToEndIndicator(
	self: AltScreenHookTarget,
	screenX: number,
	screenY: number,
): boolean {
	const rect = self.scrollToEndIndicatorRect;
	if (!rect) return false;
	return screenY === rect.row && screenX >= rect.column && screenX < rect.column + rect.width;
}

export function forwardWheelToTopmostModal(
	self: { requestRender?: () => void },
	event: WheelMouseEventLike & { readonly screenX: number; readonly screenY: number },
): boolean {
	const topmostModal = getTopmostVisibleOverlay(self);
	if (!topmostModal) return false;
	const layout = getRenderedOverlayLayouts(self).find((item) => item.entry === topmostModal);
	const modalComp = topmostModal.component as
		| { handleMouse?: (ev: unknown) => { handled?: boolean; render?: boolean } | undefined }
		| undefined;
	if (layout && typeof modalComp?.handleMouse === "function") {
		const res = modalComp.handleMouse({
			...event,
			x: event.screenX - layout.col,
			y: event.screenY - layout.row,
			width: layout.width,
			height: layout.height,
		});
		if (res?.render) {
			self.requestRender?.();
		}
	}
	return true;
}
