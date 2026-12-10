import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import v8 from "node:v8";
import vm from "node:vm";
import {
	createBashToolDefinition,
	createCodemodeExtension,
	defineTool,
	ToolExecutionComponent,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { buildRowResultSnapshot } from "../src/features/tool-calls/row-snapshot.ts";
import { stopAllAnimations } from "../src/shared/animation-scheduler.ts";
import { findChatContainer } from "../src/shared/host-tui-tree.ts";
import { getActiveHostRuntime } from "../src/shared/host-runtime.ts";
import {
	createInteractiveHarness,
	fauxAssistantMessage,
	fauxToolCall,
	type InteractiveHarness,
} from "./harness/index.ts";

v8.setFlagsFromString("--expose_gc");
const forceGarbageCollection = vm.runInNewContext("gc") as () => void;

async function drainAndCollectGarbage(): Promise<void> {
	for (let pass = 0; pass < 4; pass += 1) {
		await new Promise<void>((resolve) => setImmediate(resolve));
		forceGarbageCollection();
	}
}

function findToolExecutionComponents(): Array<Record<string, unknown>> {
	const runtime = getActiveHostRuntime();
	if (!runtime) return [];
	const chat = findChatContainer(runtime.tui);
	if (!chat) return [];
	const found: Array<Record<string, unknown>> = [];
	const visit = (node: unknown) => {
		if (!node || typeof node !== "object") return;
		if (node instanceof ToolExecutionComponent) {
			found.push(node as unknown as Record<string, unknown>);
		}
		const children = (node as { children?: unknown[] }).children;
		if (Array.isArray(children)) {
			for (const child of children) visit(child);
		}
	};
	visit(chat);
	return found;
}

describe("Tool row streaming memory retention & O(N) partial codemode snapshots", () => {
	let harness: InteractiveHarness | undefined;
	const tempDirs: string[] = [];

	afterEach(async () => {
		stopAllAnimations();
		if (harness) {
			await harness.dispose();
			harness = undefined;
		}
		stopAllAnimations();
		while (tempDirs.length > 0) {
			rmSync(tempDirs.pop()!, { recursive: true, force: true });
		}
	});

	it("releases intermediate partialResult snapshots and replaced call/result components across streaming codemode and bash updates", async () => {
		const projDir = mkdtempSync(join(tmpdir(), "pi-ui-row-gc-"));
		tempDirs.push(projDir);
		mkdirSync(join(projDir, ".pi"), { recursive: true });
		writeFileSync(
			join(projDir, ".pi", "pi-ui.json"),
			JSON.stringify({ toolDensity: "diff-focus" }, null, 2),
			"utf8",
		);

		const mcpTool = defineTool({
			name: "mcp__figcraft__run_command",
			label: "mcp__figcraft__run_command",
			description: "Synthetic MCP node inspector",
			parameters: Type.Object({
				command: Type.String(),
				params: Type.Object({ id: Type.Number() }),
			}),
			async execute(_toolCallId, args) {
				const id = (args as { params: { id: number } }).params.id;
				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({ id, name: `node-${id}`, type: "FRAME", clip: true }),
						},
					],
					details: {},
				};
			},
		});

		const streamingBash = createBashToolDefinition(projDir, {
			operations: {
				async exec(_cmd, _cwd, opts) {
					for (let i = 0; i < 60; i += 1) {
						opts.onData(Buffer.from(`chunk-line-${i}\n`, "utf8"));
						await new Promise<void>((resolve) => setImmediate(resolve));
					}
					return { exitCode: 0 };
				},
			},
		});

		const nestedCallCount = 120;
		const cmScript = [
			`for (let i = 0; i < ${nestedCallCount}; i += 1) {`,
			"  await tools.mcp__figcraft__run_command({ command: 'node.get', params: { id: 1000 + i } });",
			"}",
			`return JSON.stringify({ inspected: ${nestedCallCount} });`,
		].join("\n");

		harness = await createInteractiveHarness({
			theme: "light",
			cwd: projDir,
			projectTrusted: true,
			width: 140,
			height: 45,
			extensionFactories: [createCodemodeExtension()],
			customTools: [mcpTool, streamingBash],
			responses: [
				fauxAssistantMessage(
					[
						fauxToolCall("codemode", { code: cmScript }, { id: "cm-leak-check" }),
						fauxToolCall("bash", { command: "npm run stream-check" }, { id: "bash-leak-check" }),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("Sweep complete."),
			],
		});
		harness.session.setActiveToolsByName(["codemode", "mcp__figcraft__run_command", "bash"]);

		const partialResultRefs: Array<WeakRef<object>> = [];
		const seenCallComponents = new WeakSet<object>();
		const seenResultComponents = new WeakSet<object>();
		const callComponentRefs: Array<WeakRef<object>> = [];
		const resultComponentRefs: Array<WeakRef<object>> = [];

		const unsub = harness.session.subscribe((event) => {
			if (event.type === "tool_execution_update" && event.partialResult && typeof event.partialResult === "object") {
				partialResultRefs.push(new WeakRef(event.partialResult));
			}
			for (const row of findToolExecutionComponents()) {
				const callComp = row.callRendererComponent;
				if (callComp && typeof callComp === "object" && !seenCallComponents.has(callComp)) {
					seenCallComponents.add(callComp);
					callComponentRefs.push(new WeakRef(callComp));
				}
				const resComp = row.resultRendererComponent;
				if (resComp && typeof resComp === "object" && !seenResultComponents.has(resComp)) {
					seenResultComponents.add(resComp);
					resultComponentRefs.push(new WeakRef(resComp));
				}
			}
		});

		await harness.submitInput("Run large codemode and bash stream");
		unsub();

		expect(partialResultRefs.length).toBeGreaterThanOrEqual(nestedCallCount * 2);
		expect(resultComponentRefs.length).toBeGreaterThanOrEqual(nestedCallCount);

		await drainAndCollectGarbage();

		const activeComponents = new Set<object>();
		for (const row of findToolExecutionComponents()) {
			if (row.callRendererComponent && typeof row.callRendererComponent === "object") {
				activeComponents.add(row.callRendererComponent);
			}
			if (row.resultRendererComponent && typeof row.resultRendererComponent === "object") {
				activeComponents.add(row.resultRendererComponent);
			}
		}

		const leakedPartialResults = partialResultRefs.filter((ref) => ref.deref() !== undefined).length;
		const leakedReplacedCallComponents = callComponentRefs.filter((ref) => {
			const target = ref.deref();
			return target !== undefined && !activeComponents.has(target);
		}).length;
		const leakedReplacedResultComponents = resultComponentRefs.filter((ref) => {
			const target = ref.deref();
			return target !== undefined && !activeComponents.has(target);
		}).length;

		expect(leakedPartialResults).toBe(0);
		expect(leakedReplacedCallComponents).toBe(0);
		expect(leakedReplacedResultComponents).toBe(0);

		const settledText = harness.screen().text();
		expect(settledText).toContain("mcp__figcraft__run_command 120");
		const cmHeaderPos = harness.screen().findText("mcp__figcraft__run_command 120")!;
		await harness.mouseClick(cmHeaderPos.col, cmHeaderPos.row);
		const expandedBottomText = harness.screen().text();
		expect(expandedBottomText).toContain('{"id":1119}');
		expect(expandedBottomText).toContain('{"inspected":120}');

		await harness.mouseWheel("up", 20, 15, 45);
		expect(harness.screen().text()).toContain('{"id":1000}');
	});

	it("formats only head/tail preview entries during partial codemode updates while formatting all calls once settled", () => {
		let middlePropertyReads = 0;
		const totalUpdates = 150;
		const calls: Array<{ name: string; args: string; status: string }> = [];

		for (let step = 0; step < totalUpdates; step += 1) {
			const idx = step;
			const entry = {
				get name() {
					if (idx >= 3 && idx < calls.length - 4) {
						middlePropertyReads += 1;
					}
					return "mcp__figcraft__run_command";
				},
				args: `{"id":${idx}}`,
				status: "ok",
			};
			calls.push(entry);

			buildRowResultSnapshot({
				name: "codemode",
				kind: "custom",
				args: { code: "return 1;" },
				result: { content: [], details: { calls: [...calls] } },
				output: "",
				isError: false,
				isPartial: true,
			});
		}

		expect(middlePropertyReads).toBe(0);

		const settled = buildRowResultSnapshot({
			name: "codemode",
			kind: "custom",
			args: { code: "return 1;" },
			result: { content: [], details: { calls: [...calls] } },
			output: "",
			isError: false,
			isPartial: false,
		});
		expect(settled.extractedCmd?.lines).toHaveLength(totalUpdates);
		expect(settled.lineSummary).toBe(`${totalUpdates} lines`);
		expect(middlePropertyReads).toBeGreaterThan(totalUpdates - 10);
	});
});
