import {
	aggregateSubagentUsage,
	deriveSubagentBatchStatus,
	formatSubagentBatchReport,
	MAX_SUBAGENT_CONCURRENCY,
	type SubagentBatchDetails,
	type SubagentBatchItemDetails,
} from "./batch.ts";
import { DEFAULT_MAX_TURNS } from "./core.ts";
import { runSingleSubagent, type RunSingleSubagentInput } from "./runner.ts";
import { createEmptySubagentUsage, type SubagentUsage } from "./stream-reducer.ts";

export type PreparedSubagentTask = Omit<RunSingleSubagentInput, "signal" | "onUpdate">;

export interface RunSubagentBatchInput {
	readonly tasks: readonly PreparedSubagentTask[];
	readonly signal?: AbortSignal;
	readonly onUpdate?: (details: SubagentBatchDetails) => void;
}

export interface RunSubagentBatchOutput {
	readonly text: string;
	readonly details: SubagentBatchDetails;
	readonly usage: SubagentUsage;
	readonly isError: boolean;
}

const ABORTED_REPORT_TEXT = "[Subagent aborted.]";

function createPendingBatchItem(
	task: PreparedSubagentTask,
	index: number,
): SubagentBatchItemDetails {
	return {
		index,
		status: "pending",
		agent: task.agent,
		roleLabel: task.roleLabel,
		task: task.task,
		cwd: task.cwd,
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

/**
 * Выполняет параллельный батч задач `Subagent` через пул воркеров с ограничением конкурентности.
 */
export async function runSubagentBatch(
	input: RunSubagentBatchInput,
): Promise<RunSubagentBatchOutput> {
	const startedAt = Date.now();
	const items: SubagentBatchItemDetails[] = input.tasks.map((task, idx) =>
		createPendingBatchItem(task, idx),
	);
	const reportTexts: string[] = input.tasks.map(() => "");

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
			const prepared = input.tasks[idx];
			if (!prepared) continue;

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
				...prepared,
				signal: input.signal,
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
