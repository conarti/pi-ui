import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { normalizeContext, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import {
	convertToLlm,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { matchesKey } from "@earendil-works/pi-tui";
import { getGlobalSlot } from "../../shared/global-slot.ts";
import { getActiveHostRuntime } from "../../shared/host-runtime.ts";
import { hasBlockingModalOverlay } from "../../shared/modal-card.ts";
import {
	loadExplicitPromptSuggestions,
	loadPiUiUserConfig,
	updatePiUiUserConfig,
} from "../../shared/pi-ui-config.ts";
import { requestRender } from "../../shared/ui-action-bridge.ts";
import {
	buildSideRequestStreamOptions,
	canReusePrefixCacheForBackgroundSideRequest,
} from "../../shared/side-request-options.ts";
import { t } from "../../shared/i18n.ts";
import {
	getActiveComposerEditor,
	registerFeatureComposerHooks,
	type ComposerEditorPort,
	type ComposerHooks,
} from "../../shared/composer-port.ts";
import { getActivePromptChipRegistry } from "../prompt-chips/index.ts";
import {
	installExternalSuggestionSuperseder,
	isSupersededExternalSuggestionExtension,
	withConartiInternalRegistration,
	type ExternalSuggestionSupersederHandle,
} from "../slot-arbitration/index.ts";
import {
	extractAssistantTextContent,
	PROMPT_SUGGESTION_INSTRUCTION,
	sanitizePromptSuggestion,
} from "./model.ts";

export {
	MAX_PROMPT_SUGGESTION_LENGTH,
	sanitizePromptSuggestion,
} from "./model.ts";
export { isSupersededExternalSuggestionExtension };

const SUGGESTIONS_MODES = ["on", "off"] as const;
const SUGGESTION_BRIDGE_KEY = Symbol.for("conarti.pi-ui.prompt-suggestion-bridge.v1");

interface PromptSuggestionBridge {
	isEnabled(): boolean;
	setEnabled(next: boolean): boolean;
	hasActive(): boolean;
	accept(editor: ComposerEditorPort): boolean;
	dismiss(): boolean;
}

function getSuggestionBridgeSlot(): { bridge?: PromptSuggestionBridge } {
	return getGlobalSlot<{ bridge?: PromptSuggestionBridge }>(SUGGESTION_BRIDGE_KEY, () => ({}));
}

export function isPromptSuggestionsEnabled(): boolean {
	return getSuggestionBridgeSlot().bridge?.isEnabled()
		?? loadPiUiUserConfig().promptSuggestions;
}

export function setPromptSuggestionsEnabled(next: boolean): boolean {
	return getSuggestionBridgeSlot().bridge?.setEnabled(next)
		?? updatePiUiUserConfig({ promptSuggestions: next }).promptSuggestions;
}

export function hasActivePromptSuggestion(): boolean {
	return getSuggestionBridgeSlot().bridge?.hasActive() ?? false;
}

export function acceptActivePromptSuggestion(editor: ComposerEditorPort): boolean {
	return getSuggestionBridgeSlot().bridge?.accept(editor) ?? false;
}

export function dismissActivePromptSuggestion(): boolean {
	return getSuggestionBridgeSlot().bridge?.dismiss() ?? false;
}

function resolveActiveTui() {
	return getActiveHostRuntime()?.tui ?? getActiveComposerEditor()?.getTui();
}

function resolveEffectivePromptSuggestionsEnabled(
	superseder: ExternalSuggestionSupersederHandle,
): boolean {
	const explicit = loadExplicitPromptSuggestions();
	return explicit !== undefined ? explicit : superseder.hasSupersededExternal();
}

function createSuggestionComposerHooks(state: {
	readonly isEnabled: () => boolean;
	readonly getActiveSuggestion: () => string | undefined;
	readonly clearActiveSuggestion: () => void;
}): ComposerHooks {
	return {
		hasDraftAttachments: () => getActivePromptChipRegistry().hasActiveDraftChips(),
		getEmptyPlaceholder: () => {
			const suggestion = state.isEnabled() ? state.getActiveSuggestion() : undefined;
			if (!suggestion) return undefined;
			return loadPiUiUserConfig().showShortcutsBar ? suggestion : `${suggestion} [Tab]`;
		},
		onEmptyPlaceholderClick: (editor) => {
			const suggestion = state.isEnabled() ? state.getActiveSuggestion() : undefined;
			if (!suggestion) return false;
			state.clearActiveSuggestion();
			editor.acceptTextWithUndoSnapshot(suggestion);
			return true;
		},
		interceptEmptyDraftInput: (data, editor) => {
			const suggestion = state.isEnabled() ? state.getActiveSuggestion() : undefined;
			if (!suggestion) return false;
			if (matchesKey(data, "tab") || matchesKey(data, "right")) {
				state.clearActiveSuggestion();
				editor.acceptTextWithUndoSnapshot(suggestion);
				return true;
			}
			if ((data === "\x1b" || matchesKey(data, "escape")) && editor.isSessionIdle()) {
				state.clearActiveSuggestion();
				return true;
			}
			return false;
		},
	};
}

function isSuggestionStreamBlocked(
	controller: AbortController,
	isEnabled: () => boolean,
	ctx: ExtensionContext,
): boolean {
	const activeTui = resolveActiveTui();
	return (
		controller.signal.aborted ||
		!isEnabled() ||
		ctx.hasPendingMessages() ||
		Boolean(activeTui && hasBlockingModalOverlay(activeTui))
	);
}

interface BackgroundSuggestionParams {
	readonly controller: AbortController;
	readonly ctx: ExtensionContext;
	readonly isEnabled: () => boolean;
	readonly requestPrefix: readonly AgentMessage[];
	readonly reply: AgentMessage;
	readonly reasoning: SimpleStreamOptions["reasoning"];
	readonly onAcceptedSuggestion: (text: string) => void;
	readonly onFinally: () => void;
}

function launchBackgroundPromptSuggestion(params: BackgroundSuggestionParams): void {
	const { controller, ctx, isEnabled, requestPrefix, reply, reasoning } = params;
	const model = ctx.model;
	if (!model) return;
	const sessionId = ctx.sessionManager.getSessionId();
	const suggestionPrompt: AgentMessage = {
		role: "user",
		content: [{ type: "text", text: PROMPT_SUGGESTION_INSTRUCTION }],
		timestamp: Date.now(),
	};

	void (async () => {
		try {
			await Promise.resolve();
			if (isSuggestionStreamBlocked(controller, isEnabled, ctx)) {
				return;
			}
			const context = normalizeContext({
				messages: convertToLlm([...requestPrefix, reply, suggestionPrompt]),
			});
			const streamOptions = buildSideRequestStreamOptions(model, {
				reasoning,
				maxTokens: 2000,
				sessionId,
				maxRetries: 0,
				signal: controller.signal,
			});
			const answer = await ctx.modelRegistry
				.streamSimple(model, context, streamOptions)
				.result();

			const postStreamTui = resolveActiveTui();
			if (
				controller.signal.aborted ||
				!isEnabled() ||
				answer.stopReason !== "stop" ||
				(postStreamTui && hasBlockingModalOverlay(postStreamTui))
			) {
				return;
			}
			const cleaned = sanitizePromptSuggestion(
				extractAssistantTextContent(answer.content),
			);
			if (!cleaned) return;
			params.onAcceptedSuggestion(cleaned);
		} catch {
			/* Background prediction errors stay silent without user-facing notices */
		} finally {
			params.onFinally();
		}
	})();
}

function registerPromptSuggestionCommand(pi: ExtensionAPI): void {
	pi.registerCommand("suggestions", {
		description: t("suggestions.command"),
		getArgumentCompletions: (prefix) => {
			const typed = prefix.trimStart().toLowerCase();
			const items = SUGGESTIONS_MODES.filter(
				(choice) => choice.startsWith(typed) && choice !== typed.trimEnd(),
			).map((choice) => ({ value: choice, label: choice }));
			return items.length > 0 ? items : null;
		},
		handler: async (args, ctx) => {
			const arg = args.trim().toLowerCase();
			if (arg !== "" && arg !== "on" && arg !== "off") {
				ctx.ui.notify(t("suggestions.usage"), "warning");
				return;
			}

			const current = isPromptSuggestionsEnabled();
			const next = arg === "on" ? true : arg === "off" ? false : !current;
			const active = setPromptSuggestionsEnabled(next);
			ctx.ui.notify(
				t("suggestions.toggled", { state: active ? t("state.on") : t("state.off") }),
				"info",
			);
		},
	});
}

function createPromptSuggestionBridge(state: {
	readonly isEnabled: () => boolean;
	readonly setEnabled: (next: boolean) => boolean;
	readonly getActiveSuggestion: () => string | undefined;
	readonly clearActiveSuggestion: () => void;
}): PromptSuggestionBridge {
	return {
		isEnabled: () => state.isEnabled(),
		setEnabled: (next) => state.setEnabled(next),
		hasActive: () => Boolean(state.isEnabled() && state.getActiveSuggestion()),
		accept: (editor) => {
			const active = state.getActiveSuggestion();
			if (!state.isEnabled() || !active) return false;
			state.clearActiveSuggestion();
			editor.acceptTextWithUndoSnapshot(active);
			return true;
		},
		dismiss: () => {
			if (!state.getActiveSuggestion()) return false;
			state.clearActiveSuggestion();
			requestRender();
			return true;
		},
	};
}

export function registerPromptSuggestionFeature(pi: ExtensionAPI): void {
	const superseder = installExternalSuggestionSuperseder(pi, () => {
		enabled = resolveEffectivePromptSuggestionsEnabled(superseder);
	});
	let enabled = resolveEffectivePromptSuggestionsEnabled(superseder);
	let activeSuggestion: string | undefined;
	let lastRequest: AgentMessage[] = [];
	let pendingController: AbortController | undefined;

	const clearPromptSuggestion = (options?: { resetContextPrefix?: boolean }): void => {
		pendingController?.abort();
		pendingController = undefined;
		if (options?.resetContextPrefix) {
			lastRequest = [];
		}
		if (activeSuggestion !== undefined) {
			activeSuggestion = undefined;
			requestRender();
		}
	};

	const suggestionComposerHooks = createSuggestionComposerHooks({
		isEnabled: () => enabled,
		getActiveSuggestion: () => activeSuggestion,
		clearActiveSuggestion: () => {
			activeSuggestion = undefined;
		},
	});

	getSuggestionBridgeSlot().bridge = createPromptSuggestionBridge({
		isEnabled: () => enabled,
		setEnabled: (next) => {
			enabled = updatePiUiUserConfig({ promptSuggestions: next }).promptSuggestions;
			if (!enabled) clearPromptSuggestion();
			requestRender();
			return enabled;
		},
		getActiveSuggestion: () => activeSuggestion,
		clearActiveSuggestion: () => {
			activeSuggestion = undefined;
		},
	});

	registerFeatureComposerHooks("prompt-suggestion", suggestionComposerHooks);

	withConartiInternalRegistration(() => {
		registerPromptSuggestionCommand(pi);

		pi.on("context_with_system", async (event) => {
			lastRequest = event.messages;
		});

		pi.on("agent_start", async () => {
			clearPromptSuggestion();
		});

		pi.on("session_tree", async () => {
			clearPromptSuggestion({ resetContextPrefix: true });
		});

		pi.on("session_compact", async () => {
			clearPromptSuggestion({ resetContextPrefix: true });
		});

		pi.on("input", async () => {
			clearPromptSuggestion();
			return { action: "continue" };
		});

		pi.on("user_bash", async () => {
			clearPromptSuggestion();
		});

		pi.on("session_start", async (event) => {
			enabled = resolveEffectivePromptSuggestionsEnabled(superseder);
			registerFeatureComposerHooks("prompt-suggestion", suggestionComposerHooks);
			if (event.reason !== "reload") {
				clearPromptSuggestion({ resetContextPrefix: true });
			} else if (!enabled) {
				clearPromptSuggestion();
			}
		});

		pi.on("session_shutdown", async () => {
			clearPromptSuggestion({ resetContextPrefix: true });
		});

		pi.on("agent_end", async (event, ctx: ExtensionContext) => {
			if (
				!enabled ||
				ctx.mode !== "tui" ||
				!ctx.hasUI ||
				!ctx.model ||
				!canReusePrefixCacheForBackgroundSideRequest(ctx.model)
			) {
				return;
			}
			const reply = event.messages.at(-1);
			if (!reply || reply.role !== "assistant" || reply.stopReason !== "stop") return;
			if (ctx.hasPendingMessages()) return;
			const tui = resolveActiveTui();
			if (tui && hasBlockingModalOverlay(tui)) return;

			pendingController?.abort();
			const controller = new AbortController();
			pendingController = controller;

			const level = pi.getThinkingLevel();
			const reasoning = ctx.model.reasoning && level !== "off" ? level : undefined;
			launchBackgroundPromptSuggestion({
				controller,
				ctx,
				isEnabled: () => enabled,
				requestPrefix: [...lastRequest],
				reply,
				reasoning,
				onAcceptedSuggestion: (cleaned) => {
					activeSuggestion = cleaned;
					requestRender();
				},
				onFinally: () => {
					if (pendingController === controller) {
						pendingController = undefined;
					}
				},
			});
		});
	});
}
