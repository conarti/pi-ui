import { basename } from "node:path";
import type { ImageContent } from "@earendil-works/pi-ai";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import {
	findPromptChipSpans,
	formatBlockquote,
	IMAGE_MARKER_RE,
	isImageContent,
	PROMPT_CHIPS_CUSTOM_ENTRY_TYPE,
	serializePromptChip,
	type PersistedPromptChipsPayload,
	type PromptChipEntry,
	type PromptChipSpan,
	type ReconstructedSubmittedPrompt,
	type SerializedPromptChip,
} from "./tokens.ts";

const IMAGE_PLACEHOLDER_TOKEN_RE = /\[изображение\]/gu;
/* AgentSession._normalizePromptImages дописывает в конец текста метки вида [Image: original WxH, displayed at ...] или [Image skipped: ...] */
const TRAILING_IMAGE_PLACEHOLDER_RE =
	/(?:\s*(?:\[изображение\]|\[Image(?: skipped)?:\s*(?!#\d+:)[^\]]*\]))+\s*$/u;
const TRAILING_SYNTHETIC_IMAGE_PILLS_RE = /((?:\s*\[🖼 Image #\d+\])+)\s*$/u;
const SYNTHETIC_IMAGE_PILL_RE = /\[🖼 Image #(\d+)\]/gu;
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

export function stripTrailingImagePlaceholders(text: string): string {
	return text.replace(/\r\n?/g, "\n").replace(TRAILING_IMAGE_PLACEHOLDER_RE, "").trim();
}

/* renderUserPromptCardLines заменяет табы на два пробела, поэтому ключи поиска нормализуют их одинаково */
export function canonicalizePromptLookupText(text: string): string {
	const sanitized = stripTerminalSequences(text.replace(/\r\n?/g, "\n"))
		.replace(CONTROL_CHARS_RE, "")
		.replace(/\t/g, "  ");
	return stripTrailingImagePlaceholders(sanitized);
}

function inferImageMimeTypeFromPath(filePath: string): string {
	const lower = filePath.toLowerCase();
	if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
	if (lower.endsWith(".webp")) return "image/webp";
	if (lower.endsWith(".gif")) return "image/gif";
	return "image/png";
}

export function buildFallbackImageChip(number: number, filePath = ""): SerializedPromptChip {
	return {
		id: `fallback-image-${number}`,
		kind: "image",
		number,
		token: `[🖼 Image #${number}]`,
		filePath,
		fileName: filePath ? basename(filePath) || `image-${number}.png` : `Image #${number}`,
		mimeType: filePath ? inferImageMimeTypeFromPath(filePath) : "image/png",
		byteLength: 0,
	};
}

function extractLegacyQuoteCandidate(
	expandedText: string,
	start: number,
	lineCount: number,
): string | undefined {
	if (start > 0 && expandedText[start - 1] !== "\n") return undefined;
	const lines = expandedText.slice(start).split("\n", lineCount);
	if (lines.length !== lineCount) return undefined;
	if (!lines.every((line) => line === ">" || line.startsWith("> "))) return undefined;
	return lines.map((line) => line.slice(2)).join("\n");
}

/* Старые записи хранят обрезанное превью, но содержат развёрнутый текст запроса: восстанавливаем только однозначное совпадение. */
export function restoreLegacyPreview(
	chip: SerializedPromptChip,
	expandedText: string,
): SerializedPromptChip {
	if (chip.kind === "image" || !chip.previewText || chip.previewText.length >= chip.charCount) {
		return chip;
	}
	const prefix = chip.kind === "quote" ? formatBlockquote(chip.previewText) : chip.previewText;
	let restored: string | undefined;
	for (
		let start = expandedText.indexOf(prefix);
		start >= 0;
		start = expandedText.indexOf(prefix, start + 1)
	) {
		if (expandedText.length - start < chip.charCount) break;
		const candidate =
			chip.kind === "paste"
				? expandedText.slice(start, start + chip.charCount)
				: extractLegacyQuoteCandidate(expandedText, start, chip.lineCount);
		if (
			candidate === undefined ||
			candidate.length !== chip.charCount ||
			candidate.split("\n").length !== chip.lineCount ||
			!candidate.startsWith(chip.previewText)
		) {
			continue;
		}
		if (restored !== undefined && restored !== candidate) return chip;
		restored = candidate;
	}
	return restored === undefined ? chip : { ...chip, previewText: restored };
}

function computeQuoteLeadSpacing(combinedBefore: string): {
	readonly trimmedBefore: string;
	readonly lead: string;
} {
	const trimmedBefore = combinedBefore.replace(/[ \t]+$/, "");
	if (trimmedBefore.length === 0) {
		return { trimmedBefore, lead: "" };
	}
	if (/\n[ \t]*\n$/.test(trimmedBefore)) {
		return { trimmedBefore: trimmedBefore.replace(/\n[ \t]*\n$/, "\n\n"), lead: "" };
	}
	return { trimmedBefore, lead: trimmedBefore.endsWith("\n") ? "\n" : "\n\n" };
}

function computeQuoteTrailSpacing(restAfter: string): {
	readonly skipAfterChars: number;
	readonly trail: string;
} {
	if (restAfter.length === 0 || /^\n[ \t]*\n/.test(restAfter)) {
		return { skipAfterChars: 0, trail: "" };
	}
	if (restAfter.startsWith("\n")) {
		return { skipAfterChars: 0, trail: "\n" };
	}
	const wsMatch = /^[ \t]+/.exec(restAfter);
	const skipAfterChars = wsMatch ? wsMatch[0].length : 0;
	const afterTrimmed = restAfter.slice(skipAfterChars);
	if (afterTrimmed.length === 0 || /^\n[ \t]*\n/.test(afterTrimmed)) {
		return { skipAfterChars, trail: "" };
	}
	return { skipAfterChars, trail: afterTrimmed.startsWith("\n") ? "\n" : "\n\n" };
}

export interface ExpandedChipSpansOutput {
	readonly anyExpanded: boolean;
	readonly expandedText: string;
	readonly attachedImages: ImageContent[];
	readonly serializedChips: SerializedPromptChip[];
}

export function expandPromptChipSpans(params: {
	readonly inputText: string;
	readonly spans: readonly PromptChipSpan[];
	readonly existingImages?: readonly ImageContent[];
	readonly resolveForSpan: (span: PromptChipSpan) => PromptChipEntry | undefined;
}): ExpandedChipSpansOutput {
	const { inputText, spans, existingImages, resolveForSpan } = params;
	const attachedImages: ImageContent[] = existingImages ? [...existingImages] : [];
	const attachedImageIndices = new Map<string, number>();
	const serializedChips: SerializedPromptChip[] = [];
	let anyExpanded = false;
	let expanded = "";
	let cursor = 0;

	for (const span of spans) {
		const entry = resolveForSpan(span);
		if (!entry) {
			expanded += inputText.slice(cursor, span.end);
			cursor = span.end;
			continue;
		}
		anyExpanded = true;
		const chunkBefore = inputText.slice(cursor, span.start);

		if (entry.kind === "image") {
			expanded += `${chunkBefore}[Image #${span.number}${entry.filePath ? `: ${entry.filePath}` : ""}]`;
			if (entry.base64Data && !attachedImageIndices.has(entry.id)) {
				attachedImageIndices.set(entry.id, attachedImages.length);
				attachedImages.push({
					type: "image",
					data: entry.base64Data,
					mimeType: entry.mimeType,
				});
			}
			serializedChips.push({
				...serializePromptChip(entry, span.number),
				imageIndex: attachedImageIndices.get(entry.id) ?? -1,
			});
			cursor = span.end;
			continue;
		}

		serializedChips.push(serializePromptChip(entry, span.number));
		if (entry.kind === "paste") {
			expanded += chunkBefore + entry.text;
			cursor = span.end;
			continue;
		}

		const { trimmedBefore, lead } = computeQuoteLeadSpacing(expanded + chunkBefore);
		const { skipAfterChars, trail } = computeQuoteTrailSpacing(inputText.slice(span.end));
		expanded = `${trimmedBefore}${lead}${formatBlockquote(entry.text)}${trail}`;
		cursor = span.end + skipAfterChars;
	}

	expanded += inputText.slice(cursor);
	return {
		anyExpanded,
		expandedText: expanded,
		attachedImages,
		serializedChips,
	};
}

interface RawSessionEntryShape {
	readonly type?: unknown;
	readonly id?: unknown;
	readonly parentId?: unknown;
	readonly timestamp?: unknown;
	readonly customType?: unknown;
	readonly data?: unknown;
	readonly message?: {
		readonly role?: unknown;
		readonly timestamp?: unknown;
		readonly content?: unknown;
	};
}

function parseCustomPayloadEntry(data: unknown): PersistedPromptChipsPayload | undefined {
	if (!data || typeof data !== "object") return undefined;
	const candidate = data as Partial<PersistedPromptChipsPayload>;
	if (
		typeof candidate.displayText !== "string" ||
		typeof candidate.expandedText !== "string" ||
		!Array.isArray(candidate.chips)
	) {
		return undefined;
	}
	const expandedText = candidate.expandedText;
	return {
		timestamp: candidate.timestamp,
		displayText: candidate.displayText,
		expandedText,
		chips: candidate.chips.map((chip) => restoreLegacyPreview(chip, expandedText)),
	};
}

export interface HydratedPromptChipHandlers {
	onPayload(payload: PersistedPromptChipsPayload): void;
	lookupByTimestamp(ts: string): PersistedPromptChipsPayload | undefined;
	onUserMessageMatch(params: {
		readonly payload: PersistedPromptChipsPayload;
		readonly images: readonly ImageContent[];
		readonly entryId?: string;
		readonly entryTimestamp?: string;
		readonly messageTimestamp?: string;
	}): void;
}

function matchPersistedUserEntry(
	entry: RawSessionEntryShape,
	customByEntryId: ReadonlyMap<string, PersistedPromptChipsPayload>,
	immediatelyPrecedingPayload: PersistedPromptChipsPayload | undefined,
	handlers: HydratedPromptChipHandlers,
): void {
	if (!entry.message || entry.message.role !== "user") return;
	const msgTs = entry.message.timestamp;
	const byParent =
		typeof entry.parentId === "string" ? customByEntryId.get(entry.parentId) : undefined;
	const byMsgTs = msgTs !== undefined ? handlers.lookupByTimestamp(String(msgTs)) : undefined;
	const matched = byParent ?? byMsgTs ?? immediatelyPrecedingPayload;
	if (!matched) return;

	const images = Array.isArray(entry.message.content)
		? entry.message.content.filter(isImageContent)
		: [];
	handlers.onUserMessageMatch({
		payload: matched,
		images,
		entryId: entry.id !== undefined && entry.id !== null ? String(entry.id) : undefined,
		entryTimestamp:
			typeof entry.timestamp === "string" || typeof entry.timestamp === "number"
				? String(entry.timestamp)
				: undefined,
		messageTimestamp:
			typeof msgTs === "string" || typeof msgTs === "number" ? String(msgTs) : undefined,
	});
}

export function walkPersistedPromptChipEntries(
	entries: readonly unknown[],
	handlers: HydratedPromptChipHandlers,
): void {
	const customByEntryId = new Map<string, PersistedPromptChipsPayload>();
	let immediatelyPrecedingPayload: PersistedPromptChipsPayload | undefined;

	for (const raw of entries) {
		if (!raw || typeof raw !== "object") continue;
		const entry = raw as RawSessionEntryShape;

		if (entry.type === "custom" && entry.customType === PROMPT_CHIPS_CUSTOM_ENTRY_TYPE) {
			const payload = parseCustomPayloadEntry(entry.data);
			if (payload) {
				handlers.onPayload(payload);
				if (typeof entry.id === "string" && entry.id.length > 0) {
					customByEntryId.set(entry.id, payload);
				}
			}
			immediatelyPrecedingPayload = payload;
			continue;
		}

		if (entry.type === "message") {
			matchPersistedUserEntry(entry, customByEntryId, immediatelyPrecedingPayload, handlers);
		}
		immediatelyPrecedingPayload = undefined;
	}
}

function appendExtraImagePills(
	baseDisplay: string,
	baseChips: readonly SerializedPromptChip[],
	extraNumbers: readonly number[],
): ReconstructedSubmittedPrompt {
	if (extraNumbers.length === 0) {
		return { displayText: baseDisplay, chips: baseChips };
	}
	const extraChips = extraNumbers.map((n) => buildFallbackImageChip(n));
	const suffix = extraChips.map((c) => c.token).join(" ");
	return {
		displayText: baseDisplay ? `${baseDisplay} ${suffix}` : suffix,
		chips: [...baseChips, ...extraChips],
	};
}

function serializeFallbackInlineSpan(
	span: PromptChipSpan,
	fallbackByNum: ReadonlyMap<number, SerializedPromptChip>,
	knownEntry: PromptChipEntry | undefined,
): SerializedPromptChip {
	if (knownEntry && knownEntry.kind === span.kind) {
		return serializePromptChip(knownEntry, span.number);
	}
	if (span.kind === "image") {
		return (
			fallbackByNum.get(span.number) ?? {
				id: `inline-image-${span.number}`,
				kind: "image",
				number: span.number,
				token: span.token,
				filePath: "",
				fileName: `Image #${span.number}`,
				mimeType: "image/png",
				byteLength: 0,
			}
		);
	}
	if (span.kind === "paste") {
		const numVal = Number.parseInt(span.suffix ?? "1", 10) || 1;
		const isChars = Boolean(span.suffix?.includes("char"));
		return {
			id: `inline-paste-${span.number}`,
			kind: "paste",
			number: span.number,
			token: span.token,
			lineCount: isChars ? 1 : numVal,
			charCount: isChars ? numVal : 0,
			metric: isChars ? "chars" : "lines",
			previewText: span.token,
		};
	}
	const qLines = Number.parseInt(span.suffix ?? "1", 10) || 1;
	return {
		id: `inline-quote-${span.number}`,
		kind: "quote",
		number: span.number,
		token: span.token,
		lineCount: qLines,
		charCount: 0,
		previewText: span.token,
	};
}

function rebuildFallbackSubmittedPrompt(
	clean: string,
	placeholderCount: number,
	resolveKnownSpan: (span: PromptChipSpan) => PromptChipEntry | undefined,
): ReconstructedSubmittedPrompt {
	const fallbackChips: SerializedPromptChip[] = [];
	let rebuilt = clean.includes("[Image #")
		? clean.replace(IMAGE_MARKER_RE, (_full, numStr: string, rawPath: string | undefined) => {
				const number = Number.parseInt(numStr, 10);
				const chip = buildFallbackImageChip(number, rawPath?.trim());
				fallbackChips.push(chip);
				return chip.token;
			})
		: clean;

	if (placeholderCount > 0) {
		let existingImageCount = 0;
		let maxImageNum = 0;
		for (const span of findPromptChipSpans(rebuilt)) {
			if (span.kind === "image") {
				existingImageCount += 1;
				if (span.number > maxImageNum) maxImageNum = span.number;
			}
		}
		const missingImages = placeholderCount - existingImageCount;
		if (missingImages > 0) {
			const added = Array.from({ length: missingImages }, (_, idx) =>
				buildFallbackImageChip(maxImageNum + idx + 1),
			);
			fallbackChips.push(...added);
			const suffix = added.map((c) => c.token).join(" ");
			rebuilt = rebuilt ? `${rebuilt} ${suffix}` : suffix;
		}
	}

	const inlineSpans = findPromptChipSpans(rebuilt);
	if (fallbackChips.length > 0 && inlineSpans.length === fallbackChips.length) {
		return { displayText: rebuilt, chips: fallbackChips };
	}
	if (inlineSpans.length === 0) {
		return { displayText: rebuilt, chips: [] };
	}

	const fallbackByNum = new Map<number, SerializedPromptChip>(
		fallbackChips.map((c) => [c.number, c]),
	);
	const inlineChips = inlineSpans.map((span) =>
		serializeFallbackInlineSpan(span, fallbackByNum, resolveKnownSpan(span)),
	);
	return { displayText: rebuilt, chips: inlineChips };
}

export function reconstructSubmittedPromptFromIndex(params: {
	readonly rawCardText: string;
	readonly findMatchingRecord: (
		normalizedRaw: string,
		candidateClean: string,
		candidateCanonical: string,
	) => PersistedPromptChipsPayload | undefined;
	readonly resolveKnownSpan: (span: PromptChipSpan) => PromptChipEntry | undefined;
}): ReconstructedSubmittedPrompt {
	const normalizedRaw = params.rawCardText.replace(/\r\n?/g, "\n").trim();
	const placeholderCount = [...normalizedRaw.matchAll(IMAGE_PLACEHOLDER_TOKEN_RE)].length;
	const clean = stripTrailingImagePlaceholders(normalizedRaw);
	const canonical = canonicalizePromptLookupText(normalizedRaw);

	const directRecord = params.findMatchingRecord(normalizedRaw, clean, canonical);
	if (directRecord) {
		const recImageCount = directRecord.chips.filter((c) => c.kind === "image").length;
		const extraCount = Math.max(0, placeholderCount - recImageCount);
		if (extraCount === 0) {
			return { displayText: directRecord.displayText, chips: directRecord.chips };
		}
		const maxImgNum = directRecord.chips.reduce(
			(max, c) => (c.kind === "image" && c.number > max ? c.number : max),
			0,
		);
		const extraNums = Array.from({ length: extraCount }, (_, idx) => maxImgNum + idx + 1);
		return appendExtraImagePills(directRecord.displayText, directRecord.chips, extraNums);
	}

	const trailingPillMatch = TRAILING_SYNTHETIC_IMAGE_PILLS_RE.exec(clean);
	if (trailingPillMatch && trailingPillMatch.index > 0) {
		const strippedClean = clean.slice(0, trailingPillMatch.index).trim();
		const strippedCanonical = canonicalizePromptLookupText(strippedClean);
		const strippedRecord = params.findMatchingRecord(normalizedRaw, strippedClean, strippedCanonical);
		if (strippedRecord) {
			const trailingNums = [...trailingPillMatch[1]!.matchAll(SYNTHETIC_IMAGE_PILL_RE)].map((m) =>
				Number.parseInt(m[1]!, 10),
			);
			return appendExtraImagePills(strippedRecord.displayText, strippedRecord.chips, trailingNums);
		}
	}

	return rebuildFallbackSubmittedPrompt(clean, placeholderCount, params.resolveKnownSpan);
}
