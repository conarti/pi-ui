import type { AgentToolResult, Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, type Component } from "@earendil-works/pi-tui";
import { normalizeLineEndings } from "./core.ts";
import {
	countEditChanges,
	formatImageResultSummary,
	formatResultLineSummary,
	getEditDiff,
	getEditPatch,
	hasImageContent,
	isReadTextResult,
	parseShellFailureTrailer,
	pathOf,
	readStartLine,
	splitReadFooter,
	summarizeCustomArguments,
	summarizeFailure,
} from "./invocation.ts";
import {
	CachedContainer,
	LiveCallContainer,
	WithinWidth,
	classicRows,
	limitComponentLines,
	prefixedSentence,
	railComponent,
	renderArguments,
	renderCodeDiff,
	renderCodeView,
	renderOutput,
	renderToolCall,
	styleMultiline,
} from "./layout.ts";
import { chromePainter } from "./palette.ts";
import type { ToolArgs } from "./types.ts";

export const CLASSIC_OUTPUT_ROWS = 3;
export const CLASSIC_RUNNING_OUTPUT_ROWS = 4;
export const CLASSIC_WRITE_ROWS = 10;
export const CLASSIC_DIFF_CONTEXT_LINES = 3;
export const CLASSIC_RESULT_PREFIX = "   ⎿  ";
export const CLASSIC_INDENT = "      ";
export const CLASSIC_TITLE_INDENT = "   ";
export const CLASSIC_COMMAND_LINES = 2;
export const CLASSIC_COMMAND_CHARS = 160;

const LABELS: Readonly<Record<string, string>> = {
	read: "Read",
	grep: "Search",
	find: "Search",
	ls: "List",
	bash: "Bash",
	powershell: "PowerShell",
	edit: "Update",
	write: "Write",
};

const TOOL_NAMES = new Set(Object.keys(LABELS));

export function classicLabel(name: string): string {
	return LABELS[name] ?? name;
}

function oneLine(text: string): string {
	const lines = normalizeLineEndings(stripTerminalSequences(text))
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
	if (lines.length === 0) return "";
	return lines.length > 1 ? `${lines[0]} …` : lines[0]!;
}

function commandOf(args: ToolArgs): string {
	return typeof args.command === "string" ? args.command : "";
}

export function classicCommand(command: string, expanded: boolean): string {
	const text = normalizeLineEndings(stripTerminalSequences(command)).trim();
	if (expanded) return text;
	const lines = text.split("\n");
	let shown =
		lines.length > CLASSIC_COMMAND_LINES ? lines.slice(0, CLASSIC_COMMAND_LINES).join("\n") : text;
	if (shown.length > CLASSIC_COMMAND_CHARS) shown = shown.slice(0, CLASSIC_COMMAND_CHARS);
	return shown === text ? text : `${shown.trim()}…`;
}

function formatReadExpandedArgument(path: string, args: ToolArgs): string {
	const validLine = (value: unknown): value is number =>
		typeof value === "number" && Number.isSafeInteger(value) && value > 0;
	if ((args.offset != null && !validLine(args.offset)) || (args.limit != null && !validLine(args.limit))) {
		return path;
	}
	const start = validLine(args.offset) ? args.offset : 1;
	if (validLine(args.limit)) return `${path} · lines ${start}-${start + args.limit - 1}`;
	if (validLine(args.offset)) return `${path} · from line ${start}`;
	return path;
}

function formatValue(value: unknown): string | undefined {
	if (typeof value === "string") return JSON.stringify(oneLine(value));
	if (typeof value === "number" || typeof value === "boolean") return String(value);
	if (Array.isArray(value) && value.every((item) => typeof item !== "object" || item === null)) {
		return `[${value.map((item) => formatValue(item) ?? "null").join(", ")}]`;
	}
	return undefined;
}

export function formatArguments(args: ToolArgs): string {
	const parts: string[] = [];
	for (const [key, value] of Object.entries(args)) {
		const formatted = formatValue(value);
		if (formatted !== undefined) parts.push(`${key}: ${formatted}`);
	}
	return parts.length > 0 ? parts.join(", ") : summarizeCustomArguments(args);
}

export function classicArgument(name: string, args: ToolArgs, expanded = false): string {
	const path = pathOf(args);
	if (name === "bash" || name === "powershell") return classicCommand(commandOf(args), expanded);
	if (name === "grep" || name === "find") {
		const pattern = typeof args.pattern === "string" ? oneLine(args.pattern) : "";
		if (!pattern) return "";
		return path ? `pattern: "${pattern}", path: "${path}"` : `pattern: "${pattern}"`;
	}
	if (name === "ls") return path || ".";
	if (name === "read" && expanded) return formatReadExpandedArgument(path, args);
	if (name === "read" || name === "edit" || name === "write") return path;
	return formatArguments(args);
}

export function classicTitle(
	name: string,
	args: ToolArgs,
	expanded = false,
): { label: string; argument: string } {
	return { label: classicLabel(name), argument: classicArgument(name, args, expanded) };
}

export function lookHint(name: string, args: ToolArgs): string {
	if (name === "grep" || name === "find") {
		const pattern = typeof args.pattern === "string" ? oneLine(args.pattern) : "";
		return pattern ? `"${pattern}"` : "";
	}
	if (name === "bash" || name === "powershell") {
		const command = oneLine(commandOf(args));
		return command ? `$ ${command}` : "";
	}
	return name === "ls" ? pathOf(args) || "." : pathOf(args);
}

function plural(count: number, singular: string): string {
	return count === 1 ? singular : `${singular}s`;
}

function countOf(summary: string | undefined): number {
	return Number.parseInt(summary ?? "0", 10) || 0;
}

export function classicOutcome(
	name: string,
	args: ToolArgs,
	result: AgentToolResult<unknown>,
	output: string,
	bold: (text: string) => string = (text) => text,
): string | undefined {
	const lines = countOf(formatResultLineSummary(name, args, result, output));
	const count = (value: number, singular: string) => `${bold(String(value))} ${plural(value, singular)}`;
	switch (name) {
		case "read":
			return hasImageContent(result) ? (formatImageResultSummary(result) ?? "image") : `Read ${count(lines, "line")}`;
		case "grep":
			return `Found ${count(lines, "line")}`;
		case "find":
			return `Found ${count(lines, "file")}`;
		case "ls":
			return `Listed ${count(lines, "path")}`;
		case "write":
			return `Wrote ${count(lines, "line")} to ${bold(pathOf(args))}`;
		case "edit": {
			const { added, removed } = countEditChanges(result) ?? { added: 0, removed: 0 };
			if (added > 0 && removed > 0) return `Added ${count(added, "line")}, removed ${count(removed, "line")}`;
			if (added > 0) return `Added ${count(added, "line")}`;
			if (removed > 0) return `Removed ${count(removed, "line")}`;
			return undefined;
		}
		default:
			return undefined;
	}
}

export function classicFailure(
	name: string,
	output: string,
	expanded = false,
): { headline: string; detail: string } {
	if (name === "bash" || name === "powershell" || !TOOL_NAMES.has(name)) {
		const parsed = parseShellFailureTrailer(output);
		if (parsed) return parsed;
		if (name === "bash" || name === "powershell") return { headline: "Error", detail: output.trimEnd() };
	}
	const reason = expanded
		? normalizeLineEndings(stripTerminalSequences(output)).trim()
		: summarizeFailure(name, output);
	return {
		headline: reason ? (/^Error\b/iu.test(reason) ? reason : `Error: ${reason}`) : "Error",
		detail: "",
	};
}

function hasNestedArguments(args: ToolArgs): boolean {
	return Object.values(args).some(
		(value) =>
			typeof value === "object" &&
			value !== null &&
			(!Array.isArray(value) || value.some((item) => typeof item === "object" && item !== null)),
	);
}

export interface RenderClassicCallOptions {
	readonly name: string;
	readonly isCustomKind: boolean;
	readonly args: ToolArgs;
	readonly expanded: boolean;
	readonly theme: Theme;
	readonly indicator: () => string;
}

export function renderClassicCall(options: RenderClassicCallOptions): Component {
	const { name, isCustomKind, args, expanded, theme, indicator } = options;
	const { label, argument } = classicTitle(name, args, expanded);
	const title =
		` ${theme.fg("toolTitle", theme.bold(label))}` +
		(argument ? styleMultiline(`(${argument})`, (line) => theme.fg("toolOutput", line)) : "");
	const container = new LiveCallContainer(indicator, (dot) =>
		renderToolCall(dot + title, undefined, theme, CLASSIC_TITLE_INDENT),
	);
	if (isCustomKind && expanded && hasNestedArguments(args)) {
		container.addChild(renderArguments(args, theme, CLASSIC_INDENT));
	}
	return new WithinWidth(container);
}

export interface RenderClassicResultOptions {
	readonly name: string;
	readonly kind: "file" | "shell" | "custom";
	readonly args: ToolArgs;
	readonly result: AgentToolResult<unknown>;
	readonly isPartial: boolean;
	readonly isError: boolean;
	readonly expanded: boolean;
	readonly output: string;
	readonly theme: Theme;
	readonly author?: (expanded: boolean) => Component | undefined;
	readonly completion?: Component;
	readonly expandKey: string;
}

function classicMoreLines(theme: Theme, hidden: number, expandKey: string): string {
	return chromePainter(theme)(
		`… +${hidden} ${hidden === 1 ? "line" : "lines"}${expandKey ? ` (${expandKey} to expand)` : ""}`,
	);
}

interface ClassicOutputInput {
	readonly output: string;
	readonly expanded: boolean;
	readonly theme: Theme;
	readonly isError: boolean;
	readonly emptyLabel: string;
	readonly firstPrefix: string;
	readonly completion?: Component;
	readonly expandKey: string;
}

function renderClassicOutput(input: ClassicOutputInput): Component {
	const { output, expanded, theme, isError, emptyLabel, firstPrefix, completion, expandKey } = input;
	const normalized = normalizeLineEndings(output).trimEnd();
	const empty = !normalized || normalized === "(no output)";
	if (empty) {
		const container = new CachedContainer();
		container.addChild(prefixedSentence(chromePainter(theme)(emptyLabel), firstPrefix, CLASSIC_INDENT));
		if (completion) container.addChild(completion);
		return container;
	}
	const color = isError ? "error" : "toolOutput";
	return classicRows({
		lines: normalized.split("\n").map((line) => theme.fg(color, line)),
		firstPrefix,
		continuationPrefix: CLASSIC_INDENT,
		maxRows: expanded ? undefined : CLASSIC_OUTPUT_ROWS,
		more: (hidden) => classicMoreLines(theme, hidden, expandKey),
		completion,
	});
}

export interface RenderFileBodyInput {
	readonly name: string;
	readonly args: ToolArgs;
	readonly result: AgentToolResult<unknown>;
	readonly output: string;
	readonly expanded: boolean;
	readonly theme: Theme;
	readonly isError: boolean;
	readonly rail?: string;
}

export function renderFileResultBody(input: RenderFileBodyInput): Component | undefined {
	const { name, args, result, output, expanded, theme, isError, rail } = input;
	const fallback = () => renderOutput(output, theme, isError, rail);
	if (isError) return fallback();
	const path = pathOf(args);
	if (name === "edit" && getEditDiff(result)) {
		return (
			renderCodeDiff(
				getEditPatch(result),
				getEditDiff(result),
				path,
				theme,
				expanded ? { rail } : { contextLines: 1, rail },
			) ?? fallback()
		);
	}
	if (name === "read" && isReadTextResult(result)) {
		const { body, footer } = splitReadFooter(output);
		return renderCodeView(body, path, theme, { startLine: readStartLine(args.offset), footer, rail }) ?? fallback();
	}
	if (name === "write") return renderCodeView(output, path, theme, { rail }) ?? fallback();
	return fallback();
}

function renderClassicBody(options: RenderClassicResultOptions): Component | undefined {
	const { name, kind, args, result, output, expanded, theme, author, expandKey } = options;
	const path = pathOf(args);
	if (!author && name === "edit" && getEditDiff(result)) {
		return renderCodeDiff(
			getEditPatch(result),
			getEditDiff(result),
			path,
			theme,
			expanded ? { rail: CLASSIC_INDENT } : { contextLines: CLASSIC_DIFF_CONTEXT_LINES, rail: CLASSIC_INDENT },
		);
	}
	if (!author && name === "write") {
		const view = renderCodeView(output, path, theme, { rail: CLASSIC_INDENT });
		return view && !expanded
			? limitComponentLines(
					view,
					CLASSIC_WRITE_ROWS,
					theme,
					(hidden) => CLASSIC_INDENT + classicMoreLines(theme, hidden, expandKey),
				)
			: view;
	}
	if (!expanded || kind === "shell" || name === "read") return undefined;
	if (author) {
		try {
			const built = author(true);
			if (built) return railComponent(built, theme, CLASSIC_INDENT);
		} catch {
			/* При сбое стороннего рендерера возвращаем плоский текстовый вывод */
		}
		return renderOutput(output, theme, false, CLASSIC_INDENT);
	}
	return kind === "custom" ? undefined : renderFileResultBody({ ...options, rail: CLASSIC_INDENT });
}

function renderClassicPartialResult(
	options: RenderClassicResultOptions,
	chrome: (text: string) => string,
	line: (text: string) => Component,
): Component {
	const container = new CachedContainer();
	const partial = normalizeLineEndings(options.output).trimEnd();
	if (options.kind === "shell" && partial && partial !== "(no output)") {
		container.addChild(
			classicRows({
				lines: partial.split("\n").map((row) => options.theme.fg("toolOutput", row)),
				firstPrefix: chrome(CLASSIC_RESULT_PREFIX),
				continuationPrefix: CLASSIC_INDENT,
				maxRows: options.expanded ? undefined : CLASSIC_RUNNING_OUTPUT_ROWS,
				more: (hidden) => chrome(`+${hidden} lines`),
				fromEnd: true,
			}),
		);
	} else {
		container.addChild(line(chrome("Running…")));
	}
	return new WithinWidth(container);
}

function renderClassicErrorResult(
	options: RenderClassicResultOptions,
	line: (text: string) => Component,
): Component {
	const container = new CachedContainer();
	const failure = classicFailure(options.name, options.output, options.expanded);
	container.addChild(line(styleMultiline(failure.headline, (row) => options.theme.fg("error", row))));
	if (failure.detail) {
		container.addChild(
			renderClassicOutput({
				output: failure.detail,
				expanded: options.expanded,
				theme: options.theme,
				isError: true,
				emptyLabel: "",
				firstPrefix: CLASSIC_INDENT,
				completion: options.completion,
				expandKey: options.expandKey,
			}),
		);
	} else if (options.completion) {
		container.addChild(options.completion);
	}
	return new WithinWidth(container);
}

export function renderClassicResult(options: RenderClassicResultOptions): Component {
	const { name, kind, args, result, isPartial, isError, expanded, output, theme, completion, expandKey } =
		options;
	const chrome = chromePainter(theme);
	const line = (text: string) => prefixedSentence(text, chrome(CLASSIC_RESULT_PREFIX), CLASSIC_INDENT);

	if (isPartial) return renderClassicPartialResult(options, chrome, line);
	if (isError) return renderClassicErrorResult(options, line);

	const container = new CachedContainer();
	const body = renderClassicBody(options);
	const outcome =
		body && kind === "custom"
			? (formatResultLineSummary(name, args, result, output) ?? "Done")
			: classicOutcome(name, args, result, output, (value) => theme.bold(value));

	if (outcome !== undefined) {
		container.addChild(line(theme.fg("toolOutput", outcome)));
	} else {
		container.addChild(
			renderClassicOutput({
				output,
				expanded,
				theme,
				isError: false,
				emptyLabel: kind === "shell" ? "(No output)" : "(No content)",
				firstPrefix: chrome(CLASSIC_RESULT_PREFIX),
				completion,
				expandKey,
			}),
		);
	}
	if (body) container.addChild(body);
	if (completion && outcome !== undefined) container.addChild(completion);
	return new WithinWidth(container);
}
