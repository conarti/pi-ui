import type { AgentToolResult, Theme } from "@earendil-works/pi-coding-agent";
import {
	stripTerminalSequences,
	truncateToWidth,
	visibleWidth,
	type Component,
} from "@earendil-works/pi-tui";
import { normalizeLineEndings, type RowStatus } from "./core.ts";
import {
	TAIL_BULLET,
	TAIL_COMMAND_INDENT,
	TAIL_INDENT,
	TAIL_MARGIN,
	TAIL_PREVIEW_ROWS,
	TAIL_RESULT_PREFIX,
	TAIL_TAB,
	formatTailDuration,
	paintSegments,
	tailDisclosure,
	tailLines,
	textLines,
	wrapSegments,
	type Segment,
} from "./exploration-tail.ts";
import {
	commandSyntaxSegments,
	getEditDiff,
	getEditPatch,
	isEmptyOutput,
	pathOf,
	shellOutcome,
	splitReadFooter,
} from "./invocation.ts";
import { parseCodeDiff, renderTailDiff, type CodeDiffLine } from "./layout.ts";
import type { RowResultSnapshot, RowState, ToolArgs } from "./types.ts";

export type TailRowKind = "file" | "shell" | "custom";

class LiveLines implements Component {
	private cache: { key: string; width: number; lines: string[] } | undefined;

	constructor(
		private readonly computeKey: (width: number) => string,
		private readonly draw: (width: number) => string[],
	) {}

	render(width: number): string[] {
		const key = this.computeKey(width);
		if (!this.cache || this.cache.key !== key || this.cache.width !== width) {
			this.cache = { key, width, lines: withinWidth(this.draw(width), width) };
		}
		return this.cache.lines;
	}

	invalidate(): void {
		this.cache = undefined;
	}
}

const clip = (line: string, width: number, ellipsis = "…") =>
	truncateToWidth(line, Math.max(1, width), ellipsis);

function withinWidth(lines: string[], width: number): string[] {
	return lines.map((line) => (visibleWidth(line) > width ? clip(line, width) : line));
}

function commandOf(args: ToolArgs): string {
	return typeof args.command === "string"
		? normalizeLineEndings(stripTerminalSequences(args.command)).trim()
		: "";
}

function prefixedRows(
	lines: readonly Segment[][],
	first: string,
	rest: string,
	width: number,
	theme: Theme,
): string[] {
	const available = Math.max(1, width - Math.max(visibleWidth(first), visibleWidth(rest)));
	return lines
		.flatMap((line) => wrapSegments(line, available, available))
		.map((row, index) => (index === 0 ? first : rest) + paintSegments(row, theme));
}

function durationOf(state: RowState): string | undefined {
	if (state.durationMs !== undefined) return formatTailDuration(state.durationMs);
	return state.startedAt !== undefined && state.endedAt !== undefined
		? formatTailDuration(state.endedAt - state.startedAt)
		: undefined;
}

const VERBS: Readonly<Record<"shell" | "custom" | "edit" | "write", Readonly<Record<"running" | "success" | "error", string>>>> = {
	shell: { running: "Running", success: "Ran", error: "Failed" },
	custom: { running: "Calling", success: "Called", error: "Failed" },
	edit: { running: "Editing", success: "Edited", error: "Failed to edit" },
	write: { running: "Writing", success: "Wrote", error: "Failed to write" },
};

const settled = (status: RowStatus) =>
	status === "success" || status === "error" ? status : "running";

function lookTitle(name: string, args: ToolArgs, theme: Theme): { verb: string; target: string } {
	const path = pathOf(args).trim();
	if (name === "read") return { verb: "Read", target: path };
	if (name === "ls") return { verb: "List", target: path || "." };
	const pattern =
		typeof args.pattern === "string" ? normalizeLineEndings(args.pattern).split("\n")[0]!.trim() : "";
	return { verb: "Search", target: path ? `${pattern}${theme.fg("dim", " in ")}${path}` : pattern };
}

function changeCount(theme: Theme, added: number, removed: number): string {
	return `(${theme.fg("toolDiffAdded", `+${added}`)} ${theme.fg("toolDiffRemoved", `-${removed}`)})`;
}

function writeLineCount(args: ToolArgs): number {
	const content = typeof args.content === "string" ? normalizeLineEndings(args.content) : "";
	return content ? content.replace(/\n$/u, "").split("\n").length : 0;
}

function invocationSegments(name: string, args: ToolArgs): Segment[] {
	let json = "";
	try {
		json = JSON.stringify(args) ?? "";
	} catch {
		json = "";
	}
	return [
		{ text: name, color: "accent" },
		{ text: "(" },
		{ text: json === "{}" ? "" : json, color: "dim" },
		{ text: ")" },
	];
}

function invocationInline(verb: string, call: readonly Segment[], width: number): boolean {
	const callWidth = visibleWidth(call.map((segment) => segment.text).join(""));
	return callWidth <= width - visibleWidth(`${TAIL_MARGIN}${TAIL_BULLET} ${verb} `);
}

function shellVerb(isPartial: boolean, isError: boolean, exitCode: number | undefined): string {
	if (isPartial) return VERBS.shell.running;
	if (!isError) return VERBS.shell.success;
	return exitCode !== undefined ? `Exited (status ${exitCode})` : VERBS.shell.error;
}

function headerCut(command: string, verb: string, width: number): boolean {
	const lines = command.split("\n");
	return lines.length > 1 || visibleWidth(`${TAIL_MARGIN}${TAIL_BULLET} ${verb} ${lines[0] ?? ""}`) > width;
}

function outputLines(text: string): string[] {
	return normalizeLineEndings(stripTerminalSequences(text))
		.replace(/\n+$/u, "")
		.split("\n")
		.map((line) => line.replace(/\t/gu, TAIL_TAB));
}

function hiddenLines(lines: readonly string[], width: number): number {
	const shown = lines.slice(Math.max(0, lines.length - TAIL_PREVIEW_ROWS));
	const wideRows = shown.filter((line) => visibleWidth(line) + visibleWidth(TAIL_INDENT) > width).length;
	return Math.max(0, lines.length - TAIL_PREVIEW_ROWS) + wideRows;
}

function extractTailOutputParts(
	name: string,
	kind: TailRowKind,
	rawOutput: string,
	isError: boolean,
): { exitCode?: number; text: string; footer?: string } {
	const outcome =
		kind === "shell" && isError
			? shellOutcome(rawOutput)
			: { output: rawOutput, exitCode: undefined };
	const read = name === "read" && !isError ? splitReadFooter(outcome.output) : undefined;
	return { exitCode: outcome.exitCode, text: read?.body ?? outcome.output, footer: read?.footer };
}

function computeCollapsedDetails(
	name: string,
	kind: TailRowKind,
	args: ToolArgs,
	snapshot: Pick<RowResultSnapshot, "output" | "isError" | "isPartial">,
	width: number,
): number | "generic" | undefined {
	const { exitCode, text, footer } = extractTailOutputParts(name, kind, snapshot.output, snapshot.isError);
	const hidden = isEmptyOutput(text) ? 0 : hiddenLines(outputLines(text), width);
	if (hidden > 0) return hidden;
	if (footer) return "generic";
	const command = kind === "shell" ? commandOf(args) : "";
	return kind === "shell" && headerCut(command, shellVerb(snapshot.isPartial, snapshot.isError, exitCode), width)
		? "generic"
		: undefined;
}

interface TailOpenQuery {
	readonly name: string;
	readonly kind: TailRowKind;
	readonly args: ToolArgs;
	readonly state: RowState;
	readonly width: number;
	readonly groupedOpen: boolean;
}

function doesTailRowOpen(query: TailOpenQuery): boolean {
	const { name, kind, args, state, width, groupedOpen } = query;
	if (!state.expanded) return false;
	if (groupedOpen) return true;
	const snap = state.resultSnapshot;
	if (!snap) {
		return kind === "shell" && headerCut(commandOf(args), VERBS.shell.running, width);
	}
	return computeCollapsedDetails(name, kind, args, snap, width) !== undefined;
}

export interface RenderTailCallOptions {
	readonly name: string;
	readonly kind: TailRowKind;
	readonly args: ToolArgs;
	readonly theme: Theme;
	readonly state: RowState;
	readonly getStatus: () => RowStatus;
	readonly indicator: () => string;
	readonly isGroupedOpen: () => boolean;
}

function drawOpenedShellHead(segments: readonly Segment[][], width: number, theme: Theme): string[] {
	const prompt = theme.fg("bashMode", "$ ");
	const first = width - visibleWidth(TAIL_MARGIN + "$ ");
	const rest = Math.max(1, width - visibleWidth(TAIL_COMMAND_INDENT));
	return segments.flatMap((line, index) =>
		wrapSegments(line, index === 0 ? first : rest, rest).map((row, position) =>
			index === 0 && position === 0
				? `${TAIL_MARGIN}${prompt}${paintSegments(row, theme)}`
				: `${TAIL_COMMAND_INDENT}${paintSegments(row, theme)}`,
		),
	);
}

function resolveTailBullet(
	phase: "running" | "success" | "error",
	kind: TailRowKind,
	exitCode: number | undefined,
	dot: string,
	theme: Theme,
): string {
	if (phase === "success") return theme.bold(theme.fg("success", TAIL_BULLET));
	if (phase === "error") {
		const glyph = kind === "shell" && exitCode !== undefined ? TAIL_BULLET : theme.fg("error", TAIL_BULLET);
		return theme.bold(glyph);
	}
	return dot;
}

interface DrawTailFileHeadInput {
	readonly name: string;
	readonly args: ToolArgs;
	readonly phase: "running" | "success" | "error";
	readonly snap: RowResultSnapshot | undefined;
	readonly width: number;
	readonly theme: Theme;
	readonly head: (verb: string, rest: string) => string;
}

function drawTailFileHead(input: DrawTailFileHeadInput): string[] {
	const { name, args, phase, snap, width, theme, head } = input;
	const path = pathOf(args).trim();
	if (name === "edit" || name === "write") {
		const verbs = VERBS[name];
		if (phase === "error") {
			return [
				clip(
					`${TAIL_MARGIN}${theme.fg("error", theme.bold(`✘ ${verbs.error}${path ? ` ${path}` : ""}`))}`,
					width,
				),
			];
		}
		if (phase === "running") return [clip(head(verbs.running, path), width)];
		const changes =
			name === "write"
				? { added: writeLineCount(args), removed: 0 }
				: (snap?.changes ?? { added: 0, removed: 0 });
		return [
			clip(
				`${TAIL_MARGIN}${theme.fg("dim", TAIL_BULLET)} ${theme.bold(verbs.success)} ${path} ${changeCount(theme, changes.added, changes.removed)}`,
				width,
			),
		];
	}
	const { verb, target } = lookTitle(name, args, theme);
	return [clip(head(verb, target), width)];
}

export function renderTailCall(options: RenderTailCallOptions): Component {
	const { name, kind, args, theme, state, getStatus, indicator, isGroupedOpen } = options;
	const command = kind === "shell" ? commandOf(args) : "";
	const segments =
		kind === "shell"
			? commandSyntaxSegments(command, name === "powershell" ? "powershell" : "bash")
			: [];
	let current: RowStatus = "pending";
	let dot = "";

	const opened = (width: number) =>
		kind === "shell" &&
		doesTailRowOpen({ name, kind, args, state, width, groupedOpen: isGroupedOpen() });

	return new LiveLines(
		(width) => {
			dot = indicator();
			current = getStatus();
			const snap = state.resultSnapshot;
			return `${dot}|${current}|${state.expanded ? "1" : "0"}|${snap?.exitCode ?? ""}|${snap?.changes?.added ?? ""}/${snap?.changes?.removed ?? ""}|${opened(width)}`;
		},
		(width) => {
			const phase = settled(current);
			const snap = state.resultSnapshot;
			const bullet = resolveTailBullet(phase, kind, snap?.exitCode, dot, theme);
			const head = (verb: string, rest: string) =>
				`${TAIL_MARGIN}${bullet} ${theme.bold(verb)}${rest ? ` ${rest}` : ""}`;

			if (kind === "shell") {
				if (opened(width)) return drawOpenedShellHead(segments, width, theme);
				const exitCode = snap?.exitCode;
				const verb =
					phase === "error" && exitCode !== undefined ? `Exited (status ${exitCode})` : VERBS.shell[phase];
				const lineText = paintSegments(segments[0] ?? [], theme) + (segments.length > 1 ? " …" : "");
				return [clip(head(verb, lineText), width)];
			}
			if (kind === "custom") {
				const verb = VERBS.custom[phase];
				if (!state.expanded) return [clip(head(verb, theme.fg("accent", name)), width)];
				const call = invocationSegments(name, args);
				if (invocationInline(verb, call, width)) return [head(verb, paintSegments(call, theme))];
				return [
					head(verb, ""),
					...prefixedRows([call], theme.fg("dim", TAIL_RESULT_PREFIX), TAIL_INDENT, width, theme),
				];
			}
			return drawTailFileHead({ name, args, phase, snap, width, theme, head });
		},
	);
}

export interface RenderTailResultOptions {
	readonly name: string;
	readonly kind: TailRowKind;
	readonly args: ToolArgs;
	readonly result: AgentToolResult<unknown>;
	readonly snapshot: RowResultSnapshot;
	readonly theme: Theme;
	readonly state: RowState;
	readonly expanded: boolean;
	readonly isGroupedOpen: () => boolean;
	readonly author?: (expanded: boolean) => Component | undefined;
	readonly expandKey?: string;
	readonly completion?: Component;
}

function outcomeLine(
	theme: Theme,
	isError: boolean,
	exitCode: number | undefined,
	duration: string | undefined,
): string {
	const mark = isError
		? theme.bold(theme.fg("error", "✗")) + (exitCode !== undefined ? ` (${exitCode})` : "")
		: theme.bold(theme.fg("success", "✓"));
	return `${TAIL_MARGIN}${mark}${duration ? theme.fg("dim", ` • ${duration}`) : ""}`;
}

function previewRows(lines: readonly string[], theme: Theme, width: number): string[] {
	return lines.map((line, index) =>
		clip(theme.fg("dim", (index === 0 ? TAIL_RESULT_PREFIX : TAIL_INDENT) + line), width, theme.fg("dim", "…")),
	);
}

function fullOutput(text: string, theme: Theme, width: number): string[] {
	if (isEmptyOutput(text)) return [];
	const segments = outputLines(text).map((line) => (line ? [{ text: line, color: "toolOutput" as const }] : []));
	return prefixedRows(segments, TAIL_MARGIN, TAIL_MARGIN, width, theme);
}

function dimDisclosure(
	theme: Theme,
	width: number,
	expanded: boolean,
	hidden?: number,
	expandKey?: string,
): string {
	return clip(theme.fg("dim", tailDisclosure(width, expanded, hidden, expandKey)), width, theme.fg("dim", "…"));
}

function outputResult(input: RenderTailResultOptions, width: number): string[] {
	const { name, kind, args, theme, state, snapshot, isGroupedOpen, expandKey } = input;
	const { exitCode, text, footer } = extractTailOutputParts(name, kind, snapshot.output, snapshot.isError);
	const empty = isEmptyOutput(text);
	const details = computeCollapsedDetails(name, kind, args, snapshot, width);
	if (doesTailRowOpen({ name, kind, args, state, width, groupedOpen: isGroupedOpen() })) {
		const rows = fullOutput(footer ? `${text}\n\n${footer}` : text, theme, width);
		const ended = snapshot.isPartial ? [] : [outcomeLine(theme, snapshot.isError, exitCode, durationOf(state))];
		return [...rows, ...ended, dimDisclosure(theme, width, true)];
	}
	const rows = empty
		? snapshot.isPartial
			? []
			: previewRows(["(no output)"], theme, width)
		: previewRows(tailLines(outputLines(text).join("\n")), theme, width);
	if (details === undefined) return rows;
	return [
		...rows,
		dimDisclosure(theme, width, false, details === "generic" ? undefined : details, expandKey),
	];
}

function failureResult(input: RenderTailResultOptions, width: number): string[] {
	const { theme, expanded, snapshot } = input;
	const reason = snapshot.output.trim() || "(error details unavailable)";
	const rows = prefixedRows(textLines(reason, "dim"), theme.fg("dim", TAIL_RESULT_PREFIX), TAIL_INDENT, width, theme);
	if (expanded) return [...rows, dimDisclosure(theme, width, true)];
	return [
		...rows.slice(0, TAIL_PREVIEW_ROWS).map((row) => clip(row, width, theme.fg("dim", "…"))),
		dimDisclosure(theme, width, false),
	];
}

function changesOnly(lines: readonly CodeDiffLine[]): CodeDiffLine[] {
	const kept: CodeDiffLine[] = [];
	for (const line of lines) {
		if (line.kind === "context") continue;
		if (line.kind === "separator" && (kept.length === 0 || kept.at(-1)!.kind === "separator")) continue;
		kept.push(line);
	}
	while (kept.at(-1)?.kind === "separator") kept.pop();
	return kept;
}

function patchResult(
	input: RenderTailResultOptions,
	width: number,
	lines: readonly CodeDiffLine[],
): string[] {
	const { theme, expanded, args } = input;
	const shown = expanded ? lines : changesOnly(lines);
	const rows =
		renderTailDiff(shown, pathOf(args).trim(), theme, TAIL_INDENT, expanded ? undefined : TAIL_PREVIEW_ROWS)?.render(
			width,
		) ?? [];
	return [...rows, dimDisclosure(theme, width, expanded)];
}

function tryBuildAuthorCustomView(
	author: ((expanded: boolean) => Component | undefined) | undefined,
	isError: boolean,
): Component | undefined {
	if (!author || isError) return undefined;
	try {
		return author(true);
	} catch {
		return undefined;
	}
}

function drawExpandedTailCustomRows(
	input: RenderTailResultOptions,
	text: string,
	width: number,
): string[] {
	const { name, args, theme, snapshot, author, completion } = input;
	const inline = invocationInline(
		VERBS.custom[snapshot.isError ? "error" : "success"],
		invocationSegments(name, args),
		width,
	);
	const first = inline ? theme.fg("dim", TAIL_RESULT_PREFIX) : TAIL_INDENT;
	let rows: string[] = [];
	const built = tryBuildAuthorCustomView(author, snapshot.isError);
	if (built) {
		const lines = built.render(Math.max(1, width - visibleWidth(TAIL_INDENT)));
		const start = lines.findIndex((line) => stripTerminalSequences(line).trim() !== "");
		rows = (start < 0 ? [] : lines.slice(start)).map(
			(line, index) => (index === 0 ? first : TAIL_INDENT) + line,
		);
	} else if (text || snapshot.isError) {
		const body = outputLines(snapshot.isError ? `Error: ${text}` : text).join("\n");
		rows = prefixedRows(textLines(body, "dim"), first, TAIL_INDENT, width, theme);
	}
	return [...rows, ...(completion?.render(width) ?? []), dimDisclosure(theme, width, true)];
}

function customResult(input: RenderTailResultOptions, width: number): string[] {
	const { theme, snapshot, expanded, completion } = input;
	const text = isEmptyOutput(snapshot.output) ? "" : snapshot.output.trimEnd();
	if (snapshot.isPartial) return text ? previewRows(tailLines(text), theme, width) : [];
	if (expanded) return drawExpandedTailCustomRows(input, text, width);
	let lines = text ? tailLines(text) : [];
	if (snapshot.isError && outputLines(text).length <= TAIL_PREVIEW_ROWS) {
		lines = lines.length ? [`Error: ${lines[0]}`, ...lines.slice(1)] : ["Error: "];
	}
	return [...previewRows(lines, theme, width), ...(completion?.render(width) ?? []), dimDisclosure(theme, width, false)];
}

export function renderTailResult(input: RenderTailResultOptions): Component {
	const { name, kind, result, snapshot, args, isGroupedOpen } = input;
	let draw: (width: number) => string[];
	if (kind === "custom") {
		draw = (width) => customResult(input, width);
	} else if (name === "edit" || name === "write") {
		if (snapshot.isPartial) return new LiveLines(() => "", () => []);
		if (snapshot.isError) {
			draw = (width) => failureResult(input, width);
		} else if (name === "edit") {
			const lines = parseCodeDiff(getEditPatch(result), getEditDiff(result), TAIL_TAB);
			draw = (width) => patchResult(input, width, lines);
		} else {
			const content =
				typeof args.content === "string" ? normalizeLineEndings(args.content).replace(/\n$/u, "") : "";
			const lines = content
				? content.split("\n").map(
						(line, index): CodeDiffLine => ({
							kind: "add",
							lineNumber: index + 1,
							content: line.replace(/\t/gu, TAIL_TAB),
							hunk: 0,
						}),
					)
				: [];
			draw = (width) => patchResult(input, width, lines);
		}
	} else {
		draw = (width) => outputResult(input, width);
	}

	return new LiveLines(
		() => (isGroupedOpen() ? "grouped" : ""),
		(width) => {
			const lines = draw(width);
			if (isGroupedOpen() && lines.at(-1) === dimDisclosure(input.theme, width, true)) lines.pop();
			return lines;
		},
	);
}
