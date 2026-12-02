import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Editor, isKeyRelease } from "@earendil-works/pi-tui";
import { registerAskUserFeature } from "./features/ask-user/index.ts";
import {
	closeActiveComposerPopover,
	createPinnedSessionHeaderSlot,
	disposeShortcutsBar,
	getActiveComposerEditor,
	mountComposer,
	mountSessionHeader,
	mountShortcutsBar,
	openComposerPopover,
	registerComposerWorkingAnimation,
	resetMidTurnQueueUi,
	setActiveComposerEditor,
	syncShortcutsBar,
} from "./features/chrome/index.ts";
import {
	registerCommandPaletteFeature,
	showCommandPalette,
} from "./features/command-palette/index.ts";
import { registerContextInspectorFeature } from "./features/context-inspector/index.ts";
import { createOutlineRailSlot, registerOutlineCommands } from "./features/outline-rail/index.ts";
import {
	applyModeTools,
	cycleSessionMode,
	registerPlanApprovalFeature,
	setSessionMode,
	showPlanApproval,
	updatePlanWidget,
} from "./features/plan-approval/index.ts";
import {
	bindStickyExpandKey,
	getStickyConfig,
	registerStickyPromptCommands,
	StickyPromptBar,
} from "./features/sticky-prompt/index.ts";
import { registerSubagentFeature } from "./features/subagent/index.ts";
import { registerToolCallsFeature } from "./features/tool-calls/index.ts";
import {
	getActivePromptChipRegistry,
	reconstructTurnPromptText,
	registerPromptChipsFeature,
} from "./features/prompt-chips/index.ts";
import { registerPromptSuggestionFeature } from "./features/prompt-suggestion/index.ts";
import { registerQuotesFeature } from "./features/quotes/index.ts";
import {
	dispatchLocalShortcut,
	isSlotOwnedByPiUi,
	registerSlotArbitrationFeature,
} from "./features/slot-arbitration/index.ts";
import { registerTranscriptFeature } from "./features/transcript/index.ts";
import { mountFullscreenViewport } from "./shared/fullscreen-layout.ts";
import { installHostMargins } from "./shared/host-margins.ts";
import { acquireHostRuntime, disposeActiveHostRuntime, getActiveHostRuntime } from "./shared/host-runtime.ts";
import { getFocusedHostComponent } from "./shared/host-tui-tree.ts";
import { dismissTransientHoverPopupsOnEscape } from "./shared/hover-popup.ts";
import { t } from "./shared/i18n.ts";
import { installKeyboardLayoutSupport, matchesLayoutChord } from "./shared/keyboard-layout.ts";
import { hasBlockingModalOverlay } from "./shared/modal-card.ts";
import {
	getPiUiConfigVersion,
	getPiUiRenderPassId,
	loadPiUiUserConfig,
	syncThinkingCycleKeybinding,
	updatePiUiUserConfig,
} from "./shared/pi-ui-config.ts";
import { getSessionWorkflow } from "./shared/session-workflow.ts";
import {
	registerSessionActions,
	requestRender,
	resetSessionActionBus,
} from "./shared/ui-action-bridge.ts";
import {
	createTurnSession,
	setActiveTurnSession,
	type TurnSession,
} from "./shared/turn-session.ts";
import { createTurnViewport } from "./shared/turn-viewport.ts";

function registerUnifiedConfigCommands(pi: ExtensionAPI): void {
	const toggleChoices = ["on", "off", "status"] as const;
	pi.registerCommand("shortcuts-bar", {
		description: t("shortcutsBar.command"),
		getArgumentCompletions: (prefix) => {
			const typed = prefix.trimStart().toLowerCase();
			const items = toggleChoices
				.filter((choice) => choice.startsWith(typed) && choice !== typed.trimEnd())
				.map((choice) => ({ value: choice, label: choice }));
			return items.length > 0 ? items : null;
		},
		handler: async (args, ctx) => {
			const arg = args.trim().toLowerCase();
			if (arg === "status") {
				const current = loadPiUiUserConfig().showShortcutsBar;
				ctx.ui.notify(
					t("shortcutsBar.status", { state: current ? t("state.on") : t("state.off") }),
					"info",
				);
				return;
			}
			if (arg !== "" && arg !== "on" && arg !== "off") {
				ctx.ui.notify(t("shortcutsBar.usage"), "warning");
				return;
			}
			const current = loadPiUiUserConfig().showShortcutsBar;
			const next = arg === "on" ? true : arg === "off" ? false : !current;
			const updated = updatePiUiUserConfig({ showShortcutsBar: next });
			syncShortcutsBar();
			requestRender();
			ctx.ui.notify(
				t("shortcutsBar.toggled", {
					state: updated.showShortcutsBar ? t("state.on") : t("state.off"),
				}),
				"info",
			);
		},
	});
}

function registerCoreFlagsAndShortcuts(
	pi: ExtensionAPI,
	getActiveStickyBar: () => StickyPromptBar | undefined,
): void {
	pi.registerFlag("plan", {
		description: t("sessionMode.flag.plan"),
		type: "boolean",
		default: false,
	});

	pi.registerShortcut("shift+tab", {
		description: t("sessionMode.shortcut.cycle"),
		handler: async (ctx) => cycleSessionMode(pi, ctx),
	});

	pi.registerShortcut("ctrl+l", {
		description: t("composer.popover.modelTitle"),
		handler: async (ctx) => openComposerPopover(pi, ctx, "model"),
	});
	pi.registerShortcut("alt+t", {
		description: t("composer.popover.thinkingTitle"),
		handler: async (ctx) => openComposerPopover(pi, ctx, "thinking"),
	});
	pi.registerShortcut("alt+m", {
		description: t("sessionMode.shortcut.cycle"),
		handler: async (ctx) => openComposerPopover(pi, ctx, "mode"),
	});

	pi.registerShortcut("ctrl+alt+p", {
		description: t("sessionMode.shortcut.planApproval"),
		handler: async (ctx) => {
			const wf = getSessionWorkflow();
			if (wf.hasPlan()) await showPlanApproval(pi, ctx);
			else setSessionMode(pi, ctx, wf.mode === "plan" ? "always-approve" : "plan");
		},
	});

	pi.registerShortcut("alt+s", {
		description: t("sticky.shortcut.expand"),
		handler: async () => {
			const stickyBar = getActiveStickyBar();
			if (stickyBar?.config.enabled && stickyBar.getActivePrompt()) stickyBar.toggleExpanded();
		},
	});
}

const ORDERED_FEATURE_REGISTRARS: ReadonlyArray<(api: ExtensionAPI) => void> = [
	registerTranscriptFeature,
	registerComposerWorkingAnimation,
	registerPromptChipsFeature,
	registerQuotesFeature,
	registerToolCallsFeature,
	registerAskUserFeature,
	registerPlanApprovalFeature,
	registerCommandPaletteFeature,
	registerContextInspectorFeature,
	registerUnifiedConfigCommands,
	registerPromptSuggestionFeature,
];

function mountFullscreenViewportSlots(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	hostRuntime: Awaited<ReturnType<typeof acquireHostRuntime>>,
	turnSession: TurnSession,
	onActiveStickyBarChange: (bar: StickyPromptBar | undefined) => void,
): (() => void) | undefined {
	return mountFullscreenViewport(hostRuntime, (shell) => {
		const turnViewport = createTurnViewport({
			session: turnSession,
			scroll: shell.scroll,
			getViewportWidth: () => shell.tui.terminal?.columns ?? 80,
			requestRender: () => shell.requestRender(),
		});

		const stickyBar = new StickyPromptBar(shell, turnViewport, getStickyConfig());
		onActiveStickyBarChange(stickyBar);

		const origStickyDispose = stickyBar.dispose.bind(stickyBar);
		stickyBar.dispose = () => {
			onActiveStickyBarChange(undefined);
			origStickyDispose();
		};

		const pinnedHeader = createPinnedSessionHeaderSlot(pi, ctx);
		const outlineRail = createOutlineRailSlot(ctx, shell, turnViewport);

		return {
			pinnedHeader,
			topSlot: stickyBar,
			rightRail: outlineRail,
		};
	});
}

export default function conartiPiUi(pi: ExtensionAPI): void {
	/* Устанавливаем динамический арбитраж слотов и захват headless-расширений Subagent до остальных подсистем */
	registerSlotArbitrationFeature(pi);
	registerSubagentFeature(pi);

	/* Синхронизируем app.thinking.cycle -> alt+t до чтения keybindings.json в InteractiveMode */
	syncThinkingCycleKeybinding();
	installKeyboardLayoutSupport(pi, (data) => {
		const tui = getActiveHostRuntime()?.tui;
		if (!tui || !(getFocusedHostComponent(tui) instanceof Editor) || hasBlockingModalOverlay(tui) || isKeyRelease(data)) return false;
		for (const chord of ["ctrl+l", "alt+t"] as const) {
			if (!matchesLayoutChord(data, chord)) continue;
			void dispatchLocalShortcut(chord);
			return true;
		}
		return false;
	});

	/* 0. Получаем общий Host Runtime один раз при session_start до подписки фич */
	let unsubscribeHoverEscape: (() => void) | undefined;
	pi.on("session_start", async (_event, ctx) => {
		unsubscribeHoverEscape?.();
		unsubscribeHoverEscape = undefined;
		const synced = syncThinkingCycleKeybinding();
		const runtime = await acquireHostRuntime(ctx);
		if (synced) runtime?.keybindings?.reload?.();
		if (ctx.mode === "tui" && ctx.hasUI) {
			unsubscribeHoverEscape = ctx.ui.onTerminalInput(dismissTransientHoverPopupsOnEscape);
		}
	});

	/* 1–5. Регистрация UI-подсистем в фиксированном порядке */
	installHostMargins({ isComposerSlotOwned: () => isSlotOwnedByPiUi("editor") });
	for (const registerFeature of ORDERED_FEATURE_REGISTRARS) {
		registerFeature(pi);
	}

	/* 6. Оболочка fullscreen viewport: StickyPromptBar (сверху) и OutlineRail (справа) */
	let activeTurnSession: TurnSession | undefined;
	let activeStickyBar: StickyPromptBar | undefined;
	let disposeShell: (() => void) | undefined;
	let unsubscribeStickyKey: (() => void) | undefined;

	registerCoreFlagsAndShortcuts(pi, () => activeStickyBar);
	registerStickyPromptCommands(pi, () => activeStickyBar);
	registerOutlineCommands(pi, () => requestRender());

	const refreshViewport = () => requestRender();
	const resetViewport = () => {
		activeTurnSession?.clearPendingUserMessage();
		activeTurnSession?.invalidate();
		activeStickyBar?.reset();
		refreshViewport();
	};

	pi.on("message_start", (event) => {
		activeTurnSession?.recordPendingUserMessage(event.message);
		refreshViewport();
	});
	pi.on("message_update", refreshViewport);
	pi.on("message_end", (event) => {
		if (event.message.role === "user") {
			activeTurnSession?.clearPendingUserMessage();
		}
		refreshViewport();
	});
	pi.on("agent_end", refreshViewport);
	pi.on("session_tree", resetViewport);
	pi.on("session_compact", resetViewport);

	pi.on("session_start", async (event, ctx) => {
		unsubscribeStickyKey?.();
		unsubscribeStickyKey = undefined;
		disposeShell?.();
		disposeShell = undefined;
		activeStickyBar = undefined;
		activeTurnSession?.dispose();
		activeTurnSession = createTurnSession({
			getBranch: () => ctx.sessionManager.getBranch(),
			getChatRoot: () => getActiveHostRuntime()?.chatContainer,
			reconstructPrompt: reconstructTurnPromptText,
			getReconstructVersion: () => getActivePromptChipRegistry().version,
			getTimestampFormat: () => loadPiUiUserConfig().timestamps,
			getConfigVersion: getPiUiConfigVersion,
			getRenderPassId: getPiUiRenderPassId,
			cwd: ctx.cwd,
		});
		setActiveTurnSession(activeTurnSession);

		const wf = getSessionWorkflow();
		const entries = ctx.sessionManager.getEntries?.() ?? [];
		const { restored } = wf.restore(entries, pi.getFlag("plan") === true);

		applyModeTools(pi, wf.mode, {
			inferMissingOnPlanRestore: restored || event.reason === "reload",
		});
		if (!restored && wf.mode === "plan" && (wf.withheldWriteTools?.length ?? 0) > 0) {
			wf.persist(pi);
		}
		registerSessionActions({
			syncShortcutsBar,
			openModePopover: (api, context) => openComposerPopover(api, context, "mode"),
			openCommandPalette: (api, context) => showCommandPalette(api, context),
		});
		mountSessionHeader(pi, ctx);
		mountComposer(pi, ctx);
		mountShortcutsBar(pi, ctx);
		updatePlanWidget(pi, ctx);

		const hostRuntime = await acquireHostRuntime(ctx);
		if (ctx.mode === "tui" && ctx.hasUI) unsubscribeStickyKey = bindStickyExpandKey(ctx);
		disposeShell = mountFullscreenViewportSlots(pi, ctx, hostRuntime, activeTurnSession, (bar) => {
			if (bar || activeStickyBar) activeStickyBar = bar;
		});
	});

	pi.on("session_shutdown", () => {
		unsubscribeHoverEscape?.();
		unsubscribeHoverEscape = undefined;
		activeTurnSession?.dispose();
		activeTurnSession = undefined;
		setActiveTurnSession(undefined);
		closeActiveComposerPopover();
		resetMidTurnQueueUi();
		disposeShortcutsBar();
		getSessionWorkflow().endAgentTurn();
		unsubscribeStickyKey?.();
		unsubscribeStickyKey = undefined;
		disposeShell?.();
		disposeShell = undefined;
		activeStickyBar = undefined;
		getActiveComposerEditor()?.dispose();
		setActiveComposerEditor(undefined);
		disposeActiveHostRuntime();
		resetSessionActionBus();
	});
}
