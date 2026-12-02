import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, matchesKey } from "@earendil-works/pi-tui";
import { getActiveGlobalTheme } from "../../shared/ansi.ts";
import { getActiveComposerEditor } from "../../shared/composer-port.ts";
import { resolveActiveClipboardProvider } from "../../shared/host-os-adapters.ts";
import { getActiveHostRuntime } from "../../shared/host-runtime.ts";
import { t } from "../../shared/i18n.ts";
import { matchesLayoutChord, registerOptionShortcutChord } from "../../shared/keyboard-layout.ts";
import { hasBlockingModalOverlay } from "../../shared/modal-card.ts";
import { requestRender } from "../../shared/ui-action-bridge.ts";
import { registerQuoteChipEditHandler } from "../prompt-chips/index.ts";
import { insertQuoteIntoDraft } from "./draft-session.ts";
import {
	clearHostTextSelection,
	copySelectionAndFlash,
	installSelectionQuoteRuntimeHooks,
	readHostActiveSelectionText,
} from "./host-selection.ts";
import {
	extractAssistantQuoteFromBranch,
	normalizeQuoteText,
} from "./quote-model.ts";
import { handleQuotesCommand, showQuotesManagerModal } from "./quotes-modal.ts";
import { SelectionQuoteOverlayController } from "./selection-popup.ts";
import {
	installQuoteBlocksSuperseder,
	scrubExternalQuoteBlocksUi,
	withConartiInternalRegistration,
} from "../slot-arbitration/index.ts";

function isSelectionCopyChord(data: string): boolean {
	return (
		data === "\x03" ||
		data === "\x18" ||
		matchesLayoutChord(data, "cmd+c") ||
		matchesLayoutChord(data, "shift+cmd+c") ||
		matchesLayoutChord(data, "ctrl+c") ||
		matchesLayoutChord(data, "shift+ctrl+c") ||
		matchesLayoutChord(data, "ctrl+x")
	);
}

async function quoteSelectionOrClipboard(
	ctx: ExtensionContext,
	selectionController: SelectionQuoteOverlayController,
): Promise<void> {
	if (!ctx.hasUI || ctx.mode !== "tui") return;
	const tui = getActiveHostRuntime()?.tui;
	if (tui && hasBlockingModalOverlay(tui)) {
		selectionController.hide();
		return;
	}

	const rawSelected = readHostActiveSelectionText(tui) || selectionController.snapshottedText;
	const selected = rawSelected ? normalizeQuoteText(rawSelected) : "";
	selectionController.hide();
	if (selected) {
		insertQuoteIntoDraft(ctx, selected, "selection");
		clearHostTextSelection(tui);
		return;
	}

	const clipRaw = await resolveActiveClipboardProvider().readText?.();
	const clipText = typeof clipRaw === "string" ? normalizeQuoteText(clipRaw) : "";
	if (clipText) {
		insertQuoteIntoDraft(ctx, clipText, "clipboard");
		return;
	}

	ctx.ui.notify(t("quotes.needSelectionOrClipboard"), "warning");
}

function quoteAssistantReply(
	rawArgs: string,
	ctx: ExtensionContext,
	selectionController: SelectionQuoteOverlayController,
): void {
	if (!ctx.hasUI) return;
	selectionController.hide();
	const branch = ctx.sessionManager.getBranch?.() ?? ctx.sessionManager.getEntries?.() ?? [];
	const extracted = extractAssistantQuoteFromBranch(branch, rawArgs);
	if (!extracted.ok) {
		if (extracted.reason === "empty_history") {
			ctx.ui.notify(t("quotes.emptyHistory"), "info");
		} else if (extracted.reason === "out_of_range") {
			ctx.ui.notify(
				t("quotes.outOfRange", {
					total: extracted.totalReplies,
					requested: extracted.requested ?? 1,
				}),
				"warning",
			);
		} else {
			ctx.ui.notify(t("quotes.usage.quote"), "warning");
		}
		return;
	}

	insertQuoteIntoDraft(ctx, extracted.text, extracted.sourceLabel);
}

function bindQuotesTerminalInput(
	ctx: ExtensionContext,
	selectionController: SelectionQuoteOverlayController,
): () => void {
	return ctx.ui.onTerminalInput((data) => {
		const tui = getActiveHostRuntime()?.tui;
		if (!isKeyRelease(data) && tui) {
			if (
				(data === "\x1b" || matchesKey(data, "escape")) &&
				selectionController.isShowing &&
				!hasBlockingModalOverlay(tui)
			) {
				selectionController.hide();
				requestRender();
				return { consume: true };
			}
			if (isSelectionCopyChord(data)) {
				const activeText = readHostActiveSelectionText(tui) || selectionController.snapshottedText;
				if (activeText && activeText.trim().length > 0) {
					selectionController.hide();
					copySelectionAndFlash(activeText, tui);
					return { consume: true };
				}
			}
		}
		queueMicrotask(() => {
			const curTui = getActiveHostRuntime()?.tui;
			if (
				curTui &&
				hasBlockingModalOverlay(curTui) &&
				selectionController.isShowing &&
				!selectionController.isCopyOnly
			) {
				selectionController.hide();
			}
		});
		return undefined;
	});
}

export function registerQuotesFeature(pi: ExtensionAPI): void {
	installQuoteBlocksSuperseder(pi);
	registerOptionShortcutChord("alt+q");
	registerQuoteChipEditHandler((ctx, quoteNumber) => {
		void showQuotesManagerModal(ctx, { initialEditQuoteNumber: quoteNumber });
	});

	let activeCtx: ExtensionContext | undefined;
	let unsubscribeInput: (() => void) | undefined;

	const selectionController = new SelectionQuoteOverlayController(
		() => activeCtx?.ui.theme ?? getActiveGlobalTheme(),
		(selectedText, tui) => {
			const ctx = activeCtx ?? getActiveHostRuntime()?.ctx;
			if (!ctx) return;
			clearHostTextSelection(tui);
			insertQuoteIntoDraft(ctx, selectedText, "selection");
			const editor = getActiveComposerEditor();
			if (editor && !hasBlockingModalOverlay(tui)) {
				tui.setFocus(editor);
				editor.focused = true;
			}
		},
		(selectedText, tui) => {
			copySelectionAndFlash(selectedText, tui);
		},
	);

	withConartiInternalRegistration(() => {
		pi.registerShortcut("alt+q", {
			description: t("quotes.shortcut"),
			handler: async (ctx) => quoteSelectionOrClipboard(ctx, selectionController),
		});

		pi.registerCommand("quote", {
			description: t("quotes.command.quote"),
			handler: async (args, ctx) => {
				quoteAssistantReply(args, ctx, selectionController);
			},
		});

		pi.registerCommand("quotes", {
			description: t("quotes.command.quotes"),
			handler: async (args, ctx) => {
				selectionController.hide();
				await handleQuotesCommand(args, ctx);
			},
		});
	});

	pi.on("session_start", async (_event, ctx) => {
		unsubscribeInput?.();
		unsubscribeInput = undefined;
		activeCtx = ctx;
		selectionController.hide();
		scrubExternalQuoteBlocksUi(ctx);
		installSelectionQuoteRuntimeHooks(selectionController);
		if (ctx.mode === "tui" && ctx.hasUI) {
			unsubscribeInput = bindQuotesTerminalInput(ctx, selectionController);
		}
	});

	pi.on("input", async () => {
		selectionController.hide();
		return { action: "continue" };
	});

	pi.on("session_shutdown", async () => {
		unsubscribeInput?.();
		unsubscribeInput = undefined;
		selectionController.hide();
		activeCtx = undefined;
	});
}
