import { describe, expect, it } from "vitest";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { classifyIntermediateMetricsNode } from "../src/features/context-inspector/index.ts";
import { createResponseMetricsRecorder } from "../src/features/context-inspector/step-recorder.ts";
import {
	aggregateSessionTelemetry,
	buildSessionUsageMarkdownTable,
	computeStepMetrics,
	formatCompletionTimestamp,
	formatMetricsDuration,
	formatMetricsRate,
	isDisplayableToolStepMetrics,
	LEGACY_STAMP_ENTRY_TYPE,
	METRICS_ENTRY_TYPE,
	normalizeLegacyPiStamp,
	type ResponseMetricsData,
} from "../src/features/context-inspector/telemetry.ts";
import {
	buildContextWindowSnapshot,
	measureContextWindowUsage,
} from "../src/shared/context-window.ts";

describe("Telemetry aggregation, legacy pi-stamp normalization, and formatting (pure seam)", () => {
	it("computes TTFT, decode duration, stream tok/s, and effective tok/s accurately with safety bounds", () => {
		const computed = computeStepMetrics({
			timestamp: 1_000,
			firstContentAt: 1_500,
			firstTextAt: 2_000,
			completedAt: 5_500,
			outputTokens: 200,
		});
		expect(computed).toBeDefined();
		expect(computed!.totalMs).toBe(4_500);
		expect(computed!.ttftMs).toBe(500);
		expect(computed!.firstTextMs).toBe(1_000);
		expect(computed!.decodeMs).toBe(4_000);
		expect(computed!.streamTps).toBeCloseTo(50, 5);
		expect(computed!.effectiveTps).toBeCloseTo(200 / 4.5, 5);

		const tooShort = computeStepMetrics({
			timestamp: 1_000,
			firstContentAt: 1_010,
			completedAt: 1_050,
			outputTokens: 100,
		});
		expect(tooShort?.streamTps).toBeUndefined();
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
		expect(summary.modelGroups[0]!.medianStreamTps).toBe(50);

		expect(summary.turnSummaries).toHaveLength(2);
		expect(summary.turnSummaries[0]!.turnIndex).toBe(1);
		expect(summary.turnSummaries[0]!.durationMs).toBe(7_400);
		expect(summary.turnSummaries[0]!.stepCount).toBe(2);
		expect(summary.turnSummaries[1]!.turnIndex).toBe(2);
		expect(summary.turnSummaries[1]!.durationMs).toBe(3_700);
		expect(summary.turnSummaries[1]!.model).toBe("beta-model");

		const md = buildSessionUsageMarkdownTable(summary);
		expect(md).toContain("| Model + Effort | Calls | Med TTFT | Stream tok/s | API time | Output (reasoning) |");
		expect(md).toContain("| alpha-model (medium) | 2 | 0.6s | 50 | 6.4s | 260 (70) |");
		expect(md).toContain("| Turn | Model | TTFT | tok/s | Duration | Output |");
		expect(md).toContain("| #1 | alpha-model | 0.4s | 50 | 7.4s | 260 |");
		expect(md).toContain("| #2 | beta-model | 0.6s | 40 | 3.7s | 120 |");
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

	it("excludes tool execution wait and unstreamed reasoning tokens from model generation speed", () => {
		/* Инструмент выполнялся 10 секунд между toolcall_delta и завершением шага */
		const withToolWait = computeStepMetrics({
			timestamp: 1_000,
			firstContentAt: 2_000,
			completedAt: 13_000,
			toolExecutionMs: 10_000,
			outputTokens: 100,
			reasoningTokens: 0,
			streamedThinkingChars: 0,
			streamDeltaCount: 6,
			stopReason: "toolUse",
		});
		expect(withToolWait).toBeDefined();
		expect(withToolWait!.totalMs).toBe(2_000);
		expect(withToolWait!.decodeMs).toBe(1_000);
		expect(withToolWait!.streamTps).toBeCloseTo(100, 5);
		expect(withToolWait!.effectiveTps).toBeCloseTo(50, 5);

		/* Провайдер сгенерировал 200 скрытых reasoning-токенов до firstContentAt и буферизованно сбросил вызов инструмента */
		const bufferedToolStep = computeStepMetrics({
			timestamp: 0,
			firstContentAt: 6_000,
			completedAt: 6_500,
			outputTokens: 288,
			reasoningTokens: 193,
			streamedThinkingChars: 42,
			streamDeltaCount: 2,
			stopReason: "toolUse",
		});
		expect(bufferedToolStep).toBeDefined();
		expect(bufferedToolStep!.streamTps).toBeUndefined();
		expect(bufferedToolStep!.effectiveTps).toBeCloseTo(288 / 6.5, 5);
	});

	it("keeps reasoning tokens in streamTps when condensed thought summaries stream live, while excluding unstreamed or post-hoc reasoning bursts", () => {
		/* Стриминговые thought summaries (Gemini/Antigravity): 251 символ сводки на 354 reasoning-токена за 4.33s decode */
		const toolSummaryStep = computeStepMetrics({
			timestamp: 0,
			firstContentAt: 5_715,
			completedAt: 10_045,
			outputTokens: 534,
			reasoningTokens: 354,
			streamedThinkingChars: 251,
			streamDeltaCount: 83,
			stopReason: "toolUse",
		});
		expect(toolSummaryStep).toBeDefined();
		expect(toolSummaryStep!.streamTps).toBeCloseTo(534 / 4.33, 2);
		expect(toolSummaryStep!.streamTps!).toBeGreaterThan(toolSummaryStep!.effectiveTps!);

		/* Финальный stop-шаг со стримившейся сводкой мыслей (~1 символ/токен) перед длинным текстовым ответом */
		const stopSummaryStep = computeStepMetrics({
			timestamp: 0,
			firstContentAt: 5_927,
			firstTextAt: 60_693,
			completedAt: 97_271,
			outputTokens: 5_716,
			reasoningTokens: 3_508,
			streamedThinkingChars: 3_518,
			streamDeltaCount: 2_976,
			stopReason: "stop",
		});
		expect(stopSummaryStep).toBeDefined();
		expect(stopSummaryStep!.streamTps).toBeCloseTo(5_716 / 91.344, 2);
		expect(stopSummaryStep!.streamTps!).toBeGreaterThan(stopSummaryStep!.effectiveTps!);

		/* Постфактум-вспышка сводки прямо перед текстом (< 250ms до firstTextAt): reasoning шёл до firstContentAt */
		const postHocBurstStop = computeStepMetrics({
			timestamp: 0,
			firstContentAt: 6_000,
			firstTextAt: 6_120,
			completedAt: 6_966,
			outputTokens: 163,
			reasoningTokens: 108,
			streamedThinkingChars: 205,
			streamDeltaCount: 11,
			stopReason: "stop",
		});
		expect(postHocBurstStop).toBeDefined();
		expect(postHocBurstStop!.streamTps).toBeCloseTo((163 - 108) / 0.846, 2);

		/* Полностью нестримившиеся размышления (0 символов thinking_delta) по-прежнему исключаются из пост-стрима */
		const silentReasoningStop = computeStepMetrics({
			timestamp: 0,
			firstContentAt: 7_248,
			firstTextAt: 7_248,
			completedAt: 17_149,
			outputTokens: 780,
			reasoningTokens: 94,
			streamedThinkingChars: 0,
			streamDeltaCount: 526,
			stopReason: "stop",
		});
		expect(silentReasoningStop).toBeDefined();
		expect(silentReasoningStop!.streamTps).toBeCloseTo((780 - 94) / 9.901, 2);
	});

	it("suppresses intermediate toolUse transcript rows when no streaming decode window occurred", () => {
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
		).toBe(false);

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
		).toBe(false);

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

		/* Шаг 1 (toolUse): стриминг мысли + toolcall_delta с паузой replay >= 50ms + выполнение тула */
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

		/* Шаг 2 (финальный stop): незакрытый toolExecutionStartedAt закрывается по completedAt, timeSinceUserMs сохраняется */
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

		/* Короткая вспышка (< 250ms decodeMs) подавляется даже при streamDeltaCount > 2 */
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
		).toBe("suppressed");

		/* Исторический pi-stamp хранит stopReason во вложенном metadata */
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

		/* До первого хода хост может вернуть usage.tokens === 0: шапка и инспектор оба считают системный промпт + ветку */
		const zeroCtx = makeCtx(0);
		const zeroHeader = measureContextWindowUsage(zeroCtx);
		const zeroSnap = buildContextWindowSnapshot(fakePi, zeroCtx, branch);
		expect(zeroHeader.usedTokens).toBeGreaterThan(0);
		expect(zeroHeader.usedTokens).toBe(zeroSnap.totalTokens);
		expect(zeroHeader.percent).toBeCloseTo(zeroSnap.percent, 6);
		expect(zeroSnap.skillCount).toBe(2);
		expect(zeroSnap.toolCount).toBe(2);

		/* При отсутствии usage и при точном usage.tokens > 0 оба представления также полностью совпадают */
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
});
