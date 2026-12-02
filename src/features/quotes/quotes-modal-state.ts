import type { KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { bgRgb, fgRgb, type getThemeSurfacePalette } from "../../shared/ansi.ts";
import { matchesLayoutChord } from "../../shared/keyboard-layout.ts";
import { styleInlinePromptChip } from "../prompt-chips/index.ts";
import type { ActiveDraftQuoteItem } from "./quote-model.ts";

export const MAX_LIST_VISIBLE_ROWS = 6;
export const MAX_PREVIEW_LINES = 6;
const MAX_EDIT_UNDO_ENTRIES = 100;

export type QuotesEditKeyAction =
	| { readonly kind: "cancel" }
	| { readonly kind: "newline-prefix"; readonly tail: string }
	| { readonly kind: "newline" }
	| { readonly kind: "redo" }
	| { readonly kind: "undo" }
	| { readonly kind: "commit" }
	| { readonly kind: "editor" };

export type QuotesInspectKeyAction =
	| "close"
	| "up"
	| "down"
	| "pageUp"
	| "pageDown"
	| "edit"
	| "remove"
	| "clear"
	| "none";

function isNewlineChord(data: string): boolean {
	return (
		matchesKey(data, "alt+enter") ||
		matchesKey(data, "alt+return") ||
		matchesKey(data, "shift+enter") ||
		matchesKey(data, "shift+return")
	);
}

function isCommitChord(data: string): boolean {
	return (
		data === "\r" ||
		data === "\n" ||
		matchesKey(data, "enter") ||
		matchesKey(data, "return") ||
		matchesLayoutChord(data, "ctrl+s")
	);
}

export function classifyQuotesEditKey(data: string): QuotesEditKeyAction {
	if (data === "\x1b" || matchesKey(data, "escape")) {
		return { kind: "cancel" };
	}
	if (data.startsWith("\x1b\r") || data.startsWith("\x1b\n")) {
		return { kind: "newline-prefix", tail: data.slice(2) };
	}
	if (isNewlineChord(data)) return { kind: "newline" };
	if (matchesLayoutChord(data, "ctrl+shift+z") || matchesLayoutChord(data, "ctrl+y")) {
		return { kind: "redo" };
	}
	if (matchesLayoutChord(data, "ctrl+z")) return { kind: "undo" };
	if (isCommitChord(data)) return { kind: "commit" };
	return { kind: "editor" };
}

function classifySingleLetterInspectKey(lower: string): QuotesInspectKeyAction {
	if (lower === "e" || lower === "у") return "edit";
	if (lower === "d" || lower === "в" || lower === "r" || lower === "к") return "remove";
	if (lower === "c" || lower === "с") return "clear";
	return "none";
}

function classifyInspectNavigationKey(
	data: string,
	kb: KeybindingsManager,
): QuotesInspectKeyAction | undefined {
	if (matchesKey(data, "up") || matchesLayoutChord(data, "ctrl+p") || kb.matches(data, "tui.select.up")) {
		return "up";
	}
	if (matchesKey(data, "down") || matchesLayoutChord(data, "ctrl+n") || kb.matches(data, "tui.select.down")) {
		return "down";
	}
	if (matchesKey(data, "pageUp") || kb.matches(data, "tui.select.pageUp")) {
		return "pageUp";
	}
	if (matchesKey(data, "pageDown") || kb.matches(data, "tui.select.pageDown")) {
		return "pageDown";
	}
	return undefined;
}

function isInspectConfirmKey(data: string, kb: KeybindingsManager): boolean {
	return (
		data === "\r" ||
		data === "\n" ||
		matchesKey(data, "enter") ||
		matchesKey(data, "return") ||
		kb.matches(data, "tui.select.confirm")
	);
}

export function classifyQuotesInspectKey(
	data: string,
	kb: KeybindingsManager,
): QuotesInspectKeyAction {
	if (data === "\x1b" || matchesKey(data, "escape") || kb.matches(data, "tui.select.cancel")) {
		return "close";
	}
	const nav = classifyInspectNavigationKey(data, kb);
	if (nav) return nav;
	if (isInspectConfirmKey(data, kb)) return "edit";
	if (matchesKey(data, "delete") || matchesKey(data, "backspace")) return "remove";
	return data.length === 1 ? classifySingleLetterInspectKey(data.toLowerCase()) : "none";
}

export function clampQuotesListViewport(
	selectedIdx: number,
	scrollOffset: number,
	itemCount: number,
	maxVisibleRows = MAX_LIST_VISIBLE_ROWS,
): { readonly selectedIdx: number; readonly scrollOffset: number } {
	if (itemCount <= 0) return { selectedIdx: 0, scrollOffset: 0 };
	const safeSelected = Math.max(0, Math.min(selectedIdx, itemCount - 1));
	let nextOffset = scrollOffset;
	if (safeSelected < nextOffset) nextOffset = safeSelected;
	if (safeSelected >= nextOffset + maxVisibleRows) {
		nextOffset = safeSelected - maxVisibleRows + 1;
	}
	nextOffset = Math.max(0, Math.min(nextOffset, Math.max(0, itemCount - maxVisibleRows)));
	return { selectedIdx: safeSelected, scrollOffset: nextOffset };
}

export interface QuotesEditHistory {
	readonly undoStack: string[];
	readonly redoStack: string[];
}

export function recordQuoteEditSnapshot(
	history: QuotesEditHistory,
	beforeText: string,
	afterText: string,
): void {
	if (afterText === beforeText) return;
	history.undoStack.push(beforeText);
	if (history.undoStack.length > MAX_EDIT_UNDO_ENTRIES) {
		history.undoStack.shift();
	}
	history.redoStack.length = 0;
}

export function buildQuotesListRow(params: {
	readonly item: ActiveDraftQuoteItem;
	readonly isSelected: boolean;
	readonly isHovered: boolean;
	readonly innerWidth: number;
	readonly theme: Theme;
	readonly palette: ReturnType<typeof getThemeSurfacePalette>;
}): string {
	const { item, isSelected, isHovered, innerWidth, theme, palette } = params;
	const cursorGlyph = isSelected ? fgRgb(palette.accentBright, "▸ ") : "  ";
	const pillStr = styleInlinePromptChip(item.token, {
		kind: "quote",
		theme,
		active: isSelected,
	});
	const sourceMeta = item.entry.sourceLabel ? theme.fg("dim", ` · ${item.entry.sourceLabel}`) : "";
	const firstLine = (item.entry.text.split("\n")[0] ?? "").trim();
	const leftPart = `${cursorGlyph}${pillStr}${sourceMeta}`;
	const snippetBudget = Math.max(0, innerWidth - visibleWidth(leftPart) - 3);
	const snippetPart =
		snippetBudget >= 6 && firstLine
			? theme.fg("muted", `  ${truncateToWidth(firstLine, snippetBudget, "…")}`)
			: "";

	let rowText = truncateToWidth(`${leftPart}${snippetPart}`, innerWidth, "…");
	rowText += " ".repeat(Math.max(0, innerWidth - visibleWidth(rowText)));
	if (isSelected) return bgRgb(palette.selectedRowBg, rowText);
	if (isHovered) return bgRgb(palette.hoveredRowBg, rowText);
	return rowText;
}

export function buildQuotePreviewLines(
	item: ActiveDraftQuoteItem,
	innerWidth: number,
	theme: Theme,
	accentRgb: readonly [number, number, number],
): string[] {
	const rawLines = item.entry.text.replace(/\t/g, "  ").split("\n");
	const wrapAvail = Math.max(8, innerWidth - 3);
	const previewLines: string[] = [];
	let sourceConsumed = 0;

	for (const srcLine of rawLines) {
		const wrapped = wrapTextWithAnsi(srcLine.length > 0 ? srcLine : " ", wrapAvail);
		if (previewLines.length + wrapped.length > MAX_PREVIEW_LINES && previewLines.length > 0) {
			break;
		}
		for (const wLine of wrapped.slice(0, MAX_PREVIEW_LINES - previewLines.length)) {
			previewLines.push(`${fgRgb(accentRgb, "│")} ${theme.fg("text", wLine)}`);
		}
		sourceConsumed += 1;
		if (previewLines.length >= MAX_PREVIEW_LINES) break;
	}

	const remainingLines = rawLines.length - sourceConsumed;
	if (remainingLines > 0) {
		previewLines.push(
			theme.fg(
				"dim",
				`  … (+${remainingLines} ${remainingLines === 1 ? "line" : "lines"})`,
			),
		);
	}
	return previewLines;
}
