import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	LEGACY_STAMP_ENTRY_TYPE,
	METRICS_ENTRY_TYPE,
	type ResponseMetricsData,
} from "../src/features/context-inspector/telemetry.ts";
import { getActiveHostRuntime } from "../src/shared/host-runtime.ts";
import { hasBlockingModalOverlay } from "../src/shared/modal-card.ts";
import { updatePiUiUserConfig } from "../src/shared/pi-ui-config.ts";
import { requestRender } from "../src/shared/ui-action-bridge.ts";
import {
	createAssistantMessageEventStream,
	createInteractiveHarness,
	DEFAULT_EXTENSION_ENTRY,
	fauxAssistantMessage,
	makeAssistantEntry,
	makeUserEntry,
	type AssistantMessage,
	type InteractiveHarness,
} from "./harness/index.ts";

function makeStreamAssistant(
	content: AssistantMessage["content"],
	opts: {
		timestamp: number;
		stopReason?: AssistantMessage["stopReason"];
		model?: string;
		usage?: Partial<AssistantMessage["usage"]>;
	},
): AssistantMessage {
	const baseUsage = {
		input: 400,
		output: 120,
		cacheRead: 600,
		cacheWrite: 0,
		reasoning: 30,
		totalTokens: 1_120,
		cost: { input: 0.001, output: 0.002, cacheRead: 0.0005, cacheWrite: 0, total: 0.0035 },
		...opts.usage,
	};
	return {
		role: "assistant",
		content,
		api: "faux-api",
		provider: "faux",
		model: opts.model ?? "faux-1",
		usage: baseUsage,
		stopReason: opts.stopReason ?? "stop",
		timestamp: opts.timestamp,
	};
}

function createDeferredStreamQueue() {
	const created: Array<ReturnType<typeof createAssistantMessageEventStream>> = [];
	const waiters: Array<(stream: ReturnType<typeof createAssistantMessageEventStream>) => void> = [];
	return {
		handler: () => {
			const stream = createAssistantMessageEventStream();
			const waiter = waiters.shift();
			if (waiter) waiter(stream);
			else created.push(stream);
			return stream;
		},
		nextStream: (): Promise<ReturnType<typeof createAssistantMessageEventStream>> => {
			const existing = created.shift();
			if (existing) return Promise.resolve(existing);
			return new Promise((resolve) => waiters.push(resolve));
		},
	};
}

async function openSlashWithoutWaiting(harness: InteractiveHarness, cmd: string): Promise<void> {
	await harness.paste(cmd, true);
	await harness.pressKey("\r");
	await harness.flush();
}

describe("Absorbed Response Metrics and unified 3-tab Context Inspector (real InteractiveMode)", () => {
	let harness: InteractiveHarness | undefined;
	const tempDirs: string[] = [];

	function allocateTempDir(prefix: string): string {
		const dir = mkdtempSync(join(tmpdir(), prefix));
		tempDirs.push(dir);
		return dir;
	}

	afterEach(async () => {
		vi.useRealTimers();
		if (harness) {
			await harness.dispose();
			harness = undefined;
		}
		while (tempDirs.length > 0) {
			rmSync(tempDirs.pop()!, { recursive: true, force: true });
		}
	});

	it("silently neutralizes standalone response-metrics and embed-working-status extensions in both load orders while preserving historical pi-stamp history", async () => {
		const extDir = allocateTempDir("pi-ui-legacy-metrics-");
		mkdirSync(extDir, { recursive: true });
		const legacyMetricsPath = join(extDir, "response-metrics.ts");
		const legacyWorkingPath = join(extDir, "embed-working-status.ts");

		writeFileSync(
			legacyMetricsPath,
			`
import { Text } from "@earendil-works/pi-tui";
export default function (pi) {
	pi.registerEntryRenderer("response-metrics", () => new Text("LEGACY_METRICS_ROW", 0, 0));
	pi.registerEntryRenderer("pi-stamp", () => new Text("LEGACY_STAMP_ROW", 0, 0));
	pi.registerCommand("stats", {
		description: "Legacy stats command",
		handler: async (_args, ctx) => {
			ctx.ui.notify("LEGACY_STATS_TRIGGERED", "warning");
		},
	});
	pi.on("turn_end", () => {
		pi.appendEntry("response-metrics", { version: 1, timestamp: 1, completedAt: 2, legacyMarker: true });
	});
}
`,
			"utf8",
		);

		writeFileSync(
			legacyWorkingPath,
			`
export default function (pi) {
	pi.on("session_start", (_event, ctx) => {
		ctx.ui.setWorkingMessage("LEGACY_WORKING_BANNER");
		ctx.ui.setWidget("embed-working-status", ["LEGACY_WORKING_WIDGET"]);
	});
	pi.on("agent_start", (_event, ctx) => {
		ctx.ui.setWorkingMessage("LEGACY_WORKING_ACTIVE");
	});
}
`,
			"utf8",
		);

		const now = new Date();
		const t0 = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 14, 30, 0).getTime();

		for (const order of ["before", "after"] as const) {
			const extensionPaths =
				order === "before"
					? [legacyMetricsPath, legacyWorkingPath, DEFAULT_EXTENSION_ENTRY]
					: [DEFAULT_EXTENSION_ENTRY, legacyMetricsPath, legacyWorkingPath];

			harness = await createInteractiveHarness({
				theme: "dark",
				width: 100,
				height: 30,
				loadDefaultExtension: false,
				additionalExtensionPaths: extensionPaths,
				initialEntries: [
					makeUserEntry("u-hist", null, "Historical prompt", t0),
					makeAssistantEntry("a-hist", "u-hist", "Historical assistant answer", t0 + 2_500),
					{
						type: "custom",
						id: "s-hist",
						parentId: "a-hist",
						timestamp: new Date(t0 + 2_500).toISOString(),
						customType: LEGACY_STAMP_ENTRY_TYPE,
						data: {
							role: "assistant",
							timestamp: t0 + 100,
							firstContentAt: t0 + 600,
							completedAt: t0 + 2_500,
							timeSinceUserMs: 2_500,
							outputTokens: 120,
							metadata: { model: "legacy-model-v1", thinkingLevel: "medium" },
						},
					} as never,
				],
				responses: [fauxAssistantMessage(`Fresh reply (${order})`)],
			});

			const initialText = harness.screen().text();
			expect(initialText).not.toContain("LEGACY_METRICS_ROW");
			expect(initialText).not.toContain("LEGACY_STAMP_ROW");
			expect(initialText).not.toContain("LEGACY_WORKING_BANNER");
			expect(initialText).not.toContain("LEGACY_WORKING_WIDGET");
			expect(initialText).toContain("Worked for 2.5s");

			await harness.submitInput(`New turn (${order})`);
			const afterTurnText = harness.screen().text();
			expect(afterTurnText).not.toContain("LEGACY_METRICS_ROW");
			expect(afterTurnText).not.toContain("LEGACY_WORKING_ACTIVE");

			const metricsEntries = harness.sessionManager
				.getEntries()
				.filter((e) => e.type === "custom" && e.customType === METRICS_ENTRY_TYPE);
			expect(metricsEntries).toHaveLength(1);
			expect(
				(metricsEntries[0] as { data?: { legacyMarker?: boolean } }).data?.legacyMarker,
			).toBeUndefined();

			await harness.dispose();
			harness = undefined;
		}
	});

	it("renders per-step TTFT and end-to-end tok/s on toolUse and final rows without hover, and keeps a quiet timestamp when responseMetrics = false", async () => {
		vi.useFakeTimers();
		const baseTime = new Date(2026, 10, 25, 19, 56, 0).getTime();
		vi.setSystemTime(baseTime);

		const queue = createDeferredStreamQueue();
		const width = 100;
		const projDir = allocateTempDir("pi-ui-metrics-turn-");
		writeFileSync(join(projDir, "hello.txt"), "hello world\n", "utf8");

		harness = await createInteractiveHarness({
			theme: "dark",
			cwd: projDir,
			width,
			height: 36,
			thinkingLevel: "medium",
			streamSimple: () => queue.handler(),
		});
		vi.runOnlyPendingTimers();

		const turnPromise = harness.submitInput("Read hello.txt and summarize");

		/* Шаг 1: промежуточный toolUse (ttft 0.4s, 60 out tokens за 1.5s -> 40 tok/s, без Worked for) */
		const stream1 = await queue.nextStream();
		const tStep1Start = Date.now();
		stream1.push({
			type: "start",
			partial: makeStreamAssistant([], { timestamp: tStep1Start }),
		});
		vi.advanceTimersByTime(400);
		const tc1 = {
			type: "toolCall" as const,
			id: "tc-read-1",
			name: "read",
			arguments: { path: "hello.txt" },
		};
		stream1.push({
			type: "toolcall_end",
			contentIndex: 0,
			toolCall: tc1,
			partial: makeStreamAssistant([tc1], { timestamp: tStep1Start, stopReason: "toolUse" }),
		});
		await harness.flush();
		vi.advanceTimersByTime(1_100);
		const msg1 = makeStreamAssistant([tc1], {
			timestamp: tStep1Start,
			stopReason: "toolUse",
			usage: { input: 300, cacheRead: 500, output: 60, reasoning: 0, totalTokens: 860 },
		});
		stream1.push({ type: "done", reason: "toolUse", message: msg1 });
		stream1.end(msg1);

		/* Шаг 2: финальный ответ (ttft 0.5s, decode 2.0s, 100 out tokens (20 нестримившихся reasoning + 80 текстовых -> 40 tok/s стрима), всего 4.0s) */
		const stream2 = await queue.nextStream();
		const midScreenText = harness.screen().text();
		expect(midScreenText).not.toContain("Worked for");
		expect(midScreenText).toContain("ttft* 0.4s · 40 tok/s");

		const tStep2Start = Date.now();
		stream2.push({
			type: "start",
			partial: makeStreamAssistant([], { timestamp: tStep2Start }),
		});
		vi.advanceTimersByTime(500);
		const partial2 = makeStreamAssistant([{ type: "text", text: "Summary: hello world." }], {
			timestamp: tStep2Start,
		});
		stream2.push({
			type: "text_delta",
			contentIndex: 0,
			delta: "Summary: hello world.",
			partial: partial2,
		});
		await harness.flush();
		vi.advanceTimersByTime(2_000);
		const msg2 = makeStreamAssistant([{ type: "text", text: "Summary: hello world." }], {
			timestamp: tStep2Start,
			stopReason: "stop",
			usage: { input: 400, cacheRead: 800, output: 100, reasoning: 20, totalTokens: 1_300 },
		});
		stream2.push({ type: "done", reason: "stop", message: msg2 });
		stream2.end(msg2);

		await turnPromise;
		vi.runOnlyPendingTimers();

		/* В истории записаны оба шага (toolUse + stop); промежуточный показывает ttft + tok/s, финальный — Worked for + ttft + tok/s */
		const recordedMetrics = harness.sessionManager
			.getEntries()
			.filter((e) => e.type === "custom" && e.customType === METRICS_ENTRY_TYPE);
		expect(recordedMetrics).toHaveLength(2);
		expect((recordedMetrics[0] as { data?: ResponseMetricsData }).data?.stopReason).toBe("toolUse");
		expect((recordedMetrics[1] as { data?: ResponseMetricsData }).data?.stopReason).toBe("stop");

		const screenAtRest = harness.screen();
		const workedMatches = screenAtRest.text().match(/Worked for/g) ?? [];
		expect(workedMatches).toHaveLength(1);
		expect(screenAtRest.text()).toContain("ttft* 0.4s · 40 tok/s");

		const workedHit = screenAtRest.findText("Worked for 4s");
		expect(workedHit).toBeDefined();
		expect(workedHit!.col).toBe(4);

		const rowAtRest = screenAtRest.rowText(workedHit!.row);
		/* One text_delta is not streaming, so the final ttft is starred. 100 tokens / 2.5s = 40. */
		expect(rowAtRest).toContain("Worked for 4s · ttft* 0.5s · 40 tok/s");
		expect(rowAtRest.slice(width - 4)).toBe("    ");
		const expectedTimestamp = "25 Nov, 19:56";
		expect(rowAtRest.slice(width - 4 - expectedTimestamp.length, width - 4)).toBe(expectedTimestamp);
		const userPromptHit = screenAtRest.findText("Read hello.txt and summarize")!;
		expect(screenAtRest.rowText(userPromptHit.row).lastIndexOf(expectedTimestamp.slice(0, 6))).toBe(
			rowAtRest.lastIndexOf(expectedTimestamp.slice(0, 6)),
		);

		/* Проза Markdown выше сохраняет полную ширину без наложенного timestamp на строке 0 */
		const proseHit = screenAtRest.findText("Summary: hello world.");
		expect(proseHit).toBeDefined();
		expect(proseHit!.col).toBe(4);
		expect(screenAtRest.rowText(proseHit!.row)).not.toContain(expectedTimestamp);

		const rowCountBeforeHover = screenAtRest.rowText(workedHit!.row + 1);
		await harness.mouseMove(workedHit!.col + 3, workedHit!.row);
		const screenHovered = harness.screen();
		const hoveredRow = screenHovered.rowText(workedHit!.row);
		expect(hoveredRow).toContain("Worked for 4s · ttft* 0.5s · 40 tok/s");
		expect(hoveredRow.slice(width - 4)).toBe("    ");
		expect(hoveredRow.slice(width - 4 - expectedTimestamp.length, width - 4)).toBe(expectedTimestamp);
		expect(screenHovered.rowText(workedHit!.row + 1)).toBe(rowCountBeforeHover);

		await harness.mouseMove(0, 0);

		/* Клик по Worked for открывает Context Inspector сразу на вкладке Session usage (без дубликата) */
		await harness.mouseClick(workedHit!.col + 3, workedHit!.row);
		expect(hasBlockingModalOverlay(harness.tui)).toBe(true);
		const modalText = harness.screen().text();
		expect(modalText).toContain("Context Inspector");
		expect(modalText).toContain("Session usage (since start or last resume)");
		expect(modalText).toContain("Model calls:");
		expect(modalText).toContain("Model + Effort");
		expect(modalText).toContain("faux-1 (medium)");
		/* Turn ttft comes from the zero-delta tool step, so the usage column is starred. */
		expect(modalText).toMatch(/#1[^\n]*0\.4s\*/u);
		await harness.pressKey("\x1b");
		expect(hasBlockingModalOverlay(harness.tui)).toBe(false);

		await harness.submitInput("/metrics off");
		const offScreen = harness.screen();
		expect(offScreen.text()).not.toContain("Worked for");
		expect(offScreen.text()).not.toContain("ttft");
		expect(offScreen.text()).not.toContain("tok/s");
		const proseAfterOff = offScreen.findText("Summary: hello world.")!;
		const tsOnlyRow = offScreen.rowText(proseAfterOff.row + 2);
		expect(tsOnlyRow.slice(width - 4 - expectedTimestamp.length, width - 4)).toBe(expectedTimestamp);
		expect(tsOnlyRow.slice(0, width - 4 - expectedTimestamp.length).trim()).toBe("");
		expect(tsOnlyRow.slice(width - 4)).toBe("    ");
	});

	it("includes cache-warming usage in session token and cost totals", async () => {
		harness = await createInteractiveHarness({ width: 100, height: 34 });
		harness.sessionManager.appendUsage("cache_warm", "faux", "faux-1", {
			input: 1000, output: 4, cacheRead: 200, cacheWrite: 60, totalTokens: 1264,
			cost: { input: 0.1, output: 0, cacheRead: 0, cacheWrite: 0.025, total: 0.125 },
		});
		await openSlashWithoutWaiting(harness, "/stats");
		expect(harness.screen().text()).toMatch(/Total tokens:\s+1,264/);
		expect(harness.screen().text()).toMatch(/Cost:\s+\$0\.1250/);
		await harness.pressKey("\x1b");
	});

	it("opens unified 3-tab Context Inspector via /context, Header click, /stats, and /metrics with full keyboard and mouse interaction across all 3 tabs", async () => {
		const now = new Date();
		const t0 = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 11, 20, 0).getTime();

		const extraEntries: unknown[] = [];
		let parentId: string | null = null;
		for (let i = 1; i <= 10; i += 1) {
			const uId = `u-${i}`;
			const aId = `a-${i}`;
			const mId = `m-${i}`;
			const stepStart = t0 + i * 10_000;
			extraEntries.push(makeUserEntry(uId, parentId, `Prompt number ${i}`, stepStart));
			extraEntries.push({
				type: "message",
				id: aId,
				parentId: uId,
				timestamp: new Date(stepStart + 3_000).toISOString(),
				message: {
					role: "assistant",
					model: i % 2 === 0 ? "model-beta" : "model-alpha",
					stopReason: "stop",
					content: [{ type: "text", text: `Answer number ${i}` }],
					usage: {
						input: 500,
						cacheRead: 1_000,
						cacheWrite: 0,
						output: 150,
						reasoning: 40,
						totalTokens: 1_650,
						cost: { input: 0.001, output: 0.002, cacheRead: 0.0002, cacheWrite: 0, total: 0.0032 },
					},
					timestamp: stepStart + 100,
				},
			});
			extraEntries.push({
				type: "custom",
				id: mId,
				parentId: aId,
				timestamp: new Date(stepStart + 3_000).toISOString(),
				customType: METRICS_ENTRY_TYPE,
				data: {
					version: 1,
					timestamp: stepStart + 100,
					firstContentAt: stepStart + 600,
					completedAt: stepStart + 3_100,
					timeSinceUserMs: 3_100,
					outputTokens: 150,
					reasoningTokens: 40,
					inputTokens: 500,
					cacheReadTokens: 1_000,
					model: i % 2 === 0 ? "model-beta" : "model-alpha",
					thinkingLevel: i % 2 === 0 ? "high" : "low",
					stopReason: "stop",
				} satisfies ResponseMetricsData,
			});
			parentId = mId;
		}

		const width = 104;
		harness = await createInteractiveHarness({
			theme: "dark",
			width,
			height: 26,
			initialEntries: extraEntries as never,
		});

		/* 1. /context открывает Context usage с сеткой 20x5 (100 ◆/◇) и секцией Already counted above */
		await openSlashWithoutWaiting(harness, "/context");
		expect(hasBlockingModalOverlay(harness.tui)).toBe(true);
		const ctxTabScreen = harness.screen();
		const ctxTabText = ctxTabScreen.text();
		expect(ctxTabText).toContain("Context usage");
		expect(ctxTabText).toContain("Session usage");
		expect(ctxTabText).toContain("Session info");
		expect(ctxTabText).toContain("System prompt");
		expect(ctxTabText).toContain("Messages");
		expect(ctxTabText).toContain("Reasoning & overhead");
		expect(ctxTabText).toContain("Free");
		expect(ctxTabText).toContain("Already counted above");
		expect(ctxTabText).toContain("Tool definitions");
		expect(ctxTabText).toContain("Skills");

		/* Проверяем 5 строк по 20 символов ◆/◇ = 100 ячеек */
		const diamondRows = Array.from({ length: ctxTabScreen.height }, (_, r) => ctxTabScreen.rowText(r))
			.filter((row) => (row.match(/[◆◇]/g)?.length ?? 0) === 20);
		expect(diamondRows).toHaveLength(5);

		/* 2. Переключение вкладок клавиатурой (Tab) -> Session usage, прокрутка ↑/↓ и wheel, копирование MD по m */
		await harness.pressKey("\t");
		const usageTabText = harness.screen().text();
		expect(usageTabText).toContain("Session usage (since start or last resume)");
		expect(usageTabText).toContain("Input tokens:");
		expect(usageTabText).toContain("cached");
		expect(usageTabText).toContain("Output tokens:");
		expect(usageTabText).toContain("reasoning");
		expect(usageTabText).toContain("Total tokens:");
		expect(usageTabText).toContain("Model calls:");
		expect(usageTabText).toContain("API time:");
		expect(usageTabText).toContain("Cost:");
		expect(usageTabText).toContain("model-alpha (low)");
		expect(usageTabText).toContain("model-beta (high)");

		const scrollBeforeModalWheel = getActiveHostRuntime()!.scroll!.scrollTop;
		const usageBeforeWheel = harness.screen().text();
		expect(usageBeforeWheel).toContain("1..16/");
		expect(/[А-Яа-яЁё]/u.test(usageBeforeWheel)).toBe(false);
		const usageHeaderHit = harness.screen().findText("Session usage (since")!;
		await harness.mouseWheel("down", usageHeaderHit.col, usageHeaderHit.row + 2);
		expect(getActiveHostRuntime()!.scroll!.scrollTop).toBe(scrollBeforeModalWheel);
		const usageAfterWheel = harness.screen().text();
		expect(usageAfterWheel).toContain("3..18/");
		await harness.pressKey("\x1b[B");
		expect(harness.screen().text()).toContain("4..19/");
		await harness.pressKey("\x1b[A");
		expect(harness.screen().text()).toContain("3..18/");

		const copyMdPill = harness.screen().findText("Copy Markdown")!;
		await harness.mouseClick(copyMdPill.col + 2, copyMdPill.row);
		expect(harness.screen().text()).toContain("✓ Copied MD");
		expect(await getActiveHostRuntime()!.clipboard.readText?.()).toContain("| Model + Effort |");

		await harness.pressKey("m");
		const mdClipboard = await getActiveHostRuntime()!.clipboard.readText?.();
		expect(mdClipboard).toContain(
			"| Model + Effort | Calls | Med TTFT | Step tok/s | Decode tok/s | API time | Output (reasoning) |",
		);
		expect(mdClipboard).toContain("model-alpha (low)");
		expect(mdClipboard).toContain("| Turn | Model | TTFT | tok/s | Duration | Output |");

		/* 3. Клик мышью по вкладке Session info -> проверка всех полей, копирование по y и c + кнопки мыши */
		const infoTabHit = harness.screen().findText("Session info")!;
		await harness.mouseClick(infoTabHit.col + 2, infoTabHit.row);
		const infoText = harness.screen().text();
		expect(infoText).toContain("Title:");
		expect(infoText).toContain("Pi version:");
		expect(infoText).toContain("Session ID:");
		expect(infoText).toContain("Working directory:");
		expect(infoText).toContain("Model:");
		expect(infoText).toContain("Turn:");
		expect(infoText).toContain("Context:");

		await harness.pressKey("y");
		const allInfoClip = await getActiveHostRuntime()!.clipboard.readText?.();
		expect(allInfoClip).toContain("Pi version:");
		expect(allInfoClip).toContain("Session ID:");
		expect(allInfoClip).toContain(harness.cwd);

		await harness.pressKey("c");
		const sessionIdClip = await getActiveHostRuntime()!.clipboard.readText?.();
		expect(sessionIdClip).toBe(harness.sessionManager.getSessionId());

		/* Клик по кнопке [Copy all · y] в футере */
		const copyAllPill = harness.screen().findText("Copy all")!;
		await harness.mouseClick(copyAllPill.col + 2, copyAllPill.row);
		expect(await getActiveHostRuntime()!.clipboard.readText?.()).toContain("Working directory:");

		/* Закрытие кликом по стандартизированному крестику [×] в заголовке */
		const closeHit = harness.screen().findText("[×]")!;
		expect(closeHit).toBeDefined();
		await harness.mouseClick(closeHit.col + 1, closeHit.row);
		expect(hasBlockingModalOverlay(harness.tui)).toBe(false);

		/* 4. /stats и /metrics открывают сразу вкладку Session usage */
		await openSlashWithoutWaiting(harness, "/stats");
		expect(hasBlockingModalOverlay(harness.tui)).toBe(true);
		expect(harness.screen().text()).toContain("Session usage (since start or last resume)");
		await harness.pressKey("\x1b");
		expect(hasBlockingModalOverlay(harness.tui)).toBe(false);

		await openSlashWithoutWaiting(harness, "/metrics");
		expect(hasBlockingModalOverlay(harness.tui)).toBe(true);
		expect(harness.screen().text()).toContain("Session usage (since start or last resume)");
		await harness.pressKey("\x1b");
		expect(hasBlockingModalOverlay(harness.tui)).toBe(false);

		/* 5. Клик по индикатору контекста в Header открывает Context Inspector на вкладке Context usage */
		await harness.mouseClick(width - 4, 1);
		expect(hasBlockingModalOverlay(harness.tui)).toBe(true);
		expect(harness.screen().text()).toContain("Already counted above");
		await harness.pressKey("\x1b");
		expect(hasBlockingModalOverlay(harness.tui)).toBe(false);
	});

	it("keeps ttft · tok/s visible below folded tool groups when parallel read steps place streamed thinking metrics after the first tool call", async () => {
		const projDir = allocateTempDir("pi-ui-parallel-group-metrics-");
		writeFileSync(join(projDir, "a.txt"), "alpha\n", "utf8");
		writeFileSync(join(projDir, "b.txt"), "beta\n", "utf8");
		writeFileSync(join(projDir, "c.txt"), "gamma\n", "utf8");

		const t0 = new Date(2026, 10, 26, 23, 0, 0).getTime();
		const entries: unknown[] = [
			makeUserEntry("u-1", null, "Inspect all three files", t0),
			{
				type: "message",
				id: "a-1",
				parentId: "u-1",
				timestamp: new Date(t0 + 20_000).toISOString(),
				message: {
					role: "assistant",
					model: "gemini-4-carbon",
					stopReason: "toolUse",
					content: [
						{ type: "thinking", thinking: "Inspecting alpha, beta, and gamma in parallel." },
						{ type: "toolCall", id: "tc-1", name: "read", arguments: { path: "a.txt" } },
					],
					usage: { input: 2000, cacheRead: 10000, cacheWrite: 0, output: 566, reasoning: 141, totalTokens: 12566 },
					timestamp: t0 + 100,
				},
			},
			{
				type: "message",
				id: "tr-1",
				parentId: "a-1",
				timestamp: new Date(t0 + 20_010).toISOString(),
				message: {
					role: "toolResult",
					toolCallId: "tc-1",
					toolName: "read",
					content: [{ type: "text", text: "alpha\n" }],
					isError: false,
					timestamp: t0 + 20_010,
				},
			},
			{
				type: "custom",
				id: "m-1",
				parentId: "tr-1",
				timestamp: new Date(t0 + 20_020).toISOString(),
				customType: METRICS_ENTRY_TYPE,
				data: {
					version: 1,
					timestamp: t0 + 100,
					firstContentAt: t0 + 6_600,
					completedAt: t0 + 19_670,
					streamedThinkingChars: 228,
					streamDeltaCount: 67,
					outputTokens: 566,
					reasoningTokens: 141,
					model: "gemini-4-carbon",
					thinkingLevel: "high",
					stopReason: "toolUse",
				} satisfies ResponseMetricsData,
			},
			{
				type: "message",
				id: "a-2",
				parentId: "m-1",
				timestamp: new Date(t0 + 20_100).toISOString(),
				message: {
					role: "assistant",
					model: "gemini-4-carbon",
					stopReason: "toolUse",
					content: [{ type: "toolCall", id: "tc-2", name: "read", arguments: { path: "b.txt" } }],
					usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0, totalTokens: 0 },
					timestamp: t0 + 20_050,
				},
			},
			{
				type: "message",
				id: "tr-2",
				parentId: "a-2",
				timestamp: new Date(t0 + 20_110).toISOString(),
				message: {
					role: "toolResult",
					toolCallId: "tc-2",
					toolName: "read",
					content: [{ type: "text", text: "beta\n" }],
					isError: false,
					timestamp: t0 + 20_110,
				},
			},
			{
				type: "message",
				id: "a-3",
				parentId: "tr-2",
				timestamp: new Date(t0 + 20_200).toISOString(),
				message: {
					role: "assistant",
					model: "gemini-4-carbon",
					stopReason: "toolUse",
					content: [{ type: "toolCall", id: "tc-3", name: "read", arguments: { path: "c.txt" } }],
					usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0, totalTokens: 0 },
					timestamp: t0 + 20_150,
				},
			},
			{
				type: "message",
				id: "tr-3",
				parentId: "a-3",
				timestamp: new Date(t0 + 20_210).toISOString(),
				message: {
					role: "toolResult",
					toolCallId: "tc-3",
					toolName: "read",
					content: [{ type: "text", text: "gamma\n" }],
					isError: false,
					timestamp: t0 + 20_210,
				},
			},
		];

		harness = await createInteractiveHarness({
			theme: "dark",
			cwd: projDir,
			width: 104,
			height: 28,
			initialEntries: entries as never,
		});

		const screenText = harness.screen().text();
		expect(screenText).toContain("Thought");
		expect(screenText).toContain("Explored 3 files");
		/* 67 deltas measure ttft even though first content is late in the step. */
		expect(screenText).toContain("ttft 6.5s · 28.9 tok/s");
		expect(screenText).not.toContain("ttft* 6.5s");
	});

	it("reports end-to-end tok/s for multi-delta thought summaries without starring a late first event", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date(2026, 11, 1, 19, 30, 0));

		const projDir = allocateTempDir("pi-ui-streamed-summary-tps-");
		writeFileSync(join(projDir, "note.txt"), "hello\n", "utf8");
		const queue = createDeferredStreamQueue();

		harness = await createInteractiveHarness({
			theme: "dark",
			cwd: projDir,
			width: 104,
			height: 36,
			thinkingLevel: "high",
			streamSimple: () => queue.handler(),
		});
		vi.runOnlyPendingTimers();

		const turnPromise = harness.submitInput("Check note.txt");

		/* Шаг 1: toolUse с живым стримингом краткой сводки мыслей (100 символов < 300 * 1.5), 400 out за 4.0s -> 100 tok/s */
		const stream1 = await queue.nextStream();
		const t1 = Date.now();
		stream1.push({ type: "start", partial: makeStreamAssistant([], { timestamp: t1 }) });
		await harness.flush();
		vi.advanceTimersByTime(5_000);
		const thinking1 = "Checking note.txt to confirm its content before replying to the user.";
		let acc1 = "";
		for (const chunk of [thinking1.slice(0, 24), thinking1.slice(24, 48), thinking1.slice(48)]) {
			acc1 += chunk;
			stream1.push({
				type: "thinking_delta",
				contentIndex: 0,
				delta: chunk,
				partial: makeStreamAssistant([{ type: "thinking", thinking: acc1 }], { timestamp: t1 }),
			});
			await harness.flush();
			vi.advanceTimersByTime(1_000);
		}
		const tc1 = {
			type: "toolCall" as const,
			id: "tc-note-1",
			name: "read",
			arguments: { path: "note.txt" },
		};
		vi.advanceTimersByTime(1_000);
		const msg1 = makeStreamAssistant([{ type: "thinking", thinking: thinking1 }, tc1], {
			timestamp: t1,
			stopReason: "toolUse",
			usage: { input: 400, cacheRead: 1_000, output: 400, reasoning: 300, totalTokens: 1_800 },
		});
		stream1.push({ type: "toolcall_end", contentIndex: 1, toolCall: tc1, partial: msg1 });
		stream1.push({ type: "done", reason: "toolUse", message: msg1 });
		stream1.end(msg1);

		/* Шаг 2: финальный ответ со стримившейся сводкой мыслей (2s thinking + 2s text = 4s decode, 400 out / 250 reas -> 100 tok/s) */
		const stream2 = await queue.nextStream();
		const t2 = Date.now();
		stream2.push({ type: "start", partial: makeStreamAssistant([], { timestamp: t2 }) });
		await harness.flush();
		vi.advanceTimersByTime(2_000);
		const thinking2 = "The file contains hello. Preparing a concise final reply.";
		stream2.push({
			type: "thinking_delta",
			contentIndex: 0,
			delta: thinking2.slice(0, 28),
			partial: makeStreamAssistant([{ type: "thinking", thinking: thinking2.slice(0, 28) }], {
				timestamp: t2,
			}),
		});
		await harness.flush();
		vi.advanceTimersByTime(1_000);
		stream2.push({
			type: "thinking_delta",
			contentIndex: 0,
			delta: thinking2.slice(28),
			partial: makeStreamAssistant([{ type: "thinking", thinking: thinking2 }], { timestamp: t2 }),
		});
		await harness.flush();
		vi.advanceTimersByTime(1_000);
		stream2.push({
			type: "text_delta",
			contentIndex: 1,
			delta: "note.txt says hello.",
			partial: makeStreamAssistant(
				[
					{ type: "thinking", thinking: thinking2 },
					{ type: "text", text: "note.txt says hello." },
				],
				{ timestamp: t2 },
			),
		});
		await harness.flush();
		vi.advanceTimersByTime(2_000);
		const msg2 = makeStreamAssistant(
			[
				{ type: "thinking", thinking: thinking2 },
				{ type: "text", text: "note.txt says hello." },
			],
			{
				timestamp: t2,
				stopReason: "stop",
				usage: { input: 500, cacheRead: 1_200, output: 400, reasoning: 250, totalTokens: 2_100 },
			},
		);
		stream2.push({ type: "done", reason: "stop", message: msg2 });
		stream2.end(msg2);

		await turnPromise;
		vi.runOnlyPendingTimers();

		const screenText = harness.screen().text();
		/* Three thinking deltas, then three more deltas on the final step: both ttfts are measured. */
		expect(screenText).toContain("ttft 5s · 44.4 tok/s");
		expect(screenText).toContain("ttft 2s · 66.7 tok/s");
		expect(screenText).not.toContain("ttft*");

		await openSlashWithoutWaiting(harness, "/stats");
		const statsText = harness.screen().text();
		/* The modal median no longer prefers a decode window: it is the median step rate (44.4, 66.7). */
		expect(statsText).toMatch(/faux-1 \(high\)[^\n]*55\.6 t\/s/u);
		await harness.pressKey("\x1b");
	});

	it("renders intermediate toolUse metrics rows with a starred ttft when no streaming decode window occurred, while still counting their tokens and API time in Session usage", async () => {
		const projDir = allocateTempDir("pi-ui-buffered-tool-metrics-");
		writeFileSync(join(projDir, "a.txt"), "alpha\n", "utf8");
		writeFileSync(join(projDir, "b.txt"), "beta\n", "utf8");

		const t0 = new Date(2026, 11, 1, 20, 0, 0).getTime();
		const entries: unknown[] = [
			makeUserEntry("u-buf", null, "Inspect repo layout", t0),
			{
				type: "message",
				id: "a-buf",
				parentId: "u-buf",
				timestamp: new Date(t0 + 9_500).toISOString(),
				message: {
					role: "assistant",
					model: "gemini-4-neon",
					stopReason: "toolUse",
					content: [{ type: "toolCall", id: "tc-buf-1", name: "write", arguments: { path: "a.txt", content: "alpha\n" } }],
					usage: { input: 4_000, cacheRead: 20_000, cacheWrite: 0, output: 389, reasoning: 104, totalTokens: 24_389 },
					timestamp: t0 + 48,
				},
			},
			{
				type: "message",
				id: "tr-buf",
				parentId: "a-buf",
				timestamp: new Date(t0 + 9_510).toISOString(),
				message: {
					role: "toolResult",
					toolCallId: "tc-buf-1",
					toolName: "write",
					content: [{ type: "text", text: "Wrote a.txt\n" }],
					isError: false,
					timestamp: t0 + 9_510,
				},
			},
			{
				type: "custom",
				id: "m-buf",
				parentId: "tr-buf",
				timestamp: new Date(t0 + 9_520).toISOString(),
				customType: METRICS_ENTRY_TYPE,
				data: {
					version: 1,
					timestamp: t0 + 48,
					firstContentAt: t0 + 9_500,
					lastContentAt: t0 + 9_500,
					completedAt: t0 + 9_500,
					streamedThinkingChars: 0,
					streamDeltaCount: 1,
					outputTokens: 389,
					reasoningTokens: 104,
					model: "gemini-4-neon",
					thinkingLevel: "high",
					stopReason: "toolUse",
				} satisfies ResponseMetricsData,
			},
			{
				type: "message",
				id: "a-stream",
				parentId: "m-buf",
				timestamp: new Date(t0 + 19_600).toISOString(),
				message: {
					role: "assistant",
					model: "gemini-4-neon",
					stopReason: "toolUse",
					content: [
						{ type: "thinking", thinking: "Checking b.txt next." },
						{ type: "toolCall", id: "tc-buf-2", name: "read", arguments: { path: "b.txt" } },
					],
					usage: { input: 2_000, cacheRead: 24_000, cacheWrite: 0, output: 534, reasoning: 354, totalTokens: 26_534 },
					timestamp: t0 + 9_555,
				},
			},
			{
				type: "message",
				id: "tr-stream",
				parentId: "a-stream",
				timestamp: new Date(t0 + 19_610).toISOString(),
				message: {
					role: "toolResult",
					toolCallId: "tc-buf-2",
					toolName: "read",
					content: [{ type: "text", text: "beta\n" }],
					isError: false,
					timestamp: t0 + 19_610,
				},
			},
			{
				type: "custom",
				id: "m-stream",
				parentId: "tr-stream",
				timestamp: new Date(t0 + 19_620).toISOString(),
				customType: METRICS_ENTRY_TYPE,
				data: {
					version: 1,
					timestamp: t0 + 9_555,
					firstContentAt: t0 + 15_270,
					lastContentAt: t0 + 19_600,
					completedAt: t0 + 19_600,
					streamedThinkingChars: 251,
					streamDeltaCount: 83,
					outputTokens: 534,
					reasoningTokens: 354,
					model: "gemini-4-neon",
					thinkingLevel: "high",
					stopReason: "toolUse",
				} satisfies ResponseMetricsData,
			},
		];

		harness = await createInteractiveHarness({
			theme: "dark",
			cwd: projDir,
			width: 104,
			height: 30,
			initialEntries: entries as never,
		});

		const screenText = harness.screen().text();
		/* One delta stars ttft. 83 deltas do not, even though first content arrived late. */
		expect(screenText).toContain("ttft* 9.5s · 41.2 tok/s");
		expect(screenText).toContain("ttft 5.7s · 53.2 tok/s");
		expect(screenText).not.toContain("ttft* 5.7s");

		await openSlashWithoutWaiting(harness, "/stats");
		const statsText = harness.screen().text();
		expect(statsText).toMatch(/Output tokens:\s+923/u);
		expect(statsText).toMatch(/gemini-4-neon \(high\)\s+2\b/u);
		await harness.pressKey("\x1b");
	});

	it("restores both intermediate streamed toolUse rows and final metrics live via /metrics on when a session starts with responseMetrics = false, without blank spacers while off", async () => {
		const projDir = allocateTempDir("pi-ui-metrics-live-on-");
		const agentDir = allocateTempDir("pi-ui-metrics-live-on-agent-");
		writeFileSync(join(projDir, "a.txt"), "alpha\n", "utf8");
		writeFileSync(join(projDir, "b.txt"), "beta\n", "utf8");
		writeFileSync(
			join(agentDir, "pi-ui.json"),
			`${JSON.stringify({ toolDensity: "diff-focus", responseMetrics: false, timestamps: "off" })}\n`,
			"utf8",
		);

		const t0 = new Date(2026, 11, 2, 6, 20, 0).getTime();
		const entries: unknown[] = [
			makeUserEntry("u-live-on", null, "Inspect files", t0),
			{
				type: "message",
				id: "a-buf-off",
				parentId: "u-live-on",
				timestamp: new Date(t0 + 2_000).toISOString(),
				message: {
					role: "assistant",
					model: "gemini-4-neon",
					stopReason: "toolUse",
					content: [{ type: "toolCall", id: "tc-off-1", name: "read", arguments: { path: "a.txt" } }],
					usage: { input: 1_000, cacheRead: 4_000, cacheWrite: 0, output: 120, reasoning: 30, totalTokens: 5_120 },
					timestamp: t0 + 50,
				},
			},
			{
				type: "message",
				id: "tr-buf-off",
				parentId: "a-buf-off",
				timestamp: new Date(t0 + 2_010).toISOString(),
				message: {
					role: "toolResult",
					toolCallId: "tc-off-1",
					toolName: "read",
					content: [{ type: "text", text: "alpha\n" }],
					isError: false,
					timestamp: t0 + 2_010,
				},
			},
			{
				type: "custom",
				id: "m-buf-off",
				parentId: "tr-buf-off",
				timestamp: new Date(t0 + 2_020).toISOString(),
				customType: METRICS_ENTRY_TYPE,
				data: {
					version: 1,
					timestamp: t0 + 50,
					firstContentAt: t0 + 2_000,
					lastContentAt: t0 + 2_000,
					completedAt: t0 + 2_000,
					streamedThinkingChars: 0,
					streamDeltaCount: 1,
					outputTokens: 120,
					reasoningTokens: 30,
					model: "gemini-4-neon",
					thinkingLevel: "high",
					stopReason: "toolUse",
				} satisfies ResponseMetricsData,
			},
			{
				type: "message",
				id: "a-stream-off",
				parentId: "m-buf-off",
				timestamp: new Date(t0 + 6_000).toISOString(),
				message: {
					role: "assistant",
					model: "gemini-4-neon",
					stopReason: "toolUse",
					content: [
						{ type: "thinking", thinking: "Checking b.txt next." },
						{ type: "toolCall", id: "tc-off-2", name: "read", arguments: { path: "b.txt" } },
					],
					usage: { input: 1_000, cacheRead: 5_000, cacheWrite: 0, output: 400, reasoning: 200, totalTokens: 6_400 },
					timestamp: t0 + 2_100,
				},
			},
			{
				type: "message",
				id: "tr-stream-off",
				parentId: "a-stream-off",
				timestamp: new Date(t0 + 6_010).toISOString(),
				message: {
					role: "toolResult",
					toolCallId: "tc-off-2",
					toolName: "read",
					content: [{ type: "text", text: "beta\n" }],
					isError: false,
					timestamp: t0 + 6_010,
				},
			},
			{
				type: "custom",
				id: "m-stream-off",
				parentId: "tr-stream-off",
				timestamp: new Date(t0 + 6_020).toISOString(),
				customType: METRICS_ENTRY_TYPE,
				data: {
					version: 1,
					timestamp: t0 + 2_100,
					firstContentAt: t0 + 3_000,
					lastContentAt: t0 + 6_000,
					completedAt: t0 + 6_000,
					streamedThinkingChars: 240,
					streamDeltaCount: 70,
					outputTokens: 400,
					reasoningTokens: 200,
					model: "gemini-4-neon",
					thinkingLevel: "high",
					stopReason: "toolUse",
				} satisfies ResponseMetricsData,
			},
			{
				type: "message",
				id: "a-final-off",
				parentId: "m-stream-off",
				timestamp: new Date(t0 + 10_000).toISOString(),
				message: {
					role: "assistant",
					model: "gemini-4-neon",
					stopReason: "stop",
					content: [{ type: "text", text: "Both files checked." }],
					usage: { input: 1_000, cacheRead: 6_000, cacheWrite: 0, output: 200, reasoning: 0, totalTokens: 7_200 },
					timestamp: t0 + 6_100,
				},
			},
			{
				type: "custom",
				id: "m-final-off",
				parentId: "a-final-off",
				timestamp: new Date(t0 + 10_010).toISOString(),
				customType: METRICS_ENTRY_TYPE,
				data: {
					version: 1,
					timestamp: t0 + 6_100,
					firstContentAt: t0 + 8_000,
					firstTextAt: t0 + 8_000,
					lastContentAt: t0 + 10_000,
					completedAt: t0 + 10_000,
					streamedThinkingChars: 0,
					streamDeltaCount: 90,
					timeSinceUserMs: 10_000,
					outputTokens: 200,
					reasoningTokens: 0,
					model: "gemini-4-neon",
					thinkingLevel: "high",
					stopReason: "stop",
				} satisfies ResponseMetricsData,
			},
		];

		harness = await createInteractiveHarness({
			theme: "dark",
			cwd: projDir,
			agentDir,
			width: 104,
			height: 30,
			initialEntries: entries as never,
		});

		const offScreen = harness.screen();
		expect(offScreen.text()).not.toContain("tok/s");
		expect(offScreen.text()).not.toContain("Worked for");
		const readHitOff = offScreen.findText("2 files")!;
		const finalHitOff = offScreen.findText("Both files checked.")!;
		expect(readHitOff).toBeDefined();
		expect(finalHitOff).toBeDefined();
		/* Пока responseMetrics = false, скрытая промежуточная строка не оставляет лишнего пустого spacer */
		expect(finalHitOff.row - readHitOff.row).toBe(2);

		await harness.submitInput("/metrics on");
		const onScreen = harness.screen();
		/* The one-delta row is folded into the group. A leak would show 120 tokens / 1.95s = 61.5. */
		expect(onScreen.text()).not.toContain("61.5 tok/s");
		expect(onScreen.text()).toContain("ttft 0.9s · 102.6 tok/s");
		/* 90 deltas measure the final ttft. 1900ms formats as 1.9s; 200 tokens / 3.9s = 51.282 → 51.3. */
		expect(onScreen.text()).toContain("Worked for 10s · ttft 1.9s · 51.3 tok/s");

		await harness.submitInput("/metrics off");
		const offAgain = harness.screen();
		expect(offAgain.text()).not.toContain("tok/s");
		expect(offAgain.text()).not.toContain("Worked for");
		const readHitOffAgain = offAgain.findText("2 files")!;
		const finalHitOffAgain = offAgain.findText("Both files checked.")!;
		expect(finalHitOffAgain.row - readHitOffAgain.row).toBe(2);
	});

	it("hoists a historical toolUse pi-stamp above a trailing suppressed step and refreshes rows via config version", async () => {
		const projDir = allocateTempDir("pi-ui-sealed-seam-");
		const agentDir = allocateTempDir("pi-ui-sealed-seam-agent-");
		writeFileSync(join(projDir, "a.txt"), "alpha\n", "utf8");
		writeFileSync(join(projDir, "b.txt"), "beta\n", "utf8");

		/* Проверяем совпадение счётчика контекста в шапке и в Context Inspector на пустой сессии до первого хода */
		harness = await createInteractiveHarness({
			theme: "dark",
			cwd: projDir,
			agentDir,
			width: 104,
			height: 30,
		});

		const preTurnHeader = harness.screen().rowText(1).slice(0, 102);
		const preTurnHeaderMatch = /(\d+(?:\.\d+)?[kM]?)\s*\/\s*(\d+(?:\.\d+)?[kM]?)\s*$/u.exec(preTurnHeader);
		expect(preTurnHeaderMatch).toBeTruthy();
		await harness.mouseClick(100, 1);
		expect(hasBlockingModalOverlay(harness.tui)).toBe(true);
		expect(harness.screen().text()).toContain(
			`${preTurnHeaderMatch![1]} / ${preTurnHeaderMatch![2]} tokens`,
		);
		await harness.pressKey("\x1b");
		await harness.dispose();
		harness = undefined;

		/* Two file reads: a displayable historical pi-stamp, then a suppressed toolUse row with no tokens. */
		const t0 = new Date(2026, 11, 2, 7, 10, 0).getTime();
		const entries: unknown[] = [
			makeUserEntry("u-seam", null, "Check both files", t0),
			{
				type: "message",
				id: "a-legacy-tool",
				parentId: "u-seam",
				timestamp: new Date(t0 + 4_100).toISOString(),
				message: {
					role: "assistant",
					model: "gemini-4-carbon",
					stopReason: "toolUse",
					content: [{ type: "toolCall", id: "tc-s1", name: "read", arguments: { path: "a.txt" } }],
					usage: { input: 800, cacheRead: 2_000, cacheWrite: 0, output: 300, reasoning: 0, totalTokens: 3_100 },
					timestamp: t0 + 100,
				},
			},
			{
				type: "message",
				id: "tr-legacy-tool",
				parentId: "a-legacy-tool",
				timestamp: new Date(t0 + 4_110).toISOString(),
				message: {
					role: "toolResult",
					toolCallId: "tc-s1",
					toolName: "read",
					content: [{ type: "text", text: "alpha\n" }],
					isError: false,
					timestamp: t0 + 4_110,
				},
			},
			{
				type: "custom",
				id: "s-legacy-tool",
				parentId: "tr-legacy-tool",
				timestamp: new Date(t0 + 4_120).toISOString(),
				customType: LEGACY_STAMP_ENTRY_TYPE,
				data: {
					role: "assistant",
					timestamp: t0 + 100,
					firstContentAt: t0 + 1_100,
					completedAt: t0 + 4_100,
					outputTokens: 300,
					metadata: { model: "gemini-4-carbon", thinkingLevel: "medium", stopReason: "toolUse" },
				},
			},
			{
				type: "message",
				id: "a-suppressed",
				parentId: "s-legacy-tool",
				timestamp: new Date(t0 + 5_200).toISOString(),
				message: {
					role: "assistant",
					model: "gemini-4-carbon",
					stopReason: "toolUse",
					content: [{ type: "toolCall", id: "tc-s2", name: "read", arguments: { path: "b.txt" } }],
					usage: { input: 900, cacheRead: 2_100, cacheWrite: 0, output: 0, reasoning: 0, totalTokens: 3_000 },
					timestamp: t0 + 4_200,
				},
			},
			{
				type: "message",
				id: "tr-suppressed",
				parentId: "a-suppressed",
				timestamp: new Date(t0 + 5_210).toISOString(),
				message: {
					role: "toolResult",
					toolCallId: "tc-s2",
					toolName: "read",
					content: [{ type: "text", text: "beta\n" }],
					isError: false,
					timestamp: t0 + 5_210,
				},
			},
			{
				type: "custom",
				id: "m-suppressed",
				parentId: "tr-suppressed",
				timestamp: new Date(t0 + 5_220).toISOString(),
				customType: METRICS_ENTRY_TYPE,
				data: {
					version: 1,
					timestamp: t0 + 4_200,
					completedAt: t0 + 4_250,
					streamDeltaCount: 1,
					model: "gemini-4-carbon",
					thinkingLevel: "medium",
					stopReason: "toolUse",
				} satisfies ResponseMetricsData,
			},
			{
				type: "message",
				id: "a-seam-final",
				parentId: "m-suppressed",
				timestamp: new Date(t0 + 8_300).toISOString(),
				message: {
					role: "assistant",
					model: "gemini-4-carbon",
					stopReason: "stop",
					content: [{ type: "text", text: "Summary complete." }],
					usage: { input: 1_000, cacheRead: 2_200, cacheWrite: 0, output: 150, reasoning: 0, totalTokens: 3_350 },
					timestamp: t0 + 5_300,
				},
			},
			{
				type: "custom",
				id: "m-seam-final",
				parentId: "a-seam-final",
				timestamp: new Date(t0 + 8_310).toISOString(),
				customType: METRICS_ENTRY_TYPE,
				data: {
					version: 1,
					timestamp: t0 + 5_300,
					firstContentAt: t0 + 6_300,
					firstTextAt: t0 + 6_300,
					completedAt: t0 + 8_300,
					timeSinceUserMs: 8_300,
					streamDeltaCount: 40,
					outputTokens: 150,
					model: "gemini-4-carbon",
					thinkingLevel: "medium",
					stopReason: "stop",
				} satisfies ResponseMetricsData,
			},
		];

		harness = await createInteractiveHarness({
			theme: "dark",
			cwd: projDir,
			agentDir,
			width: 104,
			height: 30,
			initialEntries: entries as never,
		});

		/* 300 tokens / 4s = 75. No streamDeltaCount on a legacy stamp, so ttft stays starred. */
		const groupHit = harness.screen().findText("2 files");
		const stampHit = harness.screen().findText("ttft* 1s · 75 tok/s");
		expect(groupHit).toBeDefined();
		expect(stampHit).toBeDefined();
		expect(stampHit!.row).toBeGreaterThan(groupHit!.row);
		/* 40 deltas measure the final ttft. 150 tokens / 3s = 50. */
		expect(harness.screen().text()).toContain("Worked for 8.3s · ttft 1s · 50 tok/s");

		/* Прямое обновление pi-ui.json + requestRender() скрывает и возвращает строки без обхода chatContainer */
		updatePiUiUserConfig({ responseMetrics: false, timestamps: "off" });
		requestRender();
		await harness.flush();
		expect(harness.screen().text()).not.toContain("tok/s");
		expect(harness.screen().text()).not.toContain("Worked for");

		updatePiUiUserConfig({ responseMetrics: true, timestamps: "time" });
		requestRender();
		await harness.flush();
		expect(harness.screen().text()).toContain("ttft* 1s · 75 tok/s");
		expect(harness.screen().text()).toContain("Worked for 8.3s · ttft 1s · 50 tok/s");
		expect(harness.screen().text()).toContain("07:10");
	});

	it("stars ttft from the source that supplied the number, and uses step duration when first content was never recorded", async () => {
		const projDir = allocateTempDir("pi-ui-ttft-source-");
		const t0 = new Date(2026, 11, 3, 8, 0, 0).getTime();
		const entries: unknown[] = [
			makeUserEntry("u-src", null, "Ask for a summary", t0),
			{
				type: "message",
				id: "a-src-tool",
				parentId: "u-src",
				timestamp: new Date(t0 + 2_100).toISOString(),
				message: {
					role: "assistant",
					model: "gemini-4-carbon",
					stopReason: "toolUse",
					content: [{ type: "toolCall", id: "tc-src", name: "read", arguments: { path: "a.txt" } }],
					usage: { input: 10, output: 40, cacheRead: 0, cacheWrite: 0, totalTokens: 50 },
					timestamp: t0 + 100,
				},
			},
			{
				type: "custom",
				id: "m-src-tool",
				parentId: "a-src-tool",
				timestamp: new Date(t0 + 2_110).toISOString(),
				customType: METRICS_ENTRY_TYPE,
				data: {
					version: 1,
					timestamp: t0 + 100,
					firstContentAt: t0 + 500,
					completedAt: t0 + 2_100,
					streamDeltaCount: 8,
					outputTokens: 40,
					model: "gemini-4-carbon",
					stopReason: "toolUse",
				} satisfies ResponseMetricsData,
			},
			{
				type: "message",
				id: "a-src-final",
				parentId: "m-src-tool",
				timestamp: new Date(t0 + 5_000).toISOString(),
				message: {
					role: "assistant",
					model: "gemini-4-carbon",
					stopReason: "stop",
					content: [{ type: "text", text: "Fallback keeps the streamed mark." }],
					usage: { input: 10, output: 80, cacheRead: 0, cacheWrite: 0, totalTokens: 90 },
					timestamp: t0 + 3_000,
				},
			},
			{
				type: "custom",
				id: "m-src-final",
				parentId: "a-src-final",
				timestamp: new Date(t0 + 5_010).toISOString(),
				customType: METRICS_ENTRY_TYPE,
				data: {
					version: 1,
					timestamp: t0 + 3_000,
					completedAt: t0 + 5_000,
					timeSinceUserMs: 5_000,
					streamDeltaCount: 1,
					outputTokens: 80,
					model: "gemini-4-carbon",
					stopReason: "stop",
				} satisfies ResponseMetricsData,
			},
		];

		harness = await createInteractiveHarness({
			theme: "dark",
			cwd: projDir,
			width: 104,
			height: 28,
			initialEntries: entries as never,
		});

		/* Turn ttft is 400ms from the 8-delta step, so the final row must not inherit that step's missing flag. */
		expect(harness.screen().text()).toContain("Worked for 5s · ttft 0.4s · 40 tok/s");
		expect(harness.screen().text()).not.toContain("ttft* 0.4s");
		await harness.dispose();
		harness = undefined;

		const lone: unknown[] = [
			makeUserEntry("u-lone", null, "No first event", t0),
			{
				type: "message",
				id: "a-lone",
				parentId: "u-lone",
				timestamp: new Date(t0 + 2_500).toISOString(),
				message: {
					role: "assistant",
					model: "gemini-4-carbon",
					stopReason: "stop",
					content: [{ type: "text", text: "Tokens without a first event." }],
					usage: { input: 10, output: 40, cacheRead: 0, cacheWrite: 0, totalTokens: 50 },
					timestamp: t0,
				},
			},
			{
				type: "custom",
				id: "m-lone",
				parentId: "a-lone",
				timestamp: new Date(t0 + 2_510).toISOString(),
				customType: METRICS_ENTRY_TYPE,
				data: {
					version: 1,
					timestamp: t0,
					completedAt: t0 + 2_500,
					timeSinceUserMs: 2_500,
					outputTokens: 40,
					model: "gemini-4-carbon",
					stopReason: "stop",
				} satisfies ResponseMetricsData,
			},
		];
		harness = await createInteractiveHarness({
			theme: "dark",
			cwd: projDir,
			width: 104,
			height: 24,
			initialEntries: lone as never,
		});
		/* 40 tokens / 2.5s = 16. No firstContentAt, so ttft is the whole step and starred. */
		expect(harness.screen().text()).toContain("Worked for 2.5s · ttft* 2.5s · 16 tok/s");
	});

	it("hides intermediate toolUse metric rows while Silent Mode is on and restores them when it turns off", async () => {
		const projDir = allocateTempDir("pi-ui-silent-metrics-");
		writeFileSync(join(projDir, "a.txt"), "alpha\n", "utf8");
		const t0 = new Date(2026, 11, 4, 9, 0, 0).getTime();
		const entries: unknown[] = [
			makeUserEntry("u-silent", null, "Read the file", t0),
			{
				type: "message",
				id: "a-silent-tool",
				parentId: "u-silent",
				timestamp: new Date(t0 + 2_000).toISOString(),
				message: {
					role: "assistant",
					model: "gemini-4-carbon",
					stopReason: "toolUse",
					content: [{ type: "toolCall", id: "tc-silent", name: "read", arguments: { path: "a.txt" } }],
					usage: { input: 10, output: 40, cacheRead: 0, cacheWrite: 0, totalTokens: 50 },
					timestamp: t0 + 100,
				},
			},
			{
				type: "message",
				id: "tr-silent",
				parentId: "a-silent-tool",
				timestamp: new Date(t0 + 2_010).toISOString(),
				message: {
					role: "toolResult",
					toolCallId: "tc-silent",
					toolName: "read",
					content: [{ type: "text", text: "alpha\n" }],
					isError: false,
					timestamp: t0 + 2_010,
				},
			},
			{
				type: "custom",
				id: "m-silent-tool",
				parentId: "tr-silent",
				timestamp: new Date(t0 + 2_020).toISOString(),
				customType: METRICS_ENTRY_TYPE,
				data: {
					version: 1,
					timestamp: t0 + 100,
					firstContentAt: t0 + 500,
					completedAt: t0 + 2_100,
					streamDeltaCount: 8,
					outputTokens: 40,
					model: "gemini-4-carbon",
					stopReason: "toolUse",
				} satisfies ResponseMetricsData,
			},
			{
				type: "message",
				id: "a-silent-final",
				parentId: "m-silent-tool",
				timestamp: new Date(t0 + 4_000).toISOString(),
				message: {
					role: "assistant",
					model: "gemini-4-carbon",
					stopReason: "stop",
					content: [{ type: "text", text: "The file says alpha." }],
					usage: { input: 10, output: 80, cacheRead: 0, cacheWrite: 0, totalTokens: 90 },
					timestamp: t0 + 2_200,
				},
			},
			{
				type: "custom",
				id: "m-silent-final",
				parentId: "a-silent-final",
				timestamp: new Date(t0 + 4_010).toISOString(),
				customType: METRICS_ENTRY_TYPE,
				data: {
					version: 1,
					timestamp: t0 + 2_200,
					firstContentAt: t0 + 2_600,
					completedAt: t0 + 4_000,
					timeSinceUserMs: 4_000,
					streamDeltaCount: 6,
					outputTokens: 80,
					model: "gemini-4-carbon",
					stopReason: "stop",
				} satisfies ResponseMetricsData,
			},
		];

		harness = await createInteractiveHarness({
			theme: "dark",
			cwd: projDir,
			width: 104,
			height: 28,
			initialEntries: entries as never,
		});

		/* 40 tokens / 2s = 20. This intermediate row must disappear under /silent on. */
		expect(harness.screen().text()).toContain("ttft 0.4s · 20 tok/s");
		expect(harness.screen().text()).toContain("Worked for 4s");

		await harness.submitInput("/silent on");
		expect(harness.screen().text()).not.toContain("20 tok/s");
		expect(harness.screen().text()).toContain("The file says alpha.");
		expect(harness.screen().text()).toContain("Worked for 4s");

		await harness.submitInput("/silent off");
		expect(harness.screen().text()).toContain("ttft 0.4s · 20 tok/s");
		expect(harness.screen().text()).toContain("Worked for 4s");
	});

	it("keeps the unmeasured ttft star when the duration is longer than the old 7-column", async () => {
		const projDir = allocateTempDir("pi-ui-long-ttft-");
		const t0 = new Date(2026, 0, 15, 12, 0, 0).getTime();
		const entries: unknown[] = [
			makeUserEntry("u-long", null, "Wait for a long first event", t0),
			{
				type: "message",
				id: "a-long",
				parentId: "u-long",
				timestamp: new Date(t0 + 36_620_000).toISOString(),
				message: {
					role: "assistant",
					model: "gemini-4-carbon",
					stopReason: "stop",
					content: [{ type: "text", text: "Late first event." }],
					usage: { input: 10, output: 366_200, cacheRead: 0, cacheWrite: 0, totalTokens: 366_210 },
					timestamp: t0,
				},
			},
			{
				type: "custom",
				id: "m-long",
				parentId: "a-long",
				timestamp: new Date(t0 + 36_620_010).toISOString(),
				customType: METRICS_ENTRY_TYPE,
				data: {
					version: 1,
					timestamp: t0,
					firstContentAt: t0 + 36_610_000,
					completedAt: t0 + 36_620_000,
					timeSinceUserMs: 36_620_000,
					streamDeltaCount: 1,
					outputTokens: 366_200,
					model: "gemini-4-carbon",
					stopReason: "stop",
				} satisfies ResponseMetricsData,
			},
		];

		harness = await createInteractiveHarness({
			theme: "dark",
			cwd: projDir,
			width: 140,
			height: 28,
			initialEntries: entries as never,
		});

		/* 36610s is 10h 10m 10s. One delta stars it. 366200 tokens / 36620s = 10 tok/s. */
		const workedHit = harness.screen().findText("Worked for 10h 10m 20s");
		expect(workedHit).toBeDefined();
		expect(harness.screen().text()).toContain("ttft* 10h 10m 10s · 10 tok/s");
		await harness.mouseClick(workedHit!.col + 3, workedHit!.row);
		expect(hasBlockingModalOverlay(harness.tui)).toBe(true);
		expect(harness.screen().text()).toContain("10h 10m 10s*");
	});

	it("renders unstarred ttft on transcript rows and Session usage when empty <think></think> blocks report 1-2 delimiter tokens", async () => {
		const projDir = allocateTempDir("pi-ui-empty-think-delimiters-");
		writeFileSync(join(projDir, "a.txt"), "alpha\n", "utf8");
		const t0 = new Date(2026, 11, 8, 10, 0, 0).getTime();
		const entries: unknown[] = [
			makeUserEntry("u-delim", null, "Inspect a.txt", t0),
			{
				type: "message",
				id: "a-delim-tool",
				parentId: "u-delim",
				timestamp: new Date(t0 + 2_550).toISOString(),
				message: {
					role: "assistant",
					model: "qwen4-35b-a3b",
					stopReason: "toolUse",
					content: [{ type: "toolCall", id: "tc-delim", name: "read", arguments: { path: "a.txt" } }],
					usage: { input: 200, output: 64, cacheRead: 400, cacheWrite: 0, reasoning: 1, totalTokens: 664 },
					timestamp: t0,
				},
			},
			{
				type: "message",
				id: "tr-delim",
				parentId: "a-delim-tool",
				timestamp: new Date(t0 + 2_600).toISOString(),
				message: {
					role: "toolResult",
					toolCallId: "tc-delim",
					toolName: "read",
					content: [{ type: "text", text: "alpha\n" }],
					isError: false,
					timestamp: t0 + 2_600,
				},
			},
			{
				type: "custom",
				id: "m-delim-tool",
				parentId: "tr-delim",
				timestamp: new Date(t0 + 2_610).toISOString(),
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
				type: "message",
				id: "a-delim-final",
				parentId: "m-delim-tool",
				timestamp: new Date(t0 + 5_000).toISOString(),
				message: {
					role: "assistant",
					model: "qwen4-35b-a3b",
					stopReason: "stop",
					content: [{ type: "text", text: "a.txt contains alpha." }],
					usage: { input: 250, output: 100, cacheRead: 400, cacheWrite: 0, reasoning: 2, totalTokens: 750 },
					timestamp: t0 + 3_000,
				},
			},
			{
				type: "custom",
				id: "m-delim-final",
				parentId: "a-delim-final",
				timestamp: new Date(t0 + 5_010).toISOString(),
				customType: METRICS_ENTRY_TYPE,
				data: {
					version: 1,
					timestamp: t0 + 3_000,
					firstContentAt: t0 + 4_000,
					lastContentAt: t0 + 5_000,
					completedAt: t0 + 5_000,
					timeSinceUserMs: 5_000,
					streamedThinkingChars: 0,
					streamDeltaCount: 52,
					outputTokens: 100,
					reasoningTokens: 2,
					model: "qwen4-35b-a3b",
					thinkingLevel: "high",
					stopReason: "stop",
				} satisfies ResponseMetricsData,
			},
		];

		harness = await createInteractiveHarness({
			theme: "dark",
			cwd: projDir,
			width: 104,
			height: 28,
			initialEntries: entries as never,
		});

		const transcriptText = harness.screen().text();
		expect(transcriptText).toContain("ttft 2.1s · 25.1 tok/s");
		expect(transcriptText).toContain("Worked for 5s · ttft 1s · 50 tok/s");
		expect(transcriptText).not.toContain("ttft*");

		const workedHit = harness.screen().findText("Worked for 5s")!;
		await harness.mouseClick(workedHit.col + 3, workedHit.row);
		expect(hasBlockingModalOverlay(harness.tui)).toBe(true);
		const usageText = harness.screen().text();
		expect(usageText).toMatch(/qwen4-35b-a3b \(high\)\s+2\s+1\.6s\s/u);
		expect(usageText).toMatch(/#1\s+qwen4-35b-a3b\s+2\.1s\s/u);
		expect(usageText).not.toContain("1.6s*");
		expect(usageText).not.toContain("2.1s*");
	});

	it("exposes verified Decode t/s alongside Step t/s in Session usage across standard and narrow viewports while suppressing burst and summary inflation", async () => {
		const projDir = allocateTempDir("pi-ui-decode-tps-modal-");
		const t0 = new Date(2026, 11, 9, 11, 0, 0).getTime();
		const assistantEntry = (
			id: string,
			parentId: string,
			text: string,
			ts: number,
			model: string,
			output: number,
			reasoning: number,
		) => ({
			type: "message",
			id,
			parentId,
			timestamp: new Date(ts).toISOString(),
			message: makeStreamAssistant([{ type: "text", text }], {
				timestamp: ts,
				model,
				usage: { input: 200, cacheRead: 400, cacheWrite: 0, output, reasoning, totalTokens: 600 + output },
			}),
		});
		const entries: unknown[] = [
			makeUserEntry("u-stream", null, "Run local streaming turn", t0),
			assistantEntry("a-stream-1", "u-stream", "Calling tool", t0, "qwen4-35b-a3b", 64, 1),
			{
				type: "custom",
				id: "m-stream-1",
				parentId: "a-stream-1",
				timestamp: new Date(t0 + 2_550).toISOString(),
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
			assistantEntry("a-stream-2", "m-stream-1", "Streamed answer.", t0 + 3_000, "qwen4-35b-a3b", 300, 120),
			{
				type: "custom",
				id: "m-stream-2",
				parentId: "a-stream-2",
				timestamp: new Date(t0 + 6_500).toISOString(),
				customType: METRICS_ENTRY_TYPE,
				data: {
					version: 1,
					timestamp: t0 + 3_000,
					firstContentAt: t0 + 4_500,
					lastContentAt: t0 + 6_500,
					completedAt: t0 + 6_500,
					timeSinceUserMs: 6_500,
					streamedThinkingChars: 480,
					streamDeltaCount: 240,
					outputTokens: 300,
					reasoningTokens: 120,
					model: "qwen4-35b-a3b",
					thinkingLevel: "high",
					stopReason: "stop",
				} satisfies ResponseMetricsData,
			},
			makeUserEntry("u-cloud", "m-stream-2", "Run cloud burst turn", t0 + 10_000),
			assistantEntry("a-cloud-buf", "u-cloud", "Buffered tool", t0 + 10_000, "cloud-pro", 288, 193),
			{
				type: "custom",
				id: "m-cloud-buf",
				parentId: "a-cloud-buf",
				timestamp: new Date(t0 + 16_500).toISOString(),
				customType: METRICS_ENTRY_TYPE,
				data: {
					version: 1,
					timestamp: t0 + 10_000,
					firstContentAt: t0 + 16_000,
					lastContentAt: t0 + 16_500,
					completedAt: t0 + 16_500,
					streamedThinkingChars: 42,
					streamDeltaCount: 2,
					outputTokens: 288,
					reasoningTokens: 193,
					model: "cloud-pro",
					thinkingLevel: "high",
					stopReason: "toolUse",
				} satisfies ResponseMetricsData,
			},
			assistantEntry("a-cloud-sum", "m-cloud-buf", "Thought summary tool", t0 + 17_000, "cloud-pro", 534, 354),
			{
				type: "custom",
				id: "m-cloud-sum",
				parentId: "a-cloud-sum",
				timestamp: new Date(t0 + 27_045).toISOString(),
				customType: METRICS_ENTRY_TYPE,
				data: {
					version: 1,
					timestamp: t0 + 17_000,
					firstContentAt: t0 + 22_715,
					lastContentAt: t0 + 27_045,
					completedAt: t0 + 27_045,
					streamedThinkingChars: 251,
					streamDeltaCount: 83,
					outputTokens: 534,
					reasoningTokens: 354,
					model: "cloud-pro",
					thinkingLevel: "high",
					stopReason: "toolUse",
				} satisfies ResponseMetricsData,
			},
			assistantEntry("a-cloud-burst", "m-cloud-sum", "Post-hoc burst", t0 + 28_000, "cloud-pro", 163, 108),
			{
				type: "custom",
				id: "m-cloud-burst",
				parentId: "a-cloud-burst",
				timestamp: new Date(t0 + 34_966).toISOString(),
				customType: METRICS_ENTRY_TYPE,
				data: {
					version: 1,
					timestamp: t0 + 28_000,
					firstContentAt: t0 + 34_000,
					lastContentAt: t0 + 34_966,
					completedAt: t0 + 34_966,
					streamedThinkingChars: 205,
					streamDeltaCount: 11,
					outputTokens: 163,
					reasoningTokens: 108,
					model: "cloud-pro",
					thinkingLevel: "high",
					stopReason: "toolUse",
				} satisfies ResponseMetricsData,
			},
			assistantEntry("a-cloud-silent", "m-cloud-burst", "Cloud reply.", t0 + 36_000, "cloud-pro", 780, 94),
			{
				type: "custom",
				id: "m-cloud-silent",
				parentId: "a-cloud-silent",
				timestamp: new Date(t0 + 53_149).toISOString(),
				customType: METRICS_ENTRY_TYPE,
				data: {
					version: 1,
					timestamp: t0 + 36_000,
					firstContentAt: t0 + 43_248,
					lastContentAt: t0 + 53_149,
					completedAt: t0 + 53_149,
					timeSinceUserMs: 43_149,
					streamedThinkingChars: 0,
					streamDeltaCount: 526,
					outputTokens: 780,
					reasoningTokens: 94,
					model: "cloud-pro",
					thinkingLevel: "high",
					stopReason: "stop",
				} satisfies ResponseMetricsData,
			},
		];

		harness = await createInteractiveHarness({
			theme: "dark",
			cwd: projDir,
			width: 104,
			height: 32,
			initialEntries: entries as never,
		});

		await openSlashWithoutWaiting(harness, "/stats");
		expect(hasBlockingModalOverlay(harness.tui)).toBe(true);
		const wideModal = harness.screen().text();
		expect(wideModal).toMatch(/Model \+ Effort\s+Calls\s+TTFT\s+Step t\/s\s+Decode t\/s\s+API/u);
		expect(wideModal).toMatch(/qwen4-35b-a3b \(high\)\s+2\s+1\.8s\s+55\.4 t\/s\s+146\.1 t\/s\s+6s/u);
		expect(wideModal).toMatch(/cloud-pro \(high\)\s+4\s+6s\*\s+44\.9 t\/s\s+-\s+40\.7s/u);

		await harness.pressKey("m");
		const md = await getActiveHostRuntime()!.clipboard.readText?.();
		expect(md).toContain(
			"| Model + Effort | Calls | Med TTFT | Step tok/s | Decode tok/s | API time | Output (reasoning) |",
		);
		expect(md).toContain("| qwen4-35b-a3b (high) | 2 | 1.8s | 55.4 | 146.1 | 6s | 364 (121) |");
		expect(md).toContain("| cloud-pro (high) | 4 | 6s* | 44.9 | - | 40.7s | 1,765 (749) |");
		expect(md).toContain("| Turn | Model | TTFT | tok/s | Duration | Output |");

		await harness.pressKey("\x1b");
		await harness.dispose();
		harness = undefined;

		/* Narrow viewport (48 cols -> Modal Card at minWidth 44 / innerWidth 40) keeps numeric columns unclipped. */
		harness = await createInteractiveHarness({
			theme: "dark",
			cwd: projDir,
			width: 48,
			height: 32,
			initialEntries: entries as never,
		});
		await openSlashWithoutWaiting(harness, "/stats");
		const narrowScreen = harness.screen();
		const narrowText = narrowScreen.text();
		expect(narrowText).toContain("Step t/s");
		expect(narrowText).toContain("Decode t/s");
		const qwenRowHit = narrowScreen.findText("146.1")!;
		expect(qwenRowHit).toBeDefined();
		const qwenRowText = narrowScreen.rowText(qwenRowHit.row);
		expect(qwenRowText).toContain("55.4");
		expect(qwenRowText).toContain("146.1");
		expect(qwenRowText).toContain("6s");
		expect(qwenRowText.slice(qwenRowText.indexOf("55.4"))).not.toContain("…");
	});
});
