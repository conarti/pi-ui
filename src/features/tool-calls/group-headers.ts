import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { computeOuterCanvasMargin } from "../../shared/fullscreen-layout.ts";
import { getActiveHostRuntime } from "../../shared/host-runtime.ts";
import { markSelectionChrome } from "../../shared/selection-copy.ts";
import { CLASSIC_RESULT_PREFIX } from "./classic-rows.ts";
import { formatDurationMs, type RowStatus } from "./core.ts";
import { densityPalette, formatDensityDuration, type DensityPalette } from "./density.ts";
import {
	TAIL_BULLET,
	TAIL_INDENT,
	TAIL_MARGIN,
	TAIL_PREVIEW_ROWS,
	TAIL_RESULT_PREFIX,
	exploreFailure,
	exploreLines,
	paintSegments,
	tailDisclosure,
	wrapSegments,
	type Segment,
} from "./exploration-tail.ts";
import { formatAllGroupedSummary } from "./group-core.ts";
import { getTextResult, shellOutcome, type ExploreAction } from "./invocation.ts";
import { paintIndicator } from "./palette.ts";
import type { ToolRuntime } from "./runtime.ts";
import type { CanRun, ToolRowLike } from "./grouping.ts";

export interface GroupPaint {
	readonly theme: Theme;
	readonly chrome: (text: string) => string;
	readonly key: string;
}

export interface GroupHeaderDrawContext {
	readonly rows: readonly ToolRowLike[];
	readonly width: number;
	readonly expanded: boolean;
	readonly paint: GroupPaint;
	readonly runtime: ToolRuntime;
	readonly canRun: CanRun;
	readonly memberStatus: (row: ToolRowLike, canRun: CanRun) => RowStatus;
	readonly expandHint: string;
	readonly summarizeClassic: (rows: readonly ToolRowLike[]) => string;
	readonly groupHint: (rows: readonly ToolRowLike[]) => string | undefined;
	readonly groupFailures: (rows: readonly ToolRowLike[]) => string[];
	readonly exploreOf: (row: ToolRowLike) => ExploreAction[] | undefined;
	readonly foldedThinkingCount: number;
}

function findLastRunningRow(
	rows: readonly ToolRowLike[],
	canRun: CanRun,
	memberStatus: (row: ToolRowLike, canRun: CanRun) => RowStatus,
): ToolRowLike | undefined {
	for (let index = rows.length - 1; index >= 0; index--) {
		if (memberStatus(rows[index]!, canRun) === "running") return rows[index];
	}
	return undefined;
}

function sumSettledDurationMs(
	rows: readonly ToolRowLike[],
	runtime: ToolRuntime,
): { totalMs: number; hasDuration: boolean } {
	let totalMs = 0;
	let hasDuration = false;
	for (const row of rows) {
		const explicitMs = row.result?.durationMs;
		const timing = runtime.timing(row.toolCallId);
		const rowMs =
			typeof explicitMs === "number" && Number.isFinite(explicitMs) && explicitMs >= 0
				? explicitMs
				: timing?.durationMs !== undefined
					? timing.durationMs
					: timing?.startedAt !== undefined && timing?.endedAt !== undefined
						? timing.endedAt - timing.startedAt
						: undefined;
		if (rowMs !== undefined) {
			totalMs += rowMs;
			hasDuration = true;
		}
	}
	return { totalMs, hasDuration };
}

function formatSettledDensityMeta(
	pal: DensityPalette,
	rows: readonly ToolRowLike[],
	runtime: ToolRuntime,
	foldedThoughts: number,
	failedCount: number,
): string {
	const allFailed = failedCount > 0 && failedCount === rows.length;
	const { totalMs, hasDuration } = sumSettledDurationMs(rows, runtime);
	const styledParts: string[] = [];
	if (foldedThoughts > 0) {
		styledParts.push(pal.dim(`${foldedThoughts} ${foldedThoughts === 1 ? "thought" : "thoughts"}`));
	}
	if (failedCount > 0) {
		styledParts.push(
			allFailed ? pal.dim(`${failedCount} failed`) : pal.theme.fg("error", `${failedCount} failed`),
		);
	}
	const dur = hasDuration ? formatDensityDuration(totalMs) : undefined;
	if (dur) styledParts.push(pal.dim(dur));
	return styledParts.length > 0
		? ` ${pal.dim("(")}${styledParts.join(pal.dim(" · "))}${pal.dim(")")}`
		: "";
}

function renderTailExploreDetails(
	rows: readonly ToolRowLike[],
	width: number,
	theme: Theme,
	exploreOf: (row: ToolRowLike) => ExploreAction[] | undefined,
): string[] {
	const calls = rows.map((row) => {
		const actions = exploreOf(row) ?? [];
		const failure =
			row.result && !row.isPartial
				? exploreFailure(row.toolName, getTextResult(row.result), row.result.isError === true, actions)
				: undefined;
		return { actions, failure };
	});
	const details: string[] = [];
	for (const line of exploreLines(calls)) {
		const verb = `${line.verb} `;
		const segments: Segment[] = line.parts.map((part) => ({
			text: part.text,
			color: part.dim ? "dim" : undefined,
		}));
		if (line.failure) {
			segments.push({ text: line.failure.text, color: line.failure.quiet ? "dim" : "error" });
		}
		const available = Math.max(1, width - visibleWidth(TAIL_INDENT) - verb.length);
		wrapSegments(segments, available, available).forEach((row, index) => {
			const lead = index === 0 ? theme.fg("accent", verb) : " ".repeat(verb.length);
			details.push(lead + paintSegments(row, theme));
		});
	}
	return details;
}

export function drawClassicGroupHeader(ctx: GroupHeaderDrawContext): string[] {
	const { rows, width, expanded, paint, runtime, canRun, memberStatus } = ctx;
	if (expanded && rows[0]?.expanded) return [];
	const { theme, chrome } = paint;
	const fit = (line: string) => truncateToWidth(line, Math.max(1, width), "…");
	const running = findLastRunningRow(rows, canRun, memberStatus);
	const statuses = rows.map((row) => memberStatus(row, canRun));
	const status: RowStatus = running
		? "running"
		: statuses.includes("error")
			? "error"
			: statuses.includes("pending")
				? "pending"
				: "success";
	const summary = ctx.summarizeClassic(rows);
	let title =
		status === "success"
			? `   ${chrome(summary)}`
			: ` ${paintIndicator(theme, status, runtime.frame)} ${theme.fg("toolTitle", summary)}`;
	if (running) {
		runtime.keepAnimating(running.toolCallId);
		const started = runtime.timing(running.toolCallId)?.startedAt;
		const elapsed = started === undefined ? 0 : Date.now() - started;
		title += `${elapsed >= 2000 ? chrome(` · ${formatDurationMs(elapsed)}`) : ""}…`;
	}
	if (!expanded) title += chrome(` ${ctx.expandHint}`);
	const lines = ["", fit(title)];
	const hintText = ctx.groupHint(rows);
	if (hintText) lines.push(fit(chrome(`${CLASSIC_RESULT_PREFIX}${hintText}`)));
	if (!expanded) {
		for (const failure of ctx.groupFailures(rows)) {
			lines.push(fit(chrome(CLASSIC_RESULT_PREFIX) + theme.fg("error", failure)));
		}
	}
	return lines;
}

function countTailGroupErrors(
	rows: readonly ToolRowLike[],
	statuses: readonly RowStatus[],
): { nonzeroExits: number; failed: number } {
	let nonzeroExits = 0;
	let failed = 0;
	rows.forEach((row, index) => {
		if (!row.result || row.isPartial) return;
		const exitCode =
			row.toolName === "bash" || row.toolName === "powershell"
				? shellOutcome(getTextResult(row.result)).exitCode
				: undefined;
		if (exitCode !== undefined) {
			if (exitCode !== 0) nonzeroExits++;
		} else if (statuses[index] === "error") {
			failed++;
		}
	});
	return { nonzeroExits, failed };
}

export function drawTailGroupHeader(ctx: GroupHeaderDrawContext): string[] {
	const { rows, width, expanded, paint, runtime, canRun, memberStatus, exploreOf } = ctx;
	if (expanded) return [];
	const { theme } = paint;
	const fit = (line: string) => truncateToWidth(line, Math.max(1, width), "…");
	const running = findLastRunningRow(rows, canRun, memberStatus);
	const statuses = rows.map((row) => memberStatus(row, canRun));
	if (running) runtime.keepAnimating(running.toolCallId);
	const bullet = running
		? paintIndicator(theme, "running", runtime.frame, TAIL_BULLET)
		: statuses.includes("pending")
			? paintIndicator(theme, "pending", 0, TAIL_BULLET)
			: theme.fg("dim", TAIL_BULLET);

	const { nonzeroExits, failed } = countTailGroupErrors(rows, statuses);
	let head = `${TAIL_MARGIN}${bullet} ${theme.bold(running ? "Exploring" : "Explored")}`;
	if (nonzeroExits > 0) {
		head += theme.bold(` · ${nonzeroExits} ${nonzeroExits === 1 ? "nonzero exit" : "nonzero exits"}`);
	}
	if (failed > 0) head += theme.bold(theme.fg("error", ` · ${failed} failed`));

	const lines = ["", fit(head)];
	const details = renderTailExploreDetails(rows, width, theme, exploreOf);
	details.slice(0, TAIL_PREVIEW_ROWS).forEach((row, index) => {
		lines.push(fit(theme.fg("dim", index === 0 ? TAIL_RESULT_PREFIX : TAIL_INDENT) + row));
	});
	lines.push(fit(theme.fg("dim", tailDisclosure(width, false))));
	return lines;
}

function syncGroupRowIndicators(
	rows: readonly ToolRowLike[],
	statuses: readonly RowStatus[],
	runtime: ToolRuntime,
): void {
	for (const [idx, row] of rows.entries()) {
		if (statuses[idx] === "running") {
			runtime.syncIndicator(row.toolCallId, true, () => row.invalidate());
		} else {
			runtime.syncIndicator(row.toolCallId, false, () => {});
		}
	}
}

function resolveDensityGroupStatus(
	running: ToolRowLike | undefined,
	statuses: readonly RowStatus[],
	allFailed: boolean,
): RowStatus {
	if (running) return "running";
	if (allFailed) return "error";
	return statuses.includes("pending") ? "pending" : "success";
}

function formatRunningDensityMeta(
	pal: DensityPalette,
	running: ToolRowLike,
	runtime: ToolRuntime,
): string {
	const started = runtime.timing(running.toolCallId)?.startedAt;
	const elapsed = started !== undefined ? Date.now() - started : 0;
	const dur = elapsed >= 1000 ? formatDensityDuration(elapsed) : undefined;
	return dur ? ` ${pal.dim(`(${dur})`)}` : "";
}

export function drawDensityGroupHeader(ctx: GroupHeaderDrawContext): string[] {
	const { rows, width, expanded, paint, runtime, canRun, memberStatus, foldedThinkingCount } = ctx;
	const pal = densityPalette(paint.theme);
	const fit = (line: string) => truncateToWidth(line, Math.max(1, width), "…");
	const running = findLastRunningRow(rows, canRun, memberStatus);
	const statuses = rows.map((row) => memberStatus(row, canRun));
	syncGroupRowIndicators(rows, statuses, runtime);

	const failedCount = statuses.filter((s) => s === "error").length;
	const allFailed = failedCount > 0 && failedCount === rows.length;
	const status = resolveDensityGroupStatus(running, statuses, allFailed);
	const groupedInfo = formatAllGroupedSummary(rows, canRun);
	const heading = pal.heading(groupedInfo.summary, status, expanded);

	const diffBadge =
		groupedInfo.changes && !running
			? ` ${pal.theme.fg("toolDiffAdded", `+${groupedInfo.changes.added}`)} ${pal.theme.fg("toolDiffRemoved", `-${groupedInfo.changes.removed}`)}`
			: "";

	const meta = running
		? formatRunningDensityMeta(pal, running, runtime)
		: formatSettledDensityMeta(pal, rows, runtime, foldedThinkingCount, failedCount);

	const margin = " ".repeat(computeOuterCanvasMargin(width) + 2);
	const title = fit(`${margin}${heading}${diffBadge}${meta}`);
	return ["", !expanded && getActiveHostRuntime()?.isFullscreen ? markSelectionChrome(title) : title];
}
