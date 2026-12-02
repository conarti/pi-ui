import { formatSize, type Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { t } from "../../shared/i18n.ts";
import { hasMarkdownFormatting, renderPopupMarkdownLines } from "../../shared/popup-markdown.ts";
import type {
	SerializedImageChip,
	SerializedPasteChip,
	SerializedPromptChip,
	SerializedQuoteChip,
} from "./registry.ts";

export const MAX_PREVIEW_BODY_ROWS = 14;
export const MAX_PREVIEW_WIDTH = 84;
export const THUMB_MAX_WIDTH_CELLS = 36;
export const THUMB_MAX_HEIGHT_CELLS = 12;

export interface PreviewImageSource {
	readonly base64Data: string;
	readonly mimeType: string;
	readonly widthPx?: number;
	readonly heightPx?: number;
}

export interface PreviewPopupActions {
	readonly resolveImageData?: (chip: SerializedPromptChip) => PreviewImageSource | undefined;
	readonly resolveFullText?: (chip: SerializedPromptChip) => string | undefined;
	readonly onCopy?: (chip: SerializedPromptChip, fullText: string) => void;
	readonly onEdit?: (chip: SerializedPromptChip) => void;
	readonly onRemove?: (chip: SerializedPromptChip) => void;
}

export interface PreviewContentLine {
	readonly text: string;
	readonly muted?: boolean;
	readonly markdown?: boolean;
}

export interface PreviewContentSpec {
	readonly title: string;
	readonly lines: PreviewContentLine[];
	readonly allLines: PreviewContentLine[];
	readonly scrollable: boolean;
}

export interface BuildChipPreviewSpecOptions {
	readonly wrapWidth?: number;
	readonly fullText?: string;
	readonly theme?: Theme;
}

export function wrapPlainLines(
	rawLines: readonly string[],
	textWidth: number,
	prefix = "",
): Array<{ text: string; muted?: boolean }> {
	const safeWidth = Math.max(8, textWidth);
	const prefixW = visibleWidth(prefix);
	const innerW = Math.max(4, safeWidth - prefixW);
	const out: Array<{ text: string; muted?: boolean }> = [];
	for (const raw of rawLines) {
		if (!raw) {
			out.push({ text: prefix ? prefix.trimEnd() : " " });
			continue;
		}
		const wrapped = wrapTextWithAnsi(raw, innerW);
		for (const part of wrapped) {
			out.push({ text: prefix ? `${prefix}${part}` : part });
		}
	}
	return out.length > 0 ? out : [{ text: " " }];
}

function buildTruncatedPreviewResult(
	title: string,
	allLines: PreviewContentLine[],
): PreviewContentSpec {
	const shown = allLines.slice(0, MAX_PREVIEW_BODY_ROWS);
	const remaining = Math.max(0, allLines.length - shown.length);
	if (remaining > 0) {
		shown.push({
			text: t(remaining === 1 ? "chips.popup.moreLine" : "chips.popup.moreLines", {
				count: remaining,
			}),
			muted: true,
		});
	}
	return {
		title,
		lines: shown.length > 0 ? shown : [{ text: " " }],
		allLines: allLines.length > 0 ? allLines : [{ text: " " }],
		scrollable: allLines.length > MAX_PREVIEW_BODY_ROWS,
	};
}

function buildTextPreviewLines(
	sourceText: string,
	options: {
		readonly wrapWidth?: number;
		readonly theme?: Theme;
		readonly quoteRail?: boolean;
	},
): PreviewContentLine[] {
	const { wrapWidth, theme, quoteRail } = options;
	if (wrapWidth && theme && hasMarkdownFormatting(sourceText)) {
		const mdOptions = quoteRail ? { quoteRail: true } : undefined;
		return renderPopupMarkdownLines(sourceText, wrapWidth, theme, mdOptions).map((line) => ({
			text: line,
			markdown: true,
		}));
	}
	const rawLines = sourceText.replace(/\t/g, "  ").split("\n");
	if (wrapWidth) {
		return wrapPlainLines(rawLines, wrapWidth, quoteRail ? "│ " : "");
	}
	if (quoteRail) {
		return rawLines.map((line) => ({ text: line.length > 0 ? `│ ${line}` : "│" }));
	}
	return rawLines.map((line) => ({ text: line.length > 0 ? line : " " }));
}

export function buildImagePreviewSpec(chip: SerializedImageChip): PreviewContentSpec {
	const metaParts: string[] = [];
	if (chip.widthPx && chip.heightPx) {
		metaParts.push(`${chip.widthPx}×${chip.heightPx}`);
	}
	if (chip.byteLength > 0) {
		metaParts.push(formatSize(chip.byteLength));
	}
	metaParts.push(chip.mimeType);

	const lines: PreviewContentLine[] = [
		{ text: t("chips.popup.file", { name: chip.fileName }) },
		{ text: t("chips.popup.size", { size: metaParts.join(" · ") }), muted: true },
	];
	if (chip.filePath) {
		lines.push({ text: t("chips.popup.path", { path: chip.filePath }), muted: true });
	}
	return {
		title: t("chips.popup.image", { number: chip.number }),
		lines,
		allLines: lines,
		scrollable: false,
	};
}

function slicePreviewBodyRows(
	title: string,
	sourceText: string,
	options?: BuildChipPreviewSpecOptions,
	quoteRail = false,
): PreviewContentSpec {
	const allLines = buildTextPreviewLines(sourceText, {
		wrapWidth: options?.wrapWidth,
		theme: options?.theme,
		quoteRail,
	});
	return buildTruncatedPreviewResult(title, allLines);
}

export function buildPastePreviewSpec(
	chip: SerializedPasteChip,
	options?: BuildChipPreviewSpecOptions,
): PreviewContentSpec {
	const count = chip.metric === "chars" ? chip.charCount : chip.lineCount;
	const key =
		chip.metric === "chars"
			? count === 1
				? "chips.popup.pasteChar"
				: "chips.popup.pasteChars"
			: count === 1
				? "chips.popup.pasteLine"
				: "chips.popup.pasteLines";
	const title = t(key, { number: chip.number, count });
	return slicePreviewBodyRows(title, options?.fullText ?? chip.previewText ?? "", options);
}

export function buildQuotePreviewSpec(
	chip: SerializedQuoteChip,
	options?: BuildChipPreviewSpecOptions,
): PreviewContentSpec {
	const title = t(chip.lineCount === 1 ? "chips.popup.quoteLine" : "chips.popup.quoteLines", {
		number: chip.number,
		count: chip.lineCount,
	});
	return slicePreviewBodyRows(title, options?.fullText ?? chip.previewText ?? "", options, true);
}

export function buildChipPreviewSpec(
	chip: SerializedPromptChip,
	options?: BuildChipPreviewSpecOptions,
): PreviewContentSpec {
	if (chip.kind === "image") {
		return buildImagePreviewSpec(chip);
	}
	if (chip.kind === "paste") {
		return buildPastePreviewSpec(chip, options);
	}
	return buildQuotePreviewSpec(chip, options);
}
