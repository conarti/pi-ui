import {
	findPromptChipSpans,
	normalizePastedPlainText,
	type PromptChipRegistry,
	type QuotePromptChipData,
} from "../prompt-chips/index.ts";

export { computeSelectionQuotePopupAnchor } from "./selection-core.ts";

export function normalizeQuoteText(raw: string): string {
	const plain = normalizePastedPlainText(raw).replace(/^\n+|\n+$/g, "");
	return plain.trim().length === 0 ? "" : plain;
}

export function parseQuoteTargetNumber(rawToken: string | undefined): number | undefined {
	if (!rawToken) return undefined;
	const match = /^(?:q|#)?(\d+)$/i.exec(rawToken.trim());
	if (!match) return undefined;
	const n = Number.parseInt(match[1]!, 10);
	return Number.isInteger(n) && n >= 1 ? n : undefined;
}

export type AssistantQuoteExtractionResult =
	| {
			readonly ok: true;
			readonly text: string;
			readonly nthFromEnd: number;
			readonly sourceLabel: string;
			readonly totalReplies: number;
	  }
	| {
			readonly ok: false;
			readonly reason: "empty_history" | "invalid_arg" | "out_of_range";
			readonly totalReplies: number;
			readonly requested?: number;
	  };

function isObjectRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function extractTextBlockContent(block: unknown): string {
	if (!isObjectRecord(block) || block.type !== "text" || typeof block.text !== "string") {
		return "";
	}
	return normalizeQuoteText(block.text);
}

function extractSingleAssistantMessageText(message: unknown): string {
	if (!isObjectRecord(message) || message.role !== "assistant") return "";
	if (typeof message.content === "string") {
		return normalizeQuoteText(message.content);
	}
	if (!Array.isArray(message.content)) return "";
	const parts: string[] = [];
	for (const block of message.content) {
		const cleaned = extractTextBlockContent(block);
		if (cleaned) parts.push(cleaned);
	}
	return parts.join("\n\n");
}

function collectBranchAssistantReplies(branch: readonly unknown[]): string[] {
	const replies: string[] = [];
	for (const rawEntry of branch) {
		if (!isObjectRecord(rawEntry)) continue;
		const candidate =
			rawEntry.type === "message"
				? rawEntry.message
				: rawEntry.role === "assistant"
					? rawEntry
					: undefined;
		const text = extractSingleAssistantMessageText(candidate);
		if (text) replies.push(text);
	}
	return replies;
}

export function extractAssistantQuoteFromBranch(
	branch: readonly unknown[],
	rawArg: string,
): AssistantQuoteExtractionResult {
	const replies = collectBranchAssistantReplies(branch);
	if (replies.length === 0) {
		return { ok: false, reason: "empty_history", totalReplies: 0 };
	}

	const trimmedArg = rawArg.trim().toLowerCase();
	if (trimmedArg === "" || trimmedArg === "last") {
		return {
			ok: true,
			text: replies[replies.length - 1]!,
			nthFromEnd: 1,
			sourceLabel: "reply -1",
			totalReplies: replies.length,
		};
	}

	if (!/^\d+$/.test(trimmedArg)) {
		return { ok: false, reason: "invalid_arg", totalReplies: replies.length };
	}
	const nthFromEnd = Number.parseInt(trimmedArg, 10);
	if (!Number.isInteger(nthFromEnd) || nthFromEnd < 1) {
		return { ok: false, reason: "invalid_arg", totalReplies: replies.length };
	}
	if (nthFromEnd > replies.length) {
		return {
			ok: false,
			reason: "out_of_range",
			totalReplies: replies.length,
			requested: nthFromEnd,
		};
	}

	return {
		ok: true,
		text: replies[replies.length - nthFromEnd]!,
		nthFromEnd,
		sourceLabel: `reply -${nthFromEnd}`,
		totalReplies: replies.length,
	};
}

export interface ActiveDraftQuoteItem {
	readonly number: number;
	readonly token: string;
	readonly entry: QuotePromptChipData;
}

export function listActiveDraftQuotes(
	registry: PromptChipRegistry,
	draftText: string,
): ActiveDraftQuoteItem[] {
	if (!draftText) return [];
	const synced = registry.syncDraft(draftText);
	const seenNumbers = new Set<number>();
	const items: ActiveDraftQuoteItem[] = [];
	for (const span of findPromptChipSpans(synced)) {
		if (span.kind !== "quote" || seenNumbers.has(span.number)) continue;
		const resolved = registry.resolveChip("quote", span.number);
		if (resolved && resolved.kind === "quote") {
			seenNumbers.add(span.number);
			items.push({
				number: span.number,
				token: span.token,
				entry: resolved,
			});
		}
	}
	return items;
}

function escapeRegExp(literal: string): string {
	return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripSpecificTokensFromDraft(draftText: string, tokens: readonly string[]): string {
	if (!draftText || tokens.length === 0) return draftText;
	const unique = [...new Set(tokens)].filter(Boolean);
	if (unique.length === 0) return draftText;
	const alt = unique.map(escapeRegExp).join("|");
	const pattern = new RegExp(`( ?)(?:${alt})(?: ?(?:${alt}))*( ?)`, "g");

	return draftText
		.split("\n")
		.map((line) =>
			line.replace(pattern, (full, lead: string, trail: string, offset: number) => {
				if (offset === 0 && trail === " ") return "";
				if (offset + full.length === line.length && lead === " ") return "";
				if (lead === " " && trail === " ") return " ";
				return `${lead}${trail}`;
			}),
		)
		.join("\n");
}

export interface EditDraftQuoteResult {
	readonly found: boolean;
	readonly removed: boolean;
	readonly unchanged?: boolean;
	readonly draftText: string;
	readonly updatedToken?: string;
}

export function editDraftQuote(
	registry: PromptChipRegistry,
	draftText: string,
	quoteNumber: number,
	nextRawText: string,
): EditDraftQuoteResult {
	const baseDraft = draftText ? registry.syncDraft(draftText) : draftText;
	const target = listActiveDraftQuotes(registry, baseDraft).find(
		(item) => item.number === quoteNumber,
	);
	if (!target) {
		return { found: false, removed: false, draftText: baseDraft };
	}

	const normalizedNext = normalizeQuoteText(nextRawText);
	if (!normalizedNext) {
		const stripped = stripSpecificTokensFromDraft(baseDraft, [target.token]);
		return { found: true, removed: true, draftText: registry.syncDraft(stripped) };
	}

	if (normalizedNext === target.entry.text) {
		return {
			found: true,
			removed: false,
			unchanged: true,
			draftText: baseDraft,
			updatedToken: target.token,
		};
	}

	const replaced = registry.replaceQuoteAtNumber(
		quoteNumber,
		normalizedNext,
		target.entry.sourceLabel,
	);
	if (!replaced) {
		return { found: false, removed: false, draftText: baseDraft };
	}

	const nextDraft = baseDraft.split(target.token).join(replaced.token);
	return {
		found: true,
		removed: false,
		draftText: registry.syncDraft(nextDraft),
		updatedToken: replaced.token,
	};
}

export interface RemoveDraftQuoteResult {
	readonly removed: boolean;
	readonly draftText: string;
}

export function removeDraftQuote(
	registry: PromptChipRegistry,
	draftText: string,
	quoteNumber: number,
): RemoveDraftQuoteResult {
	const baseDraft = draftText ? registry.syncDraft(draftText) : draftText;
	const target = listActiveDraftQuotes(registry, baseDraft).find(
		(item) => item.number === quoteNumber,
	);
	if (!target) {
		return { removed: false, draftText: baseDraft };
	}
	const stripped = stripSpecificTokensFromDraft(baseDraft, [target.token]);
	return { removed: true, draftText: registry.syncDraft(stripped) };
}

export interface ClearAllDraftQuotesResult {
	readonly removedCount: number;
	readonly draftText: string;
}

export function clearAllDraftQuotes(
	registry: PromptChipRegistry,
	draftText: string,
): ClearAllDraftQuotesResult {
	const baseDraft = draftText ? registry.syncDraft(draftText) : draftText;
	const active = listActiveDraftQuotes(registry, baseDraft);
	if (active.length === 0) {
		return { removedCount: 0, draftText: baseDraft };
	}
	const stripped = stripSpecificTokensFromDraft(
		baseDraft,
		active.map((item) => item.token),
	);
	return { removedCount: active.length, draftText: registry.syncDraft(stripped) };
}

export type QuotesUsageKey =
	| "quotes.usage.remove"
	| "quotes.usage.edit"
	| "quotes.usage.quotes";

export type ParsedQuotesCommand =
	| { readonly kind: "clear" }
	| { readonly kind: "remove"; readonly quoteNumber: number }
	| { readonly kind: "edit-inline"; readonly quoteNumber: number; readonly replacementText: string }
	| { readonly kind: "edit-modal"; readonly quoteNumber: number }
	| { readonly kind: "open"; readonly selectQuoteNumber?: number }
	| { readonly kind: "list" }
	| { readonly kind: "invalid"; readonly usageKey: QuotesUsageKey };

function parseEditQuotesArgs(rest: string): ParsedQuotesCommand {
	const tokenMatch = /^(\S+)(?:\s+([\s\S]+))?$/.exec(rest);
	const quoteNumber = parseQuoteTargetNumber(tokenMatch?.[1]);
	if (quoteNumber === undefined) {
		return { kind: "invalid", usageKey: "quotes.usage.edit" };
	}
	return tokenMatch?.[2] !== undefined
		? { kind: "edit-inline", quoteNumber, replacementText: tokenMatch[2] }
		: { kind: "edit-modal", quoteNumber };
}

function parseOpenOrListQuotesArgs(sub: string, rest: string): ParsedQuotesCommand {
	if (sub === "list") return { kind: "list" };
	if (sub === "" || sub === "preview") return { kind: "open" };
	const directQuoteNum = rest === "" ? parseQuoteTargetNumber(sub) : undefined;
	return directQuoteNum !== undefined
		? { kind: "open", selectQuoteNumber: directQuoteNum }
		: { kind: "invalid", usageKey: "quotes.usage.quotes" };
}

export function parseQuotesCommand(rawArgs: string): ParsedQuotesCommand {
	const trimmed = rawArgs.trim();
	const firstSpace = trimmed.search(/\s/);
	const sub = (firstSpace === -1 ? trimmed : trimmed.slice(0, firstSpace)).toLowerCase();
	const rest = firstSpace === -1 ? "" : trimmed.slice(firstSpace).trim();

	if (sub === "clear") return { kind: "clear" };
	if (sub === "remove" || sub === "rm" || sub === "delete") {
		const quoteNumber = parseQuoteTargetNumber(rest.split(/\s+/)[0]);
		return quoteNumber !== undefined
			? { kind: "remove", quoteNumber }
			: { kind: "invalid", usageKey: "quotes.usage.remove" };
	}
	if (sub === "edit") return parseEditQuotesArgs(rest);
	return parseOpenOrListQuotesArgs(sub, rest);
}
