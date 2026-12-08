import { getMarkdownTheme, type Theme } from "@earendil-works/pi-coding-agent";
import {
	Markdown,
	stripTerminalSequences,
	truncateToWidth,
	visibleWidth,
	type DefaultTextStyle,
	type MarkdownTheme,
} from "@earendil-works/pi-tui";

interface CachedBoundTheme {
	readonly colorMode: string;
	readonly fgText: string;
	readonly mdTheme: MarkdownTheme;
}

const boundMarkdownThemeCache = new WeakMap<Theme, CachedBoundTheme>();

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/u;
const BLOCK_START_RE = /^ {0,3}(?:#{1,6}(?:\s|$)|[-*+]\s+|\d{1,9}[.)]\s+|>)/u;
const INLINE_LINK_DEST_RE = /\[([^\]\n]*)\]\([^)\n]*\)/gu;
const MAX_TABLE_PREVIEW_LINES = 40;

/**
 * Builds a `MarkdownTheme` bound to the active `Theme` instance while reusing Pi's syntax highlighter.
 */
export function buildBoundMarkdownTheme(theme: Theme): MarkdownTheme {
	const colorMode = theme.getColorMode?.() ?? "truecolor";
	const fgText = theme.getFgAnsi?.("text") ?? "";
	const cached = boundMarkdownThemeCache.get(theme);
	if (cached && cached.colorMode === colorMode && cached.fgText === fgText) {
		return cached.mdTheme;
	}

	const fg = (token: Parameters<Theme["fg"]>[0]) => (s: string) => theme.fg(token, s);
	const hostHighlight = getMarkdownTheme().highlightCode;
	const mdTheme: MarkdownTheme = {
		heading: fg("mdHeading"),
		link: fg("mdLink"),
		linkUrl: fg("mdLinkUrl"),
		code: fg("mdCode"),
		codeBlock: fg("mdCodeBlock"),
		codeBlockBorder: fg("mdCodeBlockBorder"),
		quote: fg("mdQuote"),
		quoteBorder: fg("mdQuoteBorder"),
		hr: fg("mdHr"),
		listBullet: fg("mdListBullet"),
		bold: (s) => theme.bold(s),
		italic: (s) => theme.italic(s),
		underline: (s) => theme.underline(s),
		strikethrough: (s) => theme.strikethrough(s),
		highlightCode: hostHighlight
			? (code: string, lang?: string) => {
					/* Host highlightCode reads Pi's global theme singleton; fall back cleanly when uninitialized. */
					try {
						return hostHighlight(code, lang);
					} catch {
						return code.split("\n").map((line) => theme.fg("mdCodeBlock", line));
					}
				}
			: undefined,
	};
	boundMarkdownThemeCache.set(theme, { colorMode, fgText, mdTheme });
	return mdTheme;
}

interface ActiveFence {
	readonly char: string;
	readonly length: number;
}

function matchOpeningFence(line: string): ActiveFence | undefined {
	const match = FENCE_OPEN_RE.exec(line);
	if (!match) return undefined;
	const ticks = match[1]!;
	const rest = match[2] ?? "";
	if (ticks[0] === "`" && rest.includes("`")) return undefined;
	return { char: ticks[0]!, length: ticks.length };
}

function isClosingFence(line: string, fence: ActiveFence): boolean {
	const match = FENCE_OPEN_RE.exec(line);
	if (!match) return false;
	const ticks = match[1]!;
	const rest = (match[2] ?? "").trim();
	return rest.length === 0 && ticks[0] === fence.char && ticks.length >= fence.length;
}

function estimateProseBlockRows(chars: number, safeWidth: number): number {
	if (chars <= 0) return 0;
	return Math.max(1, Math.floor(chars / Math.max(1, safeWidth)));
}

function hasNonWhitespaceAfter(text: string, fromIndex: number): boolean {
	for (let i = fromIndex; i < text.length; i += 1) {
		const code = text.charCodeAt(i);
		if (code !== 32 && code !== 9 && code !== 10 && code !== 13) return true;
	}
	return false;
}

function finalizePreviewSlice(cleaned: string, endOffset: number, closingFence?: ActiveFence): string {
	const prefix = cleaned.slice(0, endOffset);
	if (prefix.includes("][")) return cleaned;
	if (closingFence) {
		return `${prefix}\n${closingFence.char.repeat(closingFence.length)}\n\n…`;
	}
	return `${prefix}\n\n…`;
}

interface PreviewScanState {
	readonly cleaned: string;
	readonly safeWidth: number;
	readonly maxLines: number;
	guaranteedRows: number;
	openProseChars: number;
	tableLines: number;
	fence: ActiveFence | undefined;
}

function flushOpenProse(state: PreviewScanState): void {
	state.guaranteedRows += estimateProseBlockRows(state.openProseChars, state.safeWidth);
	state.openProseChars = 0;
	state.tableLines = 0;
}

function stepFenceLine(
	state: PreviewScanState,
	line: string,
	lineEnd: number,
	nextPos: number,
): string | undefined {
	const fence = state.fence!;
	if (isClosingFence(line, fence)) {
		state.fence = undefined;
		return undefined;
	}
	if (line.trim().length > 0) {
		state.guaranteedRows += 1;
		if (state.guaranteedRows >= state.maxLines + 1 && hasNonWhitespaceAfter(state.cleaned, nextPos)) {
			return finalizePreviewSlice(state.cleaned, lineEnd, fence);
		}
	}
	return undefined;
}

function stepProseLine(
	state: PreviewScanState,
	line: string,
	pos: number,
	lineEnd: number,
	nextPos: number,
): string | undefined {
	const openedFence = matchOpeningFence(line);
	if (openedFence) {
		flushOpenProse(state);
		if (state.guaranteedRows >= state.maxLines && hasNonWhitespaceAfter(state.cleaned, nextPos)) {
			return finalizePreviewSlice(state.cleaned, pos);
		}
		state.fence = openedFence;
		return undefined;
	}

	const trimmed = line.trim();
	if (trimmed.length === 0) {
		flushOpenProse(state);
		if (state.guaranteedRows >= state.maxLines && hasNonWhitespaceAfter(state.cleaned, nextPos)) {
			return finalizePreviewSlice(state.cleaned, lineEnd);
		}
		return undefined;
	}

	state.tableLines = trimmed.includes("|") ? state.tableLines + 1 : 0;
	if (state.openProseChars > 0 && BLOCK_START_RE.test(line)) {
		state.guaranteedRows += estimateProseBlockRows(state.openProseChars, state.safeWidth);
		state.openProseChars = 0;
	}

	state.openProseChars += trimmed.replace(INLINE_LINK_DEST_RE, "$1").length;
	const inTable = state.tableLines > 0 && state.tableLines <= MAX_TABLE_PREVIEW_LINES;
	const projectedRows = state.guaranteedRows + Math.floor(state.openProseChars / state.safeWidth);
	if (!inTable && projectedRows >= state.maxLines + 2 && hasNonWhitespaceAfter(state.cleaned, nextPos)) {
		return finalizePreviewSlice(state.cleaned, lineEnd);
	}
	return undefined;
}

/**
 * Slices a large Markdown source down to a syntactically closed prefix once enough blocks or
 * code lines have been seen to exceed `maxLines`, avoiding full-document syntax highlighting
 * on collapsed preview cards.
 */
function sliceMarkdownPreviewSource(cleaned: string, safeWidth: number, maxLines: number): string {
	if (cleaned.length <= 240) return cleaned;
	const state: PreviewScanState = {
		cleaned,
		safeWidth: Math.max(1, safeWidth),
		maxLines,
		guaranteedRows: 0,
		openProseChars: 0,
		tableLines: 0,
		fence: undefined,
	};

	let pos = 0;
	while (pos < cleaned.length) {
		const nl = cleaned.indexOf("\n", pos);
		const lineEnd = nl === -1 ? cleaned.length : nl;
		const line = cleaned.slice(pos, lineEnd);
		const nextPos = nl === -1 ? cleaned.length : nl + 1;
		const sliced = state.fence
			? stepFenceLine(state, line, lineEnd, nextPos)
			: stepProseLine(state, line, pos, lineEnd, nextPos);
		if (sliced !== undefined) return sliced;
		pos = nextPos;
	}
	return cleaned;
}

export interface SanitizedMarkdownOptions {
	readonly maxLines?: number;
}

/**
 * Renders untrusted Markdown into sanitized, width-bounded terminal lines without trailing padding.
 */
export function renderSanitizedMarkdownLines(
	sourceText: string,
	width: number,
	theme: Theme,
	defaultTextStyle?: DefaultTextStyle,
	options?: SanitizedMarkdownOptions,
): string[] {
	const safeWidth = Math.max(1, Math.floor(width));
	const cleaned = stripTerminalSequences(sourceText).replace(/\r\n?/gu, "\n").trimEnd();
	if (!cleaned.trim()) return [];

	const effectiveSource =
		options?.maxLines !== undefined && options.maxLines > 0
			? sliceMarkdownPreviewSource(cleaned, safeWidth, options.maxLines)
			: cleaned;

	const md = new Markdown(effectiveSource, 0, 0, buildBoundMarkdownTheme(theme), defaultTextStyle);
	const raw = md.render(safeWidth);

	let start = 0;
	while (start < raw.length && stripTerminalSequences(raw[start] ?? "").trim().length === 0) {
		start += 1;
	}
	let end = raw.length;
	while (end > start && stripTerminalSequences(raw[end - 1] ?? "").trim().length === 0) {
		end -= 1;
	}

	const out: string[] = [];
	for (let i = start; i < end; i += 1) {
		const rawLine = raw[i] ?? "";
		if (stripTerminalSequences(rawLine).trim().length === 0) {
			out.push("");
			continue;
		}
		const trimmed = rawLine.replace(/ +$/u, "");
		out.push(visibleWidth(trimmed) > safeWidth ? truncateToWidth(trimmed, safeWidth, "…") : trimmed);
	}
	return out;
}
