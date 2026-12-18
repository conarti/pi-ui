import {
	clampInstantToWindow,
	isPositiveCount,
	isRecord,
	isValidMs,
	readTrimmedString,
	type ResponseMetricsData,
} from "./telemetry.ts";

const REPLAY_TOOL_WAIT_THRESHOLD_MS = 50;

export type BranchLookup = readonly unknown[] | (() => readonly unknown[] | undefined);

/**
 * Автомат потокового сбора таймингов шагов ассистента для `Response Metrics`
 * с инъекцией часов для детерминированного тестирования без реальных задержек.
 */
export interface ResponseMetricsRecorder {
	reset(): void;
	onAgentStart(nowMs?: number): void;
	onTurnStart(thinkingLevel?: string): void;
	onMessageStart(message: unknown, nowMs?: number): void;
	onMessageUpdate(message: unknown, assistantMessageEvent: unknown, nowMs?: number): void;
	onToolExecutionStart(nowMs?: number): void;
	onToolExecutionEnd(nowMs?: number): void;
	onMessageEnd(message: unknown, branch: BranchLookup, nowMs?: number): void;
	onTurnEnd(message: unknown): ResponseMetricsData | undefined;
}

interface ActiveStepTiming {
	timestamp: number;
	firstContentAt?: number;
	firstTextAt?: number;
	lastContentAt?: number;
	lastToolcallDeltaAt?: number;
	replayToolWaitMs: number;
	toolExecutionStartedAt?: number;
	toolExecutionMs: number;
	streamedThinkingChars: number;
	streamDeltaCount: number;
}

interface FinalizedStepTiming {
	timestamp: number;
	completedAt: number;
	firstContentAt?: number;
	firstTextAt?: number;
	lastContentAt?: number;
	toolExecutionMs?: number;
	streamedThinkingChars: number;
	streamDeltaCount: number;
	timeSinceUserMs?: number;
}

function isStreamDeltaSubEvent(subEvent: Record<string, unknown>): subEvent is Record<string, unknown> & {
	type: "thinking_delta" | "text_delta" | "toolcall_delta";
	delta: string;
} {
	const kind = subEvent.type;
	if (kind !== "thinking_delta" && kind !== "text_delta" && kind !== "toolcall_delta") {
		return false;
	}
	return typeof subEvent.delta === "string" && subEvent.delta.length > 0;
}

function isContentEndSubEvent(subEvent: Record<string, unknown>): boolean {
	if (subEvent.type !== "text_end" && subEvent.type !== "thinking_end") {
		return false;
	}
	return typeof subEvent.content === "string" && subEvent.content.length > 0;
}

function isMeaningfulAssistantUpdate(value: unknown): boolean {
	if (!isRecord(value) || typeof value.type !== "string") return false;
	if (isStreamDeltaSubEvent(value) || isContentEndSubEvent(value)) return true;
	return value.type === "toolcall_end" && isRecord(value.toolCall);
}

function isTextAssistantUpdate(value: unknown): boolean {
	if (!isRecord(value) || typeof value.type !== "string") return false;
	if (value.type === "text_delta") {
		return typeof value.delta === "string" && value.delta.length > 0;
	}
	return value.type === "text_end" && typeof value.content === "string" && value.content.length > 0;
}

function applyAssistantStreamSubEvent(
	timing: ActiveStepTiming,
	subEvent: unknown,
	nowMs: number,
): void {
	if (timing.firstContentAt === undefined && isMeaningfulAssistantUpdate(subEvent)) {
		timing.firstContentAt = nowMs;
	}
	if (timing.firstTextAt === undefined && isTextAssistantUpdate(subEvent)) {
		timing.firstTextAt = nowMs;
	}
	if (!isRecord(subEvent) || typeof subEvent.type !== "string") return;

	if (isStreamDeltaSubEvent(subEvent)) {
		timing.lastContentAt = nowMs;
		timing.streamDeltaCount += 1;
		if (subEvent.type === "thinking_delta") {
			timing.streamedThinkingChars += subEvent.delta.length;
		} else if (subEvent.type === "toolcall_delta") {
			timing.lastToolcallDeltaAt = nowMs;
		}
		return;
	}

	if (subEvent.type === "toolcall_end") {
		if (
			timing.lastToolcallDeltaAt !== undefined &&
			nowMs - timing.lastToolcallDeltaAt >= REPLAY_TOOL_WAIT_THRESHOLD_MS
		) {
			timing.replayToolWaitMs += nowMs - timing.lastToolcallDeltaAt;
		}
		timing.lastToolcallDeltaAt = undefined;
		return;
	}

	if (isContentEndSubEvent(subEvent)) {
		timing.lastContentAt = nowMs;
	}
}

function extractAssistantUsage(message: Record<string, unknown>): {
	outputTokens?: number;
	reasoningTokens?: number;
	inputTokens?: number;
	cacheReadTokens?: number;
} {
	if (!isRecord(message.usage)) return {};
	const u = message.usage;
	return {
		...(isPositiveCount(u.output) ? { outputTokens: u.output } : {}),
		...(isPositiveCount(u.reasoning) ? { reasoningTokens: u.reasoning } : {}),
		...(isPositiveCount(u.input) ? { inputTokens: u.input } : {}),
		...(isPositiveCount(u.cacheRead) ? { cacheReadTokens: u.cacheRead } : {}),
	};
}

function elapsedSinceLastUser(
	entries: readonly unknown[],
	completedAt: number,
): number | undefined {
	for (let i = entries.length - 1; i >= 0; i -= 1) {
		const entry = entries[i];
		if (!isRecord(entry) || entry.type !== "message" || !isRecord(entry.message)) continue;
		if (entry.message.role !== "user") continue;
		const ts = entry.message.timestamp;
		return isValidMs(ts) && ts <= completedAt ? completedAt - ts : undefined;
	}
	return undefined;
}

function flushActiveToolWait(matching: ActiveStepTiming | undefined, completedAt: number): number {
	if (!matching) return 0;
	if (matching.toolExecutionStartedAt !== undefined) {
		matching.toolExecutionMs += Math.max(0, completedAt - matching.toolExecutionStartedAt);
		matching.toolExecutionStartedAt = undefined;
	}
	return matching.toolExecutionMs + matching.replayToolWaitMs;
}

function resolveStepElapsedSinceUser(
	branchLookup: BranchLookup | undefined,
	completedAt: number,
	turnUserSubmittedAt: number | undefined,
	explicitUserMessageAt: number | undefined,
): number | undefined {
	if (Array.isArray(branchLookup)) {
		const branchElapsed = elapsedSinceLastUser(branchLookup, completedAt);
		if (branchElapsed !== undefined) return branchElapsed;
	} else {
		if (explicitUserMessageAt !== undefined && explicitUserMessageAt <= completedAt) {
			return completedAt - explicitUserMessageAt;
		}
		if (typeof branchLookup === "function") {
			const branch = branchLookup() ?? [];
			const branchElapsed = elapsedSinceLastUser(branch, completedAt);
			if (branchElapsed !== undefined) return branchElapsed;
		}
	}
	return turnUserSubmittedAt !== undefined && turnUserSubmittedAt <= completedAt
		? completedAt - turnUserSubmittedAt
		: undefined;
}

function buildFinalizedStepTiming(opts: {
	messageTimestamp: number;
	completedAt: number;
	matching: ActiveStepTiming | undefined;
	branchLookup: BranchLookup | undefined;
	turnUserSubmittedAt: number | undefined;
	explicitUserMessageAt: number | undefined;
}): FinalizedStepTiming {
	const {
		messageTimestamp,
		completedAt,
		matching,
		branchLookup,
		turnUserSubmittedAt,
		explicitUserMessageAt,
	} = opts;
	const totalToolWaitMs = flushActiveToolWait(matching, completedAt);
	const firstContentAt = clampInstantToWindow(matching?.firstContentAt, messageTimestamp, completedAt);
	const firstTextAt = clampInstantToWindow(matching?.firstTextAt, messageTimestamp, completedAt);
	const lastContentAt = clampInstantToWindow(matching?.lastContentAt, messageTimestamp, completedAt);
	const timeSinceUserMs = resolveStepElapsedSinceUser(
		branchLookup,
		completedAt,
		turnUserSubmittedAt,
		explicitUserMessageAt,
	);

	return {
		timestamp: messageTimestamp,
		completedAt,
		...(firstContentAt !== undefined ? { firstContentAt } : {}),
		...(firstTextAt !== undefined ? { firstTextAt } : {}),
		...(lastContentAt !== undefined ? { lastContentAt } : {}),
		...(totalToolWaitMs > 0 ? { toolExecutionMs: totalToolWaitMs } : {}),
		streamedThinkingChars: matching?.streamedThinkingChars ?? 0,
		streamDeltaCount: matching?.streamDeltaCount ?? 0,
		...(timeSinceUserMs !== undefined ? { timeSinceUserMs } : {}),
	};
}

function buildRecordedMetricsEntry(
	message: Record<string, unknown>,
	timing: FinalizedStepTiming,
	thinkingLevel: string | undefined,
): ResponseMetricsData {
	const stopReason = readTrimmedString(message.stopReason);
	const isFinalTurn = stopReason !== "toolUse";
	const usage = extractAssistantUsage(message);
	const model = readTrimmedString(message.model);

	return {
		version: 1,
		timestamp: timing.timestamp,
		completedAt: timing.completedAt,
		...(timing.firstContentAt !== undefined ? { firstContentAt: timing.firstContentAt } : {}),
		...(timing.firstTextAt !== undefined ? { firstTextAt: timing.firstTextAt } : {}),
		...(timing.lastContentAt !== undefined ? { lastContentAt: timing.lastContentAt } : {}),
		...(timing.toolExecutionMs !== undefined && timing.toolExecutionMs > 0
			? { toolExecutionMs: timing.toolExecutionMs }
			: {}),
		streamedThinkingChars: timing.streamedThinkingChars,
		streamDeltaCount: timing.streamDeltaCount,
		...(isFinalTurn && timing.timeSinceUserMs !== undefined
			? { timeSinceUserMs: timing.timeSinceUserMs }
			: {}),
		...usage,
		...(model !== undefined ? { model } : {}),
		...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
		...(stopReason !== undefined ? { stopReason } : {}),
	};
}

export function createResponseMetricsRecorder(clock: () => number = Date.now): ResponseMetricsRecorder {
	let activeStepTiming: ActiveStepTiming | undefined;
	let finalizedStepTiming: FinalizedStepTiming | undefined;
	let activeThinkingLevel: string | undefined;
	let turnUserSubmittedAt: number | undefined;
	let explicitUserMessageAt: number | undefined;

	return {
		reset(): void {
			activeStepTiming = undefined;
			finalizedStepTiming = undefined;
			activeThinkingLevel = undefined;
			turnUserSubmittedAt = undefined;
			explicitUserMessageAt = undefined;
		},

		onAgentStart(nowMs = clock()): void {
			if (turnUserSubmittedAt === undefined) {
				turnUserSubmittedAt = nowMs;
			}
		},

		onTurnStart(thinkingLevel?: string): void {
			activeStepTiming = undefined;
			finalizedStepTiming = undefined;
			activeThinkingLevel = readTrimmedString(thinkingLevel);
		},

		onMessageStart(message: unknown, nowMs = clock()): void {
			if (!isRecord(message)) return;
			if (message.role === "user") {
				if (isValidMs(message.timestamp)) {
					turnUserSubmittedAt = message.timestamp;
					explicitUserMessageAt = message.timestamp;
				} else {
					turnUserSubmittedAt = nowMs;
					explicitUserMessageAt = undefined;
				}
				return;
			}
			if (message.role === "assistant" && isValidMs(message.timestamp)) {
				activeStepTiming = {
					timestamp: message.timestamp,
					replayToolWaitMs: 0,
					toolExecutionMs: 0,
					streamedThinkingChars: 0,
					streamDeltaCount: 0,
				};
				finalizedStepTiming = undefined;
			}
		},

		onMessageUpdate(message: unknown, assistantMessageEvent: unknown, nowMs = clock()): void {
			if (!isRecord(message) || message.role !== "assistant") return;
			if (!activeStepTiming || activeStepTiming.timestamp !== message.timestamp) return;
			applyAssistantStreamSubEvent(activeStepTiming, assistantMessageEvent, nowMs);
		},

		onToolExecutionStart(nowMs = clock()): void {
			if (activeStepTiming && activeStepTiming.toolExecutionStartedAt === undefined) {
				activeStepTiming.toolExecutionStartedAt = nowMs;
			}
		},

		onToolExecutionEnd(nowMs = clock()): void {
			if (activeStepTiming?.toolExecutionStartedAt !== undefined) {
				activeStepTiming.toolExecutionMs += Math.max(
					0,
					nowMs - activeStepTiming.toolExecutionStartedAt,
				);
				activeStepTiming.toolExecutionStartedAt = undefined;
			}
		},

		onMessageEnd(message: unknown, branch: BranchLookup, nowMs = clock()): void {
			if (!isRecord(message) || message.role !== "assistant" || !isValidMs(message.timestamp)) {
				return;
			}
			const completedAt = Math.max(message.timestamp, nowMs);
			const matching =
				activeStepTiming?.timestamp === message.timestamp ? activeStepTiming : undefined;
			const isIntermediateToolStep = readTrimmedString(message.stopReason) === "toolUse";
			finalizedStepTiming = buildFinalizedStepTiming({
				messageTimestamp: message.timestamp,
				completedAt,
				matching,
				branchLookup: isIntermediateToolStep ? undefined : branch,
				turnUserSubmittedAt,
				explicitUserMessageAt,
			});
			activeStepTiming = undefined;
		},

		onTurnEnd(message: unknown): ResponseMetricsData | undefined {
			const timing = finalizedStepTiming;
			const thinkingLevel = activeThinkingLevel;
			activeStepTiming = undefined;
			finalizedStepTiming = undefined;
			activeThinkingLevel = undefined;

			if (!isRecord(message) || message.role !== "assistant") return undefined;
			if (!timing || timing.timestamp !== message.timestamp) return undefined;
			return buildRecordedMetricsEntry(message, timing, thinkingLevel);
		},
	};
}
