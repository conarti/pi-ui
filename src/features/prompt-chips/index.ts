import {
	convertToPng,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { getImageDimensions } from "@earendil-works/pi-tui";
import {
	getComposerHooks,
	registerComposerHooks,
	type ComposerEditorPort,
} from "../../shared/composer-port.ts";
import { getGlobalSlot } from "../../shared/global-slot.ts";
import { installClickedHoverPopupDismissHooks } from "../../shared/host-runtime.ts";
import { requestRender } from "../../shared/ui-action-bridge.ts";
import {
	renderSingleLineSubmittedPrompt,
	restoreSubmittedPromptToDraft,
	sanitizePromptDraftOrHistoryText,
	styleInlinePromptChip,
	type PromptPillDescriptor,
	type PromptPillFormatter,
} from "./formatting.ts";
import {
	findPromptChipSpans,
	getActivePromptChipRegistry,
	isImageContent,
	normalizePastedPlainText,
	PROMPT_CHIPS_CUSTOM_ENTRY_TYPE,
	type PromptChipRegistry,
	type QuotePromptChipData,
	reconstructTurnPromptText,
	type RegisteredPromptChip,
} from "./registry.ts";
import {
	createPromptChipsSessionController,
	readSessionSignature,
} from "./session-controller.ts";

export {
	findPromptChipSpans,
	getActivePromptChipRegistry,
	normalizePastedPlainText,
	reconstructTurnPromptText,
	renderSingleLineSubmittedPrompt,
	restoreSubmittedPromptToDraft,
	sanitizePromptDraftOrHistoryText,
	styleInlinePromptChip,
	type PromptChipRegistry,
	type PromptPillDescriptor,
	type PromptPillFormatter,
	type QuotePromptChipData,
	type RegisteredPromptChip,
};

const PROMPT_PILL_FORMATTER_KEY = Symbol.for("conarti.pi-ui.prompt-pill-formatter.v2");

function getPromptPillFormatterSlot(): { formatter?: PromptPillFormatter } {
	return getGlobalSlot(PROMPT_PILL_FORMATTER_KEY, () => ({}));
}

export function registerPromptPillFormatter(formatter: PromptPillFormatter | undefined): () => void {
	const slot = getPromptPillFormatterSlot();
	const previous = slot.formatter;
	slot.formatter = formatter;
	return () => {
		if (slot.formatter === formatter) {
			slot.formatter = previous;
		}
	};
}

export function getPromptPillFormatter(): PromptPillFormatter | undefined {
	return getPromptPillFormatterSlot().formatter;
}

type QuoteChipEditHandler = (ctx: ExtensionContext, quoteNumber: number) => void;
const QUOTE_CHIP_EDIT_HANDLER_KEY = Symbol.for("conarti.pi-ui.quote-chip-edit-handler.v2");

function getQuoteChipEditSlot(): { handler?: QuoteChipEditHandler } {
	return getGlobalSlot(QUOTE_CHIP_EDIT_HANDLER_KEY, () => ({}));
}

export function registerQuoteChipEditHandler(handler: QuoteChipEditHandler | undefined): void {
	getQuoteChipEditSlot().handler = handler;
}

function invokeQuoteChipEditHandler(ctx: ExtensionContext, quoteNumber: number): void {
	getQuoteChipEditSlot().handler?.(ctx, quoteNumber);
}

export function insertQuoteChipInComposer(
	editor: ComposerEditorPort,
	quoteText: string,
	sourceLabel?: string,
): RegisteredPromptChip<QuotePromptChipData> | undefined {
	if (!quoteText.trim()) return undefined;
	const registry = getActivePromptChipRegistry();
	const preSnap = registry.captureUndoSnapshot();
	const chip = registry.registerQuote(quoteText, sourceLabel);
	editor.insertChipTokenWithAutoSpaces(chip.token, preSnap);
	requestRender();
	return chip;
}

interface EventUserMessageShape {
	readonly role?: unknown;
	readonly timestamp?: number | string;
	readonly content?: unknown;
}

function extractEventUserMessage(event: unknown): EventUserMessageShape | undefined {
	if (!event || typeof event !== "object") return undefined;
	const msg = (event as { readonly message?: unknown }).message;
	if (!msg || typeof msg !== "object") return undefined;
	const typed = msg as EventUserMessageShape;
	return typed.role === "user" ? typed : undefined;
}

function extractUserMessageTextContent(message: EventUserMessageShape): string {
	const { content } = message;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (
			block &&
			typeof block === "object" &&
			(block as { readonly type?: unknown }).type === "text" &&
			typeof (block as { readonly text?: unknown }).text === "string"
		) {
			parts.push((block as { readonly text: string }).text);
		}
	}
	return parts.join("\n\n");
}

async function convertPendingBmpChipsToPng(
	registry: PromptChipRegistry,
	inputText: string,
): Promise<void> {
	for (const chip of registry.resolveChipsForSubmit(inputText)) {
		if (chip.kind !== "image" || chip.mimeType !== "image/bmp" || !chip.base64Data) continue;
		try {
			const converted = await convertToPng(chip.base64Data, "image/bmp");
			if (converted?.data) {
				const pngBytes = Buffer.from(converted.data, "base64");
				const dims = getImageDimensions(converted.data, "image/png");
				registry.updateImageChipPayload(chip.id, {
					mimeType: "image/png",
					base64Data: converted.data,
					byteLength: pngBytes.byteLength,
					widthPx: dims?.widthPx,
					heightPx: dims?.heightPx,
				});
			}
		} catch {
			/* Если конвертация недоступна, оставляем исходные данные */
		}
	}
}

export function registerPromptChipsFeature(pi: ExtensionAPI): void {
	const controller = createPromptChipsSessionController(invokeQuoteChipEditHandler);
	const { state, overlayController, composerHooks, pillFormatter } = controller;

	if (!getComposerHooks()) registerComposerHooks(composerHooks);
	if (!getPromptPillFormatter()) registerPromptPillFormatter(pillFormatter);

	pi.on("session_start", async (event, ctx) => {
		state.unsubscribeInputGuard?.();
		state.unsubscribeInputGuard = undefined;
		state.activeCtx = ctx;
		overlayController.hide();
		registerComposerHooks(composerHooks);
		registerPromptPillFormatter(pillFormatter);
		state.markSentPopupOpened = installClickedHoverPopupDismissHooks(
			"promptChips",
			() => overlayController.sentPopup,
			() => overlayController.hide(["sent-pill"]),
		);
		const registry = getActivePromptChipRegistry();
		if (event.reason !== "reload") {
			registry.clearSession();
			state.lastHydratedSessionSignature = "";
			state.lastDraftText = "";
			state.lastPointer = undefined;
		}
		const entries = ctx.sessionManager.getEntries?.() ?? ctx.sessionManager.getBranch?.() ?? [];
		registry.restorePersistedEntries(entries);
		state.lastHydratedSessionSignature = readSessionSignature(ctx.sessionManager) ?? "";
		if (ctx.mode === "tui" && ctx.hasUI) {
			state.unsubscribeInputGuard = ctx.ui.onTerminalInput(controller.handleTerminalInput);
		}
	});

	pi.on("session_tree", async (_event, ctx) => {
		controller.hydratePersistedFromSession(ctx);
	});

	pi.on("message_start", async (event: unknown) => {
		const message = extractEventUserMessage(event);
		if (!message) return;
		const text = extractUserMessageTextContent(message);
		if (!text) return;
		const images = Array.isArray(message.content)
			? message.content.filter(isImageContent)
			: undefined;
		getActivePromptChipRegistry().bindSubmittedMessageTimestamp(text, message.timestamp, images);
	});

	pi.on("message_end", async (event: unknown) => {
		const message = extractEventUserMessage(event);
		if (!message) return;
		const text = extractUserMessageTextContent(message);
		if (!text) return;
		const payload = getActivePromptChipRegistry().consumePersistPayload(text, message.timestamp);
		if (payload) {
			pi.appendEntry(PROMPT_CHIPS_CUSTOM_ENTRY_TYPE, payload);
		}
	});

	pi.on("input", async (event) => {
		overlayController.hide(["composer-hover", "composer-caret"]);
		const registry = getActivePromptChipRegistry();
		if (findPromptChipSpans(event.text).length === 0) {
			return { action: "continue" };
		}
		await convertPendingBmpChipsToPng(registry, event.text);
		const expanded = registry.expandDraftForSubmit(event.text, event.images);
		if (!expanded.transformed) {
			return { action: "continue" };
		}
		return {
			action: "transform",
			text: expanded.text,
			images: expanded.images,
		};
	});

	pi.on("session_shutdown", async () => {
		state.unsubscribeInputGuard?.();
		state.unsubscribeInputGuard = undefined;
		overlayController.hide();
		state.activeCtx = undefined;
		state.lastEditor = undefined;
		state.lastPointer = undefined;
		state.lastDraftText = "";
		state.lastHydratedSessionSignature = "";
		state.sentPreviewFromHover = false;
		state.markSentPopupOpened = undefined;
		getActivePromptChipRegistry().clearSession();
	});
}
