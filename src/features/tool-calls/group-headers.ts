import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { computeOuterCanvasMargin } from "../../shared/host-margins.ts";
import { isActiveHostFullscreen } from "../../shared/host-runtime.ts";
import { markSelectionChrome } from "../../shared/selection-copy.ts";
import type { RowStatus } from "./core.ts";
import { densityPalette, formatDensityDuration, type DensityPalette } from "./density.ts";
import type { CanRun, ToolRowLike } from "./group-cache.ts";
import { formatAllGroupedSummary } from "./group-core.ts";
import type { ToolRuntime } from "./runtime.ts";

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
	return ["", !expanded && isActiveHostFullscreen() ? markSelectionChrome(title) : title];
}
