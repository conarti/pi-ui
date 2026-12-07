import { spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCodemodeExtension } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	setSubagentDiscoveryRoots,
	setSubagentProcessLauncher,
	type SubagentSpawnRequest,
} from "../src/features/subagent/index.ts";
import {
	createInteractiveHarness,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	type InteractiveHarness,
} from "./harness/index.ts";

interface CapturedChildRun {
	readonly args: readonly string[];
	readonly cwd: string;
	readonly env: Readonly<Record<string, string | undefined>>;
	readonly promptFilePath?: string;
	readonly promptFileMode?: number;
	readonly promptFileContent?: string;
}

function createMockPiChildScript(dir: string): string {
	const scriptPath = join(dir, "mock-pi-child.mjs");
	const code = `
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const capturePath = process.env.MOCK_PI_CAPTURE_FILE;
const scenario = process.env.MOCK_PI_SCENARIO || "simple";

let promptFilePath;
let promptFileMode;
let promptFileContent;
const promptIdx = args.indexOf("--append-system-prompt");
if (promptIdx !== -1 && args[promptIdx + 1]) {
	promptFilePath = args[promptIdx + 1];
	try {
		promptFileMode = statSync(promptFilePath).mode & 0o777;
		promptFileContent = readFileSync(promptFilePath, "utf8");
	} catch {}
}

if (capturePath) {
	writeFileSync(
		capturePath,
		JSON.stringify({
			args,
			cwd: process.cwd(),
			env: {
				PI_UI_SUBAGENT_DEPTH: process.env.PI_UI_SUBAGENT_DEPTH,
				WEZTERM_PANE: process.env.WEZTERM_PANE,
			},
			promptFilePath,
			promptFileMode,
			promptFileContent,
		}),
		"utf8",
	);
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

if (scenario === "simple") {
	emit({ type: "tool_execution_start", toolCallId: "child-tc-1", toolName: "read", args: { path: "src/index.ts" } });
	emit({ type: "tool_execution_end", toolCallId: "child-tc-1", toolName: "read", isError: false });
	emit({
		type: "message_end",
		message: {
			role: "assistant",
			model: "gemini-4-hydrogen",
			stopReason: "stop",
			content: [{ type: "text", text: "Found entrypoints in src/index.ts." }],
			usage: usage(320, 95, 0.0024),
		},
	});
	emit({ type: "turn_end" });
	process.exit(0);
}

if (scenario === "max-turns") {
	let turn = 0;
	const pump = () => {
		for (let i = 0; i < 20 && turn < 250; i += 1) {
			turn += 1;
			emit({
				type: "message_end",
				message: {
					role: "assistant",
					model: "gemini-4-neon",
					stopReason: "toolUse",
					content: [{ type: "text", text: "Progress through turn " + turn }],
					usage: usage(10, 5, 0.0001),
				},
			});
			emit({ type: "turn_end" });
		}
		if (turn < 250) {
			setTimeout(pump, 10);
		} else {
			setTimeout(() => process.exit(0), 5000);
		}
	};
	pump();
} else if (scenario === "oversized") {
	const bigReport = "HEAD-" + "X".repeat(104_990) + "-TAIL";
	emit({
		type: "message_end",
		message: {
			role: "assistant",
			model: "gemini-4-neon",
			stopReason: "stop",
			content: [{ type: "text", text: bigReport }],
			usage: usage(500, 4000, 0.02),
		},
	});
	emit({ type: "turn_end" });
} else if (scenario === "hang-sigterm" || scenario === "hang-ignore-sigterm") {
	const sigFile = process.env.MOCK_PI_SIGNAL_FILE;
	process.on("SIGTERM", () => {
		if (sigFile) writeFileSync(sigFile, "SIGTERM", "utf8");
		if (scenario === "hang-sigterm") {
			process.exit(143);
		}
	});
	emit({ type: "tool_execution_start", toolCallId: "hang-1", toolName: "bash", args: { command: "sleep 60" } });
	setInterval(() => {}, 1000);
} else if (scenario === "live-gated") {
	const gateFile = process.env.MOCK_PI_GATE_FILE;
	emit({ type: "tool_execution_start", toolCallId: "live-1", toolName: "read", args: { path: "src/index.ts" } });
	const timer = setInterval(() => {
		if (gateFile && existsSync(gateFile)) {
			clearInterval(timer);
			emit({ type: "tool_execution_end", toolCallId: "live-1", toolName: "read", isError: false });
			emit({ type: "tool_execution_start", toolCallId: "live-2", toolName: "grep", args: { pattern: "registerSubagentFeature", path: "src/" } });
			emit({ type: "tool_execution_end", toolCallId: "live-2", toolName: "grep", isError: false });
			emit({
				type: "message_end",
				message: {
					role: "assistant",
					model: "gemini-4-hydrogen",
					stopReason: "stop",
					content: [{ type: "text", text: "Subagent report line one.\\nSubagent detailed finding line two." }],
					usage: usage(640, 210, 0.0055),
				},
			});
			emit({ type: "turn_end" });
		}
	}, 15);
} else if (scenario === "markdown") {
	emit({
		type: "message_end",
		message: {
			role: "assistant",
			model: "gemini-4-hydrogen",
			stopReason: "stop",
			content: [
				{
					type: "text",
					text: "## Summary\\n\\nFound **clean** code in \`src/index.ts\`.\\n\\n\`\`\`ts\\nconst ready = true;\\n\`\`\`",
				},
			],
			usage: usage(420, 140, 0.003),
		},
	});
	emit({ type: "turn_end" });
} else {
	process.exit(0);
}
`;
	writeFileSync(scriptPath, code, "utf8");
	return scriptPath;
}

describe("Subagent integration — InteractiveMode + capability-isolated subprocess runtime", () => {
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
		delete process.env.WEZTERM_PANE;
		while (disposables.length > 0) {
			await disposables.pop()!.dispose();
		}
		while (tempDirs.length > 0) {
			rmSync(tempDirs.pop()!, { recursive: true, force: true });
		}
	});

	it("exposes subagent in main session and suppresses registration when PI_UI_SUBAGENT_DEPTH >= 1", async () => {
		const mainHarness = await createInteractiveHarness({
			responses: [fauxAssistantMessage([fauxText("ready")])],
		});
		disposables.push(mainHarness);

		await mainHarness.prompt("check tools");
		const mainToolNames = (mainHarness.calls[0]?.tools ?? []).map((tool) => tool.name);
		expect(mainToolNames).toContain("subagent");

		process.env.PI_UI_SUBAGENT_DEPTH = "1";
		const childHarness = await createInteractiveHarness({
			responses: [fauxAssistantMessage([fauxText("child ready")])],
		});
		disposables.push(childHarness);

		await childHarness.prompt("check child tools");
		const childToolNames = (childHarness.calls[0]?.tools ?? []).map((tool) => tool.name);
		expect(childToolNames).not.toContain("subagent");
	});

	it("delegates explorer and general-purpose runs with capability-filtered -e flags, model mixing, and env preservation", async () => {
		const fixtureDir = mkdtempSync(join(tmpdir(), "pi-subagent-fixtures-"));
		tempDirs.push(fixtureDir);

		const uiObserverPath = join(fixtureDir, "ui-observer.mjs");
		writeFileSync(
			uiObserverPath,
			`export default function(pi) { pi.on("agent_end", () => {}); pi.registerCommand("pane-ping", { description: "noop", handler: async () => {} }); }`,
			"utf8",
		);
		const providerExtPath = join(fixtureDir, "provider-ext.mjs");
		writeFileSync(
			providerExtPath,
			`export default function(pi) { pi.registerProvider("ext-provider", { baseUrl: "http://127.0.0.1:9", apiKey: "none", api: "openai-completions", models: [] }); }`,
			"utf8",
		);
		const toolExtPath = join(fixtureDir, "tool-ext.mjs");
		writeFileSync(
			toolExtPath,
			`export default function(pi) { pi.registerTool({ name: "ext_helper", label: "Helper", description: "helper", parameters: { type: "object", properties: {} }, async execute() { return { content: [{ type: "text", text: "ok" }] }; } }); }`,
			"utf8",
		);
		const guardExtPath = join(fixtureDir, "guard-ext.mjs");
		writeFileSync(
			guardExtPath,
			`export default function(pi) { pi.on("tool_call", async () => undefined); }`,
			"utf8",
		);

		const scriptPath = createMockPiChildScript(fixtureDir);
		const capturedRuns: CapturedChildRun[] = [];
		let spawnCount = 0;

		setSubagentProcessLauncher({
			spawn(request: SubagentSpawnRequest) {
				const runIndex = spawnCount++;
				const captureFile = join(fixtureDir, `capture-${runIndex}.json`);
				const child = spawn(process.execPath, [scriptPath, ...request.args], {
					cwd: request.cwd,
					env: {
						...request.env,
						MOCK_PI_CAPTURE_FILE: captureFile,
						MOCK_PI_SCENARIO: "simple",
					},
					shell: false,
					stdio: ["ignore", "pipe", "pipe"],
				});
				child.once("close", () => {
					if (existsSync(captureFile)) {
						capturedRuns.push(JSON.parse(readFileSync(captureFile, "utf8")) as CapturedChildRun);
					}
				});
				return child;
			},
		});

		process.env.WEZTERM_PANE = "42";
		const workSubdir = join(fixtureDir, "subproj");
		mkdirSync(workSubdir, { recursive: true });

		const harness = await createInteractiveHarness({
			cwd: fixtureDir,
			additionalExtensionPaths: [uiObserverPath, providerExtPath, toolExtPath, guardExtPath],
			thinkingLevel: "medium",
			models: [
				{ id: "gemini-4-neon", name: "Gemini 4 Neon", reasoning: true },
				{ id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", reasoning: false },
			],
			responses: [
				fauxAssistantMessage([
					fauxToolCall("subagent", {
						task: "Map the entrypoints",
						agent: "explorer",
						model: "hydrogen:low",
						cwd: "subproj",
					}),
				]),
				fauxAssistantMessage([fauxText("Explorer completed.")]),
				fauxAssistantMessage([
					fauxToolCall("subagent", {
						task: "Run general inspection",
					}),
				]),
				fauxAssistantMessage([fauxText("General completed.")]),
				fauxAssistantMessage([
					fauxToolCall("subagent", {
						task: "Bad model test",
						model: "nonexistent-model-xyz",
					}),
				]),
				fauxAssistantMessage([fauxText("Handled unknown model.")]),
			],
		});
		disposables.push(harness);

		await harness.prompt("Delegate explorer");
		expect(capturedRuns).toHaveLength(1);
		const explorerRun = capturedRuns[0]!;
		expect(explorerRun.cwd).toBe(realpathSync(workSubdir));
		expect(explorerRun.env.PI_UI_SUBAGENT_DEPTH).toBe("1");
		expect(explorerRun.env.WEZTERM_PANE).toBe("42");

		expect(explorerRun.args).toContain("--no-extensions");
		expect(explorerRun.args).toContain("--no-themes");
		expect(explorerRun.args).toContain("--no-prompt-templates");
		expect(explorerRun.args).toContain("--no-context-files");
		expect(explorerRun.args[explorerRun.args.indexOf("--tools") + 1]).toBe("read,grep,find,ls,skill");
		expect(explorerRun.args[explorerRun.args.indexOf("--exclude-tools") + 1]).toBe(
			"subagent,ask_user_question",
		);
		expect(explorerRun.args[explorerRun.args.indexOf("--model") + 1]).toMatch(/\/gemini-4-hydrogen$/u);
		expect(explorerRun.args[explorerRun.args.indexOf("--thinking") + 1]).toBe("low");

		const passedExtensions: string[] = [];
		for (let i = 0; i < explorerRun.args.length; i += 1) {
			if (explorerRun.args[i] === "-e" && explorerRun.args[i + 1]) {
				passedExtensions.push(explorerRun.args[i + 1]!);
			}
		}
		expect(passedExtensions.some((p) => p.endsWith("provider-ext.mjs"))).toBe(true);
		expect(passedExtensions.some((p) => p.endsWith("tool-ext.mjs"))).toBe(true);
		expect(passedExtensions.some((p) => p.endsWith("guard-ext.mjs"))).toBe(true);
		expect(passedExtensions.some((p) => p.endsWith("src/index.ts"))).toBe(true);
		expect(passedExtensions.some((p) => p.endsWith("ui-observer.mjs"))).toBe(false);

		expect(explorerRun.promptFilePath).toBeTruthy();
		expect(explorerRun.promptFileMode).toBe(0o600);
		expect(explorerRun.promptFileContent).toContain("read-only");
		expect(existsSync(explorerRun.promptFilePath!)).toBe(false);

		await harness.prompt("Delegate general");
		expect(capturedRuns).toHaveLength(2);
		const generalRun = capturedRuns[1]!;
		expect(generalRun.args).not.toContain("--tools");
		expect(generalRun.args).not.toContain("--no-context-files");
		expect(generalRun.args[generalRun.args.indexOf("--model") + 1]).toMatch(/\/gemini-4-neon$/u);
		expect(generalRun.args[generalRun.args.indexOf("--thinking") + 1]).toBe("medium");

		await harness.prompt("Try invalid model");
		expect(capturedRuns).toHaveLength(2);
		const lastCallMessages = harness.calls.at(-1)?.messages ?? [];
		const errorToolMsg = [...lastCallMessages].reverse().find((msg) => msg.role === "toolResult");
		const errorText =
			errorToolMsg && Array.isArray(errorToolMsg.content)
				? errorToolMsg.content.map((b) => (b.type === "text" ? b.text : "")).join("")
				: "";
		expect(errorText).toContain("nonexistent-model-xyz");
		expect(errorText).toContain("gemini-4-neon");
	});

	it("propagates --plan in Plan Session Mode while preserving builtin:mcp without --no-mcp", async () => {
		const fixtureDir = mkdtempSync(join(tmpdir(), "pi-subagent-plan-"));
		tempDirs.push(fixtureDir);
		const scriptPath = createMockPiChildScript(fixtureDir);
		const capturedRuns: CapturedChildRun[] = [];

		setSubagentProcessLauncher({
			spawn(request) {
				const captureFile = join(fixtureDir, "plan-capture.json");
				const child = spawn(process.execPath, [scriptPath, ...request.args], {
					cwd: request.cwd,
					env: { ...request.env, MOCK_PI_CAPTURE_FILE: captureFile, MOCK_PI_SCENARIO: "simple" },
					shell: false,
					stdio: ["ignore", "pipe", "pipe"],
				});
				child.once("close", () => {
					if (existsSync(captureFile)) {
						capturedRuns.push(JSON.parse(readFileSync(captureFile, "utf8")) as CapturedChildRun);
					}
				});
				return child;
			},
		});

		const harness = await createInteractiveHarness({
			cwd: fixtureDir,
			flags: { plan: true },
			additionalExtensionPaths: ["builtin:mcp", "builtin:codemode", "builtin:tool-search"],
			extensionFactories: [
				{ name: "mcp", builtin: true, factory: () => {} },
				{ name: "codemode", builtin: true, factory: () => {} },
				{ name: "tool-search", builtin: true, factory: () => {} },
			],
			responses: [
				fauxAssistantMessage([
					fauxToolCall("subagent", {
						task: "Inspect issue tracker and docs for architecture plan",
						agent: "explorer",
					}),
				]),
				fauxAssistantMessage([fauxText("Plan research complete.")]),
			],
		});
		disposables.push(harness);

		await harness.prompt("Plan the migration");
		expect(capturedRuns).toHaveLength(1);
		const run = capturedRuns[0]!;
		expect(run.args).toContain("--plan");
		expect(run.args).not.toContain("--no-mcp");
		expect(run.args).toContain("builtin:mcp");
		expect(run.args).toContain("builtin:codemode");
		expect(run.args).toContain("builtin:tool-search");
	});

	it("stops runaway loops cleanly at maxTurns = 200 and spills >100,000-char reports to a 0o600 temp file", async () => {
		const fixtureDir = mkdtempSync(join(tmpdir(), "pi-subagent-limits-"));
		tempDirs.push(fixtureDir);
		const scriptPath = createMockPiChildScript(fixtureDir);
		const scenarios = ["max-turns", "oversized"];
		let callIdx = 0;

		setSubagentProcessLauncher({
			spawn(request) {
				const scenario = scenarios[callIdx++] ?? "simple";
				return spawn(process.execPath, [scriptPath, ...request.args], {
					cwd: request.cwd,
					env: { ...request.env, MOCK_PI_SCENARIO: scenario },
					shell: false,
					stdio: ["ignore", "pipe", "pipe"],
				});
			},
		});

		const harness = await createInteractiveHarness({
			cwd: fixtureDir,
			responses: [
				fauxAssistantMessage([fauxToolCall("subagent", { task: "Loop until turn limit" })]),
				fauxAssistantMessage([fauxText("Handled max turns.")]),
				fauxAssistantMessage([fauxToolCall("subagent", { task: "Produce huge report" })]),
				fauxAssistantMessage([fauxText("Handled oversized report.")]),
			],
		});
		disposables.push(harness);

		await harness.prompt("Run turn-limited subagent");
		const maxTurnsMsg = [...(harness.calls[1]?.messages ?? [])]
			.reverse()
			.find((msg) => msg.role === "toolResult");
		const maxTurnsText =
			maxTurnsMsg && Array.isArray(maxTurnsMsg.content)
				? maxTurnsMsg.content.map((b) => (b.type === "text" ? b.text : "")).join("")
				: "";
		expect(maxTurnsMsg?.role === "toolResult" ? maxTurnsMsg.isError : true).toBe(false);
		expect(maxTurnsText).toContain("Progress through turn 200");
		expect(maxTurnsText).not.toContain("Progress through turn 201");
		expect(maxTurnsText).toContain("maximum limit of 200 turns");

		await harness.prompt("Run oversized subagent");
		const spillMsg = [...(harness.calls[3]?.messages ?? [])]
			.reverse()
			.find((msg) => msg.role === "toolResult");
		const spillText =
			spillMsg && Array.isArray(spillMsg.content)
				? spillMsg.content.map((b) => (b.type === "text" ? b.text : "")).join("")
				: "";
		expect(spillText).toContain("<persisted-output>");
		expect(spillText).toContain("HEAD-");
		expect(spillText).not.toContain("-TAIL");
		const pathMatch = /Full output saved to:\s*(.+)/u.exec(spillText);
		expect(pathMatch?.[1]).toBeTruthy();
		const persistedPath = pathMatch![1]!.trim();
		expect(existsSync(persistedPath)).toBe(true);
		expect(statSync(persistedPath).mode & 0o777).toBe(0o600);
		const persistedContent = readFileSync(persistedPath, "utf8");
		expect(persistedContent.length).toBe(105_000);
		expect(persistedContent.startsWith("HEAD-")).toBe(true);
		expect(persistedContent.endsWith("-TAIL")).toBe(true);
		rmSync(persistedPath, { force: true });
	});

	it("aborts active child processes on Esc via SIGTERM and escalates to SIGKILL when SIGTERM is ignored", async () => {
		const fixtureDir = mkdtempSync(join(tmpdir(), "pi-subagent-abort-"));
		tempDirs.push(fixtureDir);
		const scriptPath = createMockPiChildScript(fixtureDir);

		for (const scenario of ["hang-sigterm", "hang-ignore-sigterm"] as const) {
			const signalFile = join(fixtureDir, `sig-${scenario}.txt`);
			let childStarted = false;
			let closedSignal: NodeJS.Signals | null = null;
			let closedCode: number | null = null;

			setSubagentProcessLauncher({
				killEscalationMs: 120,
				spawn(request) {
					const child = spawn(process.execPath, [scriptPath, ...request.args], {
						cwd: request.cwd,
						env: {
							...request.env,
							MOCK_PI_SCENARIO: scenario,
							MOCK_PI_SIGNAL_FILE: signalFile,
						},
						shell: false,
						stdio: ["ignore", "pipe", "pipe"],
					});
					child.stdout?.once("data", () => {
						childStarted = true;
					});
					child.once("close", (code, sig) => {
						closedCode = code;
						closedSignal = sig;
					});
					return child;
				},
			});

			const harness = await createInteractiveHarness({
				cwd: fixtureDir,
				responses: [
					fauxAssistantMessage([fauxToolCall("subagent", { task: `Run ${scenario}` })]),
					fauxAssistantMessage([fauxText("Aborted.")]),
				],
			});
			disposables.push(harness);

			const turnPromise = harness.prompt(`Start ${scenario}`);
			const deadline = Date.now() + 3000;
			while (!childStarted && Date.now() < deadline) {
				await new Promise((r) => setTimeout(r, 15));
			}
			expect(childStarted).toBe(true);

			await harness.pressKey("\x03");
			await turnPromise;

			expect(existsSync(signalFile)).toBe(true);
			expect(readFileSync(signalFile, "utf8")).toBe("SIGTERM");
			if (scenario === "hang-ignore-sigterm") {
				expect(closedSignal).toBe("SIGKILL");
			} else {
				expect(closedCode === 143 || closedSignal === "SIGTERM").toBe(true);
			}
		}
	});

	it("renders live streaming progress, settled collapsed card, and Ctrl+O / click expanded history in InteractiveMode", async () => {
		const fixtureDir = mkdtempSync(join(tmpdir(), "pi-subagent-card-"));
		tempDirs.push(fixtureDir);
		const scriptPath = createMockPiChildScript(fixtureDir);
		const gateFile = join(fixtureDir, "release.gate");
		let streamedFirstTool = false;

		setSubagentProcessLauncher({
			spawn(request) {
				const child = spawn(process.execPath, [scriptPath, ...request.args], {
					cwd: request.cwd,
					env: { ...request.env, MOCK_PI_SCENARIO: "live-gated", MOCK_PI_GATE_FILE: gateFile },
					shell: false,
					stdio: ["ignore", "pipe", "pipe"],
				});
				child.stdout?.once("data", () => {
					streamedFirstTool = true;
				});
				return child;
			},
		});

		const harness = await createInteractiveHarness({
			cwd: fixtureDir,
			width: 110,
			height: 36,
			thinkingLevel: "high",
			models: [
				{ id: "gemini-4-neon", name: "Gemini 4 Neon", reasoning: true },
				{ id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", reasoning: false },
			],
			responses: [
				fauxAssistantMessage([
					fauxToolCall("subagent", {
						task: "Inspect entrypoints and registration flow",
						agent: "explorer",
						model: "hydrogen:low",
					}),
				]),
				fauxAssistantMessage([fauxText("All done.")]),
			],
		});
		disposables.push(harness);

		const turnPromise = harness.prompt("Inspect architecture via explorer");
		const deadline = Date.now() + 3000;
		while (!streamedFirstTool && Date.now() < deadline) {
			await new Promise((r) => setTimeout(r, 15));
		}
		expect(streamedFirstTool).toBe(true);
		await new Promise((r) => setTimeout(r, 40));
		await harness.flush();

		const liveScreen = harness.screen();
		const liveText = liveScreen.text();
		expect(liveText).toContain("Subagent · explorer");
		expect(liveText).toContain("[gemini-4-hydrogen · low]");
		expect(liveText).toContain("read src/index.ts");

		writeFileSync(gateFile, "go", "utf8");
		await turnPromise;
		await harness.flush();

		const collapsedScreen = harness.screen();
		const collapsedText = collapsedScreen.text();
		expect(collapsedText).toContain("Subagent · explorer");
		expect(collapsedText).toContain("[gemini-4-hydrogen · low]");
		expect(collapsedText).toContain("Subagent report line one.");
		expect(collapsedText).toContain("↑640");
		expect(collapsedText).toContain("↓210");
		expect(collapsedText).toContain("Ctrl+O or click to expand");

		await harness.pressKey("\x0f");
		await harness.flush();

		const expandedScreen = harness.screen();
		const expandedText = expandedScreen.text();
		expect(expandedText).toContain("Steps");
		expect(expandedText).toContain("read src/index.ts");
		expect(expandedText).toContain("grep registerSubagentFeature in src/");
		expect(expandedText).toContain("Subagent detailed finding line two.");
		expect(expandedText).toContain("Ctrl+O or click to collapse");

		const cardHeaderMatch = expandedScreen.findText("Subagent · explorer");
		expect(cardHeaderMatch).toBeDefined();
		await harness.mouseClick(cardHeaderMatch!.col + 2, cardHeaderMatch!.row);
		await harness.flush();

		const toggledScreen = harness.screen();
		expect(toggledScreen.text()).toContain("Ctrl+O or click to expand");
	});

	it("renders Markdown for subagent task and output in both collapsed preview and Ctrl+O expanded views", async () => {
		const fixtureDir = mkdtempSync(join(tmpdir(), "pi-subagent-markdown-"));
		tempDirs.push(fixtureDir);
		const mockScript = createMockPiChildScript(fixtureDir);

		setSubagentProcessLauncher({
			spawn(req: SubagentSpawnRequest) {
				return spawn(process.execPath, [mockScript, ...req.args], {
					cwd: req.cwd,
					env: {
						...req.env,
						MOCK_PI_SCENARIO: "markdown",
					},
					shell: false,
					stdio: ["ignore", "pipe", "pipe"],
				});
			},
		});

		const harness = await createInteractiveHarness({
			cwd: fixtureDir,
			responses: [
				fauxAssistantMessage([
					fauxToolCall("subagent", {
						agent: "explorer",
						task: "## Audit **core** `src/index.ts`\n\n- Check **exports**",
					}),
				]),
				fauxAssistantMessage([fauxText("Done inspecting.")]),
			],
		});
		disposables.push(harness);

		await harness.prompt("Audit core entrypoints");
		await harness.flush();

		const collapsedText = harness.screen().text();
		expect(collapsedText).toContain("Audit core src/index.ts");
		expect(collapsedText).not.toContain("## Audit");
		expect(collapsedText).not.toContain("**core**");
		expect(collapsedText).toContain("Summary");
		expect(collapsedText).not.toContain("## Summary");
		expect(collapsedText).toContain("Found clean code in src/index.ts.");
		expect(collapsedText).not.toContain("**clean**");

		await harness.pressKey("\x0f");
		await harness.flush();

		const expandedText = harness.screen().text();
		expect(expandedText).toContain("Audit core src/index.ts");
		expect(expandedText).toContain("Check exports");
		expect(expandedText).not.toContain("**exports**");
		expect(expandedText).toContain("Found clean code in src/index.ts.");
		expect(expandedText).toContain("const ready = true;");
	});
});

describe("Subagent integration — post-settle teardown and orphaned pipe guards", () => {
	const disposables: InteractiveHarness[] = [];
	const tempDirs: string[] = [];
	const orphanPids: number[] = [];

	beforeEach(() => {
		delete process.env.PI_UI_SUBAGENT_DEPTH;
		setSubagentDiscoveryRoots({ userClaudeAgentsDir: null, userPiAgentsDir: null });
	});

	afterEach(async () => {
		setSubagentDiscoveryRoots(undefined);
		setSubagentProcessLauncher(undefined);
		delete process.env.PI_UI_SUBAGENT_DEPTH;
		while (orphanPids.length > 0) {
			const pid = orphanPids.pop()!;
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				/* Уже завершён */
			}
		}
		while (disposables.length > 0) {
			await disposables.pop()!.dispose();
		}
		while (tempDirs.length > 0) {
			rmSync(tempDirs.pop()!, { recursive: true, force: true });
		}
	});

	function createLingeringChildScript(dir: string): string {
		const scriptPath = join(dir, "mock-pi-lingering.mjs");
		const code = `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";

const mode = process.env.MOCK_LINGER_MODE || "settled-open-handle";
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const usage = {
	input: 120,
	output: 40,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 160,
	cost: { input: 0.0005, output: 0.0005, cacheRead: 0, cacheWrite: 0, total: 0.001 },
};

if (mode === "settled-open-handle") {
	emit({
		type: "message_end",
		message: {
			role: "assistant",
			model: "gemini-4-hydrogen",
			stopReason: "stop",
			content: [{ type: "text", text: "Exploration finished cleanly." }],
			usage,
		},
	});
	emit({ type: "turn_end" });
	emit({ type: "agent_end", willRetry: false, messages: [] });
	emit({ type: "agent_settled", aborted: false });
	// Имитируем расширение с незакрытым handle/таймером: процесс не завершается сам после agent_settled.
	setInterval(() => {}, 60_000);
} else if (mode === "settled-error-open-handle") {
	emit({
		type: "message_end",
		message: {
			role: "assistant",
			model: "gemini-4-hydrogen",
			stopReason: "error",
			errorMessage: "Provider rate limited",
			content: [],
			usage,
		},
	});
	emit({ type: "turn_end" });
	emit({ type: "agent_end", willRetry: false, messages: [] });
	emit({ type: "agent_settled", aborted: false });
	setInterval(() => {}, 60_000);
} else if (mode === "exit-with-inherited-stdout") {
	emit({
		type: "message_end",
		message: {
			role: "assistant",
			model: "gemini-4-hydrogen",
			stopReason: "stop",
			content: [{ type: "text", text: "Result before orphaned grandchild." }],
			usage,
		},
	});
	emit({ type: "turn_end" });
	emit({ type: "agent_settled", aborted: false });
	const grandchild = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], {
		detached: true,
		stdio: ["ignore", 1, "ignore"],
	});
	if (process.env.MOCK_ORPHAN_PID_FILE && grandchild.pid) {
		writeFileSync(process.env.MOCK_ORPHAN_PID_FILE, String(grandchild.pid), "utf8");
	}
	grandchild.unref();
	process.exit(0);
}
`;
		writeFileSync(scriptPath, code, "utf8");
		return scriptPath;
	}

	it("completes and advances the parent turn when a child lingers after agent_settled", async () => {
		const fixtureDir = mkdtempSync(join(tmpdir(), "pi-subagent-linger-"));
		tempDirs.push(fixtureDir);
		const scriptPath = createLingeringChildScript(fixtureDir);

		setSubagentProcessLauncher({
			spawn(request) {
				return spawn(process.execPath, [scriptPath, ...request.args], {
					cwd: request.cwd,
					env: { ...request.env, MOCK_LINGER_MODE: "settled-open-handle" },
					shell: false,
					stdio: ["ignore", "pipe", "pipe"],
				});
			},
			settleExitGraceMs: 80,
			killEscalationMs: 120,
		});

		const harness = await createInteractiveHarness({
			cwd: fixtureDir,
			responses: [
				fauxAssistantMessage([
					fauxToolCall("subagent", {
						task: "Inspect lingering subagent behavior",
						agent: "explorer",
					}),
				]),
				fauxAssistantMessage([fauxText("Parent continued cleanly.")]),
			],
		});
		disposables.push(harness);

		const raceResult = await Promise.race([
			harness.prompt("Run explorer and continue").then(() => "completed"),
			new Promise<string>((resolve) => setTimeout(() => resolve("timed-out"), 2000)),
		]);

		expect(raceResult).toBe("completed");
		await harness.flush();

		const toolResults = harness.session.messages.filter((m) => m.role === "toolResult");
		expect(toolResults).toHaveLength(1);
		const result = toolResults[0] as {
			isError?: boolean;
			content: Array<{ type: string; text?: string }>;
			details?: { status?: string; errorMessage?: string };
		};
		expect(result.isError).toBe(false);
		expect(result.details?.status).toBe("completed");
		expect(result.details?.errorMessage).toBeUndefined();
		expect(result.content.map((c) => c.text ?? "").join("\n")).toContain(
			"Exploration finished cleanly.",
		);
		expect(harness.screen().text()).toContain("Parent continued cleanly.");
	});

	it("preserves LLM error status without fake signal error when a failed child lingers after agent_settled", async () => {
		const fixtureDir = mkdtempSync(join(tmpdir(), "pi-subagent-linger-err-"));
		tempDirs.push(fixtureDir);
		const scriptPath = createLingeringChildScript(fixtureDir);

		setSubagentProcessLauncher({
			spawn(request) {
				return spawn(process.execPath, [scriptPath, ...request.args], {
					cwd: request.cwd,
					env: { ...request.env, MOCK_LINGER_MODE: "settled-error-open-handle" },
					shell: false,
					stdio: ["ignore", "pipe", "pipe"],
				});
			},
			settleExitGraceMs: 80,
			killEscalationMs: 120,
		});

		const harness = await createInteractiveHarness({
			cwd: fixtureDir,
			responses: [
				fauxAssistantMessage([
					fauxToolCall("subagent", {
						task: "Inspect failed lingering subagent",
						agent: "explorer",
					}),
				]),
				fauxAssistantMessage([fauxText("Parent handled error.")]),
			],
		});
		disposables.push(harness);

		const raceResult = await Promise.race([
			harness.prompt("Run failing explorer").then(() => "completed"),
			new Promise<string>((resolve) => setTimeout(() => resolve("timed-out"), 2000)),
		]);

		expect(raceResult).toBe("completed");
		const toolResults = harness.session.messages.filter((m) => m.role === "toolResult");
		expect(toolResults).toHaveLength(1);
		const result = toolResults[0] as {
			isError?: boolean;
			content: Array<{ type: string; text?: string }>;
			details?: { status?: string; errorMessage?: string };
		};
		expect(result.isError).toBe(true);
		expect(result.details?.status).toBe("failed");
		expect(result.details?.errorMessage).toBe("Provider rate limited");
		const text = result.content.map((c) => c.text ?? "").join("\n");
		expect(text).toContain("Provider rate limited");
		expect(text).not.toContain("SIGTERM");
	});

	it("settles after child exit even if an orphaned grandchild keeps stdout open", async () => {
		const fixtureDir = mkdtempSync(join(tmpdir(), "pi-subagent-orphan-pipe-"));
		tempDirs.push(fixtureDir);
		const scriptPath = createLingeringChildScript(fixtureDir);
		const orphanPidFile = join(fixtureDir, "orphan.pid");

		setSubagentProcessLauncher({
			spawn(request) {
				return spawn(process.execPath, [scriptPath, ...request.args], {
					cwd: request.cwd,
					env: {
						...request.env,
						MOCK_LINGER_MODE: "exit-with-inherited-stdout",
						MOCK_ORPHAN_PID_FILE: orphanPidFile,
					},
					shell: false,
					stdio: ["ignore", "pipe", "pipe"],
				});
			},
			pipeCloseGraceMs: 80,
		});

		const harness = await createInteractiveHarness({
			cwd: fixtureDir,
			responses: [
				fauxAssistantMessage([
					fauxToolCall("subagent", {
						task: "Spawn grandchild inheriting stdout",
						agent: "explorer",
					}),
				]),
				fauxAssistantMessage([fauxText("Parent resumed after pipe timeout.")]),
			],
		});
		disposables.push(harness);

		const raceResult = await Promise.race([
			harness.prompt("Run explorer with orphaned pipe").then(() => "completed"),
			new Promise<string>((resolve) => setTimeout(() => resolve("timed-out"), 2000)),
		]);

		if (existsSync(orphanPidFile)) {
			const pid = Number.parseInt(readFileSync(orphanPidFile, "utf8").trim(), 10);
			if (Number.isFinite(pid) && pid > 0) orphanPids.push(pid);
		}

		expect(raceResult).toBe("completed");
		const toolResults = harness.session.messages.filter((m) => m.role === "toolResult");
		expect(toolResults).toHaveLength(1);
		const result = toolResults[0] as {
			isError?: boolean;
			content: Array<{ type: string; text?: string }>;
			details?: { status?: string };
		};
		expect(result.isError).toBe(false);
		expect(result.details?.status).toBe("completed");
		expect(result.content.map((c) => c.text ?? "").join("\n")).toContain(
			"Result before orphaned grandchild.",
		);
	});
});

describe("Subagent integration — discovery, trust gating, live catalog, and model-only exposure", () => {
	const disposables: InteractiveHarness[] = [];
	const tempDirs: string[] = [];

	beforeEach(() => {
		delete process.env.PI_UI_SUBAGENT_DEPTH;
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

	function createCapturingLauncher(fixtureDir: string): CapturedChildRun[] {
		const scriptPath = createMockPiChildScript(fixtureDir);
		const capturedRuns: CapturedChildRun[] = [];
		let spawnCount = 0;
		setSubagentProcessLauncher({
			spawn(request: SubagentSpawnRequest) {
				const runIndex = spawnCount++;
				const captureFile = join(fixtureDir, `capture-disc-${runIndex}.json`);
				const child = spawn(process.execPath, [scriptPath, ...request.args], {
					cwd: request.cwd,
					env: { ...request.env, MOCK_PI_CAPTURE_FILE: captureFile, MOCK_PI_SCENARIO: "simple" },
					shell: false,
					stdio: ["ignore", "pipe", "pipe"],
				});
				child.once("close", () => {
					if (existsSync(captureFile)) {
						capturedRuns.push(JSON.parse(readFileSync(captureFile, "utf8")) as CapturedChildRun);
					}
				});
				return child;
			},
		});
		return capturedRuns;
	}

	it("keeps subagent model-only so codemode ALL_TOOLS excludes it while model tool declarations include it", async () => {
		const fixtureDir = mkdtempSync(join(tmpdir(), "pi-subagent-model-only-"));
		tempDirs.push(fixtureDir);
		setSubagentDiscoveryRoots({ userClaudeAgentsDir: null, userPiAgentsDir: null });

		const harness = await createInteractiveHarness({
			cwd: fixtureDir,
			projectTrusted: true,
			extensionFactories: [createCodemodeExtension()],
			responses: [
				fauxAssistantMessage(
					[
						fauxToolCall("codemode", {
							code: "return JSON.stringify(ALL_TOOLS.map((t) => t.name));",
						}),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage([fauxText("Inspected codemode tools.")]),
			],
		});
		disposables.push(harness);
		harness.session.setActiveToolsByName([...harness.session.getActiveToolNames(), "codemode"]);

		await harness.prompt("Inspect available codemode tools");

		const modelToolNames = (harness.calls[0]?.tools ?? []).map((tool) => tool.name);
		expect(modelToolNames).toContain("subagent");
		expect(modelToolNames).toContain("codemode");

		const toolResults = harness.session.messages.filter((m) => m.role === "toolResult");
		expect(toolResults).toHaveLength(1);
		const cmText = (toolResults[0] as { content: Array<{ type: string; text?: string }> }).content
			.map((c) => c.text ?? "")
			.join("\n");
		const jsonMatch = cmText.match(/\[[\s\S]*\]/u);
		expect(jsonMatch).not.toBeNull();
		const codemodeToolNames = JSON.parse(jsonMatch![0]) as string[];
		expect(codemodeToolNames).not.toContain("subagent");
		expect(codemodeToolNames.length).toBeGreaterThan(0);
	});

	it("discovers cross-harness profiles with precedence, CLI normalization, malformed resilience, and model fallback vs override", async () => {
		const fixtureDir = mkdtempSync(join(tmpdir(), "pi-subagent-discovery-"));
		tempDirs.push(fixtureDir);
		const userClaudeDir = join(fixtureDir, "user-claude-agents");
		const userPiDir = join(fixtureDir, "user-pi-agents");
		const projectRoot = join(fixtureDir, "workspace");
		const nestedCwd = join(projectRoot, "packages", "app");
		mkdirSync(userClaudeDir, { recursive: true });
		mkdirSync(userPiDir, { recursive: true });
		mkdirSync(join(projectRoot, ".claude", "agents"), { recursive: true });
		mkdirSync(join(projectRoot, ".pi", "agents"), { recursive: true });
		mkdirSync(nestedCwd, { recursive: true });

		writeFileSync(
			join(userClaudeDir, "shared.md"),
			"---\nname: shared\ndescription: From user-claude\n---\nUser claude body",
			"utf8",
		);
		writeFileSync(
			join(userClaudeDir, "broken.md"),
			"---\nname: [unterminated\n---\nBroken body",
			"utf8",
		);
		writeFileSync(
			join(userPiDir, "shared.md"),
			"---\nname: shared\ndescription: From user-pi\n---\nUser pi body",
			"utf8",
		);
		const symlinkTarget = join(fixtureDir, "linked-helper.md");
		writeFileSync(
			symlinkTarget,
			"---\nname: helper\ndescription: Symlinked helper\n---\nHelper body",
			"utf8",
		);
		symlinkSync(symlinkTarget, join(userPiDir, "helper.md"));
		writeFileSync(
			join(projectRoot, ".claude", "agents", "shared.md"),
			"---\nname: shared\ndescription: From project-claude\n---\nProject claude body",
			"utf8",
		);
		writeFileSync(
			join(projectRoot, ".pi", "agents", "shared.md"),
			[
				"---",
				"name: shared",
				"description: From project-pi",
				"tools: Read, Glob, AskUserQuestion, subagent, Bash(git status)",
				"disallowedTools: Write, Edit",
				"permissionMode: plan",
				"omitClaudeMd: true",
				"mcp: false",
				"model: unknown-claude-opus-4-6",
				"thinking: high",
				"---",
				"Project pi winning prompt.",
			].join("\n"),
			"utf8",
		);

		setSubagentDiscoveryRoots({
			userClaudeAgentsDir: userClaudeDir,
			userPiAgentsDir: userPiDir,
		});
		const capturedRuns = createCapturingLauncher(fixtureDir);

		const harness = await createInteractiveHarness({
			cwd: nestedCwd,
			projectTrusted: true,
			thinkingLevel: "medium",
			models: [
				{ id: "gemini-4-neon", name: "Gemini 4 Neon", reasoning: true },
				{ id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", reasoning: false },
			],
			responses: [
				fauxAssistantMessage([fauxToolCall("subagent", { task: "Run shared", agent: "shared" })]),
				fauxAssistantMessage([fauxText("Done 1.")]),
				fauxAssistantMessage([
					fauxToolCall("subagent", {
						task: "Run shared with explicit model",
						agent: "shared",
						model: "hydrogen:low",
					}),
				]),
				fauxAssistantMessage([fauxText("Done 2.")]),
			],
		});
		disposables.push(harness);

		await harness.prompt("First delegated run");
		expect(harness.calls[0]?.systemPrompt).toContain("<available_subagents>");
		expect(harness.calls[0]?.systemPrompt).toContain("From project-pi");
		expect(harness.calls[0]?.systemPrompt).toContain("Symlinked helper");
		expect(harness.calls[0]?.systemPrompt).not.toContain("From project-claude");
		expect(harness.calls[0]?.systemPrompt).not.toContain("broken");

		expect(capturedRuns).toHaveLength(1);
		const firstRun = capturedRuns[0]!;
		expect(firstRun.args[firstRun.args.indexOf("--tools") + 1]).toBe("read,find,ls,bash,skill");
		expect(firstRun.args[firstRun.args.indexOf("--exclude-tools") + 1]).toBe(
			"subagent,ask_user_question,write,edit",
		);
		expect(firstRun.args).toContain("--plan");
		expect(firstRun.args).toContain("--no-context-files");
		expect(firstRun.args).toContain("--no-mcp");
		expect(firstRun.args[firstRun.args.indexOf("--model") + 1]).toMatch(/\/gemini-4-neon$/u);
		expect(firstRun.args[firstRun.args.indexOf("--thinking") + 1]).toBe("high");
		expect(firstRun.promptFileContent).toBe("Project pi winning prompt.");

		await harness.prompt("Second delegated run");
		expect(capturedRuns).toHaveLength(2);
		const secondRun = capturedRuns[1]!;
		expect(secondRun.args[secondRun.args.indexOf("--model") + 1]).toMatch(/\/gemini-4-hydrogen$/u);
		expect(secondRun.args[secondRun.args.indexOf("--thinking") + 1]).toBe("low");
	});

	it("loads user profiles while ignoring project profiles when workspace is untrusted", async () => {
		const fixtureDir = mkdtempSync(join(tmpdir(), "pi-subagent-untrusted-"));
		tempDirs.push(fixtureDir);
		const userClaudeDir = join(fixtureDir, "user-claude-agents");
		const userPiDir = join(fixtureDir, "user-pi-agents");
		const projectDir = join(fixtureDir, "untrusted-repo");
		mkdirSync(userClaudeDir, { recursive: true });
		mkdirSync(userPiDir, { recursive: true });
		mkdirSync(join(projectDir, ".claude", "agents"), { recursive: true });
		mkdirSync(join(projectDir, ".pi", "agents"), { recursive: true });

		writeFileSync(
			join(userClaudeDir, "user-only.md"),
			"---\nname: user-only\ndescription: Trusted user claude profile\n---\nUser claude prompt",
			"utf8",
		);
		writeFileSync(
			join(userPiDir, "pi-user.md"),
			"---\nname: pi-user\ndescription: Trusted user pi profile\n---\nUser pi prompt",
			"utf8",
		);
		writeFileSync(
			join(projectDir, ".claude", "agents", "proj-claude.md"),
			"---\nname: proj-claude\ndescription: Untrusted project claude profile\n---\nProj claude",
			"utf8",
		);
		writeFileSync(
			join(projectDir, ".pi", "agents", "proj-pi.md"),
			"---\nname: proj-pi\ndescription: Untrusted project pi profile\n---\nProj pi",
			"utf8",
		);

		setSubagentDiscoveryRoots({
			userClaudeAgentsDir: userClaudeDir,
			userPiAgentsDir: userPiDir,
		});
		const capturedRuns = createCapturingLauncher(fixtureDir);

		const harness = await createInteractiveHarness({
			cwd: projectDir,
			projectTrusted: false,
			responses: [
				fauxAssistantMessage([
					fauxToolCall("subagent", { task: "Try untrusted project profile", agent: "proj-pi" }),
				]),
				fauxAssistantMessage([fauxText("Rejected untrusted.")]),
				fauxAssistantMessage([
					fauxToolCall("subagent", { task: "Run user profile", agent: "user-only" }),
				]),
				fauxAssistantMessage([fauxText("Ran user profile.")]),
			],
		});
		disposables.push(harness);

		await harness.prompt("Attempt untrusted profile");
		const systemPrompt = harness.calls[0]?.systemPrompt ?? "";
		expect(systemPrompt).toContain("user-only");
		expect(systemPrompt).toContain("pi-user");
		expect(systemPrompt).not.toContain("proj-claude");
		expect(systemPrompt).not.toContain("proj-pi");

		const firstToolResult = harness.session.messages.find((m) => m.role === "toolResult") as {
			isError?: boolean;
			content: Array<{ type: string; text?: string }>;
		};
		expect(firstToolResult.isError).toBe(true);
		expect(firstToolResult.content.map((c) => c.text ?? "").join("\n")).toContain(
			'Unknown Agent Profile "proj-pi"',
		);
		expect(capturedRuns).toHaveLength(0);

		await harness.prompt("Run trusted user profile");
		expect(capturedRuns).toHaveLength(1);
		expect(capturedRuns[0]?.promptFileContent).toBe("User claude prompt");
	});

	it("refreshes <available_subagents> live on before_agent_start when profiles are added or edited mid-session", async () => {
		const fixtureDir = mkdtempSync(join(tmpdir(), "pi-subagent-live-refresh-"));
		tempDirs.push(fixtureDir);
		const piAgentsDir = join(fixtureDir, ".pi", "agents");
		mkdirSync(piAgentsDir, { recursive: true });
		writeFileSync(
			join(piAgentsDir, "auditor.md"),
			"---\nname: auditor\ndescription: Initial auditor description\n---\nAudit v1",
			"utf8",
		);

		setSubagentDiscoveryRoots({ userClaudeAgentsDir: null, userPiAgentsDir: null });

		const harness = await createInteractiveHarness({
			cwd: fixtureDir,
			projectTrusted: true,
			responses: [
				fauxAssistantMessage([fauxText("Turn 1 ok.")]),
				fauxAssistantMessage([fauxText("Turn 2 ok.")]),
			],
		});
		disposables.push(harness);

		await harness.prompt("Turn 1");
		const turn1Prompt = harness.calls[0]?.systemPrompt ?? "";
		expect(turn1Prompt).toContain("<available_subagents>");
		expect(turn1Prompt).toContain("auditor");
		expect(turn1Prompt).toContain("Initial auditor description");
		expect(turn1Prompt).not.toContain("reviewer");

		writeFileSync(
			join(piAgentsDir, "reviewer.md"),
			"---\nname: reviewer\ndescription: Fresh reviewer description\n---\nReview prompt",
			"utf8",
		);
		writeFileSync(
			join(piAgentsDir, "auditor.md"),
			"---\nname: auditor\ndescription: Updated auditor description\n---\nAudit v2",
			"utf8",
		);

		await harness.prompt("Turn 2");
		const turn2Prompt = harness.calls[1]?.systemPrompt ?? "";
		expect(turn2Prompt).toContain("<available_subagents>");
		expect(turn2Prompt).toContain("reviewer");
		expect(turn2Prompt).toContain("Fresh reviewer description");
		expect(turn2Prompt).toContain("Updated auditor description");
		expect(turn2Prompt).not.toContain("Initial auditor description");
	});

	it("surfaces [background] and [plan] [background] catalog badges alongside detached-wait tool guidance in systemPrompt and tool schema", async () => {
		const fixtureDir = mkdtempSync(join(tmpdir(), "pi-subagent-bg-guidance-"));
		tempDirs.push(fixtureDir);
		const piAgentsDir = join(fixtureDir, ".pi", "agents");
		mkdirSync(piAgentsDir, { recursive: true });
		writeFileSync(
			join(piAgentsDir, "deep-reviewer.md"),
			[
				"---",
				"name: deep-reviewer",
				"description: Deep diff reviewer",
				"model: carbon",
				"thinking: xhigh",
				"background: true",
				"---",
				"Review diffs thoroughly.",
			].join("\n"),
			"utf8",
		);
		writeFileSync(
			join(piAgentsDir, "plan-auditor.md"),
			[
				"---",
				"name: plan-auditor",
				"description: Plan and audit architecture",
				"permissionMode: plan",
				"background: true",
				"---",
				"Audit architecture in plan mode.",
			].join("\n"),
			"utf8",
		);

		setSubagentDiscoveryRoots({ userClaudeAgentsDir: null, userPiAgentsDir: null });

		const harness = await createInteractiveHarness({
			cwd: fixtureDir,
			projectTrusted: true,
			responses: [fauxAssistantMessage([fauxText("Inspected catalog and guidance.")])],
		});
		disposables.push(harness);

		await harness.prompt("Check available subagents");
		const call = harness.calls[0];
		const systemPrompt = call?.systemPrompt ?? "";
		expect(systemPrompt).toContain("- `deep-reviewer` [background]");
		expect(systemPrompt).toContain("- `plan-auditor` [plan] [background]");
		expect(systemPrompt).toContain("followUp");
		expect(systemPrompt).toContain("run_in_background: false");

		const subagentTool = call?.tools?.find((tool) => tool.name === "subagent");
		expect(subagentTool).toBeDefined();
		expect(subagentTool?.description).toContain("[background]");
		expect(subagentTool?.description).toContain("run_in_background: false");
		expect(subagentTool?.description).toContain("followUp");

		const paramsProps = (
			subagentTool?.parameters as
				| { properties?: { run_in_background?: { description?: string } } }
				| undefined
		)?.properties;
		const runInBgDesc = paramsProps?.run_in_background?.description ?? "";
		expect(runInBgDesc).toContain("[background]");
		expect(runInBgDesc).toContain("followUp");
		expect(runInBgDesc).toContain("false");
	});
});

