import { homedir } from "node:os";
import { describe, expect, it } from "vitest";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
	formatTildeWorkspacePath,
	renderHeaderContextHoverBar,
} from "../src/features/chrome/header.ts";
import { getThemeSurfacePalette } from "../src/shared/ansi.ts";
import {
	cropKittyLineBelowSticky,
	extractActiveBgSgrAtColumn,
	stripInlineImageSequences,
} from "../src/shared/fullscreen-layout.ts";
import { computeOuterCanvasMargin, OUTER_CANVAS_MARGIN } from "../src/shared/host-margins.ts";
import { selectStickyTurn, type IndexedTurn } from "../src/shared/turn-viewport.ts";
import { loadPackageThemes } from "./harness/index.ts";

function makeIndexedTurn(
	index: number,
	start: number,
	height: number,
	mounted = true,
): IndexedTurn {
	const ordinal = index + 1;
	return {
		id: `u${ordinal}`,
		index,
		ordinal,
		title: `Turn ${ordinal}`,
		prompt: `Turn ${ordinal}`,
		reconstructedPrompt: `Turn ${ordinal}`,
		userBodyText: `Turn ${ordinal}`,
		skills: [],
		previewText: `Turn ${ordinal}`,
		formattedTime: `10:0${ordinal}`,
		start,
		end: start + height,
		height,
		mounted,
	};
}

describe("Viewport chrome pure geometry and line-compositing helpers", () => {
	it("pins Sticky Prompt in auto mode strictly once turn.start < scrollTop and handles empty/unmounted turns", () => {
		const turns = [
			makeIndexedTurn(0, 0, 3),
			makeIndexedTurn(1, 10, 3),
			makeIndexedTurn(2, 22, 3),
		];

		expect(selectStickyTurn(turns, 0, "auto")).toBeUndefined();
		expect(selectStickyTurn(turns, 1, "auto")?.id).toBe("u1");
		expect(selectStickyTurn(turns, 9, "auto")?.id).toBe("u1");
		expect(selectStickyTurn(turns, 10, "auto")?.id).toBe("u1");
		expect(selectStickyTurn(turns, 11, "auto")?.id).toBe("u2");
		expect(selectStickyTurn(turns, 22, "auto")?.id).toBe("u2");
		expect(selectStickyTurn(turns, 23, "auto")?.id).toBe("u3");
		expect(selectStickyTurn(turns, 0, "always")?.id).toBe("u1");

		expect(selectStickyTurn([], 5, "auto")).toBeUndefined();
		expect(selectStickyTurn([makeIndexedTurn(0, 0, 3, false)], 10, "always")).toBeUndefined();
	});

	it("extracts active background SGR at target columns across truecolor, 256-color, and plain rows", () => {
		const cardRow = "\x1b[48;2;27;35;50m  \x1b[38;2;220;229;242mPrompt row       \x1b[39m  \x1b[49m";
		expect(extractActiveBgSgrAtColumn(cardRow, 18)).toBe("\x1b[48;2;27;35;50m");
		expect(extractActiveBgSgrAtColumn(cardRow, 25)).toBe("");

		const paletteRow = "\x1b[48;5;236mcode card row\x1b[0m trailing";
		expect(extractActiveBgSgrAtColumn(paletteRow, 6)).toBe("\x1b[48;5;236m");
		expect(extractActiveBgSgrAtColumn(paletteRow, 16)).toBe("");

		const coloredPlainRow =
			"\x1b[38;2;224;175;104mHeading\x1b[39m \x1b[38;2;158;206;106mcode\x1b[39m \x1b[38;5;106mmuted\x1b[39m \x1b[58;2;45;102;107m\x1b[4mlink\x1b[24m\x1b[59m \x1b[38:2::36:41:47mtext\x1b[39m";
		expect(extractActiveBgSgrAtColumn(coloredPlainRow, 6)).toBe("");
		expect(extractActiveBgSgrAtColumn(coloredPlainRow, 11)).toBe("");
		expect(extractActiveBgSgrAtColumn(coloredPlainRow, 17)).toBe("");
		expect(extractActiveBgSgrAtColumn(coloredPlainRow, 22)).toBe("");
		expect(extractActiveBgSgrAtColumn(coloredPlainRow, 30)).toBe("");

		const codeBodyRow =
			"\x1b[48;2;27;32;41m\x1b[38;2;64;78;102m▎\x1b[39m \x1b[38;2;86;211;100m\"value\"\x1b[39m      \x1b[49m";
		expect(extractActiveBgSgrAtColumn(codeBodyRow, 12)).toBe("\x1b[48;2;27;32;41m");
		expect(extractActiveBgSgrAtColumn(codeBodyRow, 20)).toBe("");
	});

	it("strips Kitty and iTerm2 inline image sequences while preserving surrounding text", () => {
		const kittyLine = "prefix \x1b_Ga=p,i=42,c=80,r=6\x1b\\ suffix";
		expect(stripInlineImageSequences(kittyLine)).toBe("prefix  suffix");

		const itermLine = "left \x1b[3A\x1b]1337;File=inline=1;width=40:AAAA\x07 right";
		expect(stripInlineImageSequences(itermLine)).toBe("left  right");

		const multiRowKitty = "\x1b_Ga=T,f=100,i=12,c=40,y=18,h=90,r=5;AAAA\x1b\\";
		const cropped = cropKittyLineBelowSticky(multiRowKitty, 2, 10);
		expect(cropped).toBe("\x1b_Ga=T,f=100,i=12,c=40,y=54,h=54,r=3;AAAA\x1b\\");
		expect(cropKittyLineBelowSticky(multiRowKitty, 5, 10)).toBeUndefined();
	});

	it("computes symmetric outer canvas margins, tilde workspace paths, and fixed-width Header hover context bars without width shift", async () => {
		expect(OUTER_CANVAS_MARGIN).toBe(2);
		expect(computeOuterCanvasMargin(80)).toBe(2);
		expect(computeOuterCanvasMargin(40)).toBe(2);
		expect(computeOuterCanvasMargin(36)).toBe(2);
		expect(computeOuterCanvasMargin(23)).toBe(2);
		expect(computeOuterCanvasMargin(13)).toBe(2);
		expect(computeOuterCanvasMargin(12)).toBe(0);
		expect(computeOuterCanvasMargin(0)).toBe(0);

		const home = homedir();
		expect(formatTildeWorkspacePath(home)).toBe("~");
		expect(formatTildeWorkspacePath(`${home}/projects/pi-ui`)).toBe("~/projects/pi-ui");
		expect(formatTildeWorkspacePath("/tmp/non-home-path")).toBe("/tmp/non-home-path");

		const { dark, light } = await loadPackageThemes();
		for (const theme of [dark, light]) {
			const pal = getThemeSurfacePalette(theme);
			for (const pct of [0, 10.3, 25, 87.5, 100]) {
				for (const slotW of [11, 12, 14]) {
					const bar = renderHeaderContextHoverBar(
						pct,
						slotW,
						pal.accentBright,
						pal.codeHeaderBg,
						theme,
					);
					expect(visibleWidth(bar)).toBe(slotW);
				}
			}
		}
	});
});
