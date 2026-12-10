import { formatTranscriptTimestamp } from "../../shared/turn-skill-format.ts";

export { formatTranscriptTimestamp as formatCompletionTimestamp };

export function formatMetricsRate(rate: number): string {
	if (!Number.isFinite(rate) || rate <= 0) return "0";
	if (rate < 0.1) return "<0.1";
	return rate.toFixed(1).replace(/\.0$/u, "");
}

export function formatMetricsDuration(ms: number): string {
	if (!Number.isFinite(ms) || ms < 0) return "0s";
	if (ms < 60_000) {
		if (Math.round(ms / 100) === 600) return "1m 0s";
		return `${(ms / 1000).toFixed(1).replace(/\.0$/u, "")}s`;
	}
	const totalSeconds = Math.floor(ms / 1000);
	const minutes = Math.floor(totalSeconds / 60);
	if (minutes < 60) return `${minutes}m ${totalSeconds % 60}s`;
	return `${Math.floor(minutes / 60)}h ${minutes % 60}m ${totalSeconds % 60}s`;
}

export function formatIntegerCount(value: number): string {
	return Math.round(value).toLocaleString("en-US");
}

export const METRICS_ENTRY_TYPE = "response-metrics";
export const LEGACY_STAMP_ENTRY_TYPE = "pi-stamp";

const MIN_EFFECTIVE_DURATION_MS = 100;
const MIN_DECODE_WINDOW_MS = 250;
const MIN_RATE_OUTPUT_TOKENS = 2;
/* Open-weight reasoning engines emit 1-2 closing delimiter tokens for an empty <think></think> block. */
const MAX_EMPTY_THINK_DELIMITER_TOKENS = 2;
const MAX_TOKENS_PER_STREAM_DELTA = 4;
const MIN_STREAMED_CHARS_PER_REASONING_TOKEN = 1.5;

export interface ResponseMetricsData {
	readonly version: 1;
	readonly timestamp: number;
	readonly completedAt: number;
	readonly firstContentAt?: number;
	readonly firstTextAt?: number;
	readonly lastContentAt?: number;
	readonly toolExecutionMs?: number;
	readonly timeSinceUserMs?: number;
	readonly model?: string;
	readonly thinkingLevel?: string;
	readonly stopReason?: string;
	readonly streamedThinkingChars?: number;
	readonly streamDeltaCount?: number;
	readonly outputTokens?: number;
	readonly reasoningTokens?: number;
	readonly inputTokens?: number;
	readonly cacheReadTokens?: number;
}

export interface ComputedStepMetrics {
	readonly totalMs: number;
	readonly ttftMs?: number;
	/** True when the provider emitted multiple stream deltas without hidden server reasoning before first content. */
	readonly streamed: boolean;
	readonly hasOutputTokens: boolean;
	/** Output tokens per second of step time, minus tool wait. End to end, so a burst cannot inflate it. */
	readonly effectiveTps?: number;
	/** Pure token generation rate across [firstContentAt, lastContentAt] when full per-token streaming is proven. */
	readonly decodeTps?: number;
}

export interface TurnTtft {
	readonly ttftMs: number;
	readonly streamed: boolean;
}

/**
 * Resolves step ttft: prefers the step's own recorded first content, then an optional
 * turn-level fallback, and finally the unmeasured step duration when tokens were produced.
 */
export function resolveStepTtft(
	computed: ComputedStepMetrics,
	fallback?: () => TurnTtft | undefined,
): TurnTtft | undefined {
	if (computed.ttftMs !== undefined) {
		return { ttftMs: computed.ttftMs, streamed: computed.streamed };
	}
	const turnFallback = fallback?.();
	if (turnFallback !== undefined) {
		return turnFallback;
	}
	if (computed.hasOutputTokens) {
		return { ttftMs: computed.totalMs, streamed: false };
	}
	return undefined;
}

export interface StepMetricsRecord {
	readonly turnIndex: number;
	readonly data: ResponseMetricsData;
	readonly computed: ComputedStepMetrics;
}

export interface ModelEffortSummary {
	readonly label: string;
	readonly calls: number;
	readonly medianTtftMs?: number;
	readonly medianTtftStreamed?: boolean;
	readonly medianEffectiveTps?: number;
	readonly medianDecodeTps?: number;
	readonly apiTimeMs: number;
	readonly outputTokens: number;
	readonly reasoningTokens: number;
}

export interface TurnTelemetrySummary {
	readonly turnIndex: number;
	readonly model: string;
	readonly thinkingLevel?: string;
	readonly stepCount: number;
	readonly ttftMs?: number;
	readonly ttftStreamed?: boolean;
	readonly tps?: number;
	readonly durationMs: number;
	readonly outputTokens: number;
	readonly reasoningTokens: number;
	readonly completedAt: number;
}

export interface SessionTelemetrySummary {
	readonly turnCount: number;
	readonly modelCalls: number;
	readonly inputTokens: number;
	readonly cacheReadTokens: number;
	readonly outputTokens: number;
	readonly reasoningTokens: number;
	readonly totalTokens: number;
	readonly costTotal: number;
	readonly apiTimeMs: number;
	readonly records: readonly StepMetricsRecord[];
	readonly modelGroups: readonly ModelEffortSummary[];
	readonly turnSummaries: readonly TurnTelemetrySummary[];
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

export function isValidMs(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function isPositiveCount(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function isNonNegativeCount(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function readTrimmedString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function pickPositiveCount(primary: unknown, fallback?: unknown): number | undefined {
	if (isPositiveCount(primary)) return primary;
	return isPositiveCount(fallback) ? fallback : undefined;
}

function pickTrimmedString(primary: unknown, fallback?: unknown): string | undefined {
	return readTrimmedString(primary) ?? readTrimmedString(fallback);
}

export function clampInstantToWindow(
	value: number | undefined,
	startMs: number,
	endMs: number,
): number | undefined {
	if (value === undefined || !isValidMs(value)) return undefined;
	return value >= startMs && value <= endMs ? value : undefined;
}

function hasHiddenReasoningBeforeContent(data: {
	reasoningTokens?: number;
	streamedThinkingChars?: number;
}): boolean {
	return (
		isPositiveCount(data.reasoningTokens) &&
		data.reasoningTokens > MAX_EMPTY_THINK_DELIMITER_TOKENS &&
		(data.streamedThinkingChars ?? 0) === 0
	);
}

function resolveBoundedToolWait(rawTotalMs: number, toolExecutionMs: unknown): number {
	return isValidMs(toolExecutionMs) && toolExecutionMs > 0
		? Math.min(rawTotalMs, toolExecutionMs)
		: 0;
}

function resolveEffectiveThroughput(outputTokens: number | undefined, totalMs: number): number | undefined {
	if (
		outputTokens === undefined ||
		outputTokens < MIN_RATE_OUTPUT_TOKENS ||
		totalMs < MIN_EFFECTIVE_DURATION_MS
	) {
		return undefined;
	}
	return outputTokens / (totalMs / 1000);
}

function hasFullStreamedReasoning(data: {
	reasoningTokens?: number;
	streamedThinkingChars?: number;
}): boolean {
	if (
		!isPositiveCount(data.reasoningTokens) ||
		data.reasoningTokens <= MAX_EMPTY_THINK_DELIMITER_TOKENS
	) {
		return true;
	}
	const chars = isNonNegativeCount(data.streamedThinkingChars) ? data.streamedThinkingChars : 0;
	return chars >= data.reasoningTokens * MIN_STREAMED_CHARS_PER_REASONING_TOKEN;
}

function resolveVerifiedDecodeThroughput(opts: {
	outputTokens: number | undefined;
	firstContentAt: number | undefined;
	lastContentAt: number | undefined;
	streamed: boolean;
	streamDeltaCount: number;
	reasoningTokens?: number;
	streamedThinkingChars?: number;
}): number | undefined {
	const { outputTokens, firstContentAt, lastContentAt, streamed, streamDeltaCount } = opts;
	if (
		!streamed ||
		outputTokens === undefined ||
		outputTokens < MIN_RATE_OUTPUT_TOKENS ||
		firstContentAt === undefined ||
		lastContentAt === undefined
	) {
		return undefined;
	}
	const decodeMs = lastContentAt - firstContentAt;
	if (decodeMs < MIN_DECODE_WINDOW_MS) return undefined;
	if (streamDeltaCount < Math.ceil(outputTokens / MAX_TOKENS_PER_STREAM_DELTA)) return undefined;
	if (!hasFullStreamedReasoning(opts)) return undefined;
	return outputTokens / (decodeMs / 1000);
}

export function computeStepMetrics(data: {
	timestamp: number;
	completedAt: number;
	firstContentAt?: number;
	lastContentAt?: number;
	toolExecutionMs?: number;
	streamedThinkingChars?: number;
	streamDeltaCount?: number;
	outputTokens?: number;
	reasoningTokens?: number;
}): ComputedStepMetrics | undefined {
	if (!isValidMs(data.timestamp) || !isValidMs(data.completedAt) || data.completedAt < data.timestamp) {
		return undefined;
	}

	const rawTotalMs = data.completedAt - data.timestamp;
	const toolWaitMs = resolveBoundedToolWait(rawTotalMs, data.toolExecutionMs);
	const totalMs = Math.max(0, rawTotalMs - toolWaitMs);

	const firstContentAt = clampInstantToWindow(data.firstContentAt, data.timestamp, data.completedAt);
	const lastContentAt = clampInstantToWindow(data.lastContentAt, data.timestamp, data.completedAt);
	const ttftMs = firstContentAt !== undefined ? firstContentAt - data.timestamp : undefined;

	const outputTokens = isPositiveCount(data.outputTokens) ? data.outputTokens : undefined;
	const effectiveTps = resolveEffectiveThroughput(outputTokens, totalMs);
	const streamDeltaCount = isNonNegativeCount(data.streamDeltaCount) ? data.streamDeltaCount : 0;
	const streamed = streamDeltaCount > 1 && !hasHiddenReasoningBeforeContent(data);
	const decodeTps = resolveVerifiedDecodeThroughput({
		outputTokens,
		firstContentAt,
		lastContentAt,
		streamed,
		streamDeltaCount,
		reasoningTokens: data.reasoningTokens,
		streamedThinkingChars: data.streamedThinkingChars,
	});

	return {
		totalMs,
		streamed,
		hasOutputTokens: outputTokens !== undefined,
		...(ttftMs !== undefined ? { ttftMs } : {}),
		...(effectiveTps !== undefined ? { effectiveTps } : {}),
		...(decodeTps !== undefined ? { decodeTps } : {}),
	};
}

/** Whether an intermediate toolUse row has an honest step rate to render. */
export function isDisplayableToolStepMetrics(data: ResponseMetricsData): boolean {
	if (data.stopReason !== "toolUse" || !isPositiveCount(data.outputTokens)) {
		return false;
	}
	const computed = computeStepMetrics(data);
	return computed !== undefined && computed.effectiveTps !== undefined;
}

function readOptionalTimings(raw: Record<string, unknown>): Partial<ResponseMetricsData> {
	return {
		...(isValidMs(raw.firstContentAt) ? { firstContentAt: raw.firstContentAt } : {}),
		...(isValidMs(raw.firstTextAt) ? { firstTextAt: raw.firstTextAt } : {}),
		...(isValidMs(raw.lastContentAt) ? { lastContentAt: raw.lastContentAt } : {}),
		...(isValidMs(raw.toolExecutionMs) && raw.toolExecutionMs > 0
			? { toolExecutionMs: raw.toolExecutionMs }
			: {}),
		...(isNonNegativeCount(raw.streamedThinkingChars)
			? { streamedThinkingChars: raw.streamedThinkingChars }
			: {}),
		...(isNonNegativeCount(raw.streamDeltaCount)
			? { streamDeltaCount: raw.streamDeltaCount }
			: {}),
		...(isValidMs(raw.timeSinceUserMs) ? { timeSinceUserMs: raw.timeSinceUserMs } : {}),
	};
}

export function normalizeResponseMetricsEntry(raw: unknown): ResponseMetricsData | undefined {
	if (!isRecord(raw) || !isValidMs(raw.timestamp) || !isValidMs(raw.completedAt)) {
		return undefined;
	}
	const model = readTrimmedString(raw.model);
	const thinkingLevel = readTrimmedString(raw.thinkingLevel);
	const stopReason = readTrimmedString(raw.stopReason);

	return {
		version: 1,
		timestamp: raw.timestamp,
		completedAt: raw.completedAt,
		...readOptionalTimings(raw),
		...(isPositiveCount(raw.outputTokens) ? { outputTokens: raw.outputTokens } : {}),
		...(isPositiveCount(raw.reasoningTokens) ? { reasoningTokens: raw.reasoningTokens } : {}),
		...(isPositiveCount(raw.inputTokens) ? { inputTokens: raw.inputTokens } : {}),
		...(isPositiveCount(raw.cacheReadTokens) ? { cacheReadTokens: raw.cacheReadTokens } : {}),
		...(model !== undefined ? { model } : {}),
		...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
		...(stopReason !== undefined ? { stopReason } : {}),
	};
}

function readLegacyStampMetadataFields(
	raw: Record<string, unknown>,
	meta: Record<string, unknown> | undefined,
): Partial<ResponseMetricsData> {
	const outputTokens = pickPositiveCount(raw.outputTokens, meta?.outputTokens);
	const reasoningTokens = pickPositiveCount(raw.reasoningTokens, meta?.reasoningTokens);
	const inputTokens = pickPositiveCount(raw.inputTokens, meta?.inputTokens);
	const cacheReadTokens = pickPositiveCount(raw.cacheReadTokens, meta?.cacheReadTokens);
	const model = pickTrimmedString(raw.model, meta?.model);
	const thinkingLevel = pickTrimmedString(raw.thinkingLevel, meta?.thinkingLevel);
	const stopReason = pickTrimmedString(raw.stopReason, meta?.stopReason);

	return {
		...(outputTokens !== undefined ? { outputTokens } : {}),
		...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
		...(inputTokens !== undefined ? { inputTokens } : {}),
		...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
		...(model !== undefined ? { model } : {}),
		...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
		...(stopReason !== undefined ? { stopReason } : {}),
	};
}

/**
 * Нормализует исторические записи `pi-stamp` в канонический формат `ResponseMetricsData`,
 * сохраняя обратную совместимость с сессиями до объединения модулей.
 */
export function normalizeLegacyPiStamp(
	raw: unknown,
): ResponseMetricsData | { readonly userTimestamp: number } | undefined {
	if (!isRecord(raw) || !isValidMs(raw.timestamp)) return undefined;
	if (raw.role === "user") {
		return { userTimestamp: raw.timestamp };
	}
	if ((raw.role !== undefined && raw.role !== "assistant") || !isValidMs(raw.completedAt)) {
		return undefined;
	}

	const meta = isRecord(raw.metadata) ? raw.metadata : undefined;
	return {
		version: 1,
		timestamp: raw.timestamp,
		completedAt: raw.completedAt,
		...(isValidMs(raw.firstContentAt) ? { firstContentAt: raw.firstContentAt } : {}),
		...(isValidMs(raw.firstTextAt) ? { firstTextAt: raw.firstTextAt } : {}),
		...(isValidMs(raw.timeSinceUserMs) ? { timeSinceUserMs: raw.timeSinceUserMs } : {}),
		...readLegacyStampMetadataFields(raw, meta),
	};
}

function median(values: readonly number[]): number {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function readStepMetrics(entry: Record<string, unknown>): {
	data: ResponseMetricsData;
	computed: ComputedStepMetrics;
} | undefined {
	if (entry.type !== "custom") return undefined;
	const normalized =
		entry.customType === METRICS_ENTRY_TYPE
			? normalizeResponseMetricsEntry(entry.data)
			: entry.customType === LEGACY_STAMP_ENTRY_TYPE
				? normalizeLegacyPiStamp(entry.data)
				: undefined;
	if (!normalized || "userTimestamp" in normalized) return undefined;
	const computed = computeStepMetrics(normalized);
	return computed ? { data: normalized, computed } : undefined;
}

function computeTurnTtft(
	steps: readonly Pick<StepMetricsRecord, "data" | "computed">[],
): TurnTtft | undefined {
	if (steps.length === 0) return undefined;
	const index = steps.findIndex((step) => resolveStepTtft(step.computed) !== undefined);
	if (index < 0) return undefined;
	const step = steps[index]!;
	const stepTtft = resolveStepTtft(step.computed)!;
	return {
		ttftMs: step.data.timestamp - steps[0]!.data.timestamp + stepTtft.ttftMs,
		/* Skipping earlier steps with no ttft spans their wait time, so turn ttft is no longer measured. */
		streamed: index === 0 && stepTtft.streamed,
	};
}

export function resolveTurnTtft(
	branch: readonly unknown[],
	finalEntryId: string,
): TurnTtft | undefined {
	const end = branch.findLastIndex((entry) => isRecord(entry) && entry.id === finalEntryId);
	const steps: NonNullable<ReturnType<typeof readStepMetrics>>[] = [];
	for (let index = end; index >= 0; index -= 1) {
		const entry = branch[index];
		if (!isRecord(entry)) continue;
		if (entry.type === "message" && isRecord(entry.message) && entry.message.role === "user") break;
		const step = readStepMetrics(entry);
		if (step) steps.push(step);
	}
	return computeTurnTtft(steps.reverse());
}

function collectBranchStepRecords(branch: readonly unknown[]): {
	turnCount: number;
	modelCalls: number;
	records: StepMetricsRecord[];
	turnUserTimestamp: Map<number, number>;
} {
	let turnCount = 0;
	let modelCalls = 0;
	const records: StepMetricsRecord[] = [];
	const turnUserTimestamp = new Map<number, number>();

	for (const entry of branch) {
		if (!isRecord(entry)) continue;
		if (entry.type === "message" && isRecord(entry.message)) {
			const msg = entry.message;
			if (msg.role === "user") {
				turnCount += 1;
				if (isValidMs(msg.timestamp)) {
					turnUserTimestamp.set(turnCount, msg.timestamp);
				}
			} else if (msg.role === "assistant") {
				modelCalls += 1;
			}
			continue;
		}
		const step = readStepMetrics(entry);
		if (step) {
			records.push({ turnIndex: Math.max(1, turnCount || records.length + 1), ...step });
		}
	}

	return { turnCount, modelCalls, records, turnUserTimestamp };
}

function resolveUsageRecord(entry: Record<string, unknown>): Record<string, unknown> | undefined {
	if (entry.type === "message" && isRecord(entry.message)) {
		return entry.message.role === "assistant" && isRecord(entry.message.usage)
			? entry.message.usage
			: undefined;
	}
	if (
		(entry.type === "usage" || entry.type === "compaction" || entry.type === "branch_summary") &&
		isRecord(entry.usage)
	) {
		return entry.usage;
	}
	return undefined;
}

function accumulateSessionUsageTotals(usageEntries: readonly unknown[]): {
	inputTokens: number;
	cacheReadTokens: number;
	outputTokens: number;
	reasoningTokens: number;
	costTotal: number;
} {
	let inputTokens = 0;
	let cacheReadTokens = 0;
	let outputTokens = 0;
	let reasoningTokens = 0;
	let costTotal = 0;

	/* Итоги затрат покрывают весь журнал сессии, а метрики ходов — только активную ветку. */
	for (const entry of usageEntries) {
		if (!isRecord(entry)) continue;
		const usage = resolveUsageRecord(entry);
		if (!usage) continue;
		const cacheRead = isNonNegativeCount(usage.cacheRead) ? usage.cacheRead : 0;
		const cacheWrite = isNonNegativeCount(usage.cacheWrite) ? usage.cacheWrite : 0;
		inputTokens += (isNonNegativeCount(usage.input) ? usage.input : 0) + cacheRead + cacheWrite;
		cacheReadTokens += cacheRead;
		outputTokens += isNonNegativeCount(usage.output) ? usage.output : 0;
		reasoningTokens += isNonNegativeCount(usage.reasoning) ? usage.reasoning : 0;
		if (isRecord(usage.cost) && isNonNegativeCount(usage.cost.total)) {
			costTotal += usage.cost.total;
		}
	}

	return { inputTokens, cacheReadTokens, outputTokens, reasoningTokens, costTotal };
}

function buildModelEffortGroups(
	records: readonly StepMetricsRecord[],
	fallbackModel: string,
): ModelEffortSummary[] {
	const byModel = new Map<string, StepMetricsRecord[]>();
	for (const rec of records) {
		const model = rec.data.model ?? fallbackModel;
		const effort = rec.data.thinkingLevel ? ` (${rec.data.thinkingLevel})` : "";
		const key = `${model}${effort}`;
		const bucket = byModel.get(key) ?? [];
		bucket.push(rec);
		byModel.set(key, bucket);
	}

	const modelGroups: ModelEffortSummary[] = [];
	for (const [label, group] of byModel.entries()) {
		const samples = group
			.map((item) => resolveStepTtft(item.computed))
			.filter((sample): sample is TurnTtft => sample !== undefined);
		const ttfts = samples.map((sample) => sample.ttftMs);
		const medianTtftStreamed =
			samples.length === group.length && samples.every((sample) => sample.streamed);
		const effectives = group
			.map((item) => item.computed.effectiveTps)
			.filter((v): v is number => v !== undefined);
		const decodes = group
			.map((item) => item.computed.decodeTps)
			.filter((v): v is number => v !== undefined);
		modelGroups.push({
			label,
			calls: group.length,
			...(ttfts.length > 0
				? { medianTtftMs: median(ttfts), medianTtftStreamed }
				: {}),
			...(effectives.length > 0 ? { medianEffectiveTps: median(effectives) } : {}),
			...(decodes.length > 0 ? { medianDecodeTps: median(decodes) } : {}),
			apiTimeMs: group.reduce((acc, item) => acc + item.computed.totalMs, 0),
			outputTokens: group.reduce((acc, item) => acc + (item.data.outputTokens ?? 0), 0),
			reasoningTokens: group.reduce((acc, item) => acc + (item.data.reasoningTokens ?? 0), 0),
		});
	}
	return modelGroups;
}

function resolveTurnThroughput(steps: readonly StepMetricsRecord[]): number | undefined {
	let outputTokens = 0;
	let totalMs = 0;
	for (const step of steps) {
		const tokens = step.data.outputTokens;
		/* Match the per-step gate so sub-100ms timestamp glitches cannot inflate turn tok/s. */
		if (!isPositiveCount(tokens) || step.computed.totalMs < MIN_EFFECTIVE_DURATION_MS) continue;
		outputTokens += tokens;
		totalMs += step.computed.totalMs;
	}
	return resolveEffectiveThroughput(outputTokens > 0 ? outputTokens : undefined, totalMs);
}

function summarizeTurnSteps(
	turnIndex: number,
	steps: readonly StepMetricsRecord[],
	userTs: number | undefined,
	fallbackModel: string,
): TurnTelemetrySummary {
	const finalStep = steps[steps.length - 1]!;
	const durationMs = isValidMs(finalStep.data.timeSinceUserMs)
		? finalStep.data.timeSinceUserMs
		: userTs !== undefined && finalStep.data.completedAt >= userTs
			? finalStep.data.completedAt - userTs
			: steps.reduce((acc, s) => acc + s.computed.totalMs, 0);
	const turnTtft = computeTurnTtft(steps);
	const tps = resolveTurnThroughput(steps);

	return {
		turnIndex,
		model: finalStep.data.model ?? fallbackModel,
		...(finalStep.data.thinkingLevel ? { thinkingLevel: finalStep.data.thinkingLevel } : {}),
		stepCount: steps.length,
		...(turnTtft !== undefined ? { ttftMs: turnTtft.ttftMs, ttftStreamed: turnTtft.streamed } : {}),
		...(tps !== undefined ? { tps } : {}),
		durationMs,
		outputTokens: steps.reduce((acc, s) => acc + (s.data.outputTokens ?? 0), 0),
		reasoningTokens: steps.reduce((acc, s) => acc + (s.data.reasoningTokens ?? 0), 0),
		completedAt: finalStep.data.completedAt,
	};
}

function buildTurnSummaries(
	records: readonly StepMetricsRecord[],
	turnUserTimestamp: ReadonlyMap<number, number>,
	fallbackModel: string,
): TurnTelemetrySummary[] {
	const byTurn = new Map<number, StepMetricsRecord[]>();
	for (const rec of records) {
		const bucket = byTurn.get(rec.turnIndex) ?? [];
		bucket.push(rec);
		byTurn.set(rec.turnIndex, bucket);
	}
	return [...byTurn.entries()]
		.sort((a, b) => a[0] - b[0])
		.map(([turnIndex, steps]) =>
			summarizeTurnSteps(turnIndex, steps, turnUserTimestamp.get(turnIndex), fallbackModel),
		);
}

export function aggregateSessionTelemetry(
	branch: readonly unknown[],
	fallbackModel = "unknown",
	usageEntries: readonly unknown[] = branch,
): SessionTelemetrySummary {
	const { turnCount, modelCalls, records, turnUserTimestamp } = collectBranchStepRecords(branch);
	const totals = accumulateSessionUsageTotals(usageEntries);
	const apiTimeMs = records.reduce((acc, rec) => acc + rec.computed.totalMs, 0);

	return {
		turnCount,
		modelCalls: Math.max(modelCalls, records.length),
		...totals,
		totalTokens: totals.inputTokens + totals.outputTokens,
		apiTimeMs,
		records,
		modelGroups: buildModelEffortGroups(records, fallbackModel),
		turnSummaries: buildTurnSummaries(records, turnUserTimestamp, fallbackModel),
	};
}
