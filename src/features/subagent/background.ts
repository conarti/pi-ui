import { getGlobalSlot } from "../../shared/global-slot.ts";
import {
	formatBackgroundAutoDetachText,
	formatBackgroundLaunchText,
	formatBackgroundListReport,
	formatBackgroundOutputDocument,
	formatBackgroundStatusReport,
	formatBackgroundWakeupContent,
	formatUserCancelledContextText,
} from "./background-format.ts";
import {
	applyOutputSpill,
	createEmptySubagentUsage,
	isSubagentBatchDetails,
	MAX_BACKGROUND_SUBAGENT_RUNS,
	type SubagentBatchDetails,
	type SubagentBatchItemDetails,
	type SubagentControlAction,
	type SubagentDetails,
} from "./core.ts";

export { formatBackgroundAutoDetachText, formatBackgroundLaunchText };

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

function buildUnexpectedFailureDetails(
	current: SubagentDetails,
	elapsedMs: number,
	errorMessage: string,
): SubagentDetails {
	if (isSubagentBatchDetails(current)) {
		const tasks: SubagentBatchItemDetails[] = current.tasks.map((item) =>
			item.status === "running" || item.status === "pending"
				? { ...item, activeTool: undefined, status: "failed", errorMessage }
				: item,
		);
		return {
			...current,
			status: "failed",
			elapsedMs,
			tasks,
		};
	}
	return {
		...current,
		status: "failed",
		activeTool: undefined,
		elapsedMs,
		errorMessage,
	};
}

function abortBackgroundEntry(
	entry: BackgroundRunEntry,
	origin: CancelOrigin,
	inlineReport?: string,
): SubagentDetails {
	entry.settled = true;
	entry.cancelOrigin = origin;
	const abortedDetails = buildAbortedBackgroundDetails(
		entry.details,
		Date.now() - entry.startedAt,
	);
	entry.details = abortedDetails;
	if (inlineReport !== undefined) {
		entry.settledInlineReport = inlineReport;
		entry.sink.write(formatBackgroundOutputDocument(abortedDetails, inlineReport));
	}
	notifyEntrySubscribers(entry);
	entry.subscribers.clear();
	entry.controller.abort();
	return abortedDetails;
}

/**
 * Creates the initial `SubagentBatchDetails` snapshot for a background `tasks[]` batch.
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
 * Returns the active (`running`) background `Subagent` `runId`s in the current session.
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
	readonly allowOverCap?: boolean;
	readonly startedAt?: number;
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
 * Enforces the 4-run background concurrency cap, allocates `runId`, creates `outputPath`, and registers the run.
 */
export function launchBackgroundRunInRegistry(
	options: LaunchBackgroundRunOptions,
): LaunchBackgroundRunResult {
	const state = getRegistryState();
	const activeIds = getActiveBackgroundRunIds();
	if (options.allowOverCap !== true && activeIds.length >= MAX_BACKGROUND_SUBAGENT_RUNS) {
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
		startedAt: options.startedAt ?? Date.now(),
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
 * Updates live progress for a background run, flushes `outputPath`, and invalidates subscribed TUI cards.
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
 * Settles a background run on natural completion (`completed`, `failed`, `max-turns`), flushes the full report
 * to `outputPath`, spills inline wakeups > 100,000 chars to an 8,000-char preview, and delivers `followUp`.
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

/**
 * Releases the concurrency slot and persists failure details to `outputPath` if a detached promise rejects unexpectedly.
 */
export function failBackgroundRunUnexpectedly(runId: string, rawError: unknown): void {
	const state = getRegistryState();
	const entry = state.runs.get(runId);
	if (!entry || entry.launchEpoch !== state.sessionEpoch || entry.settled) {
		return;
	}
	const message = rawError instanceof Error ? rawError.message : String(rawError);
	const failedDetails = buildUnexpectedFailureDetails(
		entry.details,
		Date.now() - entry.startedAt,
		message,
	);
	settleBackgroundRunNaturally(runId, failedDetails, `Subagent failed (${message}).`);
}

export type BackgroundControlResult =
	| { readonly ok: true; readonly details: SubagentDetails; readonly text: string }
	| { readonly ok: false; readonly error: string };

/**
 * Non-blocking status snapshot lookup for `action: "status"`.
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
 * Non-blocking listing of all background runs in the current session (`action: "list"`).
 */
export function getBackgroundListResult(now = Date.now()): { readonly text: string } {
	const entries = [...getRegistryState().runs.values()];
	return { text: formatBackgroundListReport(entries, now) };
}

/**
 * Model-initiated cancellation (`action: "cancel"`): terminates the child process group without a duplicate wakeup.
 */
export async function cancelBackgroundRunByModel(runId: string): Promise<BackgroundControlResult> {
	const entry = getRegistryState().runs.get(runId);
	if (!entry) {
		return {
			ok: false,
			error: `Unknown background Subagent runId "${runId}". Use \`action: "list"\` to inspect runs in this session.`,
		};
	}
	if (!entry.settled) {
		abortBackgroundEntry(entry, "model", "[Subagent was cancelled before completing.]");
		await entry.completionPromise;
	}
	return {
		ok: true,
		details: markControlDetails(entry.details, "cancel"),
		text: formatBackgroundStatusReport(entry, entry.details.elapsedMs),
	};
}

/**
 * User-initiated `[Stop]` click: terminates the child process group, updates the launch card to `aborted`,
 * and records cancellation in session context with `triggerTurn: false`.
 */
export function stopBackgroundRunByUser(runId: string): boolean {
	const state = getRegistryState();
	const entry = state.runs.get(runId);
	if (!entry || entry.launchEpoch !== state.sessionEpoch || entry.settled) {
		return false;
	}

	const abortedDetails = abortBackgroundEntry(
		entry,
		"user",
		"[Subagent was stopped by the user before completing.]",
	);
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
 * Returns the immutable `SubagentDetails` reference for referential card render caching (`ADR-0008`).
 */
export function getLiveBackgroundCardDetails(runId: string | undefined): SubagentDetails | undefined {
	if (!runId) return undefined;
	return getRegistryState().runs.get(runId)?.details;
}

/**
 * Returns `true` when `runId` is active in the current session and eligible for user `[Stop]`.
 */
export function isBackgroundRunStoppable(runId: string | undefined): boolean {
	if (!runId) return false;
	const state = getRegistryState();
	const entry = state.runs.get(runId);
	return Boolean(entry && entry.launchEpoch === state.sessionEpoch && !entry.settled);
}

/**
 * Subscribes a live transcript card to state transitions on `runId`.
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
 * Binds the registry to the active session ID and tears down background runs on session switch.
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
 * Terminates all active background process groups (`SIGTERM` -> `SIGKILL`), clears session state,
 * and suppresses late completion wakeups.
 */
export function resetBackgroundRunsForSessionBoundary(): void {
	const state = getRegistryState();
	state.sessionEpoch += 1;
	state.activeSessionId = undefined;
	const entries = [...state.runs.values()];
	state.runs.clear();

	for (const entry of entries) {
		if (!entry.settled) {
			abortBackgroundEntry(entry, "model");
		}
		entry.subscribers.clear();
	}
}
