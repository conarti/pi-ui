import { getMarkdownTheme, type Theme } from "@earendil-works/pi-coding-agent";
import {
	Markdown,
	stripTerminalSequences,
	visibleWidth,
	type MarkdownTheme,
} from "@earendil-works/pi-tui";
import { isLightTheme, themeFgRgb, type RgbTuple } from "./ansi.ts";

export interface PopupMarkdownOptions {
	readonly quoteRail?: boolean;
	readonly stripYamlFrontmatter?: boolean;
}

const LEADING_YAML_FRONTMATTER_RE = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n+|$)/;
const TABLE_DELIMITER_LINE_RE =
	/^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)+\|?[ \t]*$/m;
const BLOCK_MD_SYNTAX_RE =
	/(?:^|\n)[ \t]{0,3}(?:#{1,6}\s+|(?:```|~~~)|[-*+]\s+\S|\d+\.\s+\S|>\s*\S|(?:---+|_{3,}|\*{3,})[ \t]*(?:\n|$))/;
const INLINE_MD_SYNTAX_RE =
	/`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|~~[^~\n]+~~|\[[^\]\n]+\]\([^)\n]+\)|(?:^|[\s(])\*[^\s*][^*\n]*\*(?=[\s).,!?:;]|$)/;

const markdownCache: Array<{ readonly key: string; readonly lines: readonly string[] }> = [];
const MAX_MARKDOWN_CACHE_ENTRIES = 8;

/**
 * Определяет, содержит ли текст разметку Markdown (таблицы GFM, заголовки, списки, цитаты, код, ссылки).
 */
export function hasMarkdownFormatting(text: string): boolean {
	if (!text) return false;
	const norm = text.replace(/\r\n?/g, "\n");
	return (
		TABLE_DELIMITER_LINE_RE.test(norm) ||
		BLOCK_MD_SYNTAX_RE.test(norm) ||
		INLINE_MD_SYNTAX_RE.test(norm)
	);
}

/**
 * Измеряет естественную видимую ширину строки после `Markdown.render()`, отбрасывая хвостовые пробелы.
 */
export function measurePopupLineNaturalWidth(line: string): number {
	return visibleWidth(stripTerminalSequences(line).replace(/ +$/u, ""));
}

function buildBoundMarkdownTheme(theme: Theme): MarkdownTheme {
	const fg = (token: Parameters<Theme["fg"]>[0]) => (s: string) => theme.fg(token, s);
	return {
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
		highlightCode: getMarkdownTheme().highlightCode,
	};
}

function formatRenderedMarkdownLines(
	raw: readonly string[],
	theme: Theme,
	quoteRail: boolean,
): string[] {
	const railBlank = quoteRail ? theme.fg("mdQuoteBorder", "│") : " ";
	if (raw.length === 0) return [railBlank];
	let endIdx = raw.length;
	while (endIdx > 1 && stripTerminalSequences(raw[endIdx - 1] ?? "").trim() === "") {
		endIdx -= 1;
	}
	const railPrefix = quoteRail ? `${railBlank} ` : "";
	return raw.slice(0, endIdx).map((line) => {
		if (stripTerminalSequences(line).trim().length === 0) return railBlank;
		return quoteRail ? `${railPrefix}${line}` : line;
	});
}

/**
 * Рендерит Markdown для карточек `Hover Popup` (`Prompt Chip`, `Skill Chip`) с кешированием.
 */
export function renderPopupMarkdownLines(
	sourceText: string,
	width: number,
	theme: Theme,
	options?: PopupMarkdownOptions,
): string[] {
	const safeWidth = Math.max(8, Math.floor(width));
	const quoteRail = Boolean(options?.quoteRail);
	const innerWidth = quoteRail ? Math.max(4, safeWidth - 2) : safeWidth;
	const stripped = options?.stripYamlFrontmatter
		? sourceText.replace(LEADING_YAML_FRONTMATTER_RE, "")
		: sourceText;
	const normalized = stripped.replace(/\r\n?/g, "\n").replace(/\t/g, "  ");
	if (normalized.trim().length === 0) {
		return [quoteRail ? theme.fg("mdQuoteBorder", "│") : " "];
	}

	const themeMode = isLightTheme(theme) ? "L" : "D";
	const themeProbe = `${theme.fg("mdHeading", "H")}${theme.fg("text", "T")}`;
	const cacheKey = `${themeMode}:${quoteRail ? 1 : 0}:${innerWidth}:${themeProbe}:${normalized}`;
	const hit = markdownCache.find((entry) => entry.key === cacheKey);
	if (hit) return [...hit.lines];

	const md = new Markdown(normalized, 0, 0, buildBoundMarkdownTheme(theme), {
		color: (s) => theme.fg("text", s),
	});
	const out = formatRenderedMarkdownLines(md.render(innerWidth), theme, quoteRail);
	if (markdownCache.length >= MAX_MARKDOWN_CACHE_ENTRIES) {
		markdownCache.shift();
	}
	markdownCache.push({ key: cacheKey, lines: out });
	return [...out];
}

export function paintPopupMarkdownCell(
	content: string,
	baseFgRgb: RgbTuple,
	theme: Theme,
): string {
	const fgPrefix = themeFgRgb(theme, baseFgRgb, "").replace(/\x1b\[39m$/, "");
	const patched = content
		.replace(/\x1b\[0m/g, `\x1b[0m${fgPrefix}`)
		.replace(/\x1b\[39m/g, fgPrefix);
	return `${fgPrefix}${patched}\x1b[39m`;
}
