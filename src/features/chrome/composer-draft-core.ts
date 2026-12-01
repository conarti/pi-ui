import { matchesKey, visibleWidth } from "@earendil-works/pi-tui";
import type { ComposerVisualSlice } from "../../shared/composer-port.ts";
import { computeOuterCanvasMargin } from "../../shared/fullscreen-layout.ts";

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
 * Вычисляет максимальное число видимых строк многострочного черновика Composer:
 * `clamp(4, floor(termRows * 0.35), 10)`.
 */
export function computeComposerMaxVisibleLines(termRows: number): number {
	const safeRows = Number.isFinite(termRows) ? Math.max(1, Math.floor(termRows)) : 24;
	return Math.max(4, Math.min(10, Math.floor(safeRows * 0.35)));
}

/**
 * Проверяет актуальность транзиентной подсказки верхней рамки Composer по времени.
 */
export function resolveActiveTransientHint(
	hint: ComposerTransientHint | undefined,
	now: number,
): { readonly active: ComposerTransientHint | undefined; readonly expired: boolean } {
	if (!hint) return { active: undefined, expired: false };
	if (now > hint.expiresAt) return { active: undefined, expired: true };
	return { active: hint, expired: false };
}

/**
 * Склеивает разорванные на границе чанка префиксы `\x1b[200~`, чтобы хостовый `Editor`
 * корректно входил в режим `isInPaste` без утечки управляющих байтов в черновик.
 */
export function reassemblePasteStartPrefix(
	rawData: string,
	isInPaste: boolean,
	pendingPrefix: string,
): { readonly data: string; readonly nextPendingPrefix: string } {
	let data = rawData;
	let nextPendingPrefix = pendingPrefix;
	if (!isInPaste && nextPendingPrefix.length > 0) {
		data = `${nextPendingPrefix}${rawData}`;
		nextPendingPrefix = "";
	}
	if (!isInPaste && data.length > 0 && !data.includes(BRACKETED_PASTE_START)) {
		for (
			let prefixLen = Math.min(BRACKETED_PASTE_START.length - 1, data.length);
			prefixLen >= 2;
			prefixLen -= 1
		) {
			if (data.endsWith(BRACKETED_PASTE_START.slice(0, prefixLen))) {
				nextPendingPrefix = data.slice(-prefixLen);
				data = data.slice(0, -prefixLen);
				break;
			}
		}
	}
	return { data, nextPendingPrefix };
}

/**
 * Разделяет склеенные в одном чанке завершение текущей вставки `\x1b[201~` и хвост
 * следующего ввода/вставки, предотвращая сброс `pasteBuffer` в хостовом `Editor`.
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
 * Склеивает базовые графемные/словесные сегменты внутри диапазонов атомарных `Prompt Chip`.
 */
export function mergeAtomicTokenSegments(
	baseSegments: Iterable<Intl.SegmentData>,
	spans: ReadonlyArray<{ readonly start: number; readonly end: number }>,
	text: string,
): Intl.SegmentData[] {
	const merged: Intl.SegmentData[] = [];
	let spanIdx = 0;
	for (const seg of baseSegments) {
		while (spanIdx < spans.length && spans[spanIdx]!.end <= seg.index) {
			spanIdx += 1;
		}
		const span = spanIdx < spans.length ? spans[spanIdx] : undefined;
		if (span && seg.index >= span.start && seg.index < span.end) {
			if (seg.index === span.start) {
				merged.push({
					segment: text.slice(span.start, span.end),
					index: span.start,
					input: text,
				});
			}
		} else {
			merged.push(seg);
		}
	}
	return merged;
}

/**
 * Чистый расчёт позиции каретки при переходе на слово влево с учётом атомарных чипов.
 */
export function computeAtomicWordBackwardStep(
	line: string,
	cursorCol: number,
	spans: ReadonlyArray<{ readonly start: number; readonly end: number }>,
):
	| { readonly kind: "jump-to-span"; readonly targetCol: number }
	| { readonly kind: "delegate-with-floor"; readonly minCol: number } {
	let nonWsCol = cursorCol;
	while (nonWsCol > 0 && /\s/u.test(line[nonWsCol - 1] ?? "")) {
		if (spans.some((s) => s.end === nonWsCol)) break;
		nonWsCol -= 1;
	}
	const hitSpan = spans.find((s) => s.start < nonWsCol && nonWsCol <= s.end);
	if (hitSpan) {
		return { kind: "jump-to-span", targetCol: hitSpan.start };
	}
	const minCol = spans.reduce(
		(maxEnd, s) => (s.end <= nonWsCol && s.end > maxEnd ? s.end : maxEnd),
		0,
	);
	return { kind: "delegate-with-floor", minCol };
}

/**
 * Чистый расчёт позиции каретки при переходе на слово вправо с учётом атомарных чипов.
 */
export function computeAtomicWordForwardStep(
	line: string,
	cursorCol: number,
	spans: ReadonlyArray<{ readonly start: number; readonly end: number }>,
):
	| { readonly kind: "jump-to-span"; readonly targetCol: number }
	| { readonly kind: "delegate-with-ceiling"; readonly maxCol: number } {
	let nonWsCol = cursorCol;
	while (nonWsCol < line.length && /\s/u.test(line[nonWsCol] ?? "")) {
		if (spans.some((s) => s.start === nonWsCol)) break;
		nonWsCol += 1;
	}
	const hitSpan = spans.find((s) => s.start <= nonWsCol && nonWsCol < s.end);
	if (hitSpan) {
		return { kind: "jump-to-span", targetCol: hitSpan.end };
	}
	const maxCol = spans.reduce(
		(minStart, s) => (s.start > nonWsCol && s.start < minStart ? s.start : minStart),
		line.length,
	);
	return { kind: "delegate-with-ceiling", maxCol };
}

/**
 * Вычисляет текст вставки для любого вида `Prompt Chip` (`Image`, `Paste`, `Quote`)
 * с едиными одиночными пробелами вокруг и смещением каретки перед правым текстом.
 */
export function computeChipAutoSpaceInsertion(
	token: string,
	beforeChar: string,
	afterChar: string,
	options?: { readonly trailingSpace?: boolean },
): { readonly textToInsert: string; readonly stepCursorLeft: boolean } | undefined {
	if (!token) return undefined;
	const alwaysTrailSpace = options?.trailingSpace ?? true;
	const lead = beforeChar && !/\s/u.test(beforeChar) ? " " : "";
	const trail = alwaysTrailSpace
		? !afterChar || !/\s/u.test(afterChar)
			? " "
			: ""
		: afterChar && !/\s/u.test(afterChar)
			? " "
			: "";
	const stepCursorLeft = Boolean(afterChar && !/\s/u.test(afterChar) && trail === " ");
	return {
		textToInsert: `${lead}${token}${trail}`,
		stepCursorLeft,
	};
}

/**
 * Вычисляет новую строку и позицию каретки при удалении атомарного чипа (`Backspace`/`Delete`)
 * со схлопыванием дублирующегося пробела, когда чип окружён пробелами с обеих сторон.
 */
export function computeAtomicChipSpaceCollapseDelete(
	lines: readonly string[],
	cursorLine: number,
	cursorCol: number,
	direction: "backward" | "forward",
	spans: ReadonlyArray<{ readonly start: number; readonly end: number }>,
): { readonly nextLines: string[]; readonly nextCursorCol: number } | undefined {
	if (spans.length === 0) return undefined;
	const line = lines[cursorLine] ?? "";
	const hit =
		direction === "backward"
			? spans.find((s) => s.end === cursorCol)
			: spans.find((s) => s.start === cursorCol);
	if (!hit) return undefined;

	const hasLeadingSpace = hit.start > 0 && line[hit.start - 1] === " ";
	const hasTrailingSpace = hit.end < line.length && line[hit.end] === " ";
	if (!hasLeadingSpace || !hasTrailingSpace) return undefined;

	const nextLines = [...lines];
	nextLines[cursorLine] = `${line.slice(0, hit.start)}${line.slice(hit.end + 1)}`;
	return {
		nextLines,
		nextCursorCol: hit.start,
	};
}

/**
 * Вычисляет геометрию горизонтальных полей и внутренней ширины рамки Composer.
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

/**
 * Находит спан чипа и его экранные координаты `(col, rowOffset)` под курсором мыши в многострочном черновике.
 */
export function hitTestComposerSpanAtMouse<
	TSpan extends { readonly start: number; readonly end: number },
>(params: {
	readonly mouseX: number;
	readonly mouseY: number;
	readonly leftOffset: number;
	readonly visibleRows: number;
	readonly scrollOffset: number;
	readonly lines: readonly string[];
	readonly visualLines: readonly ComposerVisualLineEntry[];
	readonly findSpans: (logicalLine: string) => ReadonlyArray<TSpan>;
}): { readonly span: TSpan; readonly col: number; readonly rowOffset: number } | undefined {
	const { mouseX, mouseY, leftOffset, visibleRows, scrollOffset, lines, visualLines, findSpans } =
		params;
	if (mouseY < 1 || mouseY > visibleRows) return undefined;

	const visualIdx = scrollOffset + (mouseY - 1);
	const vl = visualLines[visualIdx];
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

/**
 * Находит спан чипа и его экранные координаты `(col, rowOffset)` рядом с текстовой кареткой в многострочном черновике.
 */
export function hitTestComposerSpanAtCursor<
	TSpan extends { readonly start: number; readonly end: number },
>(params: {
	readonly focused: boolean;
	readonly leftOffset: number;
	readonly visibleRows: number;
	readonly scrollOffset: number;
	readonly lines: readonly string[];
	readonly cursorLine: number;
	readonly cursorCol: number;
	readonly visualLines: readonly ComposerVisualLineEntry[];
	readonly findSpans: (logicalLine: string) => ReadonlyArray<TSpan>;
}): { readonly span: TSpan; readonly col: number; readonly rowOffset: number } | undefined {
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
	const spans = findSpans(line);
	if (spans.length === 0) return undefined;

	const matched =
		spans.find((s) => s.start <= cursorCol && cursorCol < s.end) ??
		spans.find(
			(s) =>
				s.end === cursorCol ||
				(cursorCol === s.end + 1 && line[s.end] === " " && cursorCol === line.length),
		);
	if (!matched) return undefined;

	const targetVlIdx = visualLines.findIndex(
		(vl) =>
			vl.logicalLine === cursorLine &&
			matched.start >= vl.startCol &&
			matched.start < vl.startCol + Math.max(1, vl.length),
	);
	const targetVl = targetVlIdx >= 0 ? visualLines[targetVlIdx] : undefined;
	const sliceFrom = targetVl ? targetVl.startCol : 0;
	const rawRowOffset = targetVlIdx >= 0 ? targetVlIdx - scrollOffset + 1 : 1;
	const rowOffset = Math.max(1, Math.min(visibleRows, rawRowOffset));
	return {
		span: matched,
		col: leftOffset + visibleWidth(line.slice(sliceFrom, matched.start)),
		rowOffset,
	};
}

/**
 * Классифицирует нажатие `Enter` с модификаторами в терминале.
 */
export function classifyComposerEnterChord(data: string): ComposerEnterChord {
	const isCtrlEnter =
		matchesKey(data, "ctrl+enter") ||
		matchesKey(data, "ctrl+return") ||
		matchesKey(data, "super+enter") ||
		matchesKey(data, "super+return") ||
		data === "\x1b[13;5u" ||
		data === "\x1b[27;5;13~" ||
		data === "\x1b[13;9u" ||
		data === "\x1b[27;9;13~";
	if (isCtrlEnter) return { kind: "ctrl-enter" };

	const isAltEnter =
		matchesKey(data, "alt+enter") ||
		matchesKey(data, "alt+return") ||
		data === "\x1b\r" ||
		data === "\x1b\n";
	if (isAltEnter) return { kind: "alt-enter" };

	const isShiftEnter =
		matchesKey(data, "shift+enter") ||
		matchesKey(data, "shift+return") ||
		data === "\x1b[13;2u" ||
		data === "\x1b[27;2;13~";
	if (isShiftEnter) return { kind: "shift-enter" };

	if (data === "\r" || matchesKey(data, "enter") || matchesKey(data, "return")) {
		return { kind: "plain-enter" };
	}
	return { kind: "other" };
}

/**
 * Чистое решение по обработке `Enter` / `Ctrl+Enter` / `Alt+Enter` в покое и во время активного хода.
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
	const {
		chord,
		isShowingAutocomplete,
		hasBlockingModal,
		isSessionIdle,
		expandedText,
		hasQueuedMessages,
		msSinceLastQueue,
		midTurnEnterBehavior,
	} = params;

	if (chord.kind === "other" || chord.kind === "shift-enter") {
		return { kind: "passthrough" };
	}

	if (isShowingAutocomplete || hasBlockingModal) {
		return chord.kind === "alt-enter" ? { kind: "insert-newline" } : { kind: "passthrough" };
	}

	if (!isSessionIdle) {
		if (chord.kind === "ctrl-enter") {
			if (expandedText.length > 0) {
				return { kind: "send-now-draft", expanded: expandedText };
			}
			if (hasQueuedMessages && msSinceLastQueue >= 1000) {
				return { kind: "send-now-queued" };
			}
			return { kind: "noop" };
		}
		if (chord.kind === "alt-enter") {
			if (expandedText.length === 0) return { kind: "noop" };
			return midTurnEnterBehavior === "steer"
				? { kind: "queue-followup" }
				: { kind: "submit-steer", expanded: expandedText };
		}
		if (chord.kind === "plain-enter") {
			if (expandedText.length === 0) {
				return hasQueuedMessages && msSinceLastQueue >= 1000
					? { kind: "send-now-queued" }
					: { kind: "noop" };
			}
			if (!expandedText.startsWith("/") && midTurnEnterBehavior === "queue") {
				return { kind: "queue-followup" };
			}
			return { kind: "passthrough" };
		}
		return { kind: "passthrough" };
	}

	if (chord.kind === "ctrl-enter") {
		return expandedText.length > 0 ? { kind: "submit-idle" } : { kind: "passthrough" };
	}
	if (chord.kind === "alt-enter") {
		return { kind: "insert-newline" };
	}
	return { kind: "passthrough" };
}
