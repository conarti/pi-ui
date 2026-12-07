import { spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	setSubagentDiscoveryRoots,
	setSubagentProcessLauncher,
	SUBAGENT_NOTIFICATION_CUSTOM_TYPE,
	type SubagentSpawnRequest,
} from "../src/features/subagent/index.ts";
import { getActiveHostRuntime } from "../src/shared/host-runtime.ts";
import {
	contentText,
	createInteractiveHarness,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	waitForCondition,
	type InteractiveHarness,
} from "./harness/index.ts";

function createBackgroundChildScript(dir: string): string {
	const scriptPath = join(dir, "mock-bg-pi-child.mjs");
	const code = `
import { existsSync, writeFileSync } from "node:fs";

const mode = process.env.BG_CHILD_MODE || "gated";
const slot = process.env.BG_CHILD_SLOT || "1";
const stepGate = process.env.BG_STEP_GATE_FILE;
const finishGate = process.env.BG_FINISH_GATE_FILE;
const startedFile = process.env.BG_STARTED_FILE;
const sigFile = process.env.BG_SIGNAL_FILE;

if (mode === "hang-sigterm" || mode === "hang-ignore-sigterm") {
	process.on("SIGTERM", () => {
		if (sigFile) writeFileSync(sigFile, "SIGTERM", "utf8");
		if (mode === "hang-sigterm") {
			process.exit(143);
		}
	});
}

if (startedFile) {
	writeFileSync(startedFile, JSON.stringify({ pid: process.pid, slot }), "utf8");
}

const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const usage = (input, output, totalCost) => ({
	input,
	output,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: input + output,
	cost: { input: totalCost / 2, output: totalCost / 2, cacheRead: 0, cacheWrite: 0, total: totalCost },
});

if (mode === "gated") {
	emit({
		type: "tool_execution_start",
		toolCallId: "bg-tc-1-" + slot,
		toolName: "read",
		args: { path: "src/bg-target-" + slot + ".ts" },
	});
	let stepAdvanced = false;
	const timer = setInterval(() => {
		if (!stepAdvanced && stepGate && existsSync(stepGate)) {
			stepAdvanced = true;
			emit({
				type: "tool_execution_end",
				toolCallId: "bg-tc-1-" + slot,
				toolName: "read",
				isError: false,
			});
			emit({
				type: "tool_execution_start",
				toolCallId: "bg-tc-2-" + slot,
				toolName: "grep",
				args: { pattern: "backgroundSlot" + slot, path: "src/" },
			});
		}
		if (finishGate && existsSync(finishGate)) {
			clearInterval(timer);
			if (stepAdvanced) {
				emit({
					type: "tool_execution_end",
					toolCallId: "bg-tc-2-" + slot,
					toolName: "grep",
					isError: false,
				});
			} else {
				emit({
					type: "tool_execution_end",
					toolCallId: "bg-tc-1-" + slot,
					toolName: "read",
					isError: false,
				});
			}
			emit({
				type: "message_end",
				message: {
					role: "assistant",
					model: "gemini-4-hydrogen",
					stopReason: "stop",
					content: [{ type: "text", text: "Background finding for slot " + slot + "\\nDetailed background line two." }],
					usage: usage(420, 140, 0.004),
				},
			});
			emit({ type: "turn_end" });
		}
	}, 10);
} else if (mode === "oversized-gated") {
	emit({
		type: "tool_execution_start",
		toolCallId: "big-tc-" + slot,
		toolName: "read",
		args: { path: "src/huge-" + slot + ".ts" },
	});
	const timer = setInterval(() => {
		if (finishGate && existsSync(finishGate)) {
			clearInterval(timer);
			emit({
				type: "tool_execution_end",
				toolCallId: "big-tc-" + slot,
				toolName: "read",
				isError: false,
			});
			const bigText = "BG-HEAD-" + slot + "-" + "W".repeat(55_000) + "-BG-TAIL-" + slot;
			emit({
				type: "message_end",
				message: {
					role: "assistant",
					stopReason: "stop",
					content: [{ type: "text", text: bigText }],
					usage: usage(600, 2000, 0.015),
				},
			});
			emit({ type: "turn_end" });
		}
	}, 10);
} else if (mode === "hang-sigterm" || mode === "hang-ignore-sigterm") {
	emit({
		type: "tool_execution_start",
		toolCallId: "hang-" + slot,
		toolName: "bash",
		args: { command: "sleep 120" },
	});
	setInterval(() => {}, 1000);
} else {
	process.exit(0);
}
`;
	writeFileSync(scriptPath, code, "utf8");
	return scriptPath;
}

const TEST_MODELS = [
	{ id: "gemini-4-neon", name: "Gemini 4 Neon", reasoning: true },
	{ id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", reasoning: false },
];

describe("Subagent background execution integration — run_in_background, live cards, [Stop], and followUp wakeups (#55)", () => {
	const disposables: InteractiveHarness[] = [];
	const tempDirs: string[] = [];

	beforeEach(() => {
		delete process.env.PI_UI_SUBAGENT_DEPTH;
		setSubagentDiscoveryRoots({ userClaudeAgentsDir: null, userPiAgentsDir: null });
	});

	afterEach(async () => {
		setSubagentDiscoveryRoots(undefined);
		setSubagentProcessLauncher(undefined);
		delete process.env.PI_UI_SUBAGENT_DEPTH;
		while (disposables.length > 0) {
			await disposables.pop()!.dispose();
		}
		while (tempDirs.length > 0) {
			rmSync(tempDirs.pop()!, { recursive: true, force: true });
		}
	});

	it("detaches immediately with runId and outputPath, streams live card steps, supports status/list, wakes idle session on completion, hides in Silent Mode, and preserves ADR-0008 caching", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-bg-single-"));
		tempDirs.push(dir);
		const scriptPath = createBackgroundChildScript(dir);
		const stepGate = join(dir, "step.flag");
		const finishGate = join(dir, "finish.flag");
		const startedFile = join(dir, "started.json");

		setSubagentProcessLauncher({
			spawn(request: SubagentSpawnRequest) {
				return spawn(process.execPath, [scriptPath, ...request.args], {
					cwd: request.cwd,
					env: {
						...request.env,
						BG_CHILD_MODE: "gated",
						BG_CHILD_SLOT: "1",
						BG_STEP_GATE_FILE: stepGate,
						BG_FINISH_GATE_FILE: finishGate,
						BG_STARTED_FILE: startedFile,
					},
					stdio: ["ignore", "pipe", "pipe"],
				});
			},
		});

		let launchedRunId = "";
		let launchedOutputPath = "";

		const harness = await createInteractiveHarness({
			cwd: dir,
			models: TEST_MODELS,
			responses: [
				fauxAssistantMessage([
					fauxToolCall("subagent", {
						task: "Inspect background target architecture",
						agent: "explorer",
						model: "hydrogen",
						run_in_background: true,
					}),
				]),
				fauxAssistantMessage([fauxText("Background explorer launched; continuing foreground work.")]),
				(ctx) => {
					const firstToolResult = ctx.messages.find((m) => m.role === "toolResult");
					const txt = firstToolResult ? contentText(firstToolResult.content) : "";
					const idMatch = /runId:\s*(\S+)/u.exec(txt);
					const pathMatch = /outputPath:\s*(\S+)/u.exec(txt);
					launchedRunId = idMatch?.[1] ?? "";
					launchedOutputPath = pathMatch?.[1] ?? "";
					return fauxAssistantMessage([
						fauxToolCall("subagent", { action: "status", runId: launchedRunId }),
						fauxToolCall("subagent", { action: "list" }),
					]);
				},
				fauxAssistantMessage([fauxText("Checked non-blocking status and list.")]),
				fauxAssistantMessage([fauxText("Synthesized final answer after background wakeup.")]),
			],
		});
		disposables.push(harness);

		/* Turn 1 resolves immediately while child process stays alive */
		await harness.prompt("start detached explorer");
		expect(harness.session.isStreaming).toBe(false);
		await waitForCondition(() => existsSync(startedFile), 4_000);

		const launchResult = harness.session.messages.find((m) => m.role === "toolResult");
		expect(launchResult?.isError).not.toBe(true);
		const launchDetails = launchResult?.details as
			| { runId?: string; status?: string; outputPath?: string }
			| undefined;
		expect(launchDetails?.status).toBe("running");
		expect(typeof launchDetails?.runId).toBe("string");
		expect(typeof launchDetails?.outputPath).toBe("string");
		expect(existsSync(launchDetails!.outputPath!)).toBe(true);

		await waitForCondition(() => {
			harness.flushFrame(true);
			const txt = harness.screen().text();
			return (
				txt.includes("[Background]") &&
				txt.includes("[Stop]") &&
				txt.includes("bg-target-1.ts")
			);
		}, 4_000);

		/* Advance child step while session is idle: live card and outputPath update in place */
		writeFileSync(stepGate, "ok", "utf8");
		await waitForCondition(() => {
			harness.flushFrame(true);
			return (
				harness.screen().text().includes("backgroundSlot1") &&
				readFileSync(launchDetails!.outputPath!, "utf8").includes("backgroundSlot1")
			);
		}, 4_000);

		/* Turn 2 exercises non-blocking status and list while background run is still active */
		await harness.prompt("check background progress");
		expect(launchedRunId).toBe(launchDetails!.runId);
		expect(launchedOutputPath).toBe(launchDetails!.outputPath);
		const allToolResults = harness.session.messages.filter((m) => m.role === "toolResult");
		expect(allToolResults).toHaveLength(3);
		expect(contentText(allToolResults[1]!.content)).toContain("backgroundSlot1");
		expect(contentText(allToolResults[2]!.content)).toContain(launchedRunId);

		/* Let background child finish while parent session is idle: triggers automatic wakeup Turn */
		const callsBeforeWakeup = harness.calls.length;
		writeFileSync(finishGate, "done", "utf8");

		await waitForCondition(
			() =>
				harness.calls.length === callsBeforeWakeup + 1 &&
				!harness.session.isStreaming &&
				harness.session.messages.some(
					(m) =>
						m.role === "assistant" &&
						contentText(m.content).includes("Synthesized final answer after background wakeup."),
				),
			5_000,
		);

		const customMessages = harness.session.messages.filter(
			(m) =>
				(m as { role: string; customType?: string }).role === "custom" &&
				(m as { customType?: string }).customType === SUBAGENT_NOTIFICATION_CUSTOM_TYPE,
		);
		expect(customMessages).toHaveLength(1);

		harness.flushFrame(true);
		expect(harness.screen().text()).not.toContain("[Stop]");
		expect(harness.screen().text()).toContain("Background finding for slot 1");

		/* Completion card hides in Silent Mode and reappears when Silent Mode turns off */
		await harness.submitInput("/silent on");
		harness.flushFrame(true);
		expect(harness.screen().text()).not.toContain("Background finding for slot 1");

		await harness.submitInput("/silent off");
		harness.flushFrame(true);
		expect(harness.screen().text()).toContain("Background finding for slot 1");

		/* Clicking completion card expands it to show full task/steps */
		const cardHit = harness.screen().findText("Background finding for slot 1");
		expect(cardHit).toBeDefined();
		await harness.mouseClick(cardHit!.col + 2, cardHit!.row, "left");
		harness.flushFrame(true);
		expect(harness.screen().text()).toContain("Ctrl+O or click to collapse");

		/* Scrolling to top and clicking the settled launch card also toggles expand/collapse */
		getActiveHostRuntime()?.scroll?.scrollTo(0, { disableFollow: true });
		harness.flushFrame(true);
		const launchCardHit = harness.screen().findText("Inspect background target architecture");
		expect(launchCardHit).toBeDefined();
		await harness.mouseClick(launchCardHit!.col + 2, launchCardHit!.row, "left");
		harness.flushFrame(true);
		expect(harness.screen().text()).toContain("Steps (2)");

		/* ADR-0008: settled custom components and chatContainer preserve referential string[] identity */
		const chat = getActiveHostRuntime()?.chatContainer;
		expect(chat).toBeDefined();
		for (const child of chat!.children) {
			const customComp = Reflect.get(child, "customComponent") as
				| { render: (w: number) => readonly string[] }
				| undefined;
			if (customComp) {
				expect(customComp.render(100)).toBe(customComp.render(100));
			}
			const resultComp = Reflect.get(child, "resultRendererComponent") as
				| { render: (w: number) => readonly string[] }
				| undefined;
			if (resultComp) {
				expect(resultComp.render(100)).toBe(resultComp.render(100));
			}
		}
		const chatWarmup = chat!.render(harness.width);
		const chatRepeat = chat!.render(harness.width);
		expect(chatRepeat).toBe(chatWarmup);
	});

	it(
		"batches tasks[] as one background unit with one consolidated outputPath, spills >100,000-char wakeups to 8,000 chars, and queues behind active turns via followUp",
		async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-bg-batch-followup-"));
		tempDirs.push(dir);
		const scriptPath = createBackgroundChildScript(dir);
		const batchFinishGate = join(dir, "batch-finish.flag");

		let spawnedCount = 0;
		setSubagentProcessLauncher({
			spawn(request: SubagentSpawnRequest) {
				const idx = ++spawnedCount;
				return spawn(process.execPath, [scriptPath, ...request.args], {
					cwd: request.cwd,
					env: {
						...request.env,
						BG_CHILD_MODE: "oversized-gated",
						BG_CHILD_SLOT: String(idx),
						BG_FINISH_GATE_FILE: batchFinishGate,
					},
					stdio: ["ignore", "pipe", "pipe"],
				});
			},
		});

		let releaseSlowTurn!: () => void;
		const slowTurnGate = new Promise<void>((res) => {
			releaseSlowTurn = res;
		});
		let slowToolEntered = false;

		const harness = await createInteractiveHarness({
			cwd: dir,
			models: TEST_MODELS,
			extensionFactories: [
				(pi) => {
					pi.registerTool({
						name: "slow_fg_work",
						label: "Slow foreground work",
						description: "Simulates active foreground tool execution",
						parameters: Type.Object({}),
						async execute() {
							slowToolEntered = true;
							await slowTurnGate;
							return {
								content: [{ type: "text", text: "foreground work finished" }],
								details: {},
							};
						},
					});
				},
			],
			responses: [
				fauxAssistantMessage([
					fauxToolCall("subagent", {
						run_in_background: true,
						tasks: [
							{ task: "Oversized scan part 1", agent: "explorer" },
							{ task: "Oversized scan part 2", agent: "explorer" },
						],
					}),
				]),
				fauxAssistantMessage([fauxText("Batch launched in background.")]),
				fauxAssistantMessage([fauxToolCall("slow_fg_work", {})]),
				fauxAssistantMessage([fauxText("Foreground turn completed cleanly.")]),
				fauxAssistantMessage([fauxText("Processed queued followUp batch wakeup.")]),
			],
		});
		disposables.push(harness);

		await harness.prompt("launch oversized background batch");
		await waitForCondition(() => spawnedCount === 2, 4_000);

		const launchDetails = harness.session.messages.find((m) => m.role === "toolResult")
			?.details as { runId?: string; outputPath?: string } | undefined;
		expect(launchDetails?.outputPath).toBeDefined();

		/* Start a busy foreground turn, then let the background batch finish mid-turn */
		const fgTurnPromise = harness.prompt("run foreground work while batch finishes");
		await waitForCondition(() => slowToolEntered, 4_000);

		writeFileSync(batchFinishGate, "done", "utf8");
		/* Wait until consolidated outputPath receives the full >100k batch output while foreground turn is still busy */
		await waitForCondition(
			() =>
				existsSync(launchDetails!.outputPath!) &&
				readFileSync(launchDetails!.outputPath!, "utf8").includes("-BG-TAIL-2"),
			5_000,
		);

		/* Release foreground tool: foreground turn finishes first, then queued followUp wakeup runs */
		releaseSlowTurn();
		await fgTurnPromise;
		await waitForCondition(
			() =>
				!harness.session.isStreaming &&
				harness.session.messages.some(
					(m) =>
						m.role === "assistant" &&
						contentText(m.content).includes("Processed queued followUp batch wakeup."),
				),
			5_000,
		);

		/* Exactly ONE completion notification was emitted for the 2-task batch, with >100k spilled to 8,000-char preview */
		const notifications = harness.session.messages.filter(
			(m): m is Extract<(typeof harness.session.messages)[number], { role: "custom" }> =>
				m.role === "custom" && m.customType === SUBAGENT_NOTIFICATION_CUSTOM_TYPE,
		);
		expect(notifications).toHaveLength(1);
		const rawNotifContent = notifications[0]!.content;
		const wakeupText =
			typeof rawNotifContent === "string" ? rawNotifContent : contentText(rawNotifContent);
		expect(wakeupText).toContain("<persisted-output>");
		expect(wakeupText).toContain(launchDetails!.outputPath!);
		expect(wakeupText).not.toContain("-BG-TAIL-2");

		const persistedFull = readFileSync(launchDetails!.outputPath!, "utf8");
		expect(persistedFull.length).toBeGreaterThan(100_000);
		expect(persistedFull).toContain("-BG-TAIL-1");
		expect(persistedFull).toContain("-BG-TAIL-2");
	},
		15_000,
	);

	it("keeps background Subagent alive across foreground Ctrl+C / abort, and supports model cancel (SIGTERM -> SIGKILL) without duplicate wakeup", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-bg-abort-cancel-"));
		tempDirs.push(dir);
		const scriptPath = createBackgroundChildScript(dir);
		const finishGate1 = join(dir, "finish-1.flag");
		const startedFile1 = join(dir, "started-1.json");
		const startedFile2 = join(dir, "started-2.json");
		const sigFile2 = join(dir, "sig-2.txt");

		const childProcs: ReturnType<typeof spawn>[] = [];
		setSubagentProcessLauncher({
			killEscalationMs: 80,
			spawn(request: SubagentSpawnRequest) {
				const idx = childProcs.length + 1;
				const proc = spawn(process.execPath, [scriptPath, ...request.args], {
					cwd: request.cwd,
					env: {
						...request.env,
						BG_CHILD_MODE: idx === 1 ? "gated" : "hang-ignore-sigterm",
						BG_CHILD_SLOT: String(idx),
						BG_FINISH_GATE_FILE: finishGate1,
						BG_STARTED_FILE: idx === 1 ? startedFile1 : startedFile2,
						BG_SIGNAL_FILE: sigFile2,
					},
					stdio: ["ignore", "pipe", "pipe"],
				});
				childProcs.push(proc);
				return proc;
			},
		});

		let hangFgStarted = false;
		let runId2 = "";

		const harness = await createInteractiveHarness({
			cwd: dir,
			models: TEST_MODELS,
			extensionFactories: [
				(pi) => {
					pi.registerTool({
						name: "hang_fg",
						label: "Hang foreground",
						description: "Blocks until foreground turn is aborted",
						parameters: Type.Object({}),
						async execute(_id, _params, signal) {
							hangFgStarted = true;
							await new Promise<void>((resolve) => {
								signal?.addEventListener("abort", () => resolve(), { once: true });
							});
							throw new Error("Foreground aborted");
						},
					});
				},
			],
			responses: [
				fauxAssistantMessage([
					fauxToolCall("subagent", { task: "Survive foreground abort", run_in_background: true }),
				]),
				fauxAssistantMessage([fauxText("Started background run 1.")]),
				fauxAssistantMessage([fauxToolCall("hang_fg", {})]),
				fauxAssistantMessage([fauxText("Background run 1 completed after foreground abort.")]),
				fauxAssistantMessage([
					fauxToolCall("subagent", { task: "Stubborn background run", run_in_background: true }),
				]),
				(ctx) => {
					const lastTool = [...ctx.messages].reverse().find((m) => m.role === "toolResult");
					const txt = lastTool ? contentText(lastTool.content) : "";
					runId2 = /runId:\s*(\S+)/u.exec(txt)?.[1] ?? "";
					return fauxAssistantMessage([fauxText("Launched stubborn run 2.")]);
				},
				() =>
					fauxAssistantMessage([
						fauxToolCall("subagent", { action: "cancel", runId: runId2 }),
						fauxToolCall("subagent", { action: "cancel", runId: runId2 }),
					]),
				fauxAssistantMessage([fauxText("Cancelled stubborn run cleanly.")]),
			],
		});
		disposables.push(harness);

		await harness.prompt("launch run 1");
		await waitForCondition(() => existsSync(startedFile1), 4_000);

		/* Start foreground turn, press Esc (\x1b) and then Ctrl+C (\x03): background child 1 stays alive */
		const abortedTurn = harness.submitInput("start foreground hang");
		await waitForCondition(() => hangFgStarted, 4_000);
		await harness.pressKey("\x1b");
		expect(childProcs[0]?.exitCode).toBeNull();
		await harness.pressKey("\x03");
		await abortedTurn;
		await harness.waitForIdle();

		expect(childProcs[0]?.exitCode).toBeNull();

		/* Gate child 1 open: still wakes session cleanly */
		writeFileSync(finishGate1, "done", "utf8");
		await waitForCondition(
			() =>
				!harness.session.isStreaming &&
				harness.session.messages.some(
					(m) =>
						m.role === "assistant" &&
						contentText(m.content).includes("Background run 1 completed after foreground abort."),
				),
			5_000,
		);

		/* Launch stubborn run 2, wait until SIGTERM trap is installed, then cancel via model action: "cancel" */
		await harness.prompt("launch run 2");
		await waitForCondition(() => existsSync(startedFile2), 4_000);

		await harness.prompt("cancel run 2");
		expect(existsSync(sigFile2)).toBe(true);
		expect(childProcs[1]?.exitCode !== null || childProcs[1]?.signalCode !== null).toBe(true);

		const notifications = harness.session.messages.filter(
			(m) =>
				(m as { role: string; customType?: string }).role === "custom" &&
				(m as { customType?: string }).customType === SUBAGENT_NOTIFICATION_CUSTOM_TYPE,
		);
		/* Only run 1 emitted a wakeup message; model-cancelled run 2 settled inline in tool_result */
		expect(notifications).toHaveLength(1);
	});

	it("handles user left-click on [Stop] by terminating child process group, updating card to aborted, and recording context with triggerTurn: false", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-bg-user-stop-"));
		tempDirs.push(dir);
		const scriptPath = createBackgroundChildScript(dir);
		const startedFile = join(dir, "user-stop-started.json");
		const sigFile = join(dir, "user-stop-sig.txt");

		let spawnedProc: ReturnType<typeof spawn> | undefined;
		setSubagentProcessLauncher({
			killEscalationMs: 80,
			spawn(request: SubagentSpawnRequest) {
				spawnedProc = spawn(process.execPath, [scriptPath, ...request.args], {
					cwd: request.cwd,
					env: {
						...request.env,
						BG_CHILD_MODE: "hang-sigterm",
						BG_STARTED_FILE: startedFile,
						BG_SIGNAL_FILE: sigFile,
					},
					stdio: ["ignore", "pipe", "pipe"],
				});
				return spawnedProc;
			},
		});

		const harness = await createInteractiveHarness({
			cwd: dir,
			models: TEST_MODELS,
			responses: [
				fauxAssistantMessage([
					fauxToolCall("subagent", {
						task: "Long background task for user stop",
						run_in_background: true,
					}),
				]),
				fauxAssistantMessage([fauxText("Background task running.")]),
				fauxAssistantMessage([fauxText("Acknowledged user-stopped Subagent on next turn.")]),
			],
		});
		disposables.push(harness);

		await harness.prompt("run stoppable background task");
		await waitForCondition(() => existsSync(startedFile), 4_000);
		await waitForCondition(() => {
			harness.flushFrame(true);
			return harness.screen().findText("[Stop]") !== undefined;
		}, 4_000);

		const callsBeforeClick = harness.calls.length;
		const stopPos = harness.screen().findText("[Stop]")!;
		await harness.mouseClick(stopPos.col + 2, stopPos.row, "left");

		await waitForCondition(
			() => existsSync(sigFile) && spawnedProc?.exitCode !== null,
			4_000,
		);

		harness.flushFrame(true);
		expect(harness.screen().findText("[Stop]")).toBeUndefined();
		expect(harness.screen().text()).toContain("Aborted");

		/* No unsolicited LLM turn was triggered while idle */
		await new Promise((r) => setTimeout(r, 80));
		expect(harness.calls.length).toBe(callsBeforeClick);

		/* Next user-initiated Turn receives the cancellation context message */
		await harness.prompt("did I stop the background task?");
		const lastCallMessages = harness.calls.at(-1)?.messages ?? [];
		const serializedContext = lastCallMessages
			.map((m) => (typeof m.content === "string" ? m.content : contentText(m.content)))
			.join("\n");
		expect(serializedContext).toContain("stopped by the user");
		expect(serializedContext).toContain("aborted");
	});

	it("validates synchronously, enforces 4-run concurrency cap, and terminates active background process groups on session switch without leaking wakeups", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-bg-cap-switch-"));
		tempDirs.push(dir);
		const scriptPath = createBackgroundChildScript(dir);

		const spawnedProcs: ReturnType<typeof spawn>[] = [];
		const startedFiles: string[] = [];
		const sigFiles: string[] = [];

		setSubagentProcessLauncher({
			killEscalationMs: 80,
			spawn(request: SubagentSpawnRequest) {
				const idx = spawnedProcs.length + 1;
				const startedFile = join(dir, `started-${idx}.json`);
				const sigFile = join(dir, `sig-${idx}.txt`);
				startedFiles.push(startedFile);
				sigFiles.push(sigFile);
				const proc = spawn(process.execPath, [scriptPath, ...request.args], {
					cwd: request.cwd,
					env: {
						...request.env,
						BG_CHILD_MODE: "hang-sigterm",
						BG_CHILD_SLOT: String(idx),
						BG_STARTED_FILE: startedFile,
						BG_SIGNAL_FILE: sigFile,
					},
					stdio: ["ignore", "pipe", "pipe"],
				});
				spawnedProcs.push(proc);
				return proc;
			},
		});

		let firstActiveId = "";

		const harness = await createInteractiveHarness({
			cwd: dir,
			models: TEST_MODELS,
			responses: [
				/* Invalid profile and invalid batch cwd fail synchronously without spawning */
				fauxAssistantMessage([
					fauxToolCall("subagent", {
						task: "Bad profile",
						agent: "does-not-exist",
						run_in_background: true,
					}),
					fauxToolCall("subagent", {
						run_in_background: true,
						tasks: [{ task: "Bad cwd", cwd: "missing-subdir" }],
					}),
				]),
				/* Launch 4 active background runs, then attempt a 5th */
				fauxAssistantMessage([
					fauxToolCall("subagent", { task: "Slot 1", run_in_background: true }),
					fauxToolCall("subagent", { task: "Slot 2", run_in_background: true }),
					fauxToolCall("subagent", { task: "Slot 3", run_in_background: true }),
					fauxToolCall("subagent", { task: "Slot 4", run_in_background: true }),
				]),
				(ctx) => {
					const okResults = ctx.messages.filter((m) => m.role === "toolResult" && !m.isError);
					const firstTxt = okResults[0] ? contentText(okResults[0].content) : "";
					firstActiveId = /runId:\s*(\S+)/u.exec(firstTxt)?.[1] ?? "";
					return fauxAssistantMessage([
						fauxToolCall("subagent", { task: "Overflow 5th", run_in_background: true }),
					]);
				},
				fauxAssistantMessage([fauxText("4 active runs launched and 5th rejected.")]),
				/* Cancel slot 1, then launch a new background run into the freed slot */
				() =>
					fauxAssistantMessage([
						fauxToolCall("subagent", { action: "cancel", runId: firstActiveId }),
					]),
				fauxAssistantMessage([
					fauxToolCall("subagent", { task: "Replacement slot", run_in_background: true }),
				]),
				fauxAssistantMessage([fauxText("Cap verified and 4 active runs now running.")]),
			],
		});
		disposables.push(harness);

		await harness.prompt("test upfront validation and 4-run cap");
		await waitForCondition(
			() => startedFiles.length === 4 && startedFiles.every((f) => existsSync(f)),
			4_000,
		);

		await harness.prompt("cancel slot 1 and launch replacement");
		await waitForCondition(
			() => startedFiles.length === 5 && startedFiles.every((f) => existsSync(f)),
			4_000,
		);

		const results = harness.session.messages.filter((m) => m.role === "toolResult");
		/* First 2 failed synchronously before spawning */
		expect(results[0]?.isError).toBe(true);
		expect(results[1]?.isError).toBe(true);
		/* Next 4 succeeded */
		expect(results[2]?.isError).not.toBe(true);
		expect(results[5]?.isError).not.toBe(true);
		/* 5th active background launch failed fast listing active runIds */
		expect(results[6]?.isError).toBe(true);
		expect(contentText(results[6]!.content)).toContain(firstActiveId);
		/* Cancel succeeded and replacement launch succeeded */
		expect(results[7]?.isError).not.toBe(true);
		expect(results[8]?.isError).not.toBe(true);
		expect(spawnedProcs).toHaveLength(5);

		/* Switch to a brand-new session: all remaining active background processes terminate and never leak into the new session */
		const switchRes = await harness.runtimeHost.newSession();
		expect(switchRes.cancelled).toBe(false);

		await waitForCondition(
			() => spawnedProcs.every((p) => p.exitCode !== null || p.signalCode !== null),
			4_000,
		);
		expect(sigFiles.every((f) => existsSync(f))).toBe(true);

		await new Promise((r) => setTimeout(r, 80));
		expect(harness.session.messages).toHaveLength(0);

		/* Launch an active background run in the new session, then verify session_shutdown (dispose) terminates its process group */
		harness.appendResponses([
			fauxAssistantMessage([
				fauxToolCall("subagent", { task: "Shutdown cleanup slot", run_in_background: true }),
			]),
			fauxAssistantMessage([fauxText("Launched shutdown test slot.")]),
		]);
		await harness.prompt("launch before shutdown");
		await waitForCondition(
			() => startedFiles.length === 6 && existsSync(startedFiles[5]!),
			4_000,
		);
		expect(spawnedProcs[5]?.exitCode).toBeNull();

		const harnessIdx = disposables.indexOf(harness);
		if (harnessIdx !== -1) {
			disposables.splice(harnessIdx, 1);
		}
		await harness.dispose();
		await waitForCondition(
			() => spawnedProcs[5]?.exitCode !== null || spawnedProcs[5]?.signalCode !== null,
			4_000,
		);
		expect(existsSync(sigFiles[5]!)).toBe(true);
	});

	it("launches single tasks detached by default when Agent Profile declares background: true, and overrides to synchronous when run_in_background: false is explicit", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-bg-profile-default-"));
		tempDirs.push(dir);
		const agentsDir = join(dir, ".pi", "agents");
		mkdirSync(agentsDir, { recursive: true });
		writeFileSync(
			join(agentsDir, "deep-reviewer.md"),
			[
				"---",
				"name: deep-reviewer",
				"description: Deep code reviewer that defaults to background.",
				"model: neon",
				"thinking: high",
				"background: true",
				"---",
				"Review changes thoroughly.",
			].join("\n"),
			"utf8",
		);

		const scriptPath = createBackgroundChildScript(dir);
		const finishGate1 = join(dir, "finish-1.flag");
		const startedFile1 = join(dir, "started-1.json");
		const finishGate2 = join(dir, "finish-2.flag");
		let spawnCount = 0;

		setSubagentProcessLauncher({
			spawn(request: SubagentSpawnRequest) {
				spawnCount += 1;
				if (spawnCount === 1) {
					return spawn(process.execPath, [scriptPath, ...request.args], {
						cwd: request.cwd,
						env: {
							...request.env,
							BG_CHILD_MODE: "gated",
							BG_CHILD_SLOT: "1",
							BG_FINISH_GATE_FILE: finishGate1,
							BG_STARTED_FILE: startedFile1,
						},
						stdio: ["ignore", "pipe", "pipe"],
					});
				}
				writeFileSync(finishGate2, "done", "utf8");
				return spawn(process.execPath, [scriptPath, ...request.args], {
					cwd: request.cwd,
					env: {
						...request.env,
						BG_CHILD_MODE: "gated",
						BG_CHILD_SLOT: "2",
						BG_FINISH_GATE_FILE: finishGate2,
					},
					stdio: ["ignore", "pipe", "pipe"],
				});
			},
		});

		const harness = await createInteractiveHarness({
			cwd: dir,
			projectTrusted: true,
			models: TEST_MODELS,
			responses: [
				fauxAssistantMessage([
					fauxToolCall("subagent", {
						task: "Review architecture changes",
						agent: "deep-reviewer",
					}),
				]),
				fauxAssistantMessage([fauxText("Detached review started; ending Turn cleanly.")]),
				fauxAssistantMessage([fauxText("Received detached review findings.")]),
				fauxAssistantMessage([
					fauxToolCall("subagent", {
						task: "Quick targeted check",
						agent: "deep-reviewer",
						run_in_background: false,
					}),
				]),
				fauxAssistantMessage([fauxText("Completed synchronous override check.")]),
			],
		});
		disposables.push(harness);

		const turn1Promise = harness.prompt("review the branch");
		await waitForCondition(() => existsSync(startedFile1), 4_000);
		try {
			await waitForCondition(() => !harness.session.isStreaming, 800);
		} finally {
			if (harness.session.isStreaming) {
				writeFileSync(finishGate1, "abort-red", "utf8");
			}
		}
		await turn1Promise;

		const firstResult = harness.session.messages.find((m) => m.role === "toolResult");
		const firstDetails = firstResult?.details as
			| { runId?: string; status?: string; background?: boolean; outputPath?: string }
			| undefined;
		expect(firstDetails?.status).toBe("running");
		expect(firstDetails?.background).toBe(true);
		expect(typeof firstDetails?.runId).toBe("string");
		expect(typeof firstDetails?.outputPath).toBe("string");

		await waitForCondition(() => {
			harness.flushFrame(true);
			const txt = harness.screen().text();
			return txt.includes("[Background]") && txt.includes("[Stop]");
		}, 4_000);

		const callsBeforeWakeup = harness.calls.length;
		writeFileSync(finishGate1, "done", "utf8");
		await waitForCondition(
			() =>
				harness.calls.length === callsBeforeWakeup + 1 &&
				!harness.session.isStreaming &&
				harness.session.messages.some(
					(m) =>
						m.role === "assistant" &&
						contentText(m.content).includes("Received detached review findings."),
				),
			5_000,
		);

		const callsBeforeSync = harness.calls.length;
		await harness.prompt("run quick check synchronously");
		expect(harness.calls.length).toBe(callsBeforeSync + 2);

		const toolResults = harness.session.messages.filter((m) => m.role === "toolResult");
		const syncResult = toolResults.at(-1);
		const syncDetails = syncResult?.details as
			| { runId?: string; status?: string; background?: boolean; outputPath?: string }
			| undefined;
		expect(syncDetails?.status).toBe("completed");
		expect(syncDetails?.background).toBeUndefined();
		expect(syncDetails?.runId).toBeUndefined();
		expect(syncDetails?.outputPath).toBeUndefined();
		expect(contentText(syncResult!.content)).toContain("Background finding for slot 2");
	});

	it("repaints a running background card footer on the host screen without a progress event or output rewrite", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-bg-clock-"));
		tempDirs.push(dir);
		const scriptPath = createBackgroundChildScript(dir);
		const finishGate = join(dir, "finish.flag");
		const startedFile = join(dir, "started.json");
		setSubagentProcessLauncher({
			spawn(request: SubagentSpawnRequest) {
				return spawn(process.execPath, [scriptPath, ...request.args], {
					cwd: request.cwd,
					env: {
						...request.env,
						BG_CHILD_MODE: "gated",
						BG_CHILD_SLOT: "1",
						BG_FINISH_GATE_FILE: finishGate,
						BG_STARTED_FILE: startedFile,
					},
					stdio: ["ignore", "pipe", "pipe"],
				});
			},
		});
		const harness = await createInteractiveHarness({
			cwd: dir,
			models: TEST_MODELS,
			responses: [
				fauxAssistantMessage([
					fauxToolCall("subagent", {
						task: "Hold the background card open",
						agent: "explorer",
						run_in_background: true,
					}),
				]),
				fauxAssistantMessage([fauxText("Launched.")]),
			],
		});
		disposables.push(harness);
		await harness.prompt("start detached explorer");
		await waitForCondition(() => existsSync(startedFile), 4_000);
		const durationBeforeStop = (text: string): string | undefined => {
			const match = /· ([^·]+) · \[Stop\]/u.exec(text);
			return match?.[1]?.trim();
		};
		let initialDuration = "";
		await waitForCondition(() => {
			harness.flushFrame(true);
			const text = harness.screen().text();
			const duration = durationBeforeStop(text);
			if (!duration || !text.includes("read src/bg-target-1.ts")) return false;
			initialDuration = duration;
			return true;
		}, 4_000);
		const outputPath = (
			harness.session.messages.find((message) => message.role === "toolResult")?.details as
				| { outputPath?: string }
				| undefined
		)?.outputPath;
		expect(outputPath && existsSync(outputPath)).toBe(true);
		await waitForCondition(
			() => outputPath !== undefined && readFileSync(outputPath, "utf8").includes("read src/bg-target-1.ts"),
			4_000,
		);
		const outputBefore = outputPath ? readFileSync(outputPath, "utf8") : "";
		await waitForCondition(() => {
			const duration = durationBeforeStop(harness.screen().text());
			return Boolean(duration && duration !== initialDuration);
		}, 3_000);
		if (outputPath && existsSync(outputPath)) {
			expect(readFileSync(outputPath, "utf8")).toBe(outputBefore);
		}
		writeFileSync(finishGate, "done", "utf8");
	});

	it("keeps a settled background card footer on the host screen after the child finishes", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-bg-settled-clock-"));
		tempDirs.push(dir);
		const scriptPath = createBackgroundChildScript(dir);
		const finishGate = join(dir, "finish.flag");
		const startedFile = join(dir, "started.json");
		setSubagentProcessLauncher({
			spawn(request: SubagentSpawnRequest) {
				return spawn(process.execPath, [scriptPath, ...request.args], {
					cwd: request.cwd,
					env: {
						...request.env,
						BG_CHILD_MODE: "gated",
						BG_CHILD_SLOT: "1",
						BG_FINISH_GATE_FILE: finishGate,
						BG_STARTED_FILE: startedFile,
					},
					stdio: ["ignore", "pipe", "pipe"],
				});
			},
		});
		const harness = await createInteractiveHarness({
			cwd: dir,
			models: TEST_MODELS,
			responses: [
				fauxAssistantMessage([
					fauxToolCall("subagent", {
						task: "Finish and freeze the footer",
						agent: "explorer",
						run_in_background: true,
					}),
				]),
				fauxAssistantMessage([fauxText("Launched.")]),
			],
		});
		disposables.push(harness);
		await harness.prompt("start detached explorer");
		await waitForCondition(() => existsSync(startedFile), 4_000);
		writeFileSync(finishGate, "done", "utf8");
		const settledDuration = (): string | undefined => {
			const line = harness
				.screen()
				.text()
				.split("\n")
				.find((row) => row.includes("Done") && row.includes("Ctrl+O"));
			if (!line) return undefined;
			return line.match(/\d+ms|\d+(?:\.\d+)?s|\d+m(?: \d+s)?/gu)?.at(-1);
		};
		let frozen = "";
		await waitForCondition(() => {
			harness.flushFrame(true);
			const text = harness.screen().text();
			const duration = settledDuration();
			if (!duration || text.includes("[Stop]")) return false;
			frozen = duration;
			return true;
		}, 5_000);
		await new Promise<void>((resolve) => setTimeout(resolve, 1_500));
		harness.flushFrame(true);
		expect(settledDuration()).toBe(frozen);
		expect(harness.screen().text()).not.toContain("[Stop]");
	});
});
