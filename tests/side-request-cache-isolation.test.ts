import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { explainer } from "../src/features/ask-user/explain.ts";
import {
	createAssistantMessageEventStream,
	createInteractiveHarness,
	fauxAssistantMessage,
	getCurrentSystemPrompt,
	REPO_ROOT,
	type AssistantMessage,
	type InteractiveHarness,
	type SimpleStreamOptions,
	type TranscriptContext,
} from "./harness/index.ts";

function buildSimulatedUsage(input: number, cacheRead: number): AssistantMessage["usage"] {
	const output = 40;
	const inputCost = (input / 1_000_000) * 2;
	const outputCost = (output / 1_000_000) * 10;
	const cacheReadCost = (cacheRead / 1_000_000) * 0.2;
	return {
		input,
		output,
		cacheRead,
		cacheWrite: 0,
		totalTokens: input + cacheRead + output,
		cost: {
			input: inputCost,
			output: outputCost,
			cacheRead: cacheReadCost,
			cacheWrite: 0,
			total: inputCost + outputCost + cacheReadCost,
		},
	};
}

function createInstantReplyStream(
	model: Model<string>,
	text: string,
	usage: AssistantMessage["usage"],
) {
	const stream = createAssistantMessageEventStream();
	const message: AssistantMessage = {
		role: "assistant",
		content: [{ type: "text", text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage,
		stopReason: "stop",
		timestamp: Date.now(),
	};
	queueMicrotask(() => {
		stream.push({ type: "start", partial: message });
		stream.push({ type: "done", reason: "stop", message });
	});
	return stream;
}

describe("Side-request prompt-cache & stateful conversation isolation", () => {
	let harness: InteractiveHarness | undefined;
	const tempDirs: string[] = [];

	function allocateTempDir(prefix: string): string {
		const dir = mkdtempSync(join(realpathSync(tmpdir()), prefix));
		tempDirs.push(dir);
		return dir;
	}

	afterEach(async () => {
		if (harness) {
			await harness.dispose();
			harness = undefined;
		}
		for (const dir of tempDirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("skips background Prompt Suggestion on stateful agy:// transports so live conversations never incur phantom turns or Cache miss notices", async () => {
		const agentDir = allocateTempDir("pi-ui-agy-cm-agent-");
		writeFileSync(
			join(agentDir, "pi-ui.json"),
			`${JSON.stringify({ promptSuggestions: true }, null, 2)}\n`,
			"utf8",
		);

		let liveConversationTurns = 0;
		let totalProviderCalls = 0;
		let liveConversationPolluted = false;

		harness = await createInteractiveHarness({
			agentDir,
			settings: {
				defaultProvider: "antigravity",
				defaultModel: "gemini-4-carbon",
				notices: {
					cacheMisses: true,
				},
			},
			extensionFactories: [
				(pi) => {
					pi.registerProvider("antigravity", {
						baseUrl: "agy://local-stream-json",
						apiKey: "agy-local-session",
						api: "antigravity-stream-json",
						models: [
							{
								id: "gemini-4-carbon",
								name: "Gemini 4 Carbon",
								reasoning: true,
								input: ["text", "image"],
								cost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 0 },
								contextWindow: 1_000_000,
								maxTokens: 65_536,
							},
						],
						streamSimple: (
							model: Model<string>,
							context: TranscriptContext,
							options?: SimpleStreamOptions,
						) => {
							totalProviderCalls += 1;
							const isolated = options?.cacheRetention === "none";
							const lastMsg = JSON.stringify(context.messages.at(-1) ?? {});
							const isSuggestion = lastMsg.includes("[Prompt suggestion]");

							if (!isolated) {
								liveConversationTurns += 1;
								if (isSuggestion) {
									liveConversationPolluted = true;
								}
							}

							if (isSuggestion) {
								return createInstantReplyStream(
									model,
									"Run tests next",
									buildSimulatedUsage(50_000, 0),
								);
							}

							const promptTokens = 45_000 + liveConversationTurns * 2_000;
							const isFirstTurn = liveConversationTurns === 1;
							const cacheRead =
								isFirstTurn || liveConversationPolluted ? 0 : promptTokens - 2_000;
							const input = promptTokens - cacheRead;
							return createInstantReplyStream(
								model,
								`Antigravity turn ${liveConversationTurns} complete.`,
								buildSimulatedUsage(input, cacheRead),
							);
						},
					});
				},
			],
		});

		const agyModel = harness.modelRegistry.find("antigravity", "gemini-4-carbon");
		expect(agyModel).toBeDefined();
		await harness.session.setModel(agyModel!);

		await harness.submitInput("Inspect deployment config");
		await harness.flush();
		await new Promise<void>((resolve) => setTimeout(resolve, 30));

		await harness.submitInput("Verify healthcheck timeout");
		await harness.flush();
		await new Promise<void>((resolve) => setTimeout(resolve, 30));

		const screenText = harness.screen().text();
		expect(liveConversationPolluted).toBe(false);
		expect(liveConversationTurns).toBe(2);
		expect(totalProviderCalls).toBe(2);
		expect(screenText).not.toContain("Cache miss");
	});

	it("passes disableContinuation: true and maxRetries: 0 on HTTP Prompt Suggestion calls to preserve server-side thread continuation", async () => {
		const agentDir = allocateTempDir("pi-ui-http-cm-agent-");
		writeFileSync(
			join(agentDir, "pi-ui.json"),
			`${JSON.stringify({ promptSuggestions: true }, null, 2)}\n`,
			"utf8",
		);

		harness = await createInteractiveHarness({
			agentDir,
			responses: [
				fauxAssistantMessage("First HTTP reply."),
				fauxAssistantMessage("Second HTTP reply."),
			],
			suggestionResponses: [
				fauxAssistantMessage("Run integration suite"),
				fauxAssistantMessage("Open pull request"),
			],
		});

		await harness.submitInput("Start HTTP session");
		const deadline = Date.now() + 2_000;
		while (Date.now() < deadline && harness.suggestionCalls.length < 1) {
			await new Promise<void>((resolve) => setTimeout(resolve, 10));
		}
		await harness.flush();

		expect(harness.suggestionCalls).toHaveLength(1);
		const suggestionOptions = harness.suggestionCalls[0]?.options;
		expect(suggestionOptions?.sessionId).toBe(harness.calls[0]?.options?.sessionId);
		expect(suggestionOptions?.disableContinuation).toBe(true);
		expect(suggestionOptions?.maxRetries).toBe(0);
	});

	it("isolates ask_user_question explainer requests with disableContinuation on HTTP models and cacheRetention: none on stateful agy:// models", async () => {
		const recordedCalls: Array<{
			readonly model: Model<string>;
			readonly systemPrompt: string | undefined;
			readonly options: SimpleStreamOptions | undefined;
		}> = [];

		const runExplainForModel = async (model: Model<string>) => {
			const fakeCtx = {
				model,
				thinkingLevel: "medium",
				sessionManager: {
					getSessionId: () => "session-abc-123",
					buildSessionProjection: () => ({
						messages: [
							{
								role: "user",
								content: [{ type: "text", text: "Help configure caching" }],
								timestamp: 1_000,
							},
						],
					}),
				},
				modelRegistry: {
					streamSimple: (
						calledModel: Model<string>,
						context: TranscriptContext,
						options?: SimpleStreamOptions,
					) => {
						recordedCalls.push({
							model: calledModel,
							systemPrompt: getCurrentSystemPrompt(context.messages),
							options,
						});
						const stream = createAssistantMessageEventStream();
						const reply: AssistantMessage = {
							role: "assistant",
							content: [{ type: "text", text: "Option A keeps TTL short." }],
							api: calledModel.api,
							provider: calledModel.provider,
							model: calledModel.id,
							usage: buildSimulatedUsage(1_000, 0),
							stopReason: "stop",
							timestamp: 2_000,
						};
						queueMicrotask(() => {
							stream.push({ type: "start", partial: reply });
							stream.push({
								type: "text_delta",
								contentIndex: 0,
								delta: "Option A keeps TTL short.",
								partial: reply,
							});
							stream.push({ type: "done", reason: "stop", message: reply });
						});
						return stream;
					},
				},
			} as unknown as ExtensionContext;

			const explain = explainer(
				fakeCtx,
				{
					questions: [
						{
							question: "Which cache policy should we use?",
							options: [{ label: "Short TTL" }, { label: "Long TTL" }],
						},
					],
				},
				() => [
					{
						role: "user",
						content: [{ type: "text", text: "Help configure caching" }],
						timestamp: 1_000,
					},
				],
				() => {},
			);

			const text = await explain(0, new AbortController().signal, () => {});
			expect(text).toBe("Option A keeps TTL short.");
		};

		await runExplainForModel({
			id: "claude-sonnet-4-5",
			name: "Claude Sonnet",
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl: "https://api.anthropic.com",
			reasoning: true,
			input: ["text"],
			cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
			contextWindow: 200_000,
			maxTokens: 16_384,
		});

		await runExplainForModel({
			id: "gemini-4-carbon",
			name: "Gemini 4 Carbon",
			api: "antigravity-stream-json",
			provider: "antigravity",
			baseUrl: "agy://local-stream-json",
			reasoning: true,
			input: ["text"],
			cost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 0 },
			contextWindow: 1_000_000,
			maxTokens: 65_536,
		});

		expect(recordedCalls).toHaveLength(2);
		expect(recordedCalls[0]?.options).toMatchObject({
			sessionId: "session-abc-123",
			disableContinuation: true,
			reasoning: "medium",
		});
		expect(recordedCalls[0]?.options?.cacheRetention).toBeUndefined();

		expect(recordedCalls[1]?.options).toMatchObject({
			cacheRetention: "none",
			disableContinuation: true,
			reasoning: "medium",
		});
		expect(recordedCalls[1]?.options?.sessionId).toBeUndefined();
	});

	it("flags un-isolated side LLM requests in src/ via pi-ui/isolated-side-requests AST rule", () => {
		const sandbox = allocateTempDir("pi-ui-side-lint-");
		symlinkSync(join(REPO_ROOT, "scripts"), join(sandbox, "scripts"), "dir");
		symlinkSync(join(REPO_ROOT, "baselines"), join(sandbox, "baselines"), "dir");
		symlinkSync(join(REPO_ROOT, "node_modules"), join(sandbox, "node_modules"), "dir");
		symlinkSync(join(REPO_ROOT, "oxlint.config.ts"), join(sandbox, "oxlint.config.ts"), "file");
		mkdirSync(join(sandbox, "src", "features", "probe"), { recursive: true });
		mkdirSync(join(sandbox, "src", "shared"), { recursive: true });
		writeFileSync(
			join(sandbox, "src", "shared", "side-request-options.ts"),
			"export function buildSideRequestStreamOptions(_m: unknown, o: Record<string, unknown>) { return o; }\n",
			"utf8",
		);
		writeFileSync(
			join(sandbox, "src", "features", "probe", "bad.ts"),
			[
				"interface Registry { streamSimple(m: unknown, c: unknown, o?: unknown): unknown;",
				"\tcompleteSimple(m: unknown, c: unknown, o?: unknown): unknown;",
				"\tstream(m: unknown, c: unknown, o?: unknown): unknown; }",
				"export function runBad(ctx: { modelRegistry: Registry }, m: unknown, c: unknown, raw: Record<string, unknown>) {",
				"\tctx.modelRegistry.streamSimple(m, c, { sessionId: 's1' });",
				"\tctx.modelRegistry.streamSimple(m, c);",
				"\tctx.modelRegistry.completeSimple(m, c, raw);",
				"\tctx.modelRegistry.stream(m, c, { sessionId: 's1' });",
				"}",
			].join("\n"),
			"utf8",
		);
		writeFileSync(
			join(sandbox, "src", "features", "probe", "good.ts"),
			[
				'import { buildSideRequestStreamOptions } from "../../shared/side-request-options.ts";',
				"interface Registry { streamSimple(m: unknown, c: unknown, o?: unknown): unknown;",
				"\tcompleteSimple(m: unknown, c: unknown, o?: unknown): unknown; }",
				"export function runGood(ctx: { modelRegistry: Registry }, m: unknown, c: unknown) {",
				"\tconst opts = buildSideRequestStreamOptions(m, { sessionId: 's1' });",
				"\tctx.modelRegistry.streamSimple(m, c, opts);",
				"\tconst nestedOk = () => ctx.modelRegistry.streamSimple(m, c, opts);",
				"\tnestedOk();",
				"\tctx.modelRegistry.completeSimple(m, c, buildSideRequestStreamOptions(m, { sessionId: 's1' }));",
				"}",
			].join("\n"),
			"utf8",
		);
		writeFileSync(
			join(sandbox, "src", "features", "probe", "shadowed-and-mutated.ts"),
			[
				'import { buildSideRequestStreamOptions } from "../../shared/side-request-options.ts";',
				"interface Registry { streamSimple(m: unknown, c: unknown, o?: unknown): unknown; }",
				"export function runShadowedAndMutated(ctx: { modelRegistry: Registry }, m: unknown, c: unknown, raw: Record<string, unknown>) {",
				"\tconst opts = buildSideRequestStreamOptions(m, { sessionId: 's1' });",
				"\tfunction innerParam(opts: unknown) {",
				"\t\tctx.modelRegistry.streamSimple(m, c, opts);",
				"\t}",
				"\tconst innerDestructured = ({ opts }: { opts: unknown }) => {",
				"\t\tctx.modelRegistry.streamSimple(m, c, opts);",
				"\t};",
				"\t{",
				"\t\tconst opts = raw;",
				"\t\tctx.modelRegistry.streamSimple(m, c, opts);",
				"\t}",
				"\ttry {",
				"\t\tthrow raw;",
				"\t} catch (opts) {",
				"\t\tctx.modelRegistry.streamSimple(m, c, opts);",
				"\t}",
				"\tlet mutableOpts = buildSideRequestStreamOptions(m, { sessionId: 's1' });",
				"\tctx.modelRegistry.streamSimple(m, c, mutableOpts);",
				"\tmutableOpts = raw;",
				"\tctx.modelRegistry.streamSimple(m, c, mutableOpts);",
				"\tconst mutatedAssign = buildSideRequestStreamOptions(m, { sessionId: 's1' });",
				"\tObject.assign(mutatedAssign, raw);",
				"\tctx.modelRegistry.streamSimple(m, c, mutatedAssign);",
				"\tconst mutatedProp = buildSideRequestStreamOptions(m, { sessionId: 's1' });",
				"\t(mutatedProp as Record<string, unknown>).sessionId = 'live';",
				"\tctx.modelRegistry.streamSimple(m, c, mutatedProp);",
				"\tconst mutatedDelete = buildSideRequestStreamOptions(m, { sessionId: 's1' });",
				"\tdelete (mutatedDelete as Record<string, unknown>).disableContinuation;",
				"\tctx.modelRegistry.streamSimple(m, c, mutatedDelete);",
				"\treturn [opts, innerParam, innerDestructured];",
				"}",
			].join("\n"),
			"utf8",
		);

		const oxlintBin = join(
			REPO_ROOT,
			"node_modules",
			".bin",
			process.platform === "win32" ? "oxlint.cmd" : "oxlint",
		);
		const runLint = (target: string) => {
			const result = spawnSync(
				oxlintBin,
				["-c", join(sandbox, "oxlint.config.ts"), "-f", "json", target],
				{ cwd: sandbox, encoding: "utf8" },
			);
			const parsed = JSON.parse(result.stdout || '{"diagnostics":[]}') as {
				diagnostics?: Array<{ code: string; message: string }>;
			};
			return (parsed.diagnostics ?? []).filter(
				(d) => d.code === "pi-ui(isolated-side-requests)",
			);
		};

		const badHits = runLint("src/features/probe/bad.ts");
		expect(badHits).toHaveLength(4);
		expect(badHits[0]?.message).toContain("buildSideRequestStreamOptions()");
		expect(runLint("src/features/probe/good.ts")).toEqual([]);
		const shadowedAndMutatedHits = runLint("src/features/probe/shadowed-and-mutated.ts");
		expect(shadowedAndMutatedHits).toHaveLength(9);

		writeFileSync(
			join(sandbox, "src", "features", "probe", "forward-and-aliased.ts"),
			[
				'import { buildSideRequestStreamOptions } from "../../shared/side-request-options.ts";',
				"interface Registry { streamSimple(m: unknown, c: unknown, o?: unknown): unknown; }",
				"export function runForwardAndAliased(ctx: { modelRegistry: Registry }, m: unknown, c: unknown, raw: Record<string, unknown>) {",
				"\tconst opts = buildSideRequestStreamOptions(m, { sessionId: 's1' });",
				"\t{",
				"\t\tconst call = () => ctx.modelRegistry.streamSimple(m, c, opts);",
				"\t\tconst opts = raw;",
				"\t\tcall();",
				"\t}",
				"\t{",
				"\t\tconst localOpts = buildSideRequestStreamOptions(m, { sessionId: 's1' });",
				"\t\tconst call = () => ctx.modelRegistry.streamSimple(m, c, localOpts);",
				"\t\t(localOpts as Record<string, unknown>).disableContinuation = false;",
				"\t\tcall();",
				"\t}",
				"\tconst aliasedOpts = buildSideRequestStreamOptions(m, { sessionId: 's1' });",
				"\tconst alias = aliasedOpts;",
				"\t(alias as Record<string, unknown>).disableContinuation = false;",
				"\tctx.modelRegistry.streamSimple(m, c, aliasedOpts);",
				"\tconst assignedOpts = buildSideRequestStreamOptions(m, { sessionId: 's1' });",
				"\tlet alias2: unknown;",
				"\talias2 = assignedOpts;",
				"\tctx.modelRegistry.streamSimple(m, c, assignedOpts);",
				"\tconst escapedOpts = buildSideRequestStreamOptions(m, { sessionId: 's1' });",
				"\tconst leak = (v: unknown) => v;",
				"\tleak(escapedOpts);",
				"\tctx.modelRegistry.streamSimple(m, c, escapedOpts);",
				"\treturn [opts, alias2];",
				"}",
			].join("\n"),
			"utf8",
		);
		const forwardAndAliasedHits = runLint("src/features/probe/forward-and-aliased.ts");
		expect(forwardAndAliasedHits).toHaveLength(5);
	});
});
