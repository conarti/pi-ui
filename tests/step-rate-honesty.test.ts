import { describe, expect, it } from "vitest";
import {
	computeStepMetrics,
	isDisplayableToolStepMetrics,
	type ResponseMetricsData,
} from "../src/features/context-inspector/telemetry.ts";

/* Fixtures copied from real `response-metrics` entries in user sessions
 * (`~/.pi/agent/sessions`) so the regression pins actual step shapes. */
function step(overrides: Partial<ResponseMetricsData> & { outputTokens: number }): ResponseMetricsData {
	return {
		version: 1,
		timestamp: 0,
		completedAt: 0,
		streamedThinkingChars: 0,
		streamDeltaCount: 0,
		...overrides,
	};
}

describe("step rate honesty", () => {
	it("reports tokens per step second for a bursty tool step instead of crediting every token to the tail", () => {
		/* 169 tokens over 11.2s with the first content at 96% of the step: the old formula
		 * credited all of them to the 0.4s tail and reported 406 tok/s. */
		const data = step({
			completedAt: 11_195,
			firstContentAt: 10_779,
			streamedThinkingChars: 190,
			streamDeltaCount: 21,
			outputTokens: 169,
			reasoningTokens: 117,
			stopReason: "toolUse",
		});
		const computed = computeStepMetrics(data)!;

		/* 169 tokens / 11.195s = 15.096 tok/s. 21 deltas means the step streamed, so ttft is measured. */
		expect(computed.effectiveTps).toBeCloseTo(15.096, 3);
		expect(computed.streamed).toBe(true);
	});

	it("reports tokens per step second for a long orchestrated step dominated by provider work", () => {
		/* 233 tokens over 103s with the first content at 99% of the step: reported 296 tok/s. */
		const data = step({
			completedAt: 102_875,
			firstContentAt: 102_087,
			streamedThinkingChars: 0,
			streamDeltaCount: 48,
			outputTokens: 233,
			reasoningTokens: 0,
			stopReason: "toolUse",
		});
		const computed = computeStepMetrics(data)!;

		/* 233 tokens / 102.875s = 2.265 tok/s. Late first content does not un-measure a multi-delta step. */
		expect(computed.effectiveTps).toBeCloseTo(2.265, 3);
		expect(computed.streamed).toBe(true);
	});

	it("keeps the honest rate for a step whose first content arrived early", () => {
		/* 3960 tokens over 34.3s with the first content at 14%: both estimates agree. */
		const data = step({
			completedAt: 34_262,
			firstContentAt: 4_888,
			streamedThinkingChars: 1_913,
			streamDeltaCount: 411,
			outputTokens: 3_960,
			reasoningTokens: 2_607,
			stopReason: "toolUse",
		});
		const computed = computeStepMetrics(data)!;

		/* 3960 tokens / 34.262s = 115.580 tok/s. */
		expect(computed.effectiveTps).toBeCloseTo(115.58, 2);
		expect(computed.streamed).toBe(true);
	});

	it("reports 25 tok/s for 100 output tokens across a 4s step", () => {
		/* 100 / 4s = 25. timestamp 0, no tool wait, so totalMs is the whole step. */
		const computed = computeStepMetrics(
			step({
				completedAt: 4_000,
				firstContentAt: 3_200,
				outputTokens: 100,
				streamDeltaCount: 6,
				stopReason: "stop",
			}),
		)!;
		expect(computed.effectiveTps).toBe(25);
		/* First content is at 80% of the step, but 6 deltas still count as streamed. */
		expect(computed.streamed).toBe(true);
	});

	it("withholds the rate for degenerate steps that cannot host a measurement", () => {
		const tooFast = computeStepMetrics(
			step({ completedAt: 40, firstContentAt: 10, outputTokens: 300, stopReason: "stop" }),
		)!;
		const noTokens = computeStepMetrics(
			step({ completedAt: 5_000, firstContentAt: 1_000, outputTokens: 0, stopReason: "stop" }),
		)!;

		expect(tooFast.effectiveTps).toBeUndefined();
		expect(noTokens.effectiveTps).toBeUndefined();
	});

	it("keeps buffered tool steps visible instead of hiding them for lacking a decode window", () => {
		/* The row 5905650 used to hide: one chunk, no decode window, honest throughput. */
		const buffered = step({
			completedAt: 9_452,
			firstContentAt: 9_452,
			streamDeltaCount: 1,
			outputTokens: 389,
			reasoningTokens: 104,
			stopReason: "toolUse",
		});
		const computed = computeStepMetrics(buffered)!;

		expect(isDisplayableToolStepMetrics(buffered)).toBe(true);
		/* 389 tokens / 9.452s = 41.155 tok/s. One delta is not a streamed step. */
		expect(computed.effectiveTps).toBeCloseTo(41.155, 3);
		expect(computed.streamed).toBe(false);
	});

	it("does not divide by totalMs when deciding whether ttft was measured", () => {
		const zero = computeStepMetrics(
			step({ completedAt: 0, firstContentAt: 0, outputTokens: 4, streamDeltaCount: 1, stopReason: "stop" }),
		)!;
		expect(zero.totalMs).toBe(0);
		expect(zero.streamed).toBe(false);
	});

	it("still hides rows that have no rate to render", () => {
		expect(isDisplayableToolStepMetrics(step({ completedAt: 5_000, outputTokens: 0, stopReason: "toolUse" }))).toBe(false);
		expect(isDisplayableToolStepMetrics(step({ completedAt: 30, firstContentAt: 10, outputTokens: 300, stopReason: "toolUse" }))).toBe(false);
	});
});
