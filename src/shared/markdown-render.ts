import { getMarkdownTheme, type Theme } from "@earendil-works/pi-coding-agent";
import {
	Markdown,
	stripTerminalSequences,
	truncateToWidth,
	visibleWidth,
	type DefaultTextStyle,
	type MarkdownTheme,
} from "@earendil-works/pi-tui";

/**
 * Builds a `MarkdownTheme` bound to the active `Theme` instance while reusing Pi's syntax highlighter.
 */
export function buildBoundMarkdownTheme(theme: Theme): MarkdownTheme {
	const fg = (token: Parameters<Theme["fg"]>[0]) => (s: string) => theme.fg(token, s);
	const hostHighlight = getMarkdownTheme().highlightCode;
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
}

/**
 * Renders untrusted Markdown into sanitized, width-bounded terminal lines without trailing padding.
 */
export function renderSanitizedMarkdownLines(
	sourceText: string,
	width: number,
	theme: Theme,
	defaultTextStyle?: DefaultTextStyle,
): string[] {
	const safeWidth = Math.max(1, Math.floor(width));
	const cleaned = stripTerminalSequences(sourceText).replace(/\r\n?/gu, "\n").trimEnd();
	if (!cleaned.trim()) return [];

	const md = new Markdown(cleaned, 0, 0, buildBoundMarkdownTheme(theme), defaultTextStyle);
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
