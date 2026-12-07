import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	setSubagentDiscoveryRoots,
	setSubagentProcessLauncher,
	SUBAGENT_NOTIFICATION_CUSTOM_TYPE,
	type SubagentSpawnRequest,
} from "../src/features/subagent/index.ts";
import { stopAllAnimations } from "../src/shared/animation-scheduler.ts";
import {
	contentText,
	createInteractiveHarness,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	waitForCondition,
	type InteractiveHarness,
} from "./harness/index.ts";

const TEST_MODELS = [
	{ id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", reasoning: true },
	{ id: "gemini-4-neon", name: "Gemini 4 Neon", reasoning: true },
];

function createLifecycleChildScript(dir: string): string {
	const scriptPath = join(dir, "mock-bg-lifecycle-child.mjs");
	const code = `
import { existsSync, writeFileSync } from "node:fs";

const mode = process.env.BG_CHILD_MODE || "gated";
const slot = process.env.BG_CHILD_SLOT || "1";
const finishGate = process.env.BG_FINISH_GATE_FILE;
const startedFile = process.env.BG_STARTED_FILE;
const sigFile = process.env.BG_SIGNAL_FILE;

if (mode === "hang-sigterm") {
	process.on("SIGTERM", () => {
		if (sigFile) writeFileSync(sigFile, "SIGTERM", "utf8");
		process.exit(143);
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

emit({
	type: "tool_execution_start",
	toolCallId: "lc-tc-" + slot,
	toolName: "read",
	args: { path: "src/lifecycle-" + slot + ".ts" },
});

if (mode === "hang-sigterm") {
	setInterval(() => {}, 1000);
} else {
	const timer = setInterval(() => {
		if (finishGate && existsSync(finishGate)) {
			clearInterval(timer);
			emit({
				type: "tool_execution_end",
				toolCallId: "lc-tc-" + slot,
				toolName: "read",
				isError: false,
			});
			emit({
				type: "message_end",
				message: {
					role: "assistant",
					model: "gemini-4-hydrogen",
					stopReason: "stop",
					content: [{ type: "text", text: "Lifecycle result for slot " + slot }],
					usage: usage(260, 90, 0.002),
				},
			});
			emit({ type: "turn_end" });
		}
	}, 10);
}
`;
	writeFileSync(scriptPath, code, "utf8");
	return scriptPath;
}

function extractSubagentNotifications(harness: InteractiveHarness): Array<{
	readonly content: string;
	readonly display: boolean;
}> {
	return harness.session.messages
		.filter(
			(m): m is Extract<(typeof harness.session.messages)[number], { role: "custom" }> =>
				m.role === "custom" && m.customType === SUBAGENT_NOTIFICATION_CUSTOM_TYPE,
		)
		.map((m) => ({
			content: typeof m.content === "string" ? m.content : contentText(m.content),
			display: Boolean(m.display),
		}));
}

describe("Subagent background lifecycle across /reload, session boundaries, and compaction (#70)", () => {
	const disposables: InteractiveHarness[] = [];
	const tempDirs: string[] = [];

	function allocateTempDir(prefix: string): string {
		const dir = mkdtempSync(join(tmpdir(), prefix));
		tempDirs.push(dir);
		return dir;
	}

	beforeEach(() => {
		delete process.env.PI_UI_SUBAGENT_DEPTH;
		setSubagentDiscoveryRoots({ userClaudeAgentsDir: null, userPiAgentsDir: null });
	});

	afterEach(async () => {
		stopAllAnimations();
		setSubagentDiscoveryRoots(undefined);
		setSubagentProcessLauncher(undefined);
		delete process.env.PI_UI_SUBAGENT_DEPTH;
		while (disposables.length > 0) {
			await disposables.pop()!.dispose();
		}
		stopAllAnimations();
		while (tempDirs.length > 0) {
			rmSync(tempDirs.pop()!, { recursive: true, force: true });
		}
	});

	it("preserves single, batch, and auto-detached background runs across /reload, reports them in list/status, dispatches post-reload wakeups, and updates rebuilt cards", async () => {
		const dir = allocateTempDir("pi-bg-reload-survive-");
		const scriptPath = createLifecycleChildScript(dir);
		const finishGates = [
			join(dir, "finish-single.flag"),
			join(dir, "finish-batch.flag"),
			join(dir, "finish-auto.flag"),
		];
		const startedFiles: string[] = [];
		const spawnedProcs: ChildProcess[] = [];

		setSubagentProcessLauncher({
			autoDetachMs: 120,
			spawn(request: SubagentSpawnRequest) {
				const idx = spawnedProcs.length + 1;
				/* Spawn 1 = single bg, Spawns 2..3 = batch bg, Spawn 4 = auto-detached sync */
				const gateIndex = idx === 1 ? 0 : idx <= 3 ? 1 : 2;
				const startedFile = join(dir, `started-${idx}.json`);
				startedFiles.push(startedFile);
				const proc = spawn(process.execPath, [scriptPath, ...request.args], {
					cwd: request.cwd,
					env: {
						...request.env,
						BG_CHILD_MODE: "gated",
						BG_CHILD_SLOT: String(idx),
						BG_FINISH_GATE_FILE: finishGates[gateIndex]!,
						BG_STARTED_FILE: startedFile,
					},
					stdio: ["ignore", "pipe", "pipe"],
				});
				spawnedProcs.push(proc);
				return proc;
			},
		});

		let singleRunId = "";
		let batchRunId = "";
		let autoRunId = "";

		const harness = await createInteractiveHarness({
			cwd: dir,
			models: TEST_MODELS,
			width: 112,
			height: 36,
			responses: [
				/* Turn 1: launch explicit single + explicit 2-task batch in background */
				fauxAssistantMessage([
					fauxToolCall("subagent", {
						task: "Survive reload single",
						agent: "explorer",
						run_in_background: true,
					}),
					fauxToolCall("subagent", {
						run_in_background: true,
						tasks: [
							{ task: "Survive reload batch A", agent: "explorer" },
							{ task: "Survive reload batch B", agent: "explorer" },
						],
					}),
				]),
				fauxAssistantMessage([fauxText("Launched explicit single and batch background runs.")]),
				/* Turn 2: launch synchronous task that auto-detaches after 120ms */
				fauxAssistantMessage([
					fauxToolCall("subagent", {
						task: "Survive reload auto-detach",
						agent: "explorer",
						run_in_background: false,
					}),
				]),
				fauxAssistantMessage([fauxText("Synchronous run promoted to background.")]),
				/* Turn 3 (after /reload): inspect list & single status */
				() =>
					fauxAssistantMessage([
						fauxToolCall("subagent", { action: "list" }),
						fauxToolCall("subagent", { action: "status", runId: singleRunId }),
					]),
				fauxAssistantMessage([fauxText("Verified surviving background runs after reload.")]),
				/* Follow-up wakeup turns after all 3 surviving runs complete */
				fauxAssistantMessage([fauxText("Handled post-reload wakeup 1.")]),
				fauxAssistantMessage([fauxText("Handled post-reload wakeup 2.")]),
				fauxAssistantMessage([fauxText("Handled post-reload wakeup 3.")]),
			],
		});
		disposables.push(harness);

		await harness.prompt("launch single and batch background runs");
		await waitForCondition(
			() => startedFiles.length === 3 && startedFiles.every((f) => existsSync(f)),
			4_000,
		);

		await harness.prompt("launch auto-detaching foreground run");
		await waitForCondition(
			() => startedFiles.length === 4 && existsSync(startedFiles[3]!),
			4_000,
		);

		const launchResults = harness.session.messages.filter((m) => m.role === "toolResult");
		singleRunId = (launchResults[0]?.details as { runId?: string } | undefined)?.runId ?? "";
		batchRunId = (launchResults[1]?.details as { runId?: string } | undefined)?.runId ?? "";
		autoRunId = (launchResults[2]?.details as { runId?: string } | undefined)?.runId ?? "";
		expect(singleRunId).toMatch(/^bg-/u);
		expect(batchRunId).toMatch(/^bg-/u);
		expect(autoRunId).toMatch(/^bg-/u);

		/* Trigger real /reload while all 4 child processes across the 3 runs are running */
		await harness.reload();

		expect(spawnedProcs).toHaveLength(4);
		expect(spawnedProcs.every((p) => p.exitCode === null && p.signalCode === null)).toBe(true);

		/* Post-reload list & status see all 3 surviving background runs as running */
		await harness.prompt("inspect surviving background runs after reload");
		const postReloadToolResults = harness.session.messages
			.filter((m) => m.role === "toolResult")
			.slice(-2);
		const listText = contentText(postReloadToolResults[0]!.content);
		const statusText = contentText(postReloadToolResults[1]!.content);
		expect(listText).toContain(singleRunId);
		expect(listText).toContain(batchRunId);
		expect(listText).toContain(autoRunId);
		expect(statusText).toContain(singleRunId);
		expect(statusText).toContain("status: `running`");

		/* Release all 3 runs after /reload and verify wakeups dispatch through the reloaded ExtensionAPI */
		for (const gate of finishGates) {
			writeFileSync(gate, "done", "utf8");
		}
		await waitForCondition(
			() =>
				!harness.session.isStreaming &&
				extractSubagentNotifications(harness).length === 3 &&
				harness.session.messages.some(
					(m) =>
						m.role === "assistant" &&
						contentText(m.content).includes("Handled post-reload wakeup"),
				),
			6_000,
		);

		const notifications = extractSubagentNotifications(harness);
		expect(notifications).toHaveLength(3);
		expect(notifications.every((n) => n.display)).toBe(true);
		const joinedNotifs = notifications.map((n) => n.content).join("\n");
		expect(joinedNotifs).toContain("Lifecycle result for slot 1");
		expect(joinedNotifs).toContain("Lifecycle result for slot 2");
		expect(joinedNotifs).toContain("Lifecycle result for slot 4");

		/* Rebuilt transcript cards updated to settled state without active [Stop] controls */
		await waitForCondition(() => {
			harness.flushFrame(true);
			return !harness.screen().text().includes("[Stop]");
		}, 4_000);
	});

	it("buffers a background Subagent wakeup that settles during the async /reload gap and delivers it once the reloaded session starts", async () => {
		const dir = allocateTempDir("pi-bg-mid-reload-");
		const scriptPath = createLifecycleChildScript(dir);
		const finishGate = join(dir, "finish-mid-reload.flag");
		const startedFile = join(dir, "started-mid-reload.json");
		let outputPath = "";

		setSubagentProcessLauncher({
			spawn(request: SubagentSpawnRequest) {
				return spawn(process.execPath, [scriptPath, ...request.args], {
					cwd: request.cwd,
					env: {
						...request.env,
						BG_CHILD_MODE: "gated",
						BG_CHILD_SLOT: "mid",
						BG_FINISH_GATE_FILE: finishGate,
						BG_STARTED_FILE: startedFile,
					},
					stdio: ["ignore", "pipe", "pipe"],
				});
			},
		});

		let midReloadSettledBeforeSessionStart = false;
		let reloadSessionStartObserved = false;
		let settledObservedBeforeReloadStart = false;
		const harness = await createInteractiveHarness({
			cwd: dir,
			models: TEST_MODELS,
			extensionFactories: [
				(pi) => {
					pi.on("session_shutdown", async (event) => {
						if (event.reason !== "reload" || !outputPath) {
							return;
						}
						/* Release child inside the reload shutdown window after pi-ui suspended the registry */
						writeFileSync(finishGate, "done", "utf8");
						await waitForCondition(
							() =>
								existsSync(outputPath) &&
								readFileSync(outputPath, "utf8").includes("- Status: completed"),
							4_000,
						);
						/* Allow the microtask settlement callback to enqueue the wakeup before reload resumes */
						await new Promise((r) => setTimeout(r, 25));
						midReloadSettledBeforeSessionStart = true;
					});
					pi.on("session_start", (event) => {
						if (event.reason === "reload") {
							reloadSessionStartObserved = true;
							settledObservedBeforeReloadStart = midReloadSettledBeforeSessionStart;
						}
					});
				},
			],
			responses: [
				fauxAssistantMessage([
					fauxToolCall("subagent", {
						task: "Finish mid-reload",
						agent: "explorer",
						run_in_background: true,
					}),
				]),
				fauxAssistantMessage([fauxText("Mid-reload run launched.")]),
				fauxAssistantMessage([fauxText("Processed buffered mid-reload wakeup cleanly.")]),
			],
		});
		disposables.push(harness);

		await harness.prompt("launch mid-reload background run");
		await waitForCondition(() => existsSync(startedFile), 4_000);
		const launchDetails = harness.session.messages.find((m) => m.role === "toolResult")
			?.details as { outputPath?: string } | undefined;
		outputPath = launchDetails?.outputPath ?? "";
		expect(outputPath).not.toBe("");

		await harness.reload();
		await waitForCondition(() => reloadSessionStartObserved, 4_000);
		expect(settledObservedBeforeReloadStart).toBe(true);

		await waitForCondition(
			() =>
				!harness.session.isStreaming &&
				harness.session.messages.some(
					(m) =>
						m.role === "assistant" &&
						contentText(m.content).includes("Processed buffered mid-reload wakeup cleanly."),
				),
			5_000,
		);

		const notifications = extractSubagentNotifications(harness);
		expect(notifications).toHaveLength(1);
		expect(notifications[0]?.content).toContain("Lifecycle result for slot mid");
	});

	it("stops a surviving background Subagent via [Stop] after /reload and records triggerTurn: false through the reloaded ExtensionAPI", async () => {
		const dir = allocateTempDir("pi-bg-post-reload-stop-");
		const scriptPath = createLifecycleChildScript(dir);
		const startedFile = join(dir, "started-stop.json");
		const sigFile = join(dir, "sig-stop.txt");
		let spawnedProc: ChildProcess | undefined;

		setSubagentProcessLauncher({
			killEscalationMs: 80,
			spawn(request: SubagentSpawnRequest) {
				spawnedProc = spawn(process.execPath, [scriptPath, ...request.args], {
					cwd: request.cwd,
					env: {
						...request.env,
						BG_CHILD_MODE: "hang-sigterm",
						BG_CHILD_SLOT: "stop",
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
			width: 112,
			height: 34,
			responses: [
				fauxAssistantMessage([
					fauxToolCall("subagent", {
						task: "Long task stopped after reload",
						agent: "explorer",
						run_in_background: true,
					}),
				]),
				fauxAssistantMessage([fauxText("Long background task running.")]),
			],
		});
		disposables.push(harness);

		await harness.prompt("launch stoppable task before reload");
		await waitForCondition(() => existsSync(startedFile), 4_000);
		const launchDetails = harness.session.messages.find((m) => m.role === "toolResult")
			?.details as { runId?: string; outputPath?: string } | undefined;

		await harness.reload();
		expect(spawnedProc?.exitCode).toBeNull();

		await waitForCondition(() => {
			harness.flushFrame(true);
			return harness.screen().findText("[Stop]") !== undefined;
		}, 4_000);

		const callsBeforeStop = harness.calls.length;
		const stopPos = harness.screen().findText("[Stop]")!;
		await harness.mouseClick(stopPos.col + 2, stopPos.row, "left");

		await waitForCondition(
			() => existsSync(sigFile) && spawnedProc?.exitCode !== null,
			4_000,
		);
		await new Promise((r) => setTimeout(r, 80));

		/* User [Stop] recorded triggerTurn: false without triggering an unsolicited LLM turn */
		expect(harness.calls.length).toBe(callsBeforeStop);
		const notifications = extractSubagentNotifications(harness);
		expect(notifications).toHaveLength(1);
		expect(notifications[0]?.display).toBe(false);
		expect(notifications[0]?.content).toContain(launchDetails!.runId!);
		expect(notifications[0]?.content).toContain("stopped by the user");
		expect(readFileSync(launchDetails!.outputPath!, "utf8")).toContain("- Status: aborted");
	});

	it("writes terminal aborted status to outputPath when active background runs are torn down by newSession() or quit (dispose)", async () => {
		const dir = allocateTempDir("pi-bg-boundary-flush-");
		const scriptPath = createLifecycleChildScript(dir);
		const startedFiles: string[] = [];
		const sigFiles: string[] = [];
		const procs: ChildProcess[] = [];

		setSubagentProcessLauncher({
			killEscalationMs: 80,
			spawn(request: SubagentSpawnRequest) {
				const idx = procs.length + 1;
				const startedFile = join(dir, `boundary-started-${idx}.json`);
				const sigFile = join(dir, `boundary-sig-${idx}.txt`);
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
				procs.push(proc);
				return proc;
			},
		});

		const harness = await createInteractiveHarness({
			cwd: dir,
			models: TEST_MODELS,
			responses: [
				fauxAssistantMessage([
					fauxToolCall("subagent", {
						task: "Run torn down by newSession",
						run_in_background: true,
					}),
				]),
				fauxAssistantMessage([fauxText("Run 1 running.")]),
			],
		});
		disposables.push(harness);

		await harness.prompt("launch run 1");
		await waitForCondition(() => existsSync(startedFiles[0]!), 4_000);
		const outputPath1 = (
			harness.session.messages.find((m) => m.role === "toolResult")?.details as
				| { outputPath?: string }
				| undefined
		)?.outputPath!;
		expect(readFileSync(outputPath1, "utf8")).toContain("- Status: running");

		const switchRes = await harness.runtimeHost.newSession();
		expect(switchRes.cancelled).toBe(false);
		await waitForCondition(
			() => existsSync(sigFiles[0]!) && procs[0]?.exitCode !== null,
			4_000,
		);
		const flushed1 = readFileSync(outputPath1, "utf8");
		expect(flushed1).toContain("- Status: aborted");
		expect(flushed1).toContain("session ended");
		expect(flushed1).not.toContain("- [running]");

		/* Launch a second run in the new session, then verify quit (dispose) flushes terminal outputPath too */
		harness.appendResponses([
			fauxAssistantMessage([
				fauxToolCall("subagent", {
					task: "Run torn down by quit",
					run_in_background: true,
				}),
			]),
			fauxAssistantMessage([fauxText("Run 2 running.")]),
		]);
		await harness.prompt("launch run 2");
		await waitForCondition(() => existsSync(startedFiles[1]!), 4_000);
		const outputPath2 = (
			harness.session.messages.find((m) => m.role === "toolResult")?.details as
				| { outputPath?: string }
				| undefined
		)?.outputPath!;
		expect(readFileSync(outputPath2, "utf8")).toContain("- Status: running");

		const idx = disposables.indexOf(harness);
		if (idx !== -1) {
			disposables.splice(idx, 1);
		}
		await harness.dispose();
		await waitForCondition(
			() => existsSync(sigFiles[1]!) && procs[1]?.exitCode !== null,
			4_000,
		);
		const flushed2 = readFileSync(outputPath2, "utf8");
		expect(flushed2).toContain("- Status: aborted");
		expect(flushed2).toContain("session ended");
		expect(flushed2).not.toContain("- [running]");
	});

	it("buffers background wakeups during compaction and flushes them after session_compact handlers complete and compaction state clears", async () => {
		const dir = allocateTempDir("pi-bg-compact-buffer-");
		const scriptPath = createLifecycleChildScript(dir);
		const finishGate = join(dir, "finish-compact.flag");
		const startedFile = join(dir, "started-compact.json");

		setSubagentProcessLauncher({
			spawn(request: SubagentSpawnRequest) {
				return spawn(process.execPath, [scriptPath, ...request.args], {
					cwd: request.cwd,
					env: {
						...request.env,
						BG_CHILD_MODE: "gated",
						BG_CHILD_SLOT: "compact-ok",
						BG_FINISH_GATE_FILE: finishGate,
						BG_STARTED_FILE: startedFile,
					},
					stdio: ["ignore", "pipe", "pipe"],
				});
			},
		});

		const timeline: string[] = [];
		let compactEntered = false;
		let releaseCompaction!: () => void;
		const compactionGate = new Promise<void>((res) => {
			releaseCompaction = res;
		});
		let isCompactingAtWakeupStart: boolean | undefined;

		const harness = await createInteractiveHarness({
			cwd: dir,
			models: TEST_MODELS,
			settings: {
				compaction: { enabled: false, keepRecentTokens: 1, reserveTokens: 1 },
			},
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async (event) => {
						compactEntered = true;
						await compactionGate;
						return {
							compaction: {
								summary: "Deterministic test compaction summary",
								firstKeptEntryId: event.preparation.firstKeptEntryId,
								tokensBefore: event.preparation.tokensBefore,
							},
						};
					});
					pi.on("session_compact", () => {
						timeline.push("downstream_session_compact");
					});
					pi.on("before_agent_start", (event) => {
						if (
							event.messageType === "custom" &&
							event.message.customType === SUBAGENT_NOTIFICATION_CUSTOM_TYPE
						) {
							isCompactingAtWakeupStart = harness.session.isCompacting;
							timeline.push("wakeup_turn_started");
						}
					});
				},
			],
			responses: [
				fauxAssistantMessage([fauxText("Initial conversation context ".repeat(20))]),
				fauxAssistantMessage([
					fauxToolCall("subagent", {
						task: "Settle during compaction",
						agent: "explorer",
						run_in_background: true,
					}),
				]),
				fauxAssistantMessage([fauxText("Background task running while compaction starts.")]),
				fauxAssistantMessage([fauxText("Processed deferred post-compaction wakeup.")]),
			],
		});
		disposables.push(harness);

		await harness.prompt("seed conversation before compaction");
		await harness.prompt("launch background run before compaction");
		await waitForCondition(() => existsSync(startedFile), 4_000);
		const outputPath = (
			harness.session.messages.find((m) => m.role === "toolResult")?.details as
				| { outputPath?: string }
				| undefined
		)?.outputPath!;

		const callsBeforeCompact = harness.calls.length;
		const compactPromise = harness.session.compact();
		await waitForCondition(() => compactEntered, 4_000);
		expect(harness.session.isCompacting).toBe(true);

		/* Settle the background Subagent while compaction is actively running */
		writeFileSync(finishGate, "done", "utf8");
		await waitForCondition(
			() =>
				existsSync(outputPath) &&
				readFileSync(outputPath, "utf8").includes("- Status: completed"),
			4_000,
		);
		await new Promise((r) => setTimeout(r, 60));

		/* No wakeup turn or custom notification was dispatched while compaction was active */
		expect(harness.calls.length).toBe(callsBeforeCompact);
		expect(extractSubagentNotifications(harness)).toHaveLength(0);
		expect(timeline).toEqual([]);

		/* Release compaction: session_compact handlers finish first, then deferred wakeup runs cleanly */
		releaseCompaction();
		await compactPromise;
		await waitForCondition(
			() =>
				!harness.session.isStreaming &&
				harness.session.messages.some(
					(m) =>
						m.role === "assistant" &&
						contentText(m.content).includes("Processed deferred post-compaction wakeup."),
				),
			5_000,
		);

		expect(timeline).toEqual(["downstream_session_compact", "wakeup_turn_started"]);
		expect(isCompactingAtWakeupStart).toBe(false);
		expect(extractSubagentNotifications(harness)).toHaveLength(1);
	});

	it("flushes buffered background wakeups cleanly when compaction fails or is cancelled (session_compact_failed)", async () => {
		const dir = allocateTempDir("pi-bg-compact-failed-");
		const scriptPath = createLifecycleChildScript(dir);
		const finishGate = join(dir, "finish-compact-fail.flag");
		const startedFile = join(dir, "started-compact-fail.json");

		setSubagentProcessLauncher({
			spawn(request: SubagentSpawnRequest) {
				return spawn(process.execPath, [scriptPath, ...request.args], {
					cwd: request.cwd,
					env: {
						...request.env,
						BG_CHILD_MODE: "gated",
						BG_CHILD_SLOT: "compact-fail",
						BG_FINISH_GATE_FILE: finishGate,
						BG_STARTED_FILE: startedFile,
					},
					stdio: ["ignore", "pipe", "pipe"],
				});
			},
		});

		let compactEntered = false;
		let compactFailedObserved = false;
		let releaseCompaction!: () => void;
		const compactionGate = new Promise<void>((res) => {
			releaseCompaction = res;
		});

		const harness = await createInteractiveHarness({
			cwd: dir,
			models: TEST_MODELS,
			settings: {
				compaction: { enabled: false, keepRecentTokens: 1, reserveTokens: 1 },
			},
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async () => {
						compactEntered = true;
						await compactionGate;
						return { cancel: true };
					});
					pi.on("session_compact_failed", () => {
						compactFailedObserved = true;
					});
				},
			],
			responses: [
				fauxAssistantMessage([fauxText("Conversation turn before cancelled compaction ".repeat(15))]),
				fauxAssistantMessage([
					fauxToolCall("subagent", {
						task: "Settle during cancelled compaction",
						agent: "explorer",
						run_in_background: true,
					}),
				]),
				fauxAssistantMessage([fauxText("Background task running before cancelled compaction.")]),
				fauxAssistantMessage([fauxText("Processed wakeup after session_compact_failed.")]),
			],
		});
		disposables.push(harness);

		await harness.prompt("seed conversation before failed compaction");
		await harness.prompt("launch background run before failed compaction");
		await waitForCondition(() => existsSync(startedFile), 4_000);
		const outputPath = (
			harness.session.messages.find((m) => m.role === "toolResult")?.details as
				| { outputPath?: string }
				| undefined
		)?.outputPath!;

		const callsBeforeCompact = harness.calls.length;
		const compactErrorPromise = harness.session.compact().then(
			() => undefined,
			(err: unknown) => err,
		);
		await waitForCondition(() => compactEntered, 4_000);

		writeFileSync(finishGate, "done", "utf8");
		await waitForCondition(
			() =>
				existsSync(outputPath) &&
				readFileSync(outputPath, "utf8").includes("- Status: completed"),
			4_000,
		);
		await new Promise((r) => setTimeout(r, 60));
		expect(harness.calls.length).toBe(callsBeforeCompact);
		expect(extractSubagentNotifications(harness)).toHaveLength(0);

		releaseCompaction();
		const compactErr = await compactErrorPromise;
		expect(compactErr).toBeInstanceOf(Error);
		expect(compactFailedObserved).toBe(true);

		await waitForCondition(
			() =>
				!harness.session.isStreaming &&
				harness.session.messages.some(
					(m) =>
						m.role === "assistant" &&
						contentText(m.content).includes("Processed wakeup after session_compact_failed."),
				),
			5_000,
		);
		expect(extractSubagentNotifications(harness)).toHaveLength(1);
		expect(extractSubagentNotifications(harness)[0]?.content).toContain(
			"Lifecycle result for slot compact-fail",
		);
	});

	it("discards stale-epoch wakeups buffered during compaction when a real session switch occurs before compaction completes", async () => {
		const dir = allocateTempDir("pi-bg-compact-switch-");
		const scriptPath = createLifecycleChildScript(dir);
		const finishGate = join(dir, "finish-compact-switch.flag");
		const startedFile = join(dir, "started-compact-switch.json");

		setSubagentProcessLauncher({
			spawn(request: SubagentSpawnRequest) {
				return spawn(process.execPath, [scriptPath, ...request.args], {
					cwd: request.cwd,
					env: {
						...request.env,
						BG_CHILD_MODE: "gated",
						BG_CHILD_SLOT: "stale-compact",
						BG_FINISH_GATE_FILE: finishGate,
						BG_STARTED_FILE: startedFile,
					},
					stdio: ["ignore", "pipe", "pipe"],
				});
			},
		});

		let compactEntered = false;
		let releaseCompaction!: () => void;
		const compactionGate = new Promise<void>((res) => {
			releaseCompaction = res;
		});

		const harness = await createInteractiveHarness({
			cwd: dir,
			models: TEST_MODELS,
			settings: {
				compaction: { enabled: false, keepRecentTokens: 1, reserveTokens: 1 },
			},
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async () => {
						compactEntered = true;
						await compactionGate;
						return { cancel: true };
					});
				},
			],
			responses: [
				fauxAssistantMessage([fauxText("Context prior to compaction switch ".repeat(15))]),
				fauxAssistantMessage([
					fauxToolCall("subagent", {
						task: "Buffer wakeup then switch session",
						agent: "explorer",
						run_in_background: true,
					}),
				]),
				fauxAssistantMessage([fauxText("Background task running before switch.")]),
			],
		});
		disposables.push(harness);

		await harness.prompt("seed conversation before switch");
		await harness.prompt("launch background run before switch");
		await waitForCondition(() => existsSync(startedFile), 4_000);
		const outputPath = (
			harness.session.messages.find((m) => m.role === "toolResult")?.details as
				| { outputPath?: string }
				| undefined
		)?.outputPath!;

		const compactPromise = harness.session.compact().catch(() => undefined);
		await waitForCondition(() => compactEntered, 4_000);

		writeFileSync(finishGate, "done", "utf8");
		await waitForCondition(
			() =>
				existsSync(outputPath) &&
				readFileSync(outputPath, "utf8").includes("- Status: completed"),
			4_000,
		);
		await new Promise((r) => setTimeout(r, 40));

		/* Switch to a brand-new session while the wakeup is buffered */
		const switchPromise = harness.runtimeHost.newSession();
		releaseCompaction();
		await compactPromise;
		const switchRes = await switchPromise;
		expect(switchRes.cancelled).toBe(false);

		const callsAfterSwitch = harness.calls.length;
		await new Promise((r) => setTimeout(r, 100));
		expect(harness.calls.length).toBe(callsAfterSwitch);
		expect(harness.session.messages).toHaveLength(0);
	});
});
