import type { ImageContent } from "@earendil-works/pi-ai";

export const PROMPT_CHIPS_CUSTOM_ENTRY_TYPE = "conarti-prompt-chips";
export const PASTE_CHIP_MIN_LINES = 4;
export const PASTE_CHIP_MAX_INLINE_CHARS = 300;

/**
 * Единый источник грамматики встроенных токенов `Prompt Chip` для парсинга и подсветки.
 */
export const PROMPT_CHIP_TOKEN_BODY_SOURCE =
	"\\[(?:🖼 Image #(\\d+)|📋 Pasted #(\\d+) · (\\d+ (?:lines?|chars?))|❝ Quote #(\\d+) · (\\d+ lines?))\\]";

const PROMPT_CHIP_TOKEN_RE = new RegExp(PROMPT_CHIP_TOKEN_BODY_SOURCE, "gu");
export const IMAGE_MARKER_RE = /\[Image #(\d+)(?::[^\S\n]*([^\]\n]*))?\]/g;

export type PromptChipKind = "image" | "paste" | "quote";

export interface ImagePromptChipData {
	readonly kind: "image";
	readonly id: string;
	readonly filePath: string;
	readonly fileName: string;
	readonly mimeType: string;
	readonly byteLength: number;
	readonly base64Data?: string;
	readonly widthPx?: number;
	readonly heightPx?: number;
}

export interface PastePromptChipData {
	readonly kind: "paste";
	readonly id: string;
	readonly text: string;
	readonly lineCount: number;
	readonly charCount: number;
	readonly metric: "lines" | "chars";
}

export interface QuotePromptChipData {
	readonly kind: "quote";
	readonly id: string;
	readonly text: string;
	readonly lineCount: number;
	readonly charCount: number;
	readonly sourceLabel?: string;
}

export type PromptChipEntry = ImagePromptChipData | PastePromptChipData | QuotePromptChipData;

export interface RegisteredPromptChip<T extends PromptChipEntry = PromptChipEntry> {
	readonly entry: T;
	readonly number: number;
	readonly token: string;
}

export interface PromptChipSpan {
	readonly kind: PromptChipKind;
	readonly number: number;
	readonly token: string;
	readonly suffix?: string;
	readonly start: number;
	readonly end: number;
}

export interface TextPasteClassification {
	readonly shouldCreateChip: boolean;
	readonly normalizedText: string;
	readonly lineCount: number;
	readonly charCount: number;
}

export interface RegisterImageChipInput {
	readonly filePath: string;
	readonly fileName: string;
	readonly mimeType: string;
	readonly byteLength: number;
	readonly base64Data?: string;
	readonly widthPx?: number;
	readonly heightPx?: number;
}

export interface PromptChipUndoSnapshot {
	readonly bindings: ReadonlyArray<readonly [string, string]>;
	readonly nextDraftNumber: number;
}

export interface SyncDraftLinesResult {
	readonly lines: string[];
	readonly cursorLine: number;
	readonly cursorCol: number;
	readonly changed: boolean;
}

export interface SerializedImageChip {
	readonly imageIndex?: number;
	readonly id: string;
	readonly kind: "image";
	readonly number: number;
	readonly token: string;
	readonly filePath: string;
	readonly fileName: string;
	readonly mimeType: string;
	readonly byteLength: number;
	readonly widthPx?: number;
	readonly heightPx?: number;
}

export interface SerializedPasteChip {
	readonly id: string;
	readonly kind: "paste";
	readonly number: number;
	readonly token: string;
	readonly lineCount: number;
	readonly charCount: number;
	readonly metric: "lines" | "chars";
	readonly previewText: string;
}

export interface SerializedQuoteChip {
	readonly id: string;
	readonly kind: "quote";
	readonly number: number;
	readonly token: string;
	readonly lineCount: number;
	readonly charCount: number;
	readonly sourceLabel?: string;
	readonly previewText: string;
}

export type SerializedPromptChip = SerializedImageChip | SerializedPasteChip | SerializedQuoteChip;

export interface PersistedPromptChipsPayload {
	readonly timestamp?: number | string;
	readonly displayText: string;
	readonly expandedText: string;
	readonly chips: readonly SerializedPromptChip[];
}

export interface ExpandDraftResult {
	readonly transformed: boolean;
	readonly text: string;
	readonly images?: ImageContent[];
	readonly record?: PersistedPromptChipsPayload;
}

export interface ReconstructedSubmittedPrompt {
	readonly displayText: string;
	readonly chips: readonly SerializedPromptChip[];
}

export function stripLeadingSkillSlashPrefix(text: string): string {
	return text.replace(/^(?:\s*\/skill:[^\s]+)+\s*/u, "");
}

export function isImageContent(part: unknown): part is ImageContent {
	if (!part || typeof part !== "object") return false;
	const candidate = part as Partial<ImageContent>;
	return (
		candidate.type === "image" &&
		typeof candidate.data === "string" &&
		typeof candidate.mimeType === "string"
	);
}

export function inferChipKindFromToken(token: string): PromptChipKind {
	if (token.startsWith("[🖼")) return "image";
	if (token.startsWith("[📋")) return "paste";
	return "quote";
}

export function decodeBracketedPasteControlSequences(raw: string): string {
	return raw.replace(/\x1b\[(\d+);5u/g, (match, code) => {
		const cp = Number(code);
		if (cp >= 97 && cp <= 122) return String.fromCharCode(cp - 96);
		if (cp >= 65 && cp <= 90) return String.fromCharCode(cp - 64);
		return match;
	});
}

export function normalizePastedPlainText(raw: string): string {
	const decoded = decodeBracketedPasteControlSequences(raw)
		.replace(/\r\n/g, "\n")
		.replace(/\r/g, "\n");
	let out = "";
	for (let i = 0; i < decoded.length; i += 1) {
		const ch = decoded[i]!;
		const code = ch.charCodeAt(0);
		if (ch === "\n" || ch === "\t" || code >= 32) {
			out += ch;
		}
	}
	return out;
}

export function classifyTextPaste(raw: string): TextPasteClassification {
	const normalizedText = normalizePastedPlainText(raw);
	const lineCount = normalizedText.length === 0 ? 0 : normalizedText.split("\n").length;
	const charCount = normalizedText.length;
	const shouldCreateChip =
		lineCount >= PASTE_CHIP_MIN_LINES || charCount > PASTE_CHIP_MAX_INLINE_CHARS;
	return {
		shouldCreateChip,
		normalizedText,
		lineCount,
		charCount,
	};
}

export function formatPromptChipToken(entry: PromptChipEntry, number: number): string {
	switch (entry.kind) {
		case "image":
			return `[🖼 Image #${number}]`;
		case "paste": {
			if (entry.metric === "chars") {
				const unit = entry.charCount === 1 ? "char" : "chars";
				return `[📋 Pasted #${number} · ${entry.charCount} ${unit}]`;
			}
			const unit = entry.lineCount === 1 ? "line" : "lines";
			return `[📋 Pasted #${number} · ${entry.lineCount} ${unit}]`;
		}
		case "quote": {
			const unit = entry.lineCount === 1 ? "line" : "lines";
			return `[❝ Quote #${number} · ${entry.lineCount} ${unit}]`;
		}
	}
}

function parseMatchedSpan(match: RegExpExecArray): PromptChipSpan {
	const token = match[0];
	const start = match.index ?? 0;
	const end = start + token.length;
	if (match[1] !== undefined) {
		return { kind: "image", number: Number.parseInt(match[1], 10), token, start, end };
	}
	if (match[2] !== undefined) {
		return {
			kind: "paste",
			number: Number.parseInt(match[2], 10),
			token,
			suffix: match[3],
			start,
			end,
		};
	}
	return {
		kind: "quote",
		number: Number.parseInt(match[4] ?? "1", 10),
		token,
		suffix: match[5],
		start,
		end,
	};
}

export function findPromptChipSpans(text: string): PromptChipSpan[] {
	if (!text || !text.includes("[")) return [];
	const spans: PromptChipSpan[] = [];
	for (const match of text.matchAll(PROMPT_CHIP_TOKEN_RE)) {
		spans.push(parseMatchedSpan(match));
	}
	return spans;
}

export function makeChipBindingKey(kind: PromptChipKind, number: number): string {
	return `${kind}:${number}`;
}

export function formatBlockquote(text: string): string {
	return text
		.split("\n")
		.map((line) => (line.length > 0 ? `> ${line}` : ">"))
		.join("\n");
}

export function serializePromptChip(
	entry: ImagePromptChipData,
	number: number,
): SerializedImageChip;
export function serializePromptChip(
	entry: PromptChipEntry,
	number: number,
): SerializedPromptChip;
export function serializePromptChip(
	entry: PromptChipEntry,
	number: number,
): SerializedPromptChip {
	const token = formatPromptChipToken(entry, number);
	switch (entry.kind) {
		case "image":
			return {
				id: entry.id,
				kind: "image",
				number,
				token,
				filePath: entry.filePath,
				fileName: entry.fileName,
				mimeType: entry.mimeType,
				byteLength: entry.byteLength,
				...(entry.widthPx !== undefined ? { widthPx: entry.widthPx } : {}),
				...(entry.heightPx !== undefined ? { heightPx: entry.heightPx } : {}),
			};
		case "paste":
			return {
				id: entry.id,
				kind: "paste",
				number,
				token,
				lineCount: entry.lineCount,
				charCount: entry.charCount,
				metric: entry.metric,
				previewText: entry.text,
			};
		case "quote":
			return {
				id: entry.id,
				kind: "quote",
				number,
				token,
				lineCount: entry.lineCount,
				charCount: entry.charCount,
				...(entry.sourceLabel ? { sourceLabel: entry.sourceLabel } : {}),
				previewText: entry.text,
			};
	}
}
