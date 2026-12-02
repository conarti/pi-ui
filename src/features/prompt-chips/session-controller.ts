import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, matchesKey, type TUI, visibleWidth } from "@earendil-works/pi-tui";
import { getActiveGlobalTheme } from "../../shared/ansi.ts";
import type {
	ComposerAtomicTokenHit,
	ComposerEditorPort,
	ComposerHooks,
	ComposerPointerInfo,
} from "../../shared/composer-port.ts";
import { copyToClipboard, resolveActiveClipboardProvider } from "../../shared/host-os-adapters.ts";
import { getActiveHostRuntime } from "../../shared/host-runtime.ts";
import { matchesLayoutChord } from "../../shared/keyboard-layout.ts";
import { hasBlockingModalOverlay } from "../../shared/modal-card.ts";
import { requestRender } from "../../shared/ui-action-bridge.ts";
import {
	extractPastedImageFilesSync,
	materializeClipboardImagePayload,
	readImageFileAsBase64Sync,
	tryReadImageFileSync,
} from "./clipboard.ts";
import {
	formatSubmittedPromptWithPills,
	styleInlinePromptChip,
	type PromptPillFormatter,
} from "./formatting.ts";
import {
	PromptChipOverlayController,
	type PreviewImageSource,
	type PreviewPopupActions,
} from "./preview-popup.ts";
import {
	classifyTextPaste,
	findPromptChipSpans,
	getActivePromptChipRegistry,
	type PromptChipRegistry,
	type PromptChipUndoSnapshot,
	serializePromptChip,
	type SerializedPromptChip,
} from "./registry.ts";
import { inferChipKindFromToken } from "./tokens.ts";

const EMPTY_BRACKETED_PASTE = "\x1b[200~\x1b[201~";

export interface PromptChipsFeatureSessionState {
	activeCtx?: ExtensionContext;
	lastDraftText: string;
	syncingEditorLines: boolean;
	lastEditor?: ComposerEditorPort;
	unsubscribeInputGuard?: () => void;
	sentPreviewFromHover: boolean;
	lastHydratedSessionSignature: string;
}

function isBashDraft(editor: ComposerEditorPort): boolean {
	return editor.getText().trimStart().startsWith("!");
}

function quoteShellPathIfNeeded(filePath: string): string {
	return /\s|['"\\$`!&;()<>]/.test(filePath)
		? `'${filePath.replace(/'/g, "'\\''")}'`
		: filePath;
}

function resolveAtomicTokenHitChip(
	hit: ComposerAtomicTokenHit | undefined,
	registry: PromptChipRegistry,
): SerializedPromptChip | undefined {
	if (!hit) return undefined;
	const span = findPromptChipSpans(hit.token)[0];
	if (!span) return undefined;
	const entry = registry.resolveChip(span.kind, span.number);
	return entry ? serializePromptChip(entry, span.number) : undefined;
}

function resolveChipImageSource(
	chip: SerializedPromptChip,
	sent = false,
): PreviewImageSource | undefined {
	if (chip.kind !== "image") return undefined;
	const registry = getActivePromptChipRegistry();
	if (sent) {
		const image = registry.getSubmittedImage(chip);
		if (image) return { base64Data: image.data, mimeType: image.mimeType };
	}
	const entry = sent ? undefined : registry.getChipById(chip.id);
	if (entry?.kind === "image" && entry.base64Data) {
		return {
			base64Data: entry.base64Data,
			mimeType: entry.mimeType,
			widthPx: entry.widthPx,
			heightPx: entry.heightPx,
		};
	}
	const base64Data = readImageFileAsBase64Sync(chip.filePath);
	if (!base64Data) return undefined;
	return {
		base64Data,
		mimeType: chip.mimeType,
		widthPx: chip.widthPx,
		heightPx: chip.heightPx,
	};
}

function resolveChipFullText(chip: SerializedPromptChip): string | undefined {
	if (chip.kind === "image") return undefined;
	const entry = getActivePromptChipRegistry().getChipById(chip.id);
	if (entry && (entry.kind === "paste" || entry.kind === "quote")) {
		return entry.text;
	}
	return chip.previewText;
}

function removeChipFromEditorDraft(
	editor: ComposerEditorPort,
	chip: SerializedPromptChip,
	onBeforeApply: () => void,
): void {
	const registry = getActivePromptChipRegistry();
	const preSnap = registry.captureUndoSnapshot();
	const text = editor.getText();
	const target = findPromptChipSpans(text).find(
		(s) => s.kind === chip.kind && s.number === chip.number,
	);
	if (!target) return;
	const hasLeadSpace = target.start > 0 && text[target.start - 1] === " ";
	const hasTrailSpace = target.end < text.length && text[target.end] === " ";
	const nextText =
		hasLeadSpace && hasTrailSpace
			? `${text.slice(0, target.start)}${text.slice(target.end + 1)}`
			: `${text.slice(0, target.start)}${text.slice(target.end)}`.trim();
	onBeforeApply();
	editor.setTextWithUndoSnapshot(nextText, preSnap);
	requestRender();
}

export function readSessionSignature(sm: unknown): string | undefined {
	if (!sm || typeof sm !== "object") return undefined;
	const typed = sm as { getSessionId?: () => string; getLeafId?: () => string | null };
	if (typeof typed.getLeafId !== "function") return undefined;
	const leafId = typed.getLeafId();
	const sessionId = typeof typed.getSessionId === "function" ? typed.getSessionId() : "";
	return `${sessionId}:${leafId ?? ""}`;
}

async function applyClipboardFilePaths(
	editor: ComposerEditorPort,
	filePaths: readonly string[],
	cwd: string,
	onInserted: () => void,
): Promise<void> {
	if (filePaths.some((p) => /\p{Cc}/u.test(p))) return;
	if (isBashDraft(editor)) {
		editor.insertTextAtCursor(filePaths.map(quoteShellPathIfNeeded).join(" "));
		requestRender();
		return;
	}
	const registry = getActivePromptChipRegistry();
	const preSnap = registry.captureUndoSnapshot();
	const tokens = filePaths.map((fp) => {
		const imgInput = tryReadImageFileSync(fp, cwd);
		return imgInput ? registry.registerImage(imgInput).token : fp;
	});
	if (tokens.length > 0) {
		editor.insertChipTokenWithAutoSpaces(tokens.join(" "), preSnap);
		onInserted();
	}
}

function applyClipboardTextPaste(
	editor: ComposerEditorPort,
	text: string,
	cwd: string,
	onInserted: () => void,
): void {
	const registry = getActivePromptChipRegistry();
	const imageFiles = !isBashDraft(editor) ? extractPastedImageFilesSync(text, cwd) : undefined;
	if (imageFiles && imageFiles.length > 0) {
		const preSnap = registry.captureUndoSnapshot();
		const tokens = imageFiles.map((img) => registry.registerImage(img).token);
		editor.insertChipTokenWithAutoSpaces(tokens.join(" "), preSnap);
		onInserted();
		return;
	}
	const classified = classifyTextPaste(text);
	if (!isBashDraft(editor) && classified.shouldCreateChip) {
		const preSnap = registry.captureUndoSnapshot();
		const chip = registry.registerPaste(text);
		editor.insertChipTokenWithAutoSpaces(chip.token, preSnap);
	} else if (classified.normalizedText.length > 0) {
		editor.insertTextAtCursor(classified.normalizedText);
	}
	onInserted();
}

async function executeClipboardPaste(params: {
	readonly editor: ComposerEditorPort;
	readonly emptyBracketedPaste: boolean;
	readonly cwd: string;
	readonly onInserted: () => void;
	readonly onWarn: (msg: string) => void;
}): Promise<void> {
	const clipboard = resolveActiveClipboardProvider();
	try {
		const filePaths = await clipboard.readFilePaths?.();
		if (filePaths && filePaths.length > 0) {
			await applyClipboardFilePaths(params.editor, filePaths, params.cwd, params.onInserted);
			return;
		}

		const imagePayload = await clipboard.readImage?.();
		if (imagePayload && imagePayload.bytes.length > 0) {
			const materialized = await materializeClipboardImagePayload(imagePayload);
			if (materialized) {
				const registry = getActivePromptChipRegistry();
				const preSnap = registry.captureUndoSnapshot();
				const chip = registry.registerImage(materialized);
				params.editor.insertChipTokenWithAutoSpaces(chip.token, preSnap);
				params.onInserted();
			}
			return;
		}

		if (!params.emptyBracketedPaste) {
			const text = await clipboard.readText?.();
			if (text) {
				applyClipboardTextPaste(params.editor, text, params.cwd, params.onInserted);
			}
		}
	} catch (err) {
		params.onWarn(
			`Clipboard paste error: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
}

function transformComposerInlinePaste(
	pastedText: string,
	editor: ComposerEditorPort,
	cwd: string,
): string | undefined {
	if (isBashDraft(editor)) return undefined;
	const registry = getActivePromptChipRegistry();
	const imageFiles = extractPastedImageFilesSync(pastedText, cwd);
	if (imageFiles && imageFiles.length > 0) {
		return imageFiles.map((img) => registry.registerImage(img).token).join(" ");
	}
	const classified = classifyTextPaste(pastedText);
	if (classified.shouldCreateChip) {
		return registry.registerPaste(pastedText).token;
	}
	/* Короткие вставки обходят Editor.handlePaste напрямую, чтобы табы >1000 колонок не рождали legacy [paste #N] */
	let inlineText = classified.normalizedText;
	if (/^[/~.]/.test(inlineText)) {
		const beforeChar = editor.getCharBeforeCursor();
		if (beforeChar && /\w/.test(beforeChar)) {
			inlineText = ` ${inlineText}`;
		}
	}
	return inlineText;
}

function resolveEditorTui(editor?: ComposerEditorPort): TUI | undefined {
	return editor?.getTui() ?? getActiveHostRuntime()?.tui;
}

function isPointerInActiveHoverBridge(
	overlayController: PromptChipOverlayController,
	pointer: ComposerPointerInfo,
): boolean {
	return (
		overlayController.source === "composer-hover" &&
		pointer.hovered &&
		pointer.screenX !== undefined &&
		pointer.screenY !== undefined &&
		overlayController.isPointerInHoverBridge(pointer.screenX, pointer.screenY)
	);
}

function showComposerChipOverlay(params: {
	readonly overlayController: PromptChipOverlayController;
	readonly tui: TUI;
	readonly chip: SerializedPromptChip;
	readonly hit: ComposerAtomicTokenHit;
	readonly source: "composer-hover" | "composer-caret";
	readonly actions: PreviewPopupActions;
	readonly onRefresh: () => void;
}): void {
	params.overlayController.show(
		params.tui,
		params.chip,
		params.source,
		{
			col: params.hit.col,
			rowAbove: params.hit.screenY,
			rowBelow: params.hit.screenY + 1,
			triggerBounds: params.source === "composer-hover" ? params.hit.triggerBounds : undefined,
		},
		params.actions,
		params.onRefresh,
	);
}

function createComposerPreviewSync(deps: {
	readonly state: PromptChipsFeatureSessionState;
	readonly overlayController: PromptChipOverlayController;
	readonly buildPreviewActions: (sent?: boolean) => PreviewPopupActions;
}): (editor: ComposerEditorPort, info: ComposerPointerInfo) => void {
	return (editor: ComposerEditorPort, info: ComposerPointerInfo): void => {
		deps.state.lastEditor = editor;
		const tui = resolveEditorTui(editor);
		if (!tui || hasBlockingModalOverlay(tui)) {
			deps.overlayController.hide();
			return;
		}
		if (deps.overlayController.isPopupHovered) return;

		const onRefresh = (): void => {
			deps.state.lastEditor?.syncPointerState();
			requestRender();
		};
		const registry = getActivePromptChipRegistry();
		const hoveredChip = resolveAtomicTokenHitChip(info.hoveredToken, registry);
		if (hoveredChip && info.hoveredToken) {
			showComposerChipOverlay({
				overlayController: deps.overlayController,
				tui,
				chip: hoveredChip,
				hit: info.hoveredToken,
				source: "composer-hover",
				actions: deps.buildPreviewActions(),
				onRefresh,
			});
			return;
		}

		if (isPointerInActiveHoverBridge(deps.overlayController, info)) {
			return;
		}

		const caretChip = resolveAtomicTokenHitChip(info.caretToken, registry);
		if (caretChip && info.caretToken && caretChip.kind !== "image") {
			showComposerChipOverlay({
				overlayController: deps.overlayController,
				tui,
				chip: caretChip,
				hit: info.caretToken,
				source: "composer-caret",
				actions: deps.buildPreviewActions(),
				onRefresh,
			});
			return;
		}

		deps.overlayController.hide(["composer-hover", "composer-caret"]);
	};
}

function createSentPillPreviewHandler(deps: {
	readonly state: PromptChipsFeatureSessionState;
	readonly overlayController: PromptChipOverlayController;
	readonly buildPreviewActions: (sent?: boolean) => PreviewPopupActions;
}) {
	return (
		chip: SerializedPromptChip,
		key: string,
		screenX: number,
		screenY: number,
		hover: boolean,
	): void => {
		const tui = resolveEditorTui(deps.state.lastEditor);
		if (
			deps.overlayController.source === "sent-pill" &&
			deps.overlayController.chipKey === key
		) {
			if (!hover && !deps.state.sentPreviewFromHover) {
				deps.overlayController.hide(["sent-pill"]);
				requestRender();
			} else {
				if (!hover) deps.state.sentPreviewFromHover = false;
				deps.overlayController.markSentTrigger(screenX, screenY, visibleWidth(chip.token));
			}
			return;
		}
		deps.state.sentPreviewFromHover = hover;
		deps.overlayController.show(
			tui,
			chip,
			"sent-pill",
			{
				col: Math.max(1, screenX - 2),
				rowAbove: Math.max(0, screenY - 1),
				rowBelow: screenY + 2,
				key,
				triggerBounds: {
					xStart: screenX,
					xEnd: screenX + visibleWidth(chip.token),
					y: screenY,
				},
			},
			deps.buildPreviewActions(true),
		);
		requestRender();
	};
}

function createHydratePersistedFromSession(state: PromptChipsFeatureSessionState) {
	return (ctxOverride?: ExtensionContext): void => {
		const sm = (ctxOverride ?? state.activeCtx ?? getActiveHostRuntime()?.ctx)?.sessionManager;
		if (!sm) return;
		const registry = getActivePromptChipRegistry();
		const sig = readSessionSignature(sm);
		if (
			sig !== undefined &&
			registry.hasHydratedEntries() &&
			sig === state.lastHydratedSessionSignature
		) {
			return;
		}
		const entries = sm.getEntries?.() ?? sm.getBranch?.() ?? [];
		if (entries.length > 0) {
			registry.ensurePersistedEntriesHydrated(entries);
			if (sig !== undefined) state.lastHydratedSessionSignature = sig;
		}
	};
}

function createComposerHooks(deps: {
	readonly state: PromptChipsFeatureSessionState;
	readonly resolveCwd: () => string;
	readonly syncComposerPreview: (editor: ComposerEditorPort, info: ComposerPointerInfo) => void;
}): ComposerHooks {
	const triggerPaste = (editor: ComposerEditorPort, emptyBracketedPaste: boolean): void => {
		void executeClipboardPaste({
			editor,
			emptyBracketedPaste,
			cwd: deps.resolveCwd(),
			onInserted: () => {
				deps.state.lastEditor = editor;
				editor.syncPointerState();
				requestRender();
			},
			onWarn: (msg) => deps.state.activeCtx?.ui.notify(msg, "warning"),
		});
	};

	return {
		interceptInput(data, editor) {
			if (isKeyRelease(data)) return false;
			if (data.startsWith(EMPTY_BRACKETED_PASTE)) {
				triggerPaste(editor, true);
				const tail = data.slice(EMPTY_BRACKETED_PASTE.length);
				if (tail.length > 0) editor.handleInput(tail);
				return true;
			}
			if (
				editor.isShowingAutocomplete() &&
				(editor.matchesKeybinding(data, "tui.select.pageUp") ||
					editor.matchesKeybinding(data, "tui.select.pageDown"))
			) {
				return false;
			}
			const isPasteKey =
				matchesLayoutChord(data, "ctrl+v") ||
				matchesLayoutChord(data, "super+v") ||
				editor.matchesKeybinding(data, "app.clipboard.pasteImage");
			if (!isPasteKey) return false;
			triggerPaste(editor, false);
			return true;
		},

		transformPaste(pastedText, editor) {
			return transformComposerInlinePaste(pastedText, editor, deps.resolveCwd());
		},

		findAtomicTokenSpans(text) {
			const registry = getActivePromptChipRegistry();
			return findPromptChipSpans(text).filter((span) => registry.isKnownChipSpan(span));
		},

		styleAtomicToken({ text, token, active, theme }) {
			return styleInlinePromptChip(text, {
				kind: inferChipKindFromToken(token),
				theme,
				active,
			});
		},

		onDraftChanged(text, editor) {
			if (deps.state.syncingEditorLines) return;
			deps.state.lastEditor = editor;
			const registry = getActivePromptChipRegistry();
			if (text === "" && deps.state.lastDraftText.length > 0) {
				registry.stageDraftBeforeClear(deps.state.lastDraftText);
			}
			deps.state.syncingEditorLines = true;
			let updatedText: string | undefined;
			try {
				updatedText = editor.syncDraftLinesWithCursor((lines, cursorLine, cursorCol) =>
					registry.syncDraftLines(lines, cursorLine, cursorCol),
				);
			} finally {
				deps.state.syncingEditorLines = false;
			}
			deps.state.lastDraftText = updatedText ?? text;
			editor.syncPointerState();
		},

		onPointerOrCursorChange(info, editor) {
			deps.syncComposerPreview(editor, info);
		},

		captureUndoState() {
			return getActivePromptChipRegistry().captureUndoSnapshot();
		},

		restoreUndoState(snapshot) {
			if (snapshot && typeof snapshot === "object" && "bindings" in snapshot) {
				getActivePromptChipRegistry().restoreUndoSnapshot(snapshot as PromptChipUndoSnapshot);
			}
		},
	};
}

function createTerminalInputHandler(deps: {
	readonly state: PromptChipsFeatureSessionState;
	readonly overlayController: PromptChipOverlayController;
}) {
	return (data: string): { consume: true } | undefined => {
		const isEsc = !isKeyRelease(data) && (data === "\x1b" || matchesKey(data, "escape"));
		if (isEsc && deps.overlayController.source === "sent-pill") {
			deps.overlayController.hide(["sent-pill"]);
			requestRender();
			return { consume: true };
		}
		if (isEsc) {
			if (deps.overlayController.isShowing) {
				deps.overlayController.hide();
				requestRender();
			}
			return undefined;
		}
		queueMicrotask(() => {
			const tui = resolveEditorTui(deps.state.lastEditor);
			if (tui && hasBlockingModalOverlay(tui)) {
				deps.overlayController.hide();
			} else if (deps.state.lastEditor && deps.overlayController.source !== "sent-pill") {
				deps.state.lastEditor.syncPointerState();
			}
		});
		return undefined;
	};
}

export function createPromptChipsSessionController(
	onEditQuoteChip: (ctx: ExtensionContext, quoteNumber: number) => void,
) {
	const state: PromptChipsFeatureSessionState = {
		lastDraftText: "",
		syncingEditorLines: false,
		sentPreviewFromHover: false,
		lastHydratedSessionSignature: "",
	};

	const getTheme = (): Theme => state.activeCtx?.ui.theme ?? getActiveGlobalTheme();
	const overlayController = new PromptChipOverlayController(getTheme);
	const resolveCwd = (): string =>
		state.activeCtx?.cwd ?? getActiveHostRuntime()?.ctx.cwd ?? process.cwd();

	const buildPreviewActions = (sent = false): PreviewPopupActions => ({
		resolveImageData: (chip) => resolveChipImageSource(chip, sent),
		resolveFullText: sent
			? (chip) => (chip.kind === "image" ? undefined : chip.previewText)
			: resolveChipFullText,
		onCopy: (_chip, fullText) => {
			copyToClipboard(fullText);
			requestRender();
		},
		onEdit: (chip) => {
			if (chip.kind !== "quote" || !state.activeCtx) return;
			overlayController.hide();
			onEditQuoteChip(state.activeCtx, chip.number);
		},
		onRemove: (chip) => {
			if (!state.lastEditor) return;
			removeChipFromEditorDraft(state.lastEditor, chip, () => overlayController.hide());
		},
	});

	const syncComposerPreview = createComposerPreviewSync({
		state,
		overlayController,
		buildPreviewActions,
	});
	const showSentPillPreview = createSentPillPreviewHandler({
		state,
		overlayController,
		buildPreviewActions,
	});
	const hydratePersistedFromSession = createHydratePersistedFromSession(state);
	const composerHooks = createComposerHooks({
		state,
		resolveCwd,
		syncComposerPreview,
	});
	const pillFormatter: PromptPillFormatter = (rawText, context) =>
		formatSubmittedPromptWithPills({
			rawText,
			context,
			registry: getActivePromptChipRegistry(),
			hydrateSession: () => hydratePersistedFromSession(),
			onShowSentPill: showSentPillPreview,
		});
	const handleTerminalInput = createTerminalInputHandler({
		state,
		overlayController,
	});

	return {
		state,
		overlayController,
		composerHooks,
		pillFormatter,
		hydratePersistedFromSession,
		handleTerminalInput,
	};
}
