import { highlightCode, type Theme } from "@earendil-works/pi-coding-agent";
import {
	sliceByColumn,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
	type Component,
} from "@earendil-works/pi-tui";
import { themeBgRgb, type RgbTuple } from "../../shared/ansi.ts";
import { diffTintRgb, paintChrome } from "../../shared/theme-contrast.ts";
import { normalizeLineEndings } from "./core.ts";
import { resolveLanguage } from "./language.ts";
import { highlightMarkdown } from "./markdown.ts";

export type CodeDiffLineKind = "context" | "add" | "remove" | "separator";

export interface CodeDiffLine {
	readonly kind: CodeDiffLineKind;
	readonly lineNumber?: number;
	readonly content: string;
	readonly hunk: number;
}

export interface CodeDiffOptions {
	readonly contextLines?: number;
	readonly rail?: string;
}

export interface CodeViewOptions {
	readonly startLine?: number;
	readonly footer?: string;
	readonly rail?: string;
}

export class CachedComponent implements Component {
	private cachedWidth?: number;
	private cachedLines?: string[];

	constructor(
		private readonly renderLines: (width: number) => string[],
		private readonly invalidateSource?: () => void,
	) {}

	render(width: number): string[] {
		if (this.cachedWidth !== width || !this.cachedLines) {
			this.cachedWidth = width;
			this.cachedLines = this.renderLines(width);
		}
		return this.cachedLines;
	}

	invalidate(): void {
		this.invalidateSource?.();
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
	}
}

const DIFF_SEPARATOR = "\u22ee";
const HIGHLIGHT_MAX_CHARS = 512 * 1024;
const HIGHLIGHT_MAX_LINES = 10_000;
const HIGHLIGHT_MAX_LINE_CHARS = 4 * 1024;
const WORD_DIFF_MAX_CELLS = 40_000;
const WORD_DIFF_MIN_SIMILARITY = 0.6;
const WORD_TINT = 0.32;

type CharRange = [start: number, end: number];

function parseUnifiedPatch(patch: string, tab: string): CodeDiffLine[] {
	const result: CodeDiffLine[] = [];
	let oldLine = 0;
	let newLine = 0;
	let hunk = -1;
	for (const line of normalizeLineEndings(patch).split("\n")) {
		const header = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/u);
		if (header) {
			if (hunk >= 0) result.push({ kind: "separator", content: DIFF_SEPARATOR, hunk });
			hunk++;
			oldLine = Number(header[1]);
			newLine = Number(header[2]);
			continue;
		}
		if (hunk < 0 || line.startsWith("\\ No newline at end of file")) continue;
		const prefix = line[0];
		const content = line.slice(1).replace(/\t/gu, tab);
		if (prefix === "+") result.push({ kind: "add", lineNumber: newLine++, content, hunk });
		else if (prefix === "-") result.push({ kind: "remove", lineNumber: oldLine++, content, hunk });
		else if (prefix === " ") {
			result.push({ kind: "context", lineNumber: newLine++, content, hunk });
			oldLine++;
		}
	}
	return result;
}

function parseDisplayDiff(diff: string, tab: string): CodeDiffLine[] {
	const result: CodeDiffLine[] = [];
	let hunk = 0;
	for (const line of normalizeLineEndings(diff).split("\n")) {
		if (/^\s*\.\.\.\s*$/u.test(line)) {
			result.push({ kind: "separator", content: DIFF_SEPARATOR, hunk: hunk++ });
			continue;
		}
		const match = line.match(/^([ +-])(\s*\d+)\s(.*)$/u);
		if (!match) continue;
		result.push({
			kind: match[1] === "+" ? "add" : match[1] === "-" ? "remove" : "context",
			lineNumber: Number(match[2]),
			content: match[3]!.replace(/\t/gu, tab),
			hunk,
		});
	}
	return result;
}

export function parseCodeDiff(patch: string, displayDiff = "", tab = "   "): CodeDiffLine[] {
	const parsedPatch = patch ? parseUnifiedPatch(patch, tab) : [];
	return parsedPatch.length > 0 ? parsedPatch : parseDisplayDiff(displayDiff, tab);
}

function markNearbyContext(lines: readonly CodeDiffLine[], contextLines: number): boolean[] {
	const kept = lines.map((line) => line.kind !== "context");
	lines.forEach((line, index) => {
		if (line.kind !== "add" && line.kind !== "remove") return;
		for (let offset = 1; offset <= contextLines; offset++) {
			if (lines[index - offset]?.kind === "context") kept[index - offset] = true;
			if (lines[index + offset]?.kind === "context") kept[index + offset] = true;
		}
	});
	return kept;
}

export function trimDiffContext(lines: readonly CodeDiffLine[], contextLines: number): CodeDiffLine[] {
	const kept = markNearbyContext(lines, contextLines);
	const result: CodeDiffLine[] = [];
	lines.forEach((line, index) => {
		const previous = result[result.length - 1];
		if (previous?.kind === "separator" && (!kept[index] || line.kind === "separator")) return;
		if (kept[index]) result.push(line);
		else if (previous) result.push({ kind: "separator", content: DIFF_SEPARATOR, hunk: line.hunk });
	});
	while (result.length > 0 && result[result.length - 1]!.kind === "separator") result.pop();
	return result;
}

function canHighlight(lines: readonly CodeDiffLine[]): boolean {
	if (lines.length > HIGHLIGHT_MAX_LINES) return false;
	let total = 0;
	for (const line of lines) {
		if (line.content.length > HIGHLIGHT_MAX_LINE_CHARS) return false;
		total += line.content.length + 1;
		if (total > HIGHLIGHT_MAX_CHARS) return false;
	}
	return true;
}

function highlightSegmentLines(
	contents: string[],
	language: string,
	theme: Theme,
): string[] {
	if (language === "markdown") return highlightMarkdown(contents, theme);
	try {
		return highlightCode(contents.join("\n"), language);
	} catch {
		return contents.map((line) => theme.fg("toolOutput", line));
	}
}

function highlightCodeLines(
	lines: readonly CodeDiffLine[],
	language: string | undefined,
	theme: Theme,
): string[] {
	if (!language || !canHighlight(lines)) {
		return lines.map((line) => (line.kind === "separator" ? line.content : theme.fg("toolOutput", line.content)));
	}
	const rendered = new Array<string>(lines.length);
	let index = 0;
	while (index < lines.length) {
		if (lines[index]!.kind === "separator") {
			rendered[index] = lines[index]!.content;
			index++;
			continue;
		}
		let end = index;
		while (end < lines.length && lines[end]!.kind !== "separator") end++;
		const contents = lines.slice(index, end).map((line) => line.content);
		const highlighted = highlightSegmentLines(contents, language, theme);
		for (let offset = 0; offset < contents.length; offset++) {
			rendered[index + offset] = highlighted[offset] ?? contents[offset]!;
		}
		index = end;
	}
	return rendered;
}

function hardSliceAnsi(text: string, width: number): string[] {
	const safeWidth = Math.max(1, width);
	const lineWidth = visibleWidth(text);
	if (lineWidth === 0) return [""];
	const slices: string[] = [];
	for (let offset = 0; offset < lineWidth; offset += safeWidth) {
		slices.push(sliceByColumn(text, offset, safeWidth, true));
	}
	return slices;
}

function codeGutter(
	kind: CodeDiffLineKind,
	lineNumber: number | undefined,
	numberWidth: number,
	signs: boolean,
	theme: Theme,
): string {
	const number = (lineNumber === undefined ? "" : String(lineNumber)).padStart(numberWidth);
	if (!signs) return theme.fg("toolDiffContext", ` ${number} `);
	const sign = kind === "add" ? "+" : kind === "remove" ? "-" : " ";
	const color = kind === "add" ? "toolDiffAdded" : kind === "remove" ? "toolDiffRemoved" : "toolDiffContext";
	return theme.fg(color, ` ${number} ${sign}`);
}

function buildLcsTable(before: readonly string[], after: readonly string[]): Uint16Array {
	const width = after.length + 1;
	const lengths = new Uint16Array((before.length + 1) * width);
	for (let i = before.length - 1; i >= 0; i--) {
		for (let j = after.length - 1; j >= 0; j--) {
			lengths[i * width + j] =
				before[i] === after[j]
					? lengths[(i + 1) * width + j + 1]! + 1
					: Math.max(lengths[(i + 1) * width + j]!, lengths[i * width + j + 1]!);
		}
	}
	return lengths;
}

function collectTokenDiffRanges(
	text: string,
	tokens: readonly string[],
	changed: readonly boolean[],
): CharRange[] {
	const output: CharRange[] = [];
	let offset = 0;
	tokens.forEach((token, index) => {
		const last = output.at(-1);
		if (changed[index]) {
			if (last && last[1] === offset) last[1] = offset + token.length;
			else output.push([offset, offset + token.length]);
		}
		offset += token.length;
	});
	return output
		.map(([start, end]): CharRange => [
			end - text.slice(start, end).trimStart().length,
			start + text.slice(start, end).trimEnd().length,
		])
		.filter(([start, end]) => end > start);
}

function wordDiffRanges(
	removed: string,
	added: string,
): { removed: CharRange[]; added: CharRange[] } | undefined {
	const before = removed.match(/[\p{L}\p{N}_]+|\s+|[^\s\p{L}\p{N}_]/gu) ?? [];
	const after = added.match(/[\p{L}\p{N}_]+|\s+|[^\s\p{L}\p{N}_]/gu) ?? [];
	if (before.length * after.length > WORD_DIFF_MAX_CELLS) return undefined;
	const width = after.length + 1;
	const lengths = buildLcsTable(before, after);
	const removedChanged = new Array<boolean>(before.length).fill(true);
	const addedChanged = new Array<boolean>(after.length).fill(true);
	let shared = 0;
	let i = 0;
	let j = 0;
	while (i < before.length && j < after.length) {
		if (before[i] === after[j]) {
			removedChanged[i] = false;
			addedChanged[j] = false;
			shared += before[i]!.length;
			i++;
			j++;
		} else if (lengths[(i + 1) * width + j]! >= lengths[i * width + j + 1]!) {
			i++;
		} else {
			j++;
		}
	}
	if (shared === 0 || (2 * shared) / (removed.length + added.length) < WORD_DIFF_MIN_SIMILARITY) {
		return undefined;
	}
	const markedRemoved = collectTokenDiffRanges(removed, before, removedChanged);
	const markedAdded = collectTokenDiffRanges(added, after, addedChanged);
	return markedRemoved.length || markedAdded.length
		? { removed: markedRemoved, added: markedAdded }
		: undefined;
}

function pairWordRanges(lines: readonly CodeDiffLine[]): Map<number, CharRange[]> {
	const marked = new Map<number, CharRange[]>();
	let index = 0;
	while (index < lines.length) {
		if (lines[index]!.kind !== "remove") {
			index++;
			continue;
		}
		const removedStart = index;
		while (index < lines.length && lines[index]!.kind === "remove") index++;
		const addedStart = index;
		while (index < lines.length && lines[index]!.kind === "add") index++;
		const pairs = Math.min(addedStart - removedStart, index - addedStart);
		for (let offset = 0; offset < pairs; offset++) {
			const pair = wordDiffRanges(lines[removedStart + offset]!.content, lines[addedStart + offset]!.content);
			if (!pair) continue;
			if (pair.removed.length) marked.set(removedStart + offset, pair.removed);
			if (pair.added.length) marked.set(addedStart + offset, pair.added);
		}
	}
	return marked;
}

interface FillWordsInput {
	readonly theme: Theme;
	readonly base: RgbTuple;
	readonly word: RgbTuple;
	readonly content: string;
	readonly ranges: readonly CharRange[];
	readonly chunk: string;
	readonly chunkStart: number;
	readonly padding: number;
}

function fillWithWords(input: FillWordsInput): string {
	const { theme, base, word, content, ranges, chunk, chunkStart, padding } = input;
	const chunkWidth = visibleWidth(chunk);
	let output = "";
	let cursor = 0;
	for (const [start, end] of ranges) {
		const from = Math.max(cursor, visibleWidth(content.slice(0, start)) - chunkStart);
		const to = Math.min(chunkWidth, visibleWidth(content.slice(0, end)) - chunkStart);
		if (to <= from) continue;
		if (from > cursor) output += themeBgRgb(theme, base, sliceByColumn(chunk, cursor, from - cursor, true));
		output += themeBgRgb(theme, word, sliceByColumn(chunk, from, to - from, true));
		cursor = to;
	}
	const tail = sliceByColumn(chunk, cursor, chunkWidth - cursor, true) + " ".repeat(padding);
	return output + themeBgRgb(theme, base, tail);
}

interface CodeRowsOptions {
	readonly signs: boolean;
	readonly footer?: string;
	readonly rail?: string;
}

interface CodeRowTints {
	readonly addedTint?: RgbTuple;
	readonly removedTint?: RgbTuple;
	readonly addedWordTint?: RgbTuple;
	readonly removedWordTint?: RgbTuple;
}

interface PaintChunkOptions {
	readonly line: CodeDiffLine;
	readonly highlightedText: string;
	readonly wordRanges?: readonly CharRange[];
	readonly prefix: string;
	readonly numberWidth: number;
	readonly bodyWidth: number;
	readonly codeWidth: number;
	readonly signs: boolean;
	readonly theme: Theme;
	readonly tints: CodeRowTints;
}

function renderStyledCodeLine(options: PaintChunkOptions): string[] {
	const { line, highlightedText, wordRanges, prefix, numberWidth, bodyWidth, codeWidth, signs, theme, tints } =
		options;
	if (line.kind === "separator") {
		return [prefix + " ".repeat(numberWidth + 1) + theme.fg("toolDiffContext", line.content)];
	}
	const tint = line.kind === "add" ? tints.addedTint : line.kind === "remove" ? tints.removedTint : undefined;
	const wordTint =
		line.kind === "add" ? tints.addedWordTint : line.kind === "remove" ? tints.removedWordTint : undefined;
	const out: string[] = [];
	for (const [chunkIndex, chunk] of hardSliceAnsi(highlightedText, codeWidth).entries()) {
		const gutter = codeGutter(
			line.kind,
			chunkIndex === 0 ? line.lineNumber : undefined,
			numberWidth,
			signs,
			theme,
		);
		const body = gutter + chunk;
		if (!tint) {
			out.push(prefix + body);
			continue;
		}
		const padding = Math.max(0, bodyWidth - visibleWidth(body));
		if (wordRanges && wordTint) {
			out.push(
				prefix +
					themeBgRgb(theme, tint, gutter) +
					fillWithWords({
						theme,
						base: tint,
						word: wordTint,
						content: line.content,
						ranges: wordRanges,
						chunk,
						chunkStart: chunkIndex * codeWidth,
						padding,
					}),
			);
			continue;
		}
		out.push(prefix + themeBgRgb(theme, tint, body + " ".repeat(padding)));
	}
	return out;
}

function renderCodeRows(
	lines: readonly CodeDiffLine[],
	path: string,
	theme: Theme,
	options: CodeRowsOptions,
): Component {
	const first = lines[0];
	const shebangLine = first?.lineNumber === 1 && first.kind !== "separator" ? first.content : undefined;
	let highlighted: string[] | undefined;
	const numberWidth = lines.reduce((max, line) => Math.max(max, String(line.lineNumber ?? "").length), 1);
	const prefix = options.rail ?? paintChrome(theme, " \u2502 ");
	const prefixWidth = visibleWidth(prefix);
	const gutterWidth = numberWidth + (options.signs ? 3 : 2);
	const tints: CodeRowTints = {
		addedTint: options.signs ? diffTintRgb(theme, "toolDiffAdded") : undefined,
		removedTint: options.signs ? diffTintRgb(theme, "toolDiffRemoved") : undefined,
		addedWordTint: options.signs ? diffTintRgb(theme, "toolDiffAdded", WORD_TINT) : undefined,
		removedWordTint: options.signs ? diffTintRgb(theme, "toolDiffRemoved", WORD_TINT) : undefined,
	};
	let words: Map<number, CharRange[]> | undefined;
	return new CachedComponent((width) => {
		highlighted ??= highlightCodeLines(lines, resolveLanguage(path, shebangLine), theme);
		if (options.signs) words ??= pairWordRanges(lines);
		const bodyWidth = Math.max(1, width - prefixWidth);
		const codeWidth = Math.max(1, bodyWidth - gutterWidth);
		const output = lines.flatMap((line, index) =>
			renderStyledCodeLine({
				line,
				highlightedText: highlighted![index] ?? line.content,
				wordRanges: words?.get(index),
				prefix,
				numberWidth,
				bodyWidth,
				codeWidth,
				signs: options.signs,
				theme,
				tints,
			}),
		);
		if (options.footer) {
			for (const line of wrapTextWithAnsi(options.footer, bodyWidth)) {
				output.push(prefix + theme.fg("dim", line));
			}
		}
		return output;
	});
}

export function renderCodeDiff(
	patch: string,
	displayDiff: string,
	path: string,
	theme: Theme,
	options: CodeDiffOptions = {},
): Component | undefined {
	const diff = parseCodeDiff(patch, displayDiff);
	const lines = options.contextLines === undefined ? diff : trimDiffContext(diff, options.contextLines);
	if (lines.length === 0) return undefined;
	return renderCodeRows(lines, path, theme, { signs: true, rail: options.rail });
}

export function renderCodeView(
	code: string,
	path: string,
	theme: Theme,
	options: CodeViewOptions = {},
): Component | undefined {
	const normalized = normalizeLineEndings(code).replace(/\n+$/u, "");
	if (!normalized) return undefined;
	const startLine = Math.max(1, Math.floor(options.startLine ?? 1));
	const lines = normalized.split("\n").map(
		(content, index): CodeDiffLine => ({
			kind: "context",
			lineNumber: startLine + index,
			content: content.replace(/\t/gu, "   "),
			hunk: 0,
		}),
	);
	return renderCodeRows(lines, path, theme, {
		signs: false,
		footer: options.footer,
		rail: options.rail,
	});
}

interface TailDiffChunkOptions {
	readonly line: CodeDiffLine;
	readonly highlightedText: string;
	readonly indent: string;
	readonly numberWidth: number;
	readonly codeWidth: number;
	readonly width: number;
	readonly theme: Theme;
	readonly tint?: RgbTuple;
}

function renderTailDiffChunks(options: TailDiffChunkOptions): string[] {
	const { line, highlightedText, indent, numberWidth, codeWidth, width, theme, tint } = options;
	const sign =
		line.kind === "add"
			? theme.fg("toolDiffAdded", "+")
			: line.kind === "remove"
				? theme.fg("toolDiffRemoved", "-")
				: " ";
	return hardSliceAnsi(highlightedText, codeWidth).map((chunk, chunkIndex) => {
		const gutter =
			chunkIndex === 0
				? theme.fg("dim", `${String(line.lineNumber ?? "").padStart(numberWidth)} `) + sign
				: " ".repeat(numberWidth + 2);
		const row = truncateToWidth(indent + gutter + chunk, Math.max(1, width), "");
		return tint ? themeBgRgb(theme, tint, row + " ".repeat(Math.max(0, width - visibleWidth(row)))) : row;
	});
}

export function renderTailDiff(
	lines: readonly CodeDiffLine[],
	path: string,
	theme: Theme,
	indent: string,
	maxRows?: number,
): Component | undefined {
	if (lines.length === 0) return undefined;
	const first = lines[0];
	const shebangLine = first?.lineNumber === 1 && first.kind !== "separator" ? first.content : undefined;
	let highlighted: string[] | undefined;
	const numberWidth = lines.reduce((max, line) => Math.max(max, String(line.lineNumber ?? "").length), 1);
	const indentWidth = visibleWidth(indent);
	const addedTint = diffTintRgb(theme, "toolDiffAdded");
	const removedTint = diffTintRgb(theme, "toolDiffRemoved");
	return new CachedComponent((width) => {
		highlighted ??= highlightCodeLines(lines, resolveLanguage(path, shebangLine), theme);
		const codeWidth = Math.max(1, width - indentWidth - numberWidth - 2);
		const output: string[] = [];
		for (const [index, line] of lines.entries()) {
			if (maxRows !== undefined && output.length >= maxRows) break;
			if (line.kind === "separator") {
				output.push(indent + " ".repeat(numberWidth + 1) + theme.fg("dim", line.content));
				continue;
			}
			const tint = line.kind === "add" ? addedTint : line.kind === "remove" ? removedTint : undefined;
			output.push(
				...renderTailDiffChunks({
					line,
					highlightedText: highlighted[index] ?? line.content,
					indent,
					numberWidth,
					codeWidth,
					width,
					theme,
					tint,
				}),
			);
		}
		return maxRows === undefined ? output : output.slice(0, maxRows);
	});
}
