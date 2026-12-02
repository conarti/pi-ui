import { t } from "../../shared/i18n.ts";
import {
	aggregateSubagentUsage,
	deriveSubagentBatchStatus,
	formatSubagentBatchReport,
	MAX_SUBAGENT_CONCURRENCY,
	type SubagentBatchDetails,
	type SubagentBatchItemDetails,
	type SubagentTaskInput,
} from "./batch.ts";
import { DEFAULT_MAX_TURNS, type SubagentExecutionOutcome, type SubagentRunDetails } from "./core.ts";
import {
	runSingleSubagent,
	spillSubagentReportToTempFile,
	type RunSingleSubagentInput,
} from "./runner.ts";
import { createEmptySubagentUsage } from "./stream-reducer.ts";

export type PreparedSubagentTask = Omit<
	RunSingleSubagentInput,
	"signal" | "skipOutputSpill" | "onUpdate"
>;

export type BatchTaskEntry =
	| { readonly ok: true; readonly task: PreparedSubagentTask }
	| {
			readonly ok: false;
			readonly spec: SubagentTaskInput;
			readonly sessionCwd: string;
			readonly planMode: boolean;
			readonly error: string;
	  };

export interface RunSubagentBatchInput {
	readonly tasks: readonly BatchTaskEntry[];
	readonly signal?: AbortSignal;
	readonly skipOutputSpill?: boolean | (() => boolean);
	readonly onUpdate?: (details: SubagentBatchDetails) => void;
}

export type RunSubagentBatchOutput = SubagentExecutionOutcome<SubagentBatchDetails>;

const ABORTED_REPORT_TEXT = "[Subagent aborted.]";

/**
 * Creates the initial `SubagentRunDetails` snapshot for a prepared task.
 */
export function createInitialTaskRunDetails(task: PreparedSubagentTask): SubagentRunDetails {
	return {
		agent: task.agent,
		roleLabel: task.roleLabel,
		task: task.task,
		cwd: task.cwd,
		status: "running",
		resolvedModel: task.modelDisplay,
		resolvedModelSpec: task.modelSpec,
		resolvedThinking: task.thinking,
		planMode: task.planMode || task.profile?.permissionMode === "plan",
		steps: [],
		turns: 0,
		maxTurns: task.profile?.maxTurns ?? DEFAULT_MAX_TURNS,
		toolCalls: 0,
		elapsedMs: 0,
		usage: createEmptySubagentUsage(),
		finalOutput: "",
		stoppedAtMaxTurns: false,
		totalOutputChars: 0,
	};
}

export function createPendingBatchItem(
	task: PreparedSubagentTask,
	index: number,
): SubagentBatchItemDetails {
	return {
		...createInitialTaskRunDetails(task),
		index,
		status: "pending",
	};
}

function createFailedBatchItem(
	entry: Extract<BatchTaskEntry, { readonly ok: false }>,
	index: number,
): SubagentBatchItemDetails {
	return {
		index,
		status: "failed",
		agent: entry.spec.agent,
		roleLabel: entry.spec.agent || t("subagent.role.general"),
		task: entry.spec.task,
		cwd: entry.sessionCwd,
		planMode: entry.planMode,
		steps: [],
		turns: 0,
		maxTurns: DEFAULT_MAX_TURNS,
		toolCalls: 0,
		elapsedMs: 0,
		usage: createEmptySubagentUsage(),
		finalOutput: "",
		errorMessage: entry.error,
		stoppedAtMaxTurns: false,
		totalOutputChars: 0,
	};
}

function applyBatchForegroundOutputSpill(
	items: SubagentBatchItemDetails[],
	reportTexts: string[],
	skipOutputSpill: RunSubagentBatchInput["skipOutputSpill"],
): void {
	const shouldSkipSpill =
		typeof skipOutputSpill === "function" ? skipOutputSpill() : Boolean(skipOutputSpill);
	if (shouldSkipSpill) {
		return;
	}
	for (let i = 0; i < items.length; i += 1) {
		const raw = reportTexts[i];
		if (!raw) continue;
		const spilled = spillSubagentReportToTempFile(raw);
		reportTexts[i] = spilled.text;
		if (spilled.persistedOutputPath && items[i]) {
			items[i] = {
				...items[i]!,
				persistedOutputPath: spilled.persistedOutputPath,
				totalOutputChars: spilled.totalOutputChars,
			};
		}
	}
}

/**
 * Выполняет параллельный батч задач `Subagent` через пул воркеров с ограничением конкурентности.
 */
export async function runSubagentBatch(
	input: RunSubagentBatchInput,
): Promise<RunSubagentBatchOutput> {
	const startedAt = Date.now();
	const items: SubagentBatchItemDetails[] = input.tasks.map((entry, idx) =>
		entry.ok ? createPendingBatchItem(entry.task, idx) : createFailedBatchItem(entry, idx),
	);
	const reportTexts: string[] = input.tasks.map((entry) =>
		entry.ok ? "" : `[Subagent failed]\nError: ${entry.error}`,
	);

	const buildBatchDetails = (): SubagentBatchDetails => {
		const snapshot = items.slice();
		return {
			mode: "batch",
			status: deriveSubagentBatchStatus(snapshot, Boolean(input.signal?.aborted)),
			planMode: snapshot.some((item) => item.planMode),
			elapsedMs: Date.now() - startedAt,
			usage: aggregateSubagentUsage(snapshot.map((item) => item.usage)),
			tasks: snapshot,
		};
	};

	const emitUpdate = (): void => {
		input.onUpdate?.(buildBatchDetails());
	};

	emitUpdate();

	const markPendingAborted = (): boolean => {
		let changed = false;
		for (let i = 0; i < items.length; i += 1) {
			const current = items[i];
			if (current && current.status === "pending") {
				items[i] = { ...current, status: "aborted" };
				reportTexts[i] = ABORTED_REPORT_TEXT;
				changed = true;
			}
		}
		return changed;
	};

	const onAbort = (): void => {
		if (markPendingAborted()) {
			emitUpdate();
		}
	};

	if (input.signal?.aborted) {
		onAbort();
	} else {
		input.signal?.addEventListener("abort", onAbort, { once: true });
	}

	let nextIndex = 0;
	const workerCount = Math.min(MAX_SUBAGENT_CONCURRENCY, input.tasks.length);

	const runWorker = async (): Promise<void> => {
		while (nextIndex < input.tasks.length) {
			const idx = nextIndex;
			nextIndex += 1;
			const entry = input.tasks[idx];
			if (!entry || !entry.ok) continue;

			if (input.signal?.aborted) {
				const current = items[idx];
				if (current && current.status !== "aborted") {
					items[idx] = { ...current, status: "aborted" };
				}
				reportTexts[idx] = ABORTED_REPORT_TEXT;
				emitUpdate();
				continue;
			}

			const res = await runSingleSubagent({
				...entry.task,
				signal: input.signal,
				skipOutputSpill: true,
				onUpdate: (singleDetails) => {
					items[idx] = { ...singleDetails, index: idx };
					emitUpdate();
				},
			});
			items[idx] = { ...res.details, index: idx };
			reportTexts[idx] = res.text;
			emitUpdate();
		}
	};

	try {
		await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
	} finally {
		input.signal?.removeEventListener("abort", onAbort);
	}

	applyBatchForegroundOutputSpill(items, reportTexts, input.skipOutputSpill);
	const details = buildBatchDetails();
	const text = formatSubagentBatchReport(
		items.map((item, idx) => ({ item, reportText: reportTexts[idx] ?? "" })),
	);
	return {
		text,
		details,
		usage: details.usage,
		isError: details.status === "failed",
	};
}
