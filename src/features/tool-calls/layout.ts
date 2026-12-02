import type { Theme } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import {
	Container,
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
	renderCodeDiff,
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
	renderCodeDiff,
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

class UnpaddedComponent implements Component {
	private source?: readonly string[];
	private width?: number;
	private lines: string[] = [];

	constructor(private readonly inner: Component) {}

	render(width: number): string[] {
		const source = this.inner.render(width + 1);
		if (source !== this.source || width !== this.width) {
			this.source = source;
			this.width = width;
			this.lines = outputPadLines(source, width, 0);
		}
		return this.lines;
	}

	invalidate(): void {
		this.inner.invalidate();
		this.source = undefined;
	}
}

export function withOutputPad(component: Component, outputPad?: number): Component {
	return outputPad === 0 ? new UnpaddedComponent(component) : component;
}

export class CachedContainer extends Container {
	private cachedWidth?: number;
	private cachedKey?: unknown;
	private cachedLines?: readonly string[];

	protected cacheKey(): unknown {
		return undefined;
	}

	private clearRenderCache(): void {
		this.cachedWidth = undefined;
		this.cachedKey = undefined;
		this.cachedLines = undefined;
	}

	override addChild(component: Component): void {
		super.addChild(component);
		this.clearRenderCache();
	}

	override removeChild(component: Component): void {
		super.removeChild(component);
		this.clearRenderCache();
	}

	override clear(): void {
		super.clear();
		this.clearRenderCache();
	}

	override render(width: number): string[] {
		const key = this.cacheKey();
		if (this.cachedWidth !== width || this.cachedKey !== key || !this.cachedLines) {
			this.cachedWidth = width;
			this.cachedKey = key;
			this.cachedLines = super.render(width);
		}
		return this.cachedLines as string[];
	}

	override invalidate(): void {
		super.invalidate();
		this.clearRenderCache();
	}
}

export class LiveCallContainer extends CachedContainer {
	private readonly titles = new Map<string, Component>();
	private indicator = "";
	private readonly titleLine: Component = {
		render: (width) => this.title().render(width),
		invalidate: () => this.titles.clear(),
	};

	constructor(
		private readonly paintIndicatorFn: () => string,
		private readonly renderTitle: (indicator: string) => Component,
	) {
		super();
		super.addChild(this.titleLine);
	}

	override clear(): void {
		super.clear();
		super.addChild(this.titleLine);
	}

	protected override cacheKey(): string {
		this.indicator = this.paintIndicatorFn();
		return this.indicator;
	}

	private title(): Component {
		let title = this.titles.get(this.indicator);
		if (!title) {
			title = this.renderTitle(this.indicator);
			this.titles.set(this.indicator, title);
		}
		return title;
	}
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

function wrapPrefixedLogicalLine(
	line: string,
	available: number,
	trimWrappedIndent: boolean,
): string[] {
	return wrapTextWithAnsi(line, available).map((rawRow, index) => {
		let row = rawRow;
		if (trimWrappedIndent && index > 0) {
			const spaces = stripTerminalSequences(row).match(/^ +/u)?.[0].length ?? 0;
			if (spaces) row = sliceByColumn(row, spaces, visibleWidth(row) - spaces, true);
		}
		return truncateToWidth(row, available, "");
	});
}

export function prefixedSentence(
	text: string,
	firstPrefix: string,
	continuationPrefix: string,
	trimWrappedIndent = false,
): Component {
	const prefixWidth = Math.max(visibleWidth(firstPrefix), visibleWidth(continuationPrefix));
	const lines = text.replace(/\t/g, "   ").split("\n");
	return new CachedComponent((width) => {
		const available = Math.max(1, width - prefixWidth);
		return lines
			.flatMap((line) => wrapPrefixedLogicalLine(line, available, trimWrappedIndent))
			.map((row, index) => `${index === 0 ? firstPrefix : continuationPrefix}${row}`);
	});
}

export interface ClassicRowsOptions {
	readonly lines: readonly string[];
	readonly firstPrefix: string;
	readonly continuationPrefix: string;
	readonly maxRows?: number;
	readonly more: (hidden: number) => string;
	readonly completion?: Component;
	readonly fromEnd?: boolean;
}

export function classicRows(options: ClassicRowsOptions): Component {
	const { lines, firstPrefix, continuationPrefix, maxRows, more, completion, fromEnd = false } = options;
	const prefixWidth = Math.max(visibleWidth(firstPrefix), visibleWidth(continuationPrefix));
	return new CachedComponent(
		(width) => {
			const available = Math.max(1, width - prefixWidth);
			const wrapWidth = maxRows === undefined ? available : Math.min(available, Math.max(width - 10, 10));
			let rows = lines.flatMap((line) => hardWrapTextWithAnsi(line, wrapWidth).map((row) => row.trimEnd()));
			const threshold = maxRows !== undefined ? maxRows + (fromEnd ? 0 : 1) : Infinity;
			const hidden = maxRows !== undefined && rows.length > threshold ? rows.length - maxRows : 0;
			if (hidden && maxRows !== undefined) rows = fromEnd ? rows.slice(-maxRows) : rows.slice(0, maxRows);
			const rendered = rows.map((row, index) => `${index === 0 ? firstPrefix : continuationPrefix}${row}`);
			if (completion) rendered.push(...completion.render(width));
			if (hidden) {
				const lead = rendered.length ? continuationPrefix : firstPrefix;
				rendered.push(lead + truncateToWidth(more(hidden), available, "…"));
			}
			return rendered;
		},
		() => completion?.invalidate(),
	);
}

export function hardWrapTextWithAnsi(text: string, width: number): string[] {
	const safeWidth = Math.max(1, width);
	const wrapped: string[] = [];
	for (const logicalLine of text.replace(/\t/g, "   ").split("\n")) {
		const lineWidth = visibleWidth(logicalLine);
		if (lineWidth === 0) {
			wrapped.push("");
			continue;
		}
		let offset = 0;
		while (offset < lineWidth) {
			if (offset > 0) {
				const remainder = sliceByColumn(logicalLine, offset, lineWidth - offset, true);
				const whitespace = stripTerminalSequences(remainder).match(/^\s+/u)?.[0] ?? "";
				offset += visibleWidth(whitespace);
				if (offset >= lineWidth) break;
			}
			wrapped.push(sliceByColumn(logicalLine, offset, safeWidth, true));
			offset += safeWidth;
		}
	}
	return wrapped;
}

export function renderToolCall(
	title: string,
	details: string | undefined,
	theme: Theme,
	continuationPrefix = paintChrome(theme, " │ "),
): Component {
	const text = details ? `${title} ${details}` : title;
	const firstPrefix = " ";
	const prefixWidth = visibleWidth(continuationPrefix);
	return new CachedComponent((width) => {
		const lines = hardWrapTextWithAnsi(text, width - prefixWidth);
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

export class WithinWidth implements Component {
	private source: readonly string[] | undefined;
	private width: number | undefined;
	private lines: readonly string[] = [];

	constructor(private readonly inner: Component) {}

	render(width: number): string[] {
		const lines = this.inner.render(width);
		if (lines !== this.source || width !== this.width) {
			this.source = lines;
			this.width = width;
			this.lines = lines.some((line) => visibleWidth(line) > width)
				? lines.map((line) =>
						visibleWidth(line) > width ? truncateToWidth(line, Math.max(1, width), "") : line,
					)
				: lines;
		}
		return this.lines as string[];
	}

	invalidate(): void {
		this.inner.invalidate?.();
		this.source = undefined;
	}
}

export function limitComponentLines(
	component: Component,
	maximumLines: number,
	theme: Theme,
	footer: (omitted: number) => string = (omitted) =>
		paintChrome(theme, " │ ") +
		theme.fg("toolOutput", `… ${omitted} more ${omitted === 1 ? "line" : "lines"}`),
): Component {
	return new CachedComponent(
		(width) => {
			const lines = component.render(width);
			if (lines.length <= maximumLines) return [...lines];
			return [
				...lines.slice(0, maximumLines),
				truncateToWidth(footer(lines.length - maximumLines), Math.max(1, width), "…"),
			];
		},
		() => component.invalidate?.(),
	);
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
