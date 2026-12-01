import { realpathSync } from "node:fs";
import { ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import type {
	AgentToolResult,
	ExtensionAPI,
	ExtensionContext,
	Theme,
	ToolDefinition,
	ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import type { Component, TuiMouseEvent } from "@earendil-works/pi-tui";
import { acquireHostRuntime, getActiveHostRuntime, type HostRuntimeHandle } from "../../shared/host-runtime.ts";
import { hookMethod } from "../../shared/runtime-hooks.ts";
import { classifyCallStatus, formatDurationMs, normalizeLineEndings, type RowStatus } from "./core.ts";
import { paletteOf } from "./color.ts";
import { hasAuthorRenderers, syncNativeToolTimer } from "./rendering.ts";
import {
	loadEffectiveConfig,
	notifyLiveToolDensityChange,
	registerCompactToolsCommand,
	registerDensityCommand,
	setLiveToolDensityListener,
	setSessionStyleOverride,
} from "./command.ts";

export { notifyLiveToolDensityChange };
import { clearRowResolver, installToolRowPatch, setRowResolver, type RowRenderers, type ToolRow } from "./custom.ts";
import {
	formatResultLineSummary,
	countEditChanges,
	getArgumentDetails,
	getCallDetails,
	getEditDiff,
	getEditPatch,
	getFileOutput,
	readStartLine,
	getTextResult,
	isReadTextResult,
	splitReadFooter,
	summarizeCustomArguments,
	summarizeFailure,
	summarizeShellCommand,
} from "./invocation.ts";
import {
	CachedContainer,
	classicRows,
	LiveCallContainer,
	limitComponentLines,
	prefixedSentence,
	prefixedText,
	railComponent,
	withOutputPad,
	renderArguments,
	renderCodeDiff,
	renderCodeView,
	renderOutput,
	renderToolCall,
	styleMultiline,
	WithinWidth,
} from "./layout.ts";
import { CLASSIC_DIFF_CONTEXT_LINES, CLASSIC_INDENT, CLASSIC_OUTPUT_ROWS, CLASSIC_RESULT_PREFIX, CLASSIC_RUNNING_OUTPUT_ROWS, CLASSIC_TITLE_INDENT, CLASSIC_WRITE_ROWS, classicFailure, classicOutcome, classicTitle } from "./classic-rows.ts";
import { TAIL_BULLET, TAIL_INDENT } from "./exploration-tail.ts";
import { NestedCallSummaries } from "./nested.ts";
import { renderTailCall, renderTailResult } from "./tail-rows.ts";
import { renderDensityCall, renderDensityResult } from "./density.ts";
import { ToolGroupController } from "./grouping.ts";
import { chromePainter, completionPainter, paintIndicator } from "./palette.ts";
import { ProgressController } from "./progress.ts";
import { ToolRuntime } from "./runtime.ts";
import { SilentModeController } from "./silent.ts";
import { resolveExternalToolSummary } from "./step-summaries.ts";
import { attemptUI, createTranscriptRenderer, type UIFailure } from "./transcript.ts";
import { ThinkingCycleController } from "./thinking.ts";
import { ViewportKeeper } from "./viewport.ts";
import {
	CORE_RENDERER_TOOLS,
	SUPPORTED_TOOL_SET,
	toolExpandKey,
	type CompactToolName,
	type CompactToolsConfig,
	type RenderContext,
	type RowState,
	type ToolArgs,
} from "./types.ts";

/** Context lines kept around each change while an edit result is collapsed. */
const PREVIEW_DIFF_CONTEXT_LINES = 1;

const runtime = new ToolRuntime();
const nestedSummaries = new NestedCallSummaries();
let activeModuleSessionContext: ExtensionContext | undefined;
let registeredConfiguration: string | undefined;
/**
 * Whether the last session found its directory trusted. A /reload rebuilds the
 * transcript before session_start says so again, so the tools a trusted project
 * adds are registered from the start rather than after its rows were made. Pi
 * evaluates this module afresh on every load, so the answer is kept on globalThis.
 */
const TRUST_KEY = Symbol.for("pi-compact-tools.trust");
type TrustSlot = typeof globalThis & { [TRUST_KEY]?: { cwd: string; trusted: boolean } };

/** A directory as the file system names it, so `/var` and `/private/var` are one place. */
function realDirectory(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
}

/** How a tool's row is drawn: a file tool's result is code, a shell's is output, a custom tool's is its author's. */
type RowKind = "file" | "shell" | "custom";
type AuthorResultRenderer = (expanded: boolean) => Component | undefined;

function rowKind(name: string): RowKind {
	return name === "bash" || name === "powershell" ? "shell" : SUPPORTED_TOOL_SET.has(name) ? "file" : "custom";
}

function isDensity(): boolean {
	return runtime.config.style === "density";
}

function isClassic(): boolean {
	return runtime.config.style === "classic-rows";
}

function isTail(): boolean {
	return runtime.config.style === "exploration-tail";
}

function pathArgument(args: ToolArgs): string {
	return typeof args.path === "string" ? args.path : typeof args.file_path === "string" ? args.file_path : "";
}

function callStatus(ctx: RenderContext, state: RowState): RowStatus {
	// write/edit arguments can stream for much longer than their eventual filesystem
	// operation. Treat that active tool-call phase as running so every built-in row
	// animates consistently instead of waiting for execute() to begin.
	const active = runtime.canRun(ctx.toolCallId) && (ctx.executionStarted || !ctx.argsComplete);
	return classifyCallStatus(ctx.isError, active, state.finished === true || state.endedAt !== undefined);
}

/**
 * The status dot, painted each time the row is drawn. Pi draws a call before its
 * result, so a dot painted with the call would miss the result that arrived with
 * it; reading the row's state at draw time sees it. A settled dot never changes.
 */
function liveIndicator(theme: Theme, ctx: RenderContext, state: RowState, glyph?: string): () => string {
	let settled: string | undefined;
	return () => {
		if (settled !== undefined) return settled;
		const status = callStatus(ctx, state);
		const indicator = paintIndicator(theme, status,
			runtime.syncIndicator(ctx.toolCallId, status === "running", () => ctx.invalidate()), glyph);
		if (status === "success" || status === "error") settled = indicator;
		return indicator;
	};
}

function formatDuration(state: RowState): string | undefined {
	if (state.durationMs !== undefined) return formatDurationMs(state.durationMs);
	if (state.startedAt === undefined) return undefined;
	return formatDurationMs((state.endedAt ?? Date.now()) - state.startedAt);
}

function canReuseResult<TArgs>(
	state: RowState,
	result: AgentToolResult<unknown>,
	options: ToolRenderResultOptions,
	theme: Theme,
	ctx: RenderContext<TArgs>,
): ctx is RenderContext<TArgs> & { lastComponent: Component } {
	return ctx.lastComponent !== undefined
		&& state.lastResultContent === result.content
		&& state.lastResultDetails === result.details
		&& state.lastResultPartial === options.isPartial
		&& state.lastResultExpanded === state.expanded
		&& state.lastResultPreview === state.preview
		&& state.lastResultError === ctx.isError
		&& state.lastResultConfigRevision === state.configRevision
		&& state.lastResultPalette === paletteOf(theme)
		&& state.lastResultDurationMs === state.durationMs
		&& state.lastResultOutputPad === ctx.outputPad
		&& state.lastResultExpandKey === toolExpandKey(ctx);
}

function rememberResult(state: RowState, result: AgentToolResult<unknown>, options: ToolRenderResultOptions, isError: boolean, theme: Theme): void {
	state.lastResultContent = result.content;
	state.lastResultDetails = result.details;
	state.lastResultPartial = options.isPartial;
	state.lastResultExpanded = state.expanded;
	state.lastResultPreview = state.preview;
	state.lastResultError = isError;
	state.lastResultConfigRevision = state.configRevision;
	state.lastResultPalette = paletteOf(theme);
}

function renderControls(
	theme: Theme,
	state: RowState,
	running: boolean,
	isError: boolean,
	failureReason?: string,
	changes?: { added: number; removed: number },
	nestedSummary?: string,
	prefix = " └ ",
	indent = "   ",
): Component {
	const duration = running ? undefined : formatDuration(state);
	const status = running
		? (duration ?? "Running")
		: `${isError ? "Failed" : "Done"}${duration ? ` in ${duration}` : ""}`;
	// A failed row already reads as an error through its output color and Pi's row
	// background, so completion metadata stays neutral rather than repeating that signal.
	const chrome = chromePainter(theme);
	const metadata = running ? chrome : completionPainter(theme);
	let details = metadata(status);
	if (failureReason && isError && !running) details += chrome(" · ") + theme.fg("error", failureReason);
	// An edit reports what it changed the way a diff does: lines added and removed.
	else if (changes && !running && !isError) {
		details += chrome(" (") + theme.fg("toolDiffAdded", `+${changes.added}`) + chrome(" ")
			+ theme.fg("toolDiffRemoved", `-${changes.removed}`) + chrome(")");
	}
	// A failed call produced no result worth counting; "(0 lines)" would only mislead.
	else if (state.resultLineSummary && !running && !isError) details += metadata(` (${state.resultLineSummary})`);
	if (nestedSummary && !running) details += chrome(" · ") + nestedSummary;
	return nestedSummary ? prefixedSentence(details, chrome(prefix), indent, true) : prefixedText(details, chrome(prefix), indent);
}

/** Arguments a one-line summary cannot show: objects, or lists of them. */
function hasNestedArguments(args: ToolArgs): boolean {
	return Object.values(args).some((value) => typeof value === "object" && value !== null
		&& (!Array.isArray(value) || value.some((item) => typeof item === "object" && item !== null)));
}

/** The call line: a status dot, the tool, and what it was asked, then any arguments the line leaves out. */
function renderRowCall(name: string, args: ToolArgs, theme: Theme, ctx: RenderContext): Component {
	const row = renderRowCallContent(name, args, theme, ctx);
	return isDensity() ? row : withOutputPad(row, ctx.outputPad);
}

function renderRowCallContent(name: string, args: ToolArgs, theme: Theme, ctx: RenderContext): Component {
	if (name === "write" && ctx.argsComplete && runtime.canRun(ctx.toolCallId)) {
		runtime.captureWriteBaseline(ctx.toolCallId, args, ctx.cwd ?? getActiveHostRuntime()?.ctx.cwd);
	}
	const state = runtime.syncRow(ctx);
	runtime.syncExpansion(state, ctx.expanded, name);
	if (isDensity()) {
		return renderDensityCall({
			name,
			args,
			theme,
			state,
			cwd: ctx.cwd ?? activeModuleSessionContext?.cwd ?? getActiveHostRuntime()?.ctx.cwd,
			getStatus: () => callStatus(ctx, state),
			syncRunning: (running) => {
				runtime.syncIndicator(ctx.toolCallId, running, () => ctx.invalidate());
			},
			getStepSummary: () => {
				const sm = (activeModuleSessionContext ?? getActiveHostRuntime()?.ctx)?.sessionManager;
				return resolveExternalToolSummary(ctx.toolCallId, args, sm);
			},
			getNestedSummary:
				name === "codemode"
					? () =>
							state.finished === true
								? nestedSummaries.format(ctx.toolCallId, theme, state.expanded === true)
								: undefined
					: undefined,
		});
	}
	const kind = rowKind(name);
	const indicator = liveIndicator(theme, ctx, state, isTail() ? TAIL_BULLET : undefined);
	// Painted once now as well, so a row that starts running starts the animation clock.
	indicator();
	/* Заголовок читает исход вызова при отрисовке: результат может поступить позже. */
	if (isTail()) return renderTailCall(name, kind, args, theme, state, () => callStatus(ctx, state), indicator, ctx.toolCallId);
	if (isClassic()) {
		const { label, argument } = classicTitle(name, args, state.expanded === true);
		const title = ` ${theme.fg("toolTitle", theme.bold(label))}`
			+ (argument ? styleMultiline(`(${argument})`, (line) => theme.fg("toolOutput", line)) : "");
		// The title wraps under the tool's name rather than being cut to the row; only a
		// very long command is shortened.
		const container = new LiveCallContainer(indicator, (dot) => renderToolCall(dot + title, undefined, theme, CLASSIC_TITLE_INDENT));
		// The title already lists plain arguments; only nested ones need the full view.
		if (kind === "custom" && state.expanded && hasNestedArguments(args)) container.addChild(renderArguments(args, theme, CLASSIC_INDENT));
		return new WithinWidth(container);
	}
	const title = ` ${theme.fg("toolTitle", theme.bold(name))}`;
	let details: string | undefined;
	if (kind === "shell") {
		const command = normalizeLineEndings(typeof args.command === "string" ? args.command : "");
		details = state.expanded
			? styleMultiline(command || "…", (line) => theme.fg("toolOutput", line))
			: theme.fg("toolOutput", summarizeShellCommand(name, command));
	} else {
		const summary = kind === "file" ? getCallDetails(name, args) : summarizeCustomArguments(args);
		details = summary ? styleMultiline(summary, (line) => theme.fg("toolOutput", line)) : undefined;
	}
	const container = new LiveCallContainer(indicator, (dot) => renderToolCall(dot + title, details, theme));
	const extra = kind === "file" ? getArgumentDetails(name, args) : kind === "custom" && state.expanded ? args : {};
	if (Object.keys(extra).length > 0) container.addChild(renderArguments(extra, theme));
	return new WithinWidth(container);
}

/**
 * A result body as code where it is code: numbered file text, or an edit's diff.
 * `rail` is what each row starts with; the compact result rail unless given.
 */
function renderFileBody(
	name: string,
	args: ToolArgs,
	result: AgentToolResult<unknown>,
	output: string,
	expanded: boolean,
	theme: Theme,
	isError: boolean,
	rail?: string,
): Component | undefined {
	const fallback = () => renderOutput(output, theme, isError, rail);
	if (isError) return fallback();
	const path = pathArgument(args);
	if (name === "edit" && getEditDiff(result)) {
		return renderCodeDiff(getEditPatch(result), getEditDiff(result), path, theme,
			expanded ? { rail } : { contextLines: PREVIEW_DIFF_CONTEXT_LINES, rail }) ?? fallback();
	}
	if (name === "read" && isReadTextResult(result)) {
		const { body, footer } = splitReadFooter(output);
		const startLine = readStartLine(args.offset);
		return renderCodeView(body, path, theme, { startLine, footer, rail }) ?? fallback();
	}
	if (name === "write") return renderCodeView(output, path, theme, { rail }) ?? fallback();
	return fallback();
}

function renderRowBody(
	name: string,
	args: ToolArgs,
	result: AgentToolResult<unknown>,
	output: string,
	expanded: boolean,
	theme: Theme,
	isError: boolean,
	author: AuthorResultRenderer | undefined,
	rail?: string,
): Component | undefined {
	if (!author && rowKind(name) !== "custom") return renderFileBody(name, args, result, output, expanded, theme, isError, rail);
	if (author) {
		try {
			const component = author(expanded);
			if (component) return railComponent(component, theme, rail);
		} catch {
			// A failing third-party renderer degrades to the plain text result.
		}
	}
	return renderOutput(output, theme, isError, rail);
}

function classicMoreLines(theme: Theme, hidden: number, expandKey: string): string {
	return chromePainter(theme)(`… +${hidden} ${hidden === 1 ? "line" : "lines"}${expandKey ? ` (${expandKey} to expand)` : ""}`);
}

/** Output previewed in rows the way Claude Code previews it, all of it once opened. */
function classicOutput(output: string, expanded: boolean, theme: Theme, isError: boolean, empty: string, firstPrefix: string, completion: Component | undefined, expandKey: string): Component {
	const normalized = normalizeLineEndings(output).trimEnd();
	/* Не дублируем служебную строку bash, когда команда ничего не вывела. */
	const lines = !normalized || normalized === "(no output)"
		? [chromePainter(theme)(empty)]
		: normalized.split("\n").map((line) => theme.fg(isError ? "error" : "toolOutput", line));
	return classicRows(lines, firstPrefix, CLASSIC_INDENT, expanded ? undefined : CLASSIC_OUTPUT_ROWS,
		(hidden) => classicMoreLines(theme, hidden, expandKey), completion);
}

/**
 * What Claude Code draws beneath a finished call: an edit's every hunk, a write's
 * first rows, the author's view of a custom tool once opened, and otherwise
 * nothing until the row is opened. Read stays counts-only even when opened.
 */
function classicBody(
	name: string,
	args: ToolArgs,
	result: AgentToolResult<unknown>,
	output: string,
	expanded: boolean,
	theme: Theme,
	author: AuthorResultRenderer | undefined,
	expandKey: string,
): Component | undefined {
	if (author && expanded) return renderRowBody(name, args, result, output, true, theme, false, author, CLASSIC_INDENT);
	const path = pathArgument(args);
	if (name === "edit") {
		return renderCodeDiff(getEditPatch(result), getEditDiff(result), path, theme,
			{ contextLines: CLASSIC_DIFF_CONTEXT_LINES, rail: CLASSIC_INDENT });
	}
	if (name === "write") {
		const component = renderCodeView(output, path, theme, { rail: CLASSIC_INDENT });
		return component && !expanded
			? limitComponentLines(component, CLASSIC_WRITE_ROWS, theme, (hidden) => CLASSIC_INDENT + classicMoreLines(theme, hidden, expandKey))
			: component;
	}
	// A command's output is already the result line itself.
	const kind = rowKind(name);
	if (!expanded || kind === "shell" || name === "read") return undefined;
	if (kind === "custom") return author ? renderRowBody(name, args, result, output, true, theme, false, author, CLASSIC_INDENT) : undefined;
	return renderFileBody(name, args, result, output, true, theme, false, CLASSIC_INDENT);
}

/**
 * Claude Code's result block: a "⎿" line saying what happened, or the output
 * itself for commands and custom tools, then any diff or code beneath it.
 */
function renderClassicResult(
	name: string,
	args: ToolArgs,
	result: AgentToolResult<unknown>,
	options: ToolRenderResultOptions,
	theme: Theme,
	isError: boolean,
	expanded: boolean,
	output: string,
	author: AuthorResultRenderer | undefined,
	completion: Component | undefined,
	expandKey: string,
): Component {
	const chrome = chromePainter(theme);
	const container = new CachedContainer();
	// One line under the call, wrapped rather than cut to the row.
	const line = (text: string) => prefixedSentence(text, chrome(CLASSIC_RESULT_PREFIX), CLASSIC_INDENT);
	if (options.isPartial) {
		const partial = normalizeLineEndings(output).trimEnd();
		if (rowKind(name) === "shell" && partial && partial !== "(no output)") {
			container.addChild(classicRows(partial.split("\n").map((row) => theme.fg("toolOutput", row)),
				chrome(CLASSIC_RESULT_PREFIX), CLASSIC_INDENT, expanded ? undefined : CLASSIC_RUNNING_OUTPUT_ROWS,
				(hidden) => chrome(`+${hidden} lines`), undefined, true));
		} else container.addChild(line(chrome("Running…")));
		return container;
	}
	if (isError) {
		const failure = classicFailure(name, output, expanded);
		// Expansion reveals diagnostics, never Pi's transport-only shell status.
		// A non-shell failure keeps its full message in place once opened. Each
		// logical line needs its own color: Pi resets terminal styling per row.
		container.addChild(line(styleMultiline(failure.headline, (row) => theme.fg("error", row))));
		if (failure.detail) {
			container.addChild(classicOutput(failure.detail, expanded, theme, true, "", CLASSIC_INDENT, completion, expandKey));
		} else if (completion) container.addChild(completion);
		return container;
	}
	const body = classicBody(name, args, result, output, expanded, theme, author, expandKey);
	// The author's view already shows a custom tool's output, so the line above it only counts it.
	const outcome = body && rowKind(name) === "custom"
		? formatResultLineSummary(name, args, result, output) ?? "Done"
		: classicOutcome(name, args, result, output, (value) => theme.bold(value));
	if (outcome !== undefined) container.addChild(line(theme.fg("toolOutput", outcome)));
	else container.addChild(classicOutput(output, expanded, theme, false, rowKind(name) === "shell" ? "(No output)" : "(No content)", chrome(CLASSIC_RESULT_PREFIX), completion, expandKey));
	if (body) container.addChild(body);
	if (completion && outcome !== undefined) container.addChild(completion);
	return container;
}

/**
 * The result under a call: a preview or the whole of it when shown, and a status
 * line with how long it took and how much it returned. An unchanged result reuses
 * the component it drew last, so a large output is laid out once.
 */
function renderRowResult(
	name: string,
	result: AgentToolResult<unknown>,
	options: ToolRenderResultOptions,
	theme: Theme,
	ctx: RenderContext,
	author?: AuthorResultRenderer,
	watchNested = true,
): Component {
	const state = runtime.syncRow(ctx, !options.isPartial);
	runtime.syncExpansion(state, ctx.expanded, name);
	if (canReuseResult(state, result, options, theme, ctx)) return ctx.lastComponent;
	const kind = rowKind(name);
	const output =
		kind === "file" && (!author || CORE_RENDERER_TOOLS.has(name))
			? getFileOutput(name, ctx.args, result, ctx.isError)
			: getTextResult(result);
	const hasEditDiff = name === "edit" && getEditDiff(result).length > 0;
	runtime.setResultAvailable(state, name, hasEditDiff || output.length > 0 || author !== undefined);
	const nestedSummary = name === "codemode" && !options.isPartial ? nestedSummaries.format(ctx.toolCallId, theme, state.expanded === true) : undefined;
	if (nestedSummary && !state.resultLineSummaryComputed) {
		state.resultLineSummary = output ? formatResultLineSummary(name, ctx.args, result, output) : undefined;
		state.resultLineSummaryComputed = true;
	}
	let component: Component;
	if (isDensity()) {
		component = renderDensityResult({
			name,
			args: ctx.args,
			result,
			output,
			theme,
			state,
			isError: ctx.isError,
			isPartial: options.isPartial,
			getDensity: () => runtime.config.density,
			canRun: () => runtime.canRun(ctx.toolCallId),
			syncRunning: (running) => {
				runtime.syncIndicator(ctx.toolCallId, running, () => ctx.invalidate());
			},
			author,
			nestedSummary,
			previousWriteContent: name === "write" ? runtime.writeBaseline(ctx.toolCallId) : undefined,
			showImages: ctx.showImages,
		});
	} else if (isTail()) {
		component = renderTailResult({
			name, kind: author ? "custom" : kind, args: ctx.args, result, output, theme, state, isError: ctx.isError,
			isPartial: options.isPartial, expanded: state.expanded === true, toolCallId: ctx.toolCallId, author, expandKey: toolExpandKey(ctx),
			completion: nestedSummary ? renderControls(theme, state, false, ctx.isError, undefined, undefined, nestedSummary, TAIL_INDENT, TAIL_INDENT) : undefined,
		});
	} else if (isClassic()) {
		const container = new CachedContainer();
		const completion = nestedSummary ? renderControls(theme, state, false, ctx.isError, undefined, undefined, nestedSummary, CLASSIC_INDENT, CLASSIC_INDENT) : undefined;
		container.addChild(renderClassicResult(name, ctx.args, result, options, theme, ctx.isError, state.expanded === true, output, author, completion, toolExpandKey(ctx)));
		component = new WithinWidth(container);
	} else {
		if (!options.isPartial && !state.resultLineSummaryComputed) {
			// A custom tool with no text has nothing to count.
			state.resultLineSummary = kind === "custom" && !output ? undefined : formatResultLineSummary(name, ctx.args, result, output);
			state.resultLineSummaryComputed = true;
		}
		const container = new CachedContainer();
		if (state.expanded || state.preview) {
			const body = renderRowBody(name, ctx.args, result, output, state.expanded === true, theme, ctx.isError, author);
			if (body) container.addChild(state.expanded ? body : limitComponentLines(body, runtime.config.previewLines, theme));
		}
		// A failed row whose output is hidden gets its reason on the status line. When
		// the output shows, it already says why, and repeating it only doubles the error.
		const failureReason = ctx.isError && !state.expanded && !state.preview ? summarizeFailure(name, output) : undefined;
		container.addChild(renderControls(theme, state, options.isPartial, ctx.isError, failureReason,
			name === "edit" ? countEditChanges(result) : undefined, nestedSummary));
		component = new WithinWidth(container);
	}
	rememberResult(state, result, options, ctx.isError, theme);
	state.lastResultDurationMs = state.durationMs;
	state.lastResultOutputPad = ctx.outputPad;
	state.lastResultExpandKey = toolExpandKey(ctx);
	let drawn = isDensity() ? component : withOutputPad(component, ctx.outputPad);
	if (name !== "codemode" || options.isPartial || !watchNested) return drawn;
	// The host can deliver a final nested snapshot (or a cancelled child's end)
	// after the parent's result. Read through at draw time, not only on updateResult.
	let revision = nestedSummaries.revision(ctx.toolCallId);
	return {
		render(width) {
			const next = nestedSummaries.revision(ctx.toolCallId);
			if (next !== revision) {
				revision = next;
				drawn = renderRowResult(name, result, options, theme, { ...ctx, lastComponent: undefined }, author, false);
			}
			return drawn.render(width);
		},
		invalidate() { drawn.invalidate(); },
	};
}

/**
 * Compact renderers for one row of a tool this extension did not register. The
 * author's result renderer still draws the expanded body; the row chrome, status,
 * and collapse behavior match the built-ins.
 */
function asToolArgs(value: unknown): ToolArgs {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as ToolArgs)
		: {};
}

let authorStates = new WeakMap<object, { state: RowState; component?: Component }>();
function createCustomRenderers(name: string, author: ToolDefinition<any, any, any> | undefined): RowRenderers {
	// Pi hands both renderers the row's own state object, which belongs to the tool's
	// author. Compact bookkeeping is kept here so neither side overwrites the other.
	const slot = (ctx: RenderContext<any>) => {
		let value = authorStates.get(ctx.state);
		if (!value) authorStates.set(ctx.state, value = { state: {} });
		return value;
	};
	const own = (ctx: RenderContext<any>): RenderContext => ({ ...ctx, args: asToolArgs(ctx.args), state: slot(ctx).state });
	return {
		renderCall: (args, theme, ctx) => renderRowCall(name, asToolArgs(args), theme, own(ctx)),
		renderResult: (result, options, theme, ctx) => {
			/* Встроенный codemode рендерится напрямую через наш рендерер плотности, чтобы при раскрытии не терять исходный JS-скрипт. */
			const authorRenderer = hasAuthorRenderers(name, author) ? author?.renderResult : undefined;
			const renderAuthorResult = authorRenderer
				? (expanded: boolean) => {
					const value = slot(ctx);
					// Compact owns the outer margin and the result rail. An author
					// renderer is embedded content, not another host-padded shell.
					// Leave the field absent on legacy hosts.
					try {
						value.component = authorRenderer(result, { ...options, expanded }, theme, {
							...ctx, lastComponent: value.component, ...((ctx as { outputPad?: number }).outputPad === undefined ? {} : { outputPad: 0 }),
						});
					} finally {
						// Compact owns animation; a delegated native codemode preview
						// must not leave a second clock when later collapsed.
						syncNativeToolTimer({ rendererState: ctx.state }, name, author, false);
					}
					return value.component;
				}
				: undefined;
			return renderRowResult(name, result, options, theme, own(ctx), renderAuthorResult);
		},
	};
}

// Renderer resolvers may run repeatedly for the same call, notably HTML export.
let builtinStates = new WeakMap<object, RowState>();
const compactRendererDefinitions = new WeakSet<object>();
function builtinContext(ctx: RenderContext): RenderContext {
	let state = builtinStates.get(ctx.state);
	if (!state) builtinStates.set(ctx.state, state = {});
	return { ...ctx, args: asToolArgs(ctx.args), state };
}

/** UI-only routing: never register, activate, or replace model-facing tools. */
function resolveCustomRow(row: ToolRow): RowRenderers | undefined {
	if (runtime.config.style === "off") return undefined;
	const customTools = runtime.config.custom_tools;
	const isCoreBuiltin = SUPPORTED_TOOL_SET.has(row.toolName) && CORE_RENDERER_TOOLS.has(row.toolName);
	if (
		SUPPORTED_TOOL_SET.has(row.toolName) &&
		(isCoreBuiltin ||
			!row.toolDefinition ||
			compactRendererDefinitions.has(row.toolDefinition) ||
			(row.toolDefinition.renderResult && compactRendererDefinitions.has(row.toolDefinition.renderResult)) ||
			!hasAuthorRenderers(row.toolName, row.toolDefinition))
	) {
		if (!runtime.config.tools.includes(row.toolName as CompactToolName)) return undefined;
		/* Для ключевых инструментов даже при наличии провайдерской обёртки рендерера
		   приоритет всегда за нативным представлением @conarti/pi-ui. */
		const renderers: RowRenderers = {
			renderCall: (args, theme, ctx) => renderRowCall(row.toolName, asToolArgs(args), theme, builtinContext(ctx as RenderContext)),
			renderResult: (result, options, theme, ctx) => renderRowResult(row.toolName, result, options, theme, builtinContext(ctx as RenderContext)),
		};
		compactRendererDefinitions.add(renderers);
		compactRendererDefinitions.add(renderers.renderResult);
		return renderers;
	}
	const isCoreCodemode =
		row.toolName === "codemode" && !customTools.exclude.includes("codemode");
	if (!isCoreCodemode && (!customTools.enabled || customTools.exclude.includes(row.toolName))) {
		return undefined;
	}
	const renderers = createCustomRenderers(row.toolName, row.toolDefinition);
	if (isCoreCodemode) {
		compactRendererDefinitions.add(renderers);
		compactRendererDefinitions.add(renderers.renderResult);
	}
	return renderers;
}

type RendererAPI = ExtensionAPI & {
	registerToolRenderer?: (resolver: (name: string, next: () => ToolDefinition<any, any, any> | undefined) => ToolDefinition<any, any, any> | undefined) => void;
};
let publicRendering = false;
let sessionReady = false;
let publicBases = new WeakMap<object, ToolDefinition<any, any, any> | undefined>();
let publicOwners = new WeakMap<object, { call?: unknown; result?: unknown }>();
function publicRowDefinition(name: string, base: ToolDefinition<any, any, any> | undefined): ToolDefinition<any, any, any> | undefined {
	// Preserve next()'s result exactly once the session's configuration is known.
	let config: unknown;
	let decision: RowRenderers | undefined;
	const decide = () => {
		if (config !== runtime.config) {
			config = runtime.config;
			decision = resolveCustomRow({ toolName: name, toolDefinition: base });
		}
		return decision;
	};
	if (!decide() && (sessionReady || !base)) return base;
	const context = (ctx: Parameters<RowRenderers["renderCall"]>[2], kind: "call" | "result", render: unknown): typeof ctx => {
		let owner = publicOwners.get(ctx.state);
		if (!owner) publicOwners.set(ctx.state, owner = {});
		const changed = owner[kind] !== render;
		owner[kind] = render;
		return changed ? { ...ctx, lastComponent: undefined } : ctx;
	};
	const call: RowRenderers["renderCall"] = (args, theme, ctx) => {
		const render = decide()?.renderCall ?? base?.renderCall;
		return render!(args, theme, context(ctx, "call", render));
	};
	const result: RowRenderers["renderResult"] = (value, options, theme, ctx) => {
		const render = decide()?.renderResult ?? base?.renderResult;
		return render!(value, options, theme, context(ctx, "result", render));
	};
	const definition = {
		get renderShell() { return decide() ? "self" : base?.renderShell ?? "default"; },
		get renderCall() { return decide()?.renderCall || base?.renderCall ? call : undefined; },
		get renderResult() { return decide()?.renderResult || base?.renderResult ? result : undefined; },
	} as ToolDefinition<any, any, any>;
	publicBases.set(definition, base);
	return definition;
}
let legacyResolver: ((row: ToolRow) => RowRenderers | undefined) | undefined;
let refreshTranscriptRows: ((failures: UIFailure[]) => void) | undefined;
function invalidateRowDecisions(failures: UIFailure[]): void {
	if (!publicRendering) {
		legacyResolver = (row) => resolveCustomRow(row);
		setRowResolver(legacyResolver);
	}
	refreshTranscriptRows?.(failures);
}

function configure(_pi: ExtensionAPI, cwd?: string, projectTrusted = false, failures: UIFailure[] = []): void {
	const resolvedCwd = cwd ?? process.cwd();
	const config = loadEffectiveConfig(resolvedCwd, projectTrusted);
	const signature = JSON.stringify([resolvedCwd, config]);
	if (signature === registeredConfiguration) return;
	runtime.configure(config);
	registeredConfiguration = signature;
	invalidateRowDecisions(failures);
}

/**
 * Apply a style saved by /compact-tools without reloading Pi. The compact, Claude, and
 * Codex styles share every tool registration and read the style as they draw, so the
 * configuration is swapped and each tool row on screen is drawn again, a running one
 * included. Thinking and working overrides can also change live; other configuration
 * changes require a reload.
 */
function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
	return a.length === b.length && a.every((item, idx) => item === b[idx]);
}

function sameAutoCompact(
	a: CompactToolsConfig["auto_compact"],
	b: CompactToolsConfig["auto_compact"],
): boolean {
	const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
	for (const key of keys) {
		if (a[key] !== b[key]) return false;
	}
	return true;
}

function canSwitchLive(next: CompactToolsConfig, current: CompactToolsConfig): boolean {
	return (
		next.mode === current.mode &&
		next.previewLines === current.previewLines &&
		sameStringArray(next.tools, current.tools) &&
		sameAutoCompact(next.auto_compact, current.auto_compact) &&
		next.custom_tools.enabled === current.custom_tools.enabled &&
		next.custom_tools.auto_compact === current.custom_tools.auto_compact &&
		sameStringArray(next.custom_tools.exclude, current.custom_tools.exclude)
	);
}

function applyStyle(cwd: string, trusted: boolean, failures: UIFailure[]): boolean {
	const config = loadEffectiveConfig(cwd, trusted);
	const current = runtime.config;
	if (!canSwitchLive(config, current)) {
		return false;
	}
	runtime.configure(config);
	registeredConfiguration = JSON.stringify([cwd, config]);
	invalidateRowDecisions(failures);
	return true;
}

/** Note the calls an assistant message makes, as Pi reads them to make their rows. */
function noteCalls(message: unknown): void {
	// Only a run's own updates announce calls; the check is cheap enough for every update.
	const content = (message as { role?: string; content?: unknown }).role === "assistant"
		? (message as { content?: unknown }).content
		: undefined;
	if (!Array.isArray(content)) return;
	for (const block of content) {
		if (block?.type === "toolCall" && typeof block.id === "string") runtime.noteCall(block.id);
	}
}

/**
 * Whether another tool made the call through `ctx.executeTool()`, as codemode scripts
 * do. Pi 0.99 marks such calls with `parentToolCallId`; older Pi never makes them.
 */
function madeByTool(event: object): boolean {
	return typeof (event as { parentToolCallId?: unknown }).parentToolCallId === "string";
}

export function registerToolCallsFeature(pi: ExtensionAPI): void {
	// The cached factory is invoked again after session replacement and reload.
	// Reset configuration memoization, but never change the host's tool registry.
	registeredConfiguration = undefined;
	refreshTranscriptRows = undefined;
	sessionReady = false;
	publicOwners = new WeakMap();
	publicBases = new WeakMap();
	const thinkingCycle = new ThinkingCycleController(pi, () => runtime.config.style !== "off" && runtime.config.thinking);
	const progress = new ProgressController(pi);
	const viewport = new ViewportKeeper();
	const silent = new SilentModeController(pi, () => {});
	const groups = new ToolGroupController(runtime);
	builtinStates = new WeakMap();
	authorStates = new WeakMap();
	const rendererAPI = pi as RendererAPI;
	publicRendering = typeof rendererAPI.registerToolRenderer === "function";
	const customRowsAvailable = publicRendering || installToolRowPatch();
	if (publicRendering) {
		/* Хост сам переключает раскрытие только после первого результата. */
		hookMethod(ToolExecutionComponent.prototype, "handleMouse", "density.pendingCallClick", (self, args, original) => {
			const event = args[0] as TuiMouseEvent;
			if (sessionReady && isDensity() && !self.result && self.getRenderShell() === "self" &&
				event.y === 1 && event.type === "click" && event.button === "left") {
				self.setExpanded(!self.expanded);
				return { handled: true, render: true };
			}
			return original.apply(self, args);
		});
		setRowResolver(undefined);
		rendererAPI.registerToolRenderer!((name, next) => {
			const base = next();
			return publicRowDefinition(name, base as ToolDefinition<any, any, any> | undefined);
		});
	} else invalidateRowDecisions([]);
	const transcript = createTranscriptRenderer({
		runtime, publicRendering, resolve: resolveCustomRow, definition: publicRowDefinition,
		unwrap: (current) => current && publicBases.has(current) ? publicBases.get(current) : current,
	});
	refreshTranscriptRows = transcript.refresh;
	let customRowsWarned = false;
	let sessionContext: ExtensionContext | undefined;
	const reportFailures = (ctx: ExtensionContext | undefined, failures: UIFailure[]) => {
		if (ctx && failures.length > 0) {
			const operations = [...new Set(failures.map(failure => failure.operation))].join(", ");
			const message = `Compact tools: UI refresh/cleanup failed (${operations}). The selected style is saved; affected UI may need /reload.`;
			try { ctx.ui.notify(message, "warning"); }
			catch (error) { console.warn(message, "UI notification also failed:", error); }
		}
	};
	const enableUI = (ctx: ExtensionContext, reload: boolean, resume: boolean, failures: UIFailure[], host?: HostRuntimeHandle) => {
		const resolvedHost = host ?? getActiveHostRuntime();
		// Observe relayout keys before the thinking controller consumes them.
		attemptUI(failures, "viewport bind", () => viewport.bind(ctx, resolvedHost));
		if (runtime.config.working) attemptUI(failures, "progress bind", () => progress.bind(ctx, resume));
		if (runtime.config.thinking) attemptUI(failures, "thinking bind", () => thinkingCycle.bind(ctx));
		attemptUI(failures, "silent bind", () => silent.bind(ctx, runtime.config.mode, reload, resume, resolvedHost));
		attemptUI(failures, "groups bind", () => groups.bind(ctx, resolvedHost));
		transcript.bind(ctx, failures, resolvedHost);
	};
	// One ownership/cleanup inventory for live off, session replacement and shutdown.
	// Each action is independent: a host failure must not skip later cleanup steps.
	const detachUI = (options: { preservePhase?: boolean; restoreNative?: boolean; clearTimings?: boolean }, failures: UIFailure[]) => {
		attemptUI(failures, "thinking cleanup", () => thinkingCycle.dispose(options.restoreNative));
		attemptUI(failures, "progress cleanup", () => progress.dispose(options.preservePhase));
		attemptUI(failures, "silent cleanup", () => silent.dispose());
		attemptUI(failures, "groups cleanup", () => groups.dispose());
		attemptUI(failures, "viewport cleanup", () => viewport.dispose());
		attemptUI(failures, "animation cleanup", () => runtime.reset(options.clearTimings === true));
		attemptUI(failures, "renderer cleanup", () => transcript.detach());
	};
	const handleLiveSwitch = (cwd: string, trusted: boolean, ctx: ExtensionContext): boolean => {
		const failures: UIFailure[] = [];
		const wasOff = runtime.config.style === "off";
		const wasThinking = runtime.config.thinking;
		const wasWorking = runtime.config.working;
		if (!applyStyle(cwd, trusted, failures)) return false;
		const uiContext = sessionContext ?? ctx;
		if (uiContext.mode === "tui") {
			if (runtime.config.style === "off") detachUI({ preservePhase: true, restoreNative: true }, failures);
			else if (wasOff) enableUI(uiContext, true, true, failures);
			else {
				if (runtime.config.thinking !== wasThinking) {
					if (runtime.config.thinking) attemptUI(failures, "thinking bind", () => thinkingCycle.bind(uiContext));
					else attemptUI(failures, "thinking cleanup", () => thinkingCycle.dispose(true));
				}
				if (runtime.config.working !== wasWorking) {
					if (runtime.config.working) attemptUI(failures, "progress bind", () => progress.bind(uiContext, true));
					else attemptUI(failures, "progress cleanup", () => progress.dispose(true));
				}
			}
			// Off->off has no attached thinking context to restore the native label.
			if (wasOff && runtime.config.style === "off") attemptUI(failures, "native thinking", () => uiContext.ui.setHiddenThinkingLabel());
		}
		reportFailures(uiContext, failures);
		return true;
	};
	registerDensityCommand(pi, () => runtime.config, handleLiveSwitch);
	registerCompactToolsCommand(pi, () => runtime.config, handleLiveSwitch);
	setLiveToolDensityListener((preset) => {
		setSessionStyleOverride({ style: "density", density: preset });
		const activeCtx = sessionContext ?? getActiveHostRuntime()?.ctx;
		if (activeCtx) {
			handleLiveSwitch(activeCtx.cwd, activeCtx.isProjectTrusted(), activeCtx);
		}
	});
	// Configure UI routing before Pi rebuilds transcript rows. Tool declarations
	// and the active loadout must remain exactly as the host selected them.
	const cwd = process.cwd();
	const lastTrust = (globalThis as TrustSlot)[TRUST_KEY];
	configure(pi, cwd, lastTrust?.cwd === realDirectory(cwd) && lastTrust.trusted);
	pi.on("session_start", async (event, ctx) => {
		const failures: UIFailure[] = [];
		detachUI({ restoreNative: true }, failures);
		sessionContext = ctx;
		activeModuleSessionContext = ctx;
		if (event.reason !== "reload") {
			setSessionStyleOverride(undefined);
			runtime.clearTimings();
			nestedSummaries.clear();
		}
		const branch = ctx.sessionManager?.getBranch?.();
		if (Array.isArray(branch)) nestedSummaries.restoreBranch(branch);
		// Rows restored from the session are drawn next; while idle none of them is running.
		if (typeof ctx.isIdle === "function") runtime.setBusy(!ctx.isIdle());
		const trusted = ctx.isProjectTrusted();
		(globalThis as TrustSlot)[TRUST_KEY] = { cwd: realDirectory(ctx.cwd), trusted };
		configure(pi, ctx.cwd, trusted, failures);
		sessionReady = true;
		const host = ctx.mode === "tui" ? (getActiveHostRuntime() ?? (await acquireHostRuntime(ctx))) : undefined;
		if (ctx.mode === "tui" && runtime.config.style !== "off") {
			enableUI(ctx, event.reason === "reload", false, failures, host);
			if ((runtime.config.custom_tools.enabled || runtime.config.tools.length > 0) && !customRowsAvailable && !customRowsWarned) {
				customRowsWarned = true;
				ctx.ui.notify("Compact tool rendering is unavailable in this version of Pi", "warning");
			}
		} else if (ctx.mode === "tui") {
			// Startup-off also reconciles rows built using provisional/trusted config,
			// but never attaches animation or the compact controllers.
			transcript.reconcileOnce(ctx, failures, host);
		}
		reportFailures(ctx, failures);
	});
	// /tree changes the branch without session_start. Fill sibling-branch records
	// before Pi rebuilds its transcript, while retaining richer same-process deltas.
	pi.on("session_tree", (_event, ctx) => {
		const branch = ctx.sessionManager?.getBranch?.();
		if (Array.isArray(branch)) nestedSummaries.restoreBranch(branch);
		runtime.repaint();
	});
	pi.on("agent_start", () => runtime.setBusy(true));
	pi.on("agent_end", () => runtime.setBusy(false));
	pi.on("agent_settled", () => runtime.setBusy(false));
	// The calls of the run going on, read from each update as Pi reads them to make
	// their rows, and told to extensions before Pi makes them.
	pi.on("message_update", (event) => noteCalls(event.message));
	// Notification-only: read the host's nested record without changing any message.
	pi.on("message_end", (event) => {
		if (nestedSummaries.restore(event.message)) runtime.repaint();
	});
	pi.on("tool_execution_start", (event, ctx) => {
		if (madeByTool(event)) {
			nestedSummaries.note(event, false);
			return;
		}
		if (event.toolName === "write") {
			runtime.captureWriteBaseline(
				event.toolCallId,
				(event as { args?: unknown }).args,
				ctx?.cwd ?? sessionContext?.cwd ?? getActiveHostRuntime()?.ctx.cwd,
			);
		}
		nestedSummaries.begin(event.toolCallId, event.toolName);
		runtime.noteCall(event.toolCallId);
		runtime.noteExecutionStart(event.toolCallId);
	});
	pi.on("tool_execution_end", (event) => {
		if (madeByTool(event)) {
			if (nestedSummaries.note(event, true)) runtime.repaint();
			return;
		}
		nestedSummaries.finish(event.toolCallId);
		runtime.noteExecutionEnd(event.toolCallId, (event as { durationMs?: number }).durationMs);
	});
	pi.on("session_shutdown", (event) => {
		const failures: UIFailure[] = [];
		detachUI({ clearTimings: event.reason !== "reload" }, failures);
		reportFailures(sessionContext, failures);
		sessionContext = undefined;
		activeModuleSessionContext = undefined;
		setLiveToolDensityListener(undefined);
		if (event.reason !== "reload") {
			setSessionStyleOverride(undefined);
			nestedSummaries.clear();
		}
		// A reload that keeps the extension sets it again before Pi rebuilds the transcript.
		if (legacyResolver) clearRowResolver(legacyResolver);
		refreshTranscriptRows = undefined;
	});
}
