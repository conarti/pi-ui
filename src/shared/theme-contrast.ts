import type { ExtensionAPI, Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import * as tui from "@earendil-works/pi-tui";
import {
	isLightTheme,
	parseAnsiColorRgb,
	themeFgRgb,
	type RgbTuple,
} from "./ansi.ts";

export type ThinkingLevel = ReturnType<ExtensionAPI["getThinkingLevel"]>;

export interface ColorRamp {
	readonly from: RgbTuple;
	readonly to: RgbTuple;
}

export interface ContrastBand {
	readonly color: ThemeColor;
	readonly keepHue: number;
	readonly minimum: number;
	readonly maximum: number;
}

const BLACK: RgbTuple = [0, 0, 0];
const WHITE: RgbTuple = [255, 255, 255];

const CHROME_BAND: ContrastBand = { color: "dim", keepHue: 0.35, minimum: 0.22, maximum: 0.28 };
const COMPLETION_BAND: ContrastBand = { color: "dim", keepHue: 0.35, minimum: 0.26, maximum: 0.32 };
export const PULSE_LOW_BAND: ContrastBand = { color: "dim", keepHue: 0.4, minimum: 0.18, maximum: 0.3 };
export const PULSE_HIGH_BAND: ContrastBand = { color: "muted", keepHue: 0.4, minimum: 0.4, maximum: 0.6 };

const GLOW_REST_LIFT = 0.3;
const GLOW_CREST_LIFT = 0.72;
const GLOW_MIN_CONTRAST = 0.4;
const ACTIVITY_CREST_MIX = 0.3;
const ACTIVITY_UNLIT = 0.05;

const THINKING_LEVEL_COLOR: Readonly<Record<ThinkingLevel, ThemeColor>> = {
	off: "thinkingOff",
	minimal: "thinkingMinimal",
	low: "thinkingLow",
	medium: "thinkingMedium",
	high: "thinkingHigh",
	xhigh: "thinkingXhigh",
	max: "thinkingMax",
};

const PALETTE_TOKENS: readonly ThemeColor[] = [
	"text",
	"dim",
	"muted",
	"toolTitle",
	"success",
	"error",
	"warning",
	"toolDiffAdded",
	"toolDiffRemoved",
	"thinkingOff",
	"thinkingMinimal",
	"thinkingLow",
	"thinkingMedium",
	"thinkingHigh",
	"thinkingXhigh",
];

const escapePalettes = new Map<string, object>();
const derivedByPalette = new WeakMap<object, Map<string, unknown>>();

function isObjectRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function isRgbObject(value: unknown): value is { r: number; g: number; b: number } {
	if (!isObjectRecord(value)) return false;
	return typeof value.r === "number" && typeof value.g === "number" && typeof value.b === "number";
}

export function thinkingLevelColor(level: ThinkingLevel): ThemeColor {
	return THINKING_LEVEL_COLOR[level] ?? "thinkingMedium";
}

/**
 * Разрешает конкретный RGB-кортеж токена темы как на хосте Pi 0.99+ (`theme.colors`),
 * так и через ANSI-последовательность (`parseAnsiColorRgb`).
 */
export function themeColorRgb(theme: Theme, color: ThemeColor): RgbTuple | undefined {
	const colors = Reflect.get(theme, "colors");
	const colorToRgb = Reflect.get(tui, "colorToRgb");
	if (isObjectRecord(colors) && typeof colorToRgb === "function") {
		const concrete = colors[color];
		if (!isObjectRecord(concrete)) return undefined;
		const resolved: unknown = colorToRgb(concrete);
		if (!isRgbObject(resolved)) return undefined;
		return [Math.round(resolved.r), Math.round(resolved.g), Math.round(resolved.b)];
	}
	try {
		return parseAnsiColorRgb(theme.getFgAnsi(color));
	} catch {
		return undefined;
	}
}

/**
 * Возвращает стабильный ключ-объект текущей палитры темы, сбрасывающийся при `/theme`.
 */
export function paletteOf(theme: Theme): object {
	const colors = Reflect.get(theme, "colors");
	if (isObjectRecord(colors)) return colors;
	const fgColors = Reflect.get(theme, "fgColors");
	if (fgColors instanceof Map) return fgColors;
	let key = theme.getColorMode?.() ?? "";
	for (const token of PALETTE_TOKENS) {
		try {
			key += theme.getFgAnsi(token);
		} catch {
			key += "?";
		}
	}
	let palette = escapePalettes.get(key);
	if (!palette) {
		palette = {};
		escapePalettes.set(key, palette);
	}
	return palette;
}

export function perPalette<T>(theme: Theme, key: string, derive: () => T): T {
	const palette = paletteOf(theme);
	let cache = derivedByPalette.get(palette);
	if (!cache) {
		cache = new Map();
		derivedByPalette.set(palette, cache);
	}
	if (!cache.has(key)) cache.set(key, derive());
	return cache.get(key) as T;
}

export function interpolateRgb(from: RgbTuple, to: RgbTuple, amount: number): RgbTuple {
	const bounded = Math.max(0, Math.min(1, amount));
	const mix = (start: number, end: number) => Math.round(start + (end - start) * bounded);
	return [mix(from[0], to[0]), mix(from[1], to[1]), mix(from[2], to[2])];
}

function luminanceRgb(rgb: RgbTuple): number {
	return rgb[0] * 0.299 + rgb[1] * 0.587 + rgb[2] * 0.114;
}

function isDarkTheme(theme: Theme): boolean {
	return !isLightTheme(theme);
}

export function neutralizeRgb(rgb: RgbTuple, keepHue: number): RgbTuple {
	const gray = Math.round(luminanceRgb(rgb));
	return interpolateRgb([gray, gray, gray], rgb, keepHue);
}

function atBrightness(rgb: RgbTuple, target: number): RgbTuple {
	const brightness = luminanceRgb(rgb);
	if (brightness <= 0) return interpolateRgb(BLACK, WHITE, target / 255);
	const headroom = 255 / Math.max(rgb[0], rgb[1], rgb[2], 1);
	const scale = Math.min(target / brightness, headroom);
	const sr = rgb[0] * scale;
	const sg = rgb[1] * scale;
	const sb = rgb[2] * scale;
	const reached = sr * 0.299 + sg * 0.587 + sb * 0.114;
	const rounded: RgbTuple = [Math.round(sr), Math.round(sg), Math.round(sb)];
	return reached >= target - 0.5
		? rounded
		: interpolateRgb(rounded, WHITE, (target - reached) / (255 - reached));
}

function contrastLevel(dark: boolean, rgb: RgbTuple): number {
	const brightness = luminanceRgb(rgb) / 255;
	return dark ? brightness : 1 - brightness;
}

function atContrast(dark: boolean, rgb: RgbTuple, level: number): RgbTuple {
	return atBrightness(rgb, (dark ? level : 1 - level) * 255);
}

export function liftContrast(theme: Theme, rgb: RgbTuple, amount: number): RgbTuple {
	const dark = isDarkTheme(theme);
	const level = contrastLevel(dark, rgb);
	return atContrast(dark, rgb, level + (1 - level) * amount);
}

export function withContrast(theme: Theme, rgb: RgbTuple, minimum: number, maximum: number): RgbTuple {
	const dark = isDarkTheme(theme);
	const level = contrastLevel(dark, rgb);
	const target = Math.min(maximum, Math.max(minimum, level));
	return target === level ? rgb : atContrast(dark, rgb, target);
}

export function diffTintRgb(theme: Theme, color: ThemeColor, amount = 0.17): RgbTuple | undefined {
	const rgb = themeColorRgb(theme, color);
	return rgb && interpolateRgb(isDarkTheme(theme) ? BLACK : WHITE, rgb, amount);
}

export function bandedRgb(theme: Theme, band: ContrastBand): RgbTuple | undefined {
	const rgb = themeColorRgb(theme, band.color);
	if (!rgb) return undefined;
	return withContrast(theme, neutralizeRgb(rgb, band.keepHue), band.minimum, band.maximum);
}

export function contrastRamp(theme: Theme, low: ContrastBand, high: ContrastBand): ColorRamp | undefined {
	const from = bandedRgb(theme, low);
	const to = bandedRgb(theme, high);
	return from && to ? { from, to } : undefined;
}

export function rgbThemePainter(theme: Theme, rgb: RgbTuple): (text: string) => string {
	const sample = themeFgRgb(theme, rgb, "\0");
	const splitAt = sample.indexOf("\0");
	const open = sample.slice(0, splitAt);
	const close = sample.slice(splitAt + 1);
	return (text: string) => `${open}${text}${close}`;
}

export function chromePainter(theme: Theme): (text: string) => string {
	return perPalette(theme, "chrome", () => {
		const chrome = bandedRgb(theme, CHROME_BAND);
		return chrome ? rgbThemePainter(theme, chrome) : (text: string) => theme.fg("dim", text);
	});
}

export function completionPainter(theme: Theme): (text: string) => string {
	return perPalette(theme, "completion-metadata", () => {
		const color = bandedRgb(theme, COMPLETION_BAND);
		return color ? rgbThemePainter(theme, color) : (text: string) => theme.fg("dim", text);
	});
}

export function paintChrome(theme: Theme, text: string): string {
	return chromePainter(theme)(text);
}

export function progressGlow(theme: Theme, level: ThinkingLevel): ColorRamp | undefined {
	return perPalette(theme, `progress:${level}`, () => {
		const raw = themeColorRgb(theme, thinkingLevelColor(level));
		if (!raw) return undefined;
		const lifted = liftContrast(theme, raw, GLOW_REST_LIFT);
		const from = withContrast(theme, lifted, GLOW_MIN_CONTRAST, 1);
		return { from, to: liftContrast(theme, from, GLOW_CREST_LIFT) };
	});
}

export function activityGlow(theme: Theme, level: ThinkingLevel): ColorRamp | undefined {
	return perPalette(theme, `activity:${level}`, () => {
		const glow = progressGlow(theme, level);
		if (!glow) return undefined;
		const lit = interpolateRgb(glow.from, glow.to, ACTIVITY_CREST_MIX);
		return { from: withContrast(theme, lit, ACTIVITY_UNLIT, ACTIVITY_UNLIT), to: lit };
	});
}
