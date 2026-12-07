import { describe, expect, it } from "vitest";
import { renderUsageModalSection } from "../src/features/context-inspector/inspector-modal.ts";
import type { SessionTelemetrySummary } from "../src/features/context-inspector/telemetry.ts";
import { buildSessionUsageTables } from "../src/features/context-inspector/usage-table.ts";

const paint = {
	dim: (text: string) => text,
	val: (text: string) => text,
	accent: (text: string) => text,
};

describe("usage modal numeric columns", () => {
	it("keeps hour durations and wide counts instead of clipping them to the old floors", () => {
		/*
		 * 3_661_000 ms = 3661 s = 1*3600 + 1*60 + 1 = 1h 1m 1s.
		 * Unmeasured ttft appends *, so the model TTFT cell is 1h 1m 1s* (10 chars, old floor 7).
		 * 7_322_000 ms = 7322 s = 2*3600 + 2*60 + 2 = 2h 2m 2s. Streamed, so no star.
		 * 36_610_000 ms = 36610 s = 10*3600 + 10*60 + 10 = 10h 10m 10s (12 chars, old API floor 7).
		 * 360_000_000 ms = 360000 s = 100*3600 + 0*60 + 0 = 100h 0m 0s (10 chars, old Duration floor 7).
		 * 123456.7 formats as 123456.7; the modal rate cell appends " t/s" (12 chars, old floor 9).
		 * 100000 calls is 6 chars, old Calls floor is 5. #100000 is 7 chars, old Turn floor is 5.
		 */
		const summary = {
			turnCount: 100_000,
			modelCalls: 100_000,
			inputTokens: 0,
			cacheReadTokens: 0,
			outputTokens: 1,
			reasoningTokens: 0,
			totalTokens: 1,
			costTotal: 0,
			apiTimeMs: 36_610_000,
			records: [],
			modelGroups: [
				{
					label: "m",
					calls: 100_000,
					medianTtftMs: 3_661_000,
					medianTtftStreamed: false,
					medianEffectiveTps: 123_456.7,
					apiTimeMs: 36_610_000,
					outputTokens: 1,
					reasoningTokens: 0,
				},
			],
			turnSummaries: [
				{
					turnIndex: 100_000,
					model: "m",
					stepCount: 1,
					ttftMs: 7_322_000,
					ttftStreamed: true,
					tps: 123_456.7,
					durationMs: 360_000_000,
					outputTokens: 1,
					reasoningTokens: 0,
					completedAt: 360_000_000,
				},
			],
		} satisfies SessionTelemetrySummary;

		const tables = buildSessionUsageTables(summary);
		const modelRow = renderUsageModalSection(tables.modelGroups, 160, paint).bodyRows[0] ?? "";
		const turnRow = renderUsageModalSection(tables.turns, 160, paint).bodyRows[0] ?? "";

		expect(modelRow).toContain("100000");
		expect(modelRow).toContain("1h 1m 1s*");
		expect(modelRow).toContain("123456.7 t/s");
		expect(modelRow).toContain("10h 10m 10s");
		expect(turnRow).toContain("#100000");
		expect(turnRow).toContain("2h 2m 2s");
		expect(turnRow).toContain("123456.7 t/s");
		expect(turnRow).toContain("100h 0m 0s");
		expect(modelRow).not.toContain("…");
		expect(turnRow).not.toContain("…");
	});
});
