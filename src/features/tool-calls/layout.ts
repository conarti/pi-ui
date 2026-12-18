import type { Theme } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import {
	sliceByColumn,
	stripTerminalSequences,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { paintChrome } from "../../shared/theme-contrast.ts";
import {
	CachedComponent,
	parseCodeDiff,
	renderCodeView,
	renderTailDiff,
	trimDiffContext,
	type CodeDiffLine,
} from "./code-diff.ts";
import { normalizeLineEndings } from "./core.ts";
import type { ToolArgs } from "./types.ts";

export {
	CachedComponent,
	parseCodeDiff,
	renderCodeView,
	renderTailDiff,
	trimDiffContext,
	type CodeDiffLine,
};

export function outputPadLines(
	lines: readonly string[],
	width: number,
	outputPad?: number,
): string[] {
	if (outputPad !== 0) return [...lines];
	return lines.map((line) =>
		stripTerminalSequences(line).startsWith(" ")
			? sliceByColumn(line, 1, Math.max(0, width), true)
			: truncateToWidth(line, Math.max(0, width), "…"),
	);
}

export function prefixedText(
	text: string,
	firstPrefix: string,
	continuationPrefix = firstPrefix,
): Component {
	const prefixWidth = Math.max(visibleWidth(firstPrefix), visibleWidth(continuationPrefix));
	const normalized = text.replace(/\t/g, "   ");
	return new CachedComponent((width) => {
		const lines = wrapTextWithAnsi(normalized, Math.max(1, width - prefixWidth));
		return lines.map((line, index) => `${index === 0 ? firstPrefix : continuationPrefix}${line}`);
	});
}

export function styleMultiline(text: string, style: (line: string) => string): string {
	return normalizeLineEndings(text).split("\n").map(style).join("\n");
}

export function renderOutput(
	output: string,
	theme: Theme,
	isError: boolean,
	rail = paintChrome(theme, " │ "),
): Component | undefined {
	const normalized = normalizeLineEndings(output).trimEnd();
	if (!normalized) return undefined;
	const color = isError ? "error" : "toolOutput";
	const styled = normalized.split("\n").map((line) => theme.fg(color, line)).join("\n");
	return prefixedText(styled, rail);
}

export function railComponent(
	component: Component,
	theme: Theme,
	rail = paintChrome(theme, " │ "),
): Component {
	const railWidth = visibleWidth(rail);
	return new CachedComponent(
		(width) => component.render(Math.max(1, width - railWidth)).map((line) => rail + line),
		() => component.invalidate?.(),
	);
}

export function renderArguments(
	args: ToolArgs,
	theme: Theme,
	rail = paintChrome(theme, " │ "),
): Component {
	const json = JSON.stringify(args, null, 2) ?? "{}";
	const styled = styleMultiline(json, (line) => theme.fg("toolOutput", line));
	return prefixedText(styled, rail);
}
