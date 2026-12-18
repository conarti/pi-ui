import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	AssistantMessageComponent,
	BranchSummaryMessageComponent,
	CompactionSummaryMessageComponent,
	defineTool,
	DynamicBorder,
	ToolExecutionComponent,
	UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	HStack,
	Markdown,
	MouseRegion,
	ScrollView,
	Spacer,
	Text,
	TuiAltScreen,
	VStack,
} from "@earendil-works/pi-tui";
import { loadConfig } from "../src/features/tool-calls/config.ts";
import { DEFAULT_CONFIG, mergeConfig } from "../src/features/tool-calls/config.ts";
import {
	getActiveViewportGeometry,
	preserveViewportAnchor,
} from "../src/shared/fullscreen-layout.ts";
import { findAnchorTop } from "../src/shared/viewport-line-ops.ts";
import { getActiveHostRuntime, type HostModeSnapshot } from "../src/shared/host-runtime.ts";
import {
	findChatContainer,
	findPrimaryScroll,
	findRenderedOverlayRect,
	findScrollViewLayoutBox,
	getContainerChildLines,
	getFocusedHostComponent,
	getRenderedOverlayLayouts,
	getTopmostVisibleOverlay,
	isCoveredByRenderedOverlay,
	isHostComponentKind,
	isSameHostTui,
	pruneComponentFromRenderedOverlays,
	pruneOrphanedProbeOverlays,
	readLayoutRoot,
	resolveComponentScreenY,
	unwrapHostTui,
} from "../src/shared/host-tui-tree.ts";
import { hookMethod } from "../src/shared/runtime-hooks.ts";
import {
	createInteractiveHarness,
	fauxAssistantMessage,
	fauxThinking,
	fauxToolCall,
	type InteractiveHarness,
} from "./harness/index.ts";

function buildMultiLineText(prefix: string, lines: number): string {
	const out: string[] = [];
	for (let i = 1; i <= lines; i += 1) {
		out.push(`${prefix} row ${i}: transcript line for fullscreen chrome testing.`);
	}
	return out.join("\n");
}

function hasRenderedOutlineRail(harness: InteractiveHarness): boolean {
	const screen = harness.screen();
	const railStart = screen.width - 2;
	const railEnd = screen.width;
	for (let r = 3; r < screen.height; r += 1) {
		if (/[▲▼━─]/.test(screen.sliceText(r, railStart, railEnd))) {
			return true;
		}
	}
	return false;
}

describe("Host Runtime seam (real InteractiveMode)", () => {
	let harness: InteractiveHarness | undefined;
	const tempDirs: string[] = [];

	function createProjectDir(compactConfig?: Record<string, unknown>): string {
		const dir = mkdtempSync(join(tmpdir(), "pi-ui-host-rt-"));
		tempDirs.push(dir);
		if (compactConfig) {
			mkdirSync(join(dir, ".pi"), { recursive: true });
			writeFileSync(
				join(dir, ".pi", "compact-tools.json"),
				`${JSON.stringify(compactConfig, null, 2)}\n`,
				"utf8",
			);
		}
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

	it("acquires host TUI Proxy in fullscreen mode with unwrapped VStack layoutRoot and zero belowEditor probe widgets", async () => {
		harness = await createInteractiveHarness({ theme: "dark", width: 120, height: 32 });

		const runtime = getActiveHostRuntime();
		expect(runtime).toBeDefined();
		expect(runtime!.tui).toBe(harness.tui);
		expect(unwrapHostTui(runtime!.tui)).not.toBe(runtime!.tui);
		expect(unwrapHostTui(runtime!.tui)).toBeInstanceOf(TuiAltScreen);
		expect(runtime!.isFullscreen).toBe(true);
		expect(runtime!.scroll).toBeInstanceOf(ScrollView);
		expect(runtime!.scroll?.scrollbar).toBe("hidden");
		expect(runtime!.chatContainer).toBeDefined();
		expect(getActiveViewportGeometry(runtime!.tui)?.boxRect.y).toBe(3);

		const layoutRoot = (harness.tui as unknown as { layoutRoot?: unknown }).layoutRoot;
		expect(layoutRoot).toBeInstanceOf(VStack);
		const entries =
			(layoutRoot as { entries?: Array<{ component: unknown }> }).entries ?? [];
		expect(entries.some((entry) => entry.component instanceof HStack)).toBe(false);

		/* widgetContainerBelow (index 5 in tui.children) contains no empty probe widgets. */
		const rootChildren = (harness.tui as unknown as { children?: Array<{ children?: unknown[] }> }).children ?? [];
		const widgetBelow = rootChildren[5];
		expect(widgetBelow?.children ?? []).toEqual([]);
	});

	it("transitions live between regular and fullscreen TUI modes, rebinding ViewportChromeCompositor onto new renderers and dismissing Hover Popups cleanly", async () => {
		harness = await createInteractiveHarness({
			tuiMode: "regular",
			theme: "dark",
			width: 120,
			height: 28,
			responses: [
				fauxAssistantMessage(buildMultiLineText("TurnOne", 18)),
				fauxAssistantMessage(
					`${buildMultiLineText("TurnTwo", 10)}\nQuotable line across mode switch`,
				),
			],
		});

		const runtime = getActiveHostRuntime();
		expect(runtime).toBeDefined();
		expect(runtime!.isFullscreen).toBe(false);
		expect(runtime!.scroll).toBeUndefined();
		expect(getActiveViewportGeometry(runtime!.tui)).toBeUndefined();
		expect(runtime!.chatContainer).toBeDefined();

		await harness.submitInput("Prompt in regular mode 1");
		await harness.submitInput("Prompt in regular mode 2");

		const switchedToFullscreen = await harness.setTuiMode("fullscreen");
		expect(switchedToFullscreen).toBe(true);
		expect(runtime!.isFullscreen).toBe(true);
		expect(runtime!.scroll).toBeInstanceOf(ScrollView);
		expect(getActiveViewportGeometry(runtime!.tui)?.boxRect.y).toBe(3);
		expect(getActiveViewportGeometry(runtime!.tui)?.rail).toBeDefined();
		expect(hasRenderedOutlineRail(harness)).toBe(true);

		const firstAltRenderer = unwrapHostTui(harness.tui);
		expect(firstAltRenderer).toBeInstanceOf(TuiAltScreen);

		const fsScreen = harness.screen();
		const quoteTarget = fsScreen.findText("Quotable line across mode switch");
		expect(quoteTarget).toBeDefined();
		await harness.mouseDrag(
			quoteTarget!.col,
			quoteTarget!.row,
			quoteTarget!.col + 12,
			quoteTarget!.row,
		);
		expect(harness.screen().text()).toContain("[Copy]  [Quote · Alt+Q]");

		const switchedToRegular = await harness.setTuiMode("regular");
		expect(switchedToRegular).toBe(true);
		expect(runtime!.isFullscreen).toBe(false);
		expect(runtime!.scroll).toBeUndefined();
		expect(getActiveViewportGeometry(runtime!.tui)).toBeUndefined();

		const switchedBackToFullscreen = await harness.setTuiMode("fullscreen");
		expect(switchedBackToFullscreen).toBe(true);
		const secondAltRenderer = unwrapHostTui(harness.tui);
		expect(secondAltRenderer).toBeInstanceOf(TuiAltScreen);
		expect(secondAltRenderer).not.toBe(firstAltRenderer);
		expect(runtime!.isFullscreen).toBe(true);
		expect(getActiveViewportGeometry(runtime!.tui)?.boxRect.y).toBe(3);
		expect(getActiveViewportGeometry(runtime!.tui)?.rail).toBeDefined();
		expect(hasRenderedOutlineRail(harness)).toBe(true);

		await harness.mouseWheel("up", 40, 10, 8);
		const stickyTop = [3, 4, 5].map((r) => harness!.screen().rowText(r)).join("\n");
		expect(stickyTop).toContain("Prompt in regular mode 1");
		await harness.mouseWheel("down", 40, 10, 12);

		await harness.paste("/palette", true);
		await harness.sendInput("\r");
		expect(harness.screen().text()).toContain("Search commands");
		expect(await harness.setTuiMode("regular")).toBe(false);
		await harness.pressKey("\x1b");
		expect(harness.screen().text()).not.toContain("Search commands");

		const reboundScreen = harness.screen();
		const reboundTarget = reboundScreen.findText("Quotable line across mode switch");
		expect(reboundTarget).toBeDefined();
		await harness.mouseDrag(
			reboundTarget!.col,
			reboundTarget!.row,
			reboundTarget!.col + 12,
			reboundTarget!.row,
		);
		expect(harness.screen().text()).toContain("[Copy]  [Quote · Alt+Q]");

		await harness.dispose();
		expect(getActiveHostRuntime()).toBeUndefined();
		harness = undefined;
	});

	it("re-asserts 1003h pointer-motion tracking after TuiAltScreen.beforeTerminalStart writes 1002h inside terminal multiplexers", async () => {
		const prevTmux = process.env.TMUX;
		process.env.TMUX = "/tmp/tmux-1000/default,42,0";
		try {
			harness = await createInteractiveHarness({
				tuiMode: "regular",
				theme: "dark",
				width: 110,
				height: 28,
				responses: [
					fauxAssistantMessage(buildMultiLineText("MuxTurn1", 14)),
					fauxAssistantMessage(buildMultiLineText("MuxTurn2", 14)),
				],
			});

			await harness.submitInput("Mux prompt 1");
			await harness.submitInput("Mux prompt 2");

			const writeOffsetFirst = harness.terminal.writes.length;
			expect(await harness.setTuiMode("fullscreen")).toBe(true);
			const firstSwitchStream = harness.terminal.writes.slice(writeOffsetFirst).join("");
			expect(firstSwitchStream.indexOf("\x1b[?1049h")).toBeGreaterThanOrEqual(0);
			expect(firstSwitchStream.indexOf("\x1b[?1002h")).toBeGreaterThanOrEqual(0);
			expect(firstSwitchStream.lastIndexOf("\x1b[?1003h")).toBeGreaterThan(
				firstSwitchStream.lastIndexOf("\x1b[?1002h"),
			);

			expect(await harness.setTuiMode("regular")).toBe(true);

			const writeOffsetSecond = harness.terminal.writes.length;
			expect(await harness.setTuiMode("fullscreen")).toBe(true);
			const secondSwitchStream = harness.terminal.writes.slice(writeOffsetSecond).join("");
			expect(secondSwitchStream.indexOf("\x1b[?1002h")).toBeGreaterThanOrEqual(0);
			expect(secondSwitchStream.lastIndexOf("\x1b[?1003h")).toBeGreaterThan(
				secondSwitchStream.lastIndexOf("\x1b[?1002h"),
			);
		} finally {
			if (prevTmux === undefined) {
				delete process.env.TMUX;
			} else {
				process.env.TMUX = prevTmux;
			}
		}
	});

	it("consolidates prototype hooks without stacking across reloads or legacy markers", () => {
		let originalCalls = 0;
		const proto = {
			render(value: string) {
				originalCalls += 1;
				return `orig:${value}`;
			},
		};

		/* Simulate a legacy extension that saved the original method under a legacy symbol. */
		const legacyOriginalSym = Symbol.for("test.legacy.original.render");
		const unwrapped = proto.render;
		Object.defineProperty(proto, legacyOriginalSym, { value: unwrapped });
		proto.render = function legacyWrapper(value: string) {
			return `legacy:${unwrapped.call(this, value)}`;
		};

		hookMethod(
			proto,
			"render",
			"test.consolidated",
			(_self, args, orig) => `v1:${orig.apply(_self, args)}`,
			[legacyOriginalSym],
		);
		const firstWrapper = proto.render;
		expect(proto.render("a")).toBe("v1:orig:a");
		expect(originalCalls).toBe(1);

		/* Re-registering on /reload updates the handler in place without nested wrappers. */
		hookMethod(
			proto,
			"render",
			"test.consolidated",
			(_self, args, orig) => `v2:${orig.apply(_self, args)}`,
			[legacyOriginalSym],
		);
		expect(proto.render).toBe(firstWrapper);
		expect(proto.render("b")).toBe("v2:orig:b");
		expect(originalCalls).toBe(2);
	});

	it("hot-swaps cleanly across real /reload and style switches without stacking wrappers or leaking timers", async () => {
		const projectDir = createProjectDir({ style: "compact", thinking: true, working: true });
		writeFileSync(join(projectDir, "sample.txt"), "hello reload\n", "utf8");

		harness = await createInteractiveHarness({
			theme: "dark",
			cwd: projectDir,
			projectTrusted: true,
			width: 120,
			height: 30,
			responses: [
				fauxAssistantMessage(
					[
						fauxThinking("Inspecting sample file\nDetailed internal reasoning body"),
						fauxToolCall("read", { path: "sample.txt" }),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage(buildMultiLineText("FirstReloadReply", 16)),
				fauxAssistantMessage(buildMultiLineText("SecondReloadReply", 16)),
			],
		});

		await harness.submitInput("/silent on");
		await harness.submitInput("Run first turn before reload");

		const updateContentAfterFirst = AssistantMessageComponent.prototype.updateContent;
		const assistantRenderAfterFirst = AssistantMessageComponent.prototype.render;
		const toolRenderAfterFirst = ToolExecutionComponent.prototype.render;
		const userRenderAfterFirst = UserMessageComponent.prototype.render;
		const altProto = TuiAltScreen.prototype as unknown as Record<string, unknown>;
		const altDoRenderAfterFirst = altProto.doRender;
		const altMouseAfterFirst = altProto.handleMouseEvent;
		const altCompositeAfterFirst = altProto.compositeScrollToEndIndicator;

		await harness.reload();
		await harness.submitInput("Run second turn after reload");
		await harness.submitInput("/silent off");

		expect(AssistantMessageComponent.prototype.updateContent).toBe(updateContentAfterFirst);
		expect(AssistantMessageComponent.prototype.render).toBe(assistantRenderAfterFirst);
		expect(ToolExecutionComponent.prototype.render).toBe(toolRenderAfterFirst);
		expect(UserMessageComponent.prototype.render).toBe(userRenderAfterFirst);
		expect(altProto.doRender).toBe(altDoRenderAfterFirst);
		expect(altProto.handleMouseEvent).toBe(altMouseAfterFirst);
		expect(altProto.compositeScrollToEndIndicator).toBe(altCompositeAfterFirst);

		expect(hasRenderedOutlineRail(harness)).toBe(true);

		vi.useFakeTimers();
		await harness.submitInput("/compact-tools grouped");
		await harness.submitInput("/compact-tools balanced");
		await harness.submitInput("/compact-tools off");
		harness.flushFrame();
		expect(vi.getTimerCount()).toBe(0);

		await harness.submitInput("/compact-tools compact");
		harness.flushFrame();

		const rootChildren = (harness.tui as unknown as { children?: Array<{ children?: unknown[] }> }).children ?? [];
		expect(rootChildren[5]?.children ?? []).toEqual([]);

		await harness.dispose();
		expect(vi.getTimerCount()).toBe(0);
		harness = undefined;
	});

	it("preserves compact-tools thinking and working config flags and migrates legacy claude/codex styles to grouped density without belowEditor widgets", async () => {
		const projectDir = createProjectDir({ style: "claude", thinking: true, working: true });
		writeFileSync(join(projectDir, "a.ts"), "export const a = 1;\n", "utf8");
		writeFileSync(join(projectDir, "b.ts"), "export const b = 2;\n", "utf8");

		let observedWorkingDuringTool = false;
		const inspectProbeTool = defineTool({
			name: "inspect_probe",
			label: "Inspect Probe",
			description: "Deterministic probe tool to observe active working progress row",
			parameters: Type.Object({}),
			async execute() {
				const midTurnText = harness!.screen().text();
				if (midTurnText.includes("Using inspect probe")) {
					observedWorkingDuringTool = true;
				}
				return {
					content: [{ type: "text", text: "probe ok" }],
					details: {},
				};
			},
		});

		harness = await createInteractiveHarness({
			theme: "dark",
			cwd: projectDir,
			projectTrusted: true,
			width: 120,
			height: 32,
			customTools: [inspectProbeTool],
			responses: [
				fauxAssistantMessage(
					[
						fauxThinking("Compare exported constants\nHidden second line of thinking"),
						fauxToolCall("read", { path: "a.ts" }),
						fauxToolCall("read", { path: "b.ts" }),
						fauxToolCall("inspect_probe", {}),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("Finished reading both files."),
			],
		});

		await harness.submitInput("Inspect both TypeScript modules");

		const finalScreen = harness.screen();
		const fullText = finalScreen.text();

		expect(fullText).toContain("Explored 2 files");
		expect(fullText).not.toContain("Hidden second line of thinking");
		expect(observedWorkingDuringTool).toBe(true);
		expect(fullText).toContain("Finished reading both files.");

		const rootChildren = (harness.tui as unknown as { children?: Array<{ children?: unknown[] }> }).children ?? [];
		expect(rootChildren[5]?.children ?? []).toEqual([]);

		for (const legacyStyle of ["claude", "codex", "classic-rows", "exploration-tail"] as const) {
			const legacyDir = createProjectDir({ style: legacyStyle, thinking: true, working: true });
			const migrated = loadConfig(legacyDir, true);
			expect(migrated.style).toBe("density");
			expect(migrated.density).toBe("grouped");
			expect(migrated.thinking).toBe(true);
			expect(migrated.working).toBe(true);
		}
	});

	it("ignores stale same-file density when migrating legacy styles while preserving density, off, and project overrides", () => {
		for (const legacyStyle of ["claude", "codex", "classic-rows", "exploration-tail"] as const) {
			const merged = mergeConfig(
				DEFAULT_CONFIG,
				{ style: legacyStyle, density: "compact", thinking: true, working: false },
				"global/compact-tools.json",
			);
			expect(merged.style).toBe("density");
			expect(merged.density).toBe("grouped");
			expect(merged.thinking).toBe(true);
			expect(merged.working).toBe(false);

			const legacyDir = createProjectDir({ style: legacyStyle, density: "compact" });
			const loaded = loadConfig(legacyDir, true);
			expect(loaded.style).toBe("density");
			expect(loaded.density).toBe("grouped");
		}

		const explicitDensity = mergeConfig(
			DEFAULT_CONFIG,
			{ style: "density", density: "compact" },
			"project/compact-tools.json",
		);
		expect(explicitDensity.style).toBe("density");
		expect(explicitDensity.density).toBe("compact");

		const disabledStyle = mergeConfig(
			DEFAULT_CONFIG,
			{ style: "off", density: "compact" },
			"project/compact-tools.json",
		);
		expect(disabledStyle.style).toBe("off");

		const migratedGlobal = mergeConfig(
			DEFAULT_CONFIG,
			{ style: "claude", density: "compact" },
			"global/compact-tools.json",
		);
		const projectOverride = mergeConfig(
			migratedGlobal,
			{ density: "diff-focus" },
			"project/.pi/compact-tools.json",
		);
		expect(projectOverride.style).toBe("density");
		expect(projectOverride.density).toBe("diff-focus");
	});

	it("inspects real InteractiveMode layout tree, container childLines, and rendered overlays via host-tui-tree", async () => {
		harness = await createInteractiveHarness({
			theme: "dark",
			width: 100,
			height: 28,
			responses: [fauxAssistantMessage("Centralized TUI tree inspection reply.")],
		});

		await harness.submitInput("Inspect host tree");

		const runtime = getActiveHostRuntime()!;
		const rawRenderer = unwrapHostTui(runtime.tui);
		expect(isSameHostTui(runtime.tui, rawRenderer)).toBe(true);
		expect(isSameHostTui(runtime.tui, undefined)).toBe(false);

		const focused = getFocusedHostComponent(runtime.tui);
		expect(focused).toBeTruthy();
		expect(resolveComponentScreenY(runtime.tui, runtime.scroll!)).toBe(3);
		expect(resolveComponentScreenY(runtime.tui, {})).toBeUndefined();

		const layoutRoot = readLayoutRoot(runtime.tui);
		expect(layoutRoot).toBeDefined();
		const scrollBox = findScrollViewLayoutBox(layoutRoot, runtime.scroll!);
		expect(scrollBox?.rect.y).toBe(3);
		expect(scrollBox?.scrollContentLines?.length ?? 0).toBeGreaterThan(0);

		const layoutHostRoot = Reflect.get(rawRenderer, "layoutRoot");
		expect(findPrimaryScroll(layoutHostRoot as never)).toBe(runtime.scroll);
		expect(findChatContainer(runtime.tui, runtime.scroll)).toBe(runtime.chatContainer);

		const childLines = getContainerChildLines(runtime.chatContainer);
		expect(childLines).toBeDefined();
		expect(childLines!.width).toBeGreaterThan(0);
		expect(childLines!.lines.length).toBeGreaterThan(0);

		/* A real non-blocking overlay appears in renderedOverlayLayouts without counting as a blocking modal. */
		const probeComponent = {
			invalidate() {},
			render: () => ["probe overlay"],
		};
		const probeHandle = runtime.tui.showOverlay(probeComponent, {
			nonCapturing: true,
			col: 10,
			row: 6,
			width: 16,
		});
		harness.flushFrame();

		expect(getTopmostVisibleOverlay(runtime.tui)).toBeUndefined();
		const probeRect = findRenderedOverlayRect(runtime.tui, probeComponent);
		expect(probeRect).toMatchObject({ col: 10, row: 6, width: 16, height: 1 });
		expect(isCoveredByRenderedOverlay(runtime.tui, 12, 6)).toBe(true);
		expect(isCoveredByRenderedOverlay(runtime.tui, 1, 6)).toBe(false);
		expect(getRenderedOverlayLayouts(runtime.tui).some((item) => item.entry?.component === probeComponent)).toBe(
			true,
		);

		pruneComponentFromRenderedOverlays(runtime.tui, probeComponent);
		expect(findRenderedOverlayRect(runtime.tui, probeComponent)).toBeUndefined();
		expect(isCoveredByRenderedOverlay(runtime.tui, 12, 6)).toBe(false);
		probeHandle.hide();
		pruneOrphanedProbeOverlays(runtime.tui, false);

		await harness.sendInput("\x0b");
		expect(getTopmostVisibleOverlay(runtime.tui)).toBeDefined();
		await harness.sendInput("\x1b");
		expect(getTopmostVisibleOverlay(runtime.tui)).toBeUndefined();
	});

	it("classifies Pi host components via instanceof and constructor-name fallback in host-tui-tree", () => {
		const text = new Text("hello", 0, 0);
		const spacer = new Spacer(1);
		const region = new MouseRegion(text, () => undefined);
		const border = new DynamicBorder();

		expect(isHostComponentKind(text, Text)).toBe(true);
		expect(isHostComponentKind(spacer, Spacer)).toBe(true);
		expect(isHostComponentKind(region, MouseRegion)).toBe(true);
		expect(isHostComponentKind(border, DynamicBorder)).toBe(true);
		expect(isHostComponentKind(text, Spacer)).toBe(false);
		expect(isHostComponentKind(spacer, Markdown)).toBe(false);

		const makeShadowClass = (name: string) => {
			const cls = class {};
			Object.defineProperty(cls, "name", { value: name });
			return new cls();
		};
		expect(isHostComponentKind(makeShadowClass("Text"), Text)).toBe(true);
		expect(isHostComponentKind(makeShadowClass("Markdown"), Markdown)).toBe(true);
		expect(
			isHostComponentKind(makeShadowClass("CompactionSummaryMessageComponent"), CompactionSummaryMessageComponent),
		).toBe(true);
		expect(
			isHostComponentKind(makeShadowClass("BranchSummaryMessageComponent"), BranchSummaryMessageComponent),
		).toBe(true);
		expect(isHostComponentKind(makeShadowClass("ToolExecutionComponent"), ToolExecutionComponent)).toBe(true);
		expect(isHostComponentKind(makeShadowClass("AssistantMessageComponent"), AssistantMessageComponent)).toBe(true);
		expect(isHostComponentKind(makeShadowClass("Text"), Spacer)).toBe(false);

		expect(isHostComponentKind(null, Text)).toBe(false);
		expect(isHostComponentKind(undefined, Text)).toBe(false);
		expect(isHostComponentKind("Text", Text)).toBe(false);
		expect(isHostComponentKind({}, Text)).toBe(false);
	});

	it("notifies onModeChange subscribers across initial snapshot, switchTuiMode, setLayoutRoot, beforeTerminalStart, /reload, and dispose without stacking hooks", async () => {
		harness = await createInteractiveHarness({
			tuiMode: "regular",
			theme: "dark",
			width: 110,
			height: 26,
			responses: [
				fauxAssistantMessage(buildMultiLineText("ModeHookTurn1", 16)),
				fauxAssistantMessage(buildMultiLineText("ModeHookTurn2", 16)),
			],
		});

		const runtime = getActiveHostRuntime()!;
		const events: Array<{ reason: HostModeSnapshot["reason"]; isFullscreen: boolean; disposed: boolean }> = [];
		const unsubscribe = runtime.onModeChange((snapshot) => {
			events.push({
				reason: snapshot.reason,
				isFullscreen: snapshot.isFullscreen,
				disposed: snapshot.disposed,
			});
		});

		expect(events).toEqual([{ reason: "initial", isFullscreen: false, disposed: false }]);
		expect(getActiveViewportGeometry(runtime.tui)).toBeUndefined();

		await harness.submitInput("Mode change prompt 1");
		await harness.submitInput("Mode change prompt 2");

		expect(await harness.setTuiMode("fullscreen")).toBe(true);
		expect(events.some((ev) => ev.reason === "switchTuiMode" && ev.isFullscreen)).toBe(true);
		expect(events.some((ev) => ev.reason === "beforeTerminalStart" && ev.isFullscreen)).toBe(true);
		const geoAfterFs = getActiveViewportGeometry(runtime.tui);
		expect(geoAfterFs?.boxRect.y).toBe(3);
		expect(geoAfterFs?.railRect).toBeDefined();

		const rawAlt = unwrapHostTui(runtime.tui) as TuiAltScreen;
		const countBeforeSetLayout = events.length;
		rawAlt.setLayoutRoot(Reflect.get(rawAlt, "layoutRoot") as Parameters<TuiAltScreen["setLayoutRoot"]>[0]);
		expect(events.slice(countBeforeSetLayout).some((ev) => ev.reason === "setLayoutRoot")).toBe(true);

		const countBeforeRestart = events.length;
		runtime.tui.stop();
		runtime.tui.start();
		expect(events.slice(countBeforeRestart).some((ev) => ev.reason === "beforeTerminalStart")).toBe(true);

		expect(await harness.setTuiMode("regular")).toBe(true);
		expect(events.at(-1)).toMatchObject({ reason: "switchTuiMode", isFullscreen: false, disposed: false });
		expect(getActiveViewportGeometry(runtime.tui)).toBeUndefined();

		unsubscribe();
		const countAfterUnsub = events.length;
		expect(await harness.setTuiMode("fullscreen")).toBe(true);
		expect(events.length).toBe(countAfterUnsub);

		const postSwitchEvents: HostModeSnapshot["reason"][] = [];
		runtime.onModeChange((snapshot) => {
			postSwitchEvents.push(snapshot.reason);
		});
		await harness.reload();
		expect(postSwitchEvents).toContain("dispose");

		const reloadedRuntime = getActiveHostRuntime()!;
		expect(reloadedRuntime).not.toBe(runtime);
		expect(reloadedRuntime.isFullscreen).toBe(true);
		expect(getActiveViewportGeometry(reloadedRuntime.tui)?.boxRect.y).toBe(3);

		const reloadEvents: HostModeSnapshot["reason"][] = [];
		const unsubReloaded = reloadedRuntime.onModeChange((snapshot) => {
			reloadEvents.push(snapshot.reason);
		});
		expect(await harness.setTuiMode("regular")).toBe(true);
		expect(reloadEvents.filter((r) => r === "switchTuiMode")).toHaveLength(1);
		unsubReloaded();
	});

	it("preserves the anchored reading line across Ctrl+O, Ctrl+T, Tool Density group folding, and Silent Mode toggles even when Silent Mode was never toggled", async () => {
		const cwd = createProjectDir();
		writeFileSync(
			join(cwd, "alpha.txt"),
			Array.from({ length: 18 }, (_, idx) => `alpha-file-row-${idx + 1}`).join("\n"),
			"utf8",
		);
		writeFileSync(
			join(cwd, "beta.txt"),
			Array.from({ length: 18 }, (_, idx) => `beta-file-row-${idx + 1}`).join("\n"),
			"utf8",
		);

		const longThinking = Array.from({ length: 12 }, (_, idx) => `thinking-detail-${idx + 1}`).join("\n");
		const anchorTail = [
			...Array.from({ length: 6 }, (_, idx) => `lead-paragraph-${idx + 1}`),
			"ANCHOR_SENTINEL_ROW_A: keep this exact reading line stable",
			"ANCHOR_SENTINEL_ROW_B: second line of anchor pair",
			...Array.from({ length: 24 }, (_, idx) => `trailing-paragraph-${idx + 1}`),
		].join("\n");

		harness = await createInteractiveHarness({
			cwd,
			theme: "dark",
			width: 108,
			height: 22,
			responses: [
				fauxAssistantMessage(buildMultiLineText("PreludeTurn", 16)),
				fauxAssistantMessage(
					[
						fauxThinking(longThinking),
						fauxToolCall("read", { path: "alpha.txt" }),
						fauxToolCall("read", { path: "beta.txt" }),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage(anchorTail),
			],
		});

		await harness.submitInput("Earlier turn to keep transcript tall in Silent Mode");
		await harness.submitInput("Inspect alpha and beta with anchor tail");
		expect(typeof preserveViewportAnchor).toBe("function");
		expect(findAnchorTop(["a", "x", "y"], 1, 2, ["a", "b", "c", "x", "y"])).toBe(3);

		const scroll = getActiveHostRuntime()!.scroll!;

		let anchorRow = -1;
		for (let top = 1; top <= 80; top += 1) {
			scroll.scrollTo(top, { disableFollow: true });
			const sc = harness.screen();
			const hit = sc.findText("ANCHOR_SENTINEL_ROW_A");
			if (hit && hit.row >= 8 && hit.row <= 12 && !sc.findText("lead-paragraph-1")) {
				anchorRow = hit.row;
				break;
			}
		}
		expect(anchorRow).toBeGreaterThanOrEqual(8);
		expect(scroll.isFollowingEnd).toBe(false);

		const topBeforeThinking = scroll.scrollTop;
		await harness.pressKey("\x14");
		const afterThinkingHit = harness.screen().findText("ANCHOR_SENTINEL_ROW_A");
		expect(afterThinkingHit).toBeDefined();
		expect(afterThinkingHit!.row).toBe(anchorRow);
		expect(scroll.scrollTop).not.toBe(topBeforeThinking);

		await harness.pressKey("\x14");
		expect(harness.screen().findText("ANCHOR_SENTINEL_ROW_A")?.row).toBe(anchorRow);

		const topBeforeTools = scroll.scrollTop;
		await harness.pressKey("\x0f");
		const afterToolsHit = harness.screen().findText("ANCHOR_SENTINEL_ROW_A");
		expect(afterToolsHit).toBeDefined();
		expect(afterToolsHit!.row).toBe(anchorRow);
		expect(scroll.scrollTop).toBeGreaterThan(topBeforeTools);

		await harness.pressKey("\x0f");
		expect(harness.screen().findText("ANCHOR_SENTINEL_ROW_A")?.row).toBe(anchorRow);

		let groupRow = -1;
		for (let top = 0; top <= 60; top += 1) {
			scroll.scrollTo(top, { disableFollow: true });
			const gHit = harness.screen().findText("Explored 2 files");
			if (gHit && gHit.row >= 7 && gHit.row <= 10) {
				groupRow = gHit.row;
				break;
			}
		}
		expect(groupRow).toBeGreaterThanOrEqual(6);
		const groupCol = harness.screen().findText("Explored 2 files")!.col;
		await harness.mouseClick(groupCol + 2, groupRow);
		expect(harness.screen().text()).toContain("Read alpha.txt");
		expect(harness.screen().findText("Explored 2 files")?.row).toBe(groupRow);

		let silentAnchorRow = -1;
		for (let top = 1; top <= 80; top += 1) {
			scroll.scrollTo(top, { disableFollow: true });
			const sc = harness.screen();
			const hit = sc.findText("ANCHOR_SENTINEL_ROW_A");
			if (hit && hit.row >= 8 && hit.row <= 12 && !sc.findText("lead-paragraph-1")) {
				silentAnchorRow = hit.row;
				break;
			}
		}
		expect(silentAnchorRow).toBeGreaterThanOrEqual(8);
		const topBeforeSilent = scroll.scrollTop;
		await harness.submitInput("/silent on");
		expect(harness.screen().findText("ANCHOR_SENTINEL_ROW_A")?.row).toBe(silentAnchorRow);
		expect(scroll.scrollTop).toBeLessThan(topBeforeSilent);

		await harness.submitInput("/silent off");
		expect(harness.screen().findText("ANCHOR_SENTINEL_ROW_A")?.row).toBe(silentAnchorRow);
	});

	it("hydrates legacy v1 global slot state across in-process reload without mutating frozen v1 objects", async () => {
		const {
			getSessionStyleOverride,
			loadEffectiveConfig,
			notifyLiveToolDensityChange,
			rememberDirectoryTrust,
			setLiveToolDensityListener,
			setSessionStyleOverride,
			wasDirectoryTrusted,
		} = await import("../src/features/tool-calls/config.ts");
		const store = globalThis as Record<symbol, unknown>;
		const legacyOverrideKey = Symbol.for("conarti.pi-ui.tool-style-override.v1");
		const v2OverrideKey = Symbol.for("conarti.pi-ui.tool-style-override.v2");
		const legacyTrustKey = Symbol.for("pi-compact-tools.trust");
		const v2TrustKey = Symbol.for("conarti.pi-ui.tool-trust.v2");
		const legacyListenerKey = Symbol.for("conarti.pi-ui.live-density-listener.v1");
		const v2ListenerKey = Symbol.for("conarti.pi-ui.live-density-listener.v2");
		const trustDir = createProjectDir({});

		const clearSlots = (): void => {
			delete store[legacyOverrideKey];
			delete store[v2OverrideKey];
			delete store[legacyTrustKey];
			delete store[v2TrustKey];
			delete store[legacyListenerKey];
			delete store[v2ListenerKey];
		};

		try {
			clearSlots();

			const frozenClaudeOverride = Object.freeze({ style: "claude" });
			store[legacyOverrideKey] = frozenClaudeOverride;
			expect(getSessionStyleOverride()).toEqual({ style: "density", density: "grouped" });
			expect(loadEffectiveConfig()).toMatchObject({ style: "density", density: "grouped" });

			setSessionStyleOverride(undefined);
			expect(store[legacyOverrideKey]).toBe(frozenClaudeOverride);
			expect(getSessionStyleOverride()).toBeUndefined();

			setSessionStyleOverride({ style: "density", density: "detailed" });
			expect(getSessionStyleOverride()).toEqual({ style: "density", density: "detailed" });
			expect(loadEffectiveConfig()).toMatchObject({ style: "density", density: "detailed" });

			delete store[v2OverrideKey];
			const frozenCompactOverride = Object.freeze({ style: "density", density: "compact" });
			store[legacyOverrideKey] = frozenCompactOverride;
			expect(getSessionStyleOverride()).toEqual({ style: "density", density: "compact" });
			expect(loadEffectiveConfig()).toMatchObject({ style: "density", density: "compact" });

			delete store[v2OverrideKey];
			store[legacyOverrideKey] = Object.freeze({ style: "off" });
			expect(getSessionStyleOverride()).toEqual({ style: "off" });
			expect(loadEffectiveConfig().style).toBe("off");

			const frozenTrust = Object.freeze({ cwd: trustDir, trusted: true });
			store[legacyTrustKey] = frozenTrust;
			expect(wasDirectoryTrusted(trustDir)).toBe(true);
			rememberDirectoryTrust(trustDir, false);
			expect(store[legacyTrustKey]).toBe(frozenTrust);
			expect(wasDirectoryTrusted(trustDir)).toBe(false);

			const listenerCalls: string[] = [];
			const legacyListener = (preset: string): void => {
				listenerCalls.push(preset);
			};
			store[legacyListenerKey] = legacyListener;
			notifyLiveToolDensityChange("compact");
			expect(listenerCalls).toEqual(["compact"]);
			setLiveToolDensityListener(undefined);
			notifyLiveToolDensityChange("grouped");
			expect(listenerCalls).toEqual(["compact"]);
		} finally {
			clearSlots();
			setSessionStyleOverride(undefined);
			setLiveToolDensityListener(undefined);
		}
	});
});
