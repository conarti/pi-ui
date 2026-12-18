import {
	ToolExecutionComponent,
	type FileEntry,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { createResponseMetricsRecorder } from "../src/features/context-inspector/step-recorder.js";
import { ToolGroupComponent, type ToolGroupComponentOptions } from "../src/features/tool-calls/grouping.js";
import {
	getActiveHostRuntime,
	getRenderPassContext,
	isActiveHostFullscreen,
} from "../src/shared/host-runtime.js";
import {
	findChatContainer,
	getContainerChildLines,
} from "../src/shared/host-tui-tree.js";
import {
	getActivePiUiRenderPassId,
	withPiUiConfigRenderPass,
} from "../src/shared/pi-ui-config.js";
import {
	createInteractiveHarness,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
} from "./harness/index.js";

interface SeedPusher {
	(entry: Record<string, unknown>): void;
}

function createResponsivenessSeedEntries(turnCount: number): FileEntry[] {
	const entries: Record<string, unknown>[] = [
		{
			type: "session",
			version: 3,
			id: "large-session-responsiveness-seed",
			timestamp: "2026-01-01T00:00:00.000Z",
			cwd: "/tmp",
		},
	];
	let prevId: string | null = null;
	let seq = 1;
	const push: SeedPusher = (entry) => {
		const id = `resp_entry_${seq++}`;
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
				content: [{ type: "text", text: `Turn ${turn}: inspect performance and apply patch` }],
				timestamp: (ts += 100),
			},
		});

		for (let step = 0; step < 3; step += 1) {
			const callId = `bash_${turn}_${step}`;
			const stepTs = (ts += 100);
			push({
				type: "message",
				message: {
					role: "assistant",
					content: [
						{ type: "thinking", thinking: `Running check ${callId}...` },
						{
							type: "toolCall",
							id: callId,
							name: "bash",
							arguments: { command: `npx vitest run tests/mod-${step}.test.ts` },
						},
					],
					api: "openai-responses",
					provider: "faux",
					model: "faux-1",
					usage: {
						input: 1000,
						output: 50,
						cacheRead: 800,
						cacheWrite: 0,
						totalTokens: 1850,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "toolUse",
					timestamp: stepTs,
				},
			});
			push({
				type: "custom",
				customType: "response-metrics",
				data: {
					version: 1,
					timestamp: stepTs,
					completedAt: stepTs + 500,
					firstContentAt: stepTs + 120,
					lastContentAt: stepTs + 480,
					streamedThinkingChars: 32,
					streamDeltaCount: 10,
					outputTokens: 50,
					reasoningTokens: 16,
					inputTokens: 1000,
					model: "faux/faux-1",
					thinkingLevel: "off",
					stopReason: "toolUse",
				},
			});
			push({
				type: "message",
				message: {
					role: "toolResult",
					toolCallId: callId,
					toolName: "bash",
					content: [{ type: "text", text: `PASS tests/mod-${step}.test.ts\n`.repeat(12) }],
					isError: false,
					timestamp: stepTs + 40,
				},
			});
		}

		const replyTs = (ts += 100);
		push({
			type: "message",
			message: {
				role: "assistant",
				content: [{ type: "text", text: `Turn ${turn} complete.` }],
				api: "openai-responses",
				provider: "faux",
				model: "faux-1",
				usage: {
					input: 1200,
					output: 60,
					cacheRead: 900,
					cacheWrite: 0,
					totalTokens: 2160,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: replyTs,
			},
		});
		push({
			type: "custom",
			customType: "response-metrics",
			data: {
				version: 1,
				timestamp: replyTs,
				completedAt: replyTs + 600,
				firstContentAt: replyTs + 140,
				lastContentAt: replyTs + 580,
				streamedThinkingChars: 0,
				streamDeltaCount: 8,
				outputTokens: 60,
				inputTokens: 1200,
				model: "faux/faux-1",
				thinkingLevel: "off",
				stopReason: "stop",
			},
		});
	}

	return entries as unknown as FileEntry[];
}

describe("Large session scroll, input, and /reload responsiveness", () => {
	it("memoizes settled self-rendered ToolExecutionComponent and Spacer line references across frames", async () => {
		const harness = await createInteractiveHarness({
			width: 120,
			height: 36,
			initialEntries: createResponsivenessSeedEntries(6),
		});

		try {
			const chat = findChatContainer(harness.tui);
			expect(chat).toBeDefined();
			chat!.render(120);
			const layout = getContainerChildLines(chat);
			expect(layout).toBeDefined();
			expect(layout!.children.length).toBeGreaterThan(10);

			let sawToolExecution = false;
			let sawSpacer = false;
			withPiUiConfigRenderPass(() => {
				for (const child of layout!.children) {
					const ctorName = child.constructor?.name ?? "";
					if (ctorName === "ToolExecutionComponent") sawToolExecution = true;
					if (ctorName === "Spacer") sawSpacer = true;
					const first = child.render(120);
					const second = child.render(120);
					expect(second).toBe(first);
				}
			});

			expect(sawToolExecution).toBe(true);
			expect(sawSpacer).toBe(true);
		} finally {
			await harness.dispose();
		}
	});

	it("avoids calling sessionManager.getBranch() on pure scroll, composer typing, and toolResult message_end", async () => {
		const harness = await createInteractiveHarness({
			width: 120,
			height: 36,
			initialEntries: createResponsivenessSeedEntries(8),
			responses: [
				fauxAssistantMessage(
					[fauxToolCall("bash", { command: "echo ok" }, { id: "live_call_1" })],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage([fauxText("Live turn done.")]),
			],
		});

		try {
			await harness.mouseWheel("up", 60, 18, 3);
			const piUiBranchLeafs: Array<string | null> = [];
			const origGetBranch = harness.sessionManager.getBranch.bind(harness.sessionManager);
			const getBranchSpy = vi
				.spyOn(harness.sessionManager, "getBranch")
				.mockImplementation((fromId?: string) => {
					const directCaller = (new Error("trace").stack ?? "").split("\n").slice(2, 4).join(" ");
					if (directCaller.includes("/src/")) {
						piUiBranchLeafs.push(harness.sessionManager.getLeafId());
					}
					return origGetBranch(fromId);
				});
			try {
				await harness.mouseWheel("up", 60, 18, 2);
				await harness.mouseWheel("down", 60, 18, 2);
				await harness.typeText("draft");
				await harness.pressKey("\x7f");
				await harness.pressKey("\x7f");
				await harness.pressKey("\x7f");
				await harness.pressKey("\x7f");
				await harness.pressKey("\x7f");
				expect(getBranchSpy).toHaveBeenCalledTimes(0);

				/* During a live multi-tool turn, @conarti/pi-ui must never call getBranch() on toolUse/toolResult message_end */
				const recorder = createResponseMetricsRecorder(() => 2_000);
				let branchLookups = 0;
				const lookupBranch = () => {
					branchLookups += 1;
					return [];
				};
				recorder.onMessageStart({ role: "user", timestamp: 1_000 }, 1_000);
				recorder.onTurnStart("off");
				recorder.onMessageStart({ role: "assistant", timestamp: 1_100 }, 1_100);
				recorder.onMessageEnd(
					{ role: "assistant", timestamp: 1_100, stopReason: "toolUse" },
					lookupBranch,
					1_200,
				);
				recorder.onMessageEnd({ role: "toolResult", timestamp: 1_250 }, lookupBranch, 1_250);
				recorder.onTurnStart("off");
				recorder.onMessageStart({ role: "assistant", timestamp: 1_300 }, 1_300);
				recorder.onMessageEnd(
					{ role: "assistant", timestamp: 1_300, stopReason: "stop", usage: { output: 20 } },
					lookupBranch,
					1_500,
				);
				expect(branchLookups).toBe(0);
				expect(
					recorder.onTurnEnd({
						role: "assistant",
						timestamp: 1_300,
						stopReason: "stop",
						usage: { output: 20 },
					})?.timeSinceUserMs,
				).toBe(500);

				piUiBranchLeafs.length = 0;
				await harness.prompt("Run one check");
				/* @conarti/pi-ui must query getBranch() at most once per distinct session leafId */
				expect(piUiBranchLeafs.length).toBe(new Set(piUiBranchLeafs).size);
			} finally {
				getBranchSpy.mockRestore();
			}
		} finally {
			await harness.dispose();
		}
	});

	it("preserves TurnSession component mapping across chatContainer render and Sticky Prompt compositing", async () => {
		const harness = await createInteractiveHarness({
			width: 120,
			height: 36,
			initialEntries: createResponsivenessSeedEntries(10),
		});

		try {
			/* Scroll up so Sticky Prompt is actively pinned while chatContainer also renders */
			await harness.mouseWheel("up", 60, 18, 5);
			const chat = findChatContainer(harness.tui);
			expect(chat).toBeDefined();

			let messageIdReads = 0;
			for (const child of chat!.children) {
				if (child.constructor?.name !== "UserMessageComponent") continue;
				const currentId: unknown = Reflect.get(child, "messageId");
				Object.defineProperty(child, "messageId", {
					configurable: true,
					enumerable: true,
					get() {
						messageIdReads += 1;
						return currentId;
					},
				});
			}

			/* Steady-state scroll and typing TUI renders (including Sticky Prompt + Outline Rail compositing) must hit cached component map without re-indexing UserMessageComponents */
			const renderable = harness.tui as {
				requestRender: (force?: boolean) => void;
				renderNow?: (force?: boolean) => void;
			};
			messageIdReads = 0;
			for (let frame = 0; frame < 6; frame += 1) {
				harness.terminal.sendInput("x");
				renderable.requestRender(false);
				renderable.renderNow?.(false);
				harness.terminal.sendInput("\x7f");
				renderable.requestRender(false);
				renderable.renderNow?.(false);
			}
			expect(messageIdReads).toBe(0);
		} finally {
			await harness.dispose();
		}
	});

	it("does not redundantly rebuild mounted ToolExecutionComponent displays or re-scan entries on /reload", async () => {
		const entries = createResponsivenessSeedEntries(6);
		const harness = await createInteractiveHarness({
			width: 120,
			height: 36,
			initialEntries: entries,
		});

		try {
			const updateDisplayCallsPerInstance = new Map<object, number>();
			const toolProto = ToolExecutionComponent.prototype as unknown as {
				updateDisplay: (this: ToolExecutionComponent) => void;
			};
			const origUpdateDisplay = toolProto.updateDisplay;
			const updateSpy = vi
				.spyOn(toolProto, "updateDisplay")
				.mockImplementation(function (this: ToolExecutionComponent) {
					updateDisplayCallsPerInstance.set(
						this,
						(updateDisplayCallsPerInstance.get(this) ?? 0) + 1,
					);
					return origUpdateDisplay.call(this);
				});
			const getEntriesSpy = vi.spyOn(harness.sessionManager, "getEntries");

			try {
				await harness.reload();
			} finally {
				updateSpy.mockRestore();
			}

			const mountedAfterReload = () =>
				(findChatContainer(harness.tui)?.children ?? []).filter(
					(child): child is ToolExecutionComponent => child instanceof ToolExecutionComponent,
				);

			expect(mountedAfterReload().length).toBe(18);
			/* Disposing ViewportChromeCompositor on reload must not invalidate outgoing rows (18 instances, not 36) */
			expect(updateDisplayCallsPerInstance.size).toBe(18);
			/* Host rebuildChatFromMessages (3) + host reload theme invalidations (3) = 6; @conarti/pi-ui session_start adds 0 */
			for (const mountedRow of mountedAfterReload()) {
				expect(updateDisplayCallsPerInstance.get(mountedRow)).toBeLessThanOrEqual(6);
			}
			/* Host InteractiveMode + AgentSession call getEntries 4 times internally; @conarti/pi-ui adds 0 rescans across reload */
			expect(getEntriesSpy.mock.calls.length).toBeLessThanOrEqual(4);
			getEntriesSpy.mockRestore();
		} finally {
			await harness.dispose();
		}
	});

	it("does not re-evaluate HostRuntimeHandle.isFullscreen per ResponseMetricsRowComponent on steady-state frames", async () => {
		const harness = await createInteractiveHarness({
			width: 120,
			height: 36,
			initialEntries: createResponsivenessSeedEntries(10),
		});

		try {
			const chat = findChatContainer(harness.tui);
			expect(chat).toBeDefined();
			chat!.render(120);

			const runtime = getActiveHostRuntime();
			expect(runtime).toBeDefined();
			const isFullscreenSpy = vi.spyOn(runtime!, "isFullscreen", "get");
			try {
				withPiUiConfigRenderPass(() => {
					for (let frame = 0; frame < 5; frame += 1) {
						chat!.render(120);
					}
				});
				expect(isFullscreenSpy.mock.calls.length).toBeLessThanOrEqual(5);
			} finally {
				isFullscreenSpy.mockRestore();
			}
		} finally {
			await harness.dispose();
		}
	});

	it("clears stale explicitUserMessageAt when a timestamp-less user message follows a timestamped user turn", () => {
		const recorder = createResponseMetricsRecorder();
		let branchLookups = 0;

		recorder.onTurnStart("off");
		recorder.onMessageStart({ role: "user", timestamp: 1_000 }, 1_000);
		recorder.onMessageStart({ role: "assistant", timestamp: 1_200 }, 1_200);
		recorder.onMessageEnd(
			{ role: "assistant", timestamp: 1_200, stopReason: "stop" },
			() => {
				branchLookups += 1;
				return [];
			},
			1_500,
		);
		expect(branchLookups).toBe(0);
		expect(
			recorder.onTurnEnd({
				role: "assistant",
				timestamp: 1_200,
				stopReason: "stop",
				usage: { output: 20 },
			})?.timeSinceUserMs,
		).toBe(500);

		recorder.onTurnStart("off");
		recorder.onMessageStart({ role: "user" }, 5_000);
		recorder.onMessageStart({ role: "assistant", timestamp: 5_100 }, 5_100);
		recorder.onMessageEnd(
			{ role: "assistant", timestamp: 5_100, stopReason: "stop" },
			() => {
				branchLookups += 1;
				return [];
			},
			5_600,
		);
		expect(
			recorder.onTurnEnd({
				role: "assistant",
				timestamp: 5_100,
				stopReason: "stop",
				usage: { output: 25 },
			})?.timeSinceUserMs,
		).toBe(600);
	});

	it("refreshes cached InsetHostComponent wrapping for ToolGroupComponent when its first row switches between DensityLiveLines and native rendering on updateDisplay", async () => {
		const harness = await createInteractiveHarness({
			width: 120,
			height: 36,
			initialEntries: createResponsivenessSeedEntries(1),
		});

		try {
			const chat = findChatContainer(harness.tui);
			expect(chat).toBeDefined();
			const row = chat!.children.find(
				(child): child is ToolExecutionComponent => child instanceof ToolExecutionComponent,
			);
			expect(row).toBeDefined();

			const internals = row as unknown as {
				toolDefinition?: unknown;
				callRendererComponent?: unknown;
				resultRendererComponent?: unknown;
				updateDisplay(): void;
			};
			const savedToolDefinition = internals.toolDefinition;
			const savedCallRenderer = internals.callRendererComponent;
			const savedResultRenderer = internals.resultRendererComponent;
			const group = new ToolGroupComponent({
				rows: [row as unknown as ToolGroupComponentOptions["rows"][number]],
				members: [row],
				slot: { expansion: { expanded: false, lastHostExpanded: false } },
				draw: () => ["TOOL_GROUP_MARKER"],
				onToggle: () => {},
			});

			chat!.children = [group];
			const densityLines = chat!.render(120);
			expect(densityLines[0]?.startsWith("TOOL_GROUP_MARKER")).toBe(true);

			internals.toolDefinition = undefined;
			internals.callRendererComponent = undefined;
			internals.resultRendererComponent = undefined;
			internals.updateDisplay();

			const nativeLines = chat!.render(120);
			expect(nativeLines[0]?.startsWith("  TOOL_GROUP_MARKER")).toBe(true);

			internals.toolDefinition = savedToolDefinition;
			internals.callRendererComponent = savedCallRenderer;
			internals.resultRendererComponent = savedResultRenderer;
			internals.updateDisplay();

			const restoredDensityLines = chat!.render(120);
			expect(restoredDensityLines[0]?.startsWith("TOOL_GROUP_MARKER")).toBe(true);
		} finally {
			await harness.dispose();
		}
	});

	it("reuses cached session snapshots across repeated /context opens at the same leafId", async () => {
		const harness = await createInteractiveHarness({
			width: 120,
			height: 36,
			initialEntries: createResponsivenessSeedEntries(6),
		});

		const waitForInspector = async () => {
			const deadline = Date.now() + 5_000;
			while (Date.now() < deadline) {
				if (harness.screen().text().includes("Context Inspector")) return;
				await new Promise((resolve) => setTimeout(resolve, 15));
			}
			throw new Error("Timed out waiting for Context Inspector modal");
		};

		try {
			const origEntries = harness.sessionManager.getEntries.bind(harness.sessionManager);
			const origBranch = harness.sessionManager.getBranch.bind(harness.sessionManager);
			let piUiEntriesCalls = 0;
			let piUiBranchCalls = 0;
			const getEntriesSpy = vi
				.spyOn(harness.sessionManager, "getEntries")
				.mockImplementation(() => {
					const stack = new Error("stack probe").stack ?? "";
					if (!stack.includes("getContextUsage")) {
						piUiEntriesCalls += 1;
					}
					return origEntries();
				});
			const getBranchSpy = vi
				.spyOn(harness.sessionManager, "getBranch")
				.mockImplementation(() => {
					const stack = new Error("stack probe").stack ?? "";
					if (!stack.includes("getContextUsage")) {
						piUiBranchCalls += 1;
					}
					return origBranch();
				});

			const openFirst = harness.submitInput("/context");
			await waitForInspector();
			await harness.pressKey("\x1b");
			await openFirst;

			const openSecond = harness.submitInput("/context");
			await waitForInspector();
			await harness.pressKey("\x1b");
			await openSecond;

			expect(piUiEntriesCalls).toBeLessThanOrEqual(1);
			expect(piUiBranchCalls).toBeLessThanOrEqual(1);
			getEntriesSpy.mockRestore();
			getBranchSpy.mockRestore();
		} finally {
			await harness.dispose();
		}
	});

	it("memoizes getRenderPassContext within withPiUiConfigRenderPass and refreshes immediately outside a pass", async () => {
		const harness = await createInteractiveHarness({
			width: 120,
			height: 36,
			initialEntries: createResponsivenessSeedEntries(2),
		});

		try {
			const runtime = getActiveHostRuntime();
			expect(runtime).toBeDefined();

			let fakeFullscreen = true;
			const isFullscreenSpy = vi
				.spyOn(runtime!, "isFullscreen", "get")
				.mockImplementation(() => fakeFullscreen);

			try {
				let insideFirst: ReturnType<typeof getRenderPassContext> | undefined;
				let insideSecond: ReturnType<typeof getRenderPassContext> | undefined;
				withPiUiConfigRenderPass(() => {
					expect(getActivePiUiRenderPassId()).toBeGreaterThan(0);
					insideFirst = getRenderPassContext();
					fakeFullscreen = false;
					insideSecond = getRenderPassContext();
				});

				expect(insideFirst).toBeDefined();
				expect(insideSecond).toBe(insideFirst);
				expect(insideFirst!.isFullscreen).toBe(true);

				expect(getActivePiUiRenderPassId()).toBe(0);
				const outsideAfterFlip = getRenderPassContext();
				expect(outsideAfterFlip).not.toBe(insideFirst);
				expect(outsideAfterFlip.isFullscreen).toBe(false);
				expect(isActiveHostFullscreen()).toBe(false);

				fakeFullscreen = true;
				expect(getRenderPassContext().isFullscreen).toBe(true);
				expect(isActiveHostFullscreen()).toBe(true);
			} finally {
				isFullscreenSpy.mockRestore();
			}
		} finally {
			await harness.dispose();
		}
	});
});
