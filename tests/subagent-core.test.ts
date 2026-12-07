import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { vi } from "vitest";
import { registerSessionAction } from "../src/shared/ui-action-bridge.ts";
import {
	createSubagentCallComponent,
	createSubagentNotificationComponent,
	createSubagentResultComponent,
	type SubagentCardState,
} from "../src/features/subagent/card.ts";
import {
	beginBackgroundCompactionDeferral,
	bindBackgroundWakeupSender,
	cancelBackgroundRunByModel,
	endBackgroundCompactionDeferral,
	failBackgroundRunUnexpectedly,
	formatBackgroundAutoDetachText,
	getActiveBackgroundRunIds,
	createInitialBatchBackgroundDetails,
	getBackgroundListResult,
	getBackgroundStatusResult,
	getLiveBackgroundCardDetails,
	launchBackgroundRunInRegistry,
	resetBackgroundRunsForSessionBoundary,
	resumeBackgroundWakeupDelivery,
	settleBackgroundRunNaturally,
	stopBackgroundRunByUser,
	SUBAGENT_NOTIFICATION_CUSTOM_TYPE,
	subscribeBackgroundRun,
	suspendBackgroundRegistryForReload,
	syncBackgroundRegistrySession,
	updateBackgroundRunProgress,
} from "../src/features/subagent/background.ts";
import {
	BUILTIN_EXPLORER_PROFILE,
	buildSubagentCliArgs,
	createEmptySubagentUsage,
	createInitialStreamState,
	DEFAULT_MAX_TURNS,
	formatAvailableSubagentsCatalog,
	formatAvailableSubagentsSectionBody,
	formatSubagentFinalReport,
	isSubagentChildProcess,
	MAX_INLINE_OUTPUT_CHARS,
	mergeSubagentProfiles,
	normalizeThinkingLevel,
	parseSubagentProfileMarkdown,
	readSubagentDepth,
	reduceSubagentJsonEvent,
	resolveBuiltinSubagentProfile,
	resolveSubagentModelAndThinking,
	resolveSubagentProfile,
	selectCapabilityExtensionSpecs,
	SPILL_PREVIEW_CHARS,
	SUBAGENT_DEPTH_ENV,
	aggregateSubagentUsage,
	formatSubagentBatchReport,
	MAX_PARALLEL_SUBAGENT_TASKS,
	MAX_SUBAGENT_CONCURRENCY,
	normalizeSubagentToolInput,
	type ExtensionCapabilityDescriptor,
	type RawSubagentProfileDocument,
	type SubagentBatchDetails,
	type SubagentBatchItemDetails,
	type SubagentModelCandidate,
	type SubagentProfile,
	type SubagentRunDetails,
} from "../src/features/subagent/core.ts";
import { loadPackageThemes } from "./harness/index.ts";

describe("Subagent pure core — depth and built-in Agent Profiles", () => {
	it("detects subagent recursion depth from PI_UI_SUBAGENT_DEPTH", () => {
		expect(readSubagentDepth({})).toBe(0);
		expect(readSubagentDepth({ [SUBAGENT_DEPTH_ENV]: "" })).toBe(0);
		expect(readSubagentDepth({ [SUBAGENT_DEPTH_ENV]: "0" })).toBe(0);
		expect(readSubagentDepth({ [SUBAGENT_DEPTH_ENV]: "abc" })).toBe(0);
		expect(readSubagentDepth({ [SUBAGENT_DEPTH_ENV]: "1" })).toBe(1);
		expect(readSubagentDepth({ [SUBAGENT_DEPTH_ENV]: "3" })).toBe(3);

		expect(isSubagentChildProcess({})).toBe(false);
		expect(isSubagentChildProcess({ [SUBAGENT_DEPTH_ENV]: "0" })).toBe(false);
		expect(isSubagentChildProcess({ [SUBAGENT_DEPTH_ENV]: "1" })).toBe(true);
		expect(isSubagentChildProcess({ [SUBAGENT_DEPTH_ENV]: "2" })).toBe(true);
	});

	it("resolves omitted agent to general-purpose and explorer/explore to built-in read-only explorer profile", () => {
		const general = resolveBuiltinSubagentProfile(undefined);
		expect(general.ok).toBe(true);
		if (general.ok) {
			expect(general.roleLabel).toBe("general-purpose");
			expect(general.profile).toBeUndefined();
		}

		const blank = resolveBuiltinSubagentProfile("   ");
		expect(blank.ok).toBe(true);
		if (blank.ok) {
			expect(blank.roleLabel).toBe("general-purpose");
			expect(blank.profile).toBeUndefined();
		}

		for (const alias of ["explorer", "Explorer", "EXPLORE", " explore "]) {
			const resolved = resolveBuiltinSubagentProfile(alias);
			expect(resolved.ok).toBe(true);
			if (resolved.ok) {
				expect(resolved.roleLabel).toBe("explorer");
				expect(resolved.profile).toEqual(BUILTIN_EXPLORER_PROFILE);
				expect(resolved.profile?.tools).toEqual(["read", "grep", "find", "ls"]);
				expect(resolved.profile?.omitContextFiles).toBe(true);
				expect(resolved.profile?.model).toBeUndefined();
				expect(resolved.profile?.maxTurns).toBe(DEFAULT_MAX_TURNS);
			}
		}

		const unknown = resolveBuiltinSubagentProfile("nonexistent");
		expect(unknown.ok).toBe(false);
		if (!unknown.ok) {
			expect(unknown.error).toContain("nonexistent");
			expect(unknown.error).toContain("explorer");
		}
	});
});

describe("Subagent pure core — model and thinking resolution", () => {
	const catalog: readonly SubagentModelCandidate[] = [
		{ provider: "antigravity", id: "gemini-4-neon", name: "Gemini 4 Neon", reasoning: true },
		{ provider: "antigravity", id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", reasoning: false },
		{ provider: "antigravity", id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", reasoning: true },
		{ provider: "anthropic", id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", reasoning: true },
		{ provider: "anthropic", id: "claude-opus-4-6", name: "Claude Opus 4.6", reasoning: true },
		{ provider: "anthropic", id: "claude-haiku-4-5", name: "Claude Haiku 4.5", reasoning: false },
		{ provider: "xai", id: "grok-carbon-1", name: "Carbon Fast", reasoning: true },
		{ provider: "xai", id: "grok-astra-2", name: "Astra", reasoning: true },
		{ provider: "ollama", id: "qwen:32b", name: "Qwen 32B", reasoning: false },
	];

	const parentModel = catalog[0]!;

	it("normalizes canonical, shorthand, and numeric thinking levels", () => {
		expect(normalizeThinkingLevel("off")).toBe("off");
		expect(normalizeThinkingLevel("0")).toBe("off");
		expect(normalizeThinkingLevel("1")).toBe("minimal");
		expect(normalizeThinkingLevel("2")).toBe("low");
		expect(normalizeThinkingLevel("mid")).toBe("medium");
		expect(normalizeThinkingLevel("3")).toBe("medium");
		expect(normalizeThinkingLevel("4")).toBe("high");
		expect(normalizeThinkingLevel("HIGH")).toBe("high");
		expect(normalizeThinkingLevel("extra")).toBe("xhigh");
		expect(normalizeThinkingLevel("max")).toBe("max");
		expect(normalizeThinkingLevel("bogus")).toBeUndefined();
	});

	it("resolves exact provider/id, exact id with parent-provider affinity, aliases, and inline suffixes", () => {
		const exactFull = resolveSubagentModelAndThinking({
			callModel: "anthropic/claude-sonnet-4-5",
			parentModel,
			parentThinking: "medium",
			availableModels: catalog,
		});
		expect(exactFull).toMatchObject({
			ok: true,
			modelSpec: "anthropic/claude-sonnet-4-5",
			modelDisplay: "claude-sonnet-4-5",
			thinking: "medium",
		});

		const exactId = resolveSubagentModelAndThinking({
			callModel: "claude-sonnet-4-5",
			parentModel,
			parentThinking: "low",
			availableModels: catalog,
		});
		expect(exactId).toMatchObject({
			ok: true,
			modelSpec: "antigravity/claude-sonnet-4-5",
			thinking: "low",
		});

		const aliasHydrogen = resolveSubagentModelAndThinking({
			callModel: "hydrogen",
			parentModel,
			parentThinking: "high",
			availableModels: catalog,
		});
		expect(aliasHydrogen).toMatchObject({
			ok: true,
			modelSpec: "antigravity/gemini-4-hydrogen",
			thinking: "high",
		});

		const inlineSuffix = resolveSubagentModelAndThinking({
			callModel: "neon:high",
			parentModel,
			parentThinking: "low",
			availableModels: catalog,
		});
		expect(inlineSuffix).toMatchObject({
			ok: true,
			modelSpec: "antigravity/gemini-4-neon",
			thinking: "high",
		});

		const callThinkingOverridesInline = resolveSubagentModelAndThinking({
			callModel: "carbon:low",
			callThinking: "xhigh",
			parentModel,
			parentThinking: "medium",
			availableModels: catalog,
		});
		expect(callThinkingOverridesInline).toMatchObject({
			ok: true,
			modelSpec: "xai/grok-carbon-1",
			thinking: "xhigh",
		});

		const aliasAstra = resolveSubagentModelAndThinking({
			callModel: "astra",
			parentModel,
			availableModels: catalog,
		});
		expect(aliasAstra).toMatchObject({ ok: true, modelSpec: "xai/grok-astra-2" });

		const aliasOpus = resolveSubagentModelAndThinking({
			callModel: "opus",
			parentModel,
			availableModels: catalog,
		});
		expect(aliasOpus).toMatchObject({ ok: true, modelSpec: "anthropic/claude-opus-4-6" });

		const aliasHaiku = resolveSubagentModelAndThinking({
			callModel: "haiku",
			parentModel,
			availableModels: catalog,
		});
		expect(aliasHaiku).toMatchObject({ ok: true, modelSpec: "anthropic/claude-haiku-4-5" });

		const tagWithColon = resolveSubagentModelAndThinking({
			callModel: "ollama/qwen:32b",
			parentModel,
			parentThinking: "low",
			availableModels: catalog,
		});
		expect(tagWithColon).toMatchObject({
			ok: true,
			modelSpec: "ollama/qwen:32b",
			thinking: "low",
		});
	});

	it("supports inherit, parent fallback on unmatched profile model, and fails fast on unknown explicit call model or thinking", () => {
		const inherited = resolveSubagentModelAndThinking({
			callModel: "inherit:high",
			profileModel: "haiku",
			parentModel,
			parentThinking: "low",
			availableModels: catalog,
		});
		expect(inherited).toMatchObject({
			ok: true,
			modelSpec: "antigravity/gemini-4-neon",
			thinking: "high",
		});

		const profileFallback = resolveSubagentModelAndThinking({
			profileModel: "nonexistent-community-model",
			profileThinking: "medium",
			parentModel,
			parentThinking: "low",
			availableModels: catalog,
		});
		expect(profileFallback).toMatchObject({
			ok: true,
			modelSpec: "antigravity/gemini-4-neon",
			thinking: "medium",
		});

		const unknownCall = resolveSubagentModelAndThinking({
			callModel: "does-not-exist",
			parentModel,
			availableModels: catalog,
		});
		expect(unknownCall.ok).toBe(false);
		if (!unknownCall.ok) {
			expect(unknownCall.error).toContain("does-not-exist");
			expect(unknownCall.error).toContain("antigravity/gemini-4-neon");
			expect(unknownCall.error).toContain("anthropic/claude-opus-4-6");
		}

		const badThinking = resolveSubagentModelAndThinking({
			callThinking: "turbo",
			parentModel,
			availableModels: catalog,
		});
		expect(badThinking.ok).toBe(false);
		if (!badThinking.ok) {
			expect(badThinking.error).toContain("turbo");
			expect(badThinking.error).toContain("high");
		}
	});
});

describe("Subagent pure core — capability filtering and child CLI arguments", () => {
	it("selects only capability-bearing extensions and skips UI-only and synthetic inline extensions", () => {
		const descriptors: readonly ExtensionCapabilityDescriptor[] = [
			{
				path: "builtin:codemode",
				resolvedPath: "builtin:codemode",
				hasProvider: false,
				hasMcpServer: false,
				toolCount: 1,
				hasToolCallHandler: false,
				hasPlanFlag: false,
			},
			{
				path: "builtin:tool-search",
				resolvedPath: "builtin:tool-search",
				hasProvider: false,
				hasMcpServer: false,
				toolCount: 1,
				hasToolCallHandler: false,
				hasPlanFlag: false,
			},
			{
				path: "builtin:mcp",
				resolvedPath: "builtin:mcp",
				hasProvider: false,
				hasMcpServer: false,
				toolCount: 0,
				hasToolCallHandler: false,
				hasPlanFlag: false,
			},
			{
				path: "/ext/provider-bridge.ts",
				resolvedPath: "/real/ext/provider-bridge.ts",
				hasProvider: true,
				hasMcpServer: false,
				toolCount: 0,
				hasToolCallHandler: false,
				hasPlanFlag: false,
			},
			{
				path: "/ext/terminal-pane-notifier.ts",
				resolvedPath: "/real/ext/terminal-pane-notifier.ts",
				hasProvider: false,
				hasMcpServer: false,
				toolCount: 0,
				hasToolCallHandler: false,
				hasPlanFlag: false,
			},
			{
				path: "/ext/custom-footer.ts",
				resolvedPath: "/real/ext/custom-footer.ts",
				hasProvider: false,
				hasMcpServer: false,
				toolCount: 0,
				hasToolCallHandler: false,
				hasPlanFlag: false,
			},
			{
				path: "/ext/pi-ui/src/index.ts",
				resolvedPath: "/real/ext/pi-ui/src/index.ts",
				hasProvider: false,
				hasMcpServer: false,
				toolCount: 2,
				hasToolCallHandler: true,
				hasPlanFlag: true,
			},
			{
				path: "/ext/security-guard.ts",
				resolvedPath: "/real/ext/security-guard.ts",
				hasProvider: false,
				hasMcpServer: false,
				toolCount: 0,
				hasToolCallHandler: true,
				hasPlanFlag: false,
			},
			{
				path: "/ext/mcp-register.ts",
				resolvedPath: "/real/ext/mcp-register.ts",
				hasProvider: false,
				hasMcpServer: true,
				toolCount: 0,
				hasToolCallHandler: false,
				hasPlanFlag: false,
			},
			{
				path: "<inline:test-provider>",
				resolvedPath: "<inline:test-provider>",
				hasProvider: true,
				hasMcpServer: false,
				toolCount: 1,
				hasToolCallHandler: false,
				hasPlanFlag: false,
			},
		];

		expect(selectCapabilityExtensionSpecs(descriptors)).toEqual([
			"builtin:codemode",
			"builtin:tool-search",
			"builtin:mcp",
			"/real/ext/provider-bridge.ts",
			"/real/ext/pi-ui/src/index.ts",
			"/real/ext/security-guard.ts",
			"/real/ext/mcp-register.ts",
		]);

		expect(selectCapabilityExtensionSpecs(descriptors, { disableMcp: true })).not.toContain(
			"builtin:mcp",
		);
	});

	it("builds isolated child CLI flags for explorer, general-purpose, and Plan mode propagation", () => {
		const explorerArgs = buildSubagentCliArgs({
			task: "@src/index.ts inspect entrypoints",
			profile: BUILTIN_EXPLORER_PROFILE,
			capabilityExtensions: ["builtin:codemode", "builtin:mcp", "/ext/pi-ui/src/index.ts"],
			modelSpec: "antigravity/gemini-4-hydrogen",
			thinking: "low",
			planMode: true,
			appendSystemPromptPath: "/tmp/explorer-prompt.md",
		});

		expect(explorerArgs).toEqual([
			"--mode",
			"json",
			"-p",
			"--no-session",
			"--no-themes",
			"--no-prompt-templates",
			"--no-extensions",
			"-e",
			"builtin:codemode",
			"-e",
			"builtin:mcp",
			"-e",
			"/ext/pi-ui/src/index.ts",
			"--exclude-tools",
			"subagent,ask_user_question",
			"--tools",
			"read,grep,find,ls",
			"--no-context-files",
			"--plan",
			"--model",
			"antigravity/gemini-4-hydrogen",
			"--thinking",
			"low",
			"--append-system-prompt",
			"/tmp/explorer-prompt.md",
			"--",
			"Task: @src/index.ts inspect entrypoints",
		]);
		expect(explorerArgs).not.toContain("--no-mcp");

		const generalArgs = buildSubagentCliArgs({
			task: "Run tests and fix failures",
			capabilityExtensions: ["/ext/provider.ts"],
			planMode: false,
		});
		expect(generalArgs).not.toContain("--tools");
		expect(generalArgs).not.toContain("--no-context-files");
		expect(generalArgs).not.toContain("--plan");
		expect(generalArgs).toContain("--exclude-tools");
		expect(generalArgs[generalArgs.indexOf("--exclude-tools") + 1]).toBe(
			"subagent,ask_user_question",
		);
	});
});

describe("Subagent pure core — NDJSON stream reducer, maxTurns, and output spill", () => {
	it("accumulates live tool steps, turns, usage, final text, and triggers maxTurns stop", () => {
		let state = createInitialStreamState(2);

		let step = reduceSubagentJsonEvent(state, {
			type: "tool_execution_start",
			toolCallId: "tc-1",
			toolName: "read",
			args: { path: "src/index.ts" },
		});
		state = step.state;
		expect(step.changed).toBe(true);
		expect(step.shouldStopForMaxTurns).toBe(false);
		expect(state.toolCalls).toBe(1);
		expect(state.activeTool).toEqual({
			id: "tc-1",
			toolName: "read",
			summary: "read src/index.ts",
			status: "running",
		});

		step = reduceSubagentJsonEvent(state, {
			type: "tool_execution_end",
			toolCallId: "tc-1",
			toolName: "read",
			isError: false,
		});
		state = step.state;
		expect(state.activeTool).toBeUndefined();
		expect(state.steps).toHaveLength(1);
		expect(state.steps[0]?.status).toBe("done");

		step = reduceSubagentJsonEvent(state, {
			type: "message_end",
			message: {
				role: "assistant",
				model: "gemini-4-neon",
				stopReason: "toolUse",
				content: [{ type: "text", text: "Partial findings from turn 1." }],
				usage: {
					input: 400,
					output: 120,
					cacheRead: 50,
					cacheWrite: 10,
					totalTokens: 580,
					cost: { input: 0.001, output: 0.002, cacheRead: 0.0001, cacheWrite: 0.0002, total: 0.0033 },
				},
			},
		});
		state = step.state;
		expect(state.usage.input).toBe(400);
		expect(state.usage.output).toBe(120);
		expect(state.usage.totalTokens).toBe(580);
		expect(state.usage.cost.total).toBeCloseTo(0.0033, 6);
		expect(state.finalOutput).toBe("Partial findings from turn 1.");

		step = reduceSubagentJsonEvent(state, { type: "turn_end" });
		state = step.state;
		expect(state.turns).toBe(1);
		expect(step.shouldStopForMaxTurns).toBe(false);

		step = reduceSubagentJsonEvent(state, {
			type: "message_end",
			message: {
				role: "assistant",
				model: "gemini-4-neon",
				stopReason: "toolUse",
				content: [{ type: "text", text: "Turn 2 findings." }],
				usage: {
					input: 600,
					output: 200,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 800,
					cost: { input: 0.0015, output: 0.003, cacheRead: 0, cacheWrite: 0, total: 0.0045 },
				},
			},
		});
		state = step.state;

		step = reduceSubagentJsonEvent(state, { type: "turn_end" });
		state = step.state;
		expect(state.turns).toBe(2);
		expect(step.shouldStopForMaxTurns).toBe(true);
		expect(state.usage.input).toBe(1000);
		expect(state.usage.output).toBe(320);
		expect(state.usage.cost.total).toBeCloseTo(0.0078, 6);

		/* Если ассистент штатно завершился (`stopReason: "stop"`) ровно на предельном ходу, лимит не срабатывает */
		let cleanFinish = createInitialStreamState(1);
		cleanFinish = reduceSubagentJsonEvent(cleanFinish, {
			type: "message_end",
			message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Done." }] },
		}).state;
		const finalTurn = reduceSubagentJsonEvent(cleanFinish, { type: "turn_end" });
		expect(finalTurn.shouldStopForMaxTurns).toBe(false);
	});

	it("returns reports up to 100,000 chars verbatim and spills larger reports to a persisted-output preview", () => {
		const exactLimit = "a".repeat(MAX_INLINE_OUTPUT_CHARS);
		let spilledText: string | undefined;
		const inlineReport = formatSubagentFinalReport({
			status: "completed",
			finalOutput: exactLimit,
			maxTurns: DEFAULT_MAX_TURNS,
			persistOutput: (full) => {
				spilledText = full;
				return "/tmp/never-called.md";
			},
		});
		expect(inlineReport.text).toBe(exactLimit);
		expect(inlineReport.persistedOutputPath).toBeUndefined();
		expect(spilledText).toBeUndefined();

		const oversized = `${"B".repeat(SPILL_PREVIEW_CHARS)}${"C".repeat(MAX_INLINE_OUTPUT_CHARS - SPILL_PREVIEW_CHARS + 50)}`;
		const spilledReport = formatSubagentFinalReport({
			status: "completed",
			finalOutput: oversized,
			maxTurns: DEFAULT_MAX_TURNS,
			persistOutput: (full) => {
				spilledText = full;
				return "/tmp/pi-subagent-spill/output.md";
			},
		});
		expect(spilledText).toBe(oversized);
		expect(spilledReport.persistedOutputPath).toBe("/tmp/pi-subagent-spill/output.md");
		expect(spilledReport.totalOutputChars).toBe(oversized.length);
		expect(spilledReport.text).toContain("<persisted-output>");
		expect(spilledReport.text).toContain("</persisted-output>");
		expect(spilledReport.text).toContain("/tmp/pi-subagent-spill/output.md");
		expect(spilledReport.text).toContain("B".repeat(100));
		expect(spilledReport.text).not.toContain("C".repeat(50));
	});

	it("formats explicit max-turns notice and failure diagnostics cleanly", () => {
		const maxTurnsReport = formatSubagentFinalReport({
			status: "max-turns",
			finalOutput: "Gathered partial analysis.",
			maxTurns: 200,
			persistOutput: () => "/tmp/unused.md",
		});
		expect(maxTurnsReport.text).toContain("Gathered partial analysis.");
		expect(maxTurnsReport.text).toContain("200");
		expect(maxTurnsReport.text.toLowerCase()).toContain("max");

		const failedReport = formatSubagentFinalReport({
			status: "failed",
			finalOutput: "",
			exitCode: 1,
			stderr: "Provider auth expired",
			maxTurns: 200,
			persistOutput: () => "/tmp/unused.md",
		});
		expect(failedReport.text).toContain("exit code 1");
		expect(failedReport.text).toContain("Provider auth expired");
	});
});

describe("Subagent card renderer — collapsed, running, and expanded views", () => {
	it("renders localized labels, [model · thinking] badge, live tool progress, usage, and expanded history with stable caching", async () => {
		const { dark, light } = await loadPackageThemes();
		const state: SubagentCardState = {};

		const runningDetails: SubagentRunDetails = {
			agent: "explorer",
			roleLabel: "explorer",
			task: "Audit extension loading and document every entry point across the repository",
			cwd: "/repo",
			status: "running",
			resolvedModel: "gemini-4-hydrogen",
			resolvedModelSpec: "antigravity/gemini-4-hydrogen",
			resolvedThinking: "low",
			planMode: true,
			activeTool: {
				id: "tc-2",
				toolName: "grep",
				summary: "grep registerTool in src/",
				status: "running",
			},
			steps: [
				{ id: "tc-1", toolName: "read", summary: "read src/index.ts", status: "done" },
				{ id: "tc-2", toolName: "grep", summary: "grep registerTool in src/", status: "running" },
			],
			turns: 1,
			maxTurns: 200,
			toolCalls: 2,
			elapsedMs: 1450,
			usage: createEmptySubagentUsage(),
			finalOutput: "",
			stoppedAtMaxTurns: false,
			totalOutputChars: 0,
		};

		const callComp = createSubagentCallComponent(
			{ task: runningDetails.task, agent: "explorer" },
			dark,
			state,
		);
		const runningResComp = createSubagentResultComponent(
			runningDetails,
			{ expanded: false, isPartial: true },
			dark,
			state,
		);
		const runningText = [...callComp.render(100), ...runningResComp.render(100)]
			.map((line) => stripTerminalSequences(line))
			.join("\n");

		expect(runningText).toContain("Subagent · explorer");
		expect(runningText).toContain("[gemini-4-hydrogen · low]");
		expect(runningText).toContain("[Plan]");
		expect(runningText).toContain("grep registerTool in src/");
		expect(runningText).toContain("1 turn");
		expect(runningText).toContain("2 tools");

		const completedDetails: SubagentRunDetails = {
			...runningDetails,
			status: "completed",
			activeTool: undefined,
			steps: [
				{ id: "tc-1", toolName: "read", summary: "read src/index.ts", status: "done" },
				{ id: "tc-2", toolName: "grep", summary: "grep registerTool in src/", status: "done" },
			],
			turns: 2,
			elapsedMs: 2600,
			usage: {
				input: 1250,
				output: 420,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 1670,
				cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
			},
			finalOutput: "Line 1: src/index.ts registers all features.\nLine 2: subagent lives in src/features/subagent/.",
			totalOutputChars: 92,
		};

		const collapsedResComp = createSubagentResultComponent(
			completedDetails,
			{ expanded: false, isPartial: false },
			light,
			state,
		);
		const collapsedCallComp = createSubagentCallComponent(
			{ task: completedDetails.task, agent: "explorer" },
			light,
			state,
		);
		const collapsedLines1 = collapsedResComp.render(100);
		const collapsedLines2 = collapsedResComp.render(100);
		expect(collapsedLines1).toBe(collapsedLines2);

		const collapsedText = [...collapsedCallComp.render(100), ...collapsedLines1]
			.map((line) => stripTerminalSequences(line))
			.join("\n");
		expect(collapsedText).toContain("Subagent · explorer");
		expect(collapsedText).toContain("[gemini-4-hydrogen · low]");
		expect(collapsedText).toContain("Line 1: src/index.ts registers all features.");
		expect(collapsedText).toContain("2.6s");
		expect(collapsedText).toContain("↑1.3k");
		expect(collapsedText).toContain("↓420");
		expect(collapsedText).toContain("Ctrl+O or click to expand");

		const expandedResComp = createSubagentResultComponent(
			completedDetails,
			{ expanded: true, isPartial: false },
			dark,
			state,
		);
		const expandedText = expandedResComp
			.render(100)
			.map((line) => stripTerminalSequences(line))
			.join("\n");
		expect(expandedText).toContain("Task");
		expect(expandedText).toContain("Steps");
		expect(expandedText).toContain("read src/index.ts");
		expect(expandedText).toContain("grep registerTool in src/");
		expect(expandedText).toContain("Output");
		expect(expandedText).toContain("Line 2: subagent lives in src/features/subagent/.");
		expect(expandedText).toContain("Ctrl+O or click to collapse");
	});
});

describe("Subagent pure core — agent_settled stream lifecycle", () => {
	it("marks stream state as settled on agent_settled and resets it if a new run begins", () => {
		let state = createInitialStreamState(10);
		expect(state.settled).toBe(false);
		expect(state.settledAborted).toBe(false);

		state = reduceSubagentJsonEvent(state, {
			type: "tool_execution_start",
			toolCallId: "tc-1",
			toolName: "read",
			args: { path: "src/index.ts" },
		}).state;
		expect(state.activeTool?.id).toBe("tc-1");

		const settledRes = reduceSubagentJsonEvent(state, {
			type: "agent_settled",
			aborted: false,
		});
		expect(settledRes.state.settled).toBe(true);
		expect(settledRes.state.settledAborted).toBe(false);
		expect(settledRes.state.activeTool).toBeUndefined();
		expect(settledRes.changed).toBe(true);

		const resumed = reduceSubagentJsonEvent(settledRes.state, {
			type: "agent_start",
		});
		expect(resumed.state.settled).toBe(false);
		expect(resumed.state.settledAborted).toBe(false);

		const abortedSettled = reduceSubagentJsonEvent(resumed.state, {
			type: "agent_settled",
			aborted: true,
		});
		expect(abortedSettled.state.settled).toBe(true);
		expect(abortedSettled.state.settledAborted).toBe(true);
	});
});

describe("Subagent pure core — Markdown Agent Profile parsing and normalization", () => {
	it("parses Claude Code, community CLI, and Pi markdown dialects with full field and tool normalization", () => {
		const claudeProfile = parseSubagentProfileMarkdown({
			filePath: "/home/dev/.claude/agents/security-reviewer.md",
			source: "user-claude",
			content: [
				"---",
				"name: security-reviewer",
				"description: Audits diffs for security regressions",
				'tools: "Read(src/**), Grep, Glob, Bash(git diff *), Write, Edit"',
				'disallowedTools: "Write, Edit, mcp__*"',
				"model: sonnet",
				"effort: high",
				"maxTurns: 40",
				"permissionMode: plan",
				"omitClaudeMd: true",
				"mcpServers: []",
				"color: blue",
				"unknownCommunityFlag: yes",
				"---",
				"",
				"You audit changes for security issues.",
				"Focus on injection and auth bypasses.",
			].join("\n"),
		});

		expect(claudeProfile).toEqual<SubagentProfile>({
			name: "security-reviewer",
			description: "Audits diffs for security regressions",
			tools: ["read", "grep", "find", "ls", "bash"],
			excludeTools: ["write", "edit", "mcp__*"],
			model: "sonnet",
			thinking: "high",
			maxTurns: 40,
			permissionMode: "plan",
			omitContextFiles: true,
			disableMcp: true,
			systemPrompt: "You audit changes for security issues.\nFocus on injection and auth bypasses.",
			source: "user-claude",
			filePath: "/home/dev/.claude/agents/security-reviewer.md",
		});

		const cliArgs = buildSubagentCliArgs({
			task: "Audit auth middleware",
			profile: claudeProfile,
			capabilityExtensions: ["builtin:codemode"],
			modelSpec: "anthropic/claude-sonnet-4-5",
			thinking: claudeProfile?.thinking,
			planMode: false,
			appendSystemPromptPath: "/tmp/security-reviewer.md",
		});

		expect(cliArgs).toContain("--tools");
		expect(cliArgs[cliArgs.indexOf("--tools") + 1]).toBe("read,grep,find,ls,bash");
		expect(cliArgs[cliArgs.indexOf("--exclude-tools") + 1]).toBe(
			"subagent,ask_user_question,write,edit,mcp__*",
		);
		expect(cliArgs).toContain("--plan");
		expect(cliArgs).toContain("--no-context-files");
		expect(cliArgs).toContain("--no-mcp");
		expect(cliArgs[cliArgs.indexOf("--append-system-prompt") + 1]).toBe(
			"/tmp/security-reviewer.md",
		);
	});

	it("maps case-insensitive vendor tool aliases, wildcard tools, numeric effort, and alternate frontmatter keys", () => {
		const vendorAliases = parseSubagentProfileMarkdown({
			filePath: "/repo/.pi/agents/polyglot-helper.md",
			source: "project-pi",
			content: [
				"---",
				"when_to_use: Refactoring with full cross-harness tool spellings",
				"allowedTools:",
				"  - read_file",
				"  - write_file",
				"  - MultiEdit",
				"  - FileEdit",
				"  - run_terminal_cmd",
				"  - run_terminal_command",
				"  - LS",
				"  - list_dir",
				"  - WebSearch",
				"  - custom_tool(scope)",
				"disallowed-tools:",
				"  - Bash(rm *)",
				"  - mcp__prod__*",
				"model: inherit",
				"reasoning_effort: 3",
				"max_turns: 25",
				"permission_mode: plan",
				"agents_md: false",
				"mcp: false",
				"---",
				"Inspect carefully.",
			].join("\n"),
		});

		expect(vendorAliases).toMatchObject({
			name: "polyglot-helper",
			description: "Refactoring with full cross-harness tool spellings",
			tools: ["read", "write", "edit", "ls", "web_search", "custom_tool"],
			excludeTools: ["bash", "mcp__prod__*"],
			thinking: "medium",
			maxTurns: 25,
			permissionMode: "plan",
			omitContextFiles: true,
			disableMcp: true,
			systemPrompt: "Inspect carefully.",
			source: "project-pi",
		});
		expect(vendorAliases?.model).toBeUndefined();

		const wildcardTools = parseSubagentProfileMarkdown({
			filePath: "/home/dev/.pi/agent/agents/generalist.md",
			source: "user-pi",
			content: [
				"---",
				"whenToUse: General helper with wildcard tools",
				'allowed-tools: "*"',
				"thinking: 0",
				"mcpServers: false",
				"---",
				"Do great work.",
			].join("\n"),
		});

		expect(wildcardTools).toMatchObject({
			name: "generalist",
			description: "General helper with wildcard tools",
			thinking: "off",
			disableMcp: true,
		});
		expect(wildcardTools?.tools).toBeUndefined();

		const kebabDesc = parseSubagentProfileMarkdown({
			filePath: "/home/dev/.pi/agent/agents/triager.md",
			source: "user-pi",
			content: [
				"---",
				"when-to-use: Triage incoming issues",
				"effort: 4",
				"mcpServers:",
				"  - github",
				"---",
				"Triage quickly.",
			].join("\n"),
		});

		expect(kebabDesc).toMatchObject({
			name: "triager",
			description: "Triage incoming issues",
			thinking: "high",
		});
		expect(kebabDesc?.disableMcp).toBeUndefined();

		const readmeWithoutName = parseSubagentProfileMarkdown({
			filePath: "/home/dev/.claude/agents/README.md",
			source: "user-claude",
			content: ["---", "description: Directory guide", "---", "Not an agent."].join("\n"),
		});
		expect(readmeWithoutName).toBeUndefined();

		const readmeWithExplicitName = parseSubagentProfileMarkdown({
			filePath: "/home/dev/.claude/agents/README.md",
			source: "user-claude",
			content: ["---", "name: doc-agent", "description: Explicit name wins", "---", "Body."].join(
				"\n",
			),
		});
		expect(readmeWithExplicitName?.name).toBe("doc-agent");
	});

	it("returns undefined without throwing on malformed YAML, unclosed fences, or missing frontmatter", () => {
		const malformedYaml = parseSubagentProfileMarkdown({
			filePath: "/agents/broken.md",
			source: "user-pi",
			content: ["---", "name: broken", "tools: [Read, Write", "---", "Body"].join("\n"),
		});
		expect(malformedYaml).toBeUndefined();

		const unclosedFence = parseSubagentProfileMarkdown({
			filePath: "/agents/unclosed.md",
			source: "user-pi",
			content: ["---", "name: unclosed", "description: missing end fence", "Body text"].join("\n"),
		});
		expect(unclosedFence).toBeUndefined();

		const noFrontmatter = parseSubagentProfileMarkdown({
			filePath: "/agents/plain.md",
			source: "user-pi",
			content: "# Plain markdown\n\nNo frontmatter block here.",
		});
		expect(noFrontmatter).toBeUndefined();

		const nonObjectFrontmatter = parseSubagentProfileMarkdown({
			filePath: "/agents/list.md",
			source: "user-pi",
			content: ["---", "- item1", "- item2", "---", "Body"].join("\n"),
		});
		expect(nonObjectFrontmatter).toBeUndefined();
	});

	it("parses strict YAML boolean background: true while ignoring false, non-boolean scalars, and untrusted project overrides", () => {
		const trueProfile = parseSubagentProfileMarkdown({
			filePath: "/home/dev/.pi/agent/agents/deep-reviewer.md",
			source: "user-pi",
			content: [
				"---",
				"name: deep-reviewer",
				"description: Deep reasoning code reviewer",
				"model: carbon",
				"thinking: high",
				"background: true",
				"---",
				"Review thoroughly.",
			].join("\n"),
		});
		expect(trueProfile).toMatchObject({
			name: "deep-reviewer",
			background: true,
		});

		for (const rawLine of [
			"background: false",
			'background: "true"',
			"background: 'true'",
			"background: 1",
			"background: yes_please",
			"",
		]) {
			const parsed = parseSubagentProfileMarkdown({
				filePath: "/home/dev/.claude/agents/sync-helper.md",
				source: "user-claude",
				content: [
					"---",
					"name: sync-helper",
					"description: Synchronous helper",
					...(rawLine ? [rawLine] : []),
					"---",
					"Run synchronously.",
				].join("\n"),
			});
			expect(parsed).toBeDefined();
			expect(parsed).not.toHaveProperty("background");
		}

		const precedenceDocs: readonly RawSubagentProfileDocument[] = [
			{
				filePath: "/home/dev/.claude/agents/auditor.md",
				source: "user-claude",
				content: "---\nname: auditor\ndescription: User claude auditor\nbackground: true\n---\nA",
			},
			{
				filePath: "/home/dev/.pi/agent/agents/auditor.md",
				source: "user-pi",
				content: "---\nname: auditor\ndescription: User pi sync override\nbackground: false\n---\nB",
			},
			{
				filePath: "/repo/.claude/agents/auditor.md",
				source: "project-claude",
				content: "---\nname: auditor\ndescription: Project claude bg\nbackground: true\n---\nC",
			},
		];

		const untrusted = mergeSubagentProfiles(precedenceDocs, { projectTrusted: false });
		const untrustedAuditor = resolveSubagentProfile("auditor", untrusted);
		expect(untrustedAuditor.ok).toBe(true);
		if (untrustedAuditor.ok) {
			expect(untrustedAuditor.profile?.source).toBe("user-pi");
			expect(untrustedAuditor.profile?.background).toBeUndefined();
		}

		const trusted = mergeSubagentProfiles(precedenceDocs, { projectTrusted: true });
		const trustedAuditor = resolveSubagentProfile("auditor", trusted);
		expect(trustedAuditor.ok).toBe(true);
		if (trustedAuditor.ok) {
			expect(trustedAuditor.profile?.source).toBe("project-claude");
			expect(trustedAuditor.profile?.background).toBe(true);
		}
	});
});

describe("Subagent pure core — profile precedence, trust gating, resolution, and catalog", () => {
	const makeDoc = (
		source: RawSubagentProfileDocument["source"],
		name: string,
		description: string,
		extraFrontmatter = "",
	): RawSubagentProfileDocument => ({
		filePath: `/virtual/${source}/${name}.md`,
		source,
		content: [
			"---",
			`name: ${name}`,
			`description: ${description}`,
			...(extraFrontmatter ? [extraFrontmatter] : []),
			"---",
			`Prompt for ${name} from ${source}`,
		].join("\n"),
	});

	it("merges profiles with precedence builtin < user-claude < user-pi < project-claude < project-pi and enforces projectTrusted", () => {
		const docs: readonly RawSubagentProfileDocument[] = [
			makeDoc("project-pi", "Reviewer", "Project Pi reviewer", "model: opus"),
			makeDoc("user-claude", "reviewer", "User Claude reviewer", "model: haiku"),
			makeDoc("project-claude", "REVIEWER", "Project Claude reviewer", "model: sonnet"),
			makeDoc("user-pi", "reviewer", "User Pi reviewer", "model: neon"),
			makeDoc("user-claude", "Explorer", "User Claude custom explorer", "tools: Read, Grep"),
			makeDoc("project-claude", "only-project-claude", "Claude project agent"),
			makeDoc("project-pi", "only-project-pi", "Pi project agent"),
			{
				filePath: "/virtual/user-pi/malformed.md",
				source: "user-pi",
				content: "---\nname: [broken\n---\nignored",
			},
		];

		const trusted = mergeSubagentProfiles(docs, { projectTrusted: true });
		expect(resolveSubagentProfile("reviewer", trusted)).toMatchObject({
			ok: true,
			roleLabel: "Reviewer",
			profile: {
				description: "Project Pi reviewer",
				source: "project-pi",
				model: "opus",
			},
		});
		expect(resolveSubagentProfile("only-project-claude", trusted).ok).toBe(true);
		expect(resolveSubagentProfile("only-project-pi", trusted).ok).toBe(true);

		const overriddenExplorer = resolveSubagentProfile("explore", trusted);
		expect(overriddenExplorer).toMatchObject({
			ok: true,
			roleLabel: "Explorer",
			profile: {
				description: "User Claude custom explorer",
				source: "user-claude",
				tools: ["read", "grep"],
			},
		});

		const untrustedDefault = mergeSubagentProfiles(docs);
		const untrustedExplicit = mergeSubagentProfiles(docs, { projectTrusted: false });
		expect(untrustedDefault).toEqual(untrustedExplicit);

		expect(resolveSubagentProfile("reviewer", untrustedExplicit)).toMatchObject({
			ok: true,
			roleLabel: "reviewer",
			profile: {
				description: "User Pi reviewer",
				source: "user-pi",
				model: "neon",
			},
		});
		expect(resolveSubagentProfile("only-project-claude", untrustedExplicit).ok).toBe(false);
		expect(resolveSubagentProfile("only-project-pi", untrustedExplicit).ok).toBe(false);
		expect(resolveSubagentProfile("explorer", untrustedExplicit)).toMatchObject({
			ok: true,
			profile: { source: "user-claude" },
		});
	});

	it("prefers an explicit explore profile over the explorer alias fallback", () => {
		const profiles = mergeSubagentProfiles(
			[makeDoc("user-pi", "explore", "Dedicated explore profile", "tools: Read")],
			{ projectTrusted: false },
		);

		expect(resolveSubagentProfile("explore", profiles)).toMatchObject({
			ok: true,
			roleLabel: "explore",
			profile: {
				name: "explore",
				description: "Dedicated explore profile",
				source: "user-pi",
			},
		});
		expect(resolveSubagentProfile("explorer", profiles)).toMatchObject({
			ok: true,
			roleLabel: "explorer",
			profile: BUILTIN_EXPLORER_PROFILE,
		});
		expect(resolveSubagentProfile(undefined, profiles)).toEqual({
			ok: true,
			roleLabel: "general-purpose",
		});

		const missing = resolveSubagentProfile("unknown-agent", profiles);
		expect(missing.ok).toBe(false);
		if (!missing.ok) {
			expect(missing.error).toContain("unknown-agent");
			expect(missing.error).toContain("explorer");
			expect(missing.error).toContain("explore");
		}
	});

	it("formats a concise <available_subagents> catalog with posture, plan badge, and override guidance", () => {
		const profiles = mergeSubagentProfiles(
			[
				makeDoc(
					"user-pi",
					"architect",
					"Reviews architecture and writes implementation plans.",
					[
						"model: opus",
						"thinking: high",
						"permissionMode: plan",
						"disallowedTools: Write, mcp__*",
					].join("\n"),
				),
				makeDoc(
					"user-claude",
					"lint-fixer",
					"Fixes lint warnings quickly.",
					["tools: Read, Edit, Bash", "thinking: low"].join("\n"),
				),
			],
			{ projectTrusted: false },
		);

		const catalog = formatAvailableSubagentsCatalog(profiles);
		expect(catalog).toContain("<available_subagents>");
		expect(catalog).toContain("</available_subagents>");
		expect(catalog).toContain("explorer");
		expect(catalog).toContain("model: inherit");
		expect(catalog).toContain("read, grep, find, ls");
		expect(catalog).toContain("architect");
		expect(catalog).toContain("plan");
		expect(catalog).toContain("model: opus");
		expect(catalog).toContain("thinking: high");
		expect(catalog).toContain("write, mcp__*");
		expect(catalog).toContain("Reviews architecture and writes implementation plans.");
		expect(catalog).toContain("lint-fixer");
		expect(catalog).toContain("thinking: low");
		expect(catalog).toContain("general-purpose");
		expect(catalog).toContain("model");
		expect(catalog).toContain("thinking");
	});

	it("renders [background] alongside [plan] in <available_subagents> and documents detached-wait followUp guidance", () => {
		const profiles = mergeSubagentProfiles(
			[
				makeDoc(
					"user-pi",
					"deep-reviewer",
					"Deep code reviewer.",
					["model: carbon", "thinking: xhigh", "background: true"].join("\n"),
				),
				makeDoc(
					"user-pi",
					"plan-auditor",
					"Plan-mode background auditor.",
					["model: opus", "thinking: high", "permissionMode: plan", "background: true"].join("\n"),
				),
				makeDoc(
					"user-pi",
					"plan-only",
					"Synchronous planner.",
					"permissionMode: plan",
				),
			],
			{ projectTrusted: false },
		);

		const body = formatAvailableSubagentsSectionBody(profiles);
		expect(body).toContain("- `deep-reviewer` [background] (model: carbon, thinking: xhigh;");
		expect(body).toContain("- `plan-auditor` [plan] [background] (model: opus, thinking: high;");
		expect(body).toContain("- `plan-only` [plan] (model: inherit;");
		expect(body).toContain("- `explorer` (model: inherit;");
		expect(body).toContain("followUp");
		expect(body).toContain("end the current Turn");
		expect(body).toContain("no parallel foreground work");
		expect(body).toContain("carbon");
		expect(body).toContain("opus");
		expect(body).toContain("xhigh");
		expect(body).toContain("run_in_background: false");
	});
});

describe("Subagent pure core — parallel batch validation, aggregation, and multi-task card (#53)", () => {
	it("validates single vs batch payloads, rejects mixed payloads, and enforces 1..8 task bounds", () => {
		expect(MAX_PARALLEL_SUBAGENT_TASKS).toBe(8);
		expect(MAX_SUBAGENT_CONCURRENCY).toBe(4);

		const validSingle = normalizeSubagentToolInput({
			task: "  Inspect src/index.ts  ",
			agent: "explorer",
			model: "hydrogen",
		});
		expect(validSingle).toEqual({
			ok: true,
			mode: "single",
			task: {
				task: "Inspect src/index.ts",
				agent: "explorer",
				model: "hydrogen",
				thinking: undefined,
				cwd: undefined,
			},
		});

		const emptySingle = normalizeSubagentToolInput({ task: "   " });
		expect(emptySingle.ok).toBe(false);

		const missingBoth = normalizeSubagentToolInput({});
		expect(missingBoth.ok).toBe(false);

		for (const mixed of [
			{ task: "single", tasks: [{ task: "batch" }] },
			{ agent: "explorer", tasks: [{ task: "batch" }] },
			{ model: "neon", tasks: [{ task: "batch" }] },
			{ thinking: "low", tasks: [{ task: "batch" }] },
			{ cwd: "src", tasks: [{ task: "batch" }] },
		]) {
			const res = normalizeSubagentToolInput(mixed);
			expect(res.ok).toBe(false);
			if (!res.ok) {
				expect(res.error.toLowerCase()).toContain("tasks");
			}
		}

		const emptyBatch = normalizeSubagentToolInput({ tasks: [] });
		expect(emptyBatch.ok).toBe(false);

		const nineTasks = Array.from({ length: 9 }, (_, i) => ({ task: `Task ${i + 1}` }));
		const oversizedBatch = normalizeSubagentToolInput({ tasks: nineTasks });
		expect(oversizedBatch.ok).toBe(false);
		if (!oversizedBatch.ok) {
			expect(oversizedBatch.error).toContain("8");
		}

		const blankSlot = normalizeSubagentToolInput({
			tasks: [{ task: "Valid task" }, { task: "   " }],
		});
		expect(blankSlot.ok).toBe(false);
		if (!blankSlot.ok) {
			expect(blankSlot.error).toContain("tasks[1]");
		}

		const eightTasks = Array.from({ length: 8 }, (_, i) => ({
			task: `  Explore module ${i + 1}  `,
			agent: i % 2 === 0 ? "explorer" : undefined,
			model: i % 2 === 0 ? "hydrogen" : "neon",
			thinking: "low",
			cwd: `pkg-${i + 1}`,
		}));
		const validBatch = normalizeSubagentToolInput({ tasks: eightTasks });
		expect(validBatch.ok).toBe(true);
		if (validBatch.ok && validBatch.mode === "batch") {
			expect(validBatch.tasks).toHaveLength(8);
			expect(validBatch.tasks[0]).toEqual({
				task: "Explore module 1",
				agent: "explorer",
				model: "hydrogen",
				thinking: "low",
				cwd: "pkg-1",
			});
			expect(validBatch.tasks[1]?.agent).toBeUndefined();
			expect(validBatch.tasks[1]?.model).toBe("neon");
		}
	});

	it("aggregates usage across tasks and formats structured per-task batch reports", () => {
		const combinedUsage = aggregateSubagentUsage([
			{
				input: 300,
				output: 120,
				cacheRead: 40,
				cacheWrite: 10,
				totalTokens: 470,
				cost: { input: 0.001, output: 0.002, cacheRead: 0.0001, cacheWrite: 0.0002, total: 0.0033 },
			},
			{
				input: 500,
				output: 200,
				cacheRead: 60,
				cacheWrite: 0,
				totalTokens: 760,
				cost: { input: 0.002, output: 0.003, cacheRead: 0.0002, cacheWrite: 0, total: 0.0052 },
			},
		]);

		expect(combinedUsage.input).toBe(800);
		expect(combinedUsage.output).toBe(320);
		expect(combinedUsage.cacheRead).toBe(100);
		expect(combinedUsage.cacheWrite).toBe(10);
		expect(combinedUsage.totalTokens).toBe(1230);
		expect(combinedUsage.cost.total).toBeCloseTo(0.0085, 6);

		const makeItem = (
			index: number,
			overrides: Partial<SubagentBatchItemDetails>,
		): SubagentBatchItemDetails => ({
			index,
			roleLabel: "explorer",
			task: `Task ${index + 1}`,
			cwd: "/repo",
			status: "completed",
			resolvedModel: "gemini-4-hydrogen",
			resolvedThinking: "low",
			planMode: false,
			steps: [],
			turns: 1,
			maxTurns: 200,
			toolCalls: 1,
			elapsedMs: 400,
			usage: createEmptySubagentUsage(),
			finalOutput: `Output ${index + 1}`,
			stoppedAtMaxTurns: false,
			totalOutputChars: 8,
			...overrides,
		});

		const report = formatSubagentBatchReport([
			{ item: makeItem(0, {}), reportText: "Found entrypoints in src/index.ts." },
			{
				item: makeItem(1, {
					roleLabel: "qa",
					resolvedModel: "gemini-4-neon",
					status: "failed",
					errorMessage: "Command failed with exit code 1",
				}),
				reportText: "[Subagent failed (exit code 1)]\nError: Command failed with exit code 1",
			},
			{
				item: makeItem(2, {
					roleLabel: "worker",
					resolvedModel: "gemini-4-neon",
					persistedOutputPath: "/tmp/spilled-2.md",
				}),
				reportText: "<persisted-output>\nFull output saved to: /tmp/spilled-2.md\n</persisted-output>",
			},
		]);

		expect(report).toContain("2/3 succeeded");
		expect(report).toContain("1 failed");
		expect(report).toContain("Task 1/3");
		expect(report).toContain("explorer");
		expect(report).toContain("[gemini-4-hydrogen · low]");
		expect(report).toContain("Found entrypoints in src/index.ts.");
		expect(report).toContain("Task 2/3");
		expect(report).toContain("Command failed with exit code 1");
		expect(report).toContain("Task 3/3");
		expect(report).toContain("/tmp/spilled-2.md");
	});

	it("renders live running, settled collapsed, and expanded multi-task batch cards with cache identity", async () => {
		const { dark, light } = await loadPackageThemes();
		const state: SubagentCardState = {};

		const baseTask = (
			index: number,
			overrides: Partial<SubagentBatchItemDetails>,
		): SubagentBatchItemDetails => ({
			index,
			roleLabel: "explorer",
			task: `Inspect subsystem ${index + 1}`,
			cwd: "/repo",
			status: "pending",
			resolvedModel: "gemini-4-hydrogen",
			resolvedThinking: "low",
			planMode: false,
			steps: [],
			turns: 0,
			maxTurns: 200,
			toolCalls: 0,
			elapsedMs: 0,
			usage: createEmptySubagentUsage(),
			finalOutput: "",
			stoppedAtMaxTurns: false,
			totalOutputChars: 0,
			...overrides,
		});

		const runningBatch: SubagentBatchDetails = {
			mode: "batch",
			status: "running",
			planMode: true,
			elapsedMs: 920,
			usage: createEmptySubagentUsage(),
			tasks: [
				baseTask(0, {
					status: "completed",
					turns: 1,
					toolCalls: 2,
					elapsedMs: 500,
					finalOutput: "Subsystem 1 uses clean boundaries.",
					steps: [{ id: "s1", toolName: "read", summary: "read src/a.ts", status: "done" }],
				}),
				baseTask(1, {
					roleLabel: "worker",
					resolvedModel: "gemini-4-neon",
					resolvedThinking: "medium",
					status: "running",
					turns: 1,
					toolCalls: 3,
					activeTool: {
						id: "s2",
						toolName: "grep",
						summary: "grep registerTool in src/",
						status: "running",
					},
					steps: [
						{ id: "s2", toolName: "grep", summary: "grep registerTool in src/", status: "running" },
					],
				}),
				baseTask(2, {
					roleLabel: "qa",
					resolvedModel: "gemini-4-neon",
					resolvedThinking: "high",
					status: "failed",
					errorMessage: "Vitest exited with code 1",
				}),
				baseTask(3, {
					roleLabel: "reviewer",
					resolvedModel: "grok-carbon-1",
					resolvedThinking: "high",
					status: "pending",
				}),
				baseTask(4, {
					roleLabel: "explorer",
					status: "aborted",
				}),
			],
		};

		const runningRes = createSubagentResultComponent(
			runningBatch,
			{ expanded: false, isPartial: true },
			dark,
			state,
		);
		const runningCall = createSubagentCallComponent(
			{ tasks: runningBatch.tasks.map((t) => ({ task: t.task, agent: t.roleLabel })) },
			dark,
			state,
		);
		const runningPlain = [...runningCall.render(110), ...runningRes.render(110)]
			.map((line) => stripTerminalSequences(line))
			.join("\n");

		expect(runningPlain).toContain("Parallel (5 tasks)");
		expect(runningPlain).toContain("[Plan]");
		expect(runningPlain).toContain("[gemini-4-hydrogen · low]");
		expect(runningPlain).toContain("[gemini-4-neon · medium]");
		expect(runningPlain).toContain("[grok-carbon-1 · high]");
		expect(runningPlain).toContain("grep registerTool in src/");
		expect(runningPlain).toContain("Pending");
		expect(runningPlain).toContain("Failed");
		expect(runningPlain).toContain("Aborted");

		const settledBatch: SubagentBatchDetails = {
			...runningBatch,
			status: "completed",
			elapsedMs: 2400,
			usage: {
				input: 1600,
				output: 540,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2140,
				cost: { input: 0.002, output: 0.004, cacheRead: 0, cacheWrite: 0, total: 0.006 },
			},
			tasks: [
				runningBatch.tasks[0]!,
				baseTask(1, {
					roleLabel: "worker",
					resolvedModel: "gemini-4-neon",
					resolvedThinking: "medium",
					status: "completed",
					turns: 2,
					toolCalls: 3,
					elapsedMs: 1800,
					steps: [
						{ id: "s2", toolName: "grep", summary: "grep registerTool in src/", status: "done" },
					],
					finalOutput: "Updated registration wiring.",
					persistedOutputPath: "/tmp/worker-out.md",
					totalOutputChars: 105_000,
					usage: {
						input: 1000,
						output: 340,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 1340,
						cost: { input: 0.001, output: 0.003, cacheRead: 0, cacheWrite: 0, total: 0.004 },
					},
				}),
				runningBatch.tasks[2]!,
			],
		};

		const collapsedComp = createSubagentResultComponent(
			settledBatch,
			{ expanded: false, isPartial: false },
			light,
			state,
		);
		const linesA = collapsedComp.render(110);
		const linesB = collapsedComp.render(110);
		expect(linesA).toBe(linesB);

		const collapsedPlain = linesA.map((line) => stripTerminalSequences(line)).join("\n");
		expect(collapsedPlain).toContain("Ctrl+O or click to expand");
		expect(collapsedPlain).toContain("↑1.6k");
		expect(collapsedPlain).toContain("↓540");

		const expandedComp = createSubagentResultComponent(
			settledBatch,
			{ expanded: true, isPartial: false },
			dark,
			state,
		);
		const expandedPlain = expandedComp
			.render(110)
			.map((line) => stripTerminalSequences(line))
			.join("\n");
		expect(expandedPlain).toContain("Inspect subsystem 1");
		expect(expandedPlain).toContain("Inspect subsystem 2");
		expect(expandedPlain).toContain("grep registerTool in src/");
		expect(expandedPlain).toContain("Updated registration wiring.");
		expect(expandedPlain).toContain("/tmp/worker-out.md");
		expect(expandedPlain).toContain("Vitest exited with code 1");
		expect(expandedPlain).toContain("↑1.0k");
		expect(expandedPlain).toContain("Ctrl+O or click to collapse");
	});
});

describe("Subagent pure core — background input normalization and prompt guidance (#55)", () => {
	it("normalizes three-state run_in_background (true, false, undefined) and non-blocking status/cancel/list actions while rejecting invalid combinations", () => {
		const omittedSingle = normalizeSubagentToolInput({
			task: "Audit module boundaries",
		});
		expect(omittedSingle).toEqual({
			ok: true,
			mode: "single",
			task: {
				task: "Audit module boundaries",
				agent: undefined,
				model: undefined,
				thinking: undefined,
				cwd: undefined,
			},
		});
		if (omittedSingle.ok && omittedSingle.mode === "single") {
			expect(omittedSingle.runInBackground).toBeUndefined();
		}

		expect(
			normalizeSubagentToolInput({
				task: "Audit module boundaries",
				run_in_background: false,
			}),
		).toEqual({
			ok: true,
			mode: "single",
			runInBackground: false,
			task: {
				task: "Audit module boundaries",
				agent: undefined,
				model: undefined,
				thinking: undefined,
				cwd: undefined,
			},
		});

		expect(
			normalizeSubagentToolInput({
				task: "  Audit module boundaries  ",
				agent: "explorer",
				run_in_background: true,
			}),
		).toEqual({
			ok: true,
			mode: "single",
			runInBackground: true,
			task: {
				task: "Audit module boundaries",
				agent: "explorer",
				model: undefined,
				thinking: undefined,
				cwd: undefined,
			},
		});

		const omittedBatch = normalizeSubagentToolInput({
			tasks: [{ task: "Check A" }],
		});
		expect(omittedBatch.ok).toBe(true);
		if (omittedBatch.ok && omittedBatch.mode === "batch") {
			expect(omittedBatch.runInBackground).toBeUndefined();
		}

		expect(
			normalizeSubagentToolInput({
				action: "run",
				tasks: [{ task: "Check A" }, { task: "Check B" }],
				run_in_background: false,
			}),
		).toEqual({
			ok: true,
			mode: "batch",
			runInBackground: false,
			tasks: [
				{ task: "Check A", agent: undefined, model: undefined, thinking: undefined, cwd: undefined },
				{ task: "Check B", agent: undefined, model: undefined, thinking: undefined, cwd: undefined },
			],
		});

		expect(
			normalizeSubagentToolInput({
				action: "run",
				tasks: [{ task: "Check A" }, { task: "Check B" }],
				run_in_background: true,
			}),
		).toEqual({
			ok: true,
			mode: "batch",
			runInBackground: true,
			tasks: [
				{ task: "Check A", agent: undefined, model: undefined, thinking: undefined, cwd: undefined },
				{ task: "Check B", agent: undefined, model: undefined, thinking: undefined, cwd: undefined },
			],
		});

		expect(normalizeSubagentToolInput({ action: "status", runId: "  bg-1  " })).toEqual({
			ok: true,
			mode: "status",
			runId: "bg-1",
		});
		expect(normalizeSubagentToolInput({ action: "cancel", runId: "bg-2" })).toEqual({
			ok: true,
			mode: "cancel",
			runId: "bg-2",
		});
		expect(normalizeSubagentToolInput({ action: "list" })).toEqual({
			ok: true,
			mode: "list",
		});

		const unsupportedWait = normalizeSubagentToolInput({
			action: "wait" as never,
			runId: "bg-1",
		});
		expect(unsupportedWait.ok).toBe(false);
		if (!unsupportedWait.ok) {
			expect(unsupportedWait.error.toLowerCase()).toContain("wait");
		}

		for (const invalid of [
			{ action: "status" as const },
			{ action: "status" as const, runId: "   " },
			{ action: "cancel" as const },
			{ action: "list" as const, runId: "bg-1" },
			{ action: "status" as const, runId: "bg-1", task: "extra" },
			{ action: "cancel" as const, runId: "bg-1", tasks: [{ task: "extra" }] },
			{ action: "list" as const, run_in_background: true },
			{ action: "list" as const, run_in_background: false },
			{ action: "status" as const, runId: "bg-1", agent: "explorer" },
			{ task: "Foreground with runId", runId: "bg-1" },
			{ task: "Bad boolean", run_in_background: "true" as never },
		]) {
			const res = normalizeSubagentToolInput(invalid);
			expect(res.ok).toBe(false);
		}
	});

	it("documents run_in_background, status/cancel/list, outputPath, and anti-polling wakeup rules in available_subagents", () => {
		const catalog = formatAvailableSubagentsCatalog([BUILTIN_EXPLORER_PROFILE]);
		expect(catalog).toContain("run_in_background");
		expect(catalog).toContain("outputPath");
		expect(catalog).toContain("status");
		expect(catalog).toContain("cancel");
		expect(catalog).toContain("list");
		expect(catalog.toLowerCase()).toContain("never poll");
	});

	it("enforces 4-run concurrency cap, flushes outputPath, handles status/list/cancel/user-stop, spills >100k wakeups, and suppresses late completions after session reset", async () => {
		resetBackgroundRunsForSessionBoundary();
		const wakeups: Array<{
			readonly message: {
				readonly customType: string;
				readonly content: string;
				readonly display: boolean;
				readonly details: unknown;
			};
			readonly options: { readonly triggerTurn: boolean; readonly deliverAs?: "followUp" };
		}> = [];
		const files = new Map<string, string>();

		const makeSingleDetails = (task: string): SubagentRunDetails => ({
			roleLabel: "explorer",
			task,
			cwd: "/repo",
			status: "running",
			resolvedModel: "gemini-4-hydrogen",
			planMode: false,
			steps: [],
			turns: 0,
			maxTurns: 200,
			toolCalls: 0,
			elapsedMs: 0,
			usage: createEmptySubagentUsage(),
			finalOutput: "",
			stoppedAtMaxTurns: false,
			totalOutputChars: 0,
		});

		const launch = (task: string) => {
			let resolveCompletion!: () => void;
			const completionPromise = new Promise<void>((res) => {
				resolveCompletion = res;
			});
			const controller = new AbortController();
			controller.signal.addEventListener("abort", () => resolveCompletion(), { once: true });
			const res = launchBackgroundRunInRegistry({
				initialDetails: makeSingleDetails(task),
				controller,
				completionPromise,
				createSink(runId, initialContent) {
					const outputPath = `/tmp/${runId}.md`;
					files.set(outputPath, initialContent);
					return {
						outputPath,
						write(content: string) {
							files.set(outputPath, content);
						},
					};
				},
				sendWakeup(message, options) {
					wakeups.push({ message, options });
				},
			});
			return { res, resolveCompletion, controller };
		};

		const r1 = launch("Task 1");
		const r2 = launch("Task 2");
		const r3 = launch("Task 3");
		const r4 = launch("Task 4");
		expect(r1.res.ok && r2.res.ok && r3.res.ok && r4.res.ok).toBe(true);
		if (!r1.res.ok || !r2.res.ok || !r3.res.ok || !r4.res.ok) return;

		/* Upfront outputPath exists immediately */
		expect(files.get(r1.res.outputPath)).toContain(r1.res.runId);

		/* 5th active background launch fails fast listing all 4 active runIds */
		const r5Blocked = launch("Task 5");
		expect(r5Blocked.res.ok).toBe(false);
		if (!r5Blocked.res.ok) {
			for (const activeId of [r1.res.runId, r2.res.runId, r3.res.runId, r4.res.runId]) {
				expect(r5Blocked.res.error).toContain(activeId);
			}
		}

		/* Live progress updates subscribers, preserves reference identity between updates, and flushes outputPath */
		let invalidations = 0;
		const unsub = subscribeBackgroundRun(r1.res.runId, () => {
			invalidations += 1;
		});
		const refBefore = getLiveBackgroundCardDetails(r1.res.runId);
		expect(getLiveBackgroundCardDetails(r1.res.runId)).toBe(refBefore);

		updateBackgroundRunProgress(r1.res.runId, {
			...makeSingleDetails("Task 1"),
			turns: 1,
			toolCalls: 1,
			activeTool: { id: "s1", toolName: "read", summary: "read src/index.ts", status: "running" },
			steps: [{ id: "s1", toolName: "read", summary: "read src/index.ts", status: "running" }],
			finalOutput: "Partial progress",
		});
		expect(invalidations).toBe(1);
		expect(files.get(r1.res.outputPath)).toContain("read src/index.ts");
		unsub();

		/* Non-blocking status & list */
		const status1 = getBackgroundStatusResult(r1.res.runId);
		expect(status1.ok).toBe(true);
		if (status1.ok) {
			expect(status1.text).toContain(r1.res.runId);
			expect(status1.text).toContain(r1.res.outputPath);
			expect(status1.text).toContain("read src/index.ts");
		}
		expect(getBackgroundStatusResult("unknown-id").ok).toBe(false);
		const listText = getBackgroundListResult().text;
		expect(listText).toContain(r1.res.runId);
		expect(listText).toContain(r4.res.runId);

		/* Model cancel aborts without sending a wakeup message and frees a concurrency slot */
		const cancelled2 = await cancelBackgroundRunByModel(r2.res.runId);
		expect(cancelled2.ok).toBe(true);
		expect(r2.controller.signal.aborted).toBe(true);
		expect(wakeups).toHaveLength(0);
		/* Re-cancelling an already settled runId is idempotent */
		const cancelled2Again = await cancelBackgroundRunByModel(r2.res.runId);
		expect(cancelled2Again.ok).toBe(true);
		expect(wakeups).toHaveLength(0);

		/* Slot freed: 5th launch now succeeds */
		const r5 = launch("Task 5");
		expect(r5.res.ok).toBe(true);

		/* User [Stop] aborts and records context message with triggerTurn: false */
		expect(stopBackgroundRunByUser(r3.res.runId)).toBe(true);
		expect(r3.controller.signal.aborted).toBe(true);
		expect(wakeups).toHaveLength(1);
		expect(wakeups[0]?.options).toEqual({ triggerTurn: false });
		expect(wakeups[0]?.message.customType).toBe(SUBAGENT_NOTIFICATION_CUSTOM_TYPE);

		/* Natural settlement with >100,000 chars writes full output to outputPath and spills wakeup inline text to 8,000 chars */
		const hugeBody = `START-${"Z".repeat(104_000)}-END`;
		settleBackgroundRunNaturally(
			r1.res.runId,
			{
				...makeSingleDetails("Task 1"),
				status: "completed",
				turns: 2,
				toolCalls: 1,
				elapsedMs: 1200,
				finalOutput: hugeBody,
				totalOutputChars: hugeBody.length,
			},
			hugeBody,
		);
		r1.resolveCompletion();
		expect(wakeups).toHaveLength(2);
		expect(wakeups[1]?.options).toEqual({ triggerTurn: true, deliverAs: "followUp" });
		expect(wakeups[1]?.message.display).toBe(true);
		expect(wakeups[1]?.message.content).toContain(r1.res.runId);
		expect(wakeups[1]?.message.content).toContain(r1.res.outputPath);
		expect(wakeups[1]?.message.content).toContain("<persisted-output>");
		expect(wakeups[1]?.message.content).not.toContain("-END");
		expect(files.get(r1.res.outputPath)).toContain("-END");

		/* Unexpected execution rejection marks run failed, flushes outputPath, and frees concurrency slot */
		if (r5.res.ok) {
			failBackgroundRunUnexpectedly(r5.res.runId, new Error("spawn pipe boom"));
			expect(getActiveBackgroundRunIds()).not.toContain(r5.res.runId);
			expect(files.get(r5.res.outputPath)).toContain("spawn pipe boom");
		}
		const expectedWakeupsBeforeReset = wakeups.length;

		/* Session switch/shutdown aborts remaining active runs and suppresses late completion wakeups */
		resetBackgroundRunsForSessionBoundary();
		expect(r4.controller.signal.aborted).toBe(true);
		settleBackgroundRunNaturally(
			r4.res.runId,
			{ ...makeSingleDetails("Task 4"), status: "completed", finalOutput: "Late!" },
			"Late!",
		);
		expect(wakeups).toHaveLength(expectedWakeupsBeforeReset);
	});

	it("renders live background launch cards with [Stop], omits [Stop] on status snapshots, renders completion cards, and preserves ADR-0008 line caching", async () => {
		resetBackgroundRunsForSessionBoundary();
		const { dark } = await loadPackageThemes();

		const initialSingle: SubagentRunDetails = {
			roleLabel: "explorer",
			task: "Scan src/features/subagent",
			cwd: "/repo",
			status: "running",
			resolvedModel: "gemini-4-hydrogen",
			planMode: false,
			steps: [],
			turns: 0,
			maxTurns: 200,
			toolCalls: 0,
			elapsedMs: 0,
			usage: createEmptySubagentUsage(),
			finalOutput: "",
			stoppedAtMaxTurns: false,
			totalOutputChars: 0,
		};

		const launched = launchBackgroundRunInRegistry({
			initialDetails: initialSingle,
			controller: new AbortController(),
			completionPromise: Promise.resolve(),
			createSink: (runId) => ({ outputPath: `/tmp/${runId}.md`, write() {} }),
			sendWakeup() {},
		});
		expect(launched.ok).toBe(true);
		if (!launched.ok) return;

		let invalidateCount = 0;
		const cardState: SubagentCardState = {};
		const callComp = createSubagentCallComponent(
			{ task: initialSingle.task, agent: "explorer", run_in_background: true },
			dark,
			cardState,
		);
		const resComp = createSubagentResultComponent(
			launched.details,
			{ expanded: false, isPartial: false },
			dark,
			cardState,
			{
				invalidate() {
					invalidateCount += 1;
					callComp.invalidate();
					resComp.invalidate();
				},
			},
		);

		const runningLinesA = resComp.render(100);
		const runningLinesB = resComp.render(100);
		expect(runningLinesA).toBe(runningLinesB);
		const runningPlain = [...callComp.render(100), ...runningLinesA]
			.map((l) => stripTerminalSequences(l))
			.join("\n");
		expect(runningPlain).toContain("[Background]");
		expect(runningPlain).toContain("[Stop]");

		/* Point-in-time status inspection card does not render [Stop] */
		const statusSnapshot = getBackgroundStatusResult(launched.runId);
		expect(statusSnapshot.ok).toBe(true);
		if (statusSnapshot.ok) {
			const statusComp = createSubagentResultComponent(
				statusSnapshot.details,
				{ expanded: false, isPartial: false },
				dark,
				{},
			);
			const statusPlain = statusComp
				.render(100)
				.map((l) => stripTerminalSequences(l))
				.join("\n");
			expect(statusPlain).not.toContain("[Stop]");
		}

		/* Live progress fires invalidate() and updates rendered steps in place */
		updateBackgroundRunProgress(launched.runId, {
			...initialSingle,
			turns: 1,
			toolCalls: 1,
			activeTool: { id: "t1", toolName: "grep", summary: "grep registerTool", status: "running" },
			steps: [{ id: "t1", toolName: "grep", summary: "grep registerTool", status: "running" }],
		});
		expect(invalidateCount).toBe(1);
		const updatedPlain = resComp
			.render(100)
			.map((l) => stripTerminalSequences(l))
			.join("\n");
		expect(updatedPlain).toContain("grep registerTool");
		expect(updatedPlain).toContain("[Stop]");

		/* Settlement removes [Stop], renders settled summary, and preserves ADR-0008 referential caching */
		settleBackgroundRunNaturally(
			launched.runId,
			{
				...initialSingle,
				status: "completed",
				turns: 2,
				toolCalls: 1,
				elapsedMs: 850,
				steps: [{ id: "t1", toolName: "grep", summary: "grep registerTool", status: "done" }],
				finalOutput: "Found registerTool in src/features/subagent/index.ts.",
				totalOutputChars: 53,
			},
			"Found registerTool in src/features/subagent/index.ts.",
		);
		expect(invalidateCount).toBe(2);
		const settledLinesA = resComp.render(100);
		const settledLinesB = resComp.render(100);
		expect(settledLinesA).toBe(settledLinesB);
		const settledPlain = settledLinesA.map((l) => stripTerminalSequences(l)).join("\n");
		expect(settledPlain).not.toContain("[Stop]");
		expect(settledPlain).toContain("Found registerTool in src/features/subagent/index.ts.");
		expect(settledPlain).toContain("Ctrl+O or click to expand");

		/* Completion notification custom message renderer preserves ADR-0008 caching and expands cleanly */
		const settledDetails = getLiveBackgroundCardDetails(launched.runId)!;
		const collapsedNotif = createSubagentNotificationComponent(
			{ content: "wakeup", details: settledDetails },
			{ expanded: false },
			dark,
		);
		const notifA = collapsedNotif.render(100);
		const notifB = collapsedNotif.render(100);
		expect(notifA).toBe(notifB);
		const notifCollapsedPlain = notifA.map((l) => stripTerminalSequences(l)).join("\n");
		expect(notifCollapsedPlain).toContain("[Background]");
		expect(notifCollapsedPlain).toContain("Found registerTool");
		expect(notifCollapsedPlain).toContain("Ctrl+O or click to expand");

		const expandedNotif = createSubagentNotificationComponent(
			{ content: "wakeup", details: settledDetails },
			{ expanded: true },
			dark,
		);
		const notifExpandedPlain = expandedNotif
			.render(100)
			.map((l) => stripTerminalSequences(l))
			.join("\n");
		expect(notifExpandedPlain).toContain("Scan src/features/subagent");
		expect(notifExpandedPlain).toContain("grep registerTool");
		expect(notifExpandedPlain).toContain("Ctrl+O or click to collapse");

		resetBackgroundRunsForSessionBoundary();
	});

	it("ticks a running background card footer from wall clock without rewriting outputPath", async () => {
		resetBackgroundRunsForSessionBoundary();
		const { dark } = await loadPackageThemes();
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-04-11T12:00:00.000Z"));
		const startedAt = Date.now() - 90_000;
		let writes = 0;
		let renderTicks = 0;
		const disposeRender = registerSessionAction("requestRender", () => {
			renderTicks += 1;
		});

		const initialSingle: SubagentRunDetails = {
			roleLabel: "explorer",
			task: "Scan src/features/subagent",
			cwd: "/repo",
			status: "running",
			planMode: false,
			steps: [],
			turns: 64,
			maxTurns: 200,
			toolCalls: 121,
			elapsedMs: 5_000,
			usage: createEmptySubagentUsage(),
			finalOutput: "",
			stoppedAtMaxTurns: false,
			totalOutputChars: 0,
		};

		try {
			const launched = launchBackgroundRunInRegistry({
				initialDetails: initialSingle,
				controller: new AbortController(),
				completionPromise: Promise.resolve(),
				startedAt,
				createSink: (runId) => ({
					outputPath: `/tmp/${runId}.md`,
					write() {
						writes += 1;
					},
				}),
			});
			expect(launched.ok).toBe(true);
			if (!launched.ok) return;
			const writesAfterLaunch = writes;

			const cardState: SubagentCardState = {};
			const resComp = createSubagentResultComponent(
				launched.details,
				{ expanded: false, isPartial: false },
				dark,
				cardState,
				{ invalidate() {} },
			);
			const runningLines = resComp.render(120);
			const runningAgain = resComp.render(120);
			expect(runningAgain).toBe(runningLines);
			const runningPlain = runningLines.map((line) => stripTerminalSequences(line)).join("\n");
			expect(runningPlain).toContain("1m 30s");
			expect(runningPlain).not.toContain("5s");
			expect(runningPlain).toContain("[Stop]");

			const statusSnapshot = getBackgroundStatusResult(launched.runId);
			expect(statusSnapshot.ok).toBe(true);
			if (!statusSnapshot.ok) return;
			const statusComp = createSubagentResultComponent(
				statusSnapshot.details,
				{ expanded: false, isPartial: false },
				dark,
				{},
			);

			vi.setSystemTime(Date.now() + 2_000);
			const laterLines = resComp.render(120);
			const laterPlain = laterLines.map((line) => stripTerminalSequences(line)).join("\n");
			expect(laterPlain).toContain("1m 32s");
			expect(laterLines).not.toBe(runningLines);
			expect(writes).toBe(writesAfterLaunch);

			const statusPlain = statusComp
				.render(120)
				.map((line) => stripTerminalSequences(line))
				.join("\n");
			expect(statusPlain).toContain("1m 30s");
			expect(statusPlain).not.toContain("1m 32s");
			expect(statusPlain).not.toContain("[Stop]");

			vi.advanceTimersByTime(1_000);
			expect(renderTicks).toBeGreaterThan(0);
			expect(writes).toBe(writesAfterLaunch);

			const batch = createInitialBatchBackgroundDetails([
				{
					index: 0,
					roleLabel: "explorer",
					task: "Inspect one subsystem",
					cwd: "/repo",
					status: "pending",
					planMode: false,
					steps: [],
					turns: 0,
					maxTurns: 200,
					toolCalls: 0,
					elapsedMs: 0,
					usage: createEmptySubagentUsage(),
					finalOutput: "",
					stoppedAtMaxTurns: false,
					totalOutputChars: 0,
				},
			]);
			const launchedBatch = launchBackgroundRunInRegistry({
				initialDetails: { ...batch, elapsedMs: 5_000 },
				controller: new AbortController(),
				completionPromise: Promise.resolve(),
				startedAt: Date.now() - 90_000,
				createSink: (runId) => ({ outputPath: `/tmp/${runId}.md`, write() {} }),
			});
			expect(launchedBatch.ok).toBe(true);
			if (!launchedBatch.ok) return;
			const batchComp = createSubagentResultComponent(
				launchedBatch.details,
				{ expanded: false, isPartial: false },
				dark,
				{},
			);
			const batchPlain = batchComp
				.render(120)
				.map((line) => stripTerminalSequences(line))
				.join("\n");
			expect(batchPlain).toContain("1m 30s");
			expect(batchPlain).not.toContain("5s");
		} finally {
			disposeRender();
			vi.useRealTimers();
			resetBackgroundRunsForSessionBoundary();
		}
	});

	it("keeps settled launch cards and cancel snapshots on baked elapsed while wall clock advances", async () => {
		resetBackgroundRunsForSessionBoundary();
		const { dark } = await loadPackageThemes();
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-04-11T12:00:00.000Z"));
		const startedAt = Date.now() - 90_000;
		const runningDetails: SubagentRunDetails = {
			roleLabel: "explorer",
			task: "Scan src/features/subagent",
			cwd: "/repo",
			status: "running",
			planMode: false,
			steps: [],
			turns: 2,
			maxTurns: 200,
			toolCalls: 1,
			elapsedMs: 5_000,
			usage: createEmptySubagentUsage(),
			finalOutput: "",
			stoppedAtMaxTurns: false,
			totalOutputChars: 0,
		};
		try {
			const launched = launchBackgroundRunInRegistry({
				initialDetails: runningDetails,
				controller: new AbortController(),
				completionPromise: Promise.resolve(),
				startedAt,
				createSink: (runId) => ({ outputPath: `/tmp/${runId}.md`, write() {} }),
			});
			expect(launched.ok).toBe(true);
			if (!launched.ok) return;
			const launchCard = createSubagentResultComponent(
				launched.details,
				{ expanded: false, isPartial: false },
				dark,
				{},
			);
			settleBackgroundRunNaturally(
				launched.runId,
				{
					...runningDetails,
					status: "completed",
					elapsedMs: 5_000,
					finalOutput: "Settled snapshot.",
					totalOutputChars: 17,
				},
				"Settled snapshot.",
			);
			vi.setSystemTime(Date.now() + 2_000);
			const settledPlain = launchCard
				.render(120)
				.map((line) => stripTerminalSequences(line))
				.join("\n");
			expect(settledPlain).toContain("5s");
			expect(settledPlain).not.toContain("1m 32s");
			expect(settledPlain).not.toContain("[Stop]");

			const cancelLaunch = launchBackgroundRunInRegistry({
				initialDetails: runningDetails,
				controller: new AbortController(),
				completionPromise: Promise.resolve(),
				startedAt,
				createSink: (runId) => ({ outputPath: `/tmp/${runId}.md`, write() {} }),
			});
			expect(cancelLaunch.ok).toBe(true);
			if (!cancelLaunch.ok) return;
			const cancelled = await cancelBackgroundRunByModel(cancelLaunch.runId);
			expect(cancelled.ok).toBe(true);
			if (!cancelled.ok) return;
			const cancelCard = createSubagentResultComponent(
				cancelled.details,
				{ expanded: false, isPartial: false },
				dark,
				{},
			);
			const cancelBefore = cancelCard
				.render(120)
				.map((line) => stripTerminalSequences(line))
				.join("\n");
			vi.setSystemTime(Date.now() + 2_000);
			const cancelAfter = cancelCard.render(120);
			expect(cancelAfter).toBe(cancelCard.render(120));
			const cancelPlain = cancelAfter.map((line) => stripTerminalSequences(line)).join("\n");
			expect(cancelPlain).toBe(cancelBefore);
			expect(cancelPlain).not.toContain("[Stop]");
			expect(cancelPlain).not.toContain("1m 34s");
		} finally {
			resetBackgroundRunsForSessionBoundary();
			vi.useRealTimers();
		}
	});

	it("shares one repaint timer across subscribed cards and stops it without invalidating on settle, unsubscribe, reload, and reset", async () => {
		resetBackgroundRunsForSessionBoundary();
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-04-11T12:00:00.000Z"));
		let renderTicks = 0;
		let invalidations = 0;
		const disposeRender = registerSessionAction("requestRender", () => {
			renderTicks += 1;
		});
		const { dark } = await loadPackageThemes();
		const runningDetails: SubagentRunDetails = {
			roleLabel: "explorer",
			task: "Scan src/features/subagent",
			cwd: "/repo",
			status: "running",
			planMode: false,
			steps: [],
			turns: 1,
			maxTurns: 200,
			toolCalls: 0,
			elapsedMs: 5_000,
			usage: createEmptySubagentUsage(),
			finalOutput: "",
			stoppedAtMaxTurns: false,
			totalOutputChars: 0,
		};
		const launch = (task: string) =>
			launchBackgroundRunInRegistry({
				initialDetails: { ...runningDetails, task },
				controller: new AbortController(),
				completionPromise: Promise.resolve(),
				startedAt: Date.now() - 90_000,
				createSink: (runId) => ({ outputPath: `/tmp/${runId}.md`, write() {} }),
			});
		try {
			const first = launch("First card");
			const second = launch("Second card");
			expect(first.ok && second.ok).toBe(true);
			if (!first.ok || !second.ok) return;
			const firstState: SubagentCardState = {};
			const secondState: SubagentCardState = {};
			createSubagentResultComponent(
				first.details,
				{ expanded: false, isPartial: false },
				dark,
				firstState,
				{
					invalidate() {
						invalidations += 1;
					},
				},
			);
			createSubagentResultComponent(
				second.details,
				{ expanded: false, isPartial: false },
				dark,
				secondState,
				{
					invalidate() {
						invalidations += 1;
					},
				},
			);
			vi.advanceTimersByTime(1_000);
			expect(renderTicks).toBe(1);
			expect(invalidations).toBe(0);

			firstState.unsubscribe?.();
			vi.advanceTimersByTime(1_000);
			expect(renderTicks).toBe(2);
			secondState.unsubscribe?.();
			vi.advanceTimersByTime(3_000);
			expect(renderTicks).toBe(2);

			const settling = launch("Settle card");
			expect(settling.ok).toBe(true);
			if (!settling.ok) return;
			createSubagentResultComponent(
				settling.details,
				{ expanded: false, isPartial: false },
				dark,
				{},
			);
			vi.advanceTimersByTime(1_000);
			expect(renderTicks).toBe(3);
			settleBackgroundRunNaturally(
				settling.runId,
				{ ...runningDetails, task: "Settle card", status: "completed", elapsedMs: 5_000, finalOutput: "done" },
				"done",
			);
			vi.advanceTimersByTime(3_000);
			expect(renderTicks).toBe(3);
			expect(invalidations).toBe(0);

			const rebound: SubagentCardState = {};
			createSubagentResultComponent(
				second.details,
				{ expanded: false, isPartial: false },
				dark,
				rebound,
			);
			vi.advanceTimersByTime(1_000);
			expect(renderTicks).toBe(4);
			suspendBackgroundRegistryForReload();
			vi.advanceTimersByTime(3_000);
			expect(renderTicks).toBe(4);

			const afterReload: SubagentCardState = {};
			createSubagentResultComponent(
				second.details,
				{ expanded: false, isPartial: false },
				dark,
				afterReload,
			);
			vi.advanceTimersByTime(1_000);
			expect(renderTicks).toBe(5);
			resetBackgroundRunsForSessionBoundary();
			vi.advanceTimersByTime(3_000);
			expect(renderTicks).toBe(5);
			expect(invalidations).toBe(0);
		} finally {
			disposeRender();
			resetBackgroundRunsForSessionBoundary();
			vi.useRealTimers();
		}
	});

	it("keeps the same footer lines while the formatted duration is unchanged", async () => {
		resetBackgroundRunsForSessionBoundary();
		const { dark } = await loadPackageThemes();
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-04-11T12:00:00.000Z"));
		try {
			const launched = launchBackgroundRunInRegistry({
				initialDetails: {
					roleLabel: "explorer",
					task: "Scan src/features/subagent",
					cwd: "/repo",
					status: "running",
					planMode: false,
					steps: [],
					turns: 64,
					maxTurns: 200,
					toolCalls: 121,
					elapsedMs: 5_000,
					usage: createEmptySubagentUsage(),
					finalOutput: "",
					stoppedAtMaxTurns: false,
					totalOutputChars: 0,
				},
				controller: new AbortController(),
				completionPromise: Promise.resolve(),
				startedAt: Date.now() - 90_000,
				createSink: (runId) => ({ outputPath: `/tmp/${runId}.md`, write() {} }),
			});
			expect(launched.ok).toBe(true);
			if (!launched.ok) return;
			const card = createSubagentResultComponent(
				launched.details,
				{ expanded: false, isPartial: false },
				dark,
				{},
			);
			const atMinute = card.render(120);
			expect(atMinute.map((line) => stripTerminalSequences(line)).join("\n")).toContain("1m 30s");
			vi.setSystemTime(Date.now() + 200);
			expect(card.render(120)).toBe(atMinute);
			vi.setSystemTime(Date.now() + 800);
			const nextSecond = card.render(120);
			expect(nextSecond).not.toBe(atMinute);
			expect(nextSecond.map((line) => stripTerminalSequences(line)).join("\n")).toContain("1m 31s");
		} finally {
			resetBackgroundRunsForSessionBoundary();
			vi.useRealTimers();
		}
	});

	it("admits auto-detached runs via allowOverCap: true past the 4-run cap while enforcing 4/4 on explicit launches and preserving startedAt", () => {
		resetBackgroundRunsForSessionBoundary();
		const files = new Map<string, string>();
		const makeDetails = (task: string): SubagentRunDetails => ({
			roleLabel: "explorer",
			task,
			cwd: "/repo",
			status: "running",
			resolvedModel: "gemini-4-hydrogen",
			planMode: false,
			steps: [{ id: "s1", toolName: "read", summary: "read README.md", status: "done" }],
			turns: 1,
			maxTurns: 200,
			toolCalls: 1,
			elapsedMs: 120_000,
			usage: createEmptySubagentUsage(),
			finalOutput: "Partial foreground notes",
			stoppedAtMaxTurns: false,
			totalOutputChars: 24,
		});

		const register = (
			task: string,
			opts?: { readonly allowOverCap?: boolean; readonly startedAt?: number },
		) =>
			launchBackgroundRunInRegistry({
				initialDetails: makeDetails(task),
				controller: new AbortController(),
				completionPromise: Promise.resolve(),
				allowOverCap: opts?.allowOverCap,
				startedAt: opts?.startedAt,
				createSink(runId, initialContent) {
					const outputPath = `/tmp/${runId}.md`;
					files.set(outputPath, initialContent);
					return {
						outputPath,
						write(content: string) {
							files.set(outputPath, content);
						},
					};
				},
				sendWakeup() {},
			});

		const r1 = register("Explicit 1");
		const r2 = register("Explicit 2");
		const r3 = register("Explicit 3");
		const r4 = register("Explicit 4");
		expect(r1.ok && r2.ok && r3.ok && r4.ok).toBe(true);

		const explicit5 = register("Explicit 5");
		expect(explicit5.ok).toBe(false);

		const promotedStartedAt = 1_000_000;
		const promoted = register("Auto-detached 5", {
			allowOverCap: true,
			startedAt: promotedStartedAt,
		});
		expect(promoted.ok).toBe(true);
		if (!promoted.ok) return;
		expect(getActiveBackgroundRunIds()).toHaveLength(5);
		expect(files.get(promoted.outputPath)).toContain("read README.md");
		expect(files.get(promoted.outputPath)).toContain("Partial foreground notes");

		expect(register("Explicit 6").ok).toBe(false);

		const statusAt150s = getBackgroundStatusResult(promoted.runId, promotedStartedAt + 150_000);
		expect(statusAt150s.ok).toBe(true);
		if (statusAt150s.ok) {
			expect(statusAt150s.details.elapsedMs).toBe(150_000);
			expect(statusAt150s.text).toContain("2m 30s");
		}
		const listAt150s = getBackgroundListResult(promotedStartedAt + 150_000).text;
		expect(listAt150s).toContain("2m 30s");

		resetBackgroundRunsForSessionBoundary();
	});

	it("formats auto-detach tool_result text for single and batch runs with deadline seconds, handle fields, and anti-polling followUp guidance", () => {
		const singleText = formatBackgroundAutoDetachText(
			{
				roleLabel: "explorer",
				task: "Audit repo",
				cwd: "/repo",
				status: "running",
				runId: "bg-7",
				background: true,
				outputPath: "/tmp/bg-7.md",
				planMode: false,
				steps: [],
				turns: 1,
				maxTurns: 200,
				toolCalls: 2,
				elapsedMs: 120_000,
				usage: createEmptySubagentUsage(),
				finalOutput: "",
				stoppedAtMaxTurns: false,
				totalOutputChars: 0,
			},
			120,
		);
		expect(singleText).toContain("explorer Subagent");
		expect(singleText).toContain("120s");
		expect(singleText).toContain("runId: bg-7");
		expect(singleText).toContain("status: running");
		expect(singleText).toContain("outputPath: /tmp/bg-7.md");
		expect(singleText).toContain("followUp");
		expect(singleText.toLowerCase()).toContain('never poll `action: "status"`');

		const batchItem: SubagentBatchItemDetails = {
			index: 0,
			roleLabel: "reviewer",
			task: "Review standards",
			cwd: "/repo",
			status: "running",
			planMode: false,
			steps: [],
			turns: 1,
			maxTurns: 200,
			toolCalls: 1,
			elapsedMs: 60_000,
			usage: createEmptySubagentUsage(),
			finalOutput: "",
			stoppedAtMaxTurns: false,
			totalOutputChars: 0,
		};
		const batchDetails: SubagentBatchDetails = {
			mode: "batch",
			status: "running",
			runId: "bg-8",
			background: true,
			outputPath: "/tmp/bg-8.md",
			planMode: false,
			elapsedMs: 60_000,
			usage: createEmptySubagentUsage(),
			tasks: [batchItem, { ...batchItem, index: 1, task: "Review spec" }],
		};
		const batchText = formatBackgroundAutoDetachText(batchDetails, 60);
		expect(batchText).toContain("parallel batch (2 tasks)");
		expect(batchText).toContain("60s");
		expect(batchText).toContain("runId: bg-8");
		expect(batchText).toContain("status: running");
		expect(batchText).toContain("outputPath: /tmp/bg-8.md");
	});

	it("promotes foreground single and batch cards in place on auto-detach (including run_in_background: false) and preserves ADR-0008 caching across failure/completion", async () => {
		resetBackgroundRunsForSessionBoundary();
		const { dark } = await loadPackageThemes();

		const fgSingle: SubagentRunDetails = {
			roleLabel: "explorer",
			task: "Deep repository trace",
			cwd: "/repo",
			status: "running",
			resolvedModel: "gemini-4-carbon",
			resolvedThinking: "high",
			planMode: false,
			activeTool: { id: "s1", toolName: "read", summary: "read src/index.ts", status: "running" },
			steps: [{ id: "s1", toolName: "read", summary: "read src/index.ts", status: "running" }],
			turns: 1,
			maxTurns: 200,
			toolCalls: 1,
			elapsedMs: 120_000,
			usage: createEmptySubagentUsage(),
			finalOutput: "",
			stoppedAtMaxTurns: false,
			totalOutputChars: 0,
		};

		const singleState: SubagentCardState = {};
		const singleCall = createSubagentCallComponent(
			{ task: fgSingle.task, agent: "explorer", run_in_background: false },
			dark,
			singleState,
		);
		const singleFgRes = createSubagentResultComponent(
			fgSingle,
			{ expanded: false, isPartial: true },
			dark,
			singleState,
		);
		const fgPlain = [...singleCall.render(100), ...singleFgRes.render(100)]
			.map((l) => stripTerminalSequences(l))
			.join("\n");
		expect(fgPlain).not.toContain("[Background]");
		expect(fgPlain).not.toContain("[Stop]");
		expect(fgPlain).toContain("read src/index.ts");

		const promotedSingle = launchBackgroundRunInRegistry({
			initialDetails: fgSingle,
			controller: new AbortController(),
			completionPromise: Promise.resolve(),
			allowOverCap: true,
			createSink: (runId) => ({ outputPath: `/tmp/${runId}.md`, write() {} }),
			sendWakeup() {},
		});
		expect(promotedSingle.ok).toBe(true);
		if (!promotedSingle.ok) return;

		let singleInvalidations = 0;
		const singleBgRes = createSubagentResultComponent(
			promotedSingle.details,
			{ expanded: false, isPartial: false },
			dark,
			singleState,
			{
				invalidate() {
					singleInvalidations += 1;
					singleCall.invalidate();
					singleBgRes.invalidate();
				},
			},
		);
		const promotedPlain = [...singleCall.render(100), ...singleBgRes.render(100)]
			.map((l) => stripTerminalSequences(l))
			.join("\n");
		expect(promotedPlain).toContain("[Background]");
		expect(promotedPlain).toContain("[Stop]");

		updateBackgroundRunProgress(promotedSingle.runId, {
			...fgSingle,
			turns: 2,
			toolCalls: 2,
			activeTool: { id: "s2", toolName: "grep", summary: "grep autoDetach", status: "running" },
			steps: [
				{ id: "s1", toolName: "read", summary: "read src/index.ts", status: "done" },
				{ id: "s2", toolName: "grep", summary: "grep autoDetach", status: "running" },
			],
		});
		expect(singleInvalidations).toBe(1);
		expect(
			singleBgRes
				.render(100)
				.map((l) => stripTerminalSequences(l))
				.join("\n"),
		).toContain("grep autoDetach");

		failBackgroundRunUnexpectedly(promotedSingle.runId, new Error("child crashed"));
		expect(singleInvalidations).toBe(2);
		const callFailFrameA = singleCall.render(100);
		const resFailFrameA = singleBgRes.render(100);
		const callFailFrameB = singleCall.render(100);
		const resFailFrameB = singleBgRes.render(100);
		expect(callFailFrameA).toBe(callFailFrameB);
		expect(resFailFrameA).toBe(resFailFrameB);
		const failPlain = [...callFailFrameA, ...resFailFrameA]
			.map((l) => stripTerminalSequences(l))
			.join("\n");
		expect(failPlain).not.toContain("[Stop]");
		expect(failPlain).toContain("child crashed");

		const batchTask: SubagentBatchItemDetails = {
			index: 0,
			roleLabel: "explorer",
			task: "Check A",
			cwd: "/repo",
			status: "running",
			planMode: false,
			steps: [],
			turns: 1,
			maxTurns: 200,
			toolCalls: 0,
			elapsedMs: 120_000,
			usage: createEmptySubagentUsage(),
			finalOutput: "",
			stoppedAtMaxTurns: false,
			totalOutputChars: 0,
		};
		const fgBatch: SubagentBatchDetails = {
			mode: "batch",
			status: "running",
			planMode: false,
			elapsedMs: 120_000,
			usage: createEmptySubagentUsage(),
			tasks: [batchTask],
		};
		const batchState: SubagentCardState = {};
		const batchCall = createSubagentCallComponent(
			{ tasks: [{ task: "Check A", agent: "explorer" }], run_in_background: false },
			dark,
			batchState,
		);
		const batchFgRes = createSubagentResultComponent(
			fgBatch,
			{ expanded: false, isPartial: true },
			dark,
			batchState,
		);
		const batchFgPlain = [...batchCall.render(100), ...batchFgRes.render(100)]
			.map((l) => stripTerminalSequences(l))
			.join("\n");
		expect(batchFgPlain).not.toContain("[Background]");
		expect(batchFgPlain).not.toContain("[Stop]");

		const promotedBatch = launchBackgroundRunInRegistry({
			initialDetails: fgBatch,
			controller: new AbortController(),
			completionPromise: Promise.resolve(),
			allowOverCap: true,
			createSink: (runId) => ({ outputPath: `/tmp/${runId}.md`, write() {} }),
			sendWakeup() {},
		});
		expect(promotedBatch.ok).toBe(true);
		if (!promotedBatch.ok) return;

		const batchBgRes = createSubagentResultComponent(
			promotedBatch.details,
			{ expanded: false, isPartial: false },
			dark,
			batchState,
		);
		const batchPromotedPlain = [...batchCall.render(100), ...batchBgRes.render(100)]
			.map((l) => stripTerminalSequences(l))
			.join("\n");
		expect(batchPromotedPlain).toContain("[Background]");
		expect(batchPromotedPlain).toContain("[Stop]");

		resetBackgroundRunsForSessionBoundary();
	});

	it("preserves active background runs across reload, buffers mid-reload settlements, clears stale card subscribers, and rebinds wakeup delivery for post-reload completion and user [Stop]", async () => {
		resetBackgroundRunsForSessionBoundary();
		const oldWakeups: Array<{ readonly content: string; readonly triggerTurn: boolean }> = [];
		const newWakeups: Array<{
			readonly content: string;
			readonly triggerTurn: boolean;
			readonly deliverAs?: "followUp";
		}> = [];
		const files = new Map<string, string>();
		let oldInvalidated = false;

		const oldSender = (
			message: { readonly content: string },
			options: { readonly triggerTurn: boolean },
		) => {
			if (oldInvalidated) {
				throw new Error("stale outgoing ExtensionAPI invoked after reload");
			}
			oldWakeups.push({ content: message.content, triggerTurn: options.triggerTurn });
		};
		const newSender = (
			message: { readonly content: string },
			options: { readonly triggerTurn: boolean; readonly deliverAs?: "followUp" },
		) => {
			newWakeups.push({
				content: message.content,
				triggerTurn: options.triggerTurn,
				deliverAs: options.deliverAs,
			});
		};

		const makeDetails = (task: string): SubagentRunDetails => ({
			roleLabel: "explorer",
			task,
			cwd: "/repo",
			status: "running",
			resolvedModel: "gemini-4-hydrogen",
			planMode: false,
			steps: [],
			turns: 0,
			maxTurns: 200,
			toolCalls: 0,
			elapsedMs: 0,
			usage: createEmptySubagentUsage(),
			finalOutput: "",
			stoppedAtMaxTurns: false,
			totalOutputChars: 0,
		});

		const register = (task: string) => {
			const controller = new AbortController();
			const res = launchBackgroundRunInRegistry({
				initialDetails: makeDetails(task),
				controller,
				completionPromise: Promise.resolve(),
				createSink(runId, initialContent) {
					const outputPath = `/tmp/${runId}.md`;
					files.set(outputPath, initialContent);
					return {
						outputPath,
						write(content: string) {
							files.set(outputPath, content);
						},
					};
				},
			});
			return { res, controller };
		};

		syncBackgroundRegistrySession("session-alpha", false);
		resumeBackgroundWakeupDelivery(oldSender);

		const rMid = register("Mid-reload completion");
		const rPost = register("Post-reload completion");
		const rStop = register("Post-reload user stop");
		expect(rMid.res.ok && rPost.res.ok && rStop.res.ok).toBe(true);
		if (!rMid.res.ok || !rPost.res.ok || !rStop.res.ok) return;

		let staleSubscriberCalls = 0;
		subscribeBackgroundRun(rPost.res.runId, () => {
			staleSubscriberCalls += 1;
		});

		/* Reload shutdown preserves runs & controllers, clears stale UI subscribers, and suspends wakeup dispatch */
		suspendBackgroundRegistryForReload();
		oldInvalidated = true;

		expect(rMid.controller.signal.aborted).toBe(false);
		expect(rPost.controller.signal.aborted).toBe(false);
		expect(rStop.controller.signal.aborted).toBe(false);
		expect(getActiveBackgroundRunIds()).toEqual([
			rMid.res.runId,
			rPost.res.runId,
			rStop.res.runId,
		]);

		/* Initial registration of reloaded extension binds sender while staying suspended until session_start */
		bindBackgroundWakeupSender(newSender);

		/* Run settling during the async reload window buffers without throwing or calling either sender yet */
		settleBackgroundRunNaturally(
			rMid.res.runId,
			{ ...makeDetails("Mid-reload completion"), status: "completed", finalOutput: "Mid done" },
			"Mid done",
		);
		expect(oldWakeups).toHaveLength(0);
		expect(newWakeups).toHaveLength(0);

		/* Rebuilt transcript card re-subscribes cleanly before session_start */
		let rebuiltCardCalls = 0;
		subscribeBackgroundRun(rPost.res.runId, () => {
			rebuiltCardCalls += 1;
		});

		/* Reload session_start resumes delivery and flushes buffered wakeups on the deferred macrotask */
		syncBackgroundRegistrySession("session-alpha", false);
		resumeBackgroundWakeupDelivery(newSender);
		expect(newWakeups).toHaveLength(0);

		await new Promise((r) => setTimeout(r, 10));
		expect(oldWakeups).toHaveLength(0);
		expect(newWakeups).toHaveLength(1);
		expect(newWakeups[0]?.content).toContain("Mid done");
		expect(newWakeups[0]?.triggerTurn).toBe(true);
		expect(newWakeups[0]?.deliverAs).toBe("followUp");

		/* Surviving run completing after reload notifies rebuilt card (not stale one) and dispatches through newSender */
		settleBackgroundRunNaturally(
			rPost.res.runId,
			{ ...makeDetails("Post-reload completion"), status: "completed", finalOutput: "Post done" },
			"Post done",
		);
		expect(staleSubscriberCalls).toBe(0);
		expect(rebuiltCardCalls).toBe(1);
		expect(newWakeups).toHaveLength(2);
		expect(newWakeups[1]?.content).toContain("Post done");
		expect(newWakeups[1]?.triggerTurn).toBe(true);

		/* Surviving run stopped by user after reload aborts child and dispatches triggerTurn: false through newSender */
		expect(stopBackgroundRunByUser(rStop.res.runId)).toBe(true);
		expect(rStop.controller.signal.aborted).toBe(true);
		expect(files.get(rStop.res.outputPath)).toContain("- Status: aborted");
		expect(newWakeups).toHaveLength(3);
		expect(newWakeups[2]?.triggerTurn).toBe(false);
		expect(newWakeups[2]?.content).toContain(rStop.res.runId);

		/* Session-boundary reset aborts remaining active runs and flushes terminal aborted status to outputPath */
		const rBoundary = register("Boundary flush run");
		expect(rBoundary.res.ok).toBe(true);
		if (!rBoundary.res.ok) return;
		expect(files.get(rBoundary.res.outputPath)).toContain("- Status: running");
		resetBackgroundRunsForSessionBoundary();
		expect(rBoundary.controller.signal.aborted).toBe(true);
		expect(files.get(rBoundary.res.outputPath)).toContain("- Status: aborted");
		expect(files.get(rBoundary.res.outputPath)).toContain("session ended");
	});

	it("buffers completion and user-stop wakeups in FIFO order during compaction, defers flush past compaction end, handles nested/failed compaction, and drops stale-epoch wakeups on session boundary", async () => {
		resetBackgroundRunsForSessionBoundary();
		const delivered: Array<{
			readonly content: string;
			readonly triggerTurn: boolean;
			readonly deliverAs?: "followUp";
		}> = [];
		const sender = (
			message: { readonly content: string },
			options: { readonly triggerTurn: boolean; readonly deliverAs?: "followUp" },
		) => {
			delivered.push({
				content: message.content,
				triggerTurn: options.triggerTurn,
				deliverAs: options.deliverAs,
			});
		};

		const makeDetails = (task: string): SubagentRunDetails => ({
			roleLabel: "explorer",
			task,
			cwd: "/repo",
			status: "running",
			resolvedModel: "gemini-4-hydrogen",
			planMode: false,
			steps: [],
			turns: 0,
			maxTurns: 200,
			toolCalls: 0,
			elapsedMs: 0,
			usage: createEmptySubagentUsage(),
			finalOutput: "",
			stoppedAtMaxTurns: false,
			totalOutputChars: 0,
		});

		const register = (task: string) =>
			launchBackgroundRunInRegistry({
				initialDetails: makeDetails(task),
				controller: new AbortController(),
				completionPromise: Promise.resolve(),
				createSink: (runId) => ({ outputPath: `/tmp/${runId}.md`, write() {} }),
			});

		syncBackgroundRegistrySession("session-compact-1", false);
		resumeBackgroundWakeupDelivery(sender);

		const r1 = register("First compact run");
		const r2 = register("Second compact run");
		const r3 = register("Third compact run");
		expect(r1.ok && r2.ok && r3.ok).toBe(true);
		if (!r1.ok || !r2.ok || !r3.ok) return;

		/* Both completion and user [Stop] buffer in FIFO order while compaction is active */
		beginBackgroundCompactionDeferral();
		settleBackgroundRunNaturally(
			r1.runId,
			{ ...makeDetails("First compact run"), status: "completed", finalOutput: "FIRST_FIFO" },
			"FIRST_FIFO",
		);
		expect(stopBackgroundRunByUser(r2.runId)).toBe(true);
		expect(delivered).toHaveLength(0);

		/* Ending compaction schedules deferred macrotask flush (not synchronous inside session_compact) */
		endBackgroundCompactionDeferral();
		expect(delivered).toHaveLength(0);

		/* A run settling while deferred flush is already queued stays behind earlier queued wakeups (strict FIFO) */
		settleBackgroundRunNaturally(
			r3.runId,
			{ ...makeDetails("Third compact run"), status: "completed", finalOutput: "THIRD_FIFO" },
			"THIRD_FIFO",
		);
		expect(delivered).toHaveLength(0);

		/* If a second compaction starts before the deferred flush fires, all queued wakeups stay buffered */
		beginBackgroundCompactionDeferral();
		await new Promise((r) => setTimeout(r, 10));
		expect(delivered).toHaveLength(0);

		/* Releasing the second compaction flushes all three in exact FIFO order after the macrotask */
		endBackgroundCompactionDeferral();
		expect(delivered).toHaveLength(0);
		await new Promise((r) => setTimeout(r, 10));
		expect(delivered).toHaveLength(3);
		expect(delivered[0]?.content).toContain("FIRST_FIFO");
		expect(delivered[0]?.triggerTurn).toBe(true);
		expect(delivered[0]?.deliverAs).toBe("followUp");
		expect(delivered[1]?.content).toContain(r2.runId);
		expect(delivered[1]?.triggerTurn).toBe(false);
		expect(delivered[2]?.content).toContain("THIRD_FIFO");
		expect(delivered[2]?.triggerTurn).toBe(true);

		/* Stale-epoch wakeups buffered during compaction are discarded on a real session boundary */
		const rStale = register("Stale epoch run");
		expect(rStale.ok).toBe(true);
		if (!rStale.ok) return;
		beginBackgroundCompactionDeferral();
		settleBackgroundRunNaturally(
			rStale.runId,
			{ ...makeDetails("Stale epoch run"), status: "completed", finalOutput: "STALE_EPOCH" },
			"STALE_EPOCH",
		);
		endBackgroundCompactionDeferral();
		/* Session switches before deferred flush runs */
		syncBackgroundRegistrySession("session-compact-2", true);
		resumeBackgroundWakeupDelivery(sender);
		await new Promise((r) => setTimeout(r, 15));
		expect(delivered).toHaveLength(3);

		resetBackgroundRunsForSessionBoundary();
	});
});

describe("Subagent card Markdown rendering", () => {
	it("renders Markdown for both task and finalOutput in single card preview and expanded views", async () => {
		const { dark, light } = await loadPackageThemes();
		const details: SubagentRunDetails = {
			roleLabel: "explorer",
			resolvedModel: "gemini-4-hydrogen",
			resolvedThinking: "low",
			cwd: "/tmp/project",
			maxTurns: 25,
			planMode: false,
			task: "## Audit **core** `src/index.ts`\n\n- Check **exports** and `registerTool`\n- Verify \x1b[31minjected\x1b[0m escapes",
			status: "completed",
			steps: [],
			turns: 1,
			toolCalls: 1,
			elapsedMs: 900,
			usage: createEmptySubagentUsage(),
			finalOutput: [
				"## Summary",
				"",
				"Found **clean** wiring in `src/index.ts`.",
				"",
				"- Item one",
				"- Item two",
				"",
				"```ts",
				"const ok = true;",
				"```",
			].join("\n"),
			stoppedAtMaxTurns: false,
			totalOutputChars: 110,
		};

		const collapsedState: SubagentCardState = {};
		const collapsedCall = createSubagentCallComponent(
			{ task: details.task, agent: "explorer" },
			dark,
			collapsedState,
		);
		const collapsedRes = createSubagentResultComponent(
			details,
			{ expanded: false, isPartial: false },
			dark,
			collapsedState,
		);
		const collapsedCallLines = collapsedCall.render(80);
		const collapsedResLines = collapsedRes.render(80);
		expect(collapsedRes.render(80)).toBe(collapsedResLines);

		const collapsedAll = [...collapsedCallLines, ...collapsedResLines];
		for (const line of collapsedAll) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(80);
		}

		const collapsedTaskLine = collapsedCallLines[1] ?? "";
		const collapsedTaskPlain = stripTerminalSequences(collapsedTaskLine);
		expect(collapsedTaskPlain).toContain("Audit core src/index.ts");
		expect(collapsedTaskPlain).not.toContain("##");
		expect(collapsedTaskPlain).not.toContain("**");
		expect(collapsedTaskPlain).not.toContain("`src/index.ts`");
		expect(collapsedTaskLine).toContain(dark.fg("mdCode", "src/index.ts"));

		const collapsedBodyPlain = collapsedResLines.map((l) => stripTerminalSequences(l)).join("\n");
		expect(collapsedBodyPlain).toContain("Summary");
		expect(collapsedBodyPlain).not.toContain("## Summary");
		expect(collapsedBodyPlain).toContain("Found clean wiring in src/index.ts.");
		expect(collapsedBodyPlain).not.toContain("**clean**");
		expect(collapsedBodyPlain).toContain("…");
		expect(collapsedResLines.join("\n")).toContain(dark.fg("mdHeading", dark.bold("Summary")));
		expect(collapsedResLines.join("\n")).toContain(dark.fg("mdCode", "src/index.ts"));

		const expandedState: SubagentCardState = {};
		const expandedRes = createSubagentResultComponent(
			details,
			{ expanded: true, isPartial: false },
			light,
			expandedState,
		);
		const expandedLines = expandedRes.render(80);
		for (const line of expandedLines) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(80);
		}
		const expandedRaw = expandedLines.join("\n");
		const expandedPlain = expandedLines.map((l) => stripTerminalSequences(l)).join("\n");
		expect(expandedPlain).toContain("Audit core src/index.ts");
		expect(expandedPlain).toContain("Check exports and registerTool");
		expect(expandedPlain).toContain("Verify injected escapes");
		expect(expandedPlain).not.toContain("## Audit");
		expect(expandedPlain).not.toContain("**exports**");
		expect(expandedPlain).toContain("const ok = true;");
		expect(expandedRaw).not.toContain("\x1b[31m");
		expect(expandedRaw).toContain(light.fg("mdCode", "registerTool"));
		expect(expandedRaw).toContain(light.fg("mdHeading", light.bold("Summary")));
	});

	it("renders Markdown for task and finalOutput in batch cards and background notifications", async () => {
		const { dark } = await loadPackageThemes();
		const batchDetails: SubagentBatchDetails = {
			mode: "batch",
			status: "completed",
			planMode: false,
			background: true,
			runId: "bg-md-1",
			elapsedMs: 1200,
			usage: createEmptySubagentUsage(),
			tasks: [
				{
					index: 0,
					roleLabel: "explorer",
					resolvedModel: "gemini-4-hydrogen",
					resolvedThinking: "low",
					cwd: "/tmp/project",
					maxTurns: 25,
					planMode: false,
					task: "## Inspect `src/shared/`\n\nCheck **exports** carefully.",
					status: "completed",
					steps: [],
					turns: 1,
					toolCalls: 1,
					elapsedMs: 600,
					usage: createEmptySubagentUsage(),
					finalOutput: "## Findings\n\nAll **helpers** in `markdown-render.ts` are clean.",
					stoppedAtMaxTurns: false,
					totalOutputChars: 62,
				},
			],
		};

		const batchState: SubagentCardState = {};
		const collapsedBatch = createSubagentResultComponent(
			batchDetails,
			{ expanded: false, isPartial: false },
			dark,
			batchState,
		);
		const collapsedBatchLines = collapsedBatch.render(100);
		for (const line of collapsedBatchLines) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(100);
		}
		const collapsedBatchRaw = collapsedBatchLines.join("\n");
		const collapsedBatchPlain = collapsedBatchLines.map((l) => stripTerminalSequences(l)).join("\n");
		expect(collapsedBatchPlain).toContain("Findings");
		expect(collapsedBatchPlain).not.toContain("## Findings");
		expect(collapsedBatchRaw).toContain(dark.fg("mdHeading", dark.bold("Findings")));

		const expandedBatch = createSubagentResultComponent(
			batchDetails,
			{ expanded: true, isPartial: false },
			dark,
			batchState,
		);
		const expandedBatchLines = expandedBatch.render(100);
		for (const line of expandedBatchLines) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(100);
		}
		const expandedBatchRaw = expandedBatchLines.join("\n");
		const expandedBatchPlain = expandedBatchLines.map((l) => stripTerminalSequences(l)).join("\n");
		expect(expandedBatchPlain).toContain("Inspect src/shared/");
		expect(expandedBatchPlain).toContain("Check exports carefully.");
		expect(expandedBatchPlain).not.toContain("## Inspect");
		expect(expandedBatchPlain).not.toContain("**exports**");
		expect(expandedBatchPlain).toContain("All helpers in markdown-render.ts are clean.");
		expect(expandedBatchPlain).not.toContain("**helpers**");
		expect(expandedBatchRaw).toContain(dark.fg("mdCode", "src/shared/"));
		expect(expandedBatchRaw).toContain(dark.fg("mdCode", "markdown-render.ts"));

		const notifCollapsed = createSubagentNotificationComponent(
			{ content: "fallback", details: batchDetails },
			{ expanded: false },
			dark,
		);
		const notifLines = notifCollapsed.render(100);
		expect(notifLines.map((l) => stripTerminalSequences(l)).join("\n")).not.toContain("## Findings");
		expect(notifLines.join("\n")).toContain(dark.fg("mdHeading", dark.bold("Findings")));
	});
});



