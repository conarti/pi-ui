import { describe, expect, it } from "vitest";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { classifyIntermediateMetricsNode } from "../src/features/context-inspector/index.ts";
import { createResponseMetricsRecorder } from "../src/features/context-inspector/step-recorder.ts";
import {
	aggregateSessionTelemetry,
	computeStepMetrics,
	formatCompletionTimestamp,
	formatMetricsDuration,
	formatMetricsRate,
	isDisplayableToolStepMetrics,
	resolveTurnTtft,
	LEGACY_STAMP_ENTRY_TYPE,
	METRICS_ENTRY_TYPE,
	normalizeLegacyPiStamp,
	type ResponseMetricsData,
} from "../src/features/context-inspector/telemetry.ts";
import {
	buildSessionUsageMarkdownTable,
	buildSessionUsageTables,
} from "../src/features/context-inspector/usage-table.ts";
import {
	buildContextWindowSnapshot,
	measureContextWindowUsage,
	parseContextWindowSpec,
	resolveEffectiveContextWindow,
} from "../src/shared/context-window.ts";

describe("Telemetry aggregation, legacy pi-stamp normalization, and formatting (pure seam)", () => {
	it("computes step duration, ttft, and end-to-end tok/s with safety bounds", () => {
		const computed = computeStepMetrics({
			timestamp: 1_000,
			firstContentAt: 1_500,
			completedAt: 5_500,
			outputTokens: 200,
		});
		expect(computed).toBeDefined();
		expect(computed!.totalMs).toBe(4_500);
		expect(computed!.ttftMs).toBe(500);
		/* 200 tokens / 4.5s = 44.444 tok/s. No stream deltas were recorded, so ttft is unmeasured. */
		expect(computed!.effectiveTps).toBeCloseTo(44.444, 3);
		expect(computed!.streamed).toBe(false);

		const tooShort = computeStepMetrics({
			timestamp: 1_000,
			firstContentAt: 1_010,
			completedAt: 1_050,
			outputTokens: 100,
		});
		expect(tooShort?.effectiveTps).toBeUndefined();

		expect(computeStepMetrics({ timestamp: 5_000, completedAt: 4_000 })).toBeUndefined();
	});

	it("normalizes historical pi-stamp entries (assistant with nested metadata, user marker, and malformed payloads)", () => {
		const assistantLegacy = normalizeLegacyPiStamp({
			role: "assistant",
			timestamp: 10_000,
			firstContentAt: 10_600,
			completedAt: 14_600,
			timeSinceUserMs: 6_200,
			metadata: {
				outputTokens: 240,
				reasoningTokens: 80,
				inputTokens: 1_200,
				cacheReadTokens: 900,
				model: "claude-sonnet-4",
				thinkingLevel: "high",
				stopReason: "stop",
			},
		});
		expect(assistantLegacy).toEqual({
			version: 1,
			timestamp: 10_000,
			firstContentAt: 10_600,
			completedAt: 14_600,
			timeSinceUserMs: 6_200,
			outputTokens: 240,
			reasoningTokens: 80,
			inputTokens: 1_200,
			cacheReadTokens: 900,
			model: "claude-sonnet-4",
			thinkingLevel: "high",
			stopReason: "stop",
		});

		expect(normalizeLegacyPiStamp({ role: "user", timestamp: 9_000 })).toEqual({
			userTimestamp: 9_000,
		});
		expect(normalizeLegacyPiStamp({ role: "assistant", timestamp: 9_000 })).toBeUndefined();
		expect(normalizeLegacyPiStamp(null)).toBeUndefined();
	});

	it("aggregates multi-step tool turns, legacy pi-stamp entries, token totals, per-Model+Effort medians, and per-Turn breakdown without sample fabrication", () => {
		const empty = aggregateSessionTelemetry([]);
		expect(empty.records).toEqual([]);
		expect(empty.modelGroups).toEqual([]);
		expect(empty.turnSummaries).toEqual([]);
		expect(empty.modelCalls).toBe(0);
		expect(empty.totalTokens).toBe(0);

		const t0 = 1_700_000_000_000;
		const branch: unknown[] = [
			{
				type: "message",
				id: "u1",
				message: { role: "user", content: "Inspect codebase", timestamp: t0 },
			},
			{
				type: "message",
				id: "a1",
				message: {
					role: "assistant",
					model: "alpha-model",
					stopReason: "toolUse",
					content: [{ type: "toolCall", id: "tc1", name: "read", arguments: { path: "a.ts" } }],
					usage: {
						input: 500,
						cacheRead: 1_500,
						cacheWrite: 0,
						output: 80,
						reasoning: 20,
						totalTokens: 2_080,
						cost: { input: 0.001, output: 0.002, cacheRead: 0.0005, cacheWrite: 0, total: 0.0035 },
					},
					timestamp: t0 + 100,
				},
			},
			{
				type: "custom",
				id: "m1",
				customType: METRICS_ENTRY_TYPE,
				data: {
					version: 1,
					timestamp: t0 + 100,
					firstContentAt: t0 + 500,
					completedAt: t0 + 2_100,
					outputTokens: 80,
					reasoningTokens: 20,
					inputTokens: 500,
					cacheReadTokens: 1_500,
					model: "alpha-model",
					thinkingLevel: "medium",
					stopReason: "toolUse",
				} satisfies ResponseMetricsData,
			},
			{
				type: "message",
				id: "a2",
				message: {
					role: "assistant",
					model: "alpha-model",
					stopReason: "stop",
					content: [{ type: "text", text: "Done inspecting." }],
					usage: {
						input: 600,
						cacheRead: 2_000,
						cacheWrite: 100,
						output: 180,
						reasoning: 50,
						totalTokens: 2_880,
						cost: { input: 0.002, output: 0.004, cacheRead: 0.0005, cacheWrite: 0, total: 0.0065 },
					},
					timestamp: t0 + 3_000,
				},
			},
			{
				type: "custom",
				id: "m2",
				customType: METRICS_ENTRY_TYPE,
				data: {
					version: 1,
					timestamp: t0 + 3_000,
					firstContentAt: t0 + 3_800,
					completedAt: t0 + 7_400,
					timeSinceUserMs: 7_400,
					outputTokens: 180,
					reasoningTokens: 50,
					inputTokens: 600,
					cacheReadTokens: 2_000,
					model: "alpha-model",
					thinkingLevel: "medium",
					stopReason: "stop",
				} satisfies ResponseMetricsData,
			},
			{
				type: "message",
				id: "u2",
				message: { role: "user", content: "Legacy turn", timestamp: t0 + 20_000 },
			},
			{
				type: "message",
				id: "a3",
				message: {
					role: "assistant",
					model: "beta-model",
					stopReason: "stop",
					content: [{ type: "text", text: "Legacy response." }],
					usage: {
						input: 300,
						cacheRead: 0,
						cacheWrite: 0,
						output: 120,
						totalTokens: 420,
						cost: { input: 0.001, output: 0.001, cacheRead: 0, cacheWrite: 0, total: 0.002 },
					},
					timestamp: t0 + 20_100,
				},
			},
			{
				type: "custom",
				id: "s1",
				customType: LEGACY_STAMP_ENTRY_TYPE,
				data: {
					role: "assistant",
					timestamp: t0 + 20_100,
					firstContentAt: t0 + 20_700,
					completedAt: t0 + 23_700,
					timeSinceUserMs: 3_700,
					outputTokens: 120,
					metadata: { model: "beta-model", thinkingLevel: "low" },
				},
			},
		];

		const summary = aggregateSessionTelemetry(branch);
		expect(summary.turnCount).toBe(2);
		expect(summary.modelCalls).toBe(3);
		expect(summary.inputTokens).toBe(500 + 1_500 + 600 + 2_000 + 100 + 300);
		expect(summary.cacheReadTokens).toBe(3_500);
		expect(summary.outputTokens).toBe(380);
		expect(summary.reasoningTokens).toBe(70);
		expect(summary.totalTokens).toBe(summary.inputTokens + summary.outputTokens);
		expect(summary.costTotal).toBeCloseTo(0.012, 6);
		expect(summary.apiTimeMs).toBe(2_000 + 4_400 + 3_600);
		expect(summary.records).toHaveLength(3);

		expect(summary.modelGroups).toHaveLength(2);
		expect(summary.modelGroups[0]!.label).toBe("alpha-model (medium)");
		expect(summary.modelGroups[0]!.calls).toBe(2);
		expect(summary.modelGroups[0]!.medianTtftMs).toBe(600);
		/* Neither step recorded stream deltas, so the median of both ttfts is unmeasured. */
		expect(summary.modelGroups[0]!.medianTtftStreamed).toBe(false);
		/* Step rates 80/2s = 40 and 180/4.4s = 40.909; median is 40.455. */
		expect(summary.modelGroups[0]!.medianEffectiveTps).toBeCloseTo(40.455, 3);

		expect(summary.turnSummaries).toHaveLength(2);
		expect(summary.turnSummaries[0]!.turnIndex).toBe(1);
		expect(summary.turnSummaries[0]!.durationMs).toBe(7_400);
		expect(summary.turnSummaries[0]!.stepCount).toBe(2);
		expect(summary.turnSummaries[0]!.ttftStreamed).toBe(false);
		/* (80 + 180) tokens / (2s + 4.4s) = 40.625, not the final step's 40.909. */
		expect(summary.turnSummaries[0]!.tps).toBeCloseTo(40.625, 3);
		expect(summary.turnSummaries[1]!.turnIndex).toBe(2);
		expect(summary.turnSummaries[1]!.durationMs).toBe(3_700);
		expect(summary.turnSummaries[1]!.model).toBe("beta-model");

		const md = buildSessionUsageMarkdownTable(summary);
		expect(md).toContain(
			"| Model + Effort | Calls | Med TTFT | Step tok/s | Decode tok/s | API time | Output (reasoning) |",
		);
		expect(md).toContain("| alpha-model (medium) | 2 | 0.6s* | 40.5 | - | 6.4s | 260 (70) |");
		expect(md).toContain("| Turn | Model | TTFT | tok/s | Duration | Output |");
		/* 40.625 formats as 40.6; unmeasured ttft keeps the star. */
		expect(md).toContain("| #1 | alpha-model | 0.4s* | 40.6 | 7.4s | 260 |");
		expect(md).toContain("| #2 | beta-model | 0.6s* | 33.3 | 3.7s | 120 |");
	});

	it("uses the step-duration ttft fallback in aggregates and does not call a later step measured", () => {
		const t0 = 10_000;
		const metrics = (id: string, data: ResponseMetricsData): unknown => ({
			type: "custom",
			id,
			customType: METRICS_ENTRY_TYPE,
			data,
		});
		const lone = aggregateSessionTelemetry([
			{ type: "message", id: "u-lone", message: { role: "user", content: "one", timestamp: t0 } },
			metrics("no-first", {
				version: 1,
				timestamp: t0,
				completedAt: t0 + 2_500,
				timeSinceUserMs: 2_500,
				outputTokens: 40,
				model: "fallback-model",
				stopReason: "stop",
			}),
		]);
		/* No firstContentAt. 2.5s of step time is the unmeasured ttft, not a dash. */
		expect(lone.turnSummaries[0]).toMatchObject({ ttftMs: 2_500, ttftStreamed: false });
		expect(lone.modelGroups[0]).toMatchObject({ medianTtftMs: 2_500, medianTtftStreamed: false });
		expect(buildSessionUsageMarkdownTable(lone)).toContain("| fallback-model | 1 | 2.5s* |");
		expect(buildSessionUsageMarkdownTable(lone)).toContain("| #1 | fallback-model | 2.5s* |");

		const skipped = [
			{ type: "message", id: "u-skip", message: { role: "user", content: "two", timestamp: t0 } },
			metrics("empty", {
				version: 1,
				timestamp: t0,
				completedAt: t0 + 4_000,
				model: "skip-model",
				stopReason: "aborted",
			}),
			metrics("later", {
				version: 1,
				timestamp: t0 + 7_000,
				firstContentAt: t0 + 7_500,
				completedAt: t0 + 9_000,
				streamDeltaCount: 8,
				outputTokens: 100,
				model: "skip-model",
				stopReason: "stop",
			}),
		];
		/* First content is 7.5s after the turn start (7s gap + 0.5s), and it is not steps[0]. */
		expect(resolveTurnTtft(skipped, "later")).toEqual({ ttftMs: 7_500, streamed: false });
		expect(aggregateSessionTelemetry(skipped).turnSummaries[0]).toMatchObject({
			ttftMs: 7_500,
			ttftStreamed: false,
		});
	});

	it("keeps tokenless steps out of the turn throughput numerator and denominator", () => {
		const t0 = 1_000;
		const metrics = (id: string, data: ResponseMetricsData): unknown => ({
			type: "custom",
			id,
			customType: METRICS_ENTRY_TYPE,
			data,
		});
		const branch: unknown[] = [
			{ type: "message", id: "u", message: { role: "user", content: "go", timestamp: t0 } },
			metrics("tool", {
				version: 1,
				timestamp: t0,
				firstContentAt: t0 + 400,
				completedAt: t0 + 14_234,
				outputTokens: 282,
				model: "rate-model",
				stopReason: "toolUse",
			}),
			metrics("aborted", {
				version: 1,
				timestamp: t0 + 15_000,
				completedAt: t0 + 15_000 + 32_147,
				model: "rate-model",
				stopReason: "aborted",
			}),
		];

		const summary = aggregateSessionTelemetry(branch);
		/* 282 tokens / 14.234s = 19.812 tok/s. The 32.147s aborted step has no output tokens. */
		expect(summary.turnSummaries[0]!.tps).toBeCloseTo(19.812, 3);

		const tokenless = aggregateSessionTelemetry([
			{ type: "message", id: "u2", message: { role: "user", content: "stop", timestamp: t0 } },
			metrics("only-aborted", {
				version: 1,
				timestamp: t0,
				completedAt: t0 + 5_000,
				stopReason: "error",
			}),
		]);
		expect(tokenless.turnSummaries[0]!.tps).toBeUndefined();

		const belowGate = aggregateSessionTelemetry([
			{ type: "message", id: "u3", message: { role: "user", content: "tiny", timestamp: t0 } },
			metrics("one-token", {
				version: 1,
				timestamp: t0,
				completedAt: t0 + 5_000,
				outputTokens: 1,
				stopReason: "stop",
			}),
		]);
		/* One output token is below the 2-token gate, so the turn still has no rate. */
		expect(belowGate.turnSummaries[0]!.tps).toBeUndefined();

		const withSubGateStep = aggregateSessionTelemetry([
			{ type: "message", id: "u4", message: { role: "user", content: "glitch", timestamp: t0 } },
			metrics("glitch-tool", {
				version: 1,
				timestamp: t0,
				completedAt: t0 + 6,
				outputTokens: 1_431,
				model: "rate-model",
				stopReason: "toolUse",
			}),
			metrics("normal-stop", {
				version: 1,
				timestamp: t0 + 1_000,
				firstContentAt: t0 + 1_500,
				completedAt: t0 + 6_000,
				outputTokens: 200,
				model: "rate-model",
				stopReason: "stop",
			}),
		]);
		/* The 6ms step is below the 100ms gate and excluded; 200 tokens / 5s = 40 tok/s. */
		expect(withSubGateStep.turnSummaries[0]!.tps).toBe(40);
	});

	it("aggregates turn throughput across steps and stars a mixed model ttft median", () => {
		const t0 = 1_000;
		const metrics = (
			id: string,
			data: ResponseMetricsData,
		): unknown => ({
			type: "custom",
			id,
			customType: METRICS_ENTRY_TYPE,
			data,
		});
		const branch: unknown[] = [
			{ type: "message", id: "u", message: { role: "user", content: "go", timestamp: t0 } },
			metrics("slow", {
				version: 1,
				timestamp: t0,
				firstContentAt: t0 + 400,
				completedAt: t0 + 4_000,
				streamDeltaCount: 8,
				outputTokens: 100,
				model: "measured-model",
				stopReason: "toolUse",
			}),
			metrics("fast", {
				version: 1,
				timestamp: t0 + 5_000,
				firstContentAt: t0 + 5_200,
				completedAt: t0 + 6_000,
				streamDeltaCount: 1,
				outputTokens: 100,
				model: "measured-model",
				stopReason: "stop",
			}),
			{ type: "message", id: "u2", message: { role: "user", content: "again", timestamp: t0 + 10_000 } },
			metrics("only-burst", {
				version: 1,
				timestamp: t0 + 10_000,
				firstContentAt: t0 + 12_000,
				completedAt: t0 + 13_000,
				streamDeltaCount: 1,
				outputTokens: 40,
				model: "burst-model",
				stopReason: "stop",
			}),
		];

		const summary = aggregateSessionTelemetry(branch);
		/* (100 + 100) / (4s + 1s) = 40, not the final step's 100 tok/s. */
		expect(summary.turnSummaries[0]!.tps).toBe(40);
		expect(summary.turnSummaries[0]!.ttftMs).toBe(400);
		expect(summary.turnSummaries[0]!.ttftStreamed).toBe(true);
		/* Samples are 400ms and 200ms. Median is 300, starred because the single-delta step is unmeasured. */
		expect(summary.modelGroups.find((group) => group.label === "measured-model")!.medianTtftMs).toBe(300);
		expect(summary.modelGroups.find((group) => group.label === "measured-model")!.medianTtftStreamed).toBe(
			false,
		);
		/* No streamed step: median of the only ttft (2000ms) and flagged unmeasured. */
		expect(summary.modelGroups.find((group) => group.label === "burst-model")!.medianTtftMs).toBe(2_000);
		expect(summary.modelGroups.find((group) => group.label === "burst-model")!.medianTtftStreamed).toBe(
			false,
		);

		const turnTtft = resolveTurnTtft(branch, "fast");
		expect(turnTtft).toEqual({ ttftMs: 400, streamed: true });
		const md = buildSessionUsageMarkdownTable(summary);
		expect(md).toContain("| measured-model | 2 | 0.3s* |");
		expect(md).toContain("| burst-model | 1 | 2s* |");
		expect(md).toContain("| #1 | measured-model | 0.4s | 40 |");
	});

	it("medians ttft over every step and stars the group when any step is unmeasured", () => {
		const t0 = 2_000;
		const metrics = (id: string, data: ResponseMetricsData): unknown => ({
			type: "custom",
			id,
			customType: METRICS_ENTRY_TYPE,
			data,
		});
		const summary = aggregateSessionTelemetry([
			{ type: "message", id: "u", message: { role: "user", content: "go", timestamp: t0 } },
			metrics("measured", {
				version: 1,
				timestamp: t0,
				firstContentAt: t0 + 400,
				completedAt: t0 + 4_000,
				streamDeltaCount: 8,
				outputTokens: 100,
				model: "mixed-model",
				stopReason: "toolUse",
			}),
			metrics("burst", {
				version: 1,
				timestamp: t0 + 5_000,
				firstContentAt: t0 + 5_200,
				completedAt: t0 + 6_000,
				streamDeltaCount: 1,
				outputTokens: 100,
				model: "mixed-model",
				stopReason: "stop",
			}),
			{ type: "message", id: "u2", message: { role: "user", content: "again", timestamp: t0 + 10_000 } },
			metrics("only-measured", {
				version: 1,
				timestamp: t0 + 10_000,
				firstContentAt: t0 + 10_400,
				completedAt: t0 + 11_000,
				streamDeltaCount: 6,
				outputTokens: 40,
				model: "with-gap",
				stopReason: "stop",
			}),
			metrics("no-tokens", {
				version: 1,
				timestamp: t0 + 12_000,
				completedAt: t0 + 13_000,
				model: "with-gap",
				stopReason: "aborted",
			}),
		]);

		const mixed = summary.modelGroups.find((group) => group.label === "mixed-model")!;
		/* Samples are 400ms and 200ms. Median is 300, and the single-delta step stars the group. */
		expect(mixed.calls).toBe(2);
		expect(mixed.medianTtftMs).toBe(300);
		expect(mixed.medianTtftStreamed).toBe(false);

		const withGap = summary.modelGroups.find((group) => group.label === "with-gap")!;
		/* The aborted step has no ttft, so the 400ms median stays but the group is unmeasured. */
		expect(withGap.calls).toBe(2);
		expect(withGap.medianTtftMs).toBe(400);
		expect(withGap.medianTtftStreamed).toBe(false);

		const md = buildSessionUsageMarkdownTable(summary);
		expect(md).toContain("| mixed-model | 2 | 0.3s* |");
		expect(md).toContain("| with-gap | 2 | 0.4s* |");
	});

	it("formats durations, rates, and assistant completion timestamps across datetime, cross-year, time, and off modes", () => {
		expect(formatMetricsDuration(0)).toBe("0s");
		expect(formatMetricsDuration(420)).toBe("0.4s");
		expect(formatMetricsDuration(2_000)).toBe("2s");
		expect(formatMetricsDuration(65_000)).toBe("1m 5s");
		expect(formatMetricsDuration(3_665_000)).toBe("1h 1m 5s");

		expect(formatMetricsRate(0.05)).toBe("<0.1");
		expect(formatMetricsRate(42.0)).toBe("42");
		expect(formatMetricsRate(42.36)).toBe("42.4");

		const now = new Date(2026, 10, 26, 12, 0, 0);
		const sameYear = new Date(2026, 10, 25, 19, 56, 0).getTime();
		const priorYear = new Date(2025, 10, 25, 19, 56, 0).getTime();

		expect(formatCompletionTimestamp(sameYear, "datetime", now)).toBe("25 Nov, 19:56");
		expect(formatCompletionTimestamp(priorYear, "datetime", now)).toBe("25 Nov 2025, 19:56");
		expect(formatCompletionTimestamp(sameYear, "time", now)).toBe("19:56");
		expect(formatCompletionTimestamp(sameYear, "off", now)).toBe("");
	});

	it("subtracts tool wait from step time and still counts every output token in the rate", () => {
		const withToolWait = computeStepMetrics({
			timestamp: 1_000,
			firstContentAt: 2_000,
			completedAt: 13_000,
			toolExecutionMs: 10_000,
			outputTokens: 100,
			reasoningTokens: 0,
			streamedThinkingChars: 0,
			streamDeltaCount: 6,
		});
		expect(withToolWait).toBeDefined();
		expect(withToolWait!.totalMs).toBe(2_000);
		/* 100 tokens / 2s of non-tool time = 50 tok/s. Six deltas measure ttft. */
		expect(withToolWait!.effectiveTps).toBeCloseTo(50, 5);
		expect(withToolWait!.streamed).toBe(true);

		const bufferedToolStep = computeStepMetrics({
			timestamp: 0,
			firstContentAt: 6_000,
			completedAt: 6_500,
			outputTokens: 288,
			reasoningTokens: 193,
			streamedThinkingChars: 42,
			streamDeltaCount: 2,
		});
		expect(bufferedToolStep).toBeDefined();
		/* 288 tokens / 6.5s = 44.308 tok/s, reasoning included. Two deltas still stream. */
		expect(bufferedToolStep!.effectiveTps).toBeCloseTo(44.308, 3);
		expect(bufferedToolStep!.streamed).toBe(true);
	});

	it("reports end-to-end step throughput and marks ttft from stream deltas, not first-content share", () => {
		/* Streamed thought summaries: 251 thinking chars for 354 reasoning tokens. Rate is the whole step. */
		const toolSummaryStep = computeStepMetrics({
			timestamp: 0,
			firstContentAt: 5_715,
			completedAt: 10_045,
			outputTokens: 534,
			reasoningTokens: 354,
			streamedThinkingChars: 251,
			streamDeltaCount: 83,
		});
		expect(toolSummaryStep).toBeDefined();
		/* 534 tokens / 10.045s = 53.161 tok/s. 83 deltas measure ttft even though content arrived late. */
		expect(toolSummaryStep!.effectiveTps).toBeCloseTo(53.161, 3);
		expect(toolSummaryStep!.streamed).toBe(true);

		/* Final stop step: streamed thinking summary, then a long text answer. Rate still uses the whole step. */
		const stopSummaryStep = computeStepMetrics({
			timestamp: 0,
			firstContentAt: 5_927,
			completedAt: 97_271,
			outputTokens: 5_716,
			reasoningTokens: 3_508,
			streamedThinkingChars: 3_518,
			streamDeltaCount: 2_976,
		});
		expect(stopSummaryStep).toBeDefined();
		/* 5716 tokens / 97.271s = 58.764 tok/s. */
		expect(stopSummaryStep!.effectiveTps).toBeCloseTo(58.764, 3);
		expect(stopSummaryStep!.streamed).toBe(true);

		/* Thinking summary arrived just before text. Those chars were streamed, so ttft stays measured. */
		const postHocBurstStop = computeStepMetrics({
			timestamp: 0,
			firstContentAt: 6_000,
			completedAt: 6_966,
			outputTokens: 163,
			reasoningTokens: 108,
			streamedThinkingChars: 205,
			streamDeltaCount: 11,
		});
		expect(postHocBurstStop).toBeDefined();
		/* 163 tokens / 6.966s = 23.399 tok/s. */
		expect(postHocBurstStop!.effectiveTps).toBeCloseTo(23.399, 3);
		expect(postHocBurstStop!.streamed).toBe(true);

		const silentReasoningStop = computeStepMetrics({
			timestamp: 0,
			firstContentAt: 7_248,
			completedAt: 17_149,
			outputTokens: 780,
			reasoningTokens: 94,
			streamedThinkingChars: 0,
			streamDeltaCount: 526,
		});
		expect(silentReasoningStop).toBeDefined();
		/* 780 tokens / 17.149s = 45.484 tok/s. Silent reasoning is not stripped from output tokens. */
		expect(silentReasoningStop!.effectiveTps).toBeCloseTo(45.484, 3);
		/* firstContentAt is the first text chunk after 94 unstreamed reasoning tokens, so ttft is not measured. */
		expect(silentReasoningStop!.streamed).toBe(false);

		/* 59 reasoning tokens, 0 thinking chars, 40 text deltas. 12079ms is not a measured first token. */
		const hiddenBeforeText = computeStepMetrics({
			timestamp: 0,
			firstContentAt: 12_079,
			completedAt: 12_763,
			outputTokens: 80,
			reasoningTokens: 59,
			streamedThinkingChars: 0,
			streamDeltaCount: 40,
		});
		expect(hiddenBeforeText?.ttftMs).toBe(12_079);
		expect(hiddenBeforeText!.streamed).toBe(false);

		/* Hidden reasoning before a tool call followed by later text still un-measures ttft. */
		const hiddenToolAndTextRecord: ResponseMetricsData = {
			version: 1,
			timestamp: 0,
			firstContentAt: 8_000,
			firstTextAt: 9_000,
			completedAt: 10_000,
			outputTokens: 100,
			reasoningTokens: 80,
			streamedThinkingChars: 0,
			streamDeltaCount: 12,
		};
		const hiddenBeforeToolAndText = computeStepMetrics(hiddenToolAndTextRecord);
		/* 100 tokens / 10s = 10 tok/s. Zero streamed thinking chars means ttft waited for server reasoning. */
		expect(hiddenBeforeToolAndText?.effectiveTps).toBe(10);
		expect(hiddenBeforeToolAndText!.streamed).toBe(false);
	});

	it("keeps ttft measured when an empty <think></think> block emits 1-2 delimiter tokens, while starring >= 3 unstreamed reasoning tokens or single-delta steps", () => {
		const singleDelimiter = computeStepMetrics({
			timestamp: 1_000,
			firstContentAt: 3_100,
			completedAt: 3_550,
			outputTokens: 64,
			reasoningTokens: 1,
			streamedThinkingChars: 0,
			streamDeltaCount: 41,
		});
		expect(singleDelimiter).toMatchObject({ ttftMs: 2_100, streamed: true });

		const twoDelimiters = computeStepMetrics({
			timestamp: 1_000,
			firstContentAt: 2_200,
			completedAt: 2_800,
			outputTokens: 72,
			reasoningTokens: 2,
			streamedThinkingChars: 0,
			streamDeltaCount: 38,
		});
		expect(twoDelimiters).toMatchObject({ ttftMs: 1_200, streamed: true });

		const singleDeltaEmptyDelimiter = computeStepMetrics({
			timestamp: 1_000,
			firstContentAt: 2_000,
			completedAt: 2_500,
			outputTokens: 64,
			reasoningTokens: 1,
			streamedThinkingChars: 0,
			streamDeltaCount: 1,
		});
		expect(singleDeltaEmptyDelimiter?.streamed).toBe(false);

		const threeUnstreamedReasoning = computeStepMetrics({
			timestamp: 1_000,
			firstContentAt: 2_000,
			completedAt: 2_500,
			outputTokens: 64,
			reasoningTokens: 3,
			streamedThinkingChars: 0,
			streamDeltaCount: 25,
		});
		expect(threeUnstreamedReasoning?.streamed).toBe(false);

		const t0 = 50_000;
		const branch: unknown[] = [
			{ type: "message", id: "u-qwen", message: { role: "user", content: "Read file", timestamp: t0 } },
			{
				type: "custom",
				id: "m-qwen-tool",
				customType: METRICS_ENTRY_TYPE,
				data: {
					version: 1,
					timestamp: t0,
					firstContentAt: t0 + 2_100,
					lastContentAt: t0 + 2_550,
					completedAt: t0 + 2_550,
					streamedThinkingChars: 0,
					streamDeltaCount: 41,
					outputTokens: 64,
					reasoningTokens: 1,
					model: "qwen4-35b-a3b",
					thinkingLevel: "high",
					stopReason: "toolUse",
				} satisfies ResponseMetricsData,
			},
			{
				type: "custom",
				id: "m-qwen-stop",
				customType: METRICS_ENTRY_TYPE,
				data: {
					version: 1,
					timestamp: t0 + 3_000,
					firstContentAt: t0 + 4_900,
					lastContentAt: t0 + 6_900,
					completedAt: t0 + 6_900,
					timeSinceUserMs: 6_900,
					streamedThinkingChars: 420,
					streamDeltaCount: 180,
					outputTokens: 240,
					reasoningTokens: 110,
					model: "qwen4-35b-a3b",
					thinkingLevel: "high",
					stopReason: "stop",
				} satisfies ResponseMetricsData,
			},
		];

		expect(resolveTurnTtft(branch, "m-qwen-stop")).toEqual({ ttftMs: 2_100, streamed: true });
		const summary = aggregateSessionTelemetry(branch);
		expect(summary.turnSummaries[0]).toMatchObject({ ttftMs: 2_100, ttftStreamed: true });
		expect(summary.modelGroups[0]).toMatchObject({
			label: "qwen4-35b-a3b (high)",
			calls: 2,
			medianTtftMs: 2_000,
			medianTtftStreamed: true,
		});
	});

	it("computes verified decodeTps strictly for full per-token streams and suppresses burst, buffered, summary, hidden, sub-250ms, and legacy steps", () => {
		const nonReasoningStream = computeStepMetrics({
			timestamp: 0,
			firstContentAt: 2_000,
			lastContentAt: 3_000,
			completedAt: 3_000,
			outputTokens: 100,
			reasoningTokens: 0,
			streamedThinkingChars: 0,
			streamDeltaCount: 50,
		});
		expect(nonReasoningStream?.effectiveTps).toBeCloseTo(33.333, 3);
		expect(nonReasoningStream?.decodeTps).toBeCloseTo(100, 5);

		const emptyThinkToolStep = computeStepMetrics({
			timestamp: 1_000,
			firstContentAt: 3_100,
			lastContentAt: 3_550,
			completedAt: 3_550,
			outputTokens: 64,
			reasoningTokens: 1,
			streamedThinkingChars: 0,
			streamDeltaCount: 41,
		});
		expect(emptyThinkToolStep?.effectiveTps).toBeCloseTo(25.098, 3);
		expect(emptyThinkToolStep?.decodeTps).toBeCloseTo(142.222, 3);

		const fullStreamedThinkStep = computeStepMetrics({
			timestamp: 0,
			firstContentAt: 1_500,
			lastContentAt: 3_500,
			completedAt: 3_500,
			outputTokens: 300,
			reasoningTokens: 120,
			streamedThinkingChars: 480,
			streamDeltaCount: 240,
		});
		expect(fullStreamedThinkStep?.effectiveTps).toBeCloseTo(85.714, 3);
		expect(fullStreamedThinkStep?.decodeTps).toBeCloseTo(150, 5);

		/* Exact 250ms window and ceil(outputTokens / 4) delta boundary pass; 249ms and 1 delta short reject. */
		expect(
			computeStepMetrics({
				timestamp: 0,
				firstContentAt: 750,
				lastContentAt: 1_000,
				completedAt: 1_000,
				outputTokens: 40,
				streamDeltaCount: 10,
			})?.decodeTps,
		).toBeCloseTo(160, 5);
		expect(
			computeStepMetrics({
				timestamp: 0,
				firstContentAt: 751,
				lastContentAt: 1_000,
				completedAt: 1_000,
				outputTokens: 40,
				streamDeltaCount: 10,
			})?.decodeTps,
		).toBeUndefined();
		expect(
			computeStepMetrics({
				timestamp: 0,
				firstContentAt: 500,
				lastContentAt: 1_000,
				completedAt: 1_000,
				outputTokens: 40,
				streamDeltaCount: 9,
			})?.decodeTps,
		).toBeUndefined();

		/* Buffered, post-hoc burst, thought-summary, and hidden-reasoning cloud steps return undefined decodeTps. */
		const bufferedToolStep = computeStepMetrics({
			timestamp: 0,
			firstContentAt: 6_000,
			lastContentAt: 6_500,
			completedAt: 6_500,
			outputTokens: 288,
			reasoningTokens: 193,
			streamedThinkingChars: 42,
			streamDeltaCount: 2,
		});
		expect(bufferedToolStep?.effectiveTps).toBeCloseTo(44.308, 3);
		expect(bufferedToolStep?.decodeTps).toBeUndefined();

		const toolSummaryStep = computeStepMetrics({
			timestamp: 0,
			firstContentAt: 5_715,
			lastContentAt: 10_045,
			completedAt: 10_045,
			outputTokens: 534,
			reasoningTokens: 354,
			streamedThinkingChars: 251,
			streamDeltaCount: 83,
		});
		expect(toolSummaryStep?.effectiveTps).toBeCloseTo(53.161, 3);
		expect(toolSummaryStep?.decodeTps).toBeUndefined();

		const stopSummaryStep = computeStepMetrics({
			timestamp: 0,
			firstContentAt: 5_927,
			lastContentAt: 97_271,
			completedAt: 97_271,
			outputTokens: 5_716,
			reasoningTokens: 3_508,
			streamedThinkingChars: 3_518,
			streamDeltaCount: 2_976,
		});
		expect(stopSummaryStep?.effectiveTps).toBeCloseTo(58.764, 3);
		expect(stopSummaryStep?.decodeTps).toBeUndefined();

		const postHocBurstStop = computeStepMetrics({
			timestamp: 0,
			firstContentAt: 6_000,
			lastContentAt: 6_966,
			completedAt: 6_966,
			outputTokens: 163,
			reasoningTokens: 108,
			streamedThinkingChars: 205,
			streamDeltaCount: 11,
		});
		expect(postHocBurstStop?.effectiveTps).toBeCloseTo(23.399, 3);
		expect(postHocBurstStop?.decodeTps).toBeUndefined();

		const silentReasoningStop = computeStepMetrics({
			timestamp: 0,
			firstContentAt: 7_248,
			lastContentAt: 17_149,
			completedAt: 17_149,
			outputTokens: 780,
			reasoningTokens: 94,
			streamedThinkingChars: 0,
			streamDeltaCount: 526,
		});
		expect(silentReasoningStop?.effectiveTps).toBeCloseTo(45.484, 3);
		expect(silentReasoningStop?.decodeTps).toBeUndefined();

		expect(
			computeStepMetrics({
				timestamp: 0,
				firstContentAt: 12_079,
				lastContentAt: 12_763,
				completedAt: 12_763,
				outputTokens: 80,
				reasoningTokens: 59,
				streamedThinkingChars: 0,
				streamDeltaCount: 40,
			})?.decodeTps,
		).toBeUndefined();

		/* Group aggregation medians verified decodeTps steps, skips sub-250ms steps, and renders '-' for unverified models. */
		const t0 = 100_000;
		const branch: unknown[] = [
			{ type: "message", id: "u1", message: { role: "user", content: "Run", timestamp: t0 } },
			{
				type: "custom",
				id: "m-stream-1",
				customType: METRICS_ENTRY_TYPE,
				data: {
					version: 1,
					timestamp: t0,
					firstContentAt: t0 + 1_000,
					lastContentAt: t0 + 2_000,
					completedAt: t0 + 2_000,
					streamedThinkingChars: 0,
					streamDeltaCount: 60,
					outputTokens: 140,
					reasoningTokens: 1,
					model: "qwen4-local",
					thinkingLevel: "high",
					stopReason: "toolUse",
				} satisfies ResponseMetricsData,
			},
			{
				type: "custom",
				id: "m-stream-short-window",
				customType: METRICS_ENTRY_TYPE,
				data: {
					version: 1,
					timestamp: t0 + 2_100,
					firstContentAt: t0 + 2_900,
					lastContentAt: t0 + 3_100,
					completedAt: t0 + 3_100,
					streamedThinkingChars: 0,
					streamDeltaCount: 15,
					outputTokens: 30,
					reasoningTokens: 1,
					model: "qwen4-local",
					thinkingLevel: "high",
					stopReason: "toolUse",
				} satisfies ResponseMetricsData,
			},
			{
				type: "custom",
				id: "m-stream-2",
				customType: METRICS_ENTRY_TYPE,
				data: {
					version: 1,
					timestamp: t0 + 3_200,
					firstContentAt: t0 + 4_200,
					lastContentAt: t0 + 6_200,
					completedAt: t0 + 6_200,
					timeSinceUserMs: 6_200,
					streamedThinkingChars: 360,
					streamDeltaCount: 160,
					outputTokens: 320,
					reasoningTokens: 120,
					model: "qwen4-local",
					thinkingLevel: "high",
					stopReason: "stop",
				} satisfies ResponseMetricsData,
			},
			{ type: "message", id: "u2", message: { role: "user", content: "Cloud", timestamp: t0 + 10_000 } },
			{
				type: "custom",
				id: "m-cloud-summary",
				customType: METRICS_ENTRY_TYPE,
				data: {
					version: 1,
					timestamp: t0 + 10_000,
					firstContentAt: t0 + 15_715,
					lastContentAt: t0 + 20_045,
					completedAt: t0 + 20_045,
					timeSinceUserMs: 10_045,
					streamedThinkingChars: 251,
					streamDeltaCount: 83,
					outputTokens: 534,
					reasoningTokens: 354,
					model: "cloud-summary",
					thinkingLevel: "high",
					stopReason: "stop",
				} satisfies ResponseMetricsData,
			},
		];

		const summary = aggregateSessionTelemetry(branch);
		const localGroup = summary.modelGroups.find((g) => g.label === "qwen4-local (high)")!;
		const cloudGroup = summary.modelGroups.find((g) => g.label === "cloud-summary (high)")!;
		/* Step rates: 140/2s = 70, 30/1s = 30, 320/3s = 106.667 -> median 70. Decode rates: 140/1s = 140, 320/2s = 160 -> median 150. */
		expect(localGroup.medianEffectiveTps).toBeCloseTo(70, 5);
		expect(localGroup.medianDecodeTps).toBeCloseTo(150, 5);
		expect(cloudGroup.medianEffectiveTps).toBeCloseTo(53.161, 3);
		expect(cloudGroup.medianDecodeTps).toBeUndefined();

		const tables = buildSessionUsageTables(summary);
		expect(tables.modelGroups.columns).toEqual([
			"modelGroup",
			"calls",
			"ttft",
			"rate",
			"decodeRate",
			"apiTime",
			"output",
		]);
		expect(tables.turns.columns).toEqual(["turn", "model", "ttft", "rate", "duration", "output"]);

		const md = buildSessionUsageMarkdownTable(summary);
		expect(md).toContain("| qwen4-local (high) | 3 | 1s | 70 | 150 | 6s | 490 (122) |");
		expect(md).toContain("| cloud-summary (high) | 1 | 5.7s | 53.2 | - | 10s | 534 (354) |");
	});

	it("renders intermediate toolUse rows whenever a step rate is computable, including buffered single-chunk steps", () => {
		expect(
			isDisplayableToolStepMetrics({
				version: 1,
				timestamp: 0,
				firstContentAt: 9_452,
				completedAt: 9_452,
				streamedThinkingChars: 0,
				streamDeltaCount: 1,
				outputTokens: 389,
				reasoningTokens: 104,
				stopReason: "toolUse",
			}),
		).toBe(true);

		expect(
			isDisplayableToolStepMetrics({
				version: 1,
				timestamp: 0,
				firstContentAt: 17_957,
				completedAt: 17_976,
				streamedThinkingChars: 0,
				streamDeltaCount: 1,
				outputTokens: 192,
				stopReason: "toolUse",
			}),
		).toBe(true);

		expect(
			isDisplayableToolStepMetrics({
				version: 1,
				timestamp: 0,
				firstContentAt: 5_715,
				completedAt: 10_045,
				streamedThinkingChars: 251,
				streamDeltaCount: 83,
				outputTokens: 534,
				reasoningTokens: 354,
				stopReason: "toolUse",
			}),
		).toBe(true);
	});

	it("records multi-step streaming timings deterministically with an injected clock", () => {
		let now = 10_000;
		const recorder = createResponseMetricsRecorder(() => now);

		recorder.onAgentStart();
		recorder.onMessageStart({ role: "user", timestamp: 10_000 });

		now = 10_100;
		recorder.onTurnStart("high");
		const step1Msg = {
			role: "assistant",
			timestamp: 10_100,
			model: "alpha-pro",
			stopReason: "toolUse",
			usage: { input: 800, cacheRead: 200, output: 140, reasoning: 60 },
		};
		recorder.onMessageStart(step1Msg);

		now = 10_500;
		recorder.onMessageUpdate(step1Msg, { type: "thinking_delta", delta: " Plan step " });
		now = 10_900;
		recorder.onMessageUpdate(step1Msg, { type: "toolcall_delta", delta: "{\"path\":\"a.ts\"}" });
		now = 11_020;
		recorder.onMessageUpdate(step1Msg, { type: "toolcall_end", toolCall: { id: "tc1" } });
		now = 11_050;
		recorder.onToolExecutionStart();
		now = 11_350;
		recorder.onToolExecutionEnd();
		now = 11_600;
		recorder.onMessageEnd(step1Msg, [{ type: "message", message: { role: "user", timestamp: 10_000 } }]);

		const step1Recorded = recorder.onTurnEnd(step1Msg);
		expect(step1Recorded).toEqual({
			version: 1,
			timestamp: 10_100,
			firstContentAt: 10_500,
			lastContentAt: 10_900,
			completedAt: 11_600,
			toolExecutionMs: 300 + 120,
			streamedThinkingChars: 11,
			streamDeltaCount: 2,
			inputTokens: 800,
			cacheReadTokens: 200,
			outputTokens: 140,
			reasoningTokens: 60,
			model: "alpha-pro",
			thinkingLevel: "high",
			stopReason: "toolUse",
		});

		now = 12_000;
		recorder.onTurnStart("medium");
		const step2Msg = {
			role: "assistant",
			timestamp: 12_000,
			model: "alpha-pro",
			stopReason: "stop",
			usage: { output: 90 },
		};
		recorder.onMessageStart(step2Msg);
		now = 12_400;
		recorder.onMessageUpdate(step2Msg, { type: "text_delta", delta: "Done." });
		now = 12_500;
		recorder.onToolExecutionStart();
		now = 13_000;
		recorder.onMessageEnd(step2Msg, []);

		const step2Recorded = recorder.onTurnEnd(step2Msg);
		expect(step2Recorded).toMatchObject({
			version: 1,
			timestamp: 12_000,
			firstContentAt: 12_400,
			firstTextAt: 12_400,
			lastContentAt: 12_400,
			completedAt: 13_000,
			toolExecutionMs: 500,
			timeSinceUserMs: 3_000,
			outputTokens: 90,
			model: "alpha-pro",
			thinkingLevel: "medium",
			stopReason: "stop",
		});

		recorder.reset();
		expect(recorder.onTurnEnd(step2Msg)).toBeUndefined();
	});

	it("classifies intermediate Response Metrics nodes across live entries and historical pi-stamp payloads", () => {
		expect(
			classifyIntermediateMetricsNode({
				entry: {
					type: "custom",
					customType: METRICS_ENTRY_TYPE,
					data: {
						version: 1,
						timestamp: 1_000,
						firstContentAt: 1_400,
						completedAt: 2_400,
						streamDeltaCount: 20,
						outputTokens: 120,
						stopReason: "toolUse",
					},
				},
			}),
		).toBe("displayable");

		/* A short burst stays visible: 80 tokens over a 1.0s step still have an honest rate */
		expect(
			classifyIntermediateMetricsNode({
				entry: {
					type: "custom",
					customType: METRICS_ENTRY_TYPE,
					data: {
						version: 1,
						timestamp: 1_000,
						firstContentAt: 1_900,
						completedAt: 2_000,
						streamDeltaCount: 5,
						outputTokens: 80,
						stopReason: "toolUse",
					},
				},
			}),
		).toBe("displayable");

		/* Historical pi-stamp stores stopReason under nested metadata. */
		expect(
			classifyIntermediateMetricsNode({
				entry: {
					type: "custom",
					customType: LEGACY_STAMP_ENTRY_TYPE,
					data: {
						role: "assistant",
						timestamp: 5_000,
						firstContentAt: 5_500,
						completedAt: 7_500,
						outputTokens: 150,
						metadata: { stopReason: "toolUse" },
					},
				},
			}),
		).toBe("displayable");

		expect(
			classifyIntermediateMetricsNode({
				entry: {
					type: "custom",
					customType: METRICS_ENTRY_TYPE,
					data: {
						version: 1,
						timestamp: 1_000,
						firstContentAt: 1_200,
						completedAt: 2_200,
						outputTokens: 90,
						stopReason: "stop",
					},
				},
			}),
		).toBeUndefined();
	});

	it("keeps header context-window usage and Context Inspector snapshot totals identical across zero, missing, and reported usage", () => {
		const branch = [
			{ type: "message", message: { role: "user", content: "Explain context accounting" } },
			{
				type: "message",
				message: {
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "Inspecting system prompt and branch" },
						{ type: "text", text: "Here is the breakdown." },
					],
				},
			},
		];
		const fakePi = { getAllTools: () => [{ name: "read" }, { name: "edit" }] } as Pick<
			ExtensionAPI,
			"getAllTools"
		> as ExtensionAPI;

		const makeCtx = (tokens: number | undefined): ExtensionContext =>
			({
				cwd: "/tmp/workspace",
				model: { id: "blue-model", name: "Blue Model", contextWindow: 100_000 },
				getSystemPrompt: () => "System instructions with <skill name=\"a\"> and <skill name=\"b\">",
				getContextUsage: () =>
					tokens === undefined
						? undefined
						: { tokens, contextWindow: 100_000, percent: (tokens / 100_000) * 100 },
				sessionManager: {
					getBranch: () => branch,
					getEntries: () => branch,
					getSessionId: () => "sess-42",
					getSessionName: () => "Review Session",
				},
			}) as Pick<
				ExtensionContext,
				"cwd" | "model" | "getSystemPrompt" | "getContextUsage" | "sessionManager"
			> as ExtensionContext;

		/* Before the first turn, the host may report usage.tokens === 0; header and inspector both count system prompt + branch. */
		const zeroCtx = makeCtx(0);
		const zeroHeader = measureContextWindowUsage(zeroCtx);
		const zeroSnap = buildContextWindowSnapshot(fakePi, zeroCtx, branch);
		expect(zeroHeader.usedTokens).toBeGreaterThan(0);
		expect(zeroHeader.usedTokens).toBe(zeroSnap.totalTokens);
		expect(zeroHeader.percent).toBeCloseTo(zeroSnap.percent, 6);
		expect(zeroSnap.skillCount).toBe(2);
		expect(zeroSnap.toolCount).toBe(2);

		/* Missing usage and explicit usage.tokens > 0 also match identically across both views. */
		const missingCtx = makeCtx(undefined);
		expect(measureContextWindowUsage(missingCtx).usedTokens).toBe(
			buildContextWindowSnapshot(fakePi, missingCtx, branch).totalTokens,
		);

		const reportedCtx = makeCtx(12_345);
		const reportedHeader = measureContextWindowUsage(reportedCtx);
		const reportedSnap = buildContextWindowSnapshot(fakePi, reportedCtx, branch);
		expect(reportedHeader.usedTokens).toBe(12_345);
		expect(reportedSnap.totalTokens).toBe(12_345);
		expect(
			reportedSnap.systemTokens +
				reportedSnap.messageTokens +
				reportedSnap.reasoningAndOverheadTokens,
		).toBe(12_345);
	});

	it("parses numeric, K/M shorthand, and percentage context window specs with clamping and rejects malformed values", () => {
		expect(parseContextWindowSpec(700_000, 1_000_000)).toBe(700_000);
		expect(parseContextWindowSpec("700000", 1_000_000)).toBe(700_000);
		expect(parseContextWindowSpec("800K", 1_000_000)).toBe(800_000);
		expect(parseContextWindowSpec("512k", 1_000_000)).toBe(512_000);
		expect(parseContextWindowSpec("0.8M", 1_000_000)).toBe(800_000);
		expect(parseContextWindowSpec(" 512 K ", 1_000_000)).toBe(512_000);
		expect(parseContextWindowSpec("80%", 1_000_000)).toBe(800_000);
		expect(parseContextWindowSpec(500, 1_000_000)).toBe(1_000);
		expect(parseContextWindowSpec("1.5M", 1_000_000)).toBe(1_000_000);
		expect(parseContextWindowSpec(100, 500)).toBe(500);

		for (const malformed of [
			undefined,
			"",
			"   ",
			"abc",
			"0",
			"-50K",
			"150%",
			0,
			-100,
			Number.NaN,
			Number.POSITIVE_INFINITY,
		]) {
			expect(parseContextWindowSpec(malformed, 1_000_000)).toBeUndefined();
		}
	});

	it("resolves effective context window precedence across exact keys, specificity-ranked globs, model metadata, and defaults", () => {
		const model = {
			provider: "external-cli",
			id: "alpha-4-pro",
			effectiveContextWindow: 512_000,
		};

		expect(
			resolveEffectiveContextWindow(model, 1_000_000, {
				"external-cli/*": "900K",
				"external-cli/alpha-4-*": "800K",
				"alpha-4-pro": "700K",
				"EXTERNAL-CLI/ALPHA-4-PRO": "600K",
			}),
		).toBe(600_000);

		expect(
			resolveEffectiveContextWindow(model, 1_000_000, {
				"external-cli/*": "900K",
				"external-cli/alpha-4-*": "800K",
				"alpha-4-pro": "700K",
			}),
		).toBe(700_000);

		expect(
			resolveEffectiveContextWindow(model, 1_000_000, {
				"external-cli/*": "900K",
				"external-cli/alpha-4-*": "800K",
				"alpha-*": "650K",
			}),
		).toBe(800_000);

		expect(
			resolveEffectiveContextWindow(model, 1_000_000, {
				"external-cli/*": "900K",
				"alpha-*": "650K",
			}),
		).toBe(900_000);

		expect(
			resolveEffectiveContextWindow(model, 1_000_000, {
				"alpha-*": "650K",
				"alpha-4-*": "620K",
			}),
		).toBe(620_000);

		expect(
			resolveEffectiveContextWindow(model, 1_000_000, {
				"external-cli/alpha-4-pro": "not-a-valid-ceiling",
			}),
		).toBe(512_000);

		expect(resolveEffectiveContextWindow(model, 1_000_000, {})).toBe(512_000);
		expect(
			resolveEffectiveContextWindow({ provider: "external-cli", id: "alpha-4-pro" }, 1_000_000, {}),
		).toBe(1_000_000);
	});

	it("keeps measureContextWindowUsage and buildContextWindowSnapshot aligned on effective ceilings while preserving rawContextWindow and standard models", () => {
		const branch = [
			{ type: "message", message: { role: "user", content: "Inspect effective context window" } },
			{
				type: "message",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "Checking effective ceiling." }],
				},
			},
		];
		const fakePi = { getAllTools: () => [{ name: "read" }] } as Pick<
			ExtensionAPI,
			"getAllTools"
		> as ExtensionAPI;

		const makeModelCtx = (effectiveContextWindow?: number): ExtensionContext =>
			({
				cwd: "/tmp/workspace",
				model: {
					provider: "external-cli",
					id: "alpha-4-pro",
					name: "Alpha 4 Pro",
					contextWindow: 1_000_000,
					...(effectiveContextWindow !== undefined ? { effectiveContextWindow } : {}),
				},
				getSystemPrompt: () => "System instructions",
				getContextUsage: () => ({
					tokens: 256_000,
					contextWindow: 1_000_000,
					percent: 25.6,
				}),
				sessionManager: {
					getBranch: () => branch,
					getEntries: () => branch,
					getSessionId: () => "sess-effective",
					getSessionName: () => "Effective Window",
				},
			}) as Pick<
				ExtensionContext,
				"cwd" | "model" | "getSystemPrompt" | "getContextUsage" | "sessionManager"
			> as ExtensionContext;

		const effectiveCtx = makeModelCtx(512_000);
		const effectiveUsage = measureContextWindowUsage(effectiveCtx);
		const effectiveSnap = buildContextWindowSnapshot(fakePi, effectiveCtx, branch);

		expect(effectiveUsage.contextWindow).toBe(512_000);
		expect(effectiveUsage.rawContextWindow).toBe(1_000_000);
		expect(effectiveUsage.percent).toBeCloseTo(50, 6);
		expect(effectiveSnap.contextWindow).toBe(512_000);
		expect(effectiveSnap.rawContextWindow).toBe(1_000_000);
		expect(effectiveSnap.percent).toBeCloseTo(50, 6);
		expect(effectiveSnap.freeTokens).toBe(256_000);

		const standardCtx = makeModelCtx(undefined);
		const standardUsage = measureContextWindowUsage(standardCtx);
		const standardSnap = buildContextWindowSnapshot(fakePi, standardCtx, branch);

		expect(standardUsage.contextWindow).toBe(1_000_000);
		expect(standardUsage.rawContextWindow).toBe(1_000_000);
		expect(standardUsage.percent).toBeCloseTo(25.6, 6);
		expect(standardSnap.contextWindow).toBe(1_000_000);
		expect(standardSnap.rawContextWindow).toBe(1_000_000);
		expect(standardSnap.percent).toBeCloseTo(25.6, 6);
		expect(standardSnap.freeTokens).toBe(744_000);
	});

	it("handles multi-star wildcard patterns linearly without regex backtracking", () => {
		const model = { provider: "external-cli", id: "alpha-4-pro" };
		expect(
			resolveEffectiveContextWindow(model, 1_000_000, {
				"*alpha*4*pro*": "640K",
			}),
		).toBe(640_000);

		const pathologicalPattern = `${"*a".repeat(12)}b`;
		const pathologicalModel = { provider: "external-cli", id: `${"a".repeat(25)}c` };
		const startedAt = performance.now();
		expect(
			resolveEffectiveContextWindow(pathologicalModel, 1_000_000, {
				[pathologicalPattern]: "500K",
			}),
		).toBe(1_000_000);
		expect(performance.now() - startedAt).toBeLessThan(50);
	});

	it("guards against NaN and non-positive host contextWindow values without producing NaN metrics", () => {
		const branch = [{ type: "message", message: { role: "user", content: "Check NaN fallback" } }];
		const fakePi = { getAllTools: () => [] } as Pick<
			ExtensionAPI,
			"getAllTools"
		> as ExtensionAPI;

		const makeCtx = (
			usageWindow: number | undefined,
			modelWindow: number | undefined,
			reportedPercent = 25,
		): ExtensionContext =>
			({
				cwd: "/tmp/workspace",
				model: {
					provider: "external-cli",
					id: "alpha-4-pro",
					name: "Alpha 4 Pro",
					...(modelWindow !== undefined ? { contextWindow: modelWindow } : {}),
				},
				getSystemPrompt: () => "System instructions",
				getContextUsage: () => ({
					tokens: 50_000,
					contextWindow: usageWindow,
					percent: reportedPercent,
				}),
				sessionManager: {
					getBranch: () => branch,
					getEntries: () => branch,
					getSessionId: () => "sess-nan-guard",
					getSessionName: () => "NaN Guard",
				},
			}) as Pick<
				ExtensionContext,
				"cwd" | "model" | "getSystemPrompt" | "getContextUsage" | "sessionManager"
			> as ExtensionContext;

		const nanWithModelFallback = makeCtx(Number.NaN, 500_000, 10);
		const fallbackUsage = measureContextWindowUsage(nanWithModelFallback);
		const fallbackSnap = buildContextWindowSnapshot(fakePi, nanWithModelFallback, branch);
		expect(fallbackUsage.rawContextWindow).toBe(500_000);
		expect(fallbackUsage.contextWindow).toBe(500_000);
		expect(fallbackUsage.percent).toBeCloseTo(10, 6);
		expect(fallbackSnap.freeTokens).toBe(450_000);

		const nanWithoutModelWindow = makeCtx(Number.NaN, undefined, 25);
		const defaultUsage = measureContextWindowUsage(nanWithoutModelWindow);
		const defaultSnap = buildContextWindowSnapshot(fakePi, nanWithoutModelWindow, branch);
		expect(defaultUsage.rawContextWindow).toBe(200_000);
		expect(defaultUsage.contextWindow).toBe(200_000);
		expect(defaultUsage.percent).toBeCloseTo(25, 6);
		expect(defaultSnap.freeTokens).toBe(150_000);

		const nonPositiveCtx = makeCtx(0, -100, 25);
		expect(measureContextWindowUsage(nonPositiveCtx).rawContextWindow).toBe(200_000);

		const divergentModelFallback = makeCtx(Number.NaN, 500_000, 25);
		const divergentModelUsage = measureContextWindowUsage(divergentModelFallback);
		const divergentModelSnap = buildContextWindowSnapshot(fakePi, divergentModelFallback, branch);
		expect(divergentModelUsage.percent).toBeCloseTo(10, 6);
		expect(divergentModelSnap.percent).toBeCloseTo(10, 6);

		const divergentDefaultFallback = makeCtx(Number.NaN, undefined, 90);
		const divergentDefaultUsage = measureContextWindowUsage(divergentDefaultFallback);
		const divergentDefaultSnap = buildContextWindowSnapshot(
			fakePi,
			divergentDefaultFallback,
			branch,
		);
		expect(divergentDefaultUsage.percent).toBeCloseTo(25, 6);
		expect(divergentDefaultSnap.percent).toBeCloseTo(25, 6);

		const missingUsageWindow = makeCtx(undefined, 500_000, 80);
		expect(measureContextWindowUsage(missingUsageWindow).percent).toBeCloseTo(10, 6);

		const nanPercentNonPositiveCtx = makeCtx(0, -100, Number.NaN);
		const nanPercentUsage = measureContextWindowUsage(nanPercentNonPositiveCtx);
		expect(nanPercentUsage.rawContextWindow).toBe(200_000);
		expect(nanPercentUsage.percent).toBeCloseTo(25, 6);

		const validMatchingUsage = makeCtx(100_000, 500_000, 42.5);
		const matchingUsage = measureContextWindowUsage(validMatchingUsage);
		const matchingSnap = buildContextWindowSnapshot(fakePi, validMatchingUsage, branch);
		expect(matchingUsage.contextWindow).toBe(100_000);
		expect(matchingUsage.percent).toBeCloseTo(42.5, 6);
		expect(matchingSnap.percent).toBeCloseTo(42.5, 6);

		expect(parseContextWindowSpec("50%", Number.NaN)).toBe(100_000);
		expect(resolveEffectiveContextWindow(undefined, Number.NaN, {})).toBe(200_000);
	});
});
