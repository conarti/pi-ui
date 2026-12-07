import { stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { formatCompactDuration, themeFgRgb } from "../../shared/ansi.ts";
import { t } from "../../shared/i18n.ts";
import {
	isSubagentBatchDetails,
	summarizeBatchTaskCounts,
	type SubagentBatchDetails,
	type SubagentBatchItemDetails,
	type SubagentBatchTaskStatus,
	type SubagentRunStatus,
} from "./core.ts";
import {
	appendFooterBody,
	appendRunTelemetrySegments,
	formatBackgroundBadge,
	formatMarkdownInlinePreview,
	formatModelBadge,
	formatStatusGlyph,
	formatStatusLabel,
	formatStepLine,
	formatUsageSegments,
	pushErrorSectionLines,
	pushMarkdownRailLines,
	pushPersistedOutputNotice,
	type CardPalette,
	type SubagentCallArgsLike,
	type SubagentCardState,
	type SubagentFooterRenderOptions,
	type SubagentRenderedBody,
} from "./card-shared.ts";

function formatBatchTaskGlyph(status: SubagentBatchTaskStatus, pal: CardPalette): string {
	if (status === "pending") return themeFgRgb(pal.theme, pal.dimRgb, "○");
	return formatStatusGlyph(status, pal);
}

function formatBatchTaskStatusLabel(status: SubagentBatchTaskStatus): string {
	if (status === "pending") return t("subagent.status.pending");
	return formatStatusLabel(status);
}

function formatBatchHeaderGlyph(
	status: SubagentRunStatus,
	hasFailed: boolean,
	pal: CardPalette,
): string {
	if (status === "completed" && hasFailed) {
		return pal.theme.fg("warning", "!");
	}
	return formatStatusGlyph(status, pal);
}

function formatBatchTitle(count: number): string {
	return count === 1
		? t("subagent.parallelSingleTitle")
		: t("subagent.parallelTitle", { count });
}

/**
 * Строит строку заголовка карточки для параллельного батча `Subagent`.
 */
export function buildBatchHeaderLines(
	args: SubagentCallArgsLike,
	state: SubagentCardState,
	width: number,
	pal: CardPalette,
): readonly string[] {
	const safeWidth = Math.max(1, width);
	const details = isSubagentBatchDetails(state.details) ? state.details : undefined;
	const taskCount = details ? details.tasks.length : (args.tasks?.length ?? 0);
	const status: SubagentRunStatus = details
		? details.status
		: state.isError
			? "failed"
			: "running";
	const hasFailed = details ? details.tasks.some((item) => item.status === "failed") : false;
	const glyph = formatBatchHeaderGlyph(status, hasFailed, pal);
	const title = pal.theme.bold(
		themeFgRgb(pal.theme, pal.titleRgb, `${t("subagent.label")} · ${formatBatchTitle(taskCount)}`),
	);
	const bgBadge = formatBackgroundBadge(
		Boolean(details?.background || args.run_in_background === true),
		pal,
	);
	const planBadge = details?.planMode
		? ` ${pal.theme.fg("warning", `[${t("subagent.badge.plan")}]`)}`
		: "";
	return [truncateToWidth(`${glyph} ${title}${bgBadge}${planBadge}`, safeWidth, "…")];
}

function formatCollapsedTaskSummary(
	item: SubagentBatchItemDetails,
	summaryAvail: number,
	pal: CardPalette,
): string {
	const statusLabel = formatBatchTaskStatusLabel(item.status);
	if (item.status === "running") {
		const active = item.activeTool?.summary
			? ` · ${stripTerminalSequences(item.activeTool.summary)}`
			: "";
		return themeFgRgb(pal.theme, pal.runningRgb, `${statusLabel}${active}`);
	}
	if (item.status === "failed") {
		const err = item.errorMessage?.trim()
			? ` · ${stripTerminalSequences(item.errorMessage.trim().split("\n")[0] ?? "")}`
			: "";
		return pal.theme.fg("error", `${statusLabel}${err}`);
	}
	if (item.status === "completed" || item.status === "max-turns") {
		const statusPart = themeFgRgb(pal.theme, pal.dimRgb, statusLabel);
		const sep = themeFgRgb(pal.theme, pal.dimRgb, " · ");
		const previewAvail = Math.max(1, summaryAvail - visibleWidth(statusPart) - visibleWidth(sep));
		const preview = formatMarkdownInlinePreview(item.finalOutput, previewAvail, pal);
		return preview ? `${statusPart}${sep}${preview}` : statusPart;
	}
	return themeFgRgb(pal.theme, pal.dimRgb, statusLabel);
}

function buildCollapsedTaskRow(
	item: SubagentBatchItemDetails,
	avail: number,
	pal: CardPalette,
): string {
	const glyph = formatBatchTaskGlyph(item.status, pal);
	const indexLabel = themeFgRgb(pal.theme, pal.dimRgb, `#${item.index + 1}`);
	const role = pal.theme.bold(themeFgRgb(pal.theme, pal.titleRgb, item.roleLabel));
	const badge = formatModelBadge(item.resolvedModel, item.resolvedThinking, pal);
	const prefix = `${glyph} ${indexLabel} ${role}${badge} — `;
	const summaryAvail = Math.max(1, avail - visibleWidth(prefix));
	const summary = formatCollapsedTaskSummary(item, summaryAvail, pal);
	return truncateToWidth(`${prefix}${summary}`, avail, "…");
}

function buildBatchFooterParts(
	details: SubagentBatchDetails,
	expanded: boolean,
	elapsedMs = details.elapsedMs,
): string[] {
	const counts = summarizeBatchTaskCounts(details.tasks);
	const parts: string[] = [
		t("subagent.batchProgress", { done: counts.done, total: details.tasks.length }),
	];
	if (counts.running > 0) parts.push(t("subagent.batchRunningCount", { count: counts.running }));
	if (counts.pending > 0) parts.push(t("subagent.batchPendingCount", { count: counts.pending }));
	if (counts.failed > 0) parts.push(t("subagent.batchFailedCount", { count: counts.failed }));
	if (counts.aborted > 0) parts.push(t("subagent.batchAbortedCount", { count: counts.aborted }));
	parts.push(formatCompactDuration(elapsedMs));
	parts.push(...formatUsageSegments(details.usage));
	if (details.status !== "running") {
		parts.push(expanded ? t("subagent.collapseHint") : t("subagent.expandHint"));
	}
	return parts;
}

function buildExpandedTaskMeta(
	item: SubagentBatchItemDetails,
	avail: number,
	pal: CardPalette,
): string {
	const parts: string[] = [formatBatchTaskStatusLabel(item.status)];
	appendRunTelemetrySegments(parts, item);
	return themeFgRgb(pal.theme, pal.dimRgb, truncateToWidth(parts.join(" · "), Math.max(1, avail), "…"));
}

function pushExpandedTaskSection(
	out: string[],
	item: SubagentBatchItemDetails,
	rail: string,
	avail: number,
	pal: CardPalette,
): void {
	const glyph = formatBatchTaskGlyph(item.status, pal);
	const title = pal.theme.bold(
		themeFgRgb(pal.theme, pal.titleRgb, `#${item.index + 1} ${item.roleLabel}`),
	);
	const badge = formatModelBadge(item.resolvedModel, item.resolvedThinking, pal);
	out.push(`${rail}${truncateToWidth(`${glyph} ${title}${badge}`, avail, "…")}`);
	out.push(`${rail}${buildExpandedTaskMeta(item, avail, pal)}`);

	pushMarkdownRailLines(out, item.task, rail, { avail, pal });

	for (const step of item.steps) {
		out.push(`${rail}${formatStepLine(step, pal, avail)}`);
	}

	pushErrorSectionLines(out, item, rail, avail, pal);

	if (item.finalOutput.trim()) {
		pushMarkdownRailLines(out, item.finalOutput, rail, { avail, pal });
	}

	pushPersistedOutputNotice(out, item, rail, avail, pal);
}

/**
 * Строит тело карточки для параллельного батча `Subagent` (свёрнутый или раскрытый вид).
 */
export function buildBatchBodyLines(
	details: SubagentBatchDetails,
	expanded: boolean,
	opts: SubagentFooterRenderOptions,
): SubagentRenderedBody {
	const out: string[] = [];
	if (expanded) {
		for (const item of details.tasks) {
			pushExpandedTaskSection(out, item, opts.rail, opts.avail, opts.pal);
		}
	} else {
		for (const item of details.tasks) {
			out.push(`${opts.rail}${buildCollapsedTaskRow(item, opts.avail, opts.pal)}`);
			pushPersistedOutputNotice(out, item, opts.rail, opts.avail, opts.pal);
		}
	}
	pushPersistedOutputNotice(out, details, opts.rail, opts.avail, opts.pal);
	return appendFooterBody(out, buildBatchFooterParts(details, expanded, opts.elapsedMs), opts);
}
