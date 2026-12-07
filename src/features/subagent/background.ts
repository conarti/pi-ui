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
	type SubagentToolStep,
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

interface QueuedSubagentWakeup {
	readonly epoch: number;
	readonly message: SubagentWakeupMessage;
	readonly options: SubagentWakeupOptions;
}

interface BackgroundRunEntry {
	readonly runId: string;
	readonly launchEpoch: number;
	readonly startedAt: number;
	readonly outputPath: string;
	readonly sink: SubagentOutputSink;
	readonly controller: AbortController;
	readonly completionPromise: Promise<void>;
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
	activeWakeupSender: SubagentWakeupSender | undefined;
	reloadSuspended: boolean;
	compactionActive: boolean;
	pendingWakeups: QueuedSubagentWakeup[];
	flushTimer: ReturnType<typeof setTimeout> | undefined;
	cardClockSync?: () => void;
	readonly runs: Map<string, BackgroundRunEntry>;
}

function getRegistryState(): BackgroundRegistryState {
	const state = getGlobalSlot<BackgroundRegistryState>(BACKGROUND_REGISTRY_KEY, () => ({
		sessionEpoch: 1,
		nextSequence: 0,
		activeSessionId: undefined,
		activeWakeupSender: undefined,
		reloadSuspended: false,
		compactionActive: false,
		pendingWakeups: [],
		flushTimer: undefined,
		cardClockSync: undefined,
		runs: new Map<string, BackgroundRunEntry>(),
	}));
	/* Defensive fallback if an older hot-reloaded registry slot predated wakeup deferral fields */
	if (!Array.isArray(state.pendingWakeups)) {
		state.pendingWakeups = [];
	}
	if (typeof state.reloadSuspended !== "boolean") {
		state.reloadSuspended = false;
	}
	if (typeof state.compactionActive !== "boolean") {
		state.compactionActive = false;
	}
	clearLegacyCardClockTimer(state);
	return state;
}

function clearLegacyCardClockTimer(state: BackgroundRegistryState): void {
	const legacy = state as BackgroundRegistryState & {
		cardClockTimer?: ReturnType<typeof setInterval>;
	};
	if (legacy.cardClockTimer === undefined) return;
	clearInterval(legacy.cardClockTimer);
	legacy.cardClockTimer = undefined;
}

function clearPendingFlushTimer(state: BackgroundRegistryState): void {
	if (state.flushTimer !== undefined) {
		clearTimeout(state.flushTimer);
		state.flushTimer = undefined;
	}
}

function isRunningCurrentEpoch(
	state: BackgroundRegistryState,
	entry: BackgroundRunEntry,
): boolean {
	return (
		entry.launchEpoch === state.sessionEpoch &&
		!entry.settled &&
		entry.details.status === "running"
	);
}

function hasRunningSubscribedCard(state: BackgroundRegistryState): boolean {
	for (const entry of state.runs.values()) {
		if (isRunningCurrentEpoch(state, entry) && entry.subscribers.size > 0) return true;
	}
	return false;
}

function syncRunningCardClock(state: BackgroundRegistryState): void {
	state.cardClockSync?.();
}

/**
 * Registers the UI repaint callback for running background cards.
 * The registry must not import `requestRender` (ADR-0010).
 */
export function bindSubagentCardClock(sync: () => void): () => void {
	const state = getRegistryState();
	const previous = state.cardClockSync;
	state.cardClockSync = sync;
	sync();
	return () => {
		const current = getRegistryState();
		if (current.cardClockSync !== sync) return;
		current.cardClockSync = previous;
		previous?.();
	};
}

/**
 * Returns whether a current-epoch running background card has at least one subscriber.
 */
export function hasRunningBackgroundCardSubscribers(): boolean {
	return hasRunningSubscribedCard(getRegistryState());
}

function clearEntrySubscribers(entry: BackgroundRunEntry): void {
	entry.subscribers.clear();
	syncRunningCardClock(getRegistryState());
}

function canDispatchWakeupNow(state: BackgroundRegistryState): boolean {
	return Boolean(state.activeWakeupSender) && !state.reloadSuspended && !state.compactionActive;
}

function flushBufferedWakeups(state: BackgroundRegistryState): void {
	while (state.pendingWakeups.length > 0) {
		if (!canDispatchWakeupNow(state)) {
			return;
		}
		const next = state.pendingWakeups.shift();
		if (!next) {
			return;
		}
		if (next.epoch !== state.sessionEpoch) {
			continue;
		}
		state.activeWakeupSender?.(next.message, next.options);
	}
}

function scheduleBufferedWakeupFlush(state: BackgroundRegistryState): void {
	if (state.pendingWakeups.length === 0 || !canDispatchWakeupNow(state)) {
		return;
	}
	if (state.flushTimer !== undefined) {
		return;
	}
	const timer = setTimeout(() => {
		state.flushTimer = undefined;
		flushBufferedWakeups(state);
	}, 0);
	timer.unref?.();
	state.flushTimer = timer;
}

function dispatchOrQueueWakeup(
	state: BackgroundRegistryState,
	epoch: number,
	message: SubagentWakeupMessage,
	options: SubagentWakeupOptions,
): void {
	if (epoch !== state.sessionEpoch) {
		return;
	}
	const shouldBuffer =
		!canDispatchWakeupNow(state) ||
		state.flushTimer !== undefined ||
		state.pendingWakeups.length > 0;
	if (shouldBuffer) {
		state.pendingWakeups.push({ epoch, message, options });
		if (canDispatchWakeupNow(state)) {
			scheduleBufferedWakeupFlush(state);
		}
		return;
	}
	state.activeWakeupSender?.(message, options);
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

function settleRunningStepsOnAbort(
	steps: readonly SubagentToolStep[],
): readonly SubagentToolStep[] {
	return steps.some((step) => step.status === "running")
		? steps.map((step) => (step.status === "running" ? { ...step, status: "error" } : step))
		: steps;
}

function buildAbortedBackgroundDetails(
	current: SubagentDetails,
	elapsedMs: number,
): SubagentDetails {
	if (isSubagentBatchDetails(current)) {
		const tasks: SubagentBatchItemDetails[] = current.tasks.map((item) =>
			item.status === "running" || item.status === "pending"
				? {
						...item,
						activeTool: undefined,
						steps: settleRunningStepsOnAbort(item.steps),
						status: "aborted",
					}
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
		steps: settleRunningStepsOnAbort(current.steps),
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

const SESSION_BOUNDARY_ABORT_NOTE =
	"[Subagent was aborted because the parent session ended or switched before completing.]";

function abortBackgroundEntry(
	entry: BackgroundRunEntry,
	origin: CancelOrigin,
	inlineReport: string,
): SubagentDetails {
	entry.settled = true;
	entry.cancelOrigin = origin;
	const abortedDetails = buildAbortedBackgroundDetails(
		entry.details,
		Date.now() - entry.startedAt,
	);
	entry.details = abortedDetails;
	entry.settledInlineReport = inlineReport;
	entry.sink.write(formatBackgroundOutputDocument(abortedDetails, inlineReport));
	notifyEntrySubscribers(entry);
	clearEntrySubscribers(entry);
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
	readonly sendWakeup?: SubagentWakeupSender;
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

	if (options.sendWakeup && !state.activeWakeupSender && !state.reloadSuspended) {
		state.activeWakeupSender = options.sendWakeup;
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
	clearEntrySubscribers(entry);

	dispatchOrQueueWakeup(
		state,
		entry.launchEpoch,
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
	dispatchOrQueueWakeup(
		state,
		entry.launchEpoch,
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
 * Wall-clock elapsed for a current-epoch running background launch, or undefined when the card must keep baked `elapsedMs`.
 */
export function getRunningBackgroundElapsedMs(
	runId: string | undefined,
	now = Date.now(),
): number | undefined {
	if (!runId) return undefined;
	const state = getRegistryState();
	const entry = state.runs.get(runId);
	if (!entry || !isRunningCurrentEpoch(state, entry)) return undefined;
	return Math.max(entry.details.elapsedMs, now - entry.startedAt);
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
	syncRunningCardClock(getRegistryState());
	return () => {
		entry.subscribers.delete(listener);
		syncRunningCardClock(getRegistryState());
	};
}

/**
 * Binds the registry-level wakeup sender without lifting an active reload suspension.
 */
export function bindBackgroundWakeupSender(sender: SubagentWakeupSender): void {
	getRegistryState().activeWakeupSender = sender;
}

/**
 * Suspends wakeup dispatch and clears stale UI card subscribers across `/reload` while preserving
 * detached child processes, run records, and the current `sessionEpoch`.
 */
export function suspendBackgroundRegistryForReload(): void {
	const state = getRegistryState();
	state.reloadSuspended = true;
	state.activeWakeupSender = undefined;
	state.compactionActive = false;
	clearPendingFlushTimer(state);
	for (const entry of state.runs.values()) {
		entry.subscribers.clear();
	}
	syncRunningCardClock(state);
}

/**
 * Rebinds the active wakeup sender on `session_start`, lifts reload suspension, and schedules
 * a deferred flush for any wakeups buffered during the reload gap.
 */
export function resumeBackgroundWakeupDelivery(sender: SubagentWakeupSender): void {
	const state = getRegistryState();
	state.activeWakeupSender = sender;
	state.reloadSuspended = false;
	scheduleBufferedWakeupFlush(state);
}

/**
 * Buffers outgoing background wakeup notifications while session compaction is in progress.
 */
export function beginBackgroundCompactionDeferral(): void {
	const state = getRegistryState();
	state.compactionActive = true;
	clearPendingFlushTimer(state);
}

/**
 * Releases compaction deferral and schedules a deferred macrotask flush so Pi finishes clearing
 * compaction state and all `session_compact` / `session_compact_failed` handlers complete first.
 */
export function endBackgroundCompactionDeferral(): void {
	const state = getRegistryState();
	state.compactionActive = false;
	scheduleBufferedWakeupFlush(state);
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
 * Terminates all active background process groups (`SIGTERM` -> `SIGKILL`), flushes terminal
 * `aborted` status to each active run's `outputPath`, discards buffered wakeups, and clears session state.
 */
export function resetBackgroundRunsForSessionBoundary(): void {
	const state = getRegistryState();
	state.sessionEpoch += 1;
	state.activeSessionId = undefined;
	state.activeWakeupSender = undefined;
	state.reloadSuspended = false;
	state.compactionActive = false;
	clearPendingFlushTimer(state);
	state.pendingWakeups.length = 0;
	const entries = [...state.runs.values()];
	state.runs.clear();

	for (const entry of entries) {
		if (!entry.settled) {
			abortBackgroundEntry(entry, "model", SESSION_BOUNDARY_ABORT_NOTE);
		}
		entry.subscribers.clear();
	}
	syncRunningCardClock(state);
}
