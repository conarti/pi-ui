import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	chromePainter,
	interpolateRgb,
	perPalette,
	rgbThemePainter,
	themeColorRgb,
} from "../../shared/theme-contrast.ts";

export { chromePainter };

export function nestedTitlePainter(theme: Theme): (text: string) => string {
	return perPalette(theme, "nested-title", () => {
		const title = themeColorRgb(theme, "toolTitle");
		return title
			? rgbThemePainter(theme, interpolateRgb(title, [0, 0, 0], 0.25))
			: (text: string) => theme.fg("toolTitle", text);
	});
}

export function nestedCountPainter(
	theme: Theme,
	color: "success" | "error" | "warning",
): (text: string) => string {
	return perPalette(theme, `nested-count:${color}`, () => {
		const rgb = themeColorRgb(theme, color);
		return rgb
			? rgbThemePainter(theme, interpolateRgb(rgb, [0, 0, 0], 0.2))
			: (text: string) => theme.fg(color, text);
	});
}
