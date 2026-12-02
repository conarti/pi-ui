import type { Theme } from "@earendil-works/pi-coding-agent";
import { themeFgRgb } from "../../shared/ansi.ts";
import {
	chromePainter,
	completionPainter,
	contrastRamp,
	interpolateRgb,
	perPalette,
	PULSE_HIGH_BAND,
	PULSE_LOW_BAND,
	rgbThemePainter,
	themeColorRgb,
} from "../../shared/theme-contrast.ts";
import {
	indicatorGlyph,
	indicatorStrength,
	indicatorTone,
	RUNNING_INDICATOR_FRAME_COUNT,
	type RowStatus,
} from "./core.ts";

export { chromePainter, completionPainter };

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

function runningPulse(theme: Theme, glyph: string): readonly string[] {
	return perPalette(theme, `running-pulse:${glyph}`, () => {
		const pulse = contrastRamp(theme, PULSE_LOW_BAND, PULSE_HIGH_BAND);
		return Array.from({ length: RUNNING_INDICATOR_FRAME_COUNT }, (_, step) =>
			pulse
				? themeFgRgb(theme, interpolateRgb(pulse.from, pulse.to, indicatorStrength("running", step)), glyph)
				: theme.fg(indicatorTone("running", step), glyph),
		);
	});
}

export function paintIndicator(
	theme: Theme,
	status: RowStatus,
	frame: number,
	glyph = indicatorGlyph(status),
): string {
	if (status !== "running") return theme.fg(indicatorTone(status), glyph);
	const pulse = runningPulse(theme, glyph);
	return pulse[((frame % pulse.length) + pulse.length) % pulse.length]!;
}
