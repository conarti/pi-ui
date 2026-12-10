import { visibleWidth } from "@earendil-works/pi-tui";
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
					medianDecodeTps: 234_567.8,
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
		const modelSec = renderUsageModalSection(tables.modelGroups, 160, paint);
		const modelRow = modelSec.bodyRows[0] ?? "";
		const turnSec = renderUsageModalSection(tables.turns, 160, paint);
		const turnRow = turnSec.bodyRows[0] ?? "";

		expect(modelSec.headerRow).toContain("Step t/s");
		expect(modelSec.headerRow).toContain("Decode t/s");
		expect(turnSec.headerRow).toContain("Step t/s");
		expect(modelRow).toContain("100000");
		expect(modelRow).toContain("1h 1m 1s*");
		expect(modelRow).toContain("123456.7 t/s");
		expect(modelRow).toContain("234567.8 t/s");
		expect(modelRow).toContain("10h 10m 10s");
		expect(turnRow).toContain("#100000");
		expect(turnRow).toContain("2h 2m 2s");
		expect(turnRow).toContain("123456.7 t/s");
		expect(turnRow).toContain("100h 0m 0s");
		expect(modelRow).not.toContain("…");
		expect(turnRow).not.toContain("…");

		/* Even at default 82-col modal innerWidth (78) and narrow 56-col innerWidth, wide numeric cells stay unclipped within innerWidth. */
		for (const innerWidth of [78, 56, 48]) {
			const narrowModel = renderUsageModalSection(tables.modelGroups, innerWidth, paint);
			expect(visibleWidth(narrowModel.headerRow)).toBeLessThanOrEqual(innerWidth);
			expect(visibleWidth(narrowModel.bodyRows[0]!)).toBeLessThanOrEqual(innerWidth);
			expect(narrowModel.bodyRows[0]).toContain("100000");
			expect(narrowModel.bodyRows[0]).toContain("1h 1m 1s*");
			expect(narrowModel.bodyRows[0]).toContain("123456.7");
			expect(narrowModel.bodyRows[0]).toContain("234567.8");
			expect(narrowModel.bodyRows[0]).toContain("10h 10m 10s");
			expect(narrowModel.bodyRows[0]).not.toContain("…");

			const narrowTurn = renderUsageModalSection(tables.turns, innerWidth, paint);
			expect(visibleWidth(narrowTurn.headerRow)).toBeLessThanOrEqual(innerWidth);
			expect(visibleWidth(narrowTurn.bodyRows[0]!)).toBeLessThanOrEqual(innerWidth);
			expect(narrowTurn.bodyRows[0]).not.toContain("…");
		}
	});

	it("renders Step t/s, Decode t/s, and '-' fallback down to minWidth 44 (innerWidth 40) without exceeding innerWidth or clipping numeric cells", () => {
		const summary: SessionTelemetrySummary = {
			turnCount: 2,
			modelCalls: 130,
			inputTokens: 10_000,
			cacheReadTokens: 5_000,
			outputTokens: 91_633,
			reasoningTokens: 41_640,
			totalTokens: 101_633,
			costTotal: 0,
			apiTimeMs: 252_000,
			records: [],
			modelGroups: [
				{
					label: "qwen4-35b-a3b (high)",
					calls: 129,
					medianTtftMs: 2_100,
					medianTtftStreamed: true,
					medianEffectiveTps: 85.9,
					medianDecodeTps: 143.0,
					apiTimeMs: 245_000,
					outputTokens: 91_100,
					reasoningTokens: 41_286,
				},
				{
					label: "cloud-burst (high)",
					calls: 1,
					medianTtftMs: 5_700,
					medianTtftStreamed: true,
					medianEffectiveTps: 53.2,
					apiTimeMs: 7_000,
					outputTokens: 533,
					reasoningTokens: 354,
				},
			],
			turnSummaries: [
				{
					turnIndex: 1,
					model: "qwen4-35b-a3b",
					thinkingLevel: "high",
					stepCount: 129,
					ttftMs: 2_100,
					ttftStreamed: true,
					tps: 85.9,
					durationMs: 250_000,
					outputTokens: 91_100,
					reasoningTokens: 41_286,
					completedAt: 250_000,
				},
			],
		};

		const tables = buildSessionUsageTables(summary);
		for (const innerWidth of [78, 60, 48, 40]) {
			const modelSec = renderUsageModalSection(tables.modelGroups, innerWidth, paint);
			expect(visibleWidth(modelSec.headerRow)).toBeLessThanOrEqual(innerWidth);
			expect(modelSec.headerRow).toContain("Step t/s");
			expect(modelSec.headerRow).toContain("Decode t/s");
			for (const row of modelSec.bodyRows) {
				expect(visibleWidth(row)).toBeLessThanOrEqual(innerWidth);
			}
			expect(modelSec.bodyRows[0]).toContain("129");
			expect(modelSec.bodyRows[0]).toContain("2.1s");
			expect(modelSec.bodyRows[0]).toContain("85.9");
			expect(modelSec.bodyRows[0]).toContain("143");
			expect(modelSec.bodyRows[0]).toContain("4m 5s");
			expect(modelSec.bodyRows[1]).toContain("53.2");
			expect(modelSec.bodyRows[1]).toMatch(/\s-\s/u);

			/* Only the leading flex model-label column may truncate on narrow viewports; numeric tail never clips. */
			const tailAfterLabel = modelSec.bodyRows[0]!.slice(modelSec.bodyRows[0]!.indexOf("129"));
			expect(tailAfterLabel).not.toContain("…");
		}
	});
});
