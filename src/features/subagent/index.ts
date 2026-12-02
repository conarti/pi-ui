import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { t } from "../../shared/i18n.ts";
import { getSessionWorkflow } from "../../shared/session-workflow.ts";
import {
	getCapturedCapabilityExtensionSpecs,
	installSubagentCapabilityCapture,
} from "./capability-capture.ts";
import {
	createSubagentCallComponent,
	createSubagentResultComponent,
	type SubagentCardState,
} from "./card.ts";
import {
	formatAvailableSubagentsSectionBody,
	isSubagentChildProcess,
	resolveSubagentModelAndThinking,
	resolveSubagentProfile,
	type SubagentModelCandidate,
	type SubagentRunDetails,
} from "./core.ts";
import {
	discoverSubagentProfiles,
	resolveSubagentWorkingDir,
	runSingleSubagent,
	setSubagentDiscoveryRoots,
	setSubagentProcessLauncher,
	type SubagentSpawnRequest,
} from "./runner.ts";

export {
	setSubagentDiscoveryRoots,
	setSubagentProcessLauncher,
	type SubagentSpawnRequest,
};

const subagentParameters = Type.Object({
	task: Type.String({
		description: "Self-contained task prompt for the delegated Subagent.",
	}),
	agent: Type.Optional(
		Type.String({
			description:
				'Optional Agent Profile name (e.g. "explorer" for fast read-only codebase reconnaissance). Omit for a clean-context general-purpose Subagent.',
		}),
	),
	model: Type.Optional(
		Type.String({
			description:
				'Optional model override ("provider/id", model ID, short alias such as "hydrogen"/"neon"/"carbon"/"astra"/"opus"/"sonnet"/"haiku", inline effort suffix such as "neon:high", or "inherit").',
		}),
	),
	thinking: Type.Optional(
		Type.String({
			description:
				'Optional thinking/effort override ("off", "minimal", "low", "medium", "high", "xhigh", "max", or "0".."4").',
		}),
	),
	cwd: Type.Optional(
		Type.String({
			description: "Optional working directory resolved relative to the current session cwd.",
		}),
	),
});

function toModelCandidate(model: {
	readonly provider: string;
	readonly id: string;
	readonly name?: string;
	readonly reasoning?: boolean;
}): SubagentModelCandidate {
	return {
		provider: model.provider,
		id: model.id,
		name: model.name,
		reasoning: model.reasoning,
	};
}

function registerSubagentTool(pi: ExtensionAPI, activeRuns: Set<AbortController>): void {
	pi.registerTool<typeof subagentParameters, SubagentRunDetails | undefined>({
		name: "subagent",
		label: t("subagent.label"),
		description:
			"Delegate a self-contained task to an isolated Subagent with a clean context window, optional Agent Profile (e.g. read-only explorer), and optional per-call model/thinking overrides.",
		promptSnippet:
			"Delegate a self-contained task to an isolated Subagent (optional agent profile, model, thinking, cwd)",
		promptGuidelines: [
			'Use agent: "explorer" for fast read-only codebase reconnaissance; omit agent for general-purpose execution.',
			'Override model and thinking per call (for example model: "hydrogen", model: "neon:high", or model: "provider/id") when a subtask benefits from a different model.',
		],
		parameters: subagentParameters,
		exposure: "model-only",
		renderShell: "self",
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const task = params.task.trim();
			if (!task) {
				throw new Error("Subagent task must be a non-empty string.");
			}

			const profiles = discoverSubagentProfiles(ctx.cwd, ctx.isProjectTrusted());
			const profileRes = resolveSubagentProfile(params.agent, profiles);
			if (!profileRes.ok) {
				throw new Error(profileRes.error);
			}

			const cwdRes = resolveSubagentWorkingDir(ctx.cwd, params.cwd);
			if (!cwdRes.ok) {
				throw new Error(cwdRes.error);
			}

			const availableModels = ctx.modelRegistry.getAvailable().map(toModelCandidate);
			const parentModel = ctx.model ? toModelCandidate(ctx.model) : undefined;
			const parentThinking = ctx.thinkingLevel ?? pi.getThinkingLevel?.();

			const modelRes = resolveSubagentModelAndThinking({
				callModel: params.model,
				callThinking: params.thinking,
				profileModel: profileRes.profile?.model,
				profileThinking: profileRes.profile?.thinking,
				parentModel,
				parentThinking,
				availableModels,
			});
			if (!modelRes.ok) {
				throw new Error(modelRes.error);
			}

			const planMode =
				getSessionWorkflow().mode === "plan" || profileRes.profile?.permissionMode === "plan";
			const capabilityExtensions = getCapturedCapabilityExtensionSpecs({
				disableMcp: profileRes.profile?.disableMcp,
			});

			const controller = new AbortController();
			activeRuns.add(controller);
			const effectiveSignal = signal
				? AbortSignal.any([signal, controller.signal])
				: controller.signal;

			try {
				const result = await runSingleSubagent({
					task,
					agent: profileRes.profile?.name,
					roleLabel: profileRes.roleLabel,
					profile: profileRes.profile,
					cwd: cwdRes.cwd,
					capabilityExtensions,
					modelSpec: modelRes.modelSpec,
					modelDisplay: modelRes.modelDisplay,
					thinking: modelRes.thinking,
					planMode,
					signal: effectiveSignal,
					onUpdate: (details) => {
						onUpdate?.({
							content: [{ type: "text", text: details.finalOutput || t("subagent.running") }],
							details,
						});
					},
				});

				return {
					content: [{ type: "text", text: result.text }],
					details: result.details,
					usage: result.usage,
					...(result.isError ? { isError: true } : {}),
				};
			} finally {
				activeRuns.delete(controller);
			}
		},
		renderCall(args, theme, ctx) {
			return createSubagentCallComponent(args, theme, ctx.state as SubagentCardState);
		},
		renderResult(result, options, theme, ctx) {
			const fallbackText = result.content
				.filter((item): item is { type: "text"; text: string } => item.type === "text")
				.map((item) => item.text)
				.join("\n");
			return createSubagentResultComponent(
				result.details,
				options,
				theme,
				ctx.state as SubagentCardState,
				{ fallbackText, isError: ctx.isError },
			);
		},
	});
}

/**
 * Регистрирует инструмент делегирования `subagent` в основной сессии
 * и подавляет его регистрацию в дочерних процессах (`PI_UI_SUBAGENT_DEPTH >= 1`).
 */
export function registerSubagentFeature(pi: ExtensionAPI): void {
	installSubagentCapabilityCapture();

	if (isSubagentChildProcess()) {
		return;
	}

	const activeRuns = new Set<AbortController>();

	pi.on("session_shutdown", () => {
		for (const controller of activeRuns) {
			controller.abort();
		}
		activeRuns.clear();
	});

	pi.on("before_agent_start", (event, ctx) => {
		if (!pi.getActiveTools().includes("subagent")) {
			delete event.systemPromptOptions.sections.available_subagents;
			return;
		}
		const profiles = discoverSubagentProfiles(ctx.cwd, ctx.isProjectTrusted());
		event.systemPromptOptions.sections.available_subagents =
			formatAvailableSubagentsSectionBody(profiles);
	});

	registerSubagentTool(pi, activeRuns);
}
