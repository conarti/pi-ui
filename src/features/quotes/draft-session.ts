import type { ExtensionContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { getActiveComposerEditor, getComposerHooks } from "../../shared/composer-port.ts";
import { getActiveHostRuntime } from "../../shared/host-runtime.ts";
import { t } from "../../shared/i18n.ts";
import { hasBlockingModalOverlay } from "../../shared/modal-card.ts";
import { requestRender } from "../../shared/ui-action-bridge.ts";
import {
	getActivePromptChipRegistry,
	insertQuoteChipInComposer,
	type PromptChipRegistry,
	type QuotePromptChipData,
	type RegisteredPromptChip,
} from "../prompt-chips/index.ts";
import {
	clearAllDraftQuotes,
	editDraftQuote,
	listActiveDraftQuotes,
	normalizeQuoteText,
	parseQuotesCommand,
	removeDraftQuote,
	type ActiveDraftQuoteItem,
	type ClearAllDraftQuotesResult,
	type EditDraftQuoteResult,
	type RemoveDraftQuoteResult,
} from "./quote-model.ts";

type DraftCapableUi = ExtensionUIContext & {
	pasteToEditor?: (text: string) => void;
	getEditorText?: () => string;
};

export function readComposerDraftText(ctx: ExtensionContext): string {
	const editor = getActiveComposerEditor();
	if (editor) return editor.getText();
	const ui = ctx.ui as DraftCapableUi;
	return ui.getEditorText?.() ?? "";
}

function writeComposerDraftTextWithUndo(
	ctx: ExtensionContext,
	nextDraft: string,
	preCapturedUndoSnapshot: unknown,
): void {
	const editor = getActiveComposerEditor();
	if (editor) {
		const before = editor.getText();
		editor.setTextWithUndoSnapshot(nextDraft, preCapturedUndoSnapshot);
		if (before === nextDraft) {
			getComposerHooks()?.onDraftChanged?.(nextDraft, editor);
		}
		requestRender();
		return;
	}
	ctx.ui.setEditorText(nextDraft);
	requestRender();
}

export function listComposerDraftQuotes(ctx: ExtensionContext): ActiveDraftQuoteItem[] {
	return listActiveDraftQuotes(getActivePromptChipRegistry(), readComposerDraftText(ctx));
}

function runDraftQuoteMutation<TResult>(
	ctx: ExtensionContext,
	mutate: (
		registry: PromptChipRegistry,
		draft: string,
	) => { readonly shouldCommit: boolean; readonly nextDraft: string; readonly value: TResult },
): TResult {
	const registry = getActivePromptChipRegistry();
	const draft = readComposerDraftText(ctx);
	const preSnap = registry.captureUndoSnapshot();
	const outcome = mutate(registry, draft);
	if (outcome.shouldCommit) {
		writeComposerDraftTextWithUndo(ctx, outcome.nextDraft, preSnap);
	}
	return outcome.value;
}

export function clearComposerDraftQuotes(ctx: ExtensionContext): ClearAllDraftQuotesResult {
	return runDraftQuoteMutation(ctx, (registry, draft) => {
		const res = clearAllDraftQuotes(registry, draft);
		return {
			shouldCommit: res.removedCount > 0,
			nextDraft: res.draftText,
			value: res,
		};
	});
}

export function removeComposerDraftQuote(
	ctx: ExtensionContext,
	quoteNumber: number,
): RemoveDraftQuoteResult {
	return runDraftQuoteMutation(ctx, (registry, draft) => {
		const res = removeDraftQuote(registry, draft, quoteNumber);
		return {
			shouldCommit: res.removed,
			nextDraft: res.draftText,
			value: res,
		};
	});
}

export function editComposerDraftQuote(
	ctx: ExtensionContext,
	quoteNumber: number,
	nextRawText: string,
): EditDraftQuoteResult {
	return runDraftQuoteMutation(ctx, (registry, draft) => {
		const res = editDraftQuote(registry, draft, quoteNumber, nextRawText);
		return {
			shouldCommit: res.found && !(res.unchanged && res.draftText === draft),
			nextDraft: res.draftText,
			value: res,
		};
	});
}

export function insertQuoteIntoDraft(
	ctx: ExtensionContext,
	rawQuoteText: string,
	sourceLabel?: string,
): RegisteredPromptChip<QuotePromptChipData> | undefined {
	const cleaned = normalizeQuoteText(rawQuoteText);
	if (!cleaned) return undefined;

	const editor = getActiveComposerEditor();
	if (editor) {
		const tui = getActiveHostRuntime()?.tui;
		if (tui && !hasBlockingModalOverlay(tui)) {
			tui.setFocus(editor);
			editor.focused = true;
		}
		const chip = insertQuoteChipInComposer(editor, cleaned, sourceLabel);
		requestRender();
		return chip;
	}

	const chip = getActivePromptChipRegistry().registerQuote(cleaned, sourceLabel);
	const ui = ctx.ui as DraftCapableUi;
	if (typeof ui.pasteToEditor === "function") {
		ui.pasteToEditor(`${chip.token} `);
	} else {
		const prev = ui.getEditorText?.() ?? "";
		const sep = prev.length > 0 && !/\s$/u.test(prev) ? " " : "";
		ctx.ui.setEditorText(`${prev}${sep}${chip.token} `);
	}
	requestRender();
	return chip;
}

function notifyDraftQuotesSummary(ctx: ExtensionContext): void {
	const items = listComposerDraftQuotes(ctx);
	if (items.length === 0) {
		ctx.ui.notify(t("quotes.noneInDraft"), "info");
		return;
	}
	const summary = items
		.map((item) => `${item.token} · ${(item.entry.text.split("\n")[0] ?? "").trim().slice(0, 48)}`)
		.join("\n");
	ctx.ui.notify(summary, "info");
}

export interface QuotesModalOpenOptions {
	readonly initialEditQuoteNumber?: number;
	readonly initialSelectQuoteNumber?: number;
}

function applyInlineEditCommand(
	ctx: ExtensionContext,
	quoteNumber: number,
	replacementText: string,
): void {
	const res = editComposerDraftQuote(ctx, quoteNumber, replacementText);
	if (!res.found) {
		ctx.ui.notify(t("quotes.notFound", { num: quoteNumber }), "warning");
		return;
	}
	ctx.ui.notify(
		res.removed ? t("quotes.removed", { num: quoteNumber }) : t("quotes.updated", { num: quoteNumber }),
		"info",
	);
}

async function openQuotesCommandView(
	ctx: ExtensionContext,
	openModal: (ctx: ExtensionContext, options?: QuotesModalOpenOptions) => Promise<void>,
	selectQuoteNumber?: number,
): Promise<void> {
	if (ctx.mode === "tui" && ctx.hasUI) {
		await openModal(
			ctx,
			selectQuoteNumber !== undefined ? { initialSelectQuoteNumber: selectQuoteNumber } : undefined,
		);
		return;
	}
	notifyDraftQuotesSummary(ctx);
}

export async function dispatchQuotesCommand(
	rawArgs: string,
	ctx: ExtensionContext,
	openModal: (ctx: ExtensionContext, options?: QuotesModalOpenOptions) => Promise<void>,
): Promise<void> {
	const parsed = parseQuotesCommand(rawArgs);
	switch (parsed.kind) {
		case "invalid":
			ctx.ui.notify(t(parsed.usageKey), "warning");
			return;
		case "clear": {
			const res = clearComposerDraftQuotes(ctx);
			const msg =
				res.removedCount === 0
					? t("quotes.noneInDraft")
					: t("quotes.clearedCount", { count: res.removedCount });
			ctx.ui.notify(msg, "info");
			return;
		}
		case "remove": {
			const res = removeComposerDraftQuote(ctx, parsed.quoteNumber);
			const key = res.removed ? "quotes.removed" : "quotes.notFound";
			ctx.ui.notify(t(key, { num: parsed.quoteNumber }), res.removed ? "info" : "warning");
			return;
		}
		case "edit-inline":
			applyInlineEditCommand(ctx, parsed.quoteNumber, parsed.replacementText);
			return;
		case "edit-modal": {
			const exists = listComposerDraftQuotes(ctx).some((it) => it.number === parsed.quoteNumber);
			if (!exists) {
				ctx.ui.notify(t("quotes.notFound", { num: parsed.quoteNumber }), "warning");
				return;
			}
			await openModal(ctx, { initialEditQuoteNumber: parsed.quoteNumber });
			return;
		}
		case "open":
			await openQuotesCommandView(ctx, openModal, parsed.selectQuoteNumber);
			return;
		case "list":
			notifyDraftQuotesSummary(ctx);
			return;
	}
}
