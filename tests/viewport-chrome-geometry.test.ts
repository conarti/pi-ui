import { homedir } from "node:os";
import { describe, expect, it } from "vitest";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
	formatTildeWorkspacePath,
	renderHeaderContextHoverBar,
} from "../src/features/chrome/header.ts";
import { getThemeSurfacePalette } from "../src/shared/ansi.ts";
import { computeOuterCanvasMargin, OUTER_CANVAS_MARGIN } from "../src/shared/host-margins.ts";
import { loadPackageThemes } from "./harness/index.ts";

describe("Viewport chrome pure geometry helpers", () => {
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
