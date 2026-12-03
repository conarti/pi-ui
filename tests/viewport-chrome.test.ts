import { afterEach, describe, expect, it, vi } from "vitest";
import {
	renderImage,
	resetCapabilitiesCache,
	setCapabilities,
	stripTerminalSequences,
	VStack,
} from "@earendil-works/pi-tui";
import {
	getOutlineSettings,
	resetOutlineSettings,
	updateOutlineSettings,
} from "../src/features/outline-rail/index.ts";
import {
	getStickyConfig,
	resetStickyConfig,
	updateStickyConfig,
} from "../src/features/sticky-prompt/index.ts";
import { registerPromptPillFormatter } from "../src/features/prompt-chips/index.ts";
import { renderPill } from "../src/shared/ansi.ts";
import {
	getActiveViewportGeometry,
	type ActiveOutlineRailGeometry,
} from "../src/shared/fullscreen-layout.ts";
import { getActiveHostRuntime } from "../src/shared/host-runtime.ts";
import { hasBlockingModalOverlay } from "../src/shared/modal-card.ts";
import { collectStructuralUserMetrics } from "../src/shared/turn-viewport.ts";
import {
	createInteractiveHarness,
	fauxAssistantMessage,
	fauxText,
	fauxThinking,
	makeAssistantEntry,
	makeUserEntry,
	type InteractiveHarness,
	type SessionEntry,
} from "./harness/index.ts";

function extractBgRgbs(lines: readonly string[]): Array<[number, number, number]> {
	const out: Array<[number, number, number]> = [];
	const re = /\x1b\[48;2;(\d+);(\d+);(\d+)m/g;
	for (const line of lines) {
		for (const m of line.matchAll(re)) {
			out.push([Number(m[1]), Number(m[2]), Number(m[3])]);
		}
	}
	return out;
}

function luminance([r, g, b]: [number, number, number]): number {
	return 0.299 * r + 0.587 * g + 0.114 * b;
}

function buildLines(prefix: string, count: number): string {
	return Array.from({ length: count }, (_, idx) => `${prefix}-${idx + 1}`).join("\n");
}

function getRailGeometry(): ActiveOutlineRailGeometry {
	const rail = getActiveViewportGeometry()?.rail;
	if (!rail) {
		throw new Error("Expected OutlineRail geometry to be active");
	}
	return rail;
}

function getMountedTurnStart(index: number): number {
	const runtime = getActiveHostRuntime()!;
	const scroll = runtime.scroll!;
	const width = scroll.getContentWidth(runtime.tui.terminal?.columns ?? 80);
	return collectStructuralUserMetrics(scroll.children[0]!, width)[index]?.start ?? 0;
}

describe("Viewport chrome & refined user prompt cards (real InteractiveMode)", () => {
	let harness: InteractiveHarness | undefined;
	let disposePillFormatter: (() => void) | undefined;

	afterEach(async () => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		resetCapabilitiesCache();
		resetStickyConfig();
		resetOutlineSettings();
		disposePillFormatter?.();
		disposePillFormatter = undefined;
		if (harness) {
			await harness.dispose();
			harness = undefined;
		}
	});

	it.each(["dark", "light"] as const)(
		"renders sent user prompt cards in %s theme as full-width vpad bands with single › prefix, 24h timestamp, and non-reflowing Copy hover",
		async (themeMode) => {
			const ts = new Date(2026, 3, 19, 15, 14).getTime();
			harness = await createInteractiveHarness({
				theme: themeMode,
				width: 68,
				height: 20,
				initialEntries: [
					makeUserEntry("u1", null, "Build a clean parser for edge cases now", ts),
					makeAssistantEntry("a1", "u1", "Parser ready.", ts + 1000),
				],
			});

			const scroll = getActiveHostRuntime()!.scroll!;
			scroll.scrollTo(0, { disableFollow: true });

			const idleScreen = harness.screen();
			const promptHit = idleScreen.findText("› Build a clean parser for edge cases now");
			expect(promptHit).toBeDefined();
			const cardMidRow = promptHit!.row;
			expect(cardMidRow).toBeGreaterThanOrEqual(1);

			const topPad = idleScreen.rowText(cardMidRow - 1).trim();
			const midRow = idleScreen.rowText(cardMidRow);
			const botPad = idleScreen.rowText(cardMidRow + 1).trim();

			expect(topPad).toBe("");
			expect(midRow).toContain("› Build a clean parser for edge cases now");
			expect(midRow).not.toContain("┃");
			expect(midRow.trimEnd().endsWith("15:14")).toBe(true);
			expect(botPad).toBe("");

			const rawCardLines = harness
				.renderFrame()
				.slice(cardMidRow - 1, cardMidRow + 2);
			const bgs = extractBgRgbs(rawCardLines);
			expect(bgs.length).toBeGreaterThan(0);
			for (const rgb of bgs) {
				if (themeMode === "light") {
					expect(luminance(rgb)).toBeGreaterThan(180);
				} else {
					expect(luminance(rgb)).toBeLessThan(80);
				}
				expect(rgb[2]).toBeGreaterThanOrEqual(rgb[0]);
			}

			await harness.mouseMove(12, cardMidRow);
			const hoveredScreen = harness.screen();
			expect(hoveredScreen.rowText(cardMidRow - 1).trim()).toBe("");
			expect(hoveredScreen.rowText(cardMidRow)).toContain("Copy");
			expect(hoveredScreen.rowText(cardMidRow)).not.toContain("15:14");
			const tsCol = midRow.lastIndexOf("19 Apr, 15:14");
			expect(tsCol).toBeGreaterThan(20);
			expect(hoveredScreen.rowText(cardMidRow).slice(0, tsCol)).toBe(midRow.slice(0, tsCol));

			const copyPos = hoveredScreen.findText("Copy");
			expect(copyPos).toBeDefined();
			expect(copyPos!.row).toBe(cardMidRow);
			expect(copyPos!.col).toBeGreaterThan(30);

			const writesBeforeCopy = harness.terminal.writes.length;
			await harness.mouseClick(copyPos!.col + 1, copyPos!.row);
			expect(
				harness.terminal.writes.slice(writesBeforeCopy).some((w) => w.includes("\x1b]52;c;")),
			).toBe(true);
			expect(await getActiveHostRuntime()!.clipboard.readText?.()).toBe(
				"Build a clean parser for edge cases now",
			);

			const copiedScreen = harness.screen();
			expect(copiedScreen.rowText(cardMidRow - 1).trim()).toBe("");
			expect(copiedScreen.rowText(cardMidRow)).toContain("Copied");
			expect(copiedScreen.rowText(cardMidRow).slice(0, tsCol)).toBe(midRow.slice(0, tsCol));

			vi.useFakeTimers();
			await harness.mouseClick(copyPos!.col + 1, copyPos!.row);
			expect(vi.getTimerCount()).toBeGreaterThanOrEqual(1);
			await harness.dispose();
			expect(vi.getTimerCount()).toBe(0);
			harness = undefined;
		},
	);

	it("formats inline Prompt Chip pills and routes pill clicks through registerPromptPillFormatter across wrapped widths", async () => {
		const clickedIds: string[] = [];
		harness = await createInteractiveHarness({
			theme: "dark",
			width: 96,
			height: 22,
			responses: [
				fauxAssistantMessage("Noted first turn."),
				fauxAssistantMessage("Noted wrapped turn."),
			],
		});

		disposePillFormatter = registerPromptPillFormatter((rawText, context) => {
			let text = rawText;
			const pills = [];
			if (text.includes("[🖼 Image #1]")) {
				text = text.replace(
					"[🖼 Image #1]",
					renderPill("🖼 Image #1", { theme: context.theme, variant: "neutral" }),
				);
				pills.push({ id: "chip-1", label: "🖼 Image #1", onClick: () => clickedIds.push("chip-1") });
			}
			if (text.includes("[📋 Pasted #2 · 8 lines]")) {
				text = text.replace(
					"[📋 Pasted #2 · 8 lines]",
					renderPill("📋 Pasted #2 · 8 lines", { theme: context.theme, variant: "neutral" }),
				);
				pills.push({
					id: "chip-2",
					label: "📋 Pasted #2 · 8 lines",
					onClick: () => clickedIds.push("chip-2"),
				});
			}
			return { text, pills };
		});

		await harness.submitInput("Plain 🖼 Image #1 then [🖼 Image #1] and [📋 Pasted #2 · 8 lines]");
		const scroll = getActiveHostRuntime()!.scroll!;
		scroll.scrollTo(0, { disableFollow: true });

		const screenWide = harness.screen();
		const cardHit = screenWide.findText("Plain 🖼 Image #1");
		expect(cardHit).toBeDefined();
		const rowText = screenWide.rowText(cardHit!.row);
		const firstPlainCol = rowText.indexOf("🖼 Image #1");
		const secondPillCol = rowText.indexOf("🖼 Image #1", firstPlainCol + 11);
		expect(firstPlainCol).toBeGreaterThan(2);
		expect(secondPillCol).toBeGreaterThan(firstPlainCol + 10);

		await harness.mouseClick(firstPlainCol + 2, cardHit!.row);
		expect(clickedIds).toEqual([]);

		await harness.mouseClick(secondPillCol + 2, cardHit!.row);
		expect(clickedIds).toEqual(["chip-1"]);

		disposePillFormatter();
		disposePillFormatter = registerPromptPillFormatter((rawText, context) => ({
			text: rawText
				.replace(
					"[📋 Pasted #2 · 8 lines]",
					renderPill("📋 Pasted #2 · 8 lines", { theme: context.theme, variant: "neutral" }),
				)
				.replace(
					"[🖼 Image #1]",
					renderPill("🖼 Image #1", { theme: context.theme, variant: "neutral" }),
				),
			pills: [
				{ id: "wrapped-1", label: "📋 Pasted #2 · 8 lines", onClick: () => clickedIds.push("wrapped-1") },
				{ id: "after-wrap-2", label: "🖼 Image #1", onClick: () => clickedIds.push("after-wrap-2") },
			],
		}));

		await harness.submitInput("[📋 Pasted #2 · 8 lines]\n[🖼 Image #1]");
		await harness.resize(32, 22);
		scroll.scrollToEnd();

		const narrowScreen = harness.screen();
		let wrappedImgRow = -1;
		let wrappedImgCol = -1;
		for (let r = narrowScreen.height - 1; r >= 0; r -= 1) {
			const idx = narrowScreen.rowText(r).indexOf("🖼 Image #1");
			if (idx !== -1) {
				wrappedImgRow = r;
				wrappedImgCol = idx;
				break;
			}
		}
		expect(wrappedImgRow).toBeGreaterThan(1);
		await harness.mouseClick(wrappedImgCol + 2, wrappedImgRow);
		expect(clickedIds).toEqual(["chip-1", "after-wrap-2"]);
	});

	it.each(["dark", "light"] as const)(
		"renders monochrome adaptive Outline Rail glyphs and Hover Popup with 24h timestamp above a neutral-bordered box in %s theme",
		async (themeMode) => {
			const t1 = new Date(2026, 3, 19, 9, 5).getTime();
			const t2 = new Date(2026, 3, 19, 15, 14).getTime();
			const t3 = new Date(2026, 3, 19, 16, 42).getTime();
			const initialEntries: SessionEntry[] = [
				makeUserEntry("u1", null, "First prompt alpha", t1),
				makeAssistantEntry("a1", "u1", buildLines("resp1", 18), t1 + 1000),
				makeUserEntry("u2", "a1", "Second prompt beta", t2),
				makeAssistantEntry("a2", "u2", buildLines("resp2", 18), t2 + 1000),
				makeUserEntry("u3", "a2", "Third prompt gamma", t3),
				makeAssistantEntry("a3", "u3", buildLines("resp3", 18), t3 + 1000),
			];

			harness = await createInteractiveHarness({
				theme: themeMode,
				width: 100,
				height: 20,
				initialEntries,
			});

			const runtime = getActiveHostRuntime()!;
			const scroll = runtime.scroll!;
			const theme = runtime.theme();

			scroll.scrollTo(getMountedTurnStart(1) + 2, { disableFollow: true });
			const headerRows = 3;
			const idleScreen = harness.screen();
			const geo = getRailGeometry();

			expect(idleScreen.sliceText(headerRows + geo.upY, 98, 100)).toBe(" ▲");
			expect(idleScreen.sliceText(headerRows + geo.ticksY, 98, 100)).toBe(" ─");
			expect(idleScreen.sliceText(headerRows + geo.ticksY + 1, 98, 100)).toBe("━━");
			expect(idleScreen.sliceText(headerRows + geo.ticksY + 2, 98, 100)).toBe(" ─");
			expect(idleScreen.sliceText(headerRows + geo.downY, 98, 100)).toBe(" ▼");

			const rawFrameIdle = harness.renderFrame();
			expect(rawFrameIdle[headerRows + geo.ticksY]).toContain(theme.getFgAnsi("dim"));
			expect(rawFrameIdle[headerRows + geo.ticksY + 1]).toContain(theme.getFgAnsi("text"));

			const tick3Row = headerRows + geo.ticksY + 2;
			await harness.mouseMove(99, tick3Row);

			const hoveredScreen = harness.screen();
			expect(hoveredScreen.sliceText(tick3Row, 98, 100)).toBe("━━");

			const boxTopHit = hoveredScreen.findText("╭─");
			expect(boxTopHit).toBeDefined();
			expect(hoveredScreen.rowText(boxTopHit!.row)).toContain("─╮");
			expect(hoveredScreen.text()).toContain("Third prompt gamma");
			expect(hoveredScreen.text()).not.toContain("Реплика");
			expect(hoveredScreen.text()).not.toContain("Turn #3");

			await harness.pressKey("\x0b");
			expect(hasBlockingModalOverlay(harness.tui)).toBe(true);
			expect(harness.screen().text()).toContain("Command Palette");
			expect(harness.screen().text()).not.toContain("Third prompt gamma");

			await harness.pressKey("\x1b");
			expect(hasBlockingModalOverlay(harness.tui)).toBe(false);

			await harness.mouseMove(20, 4);
			const afterLeaveViewport = Array.from({ length: scroll.viewportHeight }, (_, r) =>
				harness!.screen().sliceText(headerRows + r, 40, 97),
			).join("\n");
			expect(afterLeaveViewport).not.toContain("Third prompt gamma");
		},
	);

	it.each(["dark", "light"] as const)(
		"keeps ScrollView full-width with rightmost scrollbar at width - 1, stable Outline Rail at width - 3..width - 2, constant viewportHeight, and single-turn Sticky Prompt with 3-line collapse and row-by-row push in %s theme",
		async (themeMode) => {
			const t1 = new Date(2026, 3, 19, 10, 15).getTime();
			const t2 = new Date(2026, 3, 19, 10, 30).getTime();
			const longPrompt1 = [
				"Line one of multi-line user prompt",
				"Line two of multi-line user prompt",
				"Line three of multi-line user prompt",
				"Line four hidden while collapsed",
				"Line five hidden while collapsed",
			].join("\n");
			const initialEntries: SessionEntry[] = [
				makeUserEntry("u1", null, longPrompt1, t1),
				makeAssistantEntry("a1", "u1", buildLines("response-one-row", 16), t1 + 1000),
				makeUserEntry("u2", "a1", "Next turn prompt", t2),
				makeAssistantEntry("a2", "u2", buildLines("response-two-row", 16), t2 + 1000),
			];

			harness = await createInteractiveHarness({
				theme: themeMode,
				width: 100,
				height: 24,
				initialEntries,
			});

			const layoutRoot = (harness.tui as unknown as { layoutRoot?: unknown }).layoutRoot;
			expect(layoutRoot).toBeInstanceOf(VStack);

			const headerRows = 3;
			const scroll = getActiveHostRuntime()!.scroll!;
			scroll.scrollTo(0, { disableFollow: true });
			const atTopScreen = harness.screen();
			const initialViewportHeight = scroll.viewportHeight;
			expect(initialViewportHeight).toBeGreaterThanOrEqual(14);
			expect(atTopScreen.text()).toContain("Line four hidden while collapsed");

			scroll.scrollTo(10, { disableFollow: true });
			expect(scroll.viewportHeight).toBe(initialViewportHeight);
			expect(scroll.scrollbar).toBe("hidden");

			const collapsedScreen = harness.screen();
			const railSlices = Array.from({ length: initialViewportHeight }, (_, r) =>
				collapsedScreen.sliceText(headerRows + r, 98, 100),
			);
			expect(railSlices.some((s) => s === " ▲")).toBe(true);
			expect(railSlices.some((s) => s === "━━")).toBe(true);
			expect(railSlices.some((s) => s === " ─")).toBe(true);
			expect(railSlices.some((s) => s === " ▼")).toBe(true);

			const stickyTopFive = Array.from({ length: 5 }, (_, r) =>
				collapsedScreen.sliceText(headerRows + r, 0, 100),
			);
			expect(stickyTopFive[0]?.trim()).toBe("");
			expect(stickyTopFive[1]).toContain("› Line one of multi-line user prompt");
			expect(stickyTopFive[1]?.trimEnd().endsWith("10:15")).toBe(true);
			expect(stickyTopFive[2]).toContain("Line two of multi-line user prompt");
			expect(stickyTopFive[3]).toContain("Line three of multi-line user prompt");
			expect(stickyTopFive[3]).toContain("+2 lines (Alt+s)");
			expect(stickyTopFive[4]?.trim()).toBe("");
			expect(stickyTopFive.join("\n")).not.toContain("#1/2");
			expect(stickyTopFive.join("\n")).not.toContain("↑");
			expect(stickyTopFive.join("\n")).not.toContain("Line four hidden while collapsed");

			await harness.mouseClick(12, headerRows + 2);
			const expandedScreen = harness.screen();
			expect(scroll.viewportHeight).toBe(initialViewportHeight);
			const expandedTopSeven = Array.from({ length: 7 }, (_, r) =>
				expandedScreen.sliceText(headerRows + r, 0, 100),
			).join("\n");
			expect(expandedTopSeven).toContain("Line four hidden while collapsed");
			expect(expandedTopSeven).toContain("Line five hidden while collapsed");

			await harness.pressKey("\x1bs");
			const recollapsedTopSix = Array.from({ length: 6 }, (_, r) =>
				harness!.screen().sliceText(headerRows + r, 0, 100),
			).join("\n");
			expect(recollapsedTopSix).not.toContain("Line four hidden while collapsed");

			const turn2Start = getMountedTurnStart(1);
			scroll.scrollTo(turn2Start - 4, { disableFollow: true });
			const pushedScreen = harness.screen();
			expect(pushedScreen.sliceText(headerRows + 0, 0, 100)).toContain("Line two of multi-line user prompt");
			expect(pushedScreen.sliceText(headerRows + 1, 0, 100)).toContain("Line three of multi-line user prompt");
			expect(pushedScreen.sliceText(headerRows + 2, 0, 100).trim()).toBe("");
			expect(pushedScreen.sliceText(headerRows + 5, 0, 100)).toContain("› Next turn prompt");

			scroll.scrollTo(turn2Start + 4, { disableFollow: true });
			const turn2Pinned = harness.screen();
			expect(turn2Pinned.sliceText(headerRows + 0, 0, 100).trim()).toBe("");
			expect(turn2Pinned.sliceText(headerRows + 1, 0, 100)).toContain("› Next turn prompt");
			expect(turn2Pinned.sliceText(headerRows + 1, 0, 100).trimEnd().endsWith("10:30")).toBe(true);
			expect(
				Array.from({ length: 4 }, (_, r) => turn2Pinned.sliceText(headerRows + r, 0, 100)).join("\n"),
			).not.toContain("Line one of multi-line user prompt");
		},
	);

	it("preserves inline Kitty image scrolling below Sticky Prompt while stripping covered image sequences under Sticky Prompt rows", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		const pngHeader = Buffer.alloc(32);
		pngHeader.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
		pngHeader.writeUInt32BE(13, 8);
		pngHeader.write("IHDR", 12, "ascii");
		pngHeader.writeUInt32BE(360, 16);
		pngHeader.writeUInt32BE(108, 20);
		const realKitty = renderImage(
			pngHeader.toString("base64"),
			{ widthPx: 360, heightPx: 108 },
			{ maxWidthCells: 40, maxHeightCells: 6, imageId: 191, moveCursor: false },
		);
		expect(realKitty).not.toBeNull();
		expect(realKitty!.rows).toBe(6);

		const t1 = new Date(2026, 3, 19, 11, 0).getTime();
		const t2 = new Date(2026, 3, 19, 11, 10).getTime();

		harness = await createInteractiveHarness({
			theme: "dark",
			width: 100,
			height: 18,
			extensionFactories: [
				(pi) => {
					pi.registerMessageRenderer("chart-fixture", () => ({
						render: () => [
							"intro-1",
							"intro-2",
							realKitty!.sequence,
							"",
							"",
							"",
							"",
							"",
							"\x1b[4A\x1b]1337;File=inline=1;width=30:AAAA\x07",
							...Array.from({ length: 12 }, (_, idx) => `after-image-${idx + 1}`),
						],
						invalidate() {},
					}));
				},
			],
			initialEntries: [
				makeUserEntry("u1", null, "Show chart", t1),
				{
					type: "custom_message",
					id: "cm1",
					parentId: "u1",
					timestamp: new Date(t1 + 500).toISOString(),
					customType: "chart-fixture",
					content: "chart-output",
					display: true,
				},
				makeUserEntry("u2", "cm1", "Follow up", t2),
				makeAssistantEntry("a2", "u2", buildLines("tail", 14), t2 + 1000),
			],
		});

		const headerRows = 3;
		const scroll = getActiveHostRuntime()!.scroll!;
		const turn1Start = getMountedTurnStart(0);

		let kittyDocRow = -1;
		for (let offset = turn1Start + 1; offset < turn1Start + 14; offset += 1) {
			scroll.scrollTo(offset, { disableFollow: true });
			const frame = harness.renderFrame();
			const rowIdx = frame.findIndex((line, idx) => idx >= headerRows + 3 && line.includes("\x1b_G"));
			if (rowIdx >= headerRows + 4) {
				kittyDocRow = offset + (rowIdx - headerRows);
				expect(frame.slice(headerRows, headerRows + 3).some((line) => line.includes("\x1b_G"))).toBe(false);
				break;
			}
		}
		expect(kittyDocRow).toBeGreaterThan(turn1Start);

		/* При перекрытии верхних 2 строк 6-строчной Kitty-картинки остаётся r=4, y=36, h=72 */
		scroll.scrollTo(kittyDocRow - 1, { disableFollow: true });
		const partiallyCovered2 = harness.renderFrame();
		expect(partiallyCovered2.slice(headerRows, headerRows + 3).some((line) => line.includes("\x1b_G"))).toBe(false);
		expect(stripTerminalSequences(partiallyCovered2[headerRows + 1]!)).toContain("› Show chart");
		expect(partiallyCovered2[headerRows + 3]).toContain("\x1b_G");
		expect(partiallyCovered2[headerRows + 3]).toContain("r=4");
		expect(partiallyCovered2[headerRows + 3]).toContain("y=36");
		expect(partiallyCovered2[headerRows + 3]).toContain("h=72");

		scroll.scrollTo(kittyDocRow + 1, { disableFollow: true });
		const partiallyCovered4 = harness.renderFrame();
		expect(partiallyCovered4.slice(headerRows, headerRows + 3).some((line) => line.includes("\x1b_G"))).toBe(false);
		expect(partiallyCovered4[headerRows + 3]).toContain("\x1b_G");
		expect(partiallyCovered4[headerRows + 3]).toContain("r=2");
		expect(partiallyCovered4[headerRows + 3]).toContain("y=72");
		expect(partiallyCovered4[headerRows + 3]).toContain("h=36");

		scroll.scrollTo(kittyDocRow + 3, { disableFollow: true });
		const itermBleedFrame = harness.renderFrame();
		expect(itermBleedFrame[headerRows + 3]).not.toContain("\x1b]1337;File=");
	});

	it("prevents applySelection highlight bleed onto composited Sticky Prompt and Outline Rail while highlighting uncovered transcript text", async () => {
		harness = await createInteractiveHarness({
			theme: "dark",
			width: 100,
			height: 20,
			responses: [
				fauxAssistantMessage(
					Array.from(
						{ length: 18 },
						(_, idx) => `Selectable transcript row ${idx + 1} with wide content padding`,
					).join("\n"),
				),
				fauxAssistantMessage(buildLines("Second response", 14)),
			],
		});

		await harness.submitInput("Select response lines");
		await harness.submitInput("Second turn");

		const headerRows = 3;
		const scroll = getActiveHostRuntime()!.scroll!;
		scroll.scrollTo(getMountedTurnStart(0) + 2, { disableFollow: true });
		harness.flushFrame();

		await harness.mouseDrag(4, headerRows + 4, 97, headerRows + 8, { steps: 3 });

		scroll.scrollTo(getMountedTurnStart(0) + 6, { disableFollow: true });
		const selectedScreen = harness.screen();
		const vpHeight = scroll.viewportHeight;

		const hasUncoveredInverse = Array.from(
			{ length: 80 },
			(_, c) => selectedScreen.cellAt(headerRows + 3, c)?.inverse === true,
		).some(Boolean);
		expect(hasUncoveredInverse).toBe(true);

		for (let r = headerRows; r < headerRows + 3; r += 1) {
			for (let c = 0; c < 98; c += 1) {
				expect(selectedScreen.cellAt(r, c)?.inverse).toBe(false);
			}
		}
		const geo = getRailGeometry();
		for (let r = headerRows + geo.upY; r <= headerRows + geo.downY; r += 1) {
			expect(selectedScreen.cellAt(r, 98)?.inverse).toBe(false);
			expect(selectedScreen.cellAt(r, 99)?.inverse).toBe(false);
		}
		await harness.mouseMove(99, headerRows + geo.ticksY);
		const popupScreen = harness.screen();
		const topBoxHit = popupScreen.findText("╭─");
		expect(topBoxHit).toBeDefined();

		const leftOfPopupSelected = Array.from(
			{ length: Math.max(0, topBoxHit!.col - 2) },
			(_, c) => popupScreen.cellAt(headerRows + 4, c)?.inverse === true,
		).some(Boolean);
		expect(leftOfPopupSelected).toBe(true);

		for (let r = topBoxHit!.row; r < headerRows + vpHeight; r += 1) {
			const rowSlice = popupScreen.sliceText(r, topBoxHit!.col, 98);
			const endIdx = rowSlice.indexOf("╯") !== -1 ? rowSlice.indexOf("╯") : rowSlice.indexOf("│", 1);
			if (endIdx === -1) break;
			for (let c = topBoxHit!.col; c <= topBoxHit!.col + endIdx; c += 1) {
				expect(popupScreen.cellAt(r, c)?.inverse).toBe(false);
			}
			if (rowSlice.includes("╯")) break;
		}
	});

	it("routes mouse hover, click, and wheel events to composited Sticky Prompt and Outline Rail before underlying transcript rows while respecting blocking modals", async () => {
		harness = await createInteractiveHarness({
			theme: "dark",
			width: 100,
			height: 18,
			responses: [
				fauxAssistantMessage([
					fauxThinking("Underlying hidden reasoning line"),
					fauxText(buildLines("alpha-resp", 16)),
				]),
				fauxAssistantMessage(buildLines("beta-resp", 14)),
			],
		});

		await harness.typeText("Alpha line 1");
		await harness.pressKey("\x1b[13;2u");
		await harness.typeText("Alpha line 2");
		await harness.pressKey("\x1b[13;2u");
		await harness.typeText("Alpha line 3");
		await harness.pressKey("\x1b[13;2u");
		await harness.typeText("Alpha line 4");
		await harness.submitDraft();
		await harness.submitInput("Beta target turn");

		const headerRows = 3;
		const scroll = getActiveHostRuntime()!.scroll!;
		const turn1Start = getMountedTurnStart(0);

		scroll.scrollTo(turn1Start + 1, { disableFollow: true });
		const thoughtWhenOpen = harness.screen().findText("Thought");
		expect(thoughtWhenOpen).toBeDefined();
		const thoughtDocRow = scroll.scrollTop + (thoughtWhenOpen!.row - headerRows);

		scroll.scrollTo(thoughtDocRow - 2, { disableFollow: true });
		harness.flushFrame();

		await harness.mouseMove(8, headerRows + 2);
		await harness.mouseClick(8, headerRows + 2);
		const afterStickyExpand = harness.screen().text();
		expect(afterStickyExpand).toContain("Alpha line 4");
		expect(afterStickyExpand).not.toContain("Underlying hidden reasoning line");

		await harness.mouseClick(8, headerRows + 2);

		const beforeStickyWheel = scroll.scrollTop;
		await harness.mouseWheel("down", 15, headerRows + 2, 1);
		expect(scroll.scrollTop).toBeGreaterThan(beforeStickyWheel);

		scroll.scrollTo(turn1Start + 1, { disableFollow: true });
		const uncoveredThought = harness.screen().findText("Thought");
		expect(uncoveredThought).toBeDefined();
		expect(uncoveredThought!.row).toBeGreaterThanOrEqual(headerRows + 3);
		await harness.mouseClick(uncoveredThought!.col + 1, uncoveredThought!.row);
		expect(harness.screen().text()).toContain("Underlying hidden reasoning line");

		scroll.scrollTo(turn1Start + 8, { disableFollow: true });
		harness.flushFrame();
		const geo = getRailGeometry();
		await harness.mouseMove(99, headerRows + geo.ticksY + 1);
		expect(harness.screen().text()).toContain("Beta target turn");

		const beforeRailWheel = scroll.scrollTop;
		await harness.mouseWheel("down", 99, headerRows + geo.ticksY + 1, 1);
		expect(scroll.scrollTop).toBeGreaterThan(beforeRailWheel);

		await harness.mouseClick(99, headerRows + getRailGeometry().ticksY);
		expect(scroll.scrollTop).toBe(turn1Start);

		await harness.mouseMove(20, 8);
		const afterLeaveText = Array.from({ length: scroll.viewportHeight }, (_, r) =>
			harness!.screen().sliceText(headerRows + r, 40, 97),
		).join("\n");
		expect(afterLeaveText).not.toContain("╭─");

		await harness.pressKey("\x0b");
		expect(hasBlockingModalOverlay(harness.tui)).toBe(true);
		await harness.mouseMove(99, headerRows + getRailGeometry().ticksY + 1);
		expect(harness.screen().text()).toContain("Command Palette");
		expect(harness.screen().text()).not.toContain("Beta target turn");
		await harness.pressKey("\x1b");
	});

	it("handles empty/narrow/CJK user prompts, mid-push Sticky clicks, and live /outline content margin toggling cleanly", async () => {
		const t1 = new Date(2026, 3, 19, 0, 0).getTime();
		const t2 = new Date(2026, 3, 19, 23, 59).getTime();
		const cjkPrompt = "日本語テスト 🚀 line 1\nКириллица строка 2\nLine 3\nHidden line 4";
		const initialEntries: SessionEntry[] = [
			makeUserEntry("u0", null, "   \n\t  ", t1 - 500),
			makeUserEntry("u1", "u0", cjkPrompt, t1),
			makeAssistantEntry("a1", "u1", buildLines("gap", 12), t1 + 1000),
			makeUserEntry("u2", "a1", "Midnight boundary check", t2),
			makeAssistantEntry("a2", "u2", buildLines("end", 14), t2 + 1000),
		];

		harness = await createInteractiveHarness({
			theme: "light",
			width: 80,
			height: 18,
			initialEntries,
		});

		await harness.resize(8, 18);
		expect(harness.screen().width).toBe(8);
		await harness.resize(80, 18);

		const headerRows = 3;
		const scroll = getActiveHostRuntime()!.scroll!;
		scroll.scrollTo(0, { disableFollow: true });
		expect(harness.screen().text()).toContain("日本語テスト");

		const turn1Start = getMountedTurnStart(0);
		const turn2Start = getMountedTurnStart(1);

		scroll.scrollTo(turn2Start - 4, { disableFollow: true });
		const midPushScreen = harness.screen();
		expect(midPushScreen.sliceText(headerRows + 0, 0, 80)).toContain("Кириллица строка 2");
		expect(midPushScreen.sliceText(headerRows + 5, 0, 80)).toContain("23:59");

		const railGeoOnCard = getRailGeometry();
		scroll.scrollTo(Math.max(0, turn2Start - railGeoOnCard.ticksY), { disableFollow: true });
		const railOverCard = harness.screen();
		const cardBgLeft = railOverCard.cellAt(headerRows + railGeoOnCard.ticksY, 10)?.bg;
		const railBgOverCard = railOverCard.cellAt(headerRows + railGeoOnCard.ticksY, 79)?.bg;
		expect(cardBgLeft?.kind).toBe("rgb");
		expect(railBgOverCard?.kind).toBe("default");

		await harness.mouseClick(10, headerRows + 1);
		scroll.scrollTo(turn1Start + 6, { disableFollow: true });
		const expandedAfterMidPush = Array.from({ length: 6 }, (_, r) =>
			harness!.screen().rowText(headerRows + r),
		).join("\n");
		expect(expandedAfterMidPush).toContain("Hidden line 4");

		await harness.submitInput("/outline");
		scroll.scrollTo(turn1Start + 5, { disableFollow: true });
		scroll.scrollTo(turn1Start + 6, { disableFollow: true });
		const railOffScreen = harness.screen();
		const vpHeight = scroll.viewportHeight;
		const railOffCols = Array.from({ length: vpHeight }, (_, r) =>
			railOffScreen.sliceText(headerRows + r, 78, 80),
		);
		expect(railOffCols.some((c) => c === " ▲" || c === "━━")).toBe(false);
		expect(scroll.scrollbar).toBe("hidden");

		const tsColVisible = railOffScreen.rowText(headerRows + 1).indexOf("00:00");
		expect(tsColVisible).toBeGreaterThan(60);

		await harness.dispose();
		harness = await createInteractiveHarness({
			theme: "light",
			width: 80,
			height: 28,
			initialEntries: [
				makeUserEntry("u1", null, cjkPrompt, t1),
				makeAssistantEntry("a1", "u1", "Short reply", t1 + 1000),
			],
		});
		await harness.submitInput("/sticky always");
		getActiveHostRuntime()!.scroll!.scrollTo(0, { disableFollow: true });
		const shortCollapsed = harness.screen();
		expect(shortCollapsed.rowText(headerRows + 3)).toContain("Line 3 · +1 line (Alt+s)");

		await harness.mouseClick(75, headerRows + 1);
		const shortExpanded = harness.screen();
		expect(shortExpanded.rowText(headerRows + 3)).not.toContain("(Alt+s)");
		expect(shortExpanded.rowText(headerRows + 4)).toContain("Hidden line 4");
	});

	it("renders Outline Rail, Hover Popup, and Sticky Prompt together in narrow 46-column split panes", async () => {
		const t1 = new Date(2026, 3, 19, 10, 15).getTime();
		const t2 = new Date(2026, 3, 19, 10, 42).getTime();
		harness = await createInteractiveHarness({
			theme: "dark",
			width: 46,
			height: 35,
			initialEntries: [
				makeUserEntry("u1", null, "First split-pane prompt alpha", t1),
				makeAssistantEntry("a1", "u1", buildLines("reply1", 24), t1 + 1000),
				makeUserEntry("u2", "a1", "Second split-pane prompt beta", t2),
				makeAssistantEntry("a2", "u2", buildLines("reply2", 24), t2 + 1000),
			],
		});

		const headerRows = 3;
		await harness.mouseWheel("up", 20, 10, 5);
		const scrolled = harness.screen();
		expect(
			`${scrolled.sliceText(headerRows + 1, 0, 46)} ${scrolled.sliceText(headerRows + 2, 0, 46)}`,
		).toContain("First split-pane");
		expect(scrolled.rowText(headerRows + 1).trimEnd().endsWith("19 Apr, 10:15")).toBe(true);

		const railSlices = Array.from({ length: scrolled.height }, (_, r) =>
			scrolled.sliceText(r, 44, 46),
		);
		const upRow = railSlices.findIndex((s) => s === " ▲");
		const downRow = railSlices.findIndex((s) => s === " ▼");
		expect(upRow).toBeGreaterThanOrEqual(headerRows);
		expect(downRow).toBeGreaterThan(upRow);
		expect(railSlices.slice(upRow + 1, downRow)).toEqual([" ─", "━━"]);

		await harness.mouseMove(45, upRow + 1);
		const hovered = harness.screen();
		expect(hovered.sliceText(upRow, 44, 46)).toBe(" ▲");
		expect(hovered.sliceText(upRow + 1, 44, 46)).toBe("━━");
		expect(hovered.sliceText(downRow, 44, 46)).toBe(" ▼");
		expect(hovered.text()).toContain("First split-pane");

		await harness.mouseClick(45, upRow + 1);
		expect(getActiveHostRuntime()!.scroll!.scrollTop).toBe(getMountedTurnStart(0));
	});

	it("inherits true underlying background under Outline Rail across colored Markdown text, headings, rules, prompts, and code cards", async () => {
		const t1 = new Date(2026, 3, 19, 11, 0).getTime();
		const t2 = new Date(2026, 3, 19, 11, 5).getTime();
		const lightReply = [
			"Plain assistant prose reaching right edge of split pane cleanly now.",
			"> Muted blockquote text reaching right edge of split pane cleanly now.",
			...Array.from({ length: 16 }, (_, i) => `Paragraph line ${i + 1} reaching right edge of split pane.`),
		].join("\n");

		harness = await createInteractiveHarness({
			theme: "light",
			width: 46,
			height: 24,
			initialEntries: [
				makeUserEntry("u1", null, "First light prompt", t1),
				makeAssistantEntry("a1", "u1", lightReply, t1 + 1000),
				makeUserEntry("u2", "a1", "Second light prompt", t2),
				makeAssistantEntry("a2", "u2", lightReply, t2 + 1000),
			],
		});

		const headerRows = 3;
		const lightScroll = getActiveHostRuntime()!.scroll!;
		lightScroll.scrollTo(2, { disableFollow: true });
		const lightTextScreen = harness.screen();
		const lightGeo = getRailGeometry();
		expect(lightGeo).toBeDefined();
		for (let r = headerRows + lightGeo.upY; r <= headerRows + lightGeo.downY; r++) {
			const leftBg = lightTextScreen.cellAt(r, 4)?.bg;
			expect(lightTextScreen.cellAt(r, 45)?.bg).toEqual(leftBg);
			expect(lightTextScreen.cellAt(r, 44)?.bg).toEqual(leftBg);
		}

		await harness.dispose();
		const darkRichReply = [
			"# Heading",
			"---",
			"```ts",
			"const greeting = \"emerald string literal reaching right rail\";",
			"const second = \"another emerald literal reaching right rail\";",
			"const third = \"yet another emerald line under outline rail\";",
			"const fourth = \"fourth emerald line under outline rail\";",
			"```",
			...Array.from({ length: 14 }, (_, i) => `Filler line ${i + 1}`),
		].join("\n");

		harness = await createInteractiveHarness({
			theme: "dark",
			width: 46,
			height: 24,
			initialEntries: [
				makeUserEntry("u1", null, "First dark prompt", t1),
				makeAssistantEntry("a1", "u1", darkRichReply, t1 + 1000),
				makeUserEntry("u2", "a1", "Second dark prompt", t2),
				makeAssistantEntry("a2", "u2", darkRichReply, t2 + 1000),
			],
		});

		const darkScroll = getActiveHostRuntime()!.scroll!;
		for (let top = 0; top <= 8; top++) {
			darkScroll.scrollTo(top, { disableFollow: true });
			const withRail = harness.screen();
			const geo = getRailGeometry();
			expect(geo).toBeDefined();

			await harness.submitInput("/outline");
			darkScroll.scrollTo(top, { disableFollow: true });
			const withoutRail = harness.screen();

			await harness.submitInput("/outline");
			darkScroll.scrollTo(top, { disableFollow: true });

			for (let r = headerRows + geo.upY; r <= headerRows + geo.downY; r++) {
				expect(withRail.cellAt(r, 44)?.bg).toEqual(withoutRail.cellAt(r, 44)?.bg);
				expect(withRail.cellAt(r, 45)?.bg).toEqual(withoutRail.cellAt(r, 45)?.bg);
				if (withRail.rowText(r).trimStart().startsWith("Heading")) {
					expect(withRail.cellAt(r, 20)?.underline).toBe(false);
				}
			}
		}
	});

	it("routes Skill Chip hover/click, Prompt Chip hover/click, and lower visible row clicks accurately inside Sticky Prompt during upward push displacement (pushOffset > 0)", async () => {
		const nowYear = new Date().getFullYear();
		const t1 = new Date(nowYear, 10, 25, 14, 20).getTime();
		const t2 = t1 + 60_000;
		const skillPrompt = [
			`<skill name="tdd" location="/workspace/.agents/skills/tdd/SKILL.md">`,
			"# TDD Push Test",
			"push-skill-sentinel: verify unshifted sticky coordinates",
			"</skill>",
			"",
			"First sticky skill line",
			"Second sticky skill line",
			"Third sticky skill line",
			"Fourth hidden skill line",
		].join("\n");
		const longReply = Array.from({ length: 28 }, (_, idx) => `push-reply-line-${idx + 1}`).join("\n");

		harness = await createInteractiveHarness({
			theme: "dark",
			width: 96,
			height: 24,
			initialEntries: [
				makeUserEntry("u1", null, skillPrompt, t1),
				makeAssistantEntry("a1", "u1", longReply, t1 + 1000),
			],
			responses: [
				fauxAssistantMessage(longReply),
				fauxAssistantMessage(longReply),
			],
		});

		await harness.typeText("Turn two header line");
		await harness.pressKey("\x1b[13;2u");
		await harness.typeText("Second line with ");
		await harness.paste("PASTE_SENTINEL_1\nPASTE_SENTINEL_2\nPASTE_SENTINEL_3\nPASTE_SENTINEL_4", true);
		await harness.pressKey("\x1b[13;2u");
		await harness.typeText("Third sticky card line");
		await harness.pressKey("\x1b[13;2u");
		await harness.typeText("Fourth hidden truncated line");
		await harness.pressKey("\r");
		await harness.waitForIdle();

		await harness.submitInput("Third turn pushing sticky upward");

		const scroll = getActiveHostRuntime()!.scroll!;
		const turn2Start = getMountedTurnStart(1);
		const turn3Start = getMountedTurnStart(2);
		expect(turn2Start).toBeGreaterThan(8);
		expect(turn3Start).toBeGreaterThan(turn2Start + 8);

		scroll.scrollTo(turn2Start - 5, { disableFollow: true });
		const skillPushScreen = harness.screen();
		const skillCol = skillPushScreen.rowText(3).indexOf("/tdd");
		expect(skillCol).toBeGreaterThan(2);

		await harness.mouseMove(skillCol + 1, 3);
		await harness.mouseClick(skillCol + 1, 3);
		expect(harness.screen().text()).toContain("push-skill-sentinel");
		await harness.sendInput("\x1b");
		expect(harness.screen().text()).not.toContain("push-skill-sentinel");

		scroll.scrollTo(turn3Start - 5, { disableFollow: true });
		const pastePush1Screen = harness.screen();
		const pasteCol = pastePush1Screen.rowText(4).indexOf("[📋 Pasted #1 · 4 lines]");
		expect(pasteCol).toBeGreaterThan(2);

		await harness.mouseMove(pasteCol + 2, 4);
		expect(harness.screen().text()).toContain("PASTE_SENTINEL_1");
		await harness.sendInput("\x1b");
		expect(harness.screen().text()).not.toContain("PASTE_SENTINEL_1");
		await harness.mouseClick(pasteCol + 2, 4);
		expect(harness.screen().text()).toContain("PASTE_SENTINEL_1");
		await harness.sendInput("\x1b");
		expect(harness.screen().text()).not.toContain("PASTE_SENTINEL_1");

		scroll.scrollTo(turn3Start - 4, { disableFollow: true });
		const pastePush2Screen = harness.screen();
		expect(pastePush2Screen.rowText(3)).toContain("[📋 Pasted #1 · 4 lines]");
		expect(pastePush2Screen.rowText(4)).toContain("Third sticky card line");
		expect(pastePush2Screen.text()).not.toContain("Fourth hidden truncated line");

		await harness.mouseClick(10, 4);
		expect(harness.screen().text()).toContain("Fourth hidden truncated line");

		await harness.dispose();
		harness = await createInteractiveHarness({
			theme: "dark",
			width: 96,
			height: 24,
			initialEntries: [
				makeUserEntry("u1", null, "Short first line\nShort second line", t1),
				makeAssistantEntry("a1", "u1", longReply, t1 + 1000),
				makeUserEntry("u2", "a1", "Second turn", t2),
				makeAssistantEntry("a2", "u2", longReply, t2 + 1000),
			],
		});

		const scroll2 = getActiveHostRuntime()!.scroll!;
		const turn1Start2 = getMountedTurnStart(0);
		const turn2Start2 = getMountedTurnStart(1);
		scroll2.scrollTo(turn2Start2 - 3, { disableFollow: true });
		const shortPushScreen = harness.screen();
		expect(shortPushScreen.rowText(3)).toContain("Short second line");
		await harness.mouseClick(10, 4);
		expect(scroll2.scrollTop).toBe(turn1Start2);
	});

	it("publishes typed Sticky Prompt geometry and manages config without dead showNavigation or /sticky nav", async () => {
		const t1 = new Date(2026, 3, 19, 12, 0).getTime();
		const t2 = t1 + 60_000;
		const longReply = buildLines("sticky-meta-reply", 24);
		harness = await createInteractiveHarness({
			theme: "dark",
			width: 96,
			height: 24,
			initialEntries: [
				makeUserEntry("u1", null, "First sticky metadata prompt\nLine 2\nLine 3\nLine 4", t1),
				makeAssistantEntry("a1", "u1", longReply, t1 + 1000),
				makeUserEntry("u2", "a1", "Second sticky metadata prompt", t2),
				makeAssistantEntry("a2", "u2", longReply, t2 + 1000),
			],
		});

		expect("showNavigation" in getStickyConfig()).toBe(false);
		updateStickyConfig({ mode: "always", showTimestamp: false });
		expect(getStickyConfig()).toEqual({ enabled: true, showTimestamp: false, mode: "always" });

		const runtime = getActiveHostRuntime()!;
		runtime.scroll!.scrollTo(0, { disableFollow: true });
		harness.flushFrame();

		const stickyAlways = getActiveViewportGeometry(runtime.tui)?.sticky;
		expect(stickyAlways).toMatchObject({
			mode: "always",
			pushOffset: 0,
			visibleHeight: stickyAlways?.fullHeight,
			activeTurn: { id: "u1", index: 0, start: 0 },
		});
		expect(stickyAlways!.activeTurn!.end).toBeGreaterThan(stickyAlways!.activeTurn!.start);
		expect(stickyAlways!.activeTurn!.height).toBe(
			stickyAlways!.activeTurn!.end - stickyAlways!.activeTurn!.start,
		);

		resetStickyConfig();
		expect(getStickyConfig()).toEqual({ enabled: true, showTimestamp: true, mode: "auto" });

		runtime.scroll!.scrollToEnd();
		await harness.submitInput("/sticky nav");
		expect(harness.screen().text()).toContain("/sticky [toggle | prev | next | expand | time | auto | always | status]");
	});

	it("publishes explicit Outline Rail frame bounds on ActiveViewportGeometry and manages settings via update/reset helpers", async () => {
		const t1 = new Date(2026, 3, 19, 13, 0).getTime();
		const t2 = t1 + 60_000;
		const t3 = t2 + 60_000;
		const longReply = buildLines("rail-meta-reply", 20);
		harness = await createInteractiveHarness({
			theme: "dark",
			width: 96,
			height: 24,
			initialEntries: [
				makeUserEntry("u1", null, "First rail turn", t1),
				makeAssistantEntry("a1", "u1", longReply, t1 + 1000),
				makeUserEntry("u2", "a1", "Second rail turn", t2),
				makeAssistantEntry("a2", "u2", longReply, t2 + 1000),
				makeUserEntry("u3", "a2", "Third rail turn", t3),
				makeAssistantEntry("a3", "u3", longReply, t3 + 1000),
			],
		});

		const runtime = getActiveHostRuntime()!;
		const railGeo = getActiveViewportGeometry(runtime.tui)?.rail;
		expect(railGeo).toBeDefined();
		expect(railGeo!.originY).toBe(3);
		expect(railGeo!.windowStart).toBe(0);
		expect(railGeo!.windowEnd).toBe(3);
		expect(railGeo!.ticksY).toBe(railGeo!.upY + 1);
		expect(railGeo!.downY).toBe(railGeo!.ticksY + 3);
		expect(railGeo!.rect).toEqual({
			x: 94,
			y: 3 + railGeo!.upY,
			width: 2,
			height: railGeo!.downY - railGeo!.upY + 1,
		});
		expect(railGeo!.active).toBe(2);
		expect(railGeo!.upTarget).toBeDefined();

		updateOutlineSettings({ enabled: false });
		expect(getOutlineSettings()).toEqual({ enabled: false });
		harness.flushFrame();
		expect(getActiveViewportGeometry(runtime.tui)?.rail).toBeUndefined();

		resetOutlineSettings();
		expect(getOutlineSettings()).toEqual({ enabled: true });
		harness.flushFrame();
		expect(getActiveViewportGeometry(runtime.tui)?.rail?.windowEnd).toBe(3);
	});

	it("toggles expansion of the reference Turn via Alt+S when auto mode suppresses the active Sticky Prompt", async () => {
		const t1 = new Date(2026, 3, 19, 14, 0).getTime();
		const t2 = t1 + 60_000;
		const fiveLinePrompt = [
			"Reference line one",
			"Reference line two",
			"Reference line three",
			"Reference line four hidden",
			"Reference line five hidden",
		].join("\n");
		const longReply = buildLines("alt-s-ref-reply", 24);
		harness = await createInteractiveHarness({
			theme: "dark",
			width: 96,
			height: 24,
			initialEntries: [
				makeUserEntry("u1", null, fiveLinePrompt, t1),
				makeAssistantEntry("a1", "u1", longReply, t1 + 1000),
				makeUserEntry("u2", "a1", "Second reference turn", t2),
				makeAssistantEntry("a2", "u2", longReply, t2 + 1000),
			],
		});

		const runtime = getActiveHostRuntime()!;
		const scroll = runtime.scroll!;
		scroll.scrollTo(0, { disableFollow: true });
		harness.flushFrame();
		expect(getActiveViewportGeometry(runtime.tui)?.sticky).toBeUndefined();

		await harness.pressKey("\x1bs");

		scroll.scrollTo(10, { disableFollow: true });
		harness.flushFrame();
		const expandedBand = Array.from({ length: 8 }, (_, r) =>
			harness!.screen().sliceText(3 + r, 0, 96),
		).join("\n");
		expect(expandedBand).toContain("Reference line four hidden");
		expect(expandedBand).toContain("Reference line five hidden");

		scroll.scrollTo(0, { disableFollow: true });
		harness.flushFrame();
		expect(getActiveViewportGeometry(runtime.tui)?.sticky).toBeUndefined();

		await harness.pressKey("\x1bs");

		scroll.scrollTo(10, { disableFollow: true });
		harness.flushFrame();
		const collapsedBand = Array.from({ length: 6 }, (_, r) =>
			harness!.screen().sliceText(3 + r, 0, 96),
		).join("\n");
		expect(collapsedBand).toContain("+2 lines (Alt+s)");
		expect(collapsedBand).not.toContain("Reference line five hidden");
	});

	it("immediately invalidates and re-renders the mounted Sticky Prompt slot when updateStickyConfig is called", async () => {
		const t1 = new Date(2026, 3, 19, 15, 25).getTime();
		const t2 = t1 + 60_000;
		const longReply = buildLines("sticky-update-reply", 24);
		harness = await createInteractiveHarness({
			theme: "dark",
			width: 96,
			height: 24,
			initialEntries: [
				makeUserEntry("u1", null, "Immediate sticky update prompt", t1),
				makeAssistantEntry("a1", "u1", longReply, t1 + 1000),
				makeUserEntry("u2", "a1", "Second sticky update prompt", t2),
				makeAssistantEntry("a2", "u2", longReply, t2 + 1000),
			],
		});

		const runtime = getActiveHostRuntime()!;
		runtime.scroll!.scrollTo(0, { disableFollow: true });
		harness.flushFrame();
		expect(getActiveViewportGeometry(runtime.tui)?.sticky).toBeUndefined();

		const renderSpy = vi.spyOn(runtime, "requestRender");
		updateStickyConfig({ mode: "always", showTimestamp: true });
		expect(renderSpy).toHaveBeenCalled();
		renderSpy.mockClear();
		harness.flushFrame();
		expect(getActiveViewportGeometry(runtime.tui)?.sticky?.mode).toBe("always");
		expect(harness.screen().rowText(4)).toContain("Immediate sticky update prompt");
		expect(harness.screen().rowText(4)).toContain("15:25");

		updateStickyConfig({ showTimestamp: false });
		expect(renderSpy).toHaveBeenCalled();
		renderSpy.mockClear();
		harness.flushFrame();
		expect(harness.screen().rowText(4)).toContain("Immediate sticky update prompt");
		expect(harness.screen().rowText(4)).not.toContain("15:25");

		updateStickyConfig({ enabled: false });
		expect(renderSpy).toHaveBeenCalled();
		renderSpy.mockRestore();
		harness.flushFrame();
		expect(getActiveViewportGeometry(runtime.tui)?.sticky).toBeUndefined();
	});

	it.each([false, "header"] as const)(
		"keeps Turn start rows and Sticky Prompt push/handoff aligned after suppressed headerContainer caches prior childLines (quietStartup=%s)",
		async (quietStartup) => {
			const t1 = new Date(2026, 3, 19, 10, 15).getTime();
			const t2 = new Date(2026, 3, 19, 10, 16).getTime();
			harness = await createInteractiveHarness({
				theme: "dark",
				width: 96,
				height: 24,
				settings: { quietStartup },
				initialEntries: [
					makeUserEntry("u1", null, "First prompt aligned after header suppression", t1),
					makeAssistantEntry("a1", "u1", buildLines("header-align-r1", 25), t1 + 1000),
					makeUserEntry("u2", "a1", "Second prompt aligned after header suppression", t2),
					makeAssistantEntry("a2", "u2", buildLines("header-align-r2", 25), t2 + 1000),
				],
			});

			const runtime = getActiveHostRuntime()!;
			const scroll = runtime.scroll!;
			await harness.resize(96, 7);
			harness.flushFrame();
			await harness.resize(96, 24);
			harness.flushFrame();

			const width = scroll.getContentWidth(96);
			const doc = scroll.children[0]!;
			const docLines = doc.render(width).map((line) => stripTerminalSequences(line));
			const metrics = collectStructuralUserMetrics(doc, width);

			const actualT1 =
				docLines.findIndex((line) =>
					line.includes("First prompt aligned after header suppression"),
				) - 1;
			const actualT2 =
				docLines.findIndex((line) =>
					line.includes("Second prompt aligned after header suppression"),
				) - 1;

			expect(metrics[0]?.start).toBe(actualT1);
			expect(metrics[1]?.start).toBe(actualT2);

			scroll.scrollTo(actualT2 - 3, { disableFollow: true });
			harness.flushFrame();
			const pushGeo = getActiveViewportGeometry(runtime.tui)?.sticky;
			expect(pushGeo?.activeTurn?.index).toBe(0);
			expect(pushGeo?.pushOffset).toBe(1);
			expect(pushGeo?.visibleHeight).toBe(2);

			scroll.scrollTo(actualT2 + 1, { disableFollow: true });
			harness.flushFrame();
			const nextGeo = getActiveViewportGeometry(runtime.tui)?.sticky;
			expect(nextGeo?.activeTurn?.index).toBe(1);
			expect(nextGeo?.pushOffset).toBe(0);
		},
	);

	it("pushes Sticky Prompt rigidly with full vpad=1 padding and a 1-row canvas gap without vertical compression", async () => {
		const t1 = new Date(2026, 3, 19, 10, 15).getTime();
		const t2 = new Date(2026, 3, 19, 10, 16).getTime();
		harness = await createInteractiveHarness({
			theme: "dark",
			width: 96,
			height: 24,
			initialEntries: [
				makeUserEntry("u1", null, "First card rigid push prompt", t1),
				makeAssistantEntry("a1", "u1", buildLines("rigid-push-r1", 25), t1 + 1000),
				makeUserEntry("u2", "a1", "Second card rigid push prompt", t2),
				makeAssistantEntry("a2", "u2", buildLines("rigid-push-r2", 25), t2 + 1000),
			],
		});

		const runtime = getActiveHostRuntime()!;
		const scroll = runtime.scroll!;
		const headerRows = 3;
		const turn2Start = getMountedTurnStart(1);

		/* dist = 4: full 3-row card [pad, text, pad] + 1-row canvas gap above Turn 2 */
		scroll.scrollTo(turn2Start - 4, { disableFollow: true });
		harness.flushFrame();
		const atDist4 = harness.screen();
		const cardBg = atDist4.cellAt(headerRows + 1, 10)?.bg;
		expect(atDist4.cellAt(headerRows + 0, 10)?.bg).toEqual(cardBg);
		expect(atDist4.cellAt(headerRows + 2, 10)?.bg).toEqual(cardBg);
		expect(atDist4.cellAt(headerRows + 3, 10)?.bg.kind).toBe("default");

		/* dist = 3: pushes up 1 row rigidly [text, full botPad] + 1-row canvas gap + Turn 2 (no ▲ on Turn 2) */
		scroll.scrollTo(turn2Start - 3, { disableFollow: true });
		harness.flushFrame();
		const atDist3 = harness.screen();
		expect(atDist3.rowText(headerRows + 0)).toContain("First card rigid push prompt");
		expect(atDist3.rowText(headerRows + 1).trim()).toBe("");
		expect(atDist3.cellAt(headerRows + 1, 10)?.bg).toEqual(cardBg);
		expect(atDist3.cellAt(headerRows + 2, 10)?.bg.kind).toBe("default");
		expect(atDist3.rowText(headerRows + 3)).not.toContain("▲");
		expect(atDist3.rowText(headerRows + 4)).toContain("Second card rigid push prompt");

		/* dist = 2: pushes up another row [full botPad] + 1-row canvas gap + Turn 2 */
		scroll.scrollTo(turn2Start - 2, { disableFollow: true });
		harness.flushFrame();
		const atDist2 = harness.screen();
		expect(atDist2.rowText(headerRows + 0).trim()).toBe("");
		expect(atDist2.cellAt(headerRows + 0, 10)?.bg).toEqual(cardBg);
		expect(atDist2.cellAt(headerRows + 1, 10)?.bg.kind).toBe("default");
		expect(atDist2.rowText(headerRows + 3)).toContain("Second card rigid push prompt");

		/* dist = 1: Sticky Prompt cleared cleanly off top */
		scroll.scrollTo(turn2Start - 1, { disableFollow: true });
		harness.flushFrame();
		expect(getActiveViewportGeometry(runtime.tui)?.sticky).toBeUndefined();

		/* dist = 0 -> dist = -1: transcript card and pinned Sticky Prompt share identical full vpad=1 height */
		scroll.scrollTo(turn2Start, { disableFollow: true });
		harness.flushFrame();
		const transcriptTopBg = harness.screen().cellAt(headerRows + 0, 10)?.bg;
		const transcriptBotBg = harness.screen().cellAt(headerRows + 2, 10)?.bg;
		expect(transcriptTopBg).toEqual(cardBg);
		expect(transcriptBotBg).toEqual(cardBg);

		scroll.scrollTo(turn2Start + 1, { disableFollow: true });
		harness.flushFrame();
		expect(harness.screen().cellAt(headerRows + 0, 10)?.bg).toEqual(cardBg);
		expect(harness.screen().cellAt(headerRows + 2, 10)?.bg).toEqual(cardBg);
	});
});
