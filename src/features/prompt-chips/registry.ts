import type { ImageContent } from "@earendil-works/pi-ai";
import { getGlobalSlot } from "../../shared/global-slot.ts";
import {
	composeSkillPreviewText,
	extractSkillInvocations,
	splitLeadingSkillTagsPrefix,
} from "../../shared/turn-skill-format.ts";
import {
	canonicalizePromptLookupText,
	expandPromptChipSpans,
	reconstructSubmittedPromptFromIndex,
	stripTrailingImagePlaceholders,
	walkPersistedPromptChipEntries,
} from "./persistence.ts";
import {
	classifyTextPaste,
	findPromptChipSpans,
	formatPromptChipToken,
	makeChipBindingKey,
	normalizePastedPlainText,
	PASTE_CHIP_MIN_LINES,
	stripLeadingSkillSlashPrefix,
	type ExpandDraftResult,
	type ImagePromptChipData,
	type PastePromptChipData,
	type PersistedPromptChipsPayload,
	type PromptChipEntry,
	type PromptChipKind,
	type PromptChipSpan,
	type PromptChipUndoSnapshot,
	type QuotePromptChipData,
	type ReconstructedSubmittedPrompt,
	type RegisteredPromptChip,
	type RegisterImageChipInput,
	type SerializedImageChip,
	type SyncDraftLinesResult,
} from "./tokens.ts";

export {
	classifyTextPaste,
	findPromptChipSpans,
	isImageContent,
	normalizePastedPlainText,
	PROMPT_CHIPS_CUSTOM_ENTRY_TYPE,
	serializePromptChip,
	type PersistedPromptChipsPayload,
	type PromptChipUndoSnapshot,
	type QuotePromptChipData,
	type RegisteredPromptChip,
	type SerializedImageChip,
	type SerializedPasteChip,
	type SerializedPromptChip,
	type SerializedQuoteChip,
} from "./tokens.ts";

const MAX_STAGED_DRAFTS = 12;

interface StagedDraftSnapshot {
	readonly rawText: string;
	readonly bindings: ReadonlyMap<string, string>;
}

interface DistinctDraftSpanItem {
	readonly oldKey: string;
	readonly oldNumber: number;
	readonly order: number;
	readonly chipId: string;
	readonly entry: PromptChipEntry;
}

function rewriteDraftLineTokens(
	line: string,
	spans: readonly PromptChipSpan[],
	replacementByOldKey: ReadonlyMap<string, string>,
	isCursorLine: boolean,
	cursorCol: number,
): { readonly text: string; readonly changed: boolean; readonly nextCursorCol: number } {
	if (spans.length === 0) {
		return { text: line, changed: false, nextCursorCol: cursorCol };
	}
	let rebuilt = "";
	let pos = 0;
	let colDelta = 0;
	let changed = false;

	for (const span of spans) {
		const oldKey = makeChipBindingKey(span.kind, span.number);
		const replacement = replacementByOldKey.get(oldKey) ?? span.token;
		rebuilt += line.slice(pos, span.start) + replacement;
		pos = span.end;
		if (replacement !== span.token) {
			changed = true;
			if (isCursorLine && span.end <= cursorCol) {
				colDelta += replacement.length - span.token.length;
			} else if (isCursorLine && span.start < cursorCol && cursorCol < span.end) {
				colDelta += span.start - cursorCol;
			}
		}
	}

	rebuilt += line.slice(pos);
	const nextCursorCol =
		isCursorLine && colDelta !== 0
			? Math.max(0, Math.min(rebuilt.length, cursorCol + colDelta))
			: cursorCol;
	return { text: rebuilt, changed, nextCursorCol };
}

export class PromptChipRegistry {
	private nextChipSeq = 1;
	private nextDraftNumber = 1;
	private mutationVersion = 1;
	private lastHydratedFirst?: unknown;
	private lastHydratedLast?: unknown;
	private lastHydratedLength = -1;
	private readonly sessionVault = new Map<string, PromptChipEntry>();
	private readonly activeBindings = new Map<string, string>();
	private readonly historyByBindingKey = new Map<string, string>();
	private readonly historyByToken = new Map<string, string>();
	private readonly stagedDrafts: StagedDraftSnapshot[] = [];
	private readonly pendingPersistQueue: PersistedPromptChipsPayload[] = [];
	private readonly submittedByMessageId = new Map<string, PersistedPromptChipsPayload>();
	private readonly submittedByTimestamp = new Map<string, PersistedPromptChipsPayload>();
	private readonly submittedByExpanded = new Map<string, PersistedPromptChipsPayload>();
	private readonly submittedImages = new WeakMap<SerializedImageChip, ImageContent>();

	get version(): number {
		return this.mutationVersion;
	}

	hasHydratedEntries(): boolean {
		return this.lastHydratedLength >= 0;
	}

	getSubmittedImage(chip: SerializedImageChip): ImageContent | undefined {
		return this.submittedImages.get(chip);
	}

	private associateSubmittedImages(
		payload: PersistedPromptChipsPayload,
		images: readonly ImageContent[],
	): void {
		const legacyOrder = [
			...new Set(payload.chips.filter((chip) => chip.kind === "image").map((chip) => chip.id)),
		];
		/* Старые записи не содержат индексов: изображения чипов добавлялись после остальных вложений. */
		const legacyOffset = images.length - legacyOrder.length;
		for (const chip of payload.chips) {
			if (chip.kind !== "image") continue;
			const index =
				chip.imageIndex ?? (legacyOffset >= 0 ? legacyOffset + legacyOrder.indexOf(chip.id) : -1);
			const image = images[index];
			if (image) this.submittedImages.set(chip, image);
		}
	}

	private allocateChipId(): string {
		const id = `chip-${this.nextChipSeq}`;
		this.nextChipSeq += 1;
		return id;
	}

	private allocateDraftNumber(): number {
		const n = this.nextDraftNumber;
		this.nextDraftNumber += 1;
		return n;
	}

	private bindEntry<T extends PromptChipEntry>(entry: T, fixedNumber?: number): RegisteredPromptChip<T> {
		const number = fixedNumber ?? this.allocateDraftNumber();
		const token = formatPromptChipToken(entry, number);
		const key = makeChipBindingKey(entry.kind, number);
		this.sessionVault.set(entry.id, entry);
		this.activeBindings.set(key, entry.id);
		this.historyByBindingKey.set(key, entry.id);
		this.historyByToken.set(token, entry.id);
		this.mutationVersion += 1;
		return { entry, number, token };
	}

	private lookupKnownSpanEntry(
		span: Pick<PromptChipSpan, "kind" | "number" | "token">,
		overrideBindings?: ReadonlyMap<string, string>,
	): PromptChipEntry | undefined {
		const key = makeChipBindingKey(span.kind, span.number);
		const chipId =
			overrideBindings?.get(key) ??
			this.activeBindings.get(key) ??
			this.historyByToken.get(span.token) ??
			this.historyByBindingKey.get(key);
		const entry = chipId ? this.sessionVault.get(chipId) : undefined;
		return entry && entry.kind === span.kind ? entry : undefined;
	}

	registerImage(input: RegisterImageChipInput): RegisteredPromptChip<ImagePromptChipData> {
		return this.bindEntry({
			kind: "image",
			id: this.allocateChipId(),
			filePath: input.filePath,
			fileName: input.fileName,
			mimeType: input.mimeType,
			byteLength: input.byteLength,
			base64Data: input.base64Data,
			widthPx: input.widthPx,
			heightPx: input.heightPx,
		});
	}

	registerPaste(rawText: string): RegisteredPromptChip<PastePromptChipData> {
		const { normalizedText, lineCount, charCount } = classifyTextPaste(rawText);
		const metric: "lines" | "chars" = lineCount >= PASTE_CHIP_MIN_LINES ? "lines" : "chars";
		return this.bindEntry({
			kind: "paste",
			id: this.allocateChipId(),
			text: normalizedText,
			lineCount: Math.max(1, lineCount),
			charCount,
			metric,
		});
	}

	registerQuote(rawText: string, sourceLabel?: string): RegisteredPromptChip<QuotePromptChipData> {
		const trimmedVertical = normalizePastedPlainText(rawText).replace(/^\n+|\n+$/g, "");
		const normalizedText = trimmedVertical.trim().length === 0 ? "" : trimmedVertical;
		const lineCount = Math.max(1, normalizedText.length === 0 ? 1 : normalizedText.split("\n").length);
		return this.bindEntry({
			kind: "quote",
			id: this.allocateChipId(),
			text: normalizedText,
			lineCount,
			charCount: normalizedText.length,
			sourceLabel,
		});
	}

	replaceQuoteAtNumber(
		number: number,
		rawText: string,
		sourceLabelOverride?: string,
	): RegisteredPromptChip<QuotePromptChipData> | undefined {
		const key = makeChipBindingKey("quote", number);
		const existingId = this.activeBindings.get(key) ?? this.historyByBindingKey.get(key);
		const existing = existingId ? this.sessionVault.get(existingId) : undefined;
		const priorSourceLabel = existing?.kind === "quote" ? existing.sourceLabel : undefined;

		const trimmedVertical = normalizePastedPlainText(rawText).replace(/^\n+|\n+$/g, "");
		const normalizedText = trimmedVertical.trim().length === 0 ? "" : trimmedVertical;
		if (!normalizedText) return undefined;

		return this.bindEntry(
			{
				kind: "quote",
				id: this.allocateChipId(),
				text: normalizedText,
				lineCount: Math.max(1, normalizedText.split("\n").length),
				charCount: normalizedText.length,
				sourceLabel: sourceLabelOverride ?? priorSourceLabel,
			},
			number,
		);
	}

	resolveChip(kind: PromptChipKind, number: number): PromptChipEntry | undefined {
		const id = this.activeBindings.get(makeChipBindingKey(kind, number));
		return id ? this.sessionVault.get(id) : undefined;
	}

	getChipById(id: string): PromptChipEntry | undefined {
		return this.sessionVault.get(id);
	}

	hasActiveDraftChips(): boolean {
		return this.activeBindings.size > 0;
	}

	isKnownChipSpan(span: Pick<PromptChipSpan, "kind" | "number" | "token">): boolean {
		return Boolean(this.lookupKnownSpanEntry(span));
	}

	resolveChipsForSubmit(inputText: string): PromptChipEntry[] {
		const spans = findPromptChipSpans(inputText);
		if (spans.length === 0) return [];
		const trimmedInput = inputText.trim();
		const stagedIdx = this.stagedDrafts.findLastIndex((s) => s.rawText === trimmedInput);
		const lookupBindings =
			stagedIdx !== -1 ? this.stagedDrafts[stagedIdx]!.bindings : this.activeBindings;
		const resolved: PromptChipEntry[] = [];
		const seenIds = new Set<string>();
		for (const span of spans) {
			const entry = this.lookupKnownSpanEntry(span, lookupBindings);
			if (entry && !seenIds.has(entry.id)) {
				seenIds.add(entry.id);
				resolved.push(entry);
			}
		}
		return resolved;
	}

	updateImageChipPayload(
		chipId: string,
		patch: {
			readonly mimeType: string;
			readonly base64Data: string;
			readonly byteLength?: number;
			readonly widthPx?: number;
			readonly heightPx?: number;
		},
	): void {
		const existing = this.sessionVault.get(chipId);
		if (!existing || existing.kind !== "image") return;
		this.sessionVault.set(chipId, {
			...existing,
			mimeType: patch.mimeType,
			base64Data: patch.base64Data,
			byteLength: patch.byteLength ?? existing.byteLength,
			widthPx: patch.widthPx ?? existing.widthPx,
			heightPx: patch.heightPx ?? existing.heightPx,
		});
		this.mutationVersion += 1;
	}

	captureUndoSnapshot(): PromptChipUndoSnapshot {
		return {
			bindings: [...this.activeBindings.entries()],
			nextDraftNumber: this.nextDraftNumber,
		};
	}

	restoreUndoSnapshot(snapshot: PromptChipUndoSnapshot): void {
		this.activeBindings.clear();
		for (const [key, chipId] of snapshot.bindings) {
			const entry = this.sessionVault.get(chipId);
			if (!entry) continue;
			this.activeBindings.set(key, chipId);
			this.historyByBindingKey.set(key, chipId);
			const numPart = Number.parseInt(key.split(":")[1] ?? "0", 10);
			if (numPart > 0) {
				this.historyByToken.set(formatPromptChipToken(entry, numPart), chipId);
			}
		}
		this.nextDraftNumber = Math.max(1, snapshot.nextDraftNumber);
		this.mutationVersion += 1;
	}

	private collectDistinctDraftSpans(
		lineSpans: ReadonlyArray<readonly PromptChipSpan[]>,
	): DistinctDraftSpanItem[] {
		const distinctByOldKey = new Map<string, DistinctDraftSpanItem>();
		let appearanceOrder = 0;
		for (const spans of lineSpans) {
			for (const span of spans) {
				const oldKey = makeChipBindingKey(span.kind, span.number);
				if (distinctByOldKey.has(oldKey)) continue;
				const entry = this.lookupKnownSpanEntry(span);
				if (!entry) continue;
				distinctByOldKey.set(oldKey, {
					oldKey,
					oldNumber: span.number,
					order: appearanceOrder,
					chipId: entry.id,
					entry,
				});
				appearanceOrder += 1;
			}
		}
		return [...distinctByOldKey.values()].sort(
			(a, b) => a.oldNumber - b.oldNumber || a.order - b.order,
		);
	}

	syncDraftLines(
		lines: readonly string[],
		cursorLine = 0,
		cursorCol = 0,
	): SyncDraftLinesResult {
		const isEmpty = lines.length === 0 || (lines.length === 1 && lines[0] === "");
		if (isEmpty) {
			this.activeBindings.clear();
			this.nextDraftNumber = 1;
			return { lines: [...lines], cursorLine, cursorCol, changed: false };
		}

		const lineSpans = lines.map((line) => findPromptChipSpans(line));
		const sorted = this.collectDistinctDraftSpans(lineSpans);
		if (sorted.length === 0) {
			this.activeBindings.clear();
			this.nextDraftNumber = 1;
			return { lines: [...lines], cursorLine, cursorCol, changed: false };
		}

		const nextBindings = new Map<string, string>();
		const replacementByOldKey = new Map<string, string>();
		for (let i = 0; i < sorted.length; i += 1) {
			const item = sorted[i]!;
			const newNumber = i + 1;
			const newKey = makeChipBindingKey(item.entry.kind, newNumber);
			const newToken = formatPromptChipToken(item.entry, newNumber);
			nextBindings.set(newKey, item.chipId);
			this.historyByBindingKey.set(newKey, item.chipId);
			this.historyByToken.set(newToken, item.chipId);
			replacementByOldKey.set(item.oldKey, newToken);
		}

		let changed = false;
		let nextCursorCol = cursorCol;
		const nextLines = lines.map((line, lineIdx) => {
			const rewritten = rewriteDraftLineTokens(
				line,
				lineSpans[lineIdx]!,
				replacementByOldKey,
				lineIdx === cursorLine,
				cursorCol,
			);
			if (rewritten.changed) changed = true;
			if (lineIdx === cursorLine) nextCursorCol = rewritten.nextCursorCol;
			return rewritten.text;
		});

		this.activeBindings.clear();
		for (const [k, v] of nextBindings) {
			this.activeBindings.set(k, v);
		}
		this.nextDraftNumber = sorted.length + 1;
		return { lines: nextLines, cursorLine, cursorCol: nextCursorCol, changed };
	}

	syncDraft(text: string): string {
		if (!text) {
			this.activeBindings.clear();
			this.nextDraftNumber = 1;
			return text;
		}
		const synced = this.syncDraftLines(text.split("\n"), 0, 0);
		return synced.changed ? synced.lines.join("\n") : text;
	}

	stageDraftBeforeClear(previousDraftText: string): void {
		const trimmed = previousDraftText.trim();
		if (!trimmed || this.activeBindings.size === 0) return;
		if (findPromptChipSpans(trimmed).length === 0) return;
		this.stagedDrafts.push({
			rawText: trimmed,
			bindings: new Map(this.activeBindings),
		});
		while (this.stagedDrafts.length > MAX_STAGED_DRAFTS) {
			this.stagedDrafts.shift();
		}
	}

	private indexSubmittedPayload(payload: PersistedPromptChipsPayload): void {
		this.submittedByExpanded.set(payload.expandedText, payload);
		this.submittedByExpanded.set(canonicalizePromptLookupText(payload.expandedText), payload);
		if (payload.timestamp !== undefined) {
			this.submittedByTimestamp.set(String(payload.timestamp), payload);
		}
	}

	expandDraftForSubmit(
		inputText: string,
		existingImages?: readonly ImageContent[],
	): ExpandDraftResult {
		const { prefix: skillPrefix, remainder: bodyInput } = splitLeadingSkillTagsPrefix(inputText);
		const spans = findPromptChipSpans(bodyInput);
		if (spans.length === 0) {
			return {
				transformed: false,
				text: inputText,
				images: existingImages ? [...existingImages] : undefined,
			};
		}

		const trimmedInput = bodyInput.trim();
		const normalizeSkillPrefixes = (value: string): string =>
			value.replace(/(^|\s)\/skill:([^\s/]+)/gu, "$1/$2");
		const stagedIdx = this.stagedDrafts.findLastIndex(
			(s) => s.rawText === trimmedInput || normalizeSkillPrefixes(s.rawText) === trimmedInput,
		);
		const staged = stagedIdx !== -1 ? this.stagedDrafts.splice(stagedIdx, 1)[0] : undefined;
		const lookupBindings = staged?.bindings ?? this.activeBindings;

		const output = expandPromptChipSpans({
			inputText: bodyInput,
			spans,
			existingImages,
			resolveForSpan: (span) => this.lookupKnownSpanEntry(span, lookupBindings),
		});
		if (!output.anyExpanded) {
			return {
				transformed: false,
				text: inputText,
				images: existingImages ? [...existingImages] : undefined,
			};
		}

		if (!staged) {
			this.activeBindings.clear();
			this.nextDraftNumber = 1;
		}

		const finalExpandedBody = output.expandedText.trim();
		const record: PersistedPromptChipsPayload = {
			displayText: trimmedInput,
			expandedText: finalExpandedBody,
			chips: output.serializedChips,
		};
		this.pendingPersistQueue.push(record);
		this.indexSubmittedPayload(record);
		this.mutationVersion += 1;

		const strippedDisplay = stripLeadingSkillSlashPrefix(trimmedInput).trim();
		const strippedExpanded = stripLeadingSkillSlashPrefix(finalExpandedBody).trim();
		if (strippedExpanded && strippedExpanded !== finalExpandedBody) {
			this.indexSubmittedPayload({
				displayText: strippedDisplay,
				expandedText: strippedExpanded,
				chips: output.serializedChips,
			});
		}

		return {
			transformed: true,
			text: skillPrefix ? `${skillPrefix}${finalExpandedBody}` : finalExpandedBody,
			images:
				output.attachedImages.length > 0
					? output.attachedImages
					: existingImages
						? [...existingImages]
						: undefined,
			record,
		};
	}

	private matchesSubmittedText(
		rec: PersistedPromptChipsPayload,
		clean: string,
		canonical: string,
		hasSkills: boolean,
	): boolean {
		if (
			rec.expandedText === clean ||
			canonicalizePromptLookupText(rec.expandedText) === canonical
		) {
			return true;
		}
		if (!hasSkills) return false;
		const recStripped = stripLeadingSkillSlashPrefix(rec.expandedText).trim();
		return recStripped === clean || canonicalizePromptLookupText(recStripped) === canonical;
	}

	private finalizeMatchedPayload(
		base: PersistedPromptChipsPayload,
		clean: string,
		hasSkills: boolean,
		timestamp: number | string | undefined,
	): PersistedPromptChipsPayload {
		const isDirectMatch =
			base.expandedText === clean ||
			canonicalizePromptLookupText(base.expandedText) === canonicalizePromptLookupText(clean);
		const normalized =
			hasSkills && !isDirectMatch
				? {
						...base,
						displayText: stripLeadingSkillSlashPrefix(base.displayText).trim(),
						expandedText: clean,
					}
				: base;
		return timestamp !== undefined ? { ...normalized, timestamp } : normalized;
	}

	bindSubmittedMessageTimestamp(
		messageText: string,
		timestamp: number | string | undefined,
		images?: readonly ImageContent[],
	): PersistedPromptChipsPayload | undefined {
		const skillExtracted = extractSkillInvocations(messageText);
		const hasSkills = skillExtracted.skills.length > 0;
		const bodyText = hasSkills ? skillExtracted.userText : messageText;
		const clean = stripTrailingImagePlaceholders(bodyText);
		const canonical = canonicalizePromptLookupText(bodyText);

		const queued = this.pendingPersistQueue.find(
			(r) => r.timestamp === undefined && this.matchesSubmittedText(r, clean, canonical, hasSkills),
		);
		const target =
			queued ?? this.submittedByExpanded.get(clean) ?? this.submittedByExpanded.get(canonical);
		if (!target) return undefined;
		if (images) this.associateSubmittedImages(target, images);

		const updated = this.finalizeMatchedPayload(target, clean, hasSkills, timestamp);
		if (queued) {
			const idx = this.pendingPersistQueue.indexOf(queued);
			if (idx !== -1) this.pendingPersistQueue[idx] = updated;
		}
		this.indexSubmittedPayload(updated);
		this.mutationVersion += 1;
		return updated;
	}

	consumePersistPayload(
		messageText: string,
		timestamp: number | string | undefined,
	): PersistedPromptChipsPayload | undefined {
		const skillExtracted = extractSkillInvocations(messageText);
		const hasSkills = skillExtracted.skills.length > 0;
		const bodyText = hasSkills ? skillExtracted.userText : messageText;
		const clean = stripTrailingImagePlaceholders(bodyText);
		const canonical = canonicalizePromptLookupText(bodyText);
		const idx = this.pendingPersistQueue.findIndex(
			(r) =>
				(timestamp !== undefined &&
					r.timestamp !== undefined &&
					String(r.timestamp) === String(timestamp)) ||
				this.matchesSubmittedText(r, clean, canonical, hasSkills),
		);
		if (idx === -1) return undefined;
		const base = this.pendingPersistQueue.splice(idx, 1)[0]!;
		const finalized = this.finalizeMatchedPayload(base, clean, hasSkills, timestamp);
		this.indexSubmittedPayload(finalized);
		this.mutationVersion += 1;
		return finalized;
	}

	restorePersistedEntries(entries: readonly unknown[]): void {
		this.lastHydratedFirst = entries[0];
		this.lastHydratedLast = entries[entries.length - 1];
		this.lastHydratedLength = entries.length;
		this.mutationVersion += 1;

		walkPersistedPromptChipEntries(entries, {
			onPayload: (payload) => this.indexSubmittedPayload(payload),
			lookupByTimestamp: (ts) => this.submittedByTimestamp.get(ts),
			onUserMessageMatch: ({ payload, images, entryId, entryTimestamp, messageTimestamp }) => {
				if (images.length > 0) {
					this.associateSubmittedImages(payload, images);
				}
				if (entryId !== undefined) {
					this.submittedByMessageId.set(entryId, payload);
				}
				if (entryTimestamp !== undefined) {
					this.submittedByTimestamp.set(entryTimestamp, payload);
				}
				if (messageTimestamp !== undefined) {
					this.submittedByTimestamp.set(messageTimestamp, payload);
				}
			},
		});
	}

	ensurePersistedEntriesHydrated(entries: readonly unknown[] | undefined): void {
		if (!entries || entries.length === 0) return;
		if (
			this.lastHydratedLength === entries.length &&
			this.lastHydratedFirst === entries[0] &&
			this.lastHydratedLast === entries[entries.length - 1]
		) {
			return;
		}
		this.restorePersistedEntries(entries);
	}

	private findMatchingSubmittedRecord(
		normalizedRaw: string,
		candidateClean: string,
		candidateCanonical: string,
		timestamp?: number | string,
		messageId?: string,
	): PersistedPromptChipsPayload | undefined {
		const matches = (rec: PersistedPromptChipsPayload): boolean =>
			rec.expandedText === candidateClean ||
			rec.expandedText === normalizedRaw ||
			rec.displayText === candidateClean ||
			canonicalizePromptLookupText(rec.expandedText) === candidateCanonical ||
			canonicalizePromptLookupText(rec.displayText) === candidateCanonical;

		if (messageId !== undefined) {
			const byId = this.submittedByMessageId.get(String(messageId));
			if (byId && matches(byId)) return byId;
		}
		if (timestamp !== undefined) {
			const byTs = this.submittedByTimestamp.get(String(timestamp));
			if (byTs && matches(byTs)) return byTs;
		}
		return (
			this.submittedByExpanded.get(candidateClean) ??
			this.submittedByExpanded.get(normalizedRaw) ??
			this.submittedByExpanded.get(candidateCanonical)
		);
	}

	reconstructSubmittedPrompt(
		rawCardText: string,
		timestamp?: number | string,
		messageId?: string,
	): ReconstructedSubmittedPrompt {
		return reconstructSubmittedPromptFromIndex({
			rawCardText,
			findMatchingRecord: (normalizedRaw, candidateClean, candidateCanonical) =>
				this.findMatchingSubmittedRecord(
					normalizedRaw,
					candidateClean,
					candidateCanonical,
					timestamp,
					messageId,
				),
			resolveKnownSpan: (span) => this.lookupKnownSpanEntry(span),
		});
	}

	clearSession(): void {
		this.nextDraftNumber = 1;
		this.sessionVault.clear();
		this.activeBindings.clear();
		this.historyByBindingKey.clear();
		this.historyByToken.clear();
		this.stagedDrafts.length = 0;
		this.pendingPersistQueue.length = 0;
		this.submittedByMessageId.clear();
		this.submittedByTimestamp.clear();
		this.submittedByExpanded.clear();
		this.lastHydratedFirst = undefined;
		this.lastHydratedLast = undefined;
		this.lastHydratedLength = -1;
		this.mutationVersion += 1;
	}
}

const REGISTRY_KEY = Symbol.for("conarti.pi-ui.prompt-chip-registry.v1");

export function getActivePromptChipRegistry(): PromptChipRegistry {
	return getGlobalSlot(REGISTRY_KEY, () => new PromptChipRegistry());
}

export function reconstructTurnPromptText(
	rawPrompt: string,
	options?: {
		readonly timestamp?: number | string;
		readonly messageId?: string;
		readonly entries?: readonly unknown[];
		readonly cwd?: string;
	},
): string {
	if (!rawPrompt) return "";
	const registry = getActivePromptChipRegistry();
	registry.ensurePersistedEntriesHydrated(options?.entries);
	const skillExtracted = extractSkillInvocations(rawPrompt, { cwd: options?.cwd });
	if (skillExtracted.skills.length > 0) {
		const reconstructedBody = skillExtracted.userText
			? registry
					.reconstructSubmittedPrompt(
						skillExtracted.userText,
						options?.timestamp,
						options?.messageId,
					)
					.displayText.trim()
			: "";
		return composeSkillPreviewText(skillExtracted, reconstructedBody);
	}
	return registry.reconstructSubmittedPrompt(
		rawPrompt,
		options?.timestamp,
		options?.messageId,
	).displayText;
}
