import {
	ToolExecutionComponent,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { TuiMouseEvent } from "@earendil-works/pi-tui";
import { acquireHostRuntime, getActiveHostRuntime, type HostRuntimeHandle } from "../../shared/host-runtime.ts";
import { hookMethod } from "../../shared/runtime-hooks.ts";
import { readSessionBranchSnapshot } from "../../shared/turn-session.ts";
import { createSilentSessionChrome, type SessionChromePolicy } from "../silent-mode/index.ts";
import {
	notifyLiveToolDensityChange,
	registerCompactToolsCommand,
	registerDensityCommand,
	setLiveToolDensityListener,
	setSessionStyleOverride,
} from "./command.ts";
import {
	canSwitchConfigLive,
	loadEffectiveConfig,
	rememberDirectoryTrust,
	wasDirectoryTrusted,
} from "./config.ts";
import { clearRowResolver, installToolRowPatch, setRowResolver, type RowRenderers, type ToolRow } from "./custom.ts";
import { ToolGroupController } from "./grouping.ts";
import { NestedCallSummaries } from "./nested.ts";
import { createToolRowRendererCoordinator } from "./row-renderer.ts";
import { ToolRuntime } from "./runtime.ts";
import { attemptUI, createTranscriptRenderer, type UIFailure } from "./transcript.ts";
import type { AnyToolDefinition, CompactToolsConfig } from "./types.ts";

export { notifyLiveToolDensityChange };

const runtime = new ToolRuntime();
const nestedSummaries = new NestedCallSummaries();

type RendererAPI = ExtensionAPI & {
	registerToolRenderer?: (
		resolver: (
			name: string,
			next: () => AnyToolDefinition | undefined,
		) => AnyToolDefinition | undefined,
	) => void;
};

function toChromePolicy(config: CompactToolsConfig): SessionChromePolicy {
	return {
		mode: config.mode,
		thinking: config.thinking,
		working: config.working,
	};
}

function noteCalls(message: unknown): void {
	const content =
		(message as { role?: string; content?: unknown }).role === "assistant"
			? (message as { content?: unknown }).content
			: undefined;
	if (!Array.isArray(content)) return;
	for (const block of content) {
		if (block?.type === "toolCall" && typeof block.id === "string") {
			runtime.noteCall(block.id);
		}
	}
}

function madeByTool(event: object): boolean {
	return typeof (event as { parentToolCallId?: unknown }).parentToolCallId === "string";
}

function reportFailures(ctx: ExtensionContext | undefined, failures: readonly UIFailure[]): void {
	if (!ctx || failures.length === 0) return;
	const operations = [...new Set(failures.map((failure) => failure.operation))].join(", ");
	const message = `Compact tools: UI refresh/cleanup failed (${operations}). The selected style is saved; affected UI may need /reload.`;
	try {
		ctx.ui.notify(message, "warning");
	} catch (error) {
		console.warn(message, "UI notification also failed:", error);
	}
}

function installPendingCallClickHook(isReadyAndDensity: () => boolean): void {
	hookMethod(
		ToolExecutionComponent.prototype,
		"handleMouse",
		"density.pendingCallClick",
		(self, args, original) => {
			const event = args[0] as TuiMouseEvent;
			if (
				isReadyAndDensity() &&
				!self.result &&
				self.getRenderShell() === "self" &&
				event.y === 1 &&
				event.type === "click" &&
				event.button === "left"
			) {
				self.setExpanded(!self.expanded);
				return { handled: true, render: true };
			}
			return original.apply(self, args);
		},
	);
}

function bindToolExecutionEvents(
	pi: ExtensionAPI,
	getSessionContext: () => ExtensionContext | undefined,
): void {
	pi.on("session_tree", (_event, ctx) => {
		const branch = ctx.sessionManager ? readSessionBranchSnapshot(ctx.sessionManager) : undefined;
		if (Array.isArray(branch) && branch.length > 0) nestedSummaries.restoreBranch(branch);
		runtime.repaint();
	});

	pi.on("agent_start", () => runtime.setBusy(true));
	pi.on("agent_end", () => runtime.setBusy(false));
	pi.on("agent_settled", () => runtime.setBusy(false));
	pi.on("message_update", (event) => noteCalls(event.message));
	pi.on("message_end", (event) => {
		if (nestedSummaries.restore(event.message)) runtime.repaint();
	});

	pi.on("tool_execution_start", (event, ctx) => {
		if (madeByTool(event)) {
			nestedSummaries.note(event, false);
			return;
		}
		if (event.toolName === "write") {
			runtime.captureWriteBaseline(
				event.toolCallId,
				(event as { args?: unknown }).args,
				ctx?.cwd ?? getSessionContext()?.cwd ?? getActiveHostRuntime()?.ctx.cwd,
			);
		}
		nestedSummaries.begin(event.toolCallId, event.toolName);
		runtime.noteCall(event.toolCallId);
		runtime.noteExecutionStart(event.toolCallId);
	});

	pi.on("tool_execution_end", (event) => {
		if (madeByTool(event)) {
			if (nestedSummaries.note(event, true)) runtime.repaint();
			return;
		}
		nestedSummaries.finish(event.toolCallId);
		runtime.noteExecutionEnd(event.toolCallId, (event as { durationMs?: number }).durationMs);
	});
}

interface SessionUiBridgeOptions {
	readonly pi: ExtensionAPI;
	readonly getSessionContext: () => ExtensionContext | undefined;
	readonly isSessionReady: () => boolean;
}

function createToolCallsUiBridge(options: SessionUiBridgeOptions) {
	const { pi, getSessionContext, isSessionReady } = options;
	let registeredConfiguration: string | undefined;
	let registeredConfigJson: string | undefined;
	let legacyResolver: ((row: ToolRow) => RowRenderers | undefined) | undefined;

	const sessionChrome = createSilentSessionChrome(
		pi,
		() => runtime.config.style !== "off" && runtime.config.thinking,
	);
	const groups = new ToolGroupController(runtime);
	const coordinator = createToolRowRendererCoordinator({
		runtime,
		nestedSummaries,
		getSessionContext,
		isSessionReady,
	});
	coordinator.resetSlots();

	const rendererAPI = pi as RendererAPI;
	const publicRendering = typeof rendererAPI.registerToolRenderer === "function";
	const customRowsAvailable = publicRendering || installToolRowPatch();
	const transcript = createTranscriptRenderer({
		runtime,
		publicRendering,
		resolve: coordinator.resolveCustomRow,
		definition: coordinator.publicRowDefinition,
		unwrap: coordinator.unwrapPublicBase,
		isRowCurrent: coordinator.isPublicRowCurrent,
	});

	const invalidateRowDecisions = (failures: UIFailure[]) => {
		if (!publicRendering) {
			legacyResolver = (row) => coordinator.resolveCustomRow(row);
			setRowResolver(legacyResolver);
		}
		transcript.refresh(failures);
	};

	if (publicRendering) {
		installPendingCallClickHook(() => isSessionReady() && runtime.config.style === "density");
		setRowResolver(undefined);
		rendererAPI.registerToolRenderer!((name, next) =>
			coordinator.publicRowDefinition(name, next()),
		);
	} else {
		invalidateRowDecisions([]);
	}

	const configure = (cwd?: string, projectTrusted = false, failures: UIFailure[] = []) => {
		const resolvedCwd = cwd ?? process.cwd();
		const config = loadEffectiveConfig(resolvedCwd, projectTrusted);
		const signature = JSON.stringify([resolvedCwd, config]);
		if (signature === registeredConfiguration) return;
		const nextConfigJson = JSON.stringify(config);
		const configChanged = nextConfigJson !== registeredConfigJson;
		registeredConfiguration = signature;
		registeredConfigJson = nextConfigJson;
		if (!configChanged) return;
		runtime.configure(config);
		invalidateRowDecisions(failures);
	};

	const enableUI = (
		ctx: ExtensionContext,
		bindOpts: { reload: boolean; resume: boolean; host?: HostRuntimeHandle },
		failures: UIFailure[],
	) => {
		const resolvedHost = bindOpts.host ?? getActiveHostRuntime();
		sessionChrome.bind(
			ctx,
			toChromePolicy(runtime.config),
			{ reload: bindOpts.reload, resume: bindOpts.resume, host: resolvedHost },
			failures,
		);
		attemptUI(failures, "groups bind", () => groups.bind(ctx, resolvedHost));
		transcript.bind(ctx, failures, resolvedHost);
	};

	const detachUI = (
		detachOpts: { preservePhase?: boolean; restoreNative?: boolean; clearTimings?: boolean },
		failures: UIFailure[],
	) => {
		sessionChrome.dispose(
			{ preservePhase: detachOpts.preservePhase, restoreNative: detachOpts.restoreNative },
			failures,
		);
		attemptUI(failures, "groups cleanup", () => groups.dispose());
		attemptUI(failures, "animation cleanup", () => runtime.reset(detachOpts.clearTimings === true));
		attemptUI(failures, "renderer cleanup", () => transcript.detach());
	};

	const handleLiveSwitch = (cwd: string, trusted: boolean, ctx: ExtensionContext): boolean => {
		const failures: UIFailure[] = [];
		const wasOff = runtime.config.style === "off";
		const previousPolicy = toChromePolicy(runtime.config);
		const nextConfig = loadEffectiveConfig(cwd, trusted);
		if (!canSwitchConfigLive(nextConfig, runtime.config)) return false;
		runtime.configure(nextConfig);
		registeredConfiguration = JSON.stringify([cwd, nextConfig]);
		registeredConfigJson = JSON.stringify(nextConfig);
		invalidateRowDecisions(failures);

		const uiContext = getSessionContext() ?? ctx;
		if (uiContext.mode === "tui") {
			if (runtime.config.style === "off") {
				detachUI({ preservePhase: true, restoreNative: true }, failures);
				if (wasOff) sessionChrome.restoreNativeThinking(uiContext, failures);
			} else if (wasOff) {
				enableUI(uiContext, { reload: true, resume: true }, failures);
			} else {
				sessionChrome.syncLivePolicy(uiContext, previousPolicy, toChromePolicy(runtime.config), failures);
			}
		}
		reportFailures(uiContext, failures);
		return true;
	};

	return {
		customRowsAvailable,
		configure,
		enableUI,
		detachUI,
		handleLiveSwitch,
		reconcileOnce: transcript.reconcileOnce,
		clearLegacyResolver: () => {
			if (legacyResolver) clearRowResolver(legacyResolver);
		},
	};
}

/**
 * Регистрирует рендереры карточек вызовов инструментов, группировку `Tool Density`,
 * команды `/density` и `/compact-tools`, а также координацию с `Silent Mode`.
 */
export function registerToolCallsFeature(pi: ExtensionAPI): void {
	let sessionReady = false;
	let customRowsWarned = false;
	let sessionContext: ExtensionContext | undefined;

	const bridge = createToolCallsUiBridge({
		pi,
		getSessionContext: () => sessionContext,
		isSessionReady: () => sessionReady,
	});

	registerDensityCommand(pi, () => runtime.config, bridge.handleLiveSwitch);
	registerCompactToolsCommand(pi, () => runtime.config, bridge.handleLiveSwitch);
	setLiveToolDensityListener((preset) => {
		setSessionStyleOverride({ style: "density", density: preset });
		const activeCtx = sessionContext ?? getActiveHostRuntime()?.ctx;
		if (activeCtx) bridge.handleLiveSwitch(activeCtx.cwd, activeCtx.isProjectTrusted(), activeCtx);
	});

	const startupCwd = process.cwd();
	bridge.configure(startupCwd, wasDirectoryTrusted(startupCwd));

	pi.on("session_start", async (event, ctx) => {
		const failures: UIFailure[] = [];
		bridge.detachUI({ restoreNative: true }, failures);
		sessionContext = ctx;
		if (event.reason !== "reload") {
			setSessionStyleOverride(undefined);
			runtime.clearTimings();
			nestedSummaries.clear();
		}
		const branch = ctx.sessionManager ? readSessionBranchSnapshot(ctx.sessionManager) : undefined;
		if (Array.isArray(branch) && branch.length > 0) nestedSummaries.restoreBranch(branch);
		if (typeof ctx.isIdle === "function") runtime.setBusy(!ctx.isIdle());

		const trusted = ctx.isProjectTrusted();
		rememberDirectoryTrust(ctx.cwd, trusted);
		bridge.configure(ctx.cwd, trusted, failures);
		sessionReady = true;

		const host =
			ctx.mode === "tui" ? (getActiveHostRuntime() ?? (await acquireHostRuntime(ctx))) : undefined;
		if (ctx.mode === "tui" && runtime.config.style !== "off") {
			bridge.enableUI(ctx, { reload: event.reason === "reload", resume: false, host }, failures);
			if (
				(runtime.config.custom_tools.enabled || runtime.config.tools.length > 0) &&
				!bridge.customRowsAvailable &&
				!customRowsWarned
			) {
				customRowsWarned = true;
				ctx.ui.notify("Compact tool rendering is unavailable in this version of Pi", "warning");
			}
		} else if (ctx.mode === "tui") {
			bridge.reconcileOnce(ctx, failures, host);
		}
		reportFailures(ctx, failures);
	});

	bindToolExecutionEvents(pi, () => sessionContext);

	pi.on("session_shutdown", (event) => {
		const failures: UIFailure[] = [];
		bridge.detachUI({ clearTimings: event.reason !== "reload" }, failures);
		reportFailures(sessionContext, failures);
		sessionContext = undefined;
		setLiveToolDensityListener(undefined);
		if (event.reason !== "reload") {
			setSessionStyleOverride(undefined);
			nestedSummaries.clear();
		}
		bridge.clearLegacyResolver();
	});
}
