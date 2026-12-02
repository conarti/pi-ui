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
import { stopAllAnimations } from "../src/shared/animation-scheduler.ts";
import {
	getPiUiConfigPath,
	loadPiUiUserConfig,
	updatePiUiUserConfig,
} from "../src/shared/pi-ui-config.ts";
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
	{ id: "gemini-4-neon", name: "Gemini 4 Neon", reasoning: true },
	{ id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", reasoning: false },
];

function createAutoDetachChildScript(dir: string): string {
	const scriptPath = join(dir, "mock-auto-detach-child.mjs");
	const code = `
import { existsSync, writeFileSync } from "node:fs";

const mode = process.env.AD_MODE || "fast";
const slot = process.env.AD_SLOT || "1";
const stepGate = process.env.AD_STEP_GATE;
const finishGate = process.env.AD_FINISH_GATE;
const startedFile = process.env.AD_STARTED_FILE;
const sigFile = process.env.AD_SIGNAL_FILE;
const delayMs = Number(process.env.AD_DELAY_MS || "15");

process.on("SIGTERM", () => {
	if (sigFile) writeFileSync(sigFile, "SIGTERM", "utf8");
	process.exit(143);
});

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

if (mode === "fast") {
	emit({
		type: "tool_execution_start",
		toolCallId: "fast-tc-" + slot,
		toolName: "read",
		args: { path: "src/fast-" + slot + ".ts" },
	});
	setTimeout(() => {
		emit({
			type: "tool_execution_end",
			toolCallId: "fast-tc-" + slot,
			toolName: "read",
			isError: false,
		});
		emit({
			type: "message_end",
			message: {
				role: "assistant",
				model: "gemini-4-hydrogen",
				stopReason: "stop",
				content: [{ type: "text", text: "Fast finding for slot " + slot }],
				usage: usage(120, 40, 0.001),
			},
		});
		emit({ type: "turn_end" });
	}, delayMs);
} else if (mode === "gated" || mode === "gated-huge") {
	emit({
		type: "tool_execution_start",
		toolCallId: "ad-tc-1-" + slot,
		toolName: "read",
		args: { path: "src/fg-before-detach-" + slot + ".ts" },
	});
	let stepAdvanced = false;
	const timer = setInterval(() => {
		if (!stepAdvanced && stepGate && existsSync(stepGate)) {
			stepAdvanced = true;
			emit({
				type: "tool_execution_end",
				toolCallId: "ad-tc-1-" + slot,
				toolName: "read",
				isError: false,
			});
			emit({
				type: "tool_execution_start",
				toolCallId: "ad-tc-2-" + slot,
				toolName: "grep",
				args: { pattern: "postDetachStep" + slot, path: "src/" },
			});
		}
		if (finishGate && existsSync(finishGate)) {
			clearInterval(timer);
			emit({
				type: "tool_execution_end",
				toolCallId: (stepAdvanced ? "ad-tc-2-" : "ad-tc-1-") + slot,
				toolName: stepAdvanced ? "grep" : "read",
				isError: false,
			});
			const body =
				mode === "gated-huge"
					? "DETACH-HEAD-" + slot + "-" + "X".repeat(104_000) + "-DETACH-TAIL-" + slot
					: "Detached completion for slot " + slot;
			emit({
				type: "message_end",
				message: {
					role: "assistant",
					model: "gemini-4-hydrogen",
					stopReason: "stop",
					content: [{ type: "text", text: body }],
					usage: usage(300, 120, 0.003),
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

async function flushUi(harness: InteractiveHarness): Promise<void> {
	await new Promise<void>((resolve) => setTimeout(resolve, 25));
	await harness.flush();
	harness.flushFrame(true);
}

describe("Subagent soft-deadline auto-detach integration & Command Palette (#62)", () => {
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

	it("cycles Subagent Auto-detach through 120s -> 60s -> 300s -> Off -> 120s in Command Palette and persists to pi-ui.json", async () => {
		const agentDir = allocateTempDir("pi-auto-detach-palette-");
		const harness = await createInteractiveHarness({
			agentDir,
			width: 112,
			height: 34,
		});
		disposables.push(harness);
		await flushUi(harness);

		expect(loadPiUiUserConfig().subagentAutoDetachSec).toBe(120);

		const openAndTriggerAutoDetach = async (expectedCurrentLabel: string): Promise<void> => {
			await harness.pressKey("\x0b");
			await waitForCondition(() => harness.screen().text().includes("Command Palette"));
			await harness.typeText("Subagent Auto-detach");
			await flushUi(harness);
			expect(harness.screen().text()).toContain(expectedCurrentLabel);
			await harness.pressKey("\r");
			await flushUi(harness);
		};

		/* 120s -> 60s */
		await openAndTriggerAutoDetach("Subagent Auto-detach: 120s (cycle)");
		expect(loadPiUiUserConfig().subagentAutoDetachSec).toBe(60);
		expect(JSON.parse(readFileSync(getPiUiConfigPath(), "utf8"))).toMatchObject({
			subagentAutoDetachSec: 60,
		});

		/* 60s -> 300s */
		await openAndTriggerAutoDetach("Subagent Auto-detach: 60s (cycle)");
		expect(loadPiUiUserConfig().subagentAutoDetachSec).toBe(300);
		expect(JSON.parse(readFileSync(getPiUiConfigPath(), "utf8"))).toMatchObject({
			subagentAutoDetachSec: 300,
		});

		/* 300s -> Off (0) */
		await openAndTriggerAutoDetach("Subagent Auto-detach: 300s (cycle)");
		expect(loadPiUiUserConfig().subagentAutoDetachSec).toBe(0);
		expect(JSON.parse(readFileSync(getPiUiConfigPath(), "utf8"))).toMatchObject({
			subagentAutoDetachSec: 0,
		});

		/* Off -> 120s */
		await openAndTriggerAutoDetach("Subagent Auto-detach: Off (cycle)");
		expect(loadPiUiUserConfig().subagentAutoDetachSec).toBe(120);
		expect(JSON.parse(readFileSync(getPiUiConfigPath(), "utf8"))).toMatchObject({
			subagentAutoDetachSec: 120,
		});

		/* Custom manual integer in pi-ui.json displays accurately and wraps to 120s on cycle */
		writeFileSync(
			getPiUiConfigPath(),
			`${JSON.stringify({ subagentAutoDetachSec: 45 }, null, 2)}\n`,
			"utf8",
		);
		await new Promise<void>((resolve) => setTimeout(resolve, 60));
		expect(loadPiUiUserConfig().subagentAutoDetachSec).toBe(45);
		await openAndTriggerAutoDetach("Subagent Auto-detach: 45s (cycle)");
		expect(loadPiUiUserConfig().subagentAutoDetachSec).toBe(120);
	});

	it("returns normal synchronous output without background registration or outputPath when single and tasks[] calls finish before the soft-deadline", async () => {
		const dir = allocateTempDir("pi-auto-detach-fast-");
		const agentDir = allocateTempDir("pi-auto-detach-fast-agent-");
		const scriptPath = createAutoDetachChildScript(dir);
		let slotCounter = 0;

		setSubagentProcessLauncher({
			autoDetachMs: 350,
			spawn(request: SubagentSpawnRequest) {
				slotCounter += 1;
				return spawn(process.execPath, [scriptPath, ...request.args], {
					cwd: request.cwd,
					env: {
						...request.env,
						AD_MODE: "fast",
						AD_SLOT: String(slotCounter),
						AD_DELAY_MS: "15",
					},
					stdio: ["ignore", "pipe", "pipe"],
				});
			},
		});

		const harness = await createInteractiveHarness({
			cwd: dir,
			agentDir,
			models: TEST_MODELS,
			responses: [
				fauxAssistantMessage([
					fauxToolCall("subagent", {
						task: "Quick single check",
						agent: "explorer",
					}),
				]),
				fauxAssistantMessage([
					fauxToolCall("subagent", {
						tasks: [
							{ task: "Quick batch 1", agent: "explorer" },
							{ task: "Quick batch 2", agent: "explorer" },
						],
					}),
				]),
				fauxAssistantMessage([fauxToolCall("subagent", { action: "list" })]),
				fauxAssistantMessage([fauxText("All fast runs completed synchronously.")]),
			],
		});
		disposables.push(harness);

		await harness.prompt("run fast single and batch");
		const toolResults = harness.session.messages.filter((m) => m.role === "toolResult");
		expect(toolResults).toHaveLength(3);

		const singleDetails = toolResults[0]!.details as Record<string, unknown> | undefined;
		expect(contentText(toolResults[0]!.content)).toContain("Fast finding for slot 1");
		expect(singleDetails?.background).toBeUndefined();
		expect(singleDetails?.runId).toBeUndefined();
		expect(singleDetails?.outputPath).toBeUndefined();

		const batchDetails = toolResults[1]!.details as Record<string, unknown> | undefined;
		expect(contentText(toolResults[1]!.content)).toContain("Fast finding for slot 2");
		expect(contentText(toolResults[1]!.content)).toContain("Fast finding for slot 3");
		expect(batchDetails?.background).toBeUndefined();
		expect(batchDetails?.runId).toBeUndefined();
		expect(batchDetails?.outputPath).toBeUndefined();

		expect(contentText(toolResults[2]!.content)).toContain(
			"No background Subagent runs in the current session.",
		);
	});

	it("auto-detaches synchronous single and tasks[] runs at the soft-deadline without restarting children, promotes cards in place, flushes progress, and delivers a single followUp wakeup", async () => {
		const dir = allocateTempDir("pi-auto-detach-live-");
		const agentDir = allocateTempDir("pi-auto-detach-live-agent-");
		const scriptPath = createAutoDetachChildScript(dir);
		const singleStepGate = join(dir, "single-step.flag");
		const singleFinishGate = join(dir, "single-finish.flag");
		const singleStarted = join(dir, "single-started.json");
		const batchFinishGate = join(dir, "batch-finish.flag");
		let spawnCount = 0;

		setSubagentProcessLauncher({
			autoDetachMs: 120,
			spawn(request: SubagentSpawnRequest) {
				spawnCount += 1;
				const currentSpawn = spawnCount;
				const isSingle = currentSpawn === 1;
				const isBatchFast = currentSpawn === 2;
				return spawn(process.execPath, [scriptPath, ...request.args], {
					cwd: request.cwd,
					env: {
						...request.env,
						AD_MODE: isSingle ? "gated-huge" : isBatchFast ? "fast" : "gated",
						AD_SLOT: String(currentSpawn),
						AD_DELAY_MS: "10",
						...(isSingle
							? {
									AD_STEP_GATE: singleStepGate,
									AD_FINISH_GATE: singleFinishGate,
									AD_STARTED_FILE: singleStarted,
								}
							: isBatchFast
								? {}
								: { AD_FINISH_GATE: batchFinishGate }),
					},
					stdio: ["ignore", "pipe", "pipe"],
				});
			},
		});

		const harness = await createInteractiveHarness({
			cwd: dir,
			agentDir,
			width: 112,
			height: 36,
			models: TEST_MODELS,
			responses: [
				fauxAssistantMessage([
					fauxToolCall("subagent", {
						task: "Long single investigation",
						agent: "explorer",
					}),
				]),
				fauxAssistantMessage([fauxText("Single run auto-detached; awaiting followUp.")]),
				fauxAssistantMessage([fauxText("Processed single followUp wakeup.")]),
				fauxAssistantMessage([
					fauxToolCall("subagent", {
						tasks: [
							{ task: "Fast batch item", agent: "explorer" },
							{ task: "Slow batch item", agent: "explorer" },
						],
					}),
				]),
				fauxAssistantMessage([fauxText("Batch run auto-detached; awaiting followUp.")]),
				fauxAssistantMessage([fauxText("Processed batch followUp wakeup.")]),
			],
		});
		disposables.push(harness);

		/* 1. Single synchronous call exceeds soft-deadline and auto-detaches live without restarting child */
		await harness.prompt("start long single");
		expect(harness.session.isStreaming).toBe(false);
		expect(spawnCount).toBe(1);
		expect(existsSync(singleStarted)).toBe(true);
		const initialPid = (JSON.parse(readFileSync(singleStarted, "utf8")) as { pid: number }).pid;

		const singleToolResult = harness.session.messages.find((m) => m.role === "toolResult")!;
		const singleResultText = contentText(singleToolResult.content);
		expect(singleResultText).toContain("120s");
		expect(singleResultText).toContain("status: running");
		expect(singleResultText).toContain("followUp");

		const singleDetails = singleToolResult.details as {
			runId?: string;
			status?: string;
			background?: boolean;
			outputPath?: string;
		};
		expect(singleDetails.background).toBe(true);
		expect(singleDetails.status).toBe("running");
		expect(typeof singleDetails.runId).toBe("string");
		expect(typeof singleDetails.outputPath).toBe("string");
		/* Prior foreground progress is already flushed to outputPath at handoff */
		await waitForCondition(
			() => readFileSync(singleDetails.outputPath!, "utf8").includes("fg-before-detach-1.ts"),
			2_000,
		);

		/* Transcript card transitioned in place with [Background] and [Stop] and zero duplicate cards */
		harness.flushFrame(true);
		const promotedSingleScreen = harness.screen().text();
		expect(promotedSingleScreen).toContain("[Background]");
		expect(promotedSingleScreen).toContain("[Stop]");
		expect(promotedSingleScreen.split("Subagent · explorer").length - 1).toBe(1);

		/* Post-handoff step streams to live card and outputPath on the same child PID */
		writeFileSync(singleStepGate, "ok", "utf8");
		await waitForCondition(() => {
			harness.flushFrame(true);
			return (
				harness.screen().text().includes("postDetachStep1") &&
				readFileSync(singleDetails.outputPath!, "utf8").includes("postDetachStep1")
			);
		}, 3_000);
		expect(spawnCount).toBe(1);
		expect((JSON.parse(readFileSync(singleStarted, "utf8")) as { pid: number }).pid).toBe(
			initialPid,
		);

		/* Natural >100k completion writes full output to background outputPath and delivers single followUp */
		const callsBeforeSingleWakeup = harness.calls.length;
		writeFileSync(singleFinishGate, "done", "utf8");
		await waitForCondition(
			() =>
				harness.calls.length === callsBeforeSingleWakeup + 1 &&
				!harness.session.isStreaming &&
				harness.session.messages.some(
					(m) =>
						m.role === "assistant" &&
						contentText(m.content).includes("Processed single followUp wakeup."),
				),
			5_000,
		);
		expect(readFileSync(singleDetails.outputPath!, "utf8")).toContain("-DETACH-TAIL-1");
		const wakeupsAfterSingle = harness.session.messages.filter(
			(m): m is typeof m & { role: "custom"; customType: string; content: string } =>
				(m as { role: string; customType?: string }).role === "custom" &&
				(m as { customType?: string }).customType === SUBAGENT_NOTIFICATION_CUSTOM_TYPE,
		);
		expect(wakeupsAfterSingle).toHaveLength(1);
		expect(wakeupsAfterSingle[0]!.content).toContain(singleDetails.outputPath!);
		expect(wakeupsAfterSingle[0]!.content).toContain("<persisted-output>");

		/* 2. Synchronous tasks[] batch exceeding soft-deadline auto-detaches live as one runId without restarting */
		await harness.prompt("start long batch");
		expect(harness.session.isStreaming).toBe(false);
		expect(spawnCount).toBe(3);

		const allToolResults = harness.session.messages.filter((m) => m.role === "toolResult");
		const batchToolResult = allToolResults[1]!;
		const batchResultText = contentText(batchToolResult.content);
		expect(batchResultText).toContain("parallel batch (2 tasks)");
		expect(batchResultText).toContain("120s");
		expect(batchResultText).toContain("status: running");

		const batchDetails = batchToolResult.details as {
			runId?: string;
			status?: string;
			background?: boolean;
			outputPath?: string;
		};
		expect(batchDetails.background).toBe(true);
		expect(batchDetails.status).toBe("running");
		await waitForCondition(() => {
			const doc = readFileSync(batchDetails.outputPath!, "utf8");
			return doc.includes("Fast finding for slot 2") && doc.includes("fg-before-detach-3.ts");
		}, 3_000);

		harness.flushFrame(true);
		const promotedBatchScreen = harness.screen().text();
		expect(promotedBatchScreen).toContain("Subagent · Parallel (2 tasks)");
		expect(promotedBatchScreen.split("Subagent · Parallel (2 tasks)").length - 1).toBe(1);
		expect(promotedBatchScreen).toContain("[Stop]");

		const callsBeforeBatchWakeup = harness.calls.length;
		writeFileSync(batchFinishGate, "done", "utf8");
		await waitForCondition(
			() =>
				harness.calls.length === callsBeforeBatchWakeup + 1 &&
				!harness.session.isStreaming &&
				harness.session.messages.some(
					(m) =>
						m.role === "assistant" &&
						contentText(m.content).includes("Processed batch followUp wakeup."),
				),
			5_000,
		);
		expect(spawnCount).toBe(3);
		const wakeupsAfterBatch = harness.session.messages.filter(
			(m): m is typeof m & { role: "custom"; customType: string; content: string } =>
				(m as { role: string; customType?: string }).role === "custom" &&
				(m as { customType?: string }).customType === SUBAGENT_NOTIFICATION_CUSTOM_TYPE,
		);
		expect(wakeupsAfterBatch).toHaveLength(2);
		expect(wakeupsAfterBatch[1]!.content).toContain("Fast finding for slot 2");
		expect(wakeupsAfterBatch[1]!.content).toContain(
			"Detached completion for slot 3",
		);
	});

	it("auto-detaches explicit run_in_background: false, disables auto-detach when subagentAutoDetachSec is 0, and admits a 5th auto-detached run when 4/4 explicit runs are active", async () => {
		const dir = allocateTempDir("pi-auto-detach-modes-");
		const agentDir = allocateTempDir("pi-auto-detach-modes-agent-");
		const scriptPath = createAutoDetachChildScript(dir);
		const agentsDir = join(dir, ".pi", "agents");
		mkdirSync(agentsDir, { recursive: true });
		writeFileSync(
			join(agentsDir, "bg-reviewer.md"),
			[
				"---",
				"name: bg-reviewer",
				"description: Heavy reviewer defaulting to background",
				"background: true",
				"---",
				"Review carefully.",
			].join("\n"),
			"utf8",
		);

		const finishOverrideGate = join(dir, "finish-override.flag");
		const finishAllCapGate = join(dir, "finish-cap.flag");
		let spawnSeq = 0;

		setSubagentProcessLauncher({
			autoDetachMs: 90,
			spawn(request: SubagentSpawnRequest) {
				spawnSeq += 1;
				const idx = spawnSeq;
				/* Spawn 1: explicit run_in_background: false gated; Spawn 2: subagentAutoDetachSec=0 slow sync (190ms); Spawns 3..7: 4 explicit + 1 promoted */
				const isOverrideRun = idx === 1;
				const isDisabledSlowSync = idx === 2;
				return spawn(process.execPath, [scriptPath, ...request.args], {
					cwd: request.cwd,
					env: {
						...request.env,
						AD_MODE: isDisabledSlowSync ? "fast" : "gated",
						AD_SLOT: String(idx),
						AD_DELAY_MS: isDisabledSlowSync ? "190" : "15",
						AD_FINISH_GATE: isOverrideRun ? finishOverrideGate : finishAllCapGate,
					},
					stdio: ["ignore", "pipe", "pipe"],
				});
			},
		});

		const harness = await createInteractiveHarness({
			cwd: dir,
			agentDir,
			models: TEST_MODELS,
			responses: [
				/* 1. Explicit run_in_background: false overrides background: true to start sync, then auto-detaches at deadline */
				fauxAssistantMessage([
					fauxToolCall("subagent", {
						task: "Explicit false override exceeding deadline",
						agent: "bg-reviewer",
						run_in_background: false,
					}),
				]),
				fauxAssistantMessage([fauxText("Explicit false call auto-detached.")]),
				fauxAssistantMessage([fauxText("Explicit false wakeup handled.")]),
				/* 2. With subagentAutoDetachSec: 0, 190ms sync call (> 90ms autoDetachMs) waits until completion */
				fauxAssistantMessage([
					fauxToolCall("subagent", {
						task: "Slow synchronous call with auto-detach off",
						agent: "explorer",
					}),
				]),
				fauxAssistantMessage([fauxText("Completed synchronously with auto-detach off.")]),
				/* 3. Fill 4/4 explicit background slots, verify 5th explicit fails, then verify 5th sync auto-detaches over cap */
				fauxAssistantMessage([
					fauxToolCall("subagent", { task: "Cap 1", run_in_background: true }),
					fauxToolCall("subagent", { task: "Cap 2", run_in_background: true }),
					fauxToolCall("subagent", { task: "Cap 3", run_in_background: true }),
					fauxToolCall("subagent", { task: "Cap 4", run_in_background: true }),
				]),
				fauxAssistantMessage([
					fauxToolCall("subagent", { task: "Explicit 5th blocked", run_in_background: true }),
				]),
				fauxAssistantMessage([
					fauxToolCall("subagent", {
						task: "Synchronous 5th promoted over cap",
						agent: "explorer",
					}),
				]),
				fauxAssistantMessage([
					fauxToolCall("subagent", { action: "list" }),
					fauxToolCall("subagent", { task: "Explicit 6th still blocked", run_in_background: true }),
				]),
				fauxAssistantMessage([fauxText("Verified 5 active runs with explicit cap intact.")]),
			],
		});
		disposables.push(harness);

		/* Configure 60s so we can verify the formatted soft-deadline message uses the configured value */
		updatePiUiUserConfig({ subagentAutoDetachSec: 60 });
		await harness.prompt("run explicit false override");
		const firstToolRes = harness.session.messages.find((m) => m.role === "toolResult")!;
		expect(contentText(firstToolRes.content)).toContain(
			"Synchronous bg-reviewer Subagent exceeded the 60s foreground soft-deadline",
		);
		expect((firstToolRes.details as { background?: boolean }).background).toBe(true);

		/* Release override run so 0 active runs remain before next check */
		const callsBeforeWake = harness.calls.length;
		writeFileSync(finishOverrideGate, "done", "utf8");
		await waitForCondition(
			() => harness.calls.length === callsBeforeWake + 1 && !harness.session.isStreaming,
			5_000,
		);

		/* Disable auto-detach (0 = Off): 190ms run waits synchronously without detaching */
		updatePiUiUserConfig({ subagentAutoDetachSec: 0 });
		await harness.prompt("run with auto-detach off");
		const toolResultsAfterOff = harness.session.messages.filter((m) => m.role === "toolResult");
		const disabledRes = toolResultsAfterOff[1]!;
		expect(contentText(disabledRes.content)).toContain("Fast finding for slot 2");
		expect((disabledRes.details as { background?: boolean }).background).toBeUndefined();
		expect((disabledRes.details as { outputPath?: string }).outputPath).toBeUndefined();

		/* Re-enable auto-detach (120s) and test 5th auto-detached admission at 4/4 active explicit runs */
		updatePiUiUserConfig({ subagentAutoDetachSec: 120 });
		await harness.prompt("test 4/4 cap vs 5th auto-detach");
		const allResults = harness.session.messages.filter((m) => m.role === "toolResult");
		/* Indices: 0=override, 1=off, 2..5=Cap 1..4, 6=Explicit 5th blocked, 7=Sync 5th promoted, 8=list, 9=Explicit 6th blocked */
		expect(allResults[2]?.isError).not.toBe(true);
		expect(allResults[5]?.isError).not.toBe(true);
		expect(allResults[6]?.isError).toBe(true);
		expect(contentText(allResults[6]!.content)).toContain("Maximum of 4 concurrent background");

		expect(allResults[7]?.isError).not.toBe(true);
		expect((allResults[7]!.details as { background?: boolean }).background).toBe(true);
		expect(contentText(allResults[7]!.content)).toContain("exceeded the 120s foreground soft-deadline");

		expect(contentText(allResults[8]!.content)).toContain("Background Subagent runs (6):");
		const runningMatches = contentText(allResults[8]!.content).match(/status: `running`/gu) ?? [];
		expect(runningMatches).toHaveLength(5);
		expect(allResults[9]?.isError).toBe(true);
	});

	it("aborts child on parent Turn interrupt before handoff, keeps promoted child alive on interrupt after handoff, and terminates cleanly on [Stop], cancel, session switch, and shutdown", async () => {
		const dir = allocateTempDir("pi-auto-detach-lifecycle-");
		const agentDir = allocateTempDir("pi-auto-detach-lifecycle-agent-");
		const scriptPath = createAutoDetachChildScript(dir);

		const procs: ReturnType<typeof spawn>[] = [];
		const startedFiles: string[] = [];
		const sigFiles: string[] = [];
		const finishGates: string[] = [];
		let autoDetachWindowMs = 800;

		setSubagentProcessLauncher({
			killEscalationMs: 80,
			get autoDetachMs() {
				return autoDetachWindowMs;
			},
			spawn(request: SubagentSpawnRequest) {
				const idx = procs.length + 1;
				const startedFile = join(dir, `lc-started-${idx}.json`);
				const sigFile = join(dir, `lc-sig-${idx}.txt`);
				const finishGate = join(dir, `lc-finish-${idx}.flag`);
				startedFiles.push(startedFile);
				sigFiles.push(sigFile);
				finishGates.push(finishGate);
				const proc = spawn(process.execPath, [scriptPath, ...request.args], {
					cwd: request.cwd,
					env: {
						...request.env,
						AD_MODE: "gated",
						AD_SLOT: String(idx),
						AD_STARTED_FILE: startedFile,
						AD_SIGNAL_FILE: sigFile,
						AD_FINISH_GATE: finishGate,
					},
					stdio: ["ignore", "pipe", "pipe"],
				});
				procs.push(proc);
				return proc;
			},
		});

		let hangFgStarted = false;
		let cancelTargetRunId = "";

		const harness = await createInteractiveHarness({
			cwd: dir,
			agentDir,
			width: 112,
			height: 64,
			models: TEST_MODELS,
			extensionFactories: [
				(pi) => {
					pi.registerTool({
						name: "hang_after_detach",
						label: "Hang after detach",
						description: "Holds parent Turn open after subagent auto-detaches",
						parameters: Type.Object({}),
						async execute(_id, _params, signal) {
							hangFgStarted = true;
							await new Promise<void>((resolve) => {
								signal?.addEventListener("abort", () => resolve(), { once: true });
							});
							throw new Error("Parent turn aborted");
						},
					});
				},
			],
			responses: [
				/* 1. Sync run interrupted BEFORE soft-deadline */
				fauxAssistantMessage([
					fauxToolCall("subagent", { task: "Abort before handoff", agent: "explorer" }),
				]),
				/* 2. Sync run auto-detaches, then SAME parent Turn hangs in hang_after_detach and gets Ctrl+C'd */
				fauxAssistantMessage([
					fauxToolCall("subagent", { task: "Survive same-turn abort", agent: "explorer" }),
				]),
				fauxAssistantMessage([fauxToolCall("hang_after_detach", {})]),
				fauxAssistantMessage([fauxText("Promoted run 2 woke session after parent Turn abort.")]),
				/* 3. Sync run auto-detaches, then stopped via [Stop] click on VirtualTerminal */
				fauxAssistantMessage([
					fauxToolCall("subagent", { task: "Stop via card button", agent: "explorer" }),
				]),
				fauxAssistantMessage([fauxText("Run 3 auto-detached for card stop test.")]),
				/* 4. Sync run auto-detaches, then cancelled via action: "cancel" */
				fauxAssistantMessage([
					fauxToolCall("subagent", { task: "Cancel via model", agent: "explorer" }),
				]),
				(ctx) => {
					const lastTool = [...ctx.messages].reverse().find((m) => m.role === "toolResult");
					const txt = lastTool ? contentText(lastTool.content) : "";
					cancelTargetRunId = /runId:\s*(\S+)/u.exec(txt)?.[1] ?? "";
					return fauxAssistantMessage([
						fauxToolCall("subagent", { action: "cancel", runId: cancelTargetRunId }),
					]);
				},
				fauxAssistantMessage([fauxText("Cancelled promoted run 4 cleanly.")]),
				/* 5. Sync run auto-detaches, then terminated by session switch */
				fauxAssistantMessage([
					fauxToolCall("subagent", { task: "Switch cleanup run", agent: "explorer" }),
				]),
				fauxAssistantMessage([fauxText("Run 5 auto-detached before session switch.")]),
			],
		});
		disposables.push(harness);

		/* 1. Interrupt parent Turn BEFORE handoff -> kills child 1, registers 0 background runs */
		const turn1 = harness.submitInput("start pre-handoff abort");
		await waitForCondition(() => startedFiles.length === 1 && existsSync(startedFiles[0]!), 4_000);
		await harness.pressKey("\x03");
		await turn1;
		await harness.waitForIdle();
		await waitForCondition(() => existsSync(sigFiles[0]!) && procs[0]?.exitCode !== null, 4_000);

		/* 2. Interrupt SAME parent Turn AFTER handoff -> promoted child 2 keeps running and wakes session on finish */
		autoDetachWindowMs = 90;
		const turn2 = harness.submitInput("start post-handoff same-turn abort");
		await waitForCondition(() => hangFgStarted, 4_000);
		expect(procs[1]?.exitCode).toBeNull();
		await harness.pressKey("\x1b");
		await harness.pressKey("\x03");
		await turn2;
		await harness.waitForIdle();
		/* Child 2 must still be alive after parent Turn abort! */
		expect(procs[1]?.exitCode).toBeNull();
		expect(existsSync(sigFiles[1]!)).toBe(false);

		writeFileSync(finishGates[1]!, "done", "utf8");
		await waitForCondition(
			() =>
				!harness.session.isStreaming &&
				harness.session.messages.some(
					(m) =>
						m.role === "assistant" &&
						contentText(m.content).includes(
							"Promoted run 2 woke session after parent Turn abort.",
						),
				),
			5_000,
		);

		/* 3. Click [Stop] on promoted card -> kills child 3 without unsolicited wakeup Turn */
		await harness.prompt("start run 3 for card stop button");
		expect(procs).toHaveLength(3);
		expect(procs[2]?.exitCode).toBeNull();
		await waitForCondition(() => {
			harness.flushFrame(true);
			return harness.screen().findText("[Stop]") !== undefined;
		}, 4_000);
		const callsBeforeStop = harness.calls.length;
		const stopHit = harness.screen().findText("[Stop]")!;
		await harness.mouseClick(stopHit.col + 2, stopHit.row, "left");
		await waitForCondition(() => existsSync(sigFiles[2]!) && procs[2]?.exitCode !== null, 4_000);
		harness.flushFrame(true);
		expect(harness.screen().findText("[Stop]")).toBeUndefined();
		await new Promise<void>((r) => setTimeout(r, 60));
		expect(harness.calls.length).toBe(callsBeforeStop);

		/* 4. Model action: "cancel" on promoted run 4 -> kills child 4 with zero extra wakeup */
		const wakeupsBeforeRun4 = harness.session.messages.filter(
			(m) =>
				(m as { role: string; customType?: string }).role === "custom" &&
				(m as { customType?: string }).customType === SUBAGENT_NOTIFICATION_CUSTOM_TYPE,
		).length;
		await harness.prompt("start and cancel run 4");
		await waitForCondition(() => existsSync(sigFiles[3]!) && procs[3]?.exitCode !== null, 4_000);
		const wakeupsAfterRun4 = harness.session.messages.filter(
			(m) =>
				(m as { role: string; customType?: string }).role === "custom" &&
				(m as { customType?: string }).customType === SUBAGENT_NOTIFICATION_CUSTOM_TYPE,
		).length;
		expect(wakeupsAfterRun4).toBe(wakeupsBeforeRun4);

		/* 5. Session switch terminates promoted run 5 */
		await harness.prompt("start run 5 before switch");
		expect(procs[4]?.exitCode).toBeNull();
		const switchRes = await harness.runtimeHost.newSession();
		expect(switchRes.cancelled).toBe(false);
		await waitForCondition(() => existsSync(sigFiles[4]!) && procs[4]?.exitCode !== null, 4_000);

		/* 6. session_shutdown (dispose) terminates promoted run 6 in the new session */
		harness.appendResponses([
			fauxAssistantMessage([
				fauxToolCall("subagent", { task: "Shutdown promoted run", agent: "explorer" }),
			]),
			fauxAssistantMessage([fauxText("Run 6 auto-detached before shutdown.")]),
		]);
		await harness.prompt("start run 6 before shutdown");
		expect(procs[5]?.exitCode).toBeNull();

		const idx = disposables.indexOf(harness);
		if (idx !== -1) disposables.splice(idx, 1);
		await harness.dispose();
		await waitForCondition(() => existsSync(sigFiles[5]!) && procs[5]?.exitCode !== null, 4_000);
	});

	it("resolves concurrent completion/abort vs soft-deadline expiry race-safely to exactly one outcome with zero duplicate followUp wakeups", async () => {
		const dir = allocateTempDir("pi-auto-detach-race-");
		const agentDir = allocateTempDir("pi-auto-detach-race-agent-");
		const scriptPath = createAutoDetachChildScript(dir);
		const abortRaceFinishGate = join(dir, "abort-race-finish.flag");
		/* Delays straddle the 45ms autoDetachMs boundary closely to exercise settlement vs timer races */
		const delays = [35, 42, 45, 48, 55];
		const abortDelays = [40, 45, 50];
		let callIdx = 0;

		setSubagentProcessLauncher({
			killEscalationMs: 60,
			autoDetachMs: 45,
			spawn(request: SubagentSpawnRequest) {
				const isAbortPhase = callIdx >= delays.length;
				const delay = delays[callIdx % delays.length] ?? 45;
				callIdx += 1;
				return spawn(process.execPath, [scriptPath, ...request.args], {
					cwd: request.cwd,
					env: {
						...request.env,
						AD_MODE: isAbortPhase ? "gated" : "fast",
						AD_SLOT: String(callIdx),
						AD_DELAY_MS: String(delay),
						AD_FINISH_GATE: abortRaceFinishGate,
					},
					stdio: ["ignore", "pipe", "pipe"],
				});
			},
		});

		const harness = await createInteractiveHarness({
			cwd: dir,
			agentDir,
			models: TEST_MODELS,
			responses: Array.from({ length: 32 }, () => (ctx) => {
				const last = ctx.messages.at(-1);
				if (last?.role === "user" && contentText(last.content).startsWith("race iteration")) {
					return fauxAssistantMessage([
						fauxToolCall("subagent", {
							task: `Boundary race for ${contentText(last.content)}`,
							agent: "explorer",
						}),
					]);
				}
				return fauxAssistantMessage([fauxText("Ack")]);
			}),
		});
		disposables.push(harness);

		for (let i = 0; i < delays.length; i += 1) {
			await waitForCondition(() => !harness.session.isStreaming, 4_000);
			await harness.prompt(`race iteration ${i + 1}`);
			await new Promise<void>((r) => setTimeout(r, 90));
			await waitForCondition(() => !harness.session.isStreaming, 4_000);
		}

		/* Exercise parent Turn abort racing against the 45ms soft-deadline boundary */
		for (let j = 0; j < abortDelays.length; j += 1) {
			await waitForCondition(() => !harness.session.isStreaming, 4_000);
			const turn = harness.submitInput(`race iteration abort-${j + 1}`);
			await new Promise<void>((r) => setTimeout(r, abortDelays[j]!));
			await harness.pressKey("\x03");
			await turn;
			await harness.waitForIdle();
		}

		/* Release any abort-race runs that promoted before Ctrl+C so they settle naturally */
		writeFileSync(abortRaceFinishGate, "done", "utf8");
		await new Promise<void>((r) => setTimeout(r, 120));
		await waitForCondition(() => !harness.session.isStreaming, 4_000);

		const toolResults = harness.session.messages.filter((m) => m.role === "toolResult");
		expect(toolResults).toHaveLength(delays.length + abortDelays.length);

		const wakeups = harness.session.messages.filter(
			(m): m is typeof m & { role: "custom"; customType: string; content: string; details?: { runId?: string } } =>
				(m as { role: string; customType?: string }).role === "custom" &&
				(m as { customType?: string }).customType === SUBAGENT_NOTIFICATION_CUSTOM_TYPE,
		);

		const detachedRunIds: string[] = [];
		for (const tr of toolResults) {
			const details = tr.details as { background?: boolean; runId?: string; status?: string };
			const text = contentText(tr.content);
			if (details?.background === true) {
				expect(typeof details.runId).toBe("string");
				expect(text).toContain("exceeded the 120s foreground soft-deadline");
				detachedRunIds.push(details.runId!);
			} else {
				expect(details?.runId).toBeUndefined();
				expect(
					details?.status === "completed" || details?.status === "aborted",
				).toBe(true);
				expect(
					text.includes("Fast finding for slot") ||
						text.includes("[Subagent was aborted before completing.]"),
				).toBe(true);
			}
		}

		/* Every detached runId must have delivered exactly 1 wakeup, and non-detached runs delivered 0 */
		const wakeupRunIds = wakeups.map((w) => w.details?.runId);
		expect(new Set(wakeupRunIds).size).toBe(wakeups.length);
		expect(wakeupRunIds.sort()).toEqual(detachedRunIds.sort());
	});

	it("keeps the Subagent in foreground phase without uncaught timer errors when output-sink creation fails at the soft-deadline", async () => {
		const dir = allocateTempDir("pi-auto-detach-sink-err-");
		const agentDir = allocateTempDir("pi-auto-detach-sink-err-agent-");
		const scriptPath = createAutoDetachChildScript(dir);
		const finishRun1Gate = join(dir, "finish-run-1.flag");
		const finishRun2Gate = join(dir, "finish-run-2.flag");
		const run2SigFile = join(dir, "run-2-sig.txt");
		const brokenTmpDir = join(dir, "missing-tmpdir-parent", "tmp");
		let spawnSeq = 0;

		setSubagentProcessLauncher({
			killEscalationMs: 60,
			autoDetachMs: 55,
			spawn(request: SubagentSpawnRequest) {
				spawnSeq += 1;
				const idx = spawnSeq;
				return spawn(process.execPath, [scriptPath, ...request.args], {
					cwd: request.cwd,
					env: {
						...request.env,
						AD_MODE: "gated",
						AD_SLOT: String(idx),
						AD_FINISH_GATE: idx === 1 ? finishRun1Gate : finishRun2Gate,
						...(idx === 2 ? { AD_SIGNAL_FILE: run2SigFile } : {}),
					},
					stdio: ["ignore", "pipe", "pipe"],
				});
			},
		});

		const harness = await createInteractiveHarness({
			cwd: dir,
			agentDir,
			models: TEST_MODELS,
			responses: [
				fauxAssistantMessage([
					fauxToolCall("subagent", {
						task: "Foreground fallback when sink fails",
					}),
				]),
				fauxAssistantMessage([
					fauxToolCall("subagent", {
						action: "list",
					}),
				]),
				fauxAssistantMessage([fauxText("Completed in foreground after sink error.")]),
				fauxAssistantMessage([
					fauxToolCall("subagent", {
						task: "Still aborts via parent Turn after sink error",
					}),
				]),
				fauxAssistantMessage([fauxText("Post-abort turn settled.")]),
			],
		});
		disposables.push(harness);

		const savedTmpDir = process.env.TMPDIR;
		try {
			process.env.TMPDIR = brokenTmpDir;

			const turn1 = harness.prompt("run with broken sink");
			await waitForCondition(() => spawnSeq === 1, 3_000);
			await new Promise<void>((resolve) => setTimeout(resolve, 110));
			expect(harness.session.isStreaming).toBe(true);

			writeFileSync(finishRun1Gate, "done", "utf8");
			await turn1;

			const toolResultsAfterRun1 = harness.session.messages.filter(
				(m) => m.role === "toolResult",
			);
			expect(toolResultsAfterRun1).toHaveLength(2);
			const run1Details = toolResultsAfterRun1[0]!.details as {
				background?: boolean;
				runId?: string;
				status?: string;
			};
			expect(run1Details.background).toBeUndefined();
			expect(run1Details.runId).toBeUndefined();
			expect(run1Details.status).toBe("completed");
			expect(contentText(toolResultsAfterRun1[0]!.content)).toContain(
				"Detached completion for slot 1",
			);
			expect(contentText(toolResultsAfterRun1[1]!.content)).toContain(
				"No background Subagent runs",
			);

			const turn2 = harness.submitInput("abort after broken sink");
			await waitForCondition(() => spawnSeq === 2, 3_000);
			await new Promise<void>((resolve) => setTimeout(resolve, 110));
			await harness.pressKey("\x03");
			await turn2;
			await harness.waitForIdle();
			await waitForCondition(() => existsSync(run2SigFile), 3_000);
			expect(readFileSync(run2SigFile, "utf8")).toBe("SIGTERM");
		} finally {
			if (savedTmpDir === undefined) {
				delete process.env.TMPDIR;
			} else {
				process.env.TMPDIR = savedTmpDir;
			}
		}

		const wakeups = harness.session.messages.filter(
			(m) =>
				(m as { role: string; customType?: string }).role === "custom" &&
				(m as { customType?: string }).customType === SUBAGENT_NOTIFICATION_CUSTOM_TYPE,
		);
		expect(wakeups).toHaveLength(0);
	});

	it("preserves full raw >100k task output in outputPath when an earlier batch task finishes before soft-deadline auto-detach", async () => {
		const dir = allocateTempDir("pi-auto-detach-batch-spill-");
		const agentDir = allocateTempDir("pi-auto-detach-batch-spill-agent-");
		const scriptPath = createAutoDetachChildScript(dir);
		const fastHugeGate = join(dir, "fast-huge-finish.flag");
		const slowFinishGate = join(dir, "slow-finish.flag");
		writeFileSync(fastHugeGate, "go", "utf8");
		let spawnSeq = 0;

		setSubagentProcessLauncher({
			autoDetachMs: 280,
			spawn(request: SubagentSpawnRequest) {
				spawnSeq += 1;
				const idx = spawnSeq;
				return spawn(process.execPath, [scriptPath, ...request.args], {
					cwd: request.cwd,
					env: {
						...request.env,
						AD_MODE: idx === 1 ? "gated-huge" : "gated",
						AD_SLOT: String(idx),
						AD_FINISH_GATE: idx === 1 ? fastHugeGate : slowFinishGate,
					},
					stdio: ["ignore", "pipe", "pipe"],
				});
			},
		});

		const harness = await createInteractiveHarness({
			cwd: dir,
			agentDir,
			models: TEST_MODELS,
			responses: [
				fauxAssistantMessage([
					fauxToolCall("subagent", {
						tasks: [
							{ task: "Fast >100k task finishing before soft-deadline", agent: "explorer" },
							{ task: "Slow task finishing after soft-deadline", agent: "explorer" },
						],
					}),
				]),
				fauxAssistantMessage([fauxText("Batch promoted to background.")]),
				fauxAssistantMessage([fauxText("Processed huge batch wakeup.")]),
			],
		});
		disposables.push(harness);

		await harness.prompt("run mixed-duration huge batch");

		const toolResults = harness.session.messages.filter((m) => m.role === "toolResult");
		expect(toolResults).toHaveLength(1);
		const batchDetails = toolResults[0]!.details as {
			runId?: string;
			status?: string;
			background?: boolean;
			outputPath?: string;
		};
		expect(batchDetails.background).toBe(true);
		expect(batchDetails.status).toBe("running");
		const outputPath = batchDetails.outputPath!;
		const snapshotAtDetach = readFileSync(outputPath, "utf8");
		expect(snapshotAtDetach).toContain("(completed)");
		expect(snapshotAtDetach).toContain("(running)");

		const callsBeforeWakeup = harness.calls.length;
		writeFileSync(slowFinishGate, "done", "utf8");
		await waitForCondition(
			() =>
				harness.calls.length === callsBeforeWakeup + 1 &&
				!harness.session.isStreaming &&
				harness.session.messages.some(
					(m) =>
						m.role === "assistant" &&
						contentText(m.content).includes("Processed huge batch wakeup."),
				),
			5_000,
		);

		const expectedRawTask1 = `DETACH-HEAD-1-${"X".repeat(104_000)}-DETACH-TAIL-1`;
		const settledDoc = readFileSync(outputPath, "utf8");
		expect(settledDoc).not.toContain("<persisted-output>");
		expect(settledDoc).toContain(expectedRawTask1);
		expect(settledDoc).toContain("Detached completion for slot 2");

		const wakeups = harness.session.messages.filter(
			(m): m is typeof m & { role: "custom"; customType: string; content: string } =>
				(m as { role: string; customType?: string }).role === "custom" &&
				(m as { customType?: string }).customType === SUBAGENT_NOTIFICATION_CUSTOM_TYPE,
		);
		expect(wakeups).toHaveLength(1);
		expect(wakeups[0]!.content).toContain("<persisted-output>");
		expect(wakeups[0]!.content).toContain(outputPath);
	});
});
