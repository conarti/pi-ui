import type { AgentToolResult, Theme } from "@earendil-works/pi-coding-agent";
import {
	getCapabilities,
	getImageDimensions,
	imageFallback,
	stripTerminalSequences,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
	type Component,
} from "@earendil-works/pi-tui";
import {
	getAnimationElapsedMs,
	paintGlimmerSweepText,
	sampleBreathingWaveRgb,
} from "../../shared/animation-scheduler.ts";
import {
	EMPTY_RENDER_LINES, formatCompactDuration, getActiveGlobalTheme, isLightTheme, themeFgRgb, type RgbTuple,
} from "../../shared/ansi.ts";
import { computeOuterCanvasMargin } from "../../shared/host-margins.ts";
import { getActiveHostRuntime } from "../../shared/host-runtime.ts";
import { markSelectionChrome } from "../../shared/selection-copy.ts";
import { TOOL_DIAMOND, normalizeLineEndings, type RowStatus } from "./core.ts";
import {
	formatAllGroupedSummary,
	formatExploredSummary,
} from "./group-core.ts";
import {
	classifyExploration,
	extractCommandOutput,
	formatCodemodeCallLines,
	isReadTextResult,
	pathOf,
	readStartLine,
	sliceHeadTailPreview,
	splitReadFooter,
	summarizeCustomArguments,
} from "./invocation.ts";
import {
	railComponent,
	renderArguments,
	renderCodeView,
	renderOutput,
	renderTailDiff,
	trimDiffContext,
	type CodeDiffLine,
} from "./layout.ts";
import { buildStepHeaderParts } from "./step-summaries.ts";
import type { RowResultSnapshot, RowState, ToolArgs, ToolDensity } from "./types.ts";

export {
	classifyExploration,
	extractCommandOutput,
	formatAllGroupedSummary,
	formatExploredSummary,
	sliceHeadTailPreview,
};

export interface DensityPalette {
	readonly theme: Theme;
	readonly light: boolean;
	readonly key: string;
	heading(text: string, status: RowStatus, expanded: boolean, target?: string): string;
	target(text: string, expanded: boolean): string;
	dim(text: string): string;
	body(text: string): string;
	rail(text: string): string;
}

function paintDensityWaveGlyph(theme: Theme, light: boolean, row: number, glyph: string): string {
	const rgb = sampleBreathingWaveRgb(row, { theme, light });
	return themeFgRgb(theme, rgb, glyph);
}

function paintHeadingIcon(theme: Theme, light: boolean, status: RowStatus, expanded: boolean): string {
	if (status === "error") return theme.fg("error", TOOL_DIAMOND);
	const rgb: RgbTuple =
		expanded && status === "success"
			? light
				? [37, 99, 235]
				: [97, 175, 239]
			: light
				? [112, 128, 152]
				: [92, 110, 136];
	return themeFgRgb(theme, rgb, TOOL_DIAMOND);
}

function paintHeadingTitle(
	theme: Theme,
	light: boolean,
	text: string,
	status: RowStatus,
	expanded: boolean,
): string {
	if (status === "error") return theme.fg("error", expanded ? theme.bold(text) : text);
	if (expanded) {
		return theme.bold(themeFgRgb(theme, light ? [24, 48, 82] : [172, 194, 222], text));
	}
	return themeFgRgb(theme, light ? [68, 86, 112] : [136, 154, 178], text);
}

interface CachedDensityPaletteEntry {
	readonly light: boolean;
	readonly colorMode: string;
	readonly fgText: string;
	readonly palette: DensityPalette;
}

const densityPaletteCache = new WeakMap<Theme, CachedDensityPaletteEntry>();

export function densityPalette(fallbackTheme: Theme): DensityPalette {
	const theme = getActiveGlobalTheme(fallbackTheme);
	const light = isLightTheme(theme);
	const colorMode = theme.getColorMode?.() ?? "truecolor";
	const fgText = theme.getFgAnsi?.("text") ?? "";
	const cached = densityPaletteCache.get(theme);
	if (
		cached &&
		cached.light === light &&
		cached.colorMode === colorMode &&
		cached.fgText === fgText
	) {
		return cached.palette;
	}
	const themeName = typeof Reflect.get(theme, "name") === "string" ? String(Reflect.get(theme, "name")) : "";
	const key = `${light ? "light" : "dark"}:${colorMode}:${themeName}:${fgText}`;

	const paintTarget = (text: string, expanded: boolean): string =>
		themeFgRgb(
			theme,
			light ? (expanded ? [29, 78, 216] : [56, 78, 108]) : expanded ? [145, 195, 248] : [148, 168, 196],
			text,
		);

	const palette: DensityPalette = {
		theme,
		light,
		key,
		target: paintTarget,
		heading(text: string, status: RowStatus, expanded: boolean, target?: string): string {
			if (status === "running") {
				const heading = `${TOOL_DIAMOND} ${text}${target ? ` ${target}` : ""}`;
				return theme.bold(paintGlimmerSweepText(heading, { theme, light }));
			}
			const icon = paintHeadingIcon(theme, light, status, expanded);
			const title = paintHeadingTitle(theme, light, text, status, expanded);
			const detail = target ? ` ${paintTarget(target, expanded)}` : "";
			return `${icon} ${title}${detail}`;
		},
		dim(text: string): string {
			return themeFgRgb(theme, light ? [124, 140, 164] : [84, 100, 124], text);
		},
		body(text: string): string {
			return themeFgRgb(theme, light ? [72, 90, 116] : [128, 144, 168], text);
		},
		rail(text: string): string {
			return themeFgRgb(theme, light ? [124, 140, 164] : [84, 100, 124], text);
		},
	};
	densityPaletteCache.set(theme, { light, colorMode, fgText, palette });
	return palette;
}

export function formatDensityDuration(durationMs: number | undefined): string | undefined {
	if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs < 0) return undefined;
	return formatCompactDuration(durationMs);
}

function durationFromState(state: RowState, running: boolean): string | undefined {
	if (!running && state.durationMs !== undefined) return formatDensityDuration(state.durationMs);
	if (state.startedAt === undefined) return undefined;
	const elapsed = (running ? Date.now() : (state.endedAt ?? Date.now())) - state.startedAt;
	if (running && elapsed < 1000) return undefined;
	return formatDensityDuration(elapsed);
}

export function isCommandLikeTool(name: string): boolean {
	return name === "bash" || name === "powershell" || name === "codemode";
}

function formatWrappedShellCommandRows(
	rawCommand: string,
	pal: DensityPalette,
	rail: string,
	avail: number,
): string[] {
	const cleaned = normalizeLineEndings(stripTerminalSequences(rawCommand)).trimEnd();
	if (!cleaned) return [];
	const wrapWidth = Math.max(1, avail - 2);
	const out: string[] = [];
	const logicalLines = cleaned.split("\n");
	for (let lineIdx = 0; lineIdx < logicalLines.length; lineIdx++) {
		const logical = logicalLines[lineIdx]!;
		const chunks = logical.length > 0 ? wrapTextWithAnsi(logical, wrapWidth) : [""];
		for (let chunkIdx = 0; chunkIdx < chunks.length; chunkIdx++) {
			const prefix = lineIdx === 0 && chunkIdx === 0 ? "$ " : "  ";
			out.push(`${rail}${pal.target(`${prefix}${chunks[chunkIdx]!}`, true)}`);
		}
	}
	return out;
}

function expandedCommandRows(
	name: string,
	args: ToolArgs,
	pal: DensityPalette,
	rail: string,
	width: number,
): string[] {
	if ((name === "bash" || name === "powershell") && typeof args.command === "string") {
		return formatWrappedShellCommandRows(args.command, pal, rail, Math.max(1, width - 5));
	}
	if (name === "codemode" && typeof args.code === "string" && args.code.trim()) {
		return [...(renderCodeView(args.code, "script.js", pal.theme, { rail })?.render(width) ?? [])];
	}
	return [];
}

function renderNonGraphicImages(
	result: AgentToolResult<unknown>,
	pal: DensityPalette,
	rail: string,
	avail: number,
): string[] {
	const imgBlocks = result.content.filter(
		(item): item is { type: "image"; data: string; mimeType: string } =>
			item?.type === "image" &&
			typeof (item as { data?: unknown }).data === "string" &&
			typeof (item as { mimeType?: unknown }).mimeType === "string",
	);
	return imgBlocks.flatMap(({ data, mimeType }) =>
		wrapTextWithAnsi(imageFallback(mimeType, getImageDimensions(data, mimeType) ?? undefined), avail).map(
			(line) => `${rail}${pal.dim(line)}`,
		),
	);
}

interface ParentheticalMetaInput {
	readonly pal: DensityPalette;
	readonly status: RowStatus;
	readonly state: RowState;
	readonly name: string;
	readonly liveNestedSummary?: string;
}

function formatSettledEditMeta(
	pal: DensityPalette,
	changes: { readonly added: number; readonly removed: number },
	duration?: string,
): string {
	const added = pal.theme.fg("toolDiffAdded", `+${changes.added}`);
	const removed = pal.theme.fg("toolDiffRemoved", `-${changes.removed}`);
	const durSuffix = duration ? pal.dim(` · ${duration}`) : "";
	return ` ${pal.dim("(")}${added}${pal.dim(" ")}${removed}${durSuffix}${pal.dim(")")}`;
}

function formatSettledGeneralMeta(
	pal: DensityPalette,
	name: string,
	snapshot: RowResultSnapshot | undefined,
	duration: string | undefined,
	liveNestedSummary: string | undefined,
): string {
	const resolvedNested = liveNestedSummary ?? snapshot?.nestedSummary;
	const suppressInternalLineCount = name === "codemode" && Boolean(resolvedNested);
	const parts: string[] = [];
	if (snapshot?.lineSummary && !suppressInternalLineCount) parts.push(snapshot.lineSummary);
	if (duration) parts.push(duration);
	const base = parts.length > 0 ? ` ${pal.dim(`(${parts.join(" · ")})`)}` : "";
	const nested = resolvedNested ? `${pal.dim(" · ")}${resolvedNested}` : "";
	return base + nested;
}

function formatParentheticalMeta(input: ParentheticalMetaInput): string {
	const { pal, status, state, name, liveNestedSummary } = input;
	const running = status === "running";
	const duration = durationFromState(state, running);
	if (running) return duration ? ` ${pal.dim(`(${duration})`)}` : "";

	const snapshot = state.resultSnapshot;
	if (status === "error") {
		const parts = [snapshot?.exitCode !== undefined ? `exit ${snapshot.exitCode}` : "failed"];
		if (duration) parts.push(duration);
		return ` ${pal.dim(`(${parts.join(" · ")})`)}`;
	}
	if ((name === "edit" || name === "write") && snapshot?.changes) {
		return formatSettledEditMeta(pal, snapshot.changes, duration);
	}
	return formatSettledGeneralMeta(pal, name, snapshot, duration, liveNestedSummary);
}

/**
 * Мемоизирует отрендеренный массив строк с уже применённым левым отступом, возвращая
 * ту же самую ссылку `string[]` при неизменном ключе и ширине (ADR-0008).
 */
class DensityLiveLines implements Component {
	private cache?: { key: string; width: number; lines: string[] };

	constructor(
		private readonly computeKey: (width: number, pal: DensityPalette) => string,
		private readonly draw: (width: number, pal: DensityPalette) => string[],
		private readonly fallbackTheme: Theme,
	) {}

	render(width: number): string[] {
		if (width <= 0) return EMPTY_RENDER_LINES;
		const outer = computeOuterCanvasMargin(width);
		const leftPad = outer + 1;
		const safeWidth = Math.max(1, width - leftPad - outer);
		const pal = densityPalette(this.fallbackTheme);
		const key = `${pal.key}|${this.computeKey(safeWidth, pal)}`;
		if (!this.cache || this.cache.key !== key || this.cache.width !== width) {
			const margin = " ".repeat(leftPad);
			const raw = this.draw(safeWidth, pal);
			this.cache = {
				key,
				width,
				lines: raw.map((line) => {
					const clipped = visibleWidth(line) > safeWidth ? truncateToWidth(line, safeWidth, "…") : line;
					return `${margin}${clipped}`;
				}),
			};
		}
		return this.cache.lines;
	}

	invalidate(): void {
		this.cache = undefined;
	}
}

function pendingDiffLines(name: string, args: ToolArgs): CodeDiffLine[] {
	const rows: CodeDiffLine[] = [];
	const append = (value: unknown, kind: "add" | "remove", hunk: number) => {
		if (typeof value !== "string" || value === "") return;
		const lines = normalizeLineEndings(value).replace(/\n$/u, "").split("\n");
		for (const [index, content] of lines.entries()) {
			rows.push({ kind, content, lineNumber: index + 1, hunk });
		}
	};
	if (name === "write") append(args.content, "add", 0);
	if (name === "edit") {
		const edits = Array.isArray(args.edits) ? args.edits : [args];
		for (const [hunk, edit] of edits.entries()) {
			if (!edit || typeof edit !== "object") continue;
			const rec = edit as Record<string, unknown>;
			append(rec.oldText, "remove", hunk);
			append(rec.newText, "add", hunk);
		}
	}
	return rows;
}

function expandedCallArguments(name: string, args: ToolArgs, status: RowStatus): ToolArgs {
	const omitted = new Set(["toolSummary", "toolAction"]);
	if (name === "bash" || name === "powershell") omitted.add("command");
	if (name === "codemode") omitted.add("code");
	if (status !== "error") {
		if (name === "write") omitted.add("content");
		if (name === "edit") {
			for (const key of ["edits", "oldText", "newText"]) omitted.add(key);
		}
	}
	return Object.fromEntries(Object.entries(args).filter(([key]) => !omitted.has(key)));
}

export interface RenderDensityCallOptions {
	readonly name: string;
	readonly args: ToolArgs;
	readonly theme: Theme;
	readonly state: RowState;
	readonly getStatus: () => RowStatus;
	readonly syncRunning: (running: boolean) => void;
	readonly getNestedSummary?: () => string | undefined;
	readonly getStepSummary?: () => string | undefined;
	readonly cwd?: string;
}

function snapshotCacheTokens(snap: RowResultSnapshot | undefined): string {
	if (!snap) return "0|||";
	const changes = snap.changes ? `${snap.changes.added}/${snap.changes.removed}` : "";
	return `1|${snap.exitCode ?? ""}|${changes}|${snap.lineSummary ?? ""}`;
}

function computeDensityCallCacheKey(
	options: RenderDensityCallOptions,
	resolveStepSummary: (status: RowStatus) => string | undefined,
	resolveHeader: (
		status: RowStatus,
		expanded: boolean,
		stepSummary: string | undefined,
	) => { verb: string; target: string },
): string {
	const { state, getStatus, syncRunning, getNestedSummary } = options;
	const status = getStatus();
	syncRunning(status === "running");
	const expanded = state.expanded === true;
	const elapsedBucket = status === "running" ? String(getAnimationElapsedMs()) : "settled";
	const snap = state.resultSnapshot;
	const stepSummary = resolveStepSummary(status);
	const { verb, target } = resolveHeader(status, expanded, stepSummary);
	const liveNested = getNestedSummary?.() ?? snap?.nestedSummary ?? "";
	return [
		status,
		expanded ? "1" : "0",
		elapsedBucket,
		stepSummary ?? "",
		verb,
		target,
		state.durationMs ?? "",
		state.endedAt ?? "",
		snapshotCacheTokens(snap),
		liveNested,
	].join("|");
}

function formatCallHeadingLines(head: string, expanded: boolean, width: number): string[] {
	const lines =
		expanded && visibleWidth(head) > width
			? wrapTextWithAnsi(head, Math.max(1, width - 3)).map((chunk, idx) =>
					idx === 0 ? chunk : `   ${chunk}`,
				)
			: [truncateToWidth(head, width, "…")];
	if (!expanded && getActiveHostRuntime()?.isFullscreen) {
		lines[0] = markSelectionChrome(lines[0]!);
	}
	return lines;
}

function appendExpandedPendingDetails(
	lines: string[],
	options: RenderDensityCallOptions,
	status: RowStatus,
	pal: DensityPalette,
	width: number,
): void {
	const { name, args } = options;
	const rail = pal.rail("   │ ");
	if (status === "running" && (name === "edit" || name === "write")) {
		const preview = renderTailDiff(pendingDiffLines(name, args), pathOf(args), pal.theme, rail);
		if (preview) lines.push(...preview.render(width));
	}
	const details = expandedCallArguments(name, args, status);
	if (Object.keys(details).length > 0) {
		lines.push(...renderArguments(details, pal.theme, rail).render(width));
	}
}

export function renderDensityCall(options: RenderDensityCallOptions): Component {
	const { name, args, theme, state, getStatus, syncRunning, getNestedSummary, getStepSummary, cwd } = options;
	let syncedRunning: boolean | undefined;
	const syncRunningIfChanged = (running: boolean) => {
		if (syncedRunning !== running) {
			syncedRunning = running;
			syncRunning(running);
		}
	};
	syncRunningIfChanged(getStatus() === "running");

	let settledSummary: string | undefined;
	const resolveStepSummary = (status: RowStatus): string | undefined => {
		if (status !== "running" && settledSummary !== undefined) {
			return settledSummary;
		}
		const summary = getStepSummary?.();
		if (status !== "running" && summary !== undefined) {
			settledSummary = summary;
		}
		return summary;
	};

	let settledHeaderCache:
		| {
				readonly status: RowStatus;
				readonly expanded: boolean;
				readonly stepSummary: string | undefined;
				readonly parts: { verb: string; target: string };
		  }
		| undefined;

	const resolveHeader = (
		status: RowStatus,
		expanded: boolean,
		stepSummary: string | undefined,
	) => {
		if (
			status !== "running" &&
			settledHeaderCache &&
			settledHeaderCache.status === status &&
			settledHeaderCache.expanded === expanded &&
			settledHeaderCache.stepSummary === stepSummary
		) {
			return settledHeaderCache.parts;
		}
		const parts = buildStepHeaderParts({
			name,
			args,
			status,
			rawPath: pathOf(args),
			stepSummary,
			cwd,
			expanded,
			summarizeCustomArgs: summarizeCustomArguments,
		});
		if (status !== "running") {
			settledHeaderCache = { status, expanded, stepSummary, parts };
		}
		return parts;
	};

	const cachedOptions: RenderDensityCallOptions = {
		...options,
		syncRunning: syncRunningIfChanged,
	};

	return new DensityLiveLines(
		() => computeDensityCallCacheKey(cachedOptions, resolveStepSummary, resolveHeader),
		(width, pal) => {
			const status = getStatus();
			const expanded = state.expanded === true;
			const { verb, target } = resolveHeader(status, expanded, resolveStepSummary(status));
			const meta = formatParentheticalMeta({
				pal,
				status,
				state,
				name,
				liveNestedSummary: getNestedSummary?.(),
			});
			const head = ` ${pal.heading(verb, status, expanded, target)}${meta}`;
			const lines = formatCallHeadingLines(head, expanded, width);
			const rail = pal.rail("   │ ");
			const hasSnapshot = state.resultSnapshot !== undefined;

			if (expanded && !hasSnapshot && isCommandLikeTool(name)) {
				lines.push(...expandedCommandRows(name, args, pal, rail, width));
			}
			if (status === "running" && isCommandLikeTool(name) && !hasSnapshot) {
				const bar = paintDensityWaveGlyph(pal.theme, pal.light, 1, "▎");
				lines.push(`   ${bar} ${pal.dim(truncateToWidth("Running…", Math.max(1, width - 5), "…"))}`);
			}
			if (expanded) appendExpandedPendingDetails(lines, options, status, pal, width);
			return lines;
		},
		theme,
	);
}

export interface RenderDensityResultOptions {
	readonly name: string;
	readonly args: ToolArgs;
	readonly result: AgentToolResult<unknown>;
	readonly snapshot: RowResultSnapshot;
	readonly theme: Theme;
	readonly state: RowState;
	readonly getDensity: () => ToolDensity;
	readonly canRun: () => boolean;
	readonly syncRunning: (running: boolean) => void;
	readonly author?: (expanded: boolean) => Component | undefined;
	readonly showImages?: boolean;
}

interface DrawDensityContext {
	readonly options: RenderDensityResultOptions;
	readonly width: number;
	readonly pal: DensityPalette;
	readonly rail: string;
	readonly avail: number;
}

function drawRunningDensityResult(ctx: DrawDensityContext): string[] {
	const { options, width, pal, rail, avail } = ctx;
	const { name, args, result, snapshot } = options;
	if (!isCommandLikeTool(name)) return [];
	const expanded = options.state.expanded === true;
	const cmdHeaderRows = expanded ? expandedCommandRows(name, args, pal, rail, width) : [];
	const lines = snapshot.extractedCmd?.lines ?? [];
	if (lines.length === 0) {
		const bar = paintDensityWaveGlyph(pal.theme, pal.light, 1, "▎");
		return [...cmdHeaderRows, `   ${bar} ${pal.dim(truncateToWidth("Running…", avail, "…"))}`];
	}
	if (expanded) {
		const detailsCalls = (
			result.details as { calls?: readonly { name?: unknown; args?: unknown; status?: unknown }[] } | undefined
		)?.calls;
		const expandedLines =
			name === "codemode" && (detailsCalls?.length ?? 0) > lines.length
				? formatCodemodeCallLines(detailsCalls)
				: lines;
		const renderedOut = renderOutput(expandedLines.join("\n"), pal.theme, snapshot.isError, rail);
		return [...cmdHeaderRows, ...(renderedOut?.render(width) ?? [])];
	}
	const sliced = sliceHeadTailPreview(lines);
	const entries: Array<{ text: string; dim?: boolean }> = [
		...sliced.head.map((t) => ({ text: t })),
		...(sliced.omitted > 0 ? [{ text: "…", dim: true }] : []),
		...sliced.tail.map((t) => ({ text: t })),
	];
	return entries.map((entry, idx) => {
		const bar = paintDensityWaveGlyph(pal.theme, pal.light, idx + 1, "▎");
		const painted = entry.dim ? pal.dim("…") : pal.body(truncateToWidth(entry.text, avail, "…"));
		return `   ${bar} ${painted}`;
	});
}

function drawCollapsedEditDiffPreview(ctx: DrawDensityContext, density: ToolDensity): string[] {
	if (density === "balanced" || density === "compact" || density === "grouped") return [];
	const { options, width, pal, rail } = ctx;
	const allLines = options.snapshot.diffLines ?? [];
	const hasContext = allLines.some((line) => line.kind === "context");
	const contextual = hasContext ? trimDiffContext(allLines, 2) : allLines;
	if (contextual.length === 0) return [];
	const maxPreview = 12;
	const fullPreview = renderTailDiff(contextual, pathOf(options.args), pal.theme, rail)?.render(width) ?? [];
	return fullPreview.length > maxPreview
		? [...fullPreview.slice(0, maxPreview), `${rail}${pal.dim("…")}`]
		: [...fullPreview];
}

function drawCollapsedCommandPreview(ctx: DrawDensityContext, density: ToolDensity): string[] {
	if (density !== "detailed") return [];
	const { options, pal, rail, avail } = ctx;
	const lines = options.snapshot.extractedCmd?.lines ?? [];
	if (lines.length === 0) return [];
	const sliced = sliceHeadTailPreview(lines);
	const entries: Array<{ text: string; dim?: boolean }> = [
		...sliced.head.map((t) => ({ text: t })),
		...(sliced.omitted > 0 ? [{ text: "…", dim: true }] : []),
		...sliced.tail.map((t) => ({ text: t })),
	];
	return entries.map((entry) => {
		if (entry.dim) return `${rail}${pal.dim("…")}`;
		const clipped = truncateToWidth(entry.text, avail, "…");
		return `${rail}${options.snapshot.isError ? pal.theme.fg("error", clipped) : pal.body(clipped)}`;
	});
}

function drawCollapsedDensityResult(ctx: DrawDensityContext, density: ToolDensity): string[] {
	const { options, width, pal, rail, avail } = ctx;
	const { name, result, snapshot, showImages = true } = options;

	if (snapshot.hasImages && !snapshot.isError) {
		return getCapabilities().images && showImages ? [] : renderNonGraphicImages(result, pal, rail, avail);
	}
	if ((name === "edit" || name === "write") && !snapshot.isError) {
		return drawCollapsedEditDiffPreview(ctx, density);
	}
	if (isCommandLikeTool(name)) return drawCollapsedCommandPreview(ctx, density);
	if (snapshot.isError && snapshot.failureReason) {
		return [truncateToWidth(`${rail}${pal.theme.fg("error", snapshot.failureReason)}`, width, "…")];
	}
	return [];
}

function drawExpandedCommandResult(ctx: DrawDensityContext): string[] {
	const { options, width, pal, rail, avail } = ctx;
	const { name, args, result, snapshot } = options;
	const outRows = expandedCommandRows(name, args, pal, rail, width);
	const detailsCalls = (result.details as { calls?: readonly { name?: unknown; args?: unknown; status?: unknown }[] } | undefined)?.calls;
	const nestedCallLines = name === "codemode" ? formatCodemodeCallLines(detailsCalls) : [];
	const lines = snapshot.extractedCmd?.lines ?? [];
	const linesAlreadyAreCalls =
		nestedCallLines.length > 0 &&
		lines.length === nestedCallLines.length &&
		lines.every((line, idx) => line === nestedCallLines[idx]);
	if (nestedCallLines.length > 0 && !linesAlreadyAreCalls) {
		for (const callLine of nestedCallLines) {
			for (const wrappedCall of wrapTextWithAnsi(callLine, Math.max(1, avail))) {
				outRows.push(`${rail}${pal.dim(wrappedCall)}`);
			}
		}
	}
	if (lines.length > 0) {
		const renderedOut = renderOutput(lines.join("\n"), pal.theme, snapshot.isError, rail);
		if (renderedOut) outRows.push(...renderedOut.render(width));
	} else if (!snapshot.isError && nestedCallLines.length === 0) {
		outRows.push(`${rail}${pal.dim("(no output)")}`);
	}
	return outRows;
}

function drawExpandedImageResult(ctx: DrawDensityContext): string[] {
	const { options, width, pal, rail, avail } = ctx;
	const { name, args, result, snapshot, showImages = true } = options;
	const outRows = expandedCommandRows(name, args, pal, rail, width);
	if (!getCapabilities().images || !showImages) {
		outRows.push(...renderNonGraphicImages(result, pal, rail, avail));
	}
	const textOut = renderOutput(snapshot.output, pal.theme, false, rail);
	if (textOut) outRows.push(...textOut.render(width));
	return outRows;
}

function drawExpandedReadResult(ctx: DrawDensityContext): string[] {
	const { options, width, pal, rail } = ctx;
	const { args, result, snapshot } = options;
	if (!snapshot.isError && isReadTextResult(result)) {
		const { body, footer } = splitReadFooter(snapshot.output);
		const view = renderCodeView(body, pathOf(args), pal.theme, {
			startLine: readStartLine(args.offset),
			footer,
			rail,
		});
		if (view) return [...view.render(width)];
	}
	return [...(renderOutput(snapshot.output, pal.theme, snapshot.isError, rail)?.render(width) ?? [])];
}

function drawExpandedAuthorOrPlain(ctx: DrawDensityContext): string[] {
	const { options, width, pal, rail } = ctx;
	const { snapshot, author } = options;
	if (author) {
		try {
			const comp = author(true);
			if (comp) {
				const rendered = railComponent(comp, pal.theme, rail).render(width);
				if (rendered.length > 0) return [...rendered];
			}
		} catch {
			/* При сбое стороннего рендерера возвращаем плоский текстовый вывод */
		}
	}
	return [...(renderOutput(snapshot.output, pal.theme, snapshot.isError, rail)?.render(width) ?? [])];
}

function drawExpandedDensityResult(ctx: DrawDensityContext): string[] {
	const { options, width, pal, rail } = ctx;
	const { name, args, snapshot } = options;

	if (snapshot.hasImages && !snapshot.isError) return drawExpandedImageResult(ctx);
	if (name === "read") return drawExpandedReadResult(ctx);
	if (name === "edit" || name === "write") {
		if (!snapshot.isError) {
			const fullDiff = renderTailDiff(snapshot.diffLines ?? [], pathOf(args), pal.theme, rail);
			if (fullDiff) return [...fullDiff.render(width)];
		}
		return [...(renderOutput(snapshot.output, pal.theme, snapshot.isError, rail)?.render(width) ?? [])];
	}
	if (isCommandLikeTool(name)) return drawExpandedCommandResult(ctx);
	return drawExpandedAuthorOrPlain(ctx);
}

export function renderDensityResult(options: RenderDensityResultOptions): Component {
	const { snapshot, theme, state, getDensity, canRun, syncRunning, showImages = true } = options;
	let syncedRunning: boolean | undefined;
	const syncRunningIfChanged = (running: boolean) => {
		if (syncedRunning !== running) {
			syncedRunning = running;
			syncRunning(running);
		}
	};
	return new DensityLiveLines(
		() => {
			const running = snapshot.isPartial && canRun();
			syncRunningIfChanged(running);
			const density = getDensity();
			const expanded = state.expanded === true;
			const usesLiveWave = running && (!expanded || (snapshot.extractedCmd?.lines.length ?? 0) === 0);
			const elapsedBucket = usesLiveWave ? String(getAnimationElapsedMs()) : "settled";
			const imgCap = getCapabilities().images ?? "none";
			return `${density}|${expanded ? "1" : "0"}|${running ? "1" : "0"}|${elapsedBucket}|${snapshot.nestedSummary ?? ""}|${imgCap}|${showImages ? "1" : "0"}`;
		},
		(width, pal) => {
			const running = snapshot.isPartial && canRun();
			const ctx: DrawDensityContext = {
				options,
				width,
				pal,
				rail: pal.rail("   │ "),
				avail: Math.max(1, width - 5),
			};
			if (running) return drawRunningDensityResult(ctx);
			if (!state.expanded) return drawCollapsedDensityResult(ctx, getDensity());
			return drawExpandedDensityResult(ctx);
		},
		theme,
	);
}
