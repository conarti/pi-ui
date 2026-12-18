import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { t } from "../../shared/i18n.ts";
import { loadPiUiUserConfig, updatePiUiUserConfig } from "../../shared/pi-ui-config.ts";
import { readSessionBranchSnapshot } from "../../shared/turn-session.ts";
import { requestRender } from "../../shared/ui-action-bridge.ts";
import { withConartiInternalRegistration } from "../slot-arbitration/index.ts";
import { showContextInspector } from "./inspector-modal.ts";
import {
	classifyIntermediateMetricsNode,
	registerResponseMetricsRenderers,
} from "./metrics-row.ts";
import { createResponseMetricsRecorder } from "./step-recorder.ts";
import {
	METRICS_ENTRY_TYPE,
	type ResponseMetricsData,
} from "./telemetry.ts";

export {
	classifyIntermediateMetricsNode,
	showContextInspector,
};

function completeMetricsSubcommand(prefix: string): Array<{ value: string; label: string }> | null {
	const typed = prefix.trimStart().toLowerCase();
	const choices = ["on", "off", "toggle"];
	const items = choices
		.filter((choice) => choice.startsWith(typed) && choice !== typed.trimEnd())
		.map((choice) => ({ value: choice, label: choice }));
	return items.length > 0 ? items : null;
}

async function handleMetricsCommand(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	args: string,
): Promise<void> {
	const trimmed = args.trim().toLowerCase();
	if (trimmed === "on" || trimmed === "true") {
		updatePiUiUserConfig({ responseMetrics: true });
		requestRender();
		ctx.ui.notify(t("metrics.enabledNotify"), "info");
		return;
	}
	if (trimmed === "off" || trimmed === "false") {
		updatePiUiUserConfig({ responseMetrics: false });
		requestRender();
		ctx.ui.notify(t("metrics.disabledNotify"), "info");
		return;
	}
	if (trimmed === "toggle") {
		const next = !loadPiUiUserConfig().responseMetrics;
		updatePiUiUserConfig({ responseMetrics: next });
		requestRender();
		ctx.ui.notify(next ? t("metrics.enabledNotify") : t("metrics.disabledNotify"), "info");
		return;
	}
	if (trimmed !== "") {
		ctx.ui.notify(t("metrics.usageNotify"), "warning");
		return;
	}
	await showContextInspector(pi, ctx, "usage");
}

export function registerContextInspectorFeature(pi: ExtensionAPI): void {
	let activeCtx: ExtensionContext | undefined;
	let tuiActive = false;
	const recorder = createResponseMetricsRecorder();

	withConartiInternalRegistration(() => {
		registerResponseMetricsRenderers(pi, {
			onOpenSessionUsage: () => {
				if (activeCtx) {
					void showContextInspector(pi, activeCtx, "usage");
				}
			},
			getActiveBranch: () =>
				activeCtx ? readSessionBranchSnapshot(activeCtx.sessionManager) : undefined,
		});

		pi.on("session_start", (_event, ctx) => {
			activeCtx = ctx;
			tuiActive = ctx.mode === "tui";
			recorder.reset();
		});

		pi.on("agent_start", (_event, ctx) => {
			activeCtx = ctx;
			recorder.onAgentStart();
		});

		pi.on("turn_start", (_event, ctx) => {
			activeCtx = ctx;
			const thinkingLevel =
				typeof pi.getThinkingLevel === "function" ? pi.getThinkingLevel() : undefined;
			recorder.onTurnStart(thinkingLevel);
		});

		pi.on("message_start", (event) => {
			if (tuiActive) recorder.onMessageStart(event.message);
		});

		pi.on("message_update", (event) => {
			if (tuiActive) recorder.onMessageUpdate(event.message, event.assistantMessageEvent);
		});

		pi.on("tool_execution_start", () => {
			if (tuiActive) recorder.onToolExecutionStart();
		});

		pi.on("tool_execution_end", () => {
			if (tuiActive) recorder.onToolExecutionEnd();
		});

		pi.on("message_end", (event, ctx) => {
			if (tuiActive) {
				recorder.onMessageEnd(event.message, () => readSessionBranchSnapshot(ctx.sessionManager));
			}
		});

		pi.on("turn_end", (event) => {
			const entry = tuiActive ? recorder.onTurnEnd(event.message) : undefined;
			if (entry) {
				pi.appendEntry<ResponseMetricsData>(METRICS_ENTRY_TYPE, entry);
			} else {
				recorder.onTurnEnd(undefined);
			}
		});

		pi.on("agent_end", () => {
			recorder.reset();
		});

		pi.on("session_shutdown", () => {
			tuiActive = false;
			activeCtx = undefined;
			recorder.reset();
		});

		pi.registerCommand("context", {
			description: t("context.command"),
			handler: async (_args, ctx) => {
				activeCtx = ctx;
				await showContextInspector(pi, ctx, "context");
			},
		});

		pi.registerCommand("stats", {
			description: t("context.statsCommand"),
			handler: async (_args, ctx) => {
				activeCtx = ctx;
				await showContextInspector(pi, ctx, "usage");
			},
		});

		pi.registerCommand("metrics", {
			description: t("context.metricsCommand"),
			getArgumentCompletions: completeMetricsSubcommand,
			handler: async (args, ctx) => {
				activeCtx = ctx;
				await handleMetricsCommand(pi, ctx, args);
			},
		});
	});
}
