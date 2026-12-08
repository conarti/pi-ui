import { performance } from "node:perf_hooks";
import type { FileEntry } from "@earendil-works/pi-coding-agent";
import { Markdown } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import { findChatContainer } from "../src/shared/host-tui-tree.js";
import { withPiUiConfigRenderPass } from "../src/shared/pi-ui-config.js";
import { createInteractiveHarness } from "./harness/index.js";

function buildHeavyMarkdownReport(turn: number, subIndex: number): string {
	const codeLines = Array.from(
		{ length: 60 },
		(_, idx) => `export const computedValue_${turn}_${subIndex}_${idx} = (${turn} + ${idx}) * 42;`,
	).join("\n");
	return [
		`### Completed slice ${turn}-${subIndex}`,
		"Verified module boundaries, referential caches, and transcript projections.",
		"Updated integration assertions and confirmed clean diagnostics.",
		"",
		"```ts",
		codeLines,
		"```",
		"",
		"```ts",
		codeLines,
		"```",
	].join("\n");
}

function buildHeavySubagentTask(turn: number, subIndex: number): string {
	const snippet = Array.from(
		{ length: 45 },
		(_, idx) => `type Field_${turn}_${subIndex}_${idx} = { readonly id: string; readonly count: number };`,
	).join("\n");
	return [
		`Audit and refactor feature module ${turn}-${subIndex} while keeping public exports minimal.`,
		"",
		"```ts",
		snippet,
		"```",
	].join("\n");
}

function buildSubagentUsage() {
	return {
		input: 5000,
		output: 800,
		cacheRead: 4000,
		cacheWrite: 0,
		cost: 0.01,
	};
}

interface SeedEntryPusher {
	(entry: Record<string, unknown>): void;
}

function appendMetricsEntry(push: SeedEntryPusher, timestamp: number, stopReason: "toolUse" | "stop"): void {
	push({
		type: "custom",
		customType: "response-metrics",
		data: {
			version: 1,
			timestamp,
			completedAt: timestamp + 640,
			firstContentAt: timestamp + 160,
			lastContentAt: timestamp + 620,
			streamedThinkingChars: 48,
			streamDeltaCount: 14,
			outputTokens: 72,
			reasoningTokens: 24,
			inputTokens: 1200,
			model: "faux/faux-1",
			thinkingLevel: "off",
			stopReason,
		},
	});
}

function appendToolExchange(
	push: SeedEntryPusher,
	input: {
		readonly callId: string;
		readonly toolName: string;
		readonly args: Record<string, unknown>;
		readonly outputText: string;
		readonly details?: Record<string, unknown>;
		readonly timestamp: number;
	},
): void {
	push({
		type: "message",
		message: {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: `Inspecting ${input.callId}...` },
				{ type: "toolCall", id: input.callId, name: input.toolName, arguments: input.args },
			],
			api: "openai-responses",
			provider: "faux",
			model: "faux-1",
			usage: {
				input: 1100,
				output: 64,
				cacheRead: 850,
				cacheWrite: 0,
				totalTokens: 2014,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: input.timestamp,
		},
	});
	appendMetricsEntry(push, input.timestamp, "toolUse");
	push({
		type: "message",
		message: {
			role: "toolResult",
			toolCallId: input.callId,
			toolName: input.toolName,
			content: [{ type: "text", text: input.outputText }],
			...(input.details ? { details: input.details } : {}),
			isError: false,
			timestamp: input.timestamp + 40,
		},
	});
}

function createLargeSubagentSessionEntries(turnCount: number, subagentOnly = false): FileEntry[] {
	const entries: Record<string, unknown>[] = [
		{
			type: "session",
			version: 3,
			id: "large-subagent-fps-session",
			timestamp: "2026-01-01T00:00:00.000Z",
			cwd: "/tmp",
		},
	];
	let prevId: string | null = null;
	let seq = 1;
	const push: SeedEntryPusher = (entry) => {
		const id = `entry_${seq++}`;
		entries.push({
			...entry,
			id,
			parentId: prevId,
			timestamp: new Date(1_700_000_000_000 + seq).toISOString(),
		});
		prevId = id;
	};

	let ts = 1_700_000_000_000;
	for (let turn = 0; turn < turnCount; turn += 1) {
		push({
			type: "message",
			message: {
				role: "user",
				content: [{ type: "text", text: `Turn ${turn}: review subagent slice and run checks` }],
				timestamp: (ts += 100),
			},
		});

		if (!subagentOnly) {
			for (let step = 0; step < 8; step += 1) {
				appendToolExchange(push, {
					callId: `read_${turn}_${step}`,
					toolName: "read",
					args: { path: `src/features/slice-${step}.ts` },
					outputText: "export const value = 1;\n".repeat(5),
					timestamp: (ts += 100),
				});
			}

			for (let cmd = 0; cmd < 6; cmd += 1) {
				appendToolExchange(push, {
					callId: `cmd_${turn}_${cmd}`,
					toolName: cmd % 2 === 0 ? "bash" : "codemode",
					args:
						cmd % 2 === 0
							? { command: `npx vitest run tests/slice-${cmd}.test.ts` }
							: { code: `return await tools.read({ path: "src/mod-${cmd}.ts" });`, toolSummary: "Read module" },
					outputText: "PASS 4 tests\n",
					timestamp: (ts += 100),
				});
			}
		}

		for (let sub = 0; sub < 2; sub += 1) {
			const task = buildHeavySubagentTask(turn, sub);
			const finalOutput = buildHeavyMarkdownReport(turn, sub);
			const runId = `bg_${turn}_${sub}`;
			const isBackground = sub === 1;
			appendToolExchange(push, {
				callId: `sub_${turn}_${sub}`,
				toolName: "subagent",
				args: { agent: "worker", task, run_in_background: isBackground },
				outputText: isBackground ? `Started ${runId}` : `Finished ${runId}`,
				details: {
					agent: "worker",
					roleLabel: "Worker",
					task,
					cwd: "/tmp",
					status: isBackground ? "running" : "completed",
					planMode: false,
					background: isBackground,
					runId,
					resolvedModel: "faux/faux-1",
					resolvedThinking: "medium",
					steps: [
						{ toolName: "read", status: "done", summary: "src/index.ts" },
						{ toolName: "edit", status: "done", summary: "src/feature.ts" },
					],
					turns: 4,
					maxTurns: 200,
					toolCalls: 6,
					elapsedMs: 8400,
					usage: buildSubagentUsage(),
					finalOutput: isBackground ? "" : finalOutput,
				},
				timestamp: (ts += 100),
			});

			if (isBackground) {
				push({
					type: "custom_message",
					customType: "conarti-subagent-notification",
					content: finalOutput,
					display: true,
					details: {
						agent: "worker",
						roleLabel: "Worker",
						task,
						cwd: "/tmp",
						status: "completed",
						planMode: false,
						background: true,
						runId,
						resolvedModel: "faux/faux-1",
						resolvedThinking: "medium",
						steps: [{ toolName: "edit", status: "done", summary: "src/feature.ts" }],
						turns: 5,
						maxTurns: 200,
						toolCalls: 7,
						elapsedMs: 9200,
						usage: buildSubagentUsage(),
						finalOutput,
					},
				});
			}
		}

		const finalTs = (ts += 100);
		push({
			type: "message",
			message: {
				role: "assistant",
				content: [{ type: "text", text: `Turn ${turn} verified and ready.` }],
				api: "openai-responses",
				provider: "faux",
				model: "faux-1",
				usage: {
					input: 1400,
					output: 80,
					cacheRead: 1000,
					cacheWrite: 0,
					totalTokens: 2480,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: finalTs,
			},
		});
		appendMetricsEntry(push, finalTs, "stop");
	}

	return entries as unknown as FileEntry[];
}

describe("Large Subagent session frame throughput and preview fidelity", () => {
	it("memoizes transcript grouping, settled tool headers, and metrics classification across 30 fps frames", async () => {
		const entries = createLargeSubagentSessionEntries(50);
		const harness = await createInteractiveHarness({
			width: 140,
			height: 42,
			initialEntries: entries,
		});

		try {
			const renderable = harness.tui as {
				requestRender: (force?: boolean) => void;
				renderNow?: (force?: boolean) => void;
			};
			const chat = findChatContainer(harness.tui);
			expect(chat).toBeDefined();

			renderable.requestRender();
			renderable.renderNow?.();
			renderable.requestRender();
			renderable.renderNow?.();

			const firstLines = chat!.render(140);
			const secondLines = chat!.render(140);
			expect(secondLines).toBe(firstLines);

			let codemodeArgsReads = 0;
			let metricsStopReasonReads = 0;
			for (const child of chat!.children) {
				const toolName: unknown = Reflect.get(child, "toolName");
				const rawArgs: unknown = Reflect.get(child, "args");
				if (toolName === "codemode" && typeof rawArgs === "object" && rawArgs !== null) {
					const currentSummary: unknown = Reflect.get(rawArgs, "toolSummary");
					Object.defineProperty(rawArgs, "toolSummary", {
						configurable: true,
						enumerable: true,
						get() {
							codemodeArgsReads += 1;
							return currentSummary;
						},
					});
				}
				const rawEntry: unknown = Reflect.get(child, "entry");
				if (
					typeof rawEntry === "object" &&
					rawEntry !== null &&
					Reflect.get(rawEntry, "customType") === "response-metrics"
				) {
					const rawData: unknown = Reflect.get(rawEntry, "data");
					if (typeof rawData === "object" && rawData !== null) {
						const currentStop: unknown = Reflect.get(rawData, "stopReason");
						Object.defineProperty(rawData, "stopReason", {
							configurable: true,
							enumerable: true,
							get() {
								metricsStopReasonReads += 1;
								return currentStop;
							},
						});
					}
				}
			}

			const tChatStart = performance.now();
			withPiUiConfigRenderPass(() => {
				for (let frame = 0; frame < 20; frame += 1) {
					expect(chat!.render(140)).toBe(firstLines);
				}
			});
			const twentyChatRendersMs = performance.now() - tChatStart;

			expect(codemodeArgsReads).toBe(0);
			expect(metricsStopReasonReads).toBe(0);
			expect(twentyChatRendersMs).toBeLessThan(2_000);
		} finally {
			await harness.dispose();
		}
	}, 60_000);

	it("avoids full-document Markdown syntax highlighting when resizing collapsed Subagent cards", async () => {
		const entries = createLargeSubagentSessionEntries(45, true);
		const harness = await createInteractiveHarness({
			width: 140,
			height: 42,
			initialEntries: entries,
		});

		try {
			const chat = findChatContainer(harness.tui);
			expect(chat).toBeDefined();

			const markdownSources: string[] = [];
			const origMarkdownRender = Markdown.prototype.render;
			const mdSpy = vi
				.spyOn(Markdown.prototype, "render")
				.mockImplementation(function (this: Markdown, width: number) {
					const src = Reflect.get(this, "text");
					if (typeof src === "string") {
						markdownSources.push(src);
					}
					return origMarkdownRender.call(this, width);
				});

			let resizedLines: readonly string[] = [];
			let resizeChatMs = 0;
			try {
				const tResizeStart = performance.now();
				resizedLines = chat!.render(128);
				resizeChatMs = performance.now() - tResizeStart;
			} finally {
				mdSpy.mockRestore();
			}

			expect(resizedLines.length).toBeGreaterThan(200);
			expect(markdownSources.length).toBeGreaterThan(0);
			expect(Math.max(...markdownSources.map((s) => s.length))).toBeLessThan(1_000);
			expect(
				markdownSources.some((s) =>
					/computedValue_\d+_\d+_59\b|Field_\d+_\d+_44\b/u.test(s),
				),
			).toBe(false);
			expect(resizeChatMs).toBeLessThan(2_000);
		} finally {
			await harness.dispose();
		}
	}, 60_000);

	it("preserves collapsed code-fence previews and full expanded Markdown output on Subagent notification cards", async () => {
		const task = [
			"Refactor `turn-viewport` compositing seam",
			"",
			"```ts",
			"export const hiddenInCollapsedTask = 123;",
			"```",
		].join("\n");
		const finalOutput = [
			"```ts",
			"const previewLineOne = 1;",
			"const previewLineTwo = 2;",
			"const previewLineThree = 3;",
			"const expandedOnlyTailLine = 999;",
			"```",
		].join("\n");

		const entries: Record<string, unknown>[] = [
			{
				type: "session",
				version: 3,
				id: "subagent-preview-fidelity",
				timestamp: "2026-01-01T00:00:00.000Z",
				cwd: "/tmp",
			},
			{
				type: "message",
				id: "u1",
				parentId: null,
				timestamp: "2026-01-01T00:00:01.000Z",
				message: {
					role: "user",
					content: [{ type: "text", text: "Check background subagent preview" }],
					timestamp: 1_700_000_000_100,
				},
			},
			{
				type: "custom_message",
				id: "n1",
				parentId: "u1",
				timestamp: "2026-01-01T00:00:02.000Z",
				customType: "conarti-subagent-notification",
				content: finalOutput,
				display: true,
				details: {
					agent: "worker",
					roleLabel: "Worker",
					task,
					cwd: "/tmp",
					status: "completed",
					planMode: false,
					background: true,
					runId: "bg_fidelity_1",
					resolvedModel: "faux/faux-1",
					resolvedThinking: "medium",
					steps: [{ toolName: "edit", status: "done", summary: "src/shared/turn-viewport.ts" }],
					turns: 2,
					maxTurns: 200,
					toolCalls: 1,
					elapsedMs: 3100,
					usage: buildSubagentUsage(),
					finalOutput,
				},
			},
		];

		const harness = await createInteractiveHarness({
			width: 120,
			height: 36,
			initialEntries: entries as unknown as FileEntry[],
		});

		try {
			const collapsedSnap = harness.screen();
			const collapsedText = collapsedSnap.text();
			expect(collapsedText).toContain("Refactor turn-viewport compositing seam…");
			expect(collapsedText).toContain("const previewLineOne = 1;");
			expect(collapsedText).toContain("const previewLineTwo = 2;");
			expect(collapsedText).not.toContain("expandedOnlyTailLine");
			expect(collapsedText).not.toContain("hiddenInCollapsedTask");

			const hit = collapsedSnap.findText("Subagent · Worker");
			expect(hit).toBeDefined();

			await harness.mouseClick(hit!.col + 2, hit!.row + 1);
			const expandedText = harness.screen().text();
			expect(expandedText).toContain("hiddenInCollapsedTask");
			expect(expandedText).toContain("expandedOnlyTailLine");
		} finally {
			await harness.dispose();
		}
	});

	it("fails the harness frame invariant when a settled transcript component clones its rendered lines", async () => {
		const entries = createLargeSubagentSessionEntries(2, true);
		const harness = await createInteractiveHarness({
			width: 120,
			height: 36,
			initialEntries: entries,
		});

		try {
			const chat = findChatContainer(harness.tui);
			expect(chat).toBeDefined();
			const promptChild = chat!.children[0]!;
			const origRender = promptChild.render.bind(promptChild);
			promptChild.render = (width: number) => [...origRender(width)];
			try {
				expect(() => harness.flushFrame()).toThrow(/[FrameInvariant].*ADR-0008/);
			} finally {
				promptChild.render = origRender;
			}
			expect(() => harness.flushFrame()).not.toThrow();
		} finally {
			await harness.dispose();
		}
	});
});
