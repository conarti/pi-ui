import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { t } from "../../shared/i18n.ts";
import { getSessionWorkflow } from "../../shared/session-workflow.ts";
import {
	normalizeSubagentToolInput,
	type NormalizedSubagentToolInput,
	type SubagentDetails,
	type SubagentTaskInput,
} from "./batch.ts";
import {
	cancelBackgroundRunByModel,
	createInitialBatchBackgroundDetails,
	failBackgroundRunUnexpectedly,
	formatBackgroundLaunchText,
	getBackgroundListResult,
	getBackgroundStatusResult,
	launchBackgroundRunInRegistry,
	resetBackgroundRunsForSessionBoundary,
	settleBackgroundRunNaturally,
	SUBAGENT_NOTIFICATION_CUSTOM_TYPE,
	syncBackgroundRegistrySession,
	updateBackgroundRunProgress,
	type SubagentWakeupSender,
} from "./background.ts";
import {
	createInitialTaskRunDetails,
	createPendingBatchItem,
	runSubagentBatch,
	type BatchTaskEntry,
	type PreparedSubagentTask,
} from "./batch-runner.ts";
import {
	getCapturedCapabilityExtensionSpecs,
	installSubagentCapabilityCapture,
} from "./capability-capture.ts";
import {
	createSubagentCallComponent,
	createSubagentNotificationComponent,
	createSubagentResultComponent,
	type SubagentCardState,
} from "./card.ts";
import {
	formatAvailableSubagentsSectionBody,
	isSubagentChildProcess,
	resolveSubagentModelAndThinking,
	resolveSubagentProfile,
	type SubagentExecutionOutcome,
	type SubagentModelCandidate,
	type SubagentProfile,
} from "./core.ts";
import {
	createSubagentOutputSink,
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
	SUBAGENT_NOTIFICATION_CUSTOM_TYPE,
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
	run_in_background: Type.Optional(
		Type.Boolean({
			description:
				'Set true to launch the Subagent (or tasks[] batch) detached in the background (max 4 concurrent background runs) and return immediately with { runId, status: "running", outputPath }; end the current Turn when no foreground work remains to await the automatic followUp wakeup (recommended for carbon/opus high..xhigh reasoning and multi-agent review batches). Profiles marked [background] (and tasks[] batches containing one) default to detached execution; set false to force synchronous execution. Never poll status in a loop.',
		}),
	),
	action: Type.Optional(
		Type.Union(
			[
				Type.Literal("run"),
				Type.Literal("status"),
				Type.Literal("cancel"),
				Type.Literal("list"),
			],
			{
				description:
					'Operation mode: "run" (default) launches a Subagent or batch; "status" inspects a background runId; "cancel" aborts a background runId; "list" lists all background runs in the current session.',
			},
		),
	),
	runId: Type.Optional(
		Type.String({
			description:
				'Background Subagent run identifier returned by run_in_background: true (required for action: "status" and action: "cancel").',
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

function spawnRegisteredBackgroundRun(
	initialDetails: SubagentDetails,
	sendWakeup: SubagentWakeupSender,
	startExecution: (
		signal: AbortSignal,
		onUpdate: (live: SubagentDetails) => void,
	) => Promise<{ readonly text: string; readonly details: SubagentDetails }>,
): { readonly text: string; readonly details: SubagentDetails } {
	let resolveCompletion!: () => void;
	const completionPromise = new Promise<void>((res) => {
		resolveCompletion = res;
	});
	const controller = new AbortController();
	const launched = launchBackgroundRunInRegistry({
		initialDetails,
		controller,
		completionPromise,
		createSink: createSubagentOutputSink,
		sendWakeup,
	});
	if (!launched.ok) {
		throw new Error(launched.error);
	}
	void startExecution(controller.signal, (live) =>
		updateBackgroundRunProgress(launched.runId, live),
	)
		.then(async (res) => {
			await Promise.resolve();
			settleBackgroundRunNaturally(launched.runId, res.details, res.text);
		})
		.catch((error) => {
			failBackgroundRunUnexpectedly(launched.runId, error);
		})
		.finally(() => {
			resolveCompletion();
		});
	return { text: formatBackgroundLaunchText(launched.details), details: launched.details };
}

function launchDetachedSingle(
	task: PreparedSubagentTask,
	sendWakeup: SubagentWakeupSender,
): { readonly content: [{ readonly type: "text"; readonly text: string }]; readonly details: SubagentDetails } {
	const launched = spawnRegisteredBackgroundRun(
		createInitialTaskRunDetails(task),
		sendWakeup,
		(signal, onUpdate) =>
			runSingleSubagent({
				...task,
				signal,
				skipOutputSpill: true,
				onUpdate,
			}),
	);
	return {
		content: [{ type: "text", text: launched.text }],
		details: launched.details,
	};
}

function launchDetachedBatch(
	entries: readonly BatchTaskEntry[],
	sendWakeup: SubagentWakeupSender,
): { readonly content: [{ readonly type: "text"; readonly text: string }]; readonly details: SubagentDetails } {
	const preparedTasks = entries.map((entry) => {
		if (!entry.ok) {
			throw new Error(entry.error);
		}
		return entry.task;
	});
	const pendingItems = preparedTasks.map((task, idx) => createPendingBatchItem(task, idx));
	const launched = spawnRegisteredBackgroundRun(
		createInitialBatchBackgroundDetails(pendingItems),
		sendWakeup,
		(signal, onUpdate) =>
			runSubagentBatch({
				tasks: entries,
				signal,
				skipOutputSpill: true,
				onUpdate,
			}),
	);
	return {
		content: [{ type: "text", text: launched.text }],
		details: launched.details,
	};
}

async function runForegroundSubagent(
	activeRuns: Set<AbortController>,
	signal: AbortSignal | undefined,
	executeRun: (
		effectiveSignal: AbortSignal,
	) => Promise<SubagentExecutionOutcome<SubagentDetails>>,
) {
	const controller = new AbortController();
	activeRuns.add(controller);
	const effectiveSignal = signal
		? AbortSignal.any([signal, controller.signal])
		: controller.signal;
	try {
		const result = await executeRun(effectiveSignal);
		return {
			content: [{ type: "text" as const, text: result.text }],
			details: result.details,
			usage: result.usage,
			...(result.isError ? { isError: true } : {}),
		};
	} finally {
		activeRuns.delete(controller);
	}
}

interface ExecuteLaunchOptions {
	readonly prepareEnv: SubagentPrepareEnv;
	readonly activeRuns: Set<AbortController>;
	readonly signal: AbortSignal | undefined;
	readonly onUpdate:
		| ((partial: {
				readonly content: [{ readonly type: "text"; readonly text: string }];
				readonly details: SubagentDetails;
		  }) => void)
		| undefined;
	readonly sendWakeup: SubagentWakeupSender;
}

function hasBackgroundDefaultProfile(
	tasks: readonly SubagentTaskInput[],
	profiles: readonly SubagentProfile[],
): boolean {
	return tasks.some((spec) => {
		const res = resolveSubagentProfile(spec.agent, profiles);
		return res.ok && res.profile?.background === true;
	});
}

async function executeLaunchSubagent(
	normalized: Extract<
		NormalizedSubagentToolInput,
		{ readonly ok: true; readonly mode: "single" | "batch" }
	>,
	options: ExecuteLaunchOptions,
) {
	const emitProgress = (details: SubagentDetails, previewText?: string) => {
		options.onUpdate?.({
			content: [{ type: "text", text: previewText || t("subagent.running") }],
			details,
		});
	};

	if (normalized.mode === "single") {
		const prepared = tryPrepareSubagentTask(normalized.task, options.prepareEnv);
		if (!prepared.ok) {
			throw new Error(prepared.error);
		}
		const shouldRunInBackground =
			normalized.runInBackground ?? prepared.task.profile?.background === true;
		if (shouldRunInBackground) {
			return launchDetachedSingle(prepared.task, options.sendWakeup);
		}
		return await runForegroundSubagent(options.activeRuns, options.signal, (effectiveSignal) =>
			runSingleSubagent({
				...prepared.task,
				signal: effectiveSignal,
				onUpdate: (details) => emitProgress(details, details.finalOutput),
			}),
		);
	}

	const entries = normalized.tasks.map((spec) =>
		tryPrepareSubagentTask(spec, options.prepareEnv),
	);
	const shouldRunInBackground =
		normalized.runInBackground ??
		hasBackgroundDefaultProfile(normalized.tasks, options.prepareEnv.profiles);
	if (shouldRunInBackground) {
		return launchDetachedBatch(entries, options.sendWakeup);
	}
	return await runForegroundSubagent(options.activeRuns, options.signal, (effectiveSignal) =>
		runSubagentBatch({
			tasks: entries,
			signal: effectiveSignal,
			onUpdate: (details) => emitProgress(details),
		}),
	);
}

async function executeControlAction(
	normalized: Extract<
		NormalizedSubagentToolInput,
		{ readonly ok: true; readonly mode: "status" | "cancel" | "list" }
	>,
): Promise<{ readonly text: string; readonly details: SubagentDetails | undefined }> {
	if (normalized.mode === "list") {
		return { text: getBackgroundListResult().text, details: undefined };
	}
	const res =
		normalized.mode === "status"
			? getBackgroundStatusResult(normalized.runId)
			: await cancelBackgroundRunByModel(normalized.runId);
	if (!res.ok) {
		throw new Error(res.error);
	}
	return { text: res.text, details: res.details };
}

function registerSubagentTool(pi: ExtensionAPI, activeRuns: Set<AbortController>): void {
	const sendWakeup: SubagentWakeupSender = (message, options) => {
		pi.sendMessage(message, options);
	};

	pi.registerTool<typeof subagentParameters, SubagentDetails | undefined>({
		name: "subagent",
		label: t("subagent.label"),
		description:
			"Delegate a self-contained task (or a parallel batch of 1..8 independent tasks, max concurrency 4) to isolated Subagents with clean context windows, optional Agent Profiles (including [background] profiles that default to detached execution unless run_in_background: false), optional per-call model/thinking overrides, and detached run_in_background execution (end the current Turn to await automatic followUp wakeup without holding RPC calls open) with non-blocking status/cancel/list actions.",
		promptSnippet:
			"Delegate a self-contained task or parallel tasks[] batch (1..8, max concurrency 4) to isolated Subagents (optional agent profile, model, thinking, cwd, run_in_background [default true for [background] profiles; end Turn to await followUp wakeup], or action: status|cancel|list)",
		promptGuidelines: [
			'Use agent: "explorer" for fast read-only codebase reconnaissance; omit agent for general-purpose execution.',
			'Override model and thinking per call (for example model: "hydrogen", model: "neon:high", or model: "provider/id") when a subtask benefits from a different model.',
			"Use tasks[] (1..8 independent tasks, max concurrency 4) to run parallel research or multi-agent reviews in a single call.",
			'Prefer run_in_background: true for deep-reasoning Subagents (carbon/opus, high..xhigh thinking) and multi-agent review batches so tool RPC calls never stall (returns { runId, status: "running", outputPath }, max 4 concurrent background runs). Profiles marked [background] (and tasks[] batches containing one) launch detached by default unless run_in_background: false is explicitly passed.',
			'When waiting on a background Subagent with no parallel foreground work left, launch with run_in_background: true and end the current Turn to await the automatic followUp completion wakeup—never poll action: "status" or sleep in a loop; use action: "status" | "cancel" | "list" (or read outputPath) only for on-demand inspection or cancellation.',
		],
		parameters: subagentParameters,
		exposure: "model-only",
		renderShell: "self",
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const normalized = normalizeSubagentToolInput(params);
			if (!normalized.ok) {
				throw new Error(normalized.error);
			}

			if (
				normalized.mode === "status" ||
				normalized.mode === "cancel" ||
				normalized.mode === "list"
			) {
				const control = await executeControlAction(normalized);
				return {
					content: [{ type: "text", text: control.text }],
					details: control.details,
				};
			}

			const prepareEnv: SubagentPrepareEnv = {
				sessionCwd: ctx.cwd,
				profiles: discoverSubagentProfiles(ctx.cwd, ctx.isProjectTrusted()),
				availableModels: ctx.modelRegistry.getAvailable().map(toModelCandidate),
				parentModel: ctx.model ? toModelCandidate(ctx.model) : undefined,
				parentThinking: ctx.thinkingLevel ?? pi.getThinkingLevel?.(),
				sessionPlanMode: getSessionWorkflow().mode === "plan",
			};

			return await executeLaunchSubagent(normalized, {
				prepareEnv,
				activeRuns,
				signal,
				onUpdate,
				sendWakeup,
			});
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
				{ fallbackText, isError: ctx.isError, invalidate: ctx.invalidate },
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

	pi.on("session_start", (event, ctx) => {
		const isSwitch =
			event.reason === "new" || event.reason === "resume" || event.reason === "fork";
		syncBackgroundRegistrySession(ctx.sessionManager.getSessionId(), isSwitch);
	});

	pi.on("session_shutdown", () => {
		for (const controller of activeRuns) {
			controller.abort();
		}
		activeRuns.clear();
		resetBackgroundRunsForSessionBoundary();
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

	pi.registerMessageRenderer(SUBAGENT_NOTIFICATION_CUSTOM_TYPE, (message, options, theme) =>
		createSubagentNotificationComponent(message, options, theme),
	);

	registerSubagentTool(pi, activeRuns);
}
