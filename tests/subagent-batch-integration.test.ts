import { spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	setSubagentDiscoveryRoots,
	setSubagentProcessLauncher,
	type SubagentSpawnRequest,
} from "../src/features/subagent/index.ts";
import {
	contentText,
	createInteractiveHarness,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	waitForCondition,
	type InteractiveHarness,
} from "./harness/index.ts";

function createBatchChildScript(dir: string): string {
	const scriptPath = join(dir, "mock-batch-pi-child.mjs");
	const code = `
import { existsSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const mode = process.env.BATCH_CHILD_MODE || "quick";
const slot = process.env.BATCH_CHILD_SLOT || "0";
const gateFile = process.env.BATCH_GATE_FILE;
const startedFile = process.env.BATCH_STARTED_FILE;
const sigFile = process.env.BATCH_SIGNAL_FILE;

if (startedFile) {
	writeFileSync(startedFile, JSON.stringify({ pid: process.pid, args, cwd: process.cwd() }), "utf8");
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
		toolCallId: "tc-" + slot,
		toolName: "read",
		args: { path: "src/mod-" + slot + ".ts" },
	});
	const timer = setInterval(() => {
		if (gateFile && existsSync(gateFile)) {
			clearInterval(timer);
			emit({
				type: "tool_execution_end",
				toolCallId: "tc-" + slot,
				toolName: "read",
				isError: false,
			});
			emit({
				type: "message_end",
				message: {
					role: "assistant",
					stopReason: "stop",
					content: [{ type: "text", text: "Batch result from slot " + slot }],
					usage: usage(200, 80, 0.002),
				},
			});
			emit({ type: "turn_end" });
			process.exit(0);
		}
	}, 10);
} else if (mode === "max-turns") {
	let turn = 0;
	const pump = () => {
		turn += 1;
		emit({
			type: "message_end",
			message: {
				role: "assistant",
				stopReason: "toolUse",
				content: [{ type: "text", text: "Loop turn " + turn }],
				usage: usage(50, 25, 0.0005),
			},
		});
		emit({ type: "turn_end" });
		if (turn < 30) setTimeout(pump, 10);
	};
	pump();
} else if (mode === "oversized") {
	const big = "BATCH-HEAD-" + "Y".repeat(102_000) + "-BATCH-TAIL";
	emit({
		type: "message_end",
		message: {
			role: "assistant",
			stopReason: "stop",
			content: [{ type: "text", text: big }],
			usage: usage(400, 1500, 0.01),
		},
	});
	process.stdout.write(JSON.stringify({ type: "turn_end" }) + "\\n", () => {
		process.exit(0);
	});
} else if (mode === "fail") {
	process.stderr.write("fatal child failure in slot " + slot + "\\n");
	process.exit(2);
} else if (mode === "hang-sigterm" || mode === "hang-ignore-sigterm") {
	process.on("SIGTERM", () => {
		if (sigFile) writeFileSync(sigFile, "SIGTERM", "utf8");
		if (mode === "hang-sigterm") {
			process.exit(143);
		}
	});
	emit({
		type: "tool_execution_start",
		toolCallId: "hang-" + slot,
		toolName: "bash",
		args: { command: "sleep 120" },
	});
	setInterval(() => {}, 1000);
} else {
	emit({
		type: "message_end",
		message: {
			role: "assistant",
			stopReason: "stop",
			content: [{ type: "text", text: "Quick output " + slot }],
			usage: usage(100, 40, 0.001),
		},
	});
	emit({ type: "turn_end" });
	process.exit(0);
}
`;
	writeFileSync(scriptPath, code, "utf8");
	return scriptPath;
}

const TEST_MODELS = [
	{ id: "gemini-4-neon", name: "Gemini 4 Neon", reasoning: true },
	{ id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", reasoning: false },
	{ id: "grok-carbon-1", name: "Carbon Reviewer", reasoning: true },
];

describe("Subagent parallel batch integration — tasks[], concurrency 4, isolation, and Esc abort (#53)", () => {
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

	it("rejects mixed single+batch payloads and out-of-bounds tasks[] arrays", async () => {
		const harness = await createInteractiveHarness({
			models: TEST_MODELS,
			responses: [
				fauxAssistantMessage([
					fauxToolCall("subagent", {
						task: "ambiguous single",
						tasks: [{ task: "ambiguous batch" }],
					}),
				]),
				fauxAssistantMessage([
					fauxToolCall("subagent", {
						tasks: Array.from({ length: 9 }, (_, i) => ({ task: `Task ${i + 1}` })),
					}),
				]),
				fauxAssistantMessage([fauxText("validation errors observed")]),
			],
		});
		disposables.push(harness);

		await harness.prompt("validate batch bounds");

		const toolResults = harness.session.messages.filter((m) => m.role === "toolResult");
		expect(toolResults).toHaveLength(2);
		expect(toolResults[0]?.isError).toBe(true);
		expect(contentText(toolResults[0]!.content)).toMatch(/tasks/iu);
		expect(toolResults[1]?.isError).toBe(true);
		expect(contentText(toolResults[1]!.content)).toContain("8");
	});

	it("runs up to 4 Subagents concurrently across 6 heterogeneous tasks, streaming live status and expanding on Ctrl+O", async () => {
		const rootDir = mkdtempSync(join(tmpdir(), "pi-batch-concurrency-"));
		tempDirs.push(rootDir);
		const subPkgDir = join(rootDir, "packages", "alpha");
		mkdirSync(subPkgDir, { recursive: true });
		const agentsDir = join(rootDir, ".pi", "agents");
		mkdirSync(agentsDir, { recursive: true });
		writeFileSync(
			join(agentsDir, "reviewer.md"),
			[
				"---",
				"name: reviewer",
				"description: Reviews code quality.",
				"model: carbon",
				"effort: high",
				"tools: Read, Grep",
				"---",
				"Review carefully.",
			].join("\n"),
			"utf8",
		);

		const scriptPath = createBatchChildScript(rootDir);
		const gateWave1 = join(rootDir, "gate-wave-1.flag");
		const gateWave2 = join(rootDir, "gate-wave-2.flag");

		let activeCount = 0;
		let maxConcurrent = 0;
		const spawnedRequests: Array<{ slot: number; args: readonly string[]; cwd: string }> = [];

		setSubagentProcessLauncher({
			spawn(request: SubagentSpawnRequest) {
				const slotIdx = spawnedRequests.length;
				spawnedRequests.push({ slot: slotIdx, args: request.args, cwd: request.cwd });
				activeCount += 1;
				if (activeCount > maxConcurrent) maxConcurrent = activeCount;
				const child = spawn(process.execPath, [scriptPath, ...request.args], {
					cwd: request.cwd,
					env: {
						...request.env,
						BATCH_CHILD_MODE: "gated",
						BATCH_CHILD_SLOT: String(slotIdx + 1),
						BATCH_GATE_FILE: slotIdx < 4 ? gateWave1 : gateWave2,
					},
					stdio: ["ignore", "pipe", "pipe"],
				});
				child.on("close", () => {
					activeCount -= 1;
				});
				return child;
			},
		});

		const harness = await createInteractiveHarness({
			cwd: rootDir,
			projectTrusted: true,
			width: 130,
			height: 60,
			models: TEST_MODELS,
			responses: [
				fauxAssistantMessage([
					fauxToolCall("subagent", {
						tasks: [
							{ task: "Explore alpha", agent: "explorer", model: "hydrogen", cwd: "packages/alpha" },
							{ task: "Implement beta", model: "neon:medium" },
							{ task: "Review gamma", agent: "reviewer" },
							{ task: "Explore delta", agent: "explorer", model: "hydrogen" },
							{ task: "Queued task five", model: "neon:low" },
							{ task: "Queued task six", agent: "reviewer" },
						],
					}),
				]),
				fauxAssistantMessage([fauxText("All six tasks synthesized.")]),
			],
		});
		disposables.push(harness);

		const promptPromise = harness.prompt("fan out six tasks");

		await waitForCondition(() => spawnedRequests.length === 4, 4000);
		await waitForCondition(() => {
			const text = harness.screen().text();
			return (
				text.includes("Parallel (6 tasks)") &&
				text.includes("src/mod-1.ts") &&
				text.includes("Pending")
			);
		}, 4000);

		expect(spawnedRequests).toHaveLength(4);
		expect(maxConcurrent).toBe(4);
		const liveScreen = harness.screen().text();
		expect(liveScreen).toContain("gemini-4-hydrogen");
		expect(liveScreen).toContain("grok-carbon-1");

		writeFileSync(gateWave1, "go", "utf8");
		await waitForCondition(() => spawnedRequests.length === 6, 4000);
		expect(maxConcurrent).toBeLessThanOrEqual(4);
		writeFileSync(gateWave2, "go", "utf8");

		await promptPromise;
		await harness.flush();

		expect(realpathSync(spawnedRequests[0]!.cwd)).toBe(realpathSync(subPkgDir));
		expect(spawnedRequests[0]!.args).toContain("faux/gemini-4-hydrogen");
		expect(spawnedRequests[1]!.args).toContain("faux/gemini-4-neon");
		expect(spawnedRequests[2]!.args).toContain("faux/grok-carbon-1");
		expect(spawnedRequests[2]!.args).toContain("high");

		const collapsedScreen = harness.screen().text();
		expect(collapsedScreen).toContain("Parallel (6 tasks)");
		expect(collapsedScreen).toContain("Ctrl+O or click to expand");

		await harness.sendInput("\x0f");
		await harness.flush();
		const expandedScreen = harness.screen().text();
		expect(expandedScreen).toContain("Explore alpha");
		expect(expandedScreen).toContain("src/mod-1.ts");
		expect(expandedScreen).toContain("Batch result from slot 1");
		expect(expandedScreen).toContain("Batch result from slot 6");
	});

	it("isolates task failures while enforcing per-task maxTurns, >100k output spill, and usage aggregation", async () => {
		const rootDir = mkdtempSync(join(tmpdir(), "pi-batch-isolation-"));
		tempDirs.push(rootDir);
		const agentsDir = join(rootDir, ".pi", "agents");
		mkdirSync(agentsDir, { recursive: true });
		writeFileSync(
			join(agentsDir, "bounded.md"),
			[
				"---",
				"name: bounded",
				"description: Bounded 2-turn profile.",
				"maxTurns: 2",
				"---",
				"Work within 2 turns.",
			].join("\n"),
			"utf8",
		);

		const scriptPath = createBatchChildScript(rootDir);
		let seq = 0;
		const modes = ["max-turns", "oversized", "fail"] as const;

		setSubagentProcessLauncher({
			spawn(request: SubagentSpawnRequest) {
				const idx = seq++;
				return spawn(process.execPath, [scriptPath, ...request.args], {
					cwd: request.cwd,
					env: {
						...request.env,
						BATCH_CHILD_MODE: modes[idx] ?? "quick",
						BATCH_CHILD_SLOT: String(idx + 1),
					},
					stdio: ["ignore", "pipe", "pipe"],
				});
			},
		});

		const harness = await createInteractiveHarness({
			cwd: rootDir,
			projectTrusted: true,
			models: TEST_MODELS,
			responses: [
				fauxAssistantMessage([
					fauxToolCall("subagent", {
						tasks: [
							{ task: "Run bounded loop", agent: "bounded" },
							{ task: "Emit >100k report" },
							{ task: "Run failing check" },
							{ task: "Invalid profile slot", agent: "nonexistent-profile" },
						],
					}),
				]),
				fauxAssistantMessage([fauxText("Handled mixed outcomes.")]),
			],
		});
		disposables.push(harness);

		await harness.prompt("run mixed batch");

		const toolResult = harness.session.messages.find((m) => m.role === "toolResult");
		expect(toolResult).toBeDefined();
		const text = contentText(toolResult!.content);

		expect(text).toContain("maximum limit of 2 turns");
		expect(text).toContain("Loop turn 2");

		expect(text).toContain("<persisted-output>");
		const pathMatch = /Full output saved to:\s*(\S+)/u.exec(text);
		expect(pathMatch?.[1]).toBeTruthy();
		const spilledPath = pathMatch![1]!;
		expect(existsSync(spilledPath)).toBe(true);
		if (process.platform !== "win32") {
			expect(statSync(spilledPath).mode & 0o777).toBe(0o600);
		}
		const spilledBody = readFileSync(spilledPath, "utf8");
		expect(spilledBody.startsWith("BATCH-HEAD-")).toBe(true);
		expect(spilledBody.endsWith("-BATCH-TAIL")).toBe(true);
		rmSync(spilledPath, { force: true });

		expect(text).toContain("exit code 2");
		expect(text).toContain("fatal child failure in slot 3");
		expect(text).toContain("nonexistent-profile");

		const details = (toolResult as { details?: { usage?: { input: number; output: number } } } | undefined)
			?.details;
		expect(details?.usage?.input).toBe(500);
		expect(details?.usage?.output).toBe(1550);
	});

	it("terminates all running child processes via SIGTERM -> SIGKILL on active-turn abort and marks queued tasks aborted", async () => {
		const rootDir = mkdtempSync(join(tmpdir(), "pi-batch-abort-"));
		tempDirs.push(rootDir);
		const scriptPath = createBatchChildScript(rootDir);

		const startedFiles: string[] = [];
		const signalFiles: string[] = [];
		const spawnedPids: number[] = [];
		let spawnSeq = 0;

		setSubagentProcessLauncher({
			killEscalationMs: 120,
			spawn(request: SubagentSpawnRequest) {
				const idx = spawnSeq++;
				const startedFile = join(rootDir, `started-${idx}.json`);
				const sigFile = join(rootDir, `sig-${idx}.txt`);
				startedFiles.push(startedFile);
				signalFiles.push(sigFile);
				const mode = idx === 3 ? "hang-ignore-sigterm" : "hang-sigterm";
				const child = spawn(process.execPath, [scriptPath, ...request.args], {
					cwd: request.cwd,
					env: {
						...request.env,
						BATCH_CHILD_MODE: mode,
						BATCH_CHILD_SLOT: String(idx + 1),
						BATCH_STARTED_FILE: startedFile,
						BATCH_SIGNAL_FILE: sigFile,
					},
					stdio: ["ignore", "pipe", "pipe"],
				});
				if (child.pid) spawnedPids.push(child.pid);
				return child;
			},
		});

		const harness = await createInteractiveHarness({
			cwd: rootDir,
			models: TEST_MODELS,
			responses: [
				fauxAssistantMessage([
					fauxToolCall("subagent", {
						tasks: Array.from({ length: 6 }, (_, i) => ({
							task: `Long task ${i + 1}`,
						})),
					}),
				]),
			],
		});
		disposables.push(harness);

		await harness.typeText("start long batch");
		await harness.pressKey("\r");

		await waitForCondition(
			() => startedFiles.length === 4 && startedFiles.every((f) => existsSync(f)),
			4000,
		);
		expect(spawnSeq).toBe(4);

		await harness.pressKey("\x03");
		await waitForCondition(() => !harness.session.isStreaming, 4000);
		await harness.flush();

		await waitForCondition(() => signalFiles.every((f) => existsSync(f)), 3000);
		for (const sigFile of signalFiles) {
			expect(readFileSync(sigFile, "utf8")).toBe("SIGTERM");
		}
		await waitForCondition(
			() =>
				spawnedPids.every((pid) => {
					try {
						process.kill(pid, 0);
						return false;
					} catch {
						return true;
					}
				}),
			3000,
		);

		expect(spawnSeq).toBe(4);
		const toolResult = harness.session.messages.find((m) => m.role === "toolResult") as
			| { details?: { status?: string; tasks?: Array<{ status: string }> } }
			| undefined;
		if (toolResult?.details?.tasks) {
			expect(toolResult.details.tasks).toHaveLength(6);
			for (const taskItem of toolResult.details.tasks) {
				expect(taskItem.status).toBe("aborted");
			}
		}
	});

	it("promotes mixed tasks[] batches containing a background: true profile to a single detached runId by default, and overrides to synchronous when run_in_background: false is explicit", async () => {
		const rootDir = mkdtempSync(join(tmpdir(), "pi-batch-bg-profile-"));
		tempDirs.push(rootDir);
		const agentsDir = join(rootDir, ".pi", "agents");
		mkdirSync(agentsDir, { recursive: true });
		writeFileSync(
			join(agentsDir, "deep-reviewer.md"),
			[
				"---",
				"name: deep-reviewer",
				"description: Deep diff reviewer defaulting to background execution.",
				"model: carbon",
				"thinking: high",
				"background: true",
				"---",
				"Review diffs thoroughly.",
			].join("\n"),
			"utf8",
		);

		const scriptPath = createBatchChildScript(rootDir);
		const gate1 = join(rootDir, "gate-bg-batch.flag");
		const startedGated = join(rootDir, "started-gated.json");
		const gateSync = join(rootDir, "gate-sync-batch.flag");
		let spawnCount = 0;
		let reviewerSpawnCount = 0;

		setSubagentProcessLauncher({
			spawn(request: SubagentSpawnRequest) {
				spawnCount += 1;
				const slot = spawnCount;
				const isReviewer = request.args.includes("faux/grok-carbon-1");
				if (isReviewer) {
					reviewerSpawnCount += 1;
					if (reviewerSpawnCount === 1) {
						return spawn(process.execPath, [scriptPath, ...request.args], {
							cwd: request.cwd,
							env: {
								...request.env,
								BATCH_CHILD_MODE: "gated",
								BATCH_CHILD_SLOT: String(slot),
								BATCH_GATE_FILE: gate1,
								BATCH_STARTED_FILE: startedGated,
							},
							stdio: ["ignore", "pipe", "pipe"],
						});
					}
					writeFileSync(gateSync, "go", "utf8");
					return spawn(process.execPath, [scriptPath, ...request.args], {
						cwd: request.cwd,
						env: {
							...request.env,
							BATCH_CHILD_MODE: "gated",
							BATCH_CHILD_SLOT: String(slot),
							BATCH_GATE_FILE: gateSync,
						},
						stdio: ["ignore", "pipe", "pipe"],
					});
				}
				return spawn(process.execPath, [scriptPath, ...request.args], {
					cwd: request.cwd,
					env: {
						...request.env,
						BATCH_CHILD_MODE: "quick",
						BATCH_CHILD_SLOT: String(slot),
					},
					stdio: ["ignore", "pipe", "pipe"],
				});
			},
		});

		const harness = await createInteractiveHarness({
			cwd: rootDir,
			projectTrusted: true,
			models: TEST_MODELS,
			responses: [
				/* Invalid task inside promoted mixed batch fails fast before spawning */
				fauxAssistantMessage([
					fauxToolCall("subagent", {
						tasks: [
							{ task: "Fast explore", agent: "explorer" },
							{ task: "Review missing dir", agent: "deep-reviewer", cwd: "missing-subdir" },
						],
					}),
				]),
				/* Mixed batch with omitted run_in_background -> promoted to detached background */
				fauxAssistantMessage([
					fauxToolCall("subagent", {
						tasks: [
							{ task: "Explore codebase", agent: "explorer", model: "hydrogen" },
							{ task: "Audit spec compliance", agent: "deep-reviewer" },
						],
					}),
				]),
				fauxAssistantMessage([fauxText("Detached mixed batch launched; awaiting wakeup.")]),
				/* Automatic followUp wakeup Turn when mixed batch finishes */
				fauxAssistantMessage([fauxText("Synthesized mixed background batch results.")]),
				/* Explicit run_in_background: false -> runs entire mixed batch synchronously */
				fauxAssistantMessage([
					fauxToolCall("subagent", {
						run_in_background: false,
						tasks: [
							{ task: "Explore sync", agent: "explorer", model: "hydrogen" },
							{ task: "Audit sync", agent: "deep-reviewer" },
						],
					}),
				]),
				fauxAssistantMessage([fauxText("Completed synchronous mixed batch.")]),
			],
		});
		disposables.push(harness);

		const turn1Promise = harness.prompt("run mixed review batch");
		await waitForCondition(() => existsSync(startedGated), 4_000);
		try {
			await waitForCondition(() => !harness.session.isStreaming, 800);
		} finally {
			if (harness.session.isStreaming) {
				writeFileSync(gate1, "abort-red", "utf8");
			}
		}
		await turn1Promise;

		const initialToolResults = harness.session.messages.filter((m) => m.role === "toolResult");
		expect(initialToolResults).toHaveLength(2);
		/* Invalid promoted batch failed synchronously without spawning explorer */
		expect(initialToolResults[0]?.isError).toBe(true);
		expect(spawnCount).toBe(2);

		const bgBatchDetails = initialToolResults[1]?.details as
			| {
					mode?: string;
					status?: string;
					background?: boolean;
					runId?: string;
					outputPath?: string;
			  }
			| undefined;
		expect(bgBatchDetails?.mode).toBe("batch");
		expect(bgBatchDetails?.status).toBe("running");
		expect(bgBatchDetails?.background).toBe(true);
		expect(typeof bgBatchDetails?.runId).toBe("string");
		expect(typeof bgBatchDetails?.outputPath).toBe("string");

		await waitForCondition(() => {
			harness.flushFrame(true);
			const txt = harness.screen().text();
			return (
				txt.includes("Parallel (2 tasks)") &&
				txt.includes("[Background]") &&
				txt.includes("[Stop]")
			);
		}, 4_000);

		/* Release gate -> single automatic followUp wakeup summarizes both tasks */
		const callsBeforeWakeup = harness.calls.length;
		writeFileSync(gate1, "go", "utf8");
		await waitForCondition(
			() =>
				harness.calls.length === callsBeforeWakeup + 1 &&
				!harness.session.isStreaming &&
				harness.session.messages.some(
					(m) =>
						m.role === "assistant" &&
						contentText(m.content).includes("Synthesized mixed background batch results."),
				),
			5_000,
		);

		const wakeupContext = (harness.calls.at(-1)?.messages ?? [])
			.map((m) => (typeof m.content === "string" ? m.content : contentText(m.content)))
			.join("\n");
		expect(wakeupContext).toContain("Quick output 1");
		expect(wakeupContext).toContain("Batch result from slot 2");

		/* Explicit run_in_background: false runs the entire mixed batch synchronously */
		const callsBeforeSync = harness.calls.length;
		await harness.prompt("run mixed batch synchronously");
		expect(harness.calls.length).toBe(callsBeforeSync + 2);

		const finalToolResult = harness.session.messages
			.filter((m) => m.role === "toolResult")
			.at(-1);
		const syncBatchDetails = finalToolResult?.details as
			| {
					mode?: string;
					status?: string;
					background?: boolean;
					runId?: string;
					outputPath?: string;
			  }
			| undefined;
		expect(syncBatchDetails?.mode).toBe("batch");
		expect(syncBatchDetails?.status).toBe("completed");
		expect(syncBatchDetails?.background).toBeUndefined();
		expect(syncBatchDetails?.runId).toBeUndefined();
		expect(syncBatchDetails?.outputPath).toBeUndefined();
		const syncReport = contentText(finalToolResult!.content);
		expect(syncReport).toContain("Quick output 3");
		expect(syncReport).toContain("Batch result from slot 4");
	});
});
