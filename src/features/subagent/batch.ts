import { formatCompactTokens } from "../../shared/ansi.ts";
import type { SubagentRunDetails } from "./core.ts";
import {
	createEmptySubagentUsage,
	type SubagentRunStatus,
	type SubagentUsage,
} from "./stream-reducer.ts";

export const MAX_PARALLEL_SUBAGENT_TASKS = 8;
export const MAX_SUBAGENT_CONCURRENCY = 4;
export const MAX_BACKGROUND_SUBAGENT_RUNS = 4;

export type SubagentAction = "run" | "status" | "cancel" | "list";
export type SubagentControlAction = "status" | "cancel";
export type SubagentBatchTaskStatus = "pending" | SubagentRunStatus;

export interface SubagentTaskInput {
	readonly task: string;
	readonly agent?: string;
	readonly model?: string;
	readonly thinking?: string;
	readonly cwd?: string;
}

export interface SubagentToolInput extends Partial<SubagentTaskInput> {
	readonly tasks?: readonly SubagentTaskInput[];
	readonly run_in_background?: boolean;
	readonly action?: SubagentAction;
	readonly runId?: string;
}

export type NormalizedSubagentToolInput =
	| {
			readonly ok: true;
			readonly mode: "single";
			readonly task: SubagentTaskInput;
			readonly runInBackground?: true;
	  }
	| {
			readonly ok: true;
			readonly mode: "batch";
			readonly tasks: readonly SubagentTaskInput[];
			readonly runInBackground?: true;
	  }
	| { readonly ok: true; readonly mode: "status"; readonly runId: string }
	| { readonly ok: true; readonly mode: "cancel"; readonly runId: string }
	| { readonly ok: true; readonly mode: "list" }
	| { readonly ok: false; readonly error: string };

export interface SubagentBatchItemDetails extends Omit<SubagentRunDetails, "status"> {
	readonly index: number;
	readonly status: SubagentBatchTaskStatus;
}

export interface SubagentBatchDetails {
	readonly mode: "batch";
	readonly status: SubagentRunStatus;
	readonly planMode: boolean;
	readonly elapsedMs: number;
	readonly usage: SubagentUsage;
	readonly tasks: readonly SubagentBatchItemDetails[];
	readonly runId?: string;
	readonly background?: boolean;
	readonly outputPath?: string;
	readonly persistedOutputPath?: string;
	readonly totalOutputChars?: number;
	readonly controlAction?: SubagentControlAction;
}

export type SubagentDetails = SubagentRunDetails | SubagentBatchDetails;

function trimOptional(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	return trimmed ? trimmed : undefined;
}

function normalizeTaskEntry(raw: SubagentTaskInput): SubagentTaskInput | undefined {
	const task = typeof raw.task === "string" ? raw.task.trim() : "";
	if (!task) return undefined;
	return {
		task,
		agent: trimOptional(raw.agent),
		model: trimOptional(raw.model),
		thinking: trimOptional(raw.thinking),
		cwd: trimOptional(raw.cwd),
	};
}

function hasSingleModeFields(input: SubagentToolInput): boolean {
	return (
		input.task !== undefined ||
		input.agent !== undefined ||
		input.model !== undefined ||
		input.thinking !== undefined ||
		input.cwd !== undefined
	);
}

const SUPPORTED_ACTIONS: ReadonlySet<string> = new Set(["run", "status", "cancel", "list"]);

function hasLaunchPayloadFields(input: SubagentToolInput): boolean {
	return (
		hasSingleModeFields(input) ||
		input.tasks !== undefined ||
		input.run_in_background !== undefined
	);
}

function normalizeControlAction(
	action: Exclude<SubagentAction, "run">,
	input: SubagentToolInput,
): NormalizedSubagentToolInput {
	if (hasLaunchPayloadFields(input)) {
		return {
			ok: false,
			error: `Cannot combine \`action: "${action}"\` with launch parameters (\`task\`, \`tasks\`, \`agent\`, \`model\`, \`thinking\`, \`cwd\`, \`run_in_background\`).`,
		};
	}
	const runId = trimOptional(input.runId);
	if (action === "list") {
		if (input.runId !== undefined) {
			return { ok: false, error: 'Parameter `runId` cannot be used with `action: "list"`.' };
		}
		return { ok: true, mode: "list" };
	}
	if (!runId) {
		return {
			ok: false,
			error: `Parameter \`runId\` is required for \`action: "${action}"\`.`,
		};
	}
	return { ok: true, mode: action, runId };
}

function normalizeBatchLaunch(
	tasksRaw: readonly SubagentTaskInput[],
	input: SubagentToolInput,
	runInBackground: boolean,
): NormalizedSubagentToolInput {
	if (hasSingleModeFields(input)) {
		return {
			ok: false,
			error: "Cannot combine `tasks` with single-task fields (`task`, `agent`, `model`, `thinking`, `cwd`).",
		};
	}
	if (!Array.isArray(tasksRaw) || tasksRaw.length === 0) {
		return {
			ok: false,
			error: `Parameter \`tasks\` must contain between 1 and ${MAX_PARALLEL_SUBAGENT_TASKS} tasks.`,
		};
	}
	if (tasksRaw.length > MAX_PARALLEL_SUBAGENT_TASKS) {
		return {
			ok: false,
			error: `Parameter \`tasks\` exceeds the maximum of ${MAX_PARALLEL_SUBAGENT_TASKS} parallel tasks.`,
		};
	}
	const normalized: SubagentTaskInput[] = [];
	for (let i = 0; i < tasksRaw.length; i += 1) {
		const entry = tasksRaw[i];
		const clean = entry ? normalizeTaskEntry(entry) : undefined;
		if (!clean) {
			return {
				ok: false,
				error: `Parameter \`tasks[${i}].task\` must be a non-empty string.`,
			};
		}
		normalized.push(clean);
	}
	return runInBackground
		? { ok: true, mode: "batch", tasks: normalized, runInBackground: true }
		: { ok: true, mode: "batch", tasks: normalized };
}

/**
 * Валидирует и нормализует входные параметры инструмента `Subagent`
 * (одиночный запуск, параллельный `tasks[]` батч, `run_in_background`, а также `status` / `cancel` / `list`).
 */
export function normalizeSubagentToolInput(
	input: SubagentToolInput,
): NormalizedSubagentToolInput {
	const rawAction = input.action === undefined ? "run" : String(input.action).trim();
	if (!SUPPORTED_ACTIONS.has(rawAction)) {
		return {
			ok: false,
			error: `Unsupported \`action\` "${rawAction}". Supported actions: "run", "status", "cancel", "list" (blocking wait is not supported).`,
		};
	}
	const action = rawAction as SubagentAction;
	if (action !== "run") {
		return normalizeControlAction(action, input);
	}
	if (input.runId !== undefined) {
		return {
			ok: false,
			error: 'Parameter `runId` is only accepted with `action: "status"` or `action: "cancel"`.',
		};
	}
	if (input.run_in_background !== undefined && typeof input.run_in_background !== "boolean") {
		return {
			ok: false,
			error: "Parameter `run_in_background` must be a boolean.",
		};
	}
	const runInBackground = input.run_in_background === true;
	if (input.tasks !== undefined) {
		return normalizeBatchLaunch(input.tasks, input, runInBackground);
	}

	const single = normalizeTaskEntry({
		task: input.task ?? "",
		agent: input.agent,
		model: input.model,
		thinking: input.thinking,
		cwd: input.cwd,
	});
	if (!single) {
		return {
			ok: false,
			error: "Provide either a non-empty `task`, a `tasks` array (1..8 tasks), or a control `action` (`status`, `cancel`, `list`).",
		};
	}
	return runInBackground
		? { ok: true, mode: "single", task: single, runInBackground: true }
		: { ok: true, mode: "single", task: single };
}

function hasStatusAndUsage(rec: Record<string, unknown>): boolean {
	return typeof rec.status === "string" && typeof rec.usage === "object" && rec.usage !== null;
}

/**
 * Type guard для деталей параллельного батча `Subagent`.
 */
export function isSubagentBatchDetails(value: unknown): value is SubagentBatchDetails {
	if (typeof value !== "object" || value === null) return false;
	const rec = value as Record<string, unknown>;
	return rec.mode === "batch" && Array.isArray(rec.tasks) && hasStatusAndUsage(rec);
}

/**
 * Type guard для одиночных деталей `SubagentRunDetails`.
 */
export function isSubagentSingleDetails(value: unknown): value is SubagentRunDetails {
	if (typeof value !== "object" || value === null) return false;
	const rec = value as Record<string, unknown>;
	return (
		rec.mode !== "batch" &&
		typeof rec.roleLabel === "string" &&
		typeof rec.finalOutput === "string" &&
		Array.isArray(rec.steps) &&
		hasStatusAndUsage(rec)
	);
}

interface BatchTaskCounts {
	readonly done: number;
	readonly running: number;
	readonly pending: number;
	readonly failed: number;
	readonly aborted: number;
}

/**
 * Подсчитывает количество задач батча по состояниям (`done`, `running`, `pending`, `failed`, `aborted`).
 */
export function summarizeBatchTaskCounts(
	tasks: readonly SubagentBatchItemDetails[],
): BatchTaskCounts {
	let done = 0;
	let running = 0;
	let pending = 0;
	let failed = 0;
	let aborted = 0;
	for (const item of tasks) {
		if (item.status === "completed" || item.status === "max-turns") done += 1;
		else if (item.status === "running") running += 1;
		else if (item.status === "pending") pending += 1;
		else if (item.status === "failed") failed += 1;
		else if (item.status === "aborted") aborted += 1;
	}
	return { done, running, pending, failed, aborted };
}

/**
 * Форматирует компактные сегменты расхода токенов и стоимости (`↑in ↓out`, `Rcache`, `$cost`).
 */
export function formatUsageSegments(usage: SubagentUsage): string[] {
	const parts: string[] = [];
	if (usage.input > 0 || usage.output > 0) {
		parts.push(`↑${formatCompactTokens(usage.input)} ↓${formatCompactTokens(usage.output)}`);
	}
	if (usage.cacheRead > 0) {
		parts.push(`R${formatCompactTokens(usage.cacheRead)}`);
	}
	if (usage.cost.total > 0) {
		parts.push(`$${usage.cost.total.toFixed(4)}`);
	}
	return parts;
}

/**
 * Вычисляет агрегированный статус батча на основе статусов всех задач и флага отмены.
 */
export function deriveSubagentBatchStatus(
	tasks: readonly SubagentBatchItemDetails[],
	wasAborted: boolean,
): SubagentRunStatus {
	const counts = summarizeBatchTaskCounts(tasks);
	if (counts.pending > 0 || counts.running > 0) {
		return "running";
	}
	if (wasAborted || (tasks.length > 0 && counts.aborted === tasks.length)) {
		return "aborted";
	}
	if (counts.failed > 0 && counts.done === 0) {
		return "failed";
	}
	return "completed";
}

/**
 * Суммирует токены и стоимость по всем задачам батча.
 */
export function aggregateSubagentUsage(usages: readonly SubagentUsage[]): SubagentUsage {
	const total = createEmptySubagentUsage();
	let input = total.input;
	let output = total.output;
	let cacheRead = total.cacheRead;
	let cacheWrite = total.cacheWrite;
	let totalTokens = total.totalTokens;
	let costInput = total.cost.input;
	let costOutput = total.cost.output;
	let costCacheRead = total.cost.cacheRead;
	let costCacheWrite = total.cost.cacheWrite;
	let costTotal = total.cost.total;

	for (const u of usages) {
		input += u.input;
		output += u.output;
		cacheRead += u.cacheRead;
		cacheWrite += u.cacheWrite;
		totalTokens += u.totalTokens;
		costInput += u.cost.input;
		costOutput += u.cost.output;
		costCacheRead += u.cost.cacheRead;
		costCacheWrite += u.cost.cacheWrite;
		costTotal += u.cost.total;
	}

	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens,
		cost: {
			input: costInput,
			output: costOutput,
			cacheRead: costCacheRead,
			cacheWrite: costCacheWrite,
			total: costTotal,
		},
	};
}

function formatBatchItemHeader(
	item: SubagentBatchItemDetails,
	position: number,
	total: number,
): string {
	const badge = item.resolvedModel
		? item.resolvedThinking
			? ` [${item.resolvedModel} · ${item.resolvedThinking}]`
			: ` [${item.resolvedModel}]`
		: "";
	return `### Task ${position}/${total} — ${item.roleLabel}${badge} (${item.status})`;
}

/**
 * Формирует структурированный текстовый отчёт параллельного батча для родительского агента.
 */
export function formatSubagentBatchReport(
	entries: readonly {
		readonly item: SubagentBatchItemDetails;
		readonly reportText: string;
	}[],
): string {
	const total = entries.length;
	let succeeded = 0;
	let failed = 0;
	let aborted = 0;

	for (const { item } of entries) {
		if (item.status === "failed") failed += 1;
		else if (item.status === "aborted") aborted += 1;
		else succeeded += 1;
	}

	const summaryParts = [`Parallel Subagent batch: ${succeeded}/${total} succeeded`];
	if (failed > 0) summaryParts.push(`${failed} failed`);
	if (aborted > 0) summaryParts.push(`${aborted} aborted`);

	const sections = [summaryParts.join(", ")];
	for (let i = 0; i < entries.length; i += 1) {
		const entry = entries[i]!;
		const header = formatBatchItemHeader(entry.item, i + 1, total);
		sections.push(`${header}\n\n${entry.reportText}`);
	}

	return sections.join("\n\n");
}
