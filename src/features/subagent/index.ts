import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { t } from "../../shared/i18n.ts";
import { getSessionWorkflow } from "../../shared/session-workflow.ts";
import {
	normalizeSubagentToolInput,
	type SubagentDetails,
	type SubagentTaskInput,
} from "./batch.ts";
import { runSubagentBatch, type BatchTaskEntry } from "./batch-runner.ts";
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
	type SubagentProfile,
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

const TASK_PROMPT_DESCRIPTION = "Self-contained task prompt for the delegated Subagent.";

const subagentOptionalTaskFields = {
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
};

const subagentTaskItemSchema = Type.Object({
	task: Type.String({ description: TASK_PROMPT_DESCRIPTION }),
	...subagentOptionalTaskFields,
});

const subagentParameters = Type.Object({
	task: Type.Optional(Type.String({ description: TASK_PROMPT_DESCRIPTION })),
	...subagentOptionalTaskFields,
	tasks: Type.Optional(
		Type.Array(subagentTaskItemSchema, {
			description:
				"Optional parallel batch of 1..8 independent Subagent tasks (max concurrency 4).",
		}),
	),
});

interface SubagentPrepareEnv {
	readonly sessionCwd: string;
	readonly profiles: readonly SubagentProfile[];
	readonly availableModels: readonly SubagentModelCandidate[];
	readonly parentModel: SubagentModelCandidate | undefined;
	readonly parentThinking: string | undefined;
	readonly sessionPlanMode: boolean;
}

function tryPrepareSubagentTask(
	spec: SubagentTaskInput,
	env: SubagentPrepareEnv,
): BatchTaskEntry {
	const profileRes = resolveSubagentProfile(spec.agent, env.profiles);
	if (!profileRes.ok) {
		return {
			ok: false,
			spec,
			sessionCwd: env.sessionCwd,
			planMode: env.sessionPlanMode,
			error: profileRes.error,
		};
	}

	const cwdRes = resolveSubagentWorkingDir(env.sessionCwd, spec.cwd);
	if (!cwdRes.ok) {
		return {
			ok: false,
			spec,
			sessionCwd: env.sessionCwd,
			planMode: env.sessionPlanMode,
			error: cwdRes.error,
		};
	}

	const modelRes = resolveSubagentModelAndThinking({
		callModel: spec.model,
		callThinking: spec.thinking,
		profileModel: profileRes.profile?.model,
		profileThinking: profileRes.profile?.thinking,
		parentModel: env.parentModel,
		parentThinking: env.parentThinking,
		availableModels: env.availableModels,
	});
	if (!modelRes.ok) {
		return {
			ok: false,
			spec,
			sessionCwd: env.sessionCwd,
			planMode: env.sessionPlanMode,
			error: modelRes.error,
		};
	}

	const planMode = env.sessionPlanMode || profileRes.profile?.permissionMode === "plan";
	const capabilityExtensions = getCapturedCapabilityExtensionSpecs({
		disableMcp: profileRes.profile?.disableMcp,
	});

	return {
		ok: true,
		task: {
			task: spec.task,
			agent: profileRes.profile?.name,
			roleLabel: profileRes.roleLabel,
			profile: profileRes.profile,
			cwd: cwdRes.cwd,
			capabilityExtensions,
			modelSpec: modelRes.modelSpec,
			modelDisplay: modelRes.modelDisplay,
			thinking: modelRes.thinking,
			planMode,
		},
	};
}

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
	pi.registerTool<typeof subagentParameters, SubagentDetails | undefined>({
		name: "subagent",
		label: t("subagent.label"),
		description:
			"Delegate a self-contained task (or a parallel batch of 1..8 independent tasks, max concurrency 4) to isolated Subagents with clean context windows, optional Agent Profiles (e.g. read-only explorer), and optional per-call model/thinking overrides.",
		promptSnippet:
			"Delegate a self-contained task or parallel tasks[] batch (1..8, max concurrency 4) to isolated Subagents (optional agent profile, model, thinking, cwd)",
		promptGuidelines: [
			'Use agent: "explorer" for fast read-only codebase reconnaissance; omit agent for general-purpose execution.',
			'Override model and thinking per call (for example model: "hydrogen", model: "neon:high", or model: "provider/id") when a subtask benefits from a different model.',
			"Use tasks[] (1..8 independent tasks, max concurrency 4) to run parallel research or isolated checks in a single call.",
		],
		parameters: subagentParameters,
		exposure: "model-only",
		renderShell: "self",
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const normalized = normalizeSubagentToolInput(params);
			if (!normalized.ok) {
				throw new Error(normalized.error);
			}

			const prepareEnv: SubagentPrepareEnv = {
				sessionCwd: ctx.cwd,
				profiles: discoverSubagentProfiles(ctx.cwd, ctx.isProjectTrusted()),
				availableModels: ctx.modelRegistry.getAvailable().map(toModelCandidate),
				parentModel: ctx.model ? toModelCandidate(ctx.model) : undefined,
				parentThinking: ctx.thinkingLevel ?? pi.getThinkingLevel?.(),
				sessionPlanMode: getSessionWorkflow().mode === "plan",
			};

			const controller = new AbortController();
			activeRuns.add(controller);
			const effectiveSignal = signal
				? AbortSignal.any([signal, controller.signal])
				: controller.signal;

			const emitProgress = (details: SubagentDetails, previewText?: string) => {
				onUpdate?.({
					content: [{ type: "text", text: previewText || t("subagent.running") }],
					details,
				});
			};

			try {
				let result;
				if (normalized.mode === "single") {
					const prepared = tryPrepareSubagentTask(normalized.task, prepareEnv);
					if (!prepared.ok) {
						throw new Error(prepared.error);
					}
					result = await runSingleSubagent({
						...prepared.task,
						signal: effectiveSignal,
						onUpdate: (details) => emitProgress(details, details.finalOutput),
					});
				} else {
					result = await runSubagentBatch({
						tasks: normalized.tasks.map((spec) => tryPrepareSubagentTask(spec, prepareEnv)),
						signal: effectiveSignal,
						onUpdate: (details) => emitProgress(details),
					});
				}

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
