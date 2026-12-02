import { stripTerminalSequences, truncateToWidth } from "@earendil-works/pi-tui";
import { formatCompactDuration } from "../../shared/ansi.ts";
import { t } from "../../shared/i18n.ts";
import {
	isSubagentBatchDetails,
	type SubagentBatchDetails,
	type SubagentBatchItemDetails,
	type SubagentBatchTaskStatus,
	type SubagentRunStatus,
} from "./core.ts";
import {
	formatCountLabel,
	formatModelBadge,
	formatStatusGlyph,
	formatStatusLabel,
	formatStepLine,
	formatUsageSegments,
	paintRgb,
	pushPersistedOutputNotice,
	pushWrappedRailLines,
	type CardPalette,
	type SubagentCallArgsLike,
	type SubagentCardState,
} from "./card-shared.ts";

function formatBatchTaskGlyph(status: SubagentBatchTaskStatus, pal: CardPalette): string {
	if (status === "pending") return paintRgb(pal.theme, pal.dimRgb, "○");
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
		paintRgb(pal.theme, pal.titleRgb, `${t("subagent.label")} · ${formatBatchTitle(taskCount)}`),
	);
	const planBadge = details?.planMode
		? ` ${pal.theme.fg("warning", `[${t("subagent.badge.plan")}]`)}`
		: "";
	return [truncateToWidth(`${glyph} ${title}${planBadge}`, safeWidth, "…")];
}

function formatCollapsedTaskSummary(item: SubagentBatchItemDetails, pal: CardPalette): string {
	const statusLabel = formatBatchTaskStatusLabel(item.status);
	if (item.status === "running") {
		const active = item.activeTool?.summary
			? ` · ${stripTerminalSequences(item.activeTool.summary)}`
			: "";
		return paintRgb(pal.theme, pal.runningRgb, `${statusLabel}${active}`);
	}
	if (item.status === "failed") {
		const err = item.errorMessage?.trim()
			? ` · ${stripTerminalSequences(item.errorMessage.trim().split("\n")[0] ?? "")}`
			: "";
		return pal.theme.fg("error", `${statusLabel}${err}`);
	}
	if (item.status === "completed" || item.status === "max-turns") {
		const preview = item.finalOutput.replace(/\s+/gu, " ").trim();
		const suffix = preview ? ` · ${stripTerminalSequences(preview)}` : "";
		return paintRgb(pal.theme, pal.dimRgb, `${statusLabel}${suffix}`);
	}
	return paintRgb(pal.theme, pal.dimRgb, statusLabel);
}

function buildCollapsedTaskRow(
	item: SubagentBatchItemDetails,
	avail: number,
	pal: CardPalette,
): string {
	const glyph = formatBatchTaskGlyph(item.status, pal);
	const indexLabel = paintRgb(pal.theme, pal.dimRgb, `#${item.index + 1}`);
	const role = pal.theme.bold(paintRgb(pal.theme, pal.titleRgb, item.roleLabel));
	const badge = formatModelBadge(item.resolvedModel, item.resolvedThinking, pal);
	const summary = formatCollapsedTaskSummary(item, pal);
	return truncateToWidth(`${glyph} ${indexLabel} ${role}${badge} — ${summary}`, avail, "…");
}

function buildBatchFooter(
	details: SubagentBatchDetails,
	expanded: boolean,
	avail: number,
	pal: CardPalette,
): string {
	let done = 0;
	let running = 0;
	let pending = 0;
	let failed = 0;
	let aborted = 0;

	for (const item of details.tasks) {
		if (item.status === "completed" || item.status === "max-turns") done += 1;
		else if (item.status === "running") running += 1;
		else if (item.status === "pending") pending += 1;
		else if (item.status === "failed") failed += 1;
		else if (item.status === "aborted") aborted += 1;
	}

	const parts: string[] = [t("subagent.batchProgress", { done, total: details.tasks.length })];
	if (running > 0) parts.push(t("subagent.batchRunningCount", { count: running }));
	if (pending > 0) parts.push(t("subagent.batchPendingCount", { count: pending }));
	if (failed > 0) parts.push(t("subagent.batchFailedCount", { count: failed }));
	if (aborted > 0) parts.push(t("subagent.batchAbortedCount", { count: aborted }));
	parts.push(formatCompactDuration(details.elapsedMs));
	parts.push(...formatUsageSegments(details.usage));
	if (details.status !== "running") {
		parts.push(expanded ? t("subagent.collapseHint") : t("subagent.expandHint"));
	}
	return paintRgb(pal.theme, pal.dimRgb, truncateToWidth(parts.join(" · "), Math.max(1, avail), "…"));
}

function buildExpandedTaskMeta(
	item: SubagentBatchItemDetails,
	avail: number,
	pal: CardPalette,
): string {
	const parts: string[] = [formatBatchTaskStatusLabel(item.status)];
	if (item.turns > 0) {
		parts.push(formatCountLabel(item.turns, "subagent.counter.turn", "subagent.counter.turns"));
	}
	if (item.toolCalls > 0) {
		parts.push(formatCountLabel(item.toolCalls, "subagent.counter.tool", "subagent.counter.tools"));
	}
	if (item.elapsedMs > 0) {
		parts.push(formatCompactDuration(item.elapsedMs));
	}
	parts.push(...formatUsageSegments(item.usage));
	return paintRgb(pal.theme, pal.dimRgb, truncateToWidth(parts.join(" · "), Math.max(1, avail), "…"));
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
		paintRgb(pal.theme, pal.titleRgb, `#${item.index + 1} ${item.roleLabel}`),
	);
	const badge = formatModelBadge(item.resolvedModel, item.resolvedThinking, pal);
	out.push(`${rail}${truncateToWidth(`${glyph} ${title}${badge}`, avail, "…")}`);
	out.push(`${rail}${buildExpandedTaskMeta(item, avail, pal)}`);

	pushWrappedRailLines(out, item.task, rail, {
		avail,
		paint: (line) => paintRgb(pal.theme, pal.dimRgb, line),
	});

	for (const step of item.steps) {
		out.push(`${rail}${formatStepLine(step, pal, avail)}`);
	}

	if (item.errorMessage || item.stderrExcerpt) {
		const diag = [item.errorMessage, item.stderrExcerpt].filter(Boolean).join("\n");
		pushWrappedRailLines(out, diag, rail, {
			avail,
			paint: (line) => pal.theme.fg("error", line),
		});
	}

	if (item.finalOutput.trim()) {
		pushWrappedRailLines(out, item.finalOutput, rail, {
			avail,
			paint: (line) => paintRgb(pal.theme, pal.bodyRgb, line),
		});
	}

	pushPersistedOutputNotice(out, item, rail, avail, pal);
}

/**
 * Строит тело карточки для параллельного батча `Subagent` (свёрнутый или раскрытый вид).
 */
export function buildBatchBodyLines(
	details: SubagentBatchDetails,
	expanded: boolean,
	rail: string,
	avail: number,
	pal: CardPalette,
): string[] {
	const out: string[] = [];
	if (expanded) {
		for (const item of details.tasks) {
			pushExpandedTaskSection(out, item, rail, avail, pal);
		}
	} else {
		for (const item of details.tasks) {
			out.push(`${rail}${buildCollapsedTaskRow(item, avail, pal)}`);
			pushPersistedOutputNotice(out, item, rail, avail, pal);
		}
	}
	out.push(`${rail}${buildBatchFooter(details, expanded, avail, pal)}`);
	return out;
}
