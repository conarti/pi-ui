import { t } from "../../shared/i18n.ts";
import { loadPiUiUserConfig } from "../../shared/pi-ui-config.ts";
import {
	createInitialBatchBackgroundDetails,
	failBackgroundRunUnexpectedly,
	formatBackgroundAutoDetachText,
	formatBackgroundLaunchText,
	launchBackgroundRunInRegistry,
	settleBackgroundRunNaturally,
	updateBackgroundRunProgress,
	type SubagentWakeupSender,
} from "./background.ts";
import type { NormalizedSubagentToolInput, SubagentDetails, SubagentTaskInput } from "./batch.ts";
import {
	createInitialTaskRunDetails,
	createPendingBatchItem,
	runSubagentBatch,
	type BatchTaskEntry,
	type PreparedSubagentTask,
} from "./batch-runner.ts";
import { getCapturedCapabilityExtensionSpecs } from "./capability-capture.ts";
import {
	resolveSubagentModelAndThinking,
	resolveSubagentProfile,
	type SubagentExecutionOutcome,
	type SubagentModelCandidate,
	type SubagentProfile,
	type SubagentUsage,
} from "./core.ts";
import {
	createSubagentOutputSink,
	getSubagentAutoDetachMsOverride,
	resolveSubagentWorkingDir,
	runSingleSubagent,
} from "./runner.ts";

export interface SubagentPrepareEnv {
	readonly sessionCwd: string;
	readonly profiles: readonly SubagentProfile[];
	readonly availableModels: readonly SubagentModelCandidate[];
	readonly parentModel: SubagentModelCandidate | undefined;
	readonly parentThinking: string | undefined;
	readonly sessionPlanMode: boolean;
}

export interface SubagentToolLaunchReturn {
	readonly content: [{ readonly type: "text"; readonly text: string }];
	readonly details: SubagentDetails;
	readonly usage?: SubagentUsage;
	readonly isError?: boolean;
}

export interface ExecuteLaunchOptions {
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

function createCompletionDeferred(): {
	readonly completionPromise: Promise<void>;
	readonly resolveCompletion: () => void;
} {
	let resolveCompletion!: () => void;
	const completionPromise = new Promise<void>((res) => {
		resolveCompletion = res;
	});
	return { completionPromise, resolveCompletion };
}

interface DetachedSettlementHooks<
	TResult extends { readonly text: string; readonly details: SubagentDetails },
> {
	readonly executionPromise: Promise<TResult>;
	readonly getDetachedRunId: () => string | undefined;
	readonly resolveCompletion: () => void;
	readonly onForegroundResolve?: (res: TResult) => boolean;
	readonly onForegroundReject?: (error: unknown) => boolean;
}

function bindDetachedSettlement<
	TResult extends { readonly text: string; readonly details: SubagentDetails },
>(hooks: DetachedSettlementHooks<TResult>): void {
	void hooks.executionPromise
		.then(async (res) => {
			if (hooks.onForegroundResolve?.(res)) {
				return;
			}
			const runId = hooks.getDetachedRunId();
			if (runId) {
				await Promise.resolve();
				settleBackgroundRunNaturally(runId, res.details, res.text);
			}
		})
		.catch((error: unknown) => {
			if (hooks.onForegroundReject?.(error)) {
				return;
			}
			const runId = hooks.getDetachedRunId();
			if (runId) {
				failBackgroundRunUnexpectedly(runId, error);
			}
		})
		.finally(() => {
			hooks.resolveCompletion();
		});
}

function spawnRegisteredBackgroundRun(
	initialDetails: SubagentDetails,
	sendWakeup: SubagentWakeupSender,
	startExecution: (
		signal: AbortSignal,
		onUpdate: (live: SubagentDetails) => void,
	) => Promise<{ readonly text: string; readonly details: SubagentDetails }>,
): SubagentToolLaunchReturn {
	const { completionPromise, resolveCompletion } = createCompletionDeferred();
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
	bindDetachedSettlement({
		executionPromise: startExecution(controller.signal, (live) =>
			updateBackgroundRunProgress(launched.runId, live),
		),
		getDetachedRunId: () => launched.runId,
		resolveCompletion,
	});
	return {
		content: [{ type: "text", text: formatBackgroundLaunchText(launched.details) }],
		details: launched.details,
	};
}

function launchDetachedSingle(
	task: PreparedSubagentTask,
	sendWakeup: SubagentWakeupSender,
): SubagentToolLaunchReturn {
	return spawnRegisteredBackgroundRun(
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
}

function launchDetachedBatch(
	entries: readonly BatchTaskEntry[],
	sendWakeup: SubagentWakeupSender,
): SubagentToolLaunchReturn {
	const preparedTasks = entries.map((entry) => {
		if (!entry.ok) {
			throw new Error(entry.error);
		}
		return entry.task;
	});
	const pendingItems = preparedTasks.map((task, idx) => createPendingBatchItem(task, idx));
	return spawnRegisteredBackgroundRun(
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
}

function toForegroundToolReturn(
	result: SubagentExecutionOutcome<SubagentDetails>,
): SubagentToolLaunchReturn {
	return {
		content: [{ type: "text", text: result.text }],
		details: result.details,
		usage: result.usage,
		...(result.isError ? { isError: true } : {}),
	};
}

interface ForegroundSoftDeadlineInput {
	readonly initialDetails: SubagentDetails;
	readonly activeRuns: Set<AbortController>;
	readonly parentSignal: AbortSignal | undefined;
	readonly onForegroundUpdate: (details: SubagentDetails, previewText?: string) => void;
	readonly sendWakeup: SubagentWakeupSender;
	readonly executeRun: (
		signal: AbortSignal,
		shouldSkipSpill: () => boolean,
		onProgress: (details: SubagentDetails) => void,
	) => Promise<SubagentExecutionOutcome<SubagentDetails>>;
}

async function runForegroundWithSoftDeadline(
	input: ForegroundSoftDeadlineInput,
): Promise<SubagentToolLaunchReturn> {
	const startedAt = Date.now();
	const configuredAutoDetachSec = loadPiUiUserConfig().subagentAutoDetachSec;
	let latestDetails = input.initialDetails;
	let phase: "foreground" | "settled" | "detached" = "foreground";
	let promotedRunId: string | undefined;

	const childController = new AbortController();
	input.activeRuns.add(childController);
	const onParentAbort = () => {
		if (phase === "foreground") {
			childController.abort();
		}
	};
	if (input.parentSignal?.aborted) {
		childController.abort();
	} else {
		input.parentSignal?.addEventListener("abort", onParentAbort, { once: true });
	}
	const detachParentAbortRelay = () => {
		input.parentSignal?.removeEventListener("abort", onParentAbort);
		input.activeRuns.delete(childController);
	};

	const handleProgress = (details: SubagentDetails) => {
		latestDetails = details;
		if (phase === "foreground") {
			const preview = "finalOutput" in details ? details.finalOutput : undefined;
			input.onForegroundUpdate(details, preview);
		} else if (phase === "detached" && promotedRunId) {
			updateBackgroundRunProgress(promotedRunId, details);
		}
	};

	const executionPromise = input.executeRun(
		childController.signal,
		() => phase === "detached",
		handleProgress,
	);

	if (configuredAutoDetachSec <= 0) {
		try {
			const result = await executionPromise;
			phase = "settled";
			return toForegroundToolReturn(result);
		} finally {
			detachParentAbortRelay();
		}
	}

	const { completionPromise, resolveCompletion } = createCompletionDeferred();
	const deadlineMs = getSubagentAutoDetachMsOverride() ?? configuredAutoDetachSec * 1_000;

	return await new Promise<SubagentToolLaunchReturn>((resolveTool, rejectTool) => {
		const timer = setTimeout(() => {
			if (phase !== "foreground" || childController.signal.aborted) {
				return;
			}
			let launched: ReturnType<typeof launchBackgroundRunInRegistry>;
			try {
				launched = launchBackgroundRunInRegistry({
					initialDetails: latestDetails,
					controller: childController,
					completionPromise,
					createSink: createSubagentOutputSink,
					sendWakeup: input.sendWakeup,
					allowOverCap: true,
					startedAt,
				});
			} catch {
				/* Keep foreground phase and parent abort relay intact if temp output-sink creation fails */
				return;
			}
			if (!launched.ok) {
				return;
			}
			phase = "detached";
			promotedRunId = launched.runId;
			detachParentAbortRelay();
			resolveTool({
				content: [
					{
						type: "text",
						text: formatBackgroundAutoDetachText(
							launched.details,
							configuredAutoDetachSec,
						),
					},
				],
				details: launched.details,
			});
		}, deadlineMs);
		timer.unref?.();

		bindDetachedSettlement({
			executionPromise,
			getDetachedRunId: () => (phase === "detached" ? promotedRunId : undefined),
			resolveCompletion,
			onForegroundResolve: (res) => {
				clearTimeout(timer);
				if (phase !== "foreground") return false;
				phase = "settled";
				detachParentAbortRelay();
				resolveTool(toForegroundToolReturn(res));
				return true;
			},
			onForegroundReject: (error) => {
				clearTimeout(timer);
				if (phase !== "foreground") return false;
				phase = "settled";
				detachParentAbortRelay();
				rejectTool(error);
				return true;
			},
		});
	});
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

/**
 * Launches a single `Subagent` or `tasks[]` batch, resolving detached background defaults
 * and arming live soft-deadline auto-detach for synchronous invocations when configured.
 */
export async function executeLaunchSubagent(
	normalized: Extract<
		NormalizedSubagentToolInput,
		{ readonly ok: true; readonly mode: "single" | "batch" }
	>,
	options: ExecuteLaunchOptions,
): Promise<SubagentToolLaunchReturn> {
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
		return await runForegroundWithSoftDeadline({
			initialDetails: createInitialTaskRunDetails(prepared.task),
			activeRuns: options.activeRuns,
			parentSignal: options.signal,
			onForegroundUpdate: emitProgress,
			sendWakeup: options.sendWakeup,
			executeRun: (signal, shouldSkipSpill, onProgress) =>
				runSingleSubagent({
					...prepared.task,
					signal,
					skipOutputSpill: shouldSkipSpill,
					onUpdate: onProgress,
				}),
		});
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
	return await runForegroundWithSoftDeadline({
		initialDetails: createInitialBatchBackgroundDetails([]),
		activeRuns: options.activeRuns,
		parentSignal: options.signal,
		onForegroundUpdate: emitProgress,
		sendWakeup: options.sendWakeup,
		executeRun: (signal, shouldSkipSpill, onProgress) =>
			runSubagentBatch({
				tasks: entries,
				signal,
				skipOutputSpill: shouldSkipSpill,
				onUpdate: onProgress,
			}),
	});
}
