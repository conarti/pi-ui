import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	renderPureComposerBottomBorder,
	renderPureComposerTopBorder,
	resolvePureComposerBorderRgb,
} from "../src/features/chrome/composer-frame.ts";
import {
	restoreSubmittedPromptToDraft,
	sanitizePromptDraftOrHistoryText,
} from "../src/features/prompt-chips/index.ts";
import { PromptChipRegistry } from "../src/features/prompt-chips/registry.ts";
import { getThemeSurfacePalette } from "../src/shared/ansi.ts";
import {
	type ComposerEditorPort,
	listAllComposerHooks,
	registerComposerHooks,
	registerFeatureComposerHooks,
	resolveComposerEmptyPlaceholder,
} from "../src/shared/composer-port.ts";
import {
	clampAnchoredPopupRect,
	createFramedHoverPopupComponent,
	hasMarkdownFormatting,
	isPointInAnchoredHoverBridge,
	renderPopupMarkdownLines,
} from "../src/shared/hover-popup.ts";
import { loadPackageThemes } from "./harness/index.ts";

describe("prompt-chips draft sanitization and restoration", () => {
	it("strips <skill> XML blocks and optionally rewrites [Image #N] markers", () => {
		const raw = [
			'<skill name="tdd" location="/repo/.agents/skills/tdd/SKILL.md">',
			"Follow red-green-refactor.",
			"</skill>",
			"",
			"Check [Image #2] please",
		].join("\n");

		const plain = sanitizePromptDraftOrHistoryText(raw, { cwd: "/repo" });
		expect(plain).toContain("/skill:tdd");
		expect(plain).toContain("Check [Image #2] please");
		expect(plain).not.toContain("<skill");

		const withImages = sanitizePromptDraftOrHistoryText(raw, {
			cwd: "/repo",
			rewriteImageMarkers: true,
		});
		expect(withImages).toContain("[🖼 Image #2]");
		expect(withImages).not.toContain("<skill");
	});

	it("restores <skill>, Paste, and Quote chips back into draft tokens", () => {
		const registry = new PromptChipRegistry();
		const paste = registry.registerPaste("const a = 1;\nconst b = 2;\nconst c = 3;\nconst d = 4;");
		const quote = registry.registerQuote("Important assistant excerpt", "assistant");

		const expanded = registry.expandDraftForSubmit(`Review ${paste.token} and ${quote.token}`);
		const submitted = [
			'<skill name="review" location="/repo/.agents/skills/review/SKILL.md">',
			"Review instructions",
			"</skill>",
			"",
			expanded.text,
		].join("\n");

		const restored = restoreSubmittedPromptToDraft({
			text: submitted,
			cwd: "/repo",
			registry,
		});

		expect(restored).toContain("/skill:review");
		expect(restored).toContain("[📋 Pasted");
		expect(restored).toContain("[❝ Quote");
		expect(restored).not.toContain("<skill");
	});
});

describe("anchored-popup geometry and hover bridge", () => {
	it("places popup above trigger when space permits and clamps horizontally", () => {
		const rect = clampAnchoredPopupRect({
			anchorCol: 95,
			rowAbove: 20,
			rowBelow: 22,
			width: 30,
			height: 6,
			termCols: 100,
			termRows: 40,
		});
		expect(rect).toEqual({ col: 69, row: 14, width: 30, height: 6 });
	});

	it("flips popup below trigger when insufficient space above", () => {
		const rect = clampAnchoredPopupRect({
			anchorCol: 5,
			rowAbove: 3,
			rowBelow: 5,
			width: 24,
			height: 6,
			termCols: 80,
			termRows: 30,
		});
		expect(rect).toEqual({ col: 5, row: 5, width: 24, height: 6 });
	});

	it("treats popup interior and pre-entry vertical bridge corridor as inside", () => {
		const popupRect = { col: 10, row: 4, width: 20, height: 5 };
		const triggerBounds = { xStart: 12, xEnd: 18, y: 11 };

		expect(
			isPointInAnchoredHoverBridge({
				screenX: 15,
				screenY: 6,
				popupRect,
				enteredPopup: false,
				triggerBounds,
			}),
		).toBe(true);

		expect(
			isPointInAnchoredHoverBridge({
				screenX: 14,
				screenY: 9,
				popupRect,
				enteredPopup: false,
				triggerBounds,
			}),
		).toBe(true);

		expect(
			isPointInAnchoredHoverBridge({
				screenX: 14,
				screenY: 9,
				popupRect,
				enteredPopup: true,
				triggerBounds,
			}),
		).toBe(false);
	});

	it("supports preferBelow placement and trigger-row corridor inclusion", () => {
		const rect = clampAnchoredPopupRect({
			anchorCol: 10,
			rowAbove: 8,
			rowBelow: 10,
			width: 24,
			height: 6,
			termCols: 80,
			termRows: 30,
			preferBelow: true,
			minCol: 2,
			rightMargin: 2,
			minRow: 1,
		});
		expect(rect).toEqual({ col: 10, row: 10, width: 24, height: 6 });

		const flippedAbove = clampAnchoredPopupRect({
			anchorCol: 10,
			rowAbove: 26,
			rowBelow: 28,
			width: 24,
			height: 6,
			termCols: 80,
			termRows: 30,
			preferBelow: true,
			minCol: 2,
			rightMargin: 2,
			minRow: 1,
		});
		expect(flippedAbove).toEqual({ col: 10, row: 20, width: 24, height: 6 });

		expect(
			isPointInAnchoredHoverBridge({
				screenX: 14,
				screenY: 11,
				popupRect: { col: 10, row: 13, width: 20, height: 5 },
				enteredPopup: false,
				triggerBounds: { xStart: 12, xEnd: 18, y: 11 },
				includeTriggerRow: true,
			}),
		).toBe(true);
	});
});

describe("unified hover-popup markdown and framed card renderer", () => {
	it("detects markdown formatting and renders frontmatter-stripped and quote-rail lines", async () => {
		const { dark } = await loadPackageThemes();
		expect(hasMarkdownFormatting("plain log line\nsecond line")).toBe(false);
		expect(hasMarkdownFormatting("# Heading\n- item")).toBe(true);
		expect(hasMarkdownFormatting("| a | b |\n| - | - |\n| 1 | 2 |")).toBe(true);

		const stripped = renderPopupMarkdownLines(
			"---\nname: demo\n---\n# Title\n\nBody text",
			40,
			dark,
			{ stripYamlFrontmatter: true },
		).map((line) => stripTerminalSequences(line).trim());
		expect(stripped.join("\n")).toContain("Title");
		expect(stripped.join("\n")).toContain("Body text");
		expect(stripped.join("\n")).not.toContain("name: demo");

		const quoted = renderPopupMarkdownLines("**Bold** line", 40, dark, { quoteRail: true });
		expect(quoted.every((line) => stripTerminalSequences(line).startsWith("│"))).toBe(true);
	});

	it("renders theme-native palette colors, [×] close hit-testing, and contained wheel scrolling in dark and light themes", async () => {
		const { dark, light } = await loadPackageThemes();
		for (const theme of [dark, light]) {
			const palette = getThemeSurfacePalette(theme);
			const onDismiss = vi.fn();
			const onRemove = vi.fn();
			const rows = Array.from({ length: 8 }, (_, idx) => ({
				text: `row-${idx + 1}`,
			}));
			const card = createFramedHoverPopupComponent({
				getTheme: () => theme,
				onDismiss,
				buildSpec: () => ({
					title: "Paste #1",
					showCloseButton: true,
					rows,
					maxVisibleContentRows: 3,
					formatScrollStatus: (offset, remaining) => `off:${offset} rem:${remaining}`,
					actions: [{ id: "remove", label: "[Remove]", tone: "danger", onClick: onRemove }],
				}),
			});

			const rendered = card.render(42);
			expect(rendered.length).toBe(7);
			expect(rendered.every((line) => visibleWidth(line) === 42)).toBe(true);

			const topAnsi = rendered[0]!;
			const expectedBorder = `\x1b[38;2;${palette.borderSubtle.join(";")}m`;
			const expectedTitleRgb = palette.isLight ? palette.accent : palette.accentBright;
			const expectedTitle = `\x1b[38;2;${expectedTitleRgb.join(";")}m`;
			const expectedBg = `\x1b[48;2;${palette.popupSurfaceBg.join(";")}m`;
			const expectedDanger = `\x1b[38;2;${palette.danger.join(";")}m`;
			expect(topAnsi).toContain(expectedBorder);
			expect(topAnsi).toContain(expectedTitle);
			expect(topAnsi).toContain(expectedBg);
			expect(rendered[5]).toContain(expectedDanger);

			const wheelDown = card.handleMouse?.({
				type: "wheel",
				wheelDelta: 2,
				x: 5,
				y: 2,
				screenX: 5,
				screenY: 2,
				width: 42,
				height: rendered.length,
				button: "none",
				shift: false,
				ctrl: false,
				alt: false,
			});
			expect(wheelDown).toEqual({ handled: true, render: true });
			expect(stripTerminalSequences(card.render(42)[1]!)).toContain("row-3");

			const closeCol = stripTerminalSequences(rendered[0]!).indexOf("[×]");
			expect(closeCol).toBeGreaterThan(0);
			card.handleMouse?.({
				type: "click",
				x: closeCol + 1,
				y: 0,
				screenX: closeCol + 1,
				screenY: 0,
				width: 42,
				height: rendered.length,
				button: "left",
				shift: false,
				ctrl: false,
				alt: false,
			});
			expect(onDismiss).toHaveBeenCalledOnce();
		}
	});
});

describe("pure composer frame rendering", () => {
	it("resolves border RGB across modes, streaming, and light/dark themes", () => {
		expect(resolvePureComposerBorderRgb("plan", false, false)).toEqual([196, 160, 92]);
		expect(resolvePureComposerBorderRgb("plan", false, true)).toEqual([180, 83, 9]);
		expect(resolvePureComposerBorderRgb("auto", false, false)).toEqual([100, 178, 240]);
		expect(resolvePureComposerBorderRgb("normal", true, false)).toEqual([97, 175, 239]);
		expect(resolvePureComposerBorderRgb("normal", false, true)).toEqual([148, 163, 184]);
	});

	it("renders top and bottom borders with exact width and interactive hit boxes", async () => {
		const { dark } = await loadPackageThemes();
		const onScrollUp = vi.fn();
		const onPillClick = vi.fn();
		const top = renderPureComposerTopBorder({
			boxWidth: 60,
			outerPad: 2,
			theme: dark,
			paintBorder: (s) => s,
			hoveredBadge: null,
			pills: [{ id: "mode", str: " Plan ", onClick: onPillClick }],
			scrollOffset: 3,
			visibleRows: 5,
			onScrollUp,
		});

		expect(visibleWidth(top.line)).toBe(64);
		const modeHit = top.hits.find((h) => h.id === "mode");
		const upHit = top.hits.find((h) => h.id === "scroll-up");
		expect(modeHit).toBeDefined();
		expect(upHit).toBeDefined();
		modeHit?.onClick();
		upHit?.onClick();
		expect(onPillClick).toHaveBeenCalledOnce();
		expect(onScrollUp).toHaveBeenCalledWith(-4);

		const onScrollDown = vi.fn();
		const onZoneClick = vi.fn();
		const bottom = renderPureComposerBottomBorder({
			boxWidth: 60,
			outerPad: 2,
			hiddenBelow: 2,
			bottomRowY: 7,
			visibleRows: 5,
			theme: dark,
			paintBorder: (s) => s,
			hoveredBadge: null,
			zones: [{ id: "model", text: "sonnet", onClick: onZoneClick }],
			onScrollDown,
		});

		expect(visibleWidth(bottom.line)).toBe(64);
		const modelHit = bottom.hits.find((h) => h.id === "model");
		const downHit = bottom.hits.find((h) => h.id === "scroll-down");
		expect(modelHit?.y).toBe(7);
		expect(downHit?.y).toBe(7);
		modelHit?.onClick();
		downHit?.onClick();
		expect(onZoneClick).toHaveBeenCalledOnce();
		expect(onScrollDown).toHaveBeenCalledWith(4);
	});
});

describe("unified composer-port hook dispatch", () => {
	const TEST_FEATURE_A = "test-deepened-feature-a";
	const TEST_FEATURE_B = "test-deepened-feature-b";

	afterEach(() => {
		registerComposerHooks(undefined);
		registerFeatureComposerHooks(TEST_FEATURE_A, undefined);
		registerFeatureComposerHooks(TEST_FEATURE_B, undefined);
	});

	it("orders primary hooks before feature hooks and resolves first non-empty placeholder", () => {
		const primaryHook = {
			getEmptyPlaceholder: () => undefined,
		};
		const featureA = {
			getEmptyPlaceholder: () => "Suggestion from A",
		};
		const featureB = {
			getEmptyPlaceholder: () => "Suggestion from B",
		};

		registerFeatureComposerHooks(TEST_FEATURE_A, featureA);
		registerComposerHooks(primaryHook);
		registerFeatureComposerHooks(TEST_FEATURE_B, featureB);

		const hooks = listAllComposerHooks();
		expect(hooks[0]).toBe(primaryHook);
		expect(hooks).toContain(featureA);
		expect(hooks).toContain(featureB);

		const placeholder = resolveComposerEmptyPlaceholder({} as ComposerEditorPort);
		expect(placeholder).toBe("Suggestion from A");
	});
});
