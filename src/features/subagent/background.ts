import { formatCompactDuration } from "../../shared/ansi.ts";
import { getGlobalSlot } from "../../shared/global-slot.ts";
import { formatUsageSegments } from "./card-shared.ts";
import {
	applyOutputSpill,
	createEmptySubagentUsage,
	isSubagentBatchDetails,
	MAX_BACKGROUND_SUBAGENT_RUNS,
	type SubagentBatchDetails,
	type SubagentBatchItemDetails,
	type SubagentControlAction,
	type SubagentDetails,
	type SubagentRunDetails,
	type SubagentToolStep,
} from "./core.ts";

export const SUBAGENT_NOTIFICATION_CUSTOM_TYPE = "conarti-subagent-notification";

const BACKGROUND_REGISTRY_KEY = Symbol.for("conarti.pi-ui.subagent-background-registry.v1");

export interface SubagentOutputSink {
	readonly outputPath: string;
	write(content: string): void;
}

export interface SubagentWakeupMessage {
	readonly customType: string;
	readonly content: string;
	readonly display: boolean;
	readonly details: SubagentDetails;
}

export interface SubagentWakeupOptions {
	readonly triggerTurn: boolean;
	readonly deliverAs?: "followUp";
}

export type SubagentWakeupSender = (
	message: SubagentWakeupMessage,
	options: SubagentWakeupOptions,
) => void;

type CancelOrigin = "model" | "user";

interface BackgroundRunEntry {
	readonly runId: string;
	readonly launchEpoch: number;
	readonly startedAt: number;
	readonly outputPath: string;
	readonly sink: SubagentOutputSink;
	readonly controller: AbortController;
	readonly completionPromise: Promise<void>;
	readonly sendWakeup: SubagentWakeupSender;
	readonly subscribers: Set<() => void>;
	settled: boolean;
	details: SubagentDetails;
	settledInlineReport?: string;
	cancelOrigin?: CancelOrigin;
}

interface BackgroundRegistryState {
	sessionEpoch: number;
	nextSequence: number;
	activeSessionId: string | undefined;
	readonly runs: Map<string, BackgroundRunEntry>;
}

function getRegistryState(): BackgroundRegistryState {
	return getGlobalSlot<BackgroundRegistryState>(BACKGROUND_REGISTRY_KEY, () => ({
		sessionEpoch: 1,
		nextSequence: 0,
		activeSessionId: undefined,
		runs: new Map<string, BackgroundRunEntry>(),
	}));
}

function allocateRunId(state: BackgroundRegistryState): string {
	state.nextSequence += 1;
	const rand = Math.random().toString(36).slice(2, 6);
	return `bg-${state.nextSequence}-${rand}`;
}

function stampBackgroundDetails<T extends SubagentDetails>(
	details: T,
	runId: string,
	outputPath: string,
): T {
	return {
		...details,
		runId,
		background: true,
		outputPath,
	};
}

function markControlDetails<T extends SubagentDetails>(
	details: T,
	controlAction: SubagentControlAction,
	elapsedMs?: number,
): T {
	return {
		...details,
		...(elapsedMs !== undefined ? { elapsedMs } : {}),
		controlAction,
	};
}

function formatBatchHeadline(details: SubagentBatchDetails, elapsed: string, usageText: string): string {
	let done = 0;
	let running = 0;
	let pending = 0;
	let failed = 0;
	for (const item of details.tasks) {
		if (item.status === "completed" || item.status === "max-turns") done += 1;
		else if (item.status === "running") running += 1;
		else if (item.status === "pending") pending += 1;
		else if (item.status === "failed") failed += 1;
	}
	const segs = [`Parallel (${details.tasks.length} tasks)`, `${done}/${details.tasks.length} done`];
	if (running > 0) segs.push(`${running} running`);
	if (pending > 0) segs.push(`${pending} pending`);
	if (failed > 0) segs.push(`${failed} failed`);
	segs.push(elapsed);
	if (usageText) segs.push(usageText);
	return segs.join(" · ");
}

function formatSingleHeadline(details: SubagentRunDetails, elapsed: string, usageText: string): string {
	const segs = [details.roleLabel];
	if (details.resolvedModel) {
		segs.push(
			details.resolvedThinking
				? `${details.resolvedModel}:${details.resolvedThinking}`
				: details.resolvedModel,
		);
	}
	if (details.turns > 0) segs.push(`${details.turns} turn${details.turns === 1 ? "" : "s"}`);
	if (details.toolCalls > 0) {
		segs.push(`${details.toolCalls} tool${details.toolCalls === 1 ? "" : "s"}`);
	}
	segs.push(elapsed);
	if (usageText) segs.push(usageText);
	return segs.join(" · ");
}

function formatDetailsHeadline(details: SubagentDetails, elapsedOverride?: number): string {
	const elapsed = formatCompactDuration(elapsedOverride ?? details.elapsedMs);
	const usageText = formatUsageSegments(details.usage).join(" · ");
	return isSubagentBatchDetails(details)
		? formatBatchHeadline(details, elapsed, usageText)
		: formatSingleHeadline(details, elapsed, usageText);
}

function appendStepsMarkdown(lines: string[], steps: readonly SubagentToolStep[]): void {
	if (steps.length === 0) return;
	lines.push("## Steps");
	for (const step of steps) {
		lines.push(`- [${step.status}] ${step.summary}`);
	}
	lines.push("");
}

/**
 * Формирует полный Markdown-документ фонового запуска `Subagent` для записи в `outputPath`.
 */
export function formatBackgroundOutputDocument(
	details: SubagentDetails,
	settledFullReport?: string,
): string {
	const lines: string[] = [
		`# Subagent Background Run (${details.runId ?? "pending"})`,
		"",
		`- Status: ${details.status}`,
		`- Summary: ${formatDetailsHeadline(details)}`,
	];
	if (details.outputPath) {
		lines.push(`- Output path: ${details.outputPath}`);
	}
	lines.push("");

	if (isSubagentBatchDetails(details)) {
		if (settledFullReport !== undefined) {
			lines.push("## Output", "", settledFullReport);
			return lines.join("\n");
		}
		for (const item of details.tasks) {
			lines.push(`## Task #${item.index + 1} — ${item.roleLabel} (${item.status})`, "");
			lines.push(item.task, "");
			appendStepsMarkdown(lines, item.steps);
			if (item.errorMessage) {
				lines.push(`Error: ${item.errorMessage}`, "");
			}
			if (item.finalOutput.trim()) {
				lines.push(item.finalOutput.trim(), "");
			}
		}
		return lines.join("\n");
	}

	lines.push("## Task", "", details.task, "");
	appendStepsMarkdown(lines, details.steps);
	if (settledFullReport !== undefined) {
		lines.push("## Output", "", settledFullReport);
		return lines.join("\n");
	}
	if (details.errorMessage) {
		lines.push("## Error", "", details.errorMessage, "");
	}
	if (details.finalOutput.trim()) {
		lines.push("## Partial Output", "", details.finalOutput.trim());
	}
	return lines.join("\n");
}

/**
 * Формирует лаконичный ответ `tool_result` при запуске `subagent` с `run_in_background: true`.
 */
export function formatBackgroundLaunchText(details: SubagentDetails): string {
	const target = isSubagentBatchDetails(details)
		? `parallel batch (${details.tasks.length} task${details.tasks.length === 1 ? "" : "s"})`
		: `${details.roleLabel} Subagent`;
	return [
		`Launched ${target} in the background.`,
		`- runId: ${details.runId}`,
		`- status: running`,
		`- outputPath: ${details.outputPath}`,
		"",
		'Completion will automatically wake the session with the condensed report—never poll `action: "status"` or sleep in a loop.',
	].join("\n");
}

/**
 * Формирует сообщение пробуждения сессии при естественном завершении фонового `Subagent`.
 */
export function formatBackgroundWakeupContent(
	details: SubagentDetails,
	condensedReport: string,
): string {
	return [
		`Background Subagent run \`${details.runId}\` settled with status \`${details.status}\` (${formatDetailsHeadline(details)}; outputPath: ${details.outputPath}).`,
		"",
		condensedReport,
	].join("\n");
}

function formatUserCancelledContextText(details: SubagentDetails): string {
	return `Background Subagent run \`${details.runId}\` was stopped by the user (${formatDetailsHeadline(details)}; status: aborted; outputPath: ${details.outputPath}).`;
}

function formatRunningProgressPreview(details: SubagentDetails): string {
	if (isSubagentBatchDetails(details)) {
		return details.tasks
			.map((item) => {
				const active = item.activeTool ? ` (${item.activeTool.summary})` : "";
				return `- #${item.index + 1} ${item.roleLabel}: ${item.status}${active}`;
			})
			.join("\n");
	}
	const lines: string[] = [];
	if (details.activeTool) {
		lines.push(`Active step: ${details.activeTool.summary}`);
	}
	for (const recent of details.steps.slice(-3)) {
		lines.push(`- [${recent.status}] ${recent.summary}`);
	}
	if (details.finalOutput.trim()) {
		lines.push("", details.finalOutput.trim().slice(0, 2_000));
	}
	return lines.join("\n");
}

function formatBackgroundStatusReport(entry: BackgroundRunEntry, liveElapsed: number): string {
	const header = [
		`Background Subagent \`${entry.runId}\` — status: \`${entry.details.status}\``,
		`Summary: ${formatDetailsHeadline(entry.details, liveElapsed)}`,
		`outputPath: ${entry.outputPath}`,
	];
	if (entry.details.status === "running") {
		const preview = formatRunningProgressPreview(entry.details);
		return preview ? [...header, "", preview].join("\n") : header.join("\n");
	}
	const body =
		entry.settledInlineReport ??
		(isSubagentBatchDetails(entry.details) ? "" : entry.details.finalOutput.trim());
	return body ? [...header, "", body].join("\n") : header.join("\n");
}

function notifyEntrySubscribers(entry: BackgroundRunEntry): void {
	for (const listener of [...entry.subscribers]) {
		listener();
	}
}

function buildAbortedBackgroundDetails(
	current: SubagentDetails,
	elapsedMs: number,
): SubagentDetails {
	if (isSubagentBatchDetails(current)) {
		const tasks: SubagentBatchItemDetails[] = current.tasks.map((item) =>
			item.status === "running" || item.status === "pending"
				? { ...item, activeTool: undefined, status: "aborted" }
				: item,
		);
		return {
			...current,
			status: "aborted",
			elapsedMs,
			tasks,
		};
	}
	return {
		...current,
		status: "aborted",
		activeTool: undefined,
		elapsedMs,
	};
}

/**
 * Создаёт начальный снимок `SubagentBatchDetails` для фонового батча `tasks[]`.
 */
export function createInitialBatchBackgroundDetails(
	items: readonly SubagentBatchItemDetails[],
): SubagentBatchDetails {
	return {
		mode: "batch",
		status: "running",
		planMode: items.some((item) => item.planMode),
		elapsedMs: 0,
		usage: createEmptySubagentUsage(),
		tasks: [...items],
	};
}

/**
 * Возвращает список идентификаторов активных (`running`) фоновых запусков текущей сессии.
 */
export function getActiveBackgroundRunIds(): string[] {
	const state = getRegistryState();
	const ids: string[] = [];
	for (const entry of state.runs.values()) {
		if (!entry.settled) {
			ids.push(entry.runId);
		}
	}
	return ids;
}

export interface LaunchBackgroundRunOptions {
	readonly initialDetails: SubagentDetails;
	readonly controller: AbortController;
	readonly completionPromise: Promise<void>;
	readonly createSink: (runId: string, initialContent: string) => SubagentOutputSink;
	readonly sendWakeup: SubagentWakeupSender;
}

export type LaunchBackgroundRunResult =
	| {
			readonly ok: true;
			readonly runId: string;
			readonly outputPath: string;
			readonly details: SubagentDetails;
	  }
	| { readonly ok: false; readonly error: string };

/**
 * Проверяет лимит в 4 одновременных фоновых запуска, выделяет `runId`, создаёт `outputPath` и регистрирует запуск.
 */
export function launchBackgroundRunInRegistry(
	options: LaunchBackgroundRunOptions,
): LaunchBackgroundRunResult {
	const state = getRegistryState();
	const activeIds = getActiveBackgroundRunIds();
	if (activeIds.length >= MAX_BACKGROUND_SUBAGENT_RUNS) {
		return {
			ok: false,
			error: `Maximum of ${MAX_BACKGROUND_SUBAGENT_RUNS} concurrent background Subagent runs reached (active runIds: ${activeIds.join(", ")}). Wait for a background run to finish or cancel one with \`action: "cancel"\`.`,
		};
	}

	const runId = allocateRunId(state);
	const preSinkDetails = { ...options.initialDetails, runId, background: true };
	const sink = options.createSink(runId, formatBackgroundOutputDocument(preSinkDetails));
	const details = stampBackgroundDetails(options.initialDetails, runId, sink.outputPath);
	sink.write(formatBackgroundOutputDocument(details));

	const entry: BackgroundRunEntry = {
		runId,
		launchEpoch: state.sessionEpoch,
		startedAt: Date.now(),
		outputPath: sink.outputPath,
		sink,
		controller: options.controller,
		completionPromise: options.completionPromise,
		sendWakeup: options.sendWakeup,
		subscribers: new Set(),
		settled: false,
		details,
	};
	state.runs.set(runId, entry);

	return {
		ok: true,
		runId,
		outputPath: sink.outputPath,
		details,
	};
}

/**
 * Обновляет живой прогресс фонового запуска, сбрасывает снимок в `outputPath` и инвалидирует карточку.
 */
export function updateBackgroundRunProgress(runId: string, nextDetails: SubagentDetails): void {
	const state = getRegistryState();
	const entry = state.runs.get(runId);
	if (
		!entry ||
		entry.launchEpoch !== state.sessionEpoch ||
		entry.cancelOrigin !== undefined ||
		entry.settled
	) {
		return;
	}
	const stamped: SubagentDetails = {
		...stampBackgroundDetails(nextDetails, entry.runId, entry.outputPath),
		status: "running",
	};
	entry.details = stamped;
	entry.sink.write(formatBackgroundOutputDocument(stamped));
	notifyEntrySubscribers(entry);
}

/**
 * Завершает фоновый запуск естественным исходом (`completed`, `failed`, `max-turns`), сбрасывает полный отчёт
 * в `outputPath`, усекает inline-пробуждение > 100 000 символов до 8 000 символов и отправляет `followUp`.
 */
export function settleBackgroundRunNaturally(
	runId: string,
	settledDetails: SubagentDetails,
	fullReportText: string,
): void {
	const state = getRegistryState();
	const entry = state.runs.get(runId);
	if (!entry || entry.launchEpoch !== state.sessionEpoch) {
		return;
	}
	if (entry.cancelOrigin !== undefined || entry.settled) {
		return;
	}
	entry.settled = true;

	const baseStamped = stampBackgroundDetails(settledDetails, entry.runId, entry.outputPath);
	entry.sink.write(formatBackgroundOutputDocument(baseStamped, fullReportText));

	const spilled = applyOutputSpill(fullReportText, () => entry.outputPath);
	const withSpillMeta: SubagentDetails = spilled.persistedOutputPath
		? {
				...baseStamped,
				persistedOutputPath: entry.outputPath,
				totalOutputChars: spilled.totalOutputChars,
			}
		: baseStamped;

	entry.details = withSpillMeta;
	entry.settledInlineReport = spilled.text;
	notifyEntrySubscribers(entry);
	entry.subscribers.clear();

	entry.sendWakeup(
		{
			customType: SUBAGENT_NOTIFICATION_CUSTOM_TYPE,
			content: formatBackgroundWakeupContent(withSpillMeta, spilled.text),
			display: true,
			details: withSpillMeta,
		},
		{ triggerTurn: true, deliverAs: "followUp" },
	);
}

export type BackgroundControlResult =
	| { readonly ok: true; readonly details: SubagentDetails; readonly text: string }
	| { readonly ok: false; readonly error: string };

/**
 * Неблокирующее чтение текущего состояния фонового запуска (`action: "status"`).
 */
export function getBackgroundStatusResult(
	runId: string,
	now = Date.now(),
): BackgroundControlResult {
	const entry = getRegistryState().runs.get(runId);
	if (!entry) {
		return {
			ok: false,
			error: `Unknown background Subagent runId "${runId}". Use \`action: "list"\` to inspect runs in this session.`,
		};
	}
	const liveElapsed =
		entry.details.status === "running"
			? Math.max(entry.details.elapsedMs, now - entry.startedAt)
			: entry.details.elapsedMs;
	return {
		ok: true,
		details: markControlDetails(entry.details, "status", liveElapsed),
		text: formatBackgroundStatusReport(entry, liveElapsed),
	};
}

/**
 * Неблокирующий список всех фоновых запусков текущей сессии (`action: "list"`).
 */
export function getBackgroundListResult(now = Date.now()): { readonly text: string } {
	const entries = [...getRegistryState().runs.values()];
	if (entries.length === 0) {
		return { text: "No background Subagent runs in the current session." };
	}
	const lines = [`Background Subagent runs (${entries.length}):`];
	for (const entry of entries) {
		const mode = isSubagentBatchDetails(entry.details) ? "batch" : "single";
		const target = isSubagentBatchDetails(entry.details)
			? `${entry.details.tasks.length} tasks`
			: entry.details.roleLabel;
		const elapsed =
			entry.details.status === "running"
				? Math.max(entry.details.elapsedMs, now - entry.startedAt)
				: entry.details.elapsedMs;
		lines.push(
			`- \`${entry.runId}\` [${mode} · ${target}] — status: \`${entry.details.status}\` · ${formatCompactDuration(elapsed)} · outputPath: ${entry.outputPath}`,
		);
	}
	return { text: lines.join("\n") };
}

/**
 * Отмена фонового запуска моделью (`action: "cancel"`): завершает группу процессов без дублирующего `sendMessage`.
 */
export async function cancelBackgroundRunByModel(runId: string): Promise<BackgroundControlResult> {
	const state = getRegistryState();
	const entry = state.runs.get(runId);
	if (!entry) {
		return {
			ok: false,
			error: `Unknown background Subagent runId "${runId}". Use \`action: "list"\` to inspect runs in this session.`,
		};
	}
	if (entry.settled) {
		return {
			ok: true,
			details: markControlDetails(entry.details, "cancel"),
			text: formatBackgroundStatusReport(entry, entry.details.elapsedMs),
		};
	}

	entry.settled = true;
	entry.cancelOrigin = "model";
	const abortedDetails = buildAbortedBackgroundDetails(entry.details, Date.now() - entry.startedAt);
	entry.details = abortedDetails;
	entry.settledInlineReport = "[Subagent was cancelled before completing.]";
	entry.sink.write(formatBackgroundOutputDocument(abortedDetails, entry.settledInlineReport));
	notifyEntrySubscribers(entry);
	entry.subscribers.clear();

	entry.controller.abort();
	await entry.completionPromise;

	return {
		ok: true,
		details: markControlDetails(entry.details, "cancel"),
		text: formatBackgroundStatusReport(entry, entry.details.elapsedMs),
	};
}

/**
 * Пользовательская остановка `[Stop]` на карточке: прерывает дочернюю группу процессов, обновляет карточку в `aborted`
 * и записывает отмену в контекст сессии с `triggerTurn: false` без запуска внеочередного хода LLM.
 */
export function stopBackgroundRunByUser(runId: string): boolean {
	const state = getRegistryState();
	const entry = state.runs.get(runId);
	if (!entry || entry.launchEpoch !== state.sessionEpoch || entry.settled) {
		return false;
	}

	entry.settled = true;
	entry.cancelOrigin = "user";
	const abortedDetails = buildAbortedBackgroundDetails(entry.details, Date.now() - entry.startedAt);
	entry.details = abortedDetails;
	entry.settledInlineReport = "[Subagent was stopped by the user before completing.]";
	entry.sink.write(formatBackgroundOutputDocument(abortedDetails, entry.settledInlineReport));
	notifyEntrySubscribers(entry);
	entry.subscribers.clear();

	entry.controller.abort();
	entry.sendWakeup(
		{
			customType: SUBAGENT_NOTIFICATION_CUSTOM_TYPE,
			content: formatUserCancelledContextText(abortedDetails),
			display: false,
			details: abortedDetails,
		},
		{ triggerTurn: false },
	);
	return true;
}

/**
 * Возвращает неизменяемую ссылку на актуальный `SubagentDetails` фонового запуска для референсного кэша карточки (ADR-0008).
 */
export function getLiveBackgroundCardDetails(runId: string | undefined): SubagentDetails | undefined {
	if (!runId) return undefined;
	return getRegistryState().runs.get(runId)?.details;
}

/**
 * Проверяет, активен ли фоновый запуск в текущей сессии и доступен ли он для остановки кнопкой `[Stop]`.
 */
export function isBackgroundRunStoppable(runId: string | undefined): boolean {
	if (!runId) return false;
	const state = getRegistryState();
	const entry = state.runs.get(runId);
	return Boolean(entry && entry.launchEpoch === state.sessionEpoch && !entry.settled);
}

/**
 * Подписывает живую карточку транскрипта на обновления фонового запуска `runId`.
 */
export function subscribeBackgroundRun(runId: string, listener: () => void): () => void {
	const entry = getRegistryState().runs.get(runId);
	if (!entry || entry.settled) {
		return () => {};
	}
	entry.subscribers.add(listener);
	return () => {
		entry.subscribers.delete(listener);
	};
}

/**
 * Привязывает реестр к идентификатору сессии и очищает фоновые процессы при переключении сессии.
 */
export function syncBackgroundRegistrySession(
	sessionId: string | undefined,
	isSwitchEvent: boolean,
): void {
	const state = getRegistryState();
	const switched =
		isSwitchEvent ||
		(state.activeSessionId !== undefined &&
			sessionId !== undefined &&
			state.activeSessionId !== sessionId);
	if (switched) {
		resetBackgroundRunsForSessionBoundary();
	}
	state.activeSessionId = sessionId;
}

/**
 * Завершает все активные фоновые группы процессов (`SIGTERM` → `SIGKILL`), сбрасывает состояние сессии
 * и блокирует поздние уведомления завершения.
 */
export function resetBackgroundRunsForSessionBoundary(): void {
	const state = getRegistryState();
	state.sessionEpoch += 1;
	state.activeSessionId = undefined;
	const entries = [...state.runs.values()];
	state.runs.clear();

	for (const entry of entries) {
		if (!entry.settled) {
			entry.settled = true;
			entry.cancelOrigin = "model";
			entry.details = buildAbortedBackgroundDetails(
				entry.details,
				Date.now() - entry.startedAt,
			);
			entry.controller.abort();
			notifyEntrySubscribers(entry);
		}
		entry.subscribers.clear();
	}
}
