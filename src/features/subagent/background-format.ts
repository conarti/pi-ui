import { formatCompactDuration } from "../../shared/ansi.ts";
import {
	formatUsageSegments,
	isSubagentBatchDetails,
	summarizeBatchTaskCounts,
	type SubagentBatchDetails,
	type SubagentDetails,
	type SubagentRunDetails,
	type SubagentToolStep,
} from "./core.ts";

export interface BackgroundRunSnapshotView {
	readonly runId: string;
	readonly startedAt: number;
	readonly outputPath: string;
	readonly details: SubagentDetails;
	readonly settledInlineReport?: string;
}

function formatBatchHeadline(
	details: SubagentBatchDetails,
	elapsed: string,
	usageText: string,
): string {
	const counts = summarizeBatchTaskCounts(details.tasks);
	const segs = [
		`Parallel (${details.tasks.length} tasks)`,
		`${counts.done}/${details.tasks.length} done`,
	];
	if (counts.running > 0) segs.push(`${counts.running} running`);
	if (counts.pending > 0) segs.push(`${counts.pending} pending`);
	if (counts.failed > 0) segs.push(`${counts.failed} failed`);
	segs.push(elapsed);
	if (usageText) segs.push(usageText);
	return segs.join(" · ");
}

function formatSingleHeadline(
	details: SubagentRunDetails,
	elapsed: string,
	usageText: string,
): string {
	const segs = [details.roleLabel];
	if (details.resolvedModel) {
		segs.push(
			details.resolvedThinking
				? `${details.resolvedModel}:${details.resolvedThinking}`
				: details.resolvedModel,
		);
	}
	if (details.turns > 0) segs.push(`${details.turns} turn${details.turns === 1 ? "" : "s"}`);
	if (details.toolCalls > 0) {
		segs.push(`${details.toolCalls} tool${details.toolCalls === 1 ? "" : "s"}`);
	}
	segs.push(elapsed);
	if (usageText) segs.push(usageText);
	return segs.join(" · ");
}

function formatDetailsHeadline(details: SubagentDetails, elapsedOverride?: number): string {
	const elapsed = formatCompactDuration(elapsedOverride ?? details.elapsedMs);
	const usageText = formatUsageSegments(details.usage).join(" · ");
	return isSubagentBatchDetails(details)
		? formatBatchHeadline(details, elapsed, usageText)
		: formatSingleHeadline(details, elapsed, usageText);
}

function appendStepsMarkdown(lines: string[], steps: readonly SubagentToolStep[]): void {
	if (steps.length === 0) return;
	lines.push("## Steps");
	for (const step of steps) {
		lines.push(`- [${step.status}] ${step.summary}`);
	}
	lines.push("");
}

/**
 * Formats the full Markdown document for a background `Subagent` run persisted to `outputPath`.
 */
export function formatBackgroundOutputDocument(
	details: SubagentDetails,
	settledFullReport?: string,
): string {
	const lines: string[] = [
		`# Subagent Background Run (${details.runId ?? "pending"})`,
		"",
		`- Status: ${details.status}`,
		`- Summary: ${formatDetailsHeadline(details)}`,
	];
	if (details.outputPath) {
		lines.push(`- Output path: ${details.outputPath}`);
	}
	lines.push("");

	if (isSubagentBatchDetails(details)) {
		if (settledFullReport !== undefined) {
			lines.push("## Output", "", settledFullReport);
			return lines.join("\n");
		}
		for (const item of details.tasks) {
			lines.push(`## Task #${item.index + 1} — ${item.roleLabel} (${item.status})`, "");
			lines.push(item.task, "");
			appendStepsMarkdown(lines, item.steps);
			if (item.errorMessage) {
				lines.push(`Error: ${item.errorMessage}`, "");
			}
			if (item.finalOutput.trim()) {
				lines.push(item.finalOutput.trim(), "");
			}
		}
		return lines.join("\n");
	}

	lines.push("## Task", "", details.task, "");
	appendStepsMarkdown(lines, details.steps);
	if (settledFullReport !== undefined) {
		lines.push("## Output", "", settledFullReport);
		return lines.join("\n");
	}
	if (details.errorMessage) {
		lines.push("## Error", "", details.errorMessage, "");
	}
	if (details.finalOutput.trim()) {
		lines.push("## Partial Output", "", details.finalOutput.trim());
	}
	return lines.join("\n");
}

function formatBackgroundTargetLabel(details: SubagentDetails): string {
	return isSubagentBatchDetails(details)
		? `parallel batch (${details.tasks.length} task${details.tasks.length === 1 ? "" : "s"})`
		: `${details.roleLabel} Subagent`;
}

function formatBackgroundHandleResponse(
	details: SubagentDetails,
	leadLine: string,
	wakeupReminder: string,
): string {
	return [
		leadLine,
		`- runId: ${details.runId}`,
		`- status: running`,
		`- outputPath: ${details.outputPath}`,
		"",
		wakeupReminder,
	].join("\n");
}

/**
 * Formats the concise `tool_result` text returned immediately when `run_in_background: true` launches.
 */
export function formatBackgroundLaunchText(details: SubagentDetails): string {
	return formatBackgroundHandleResponse(
		details,
		`Launched ${formatBackgroundTargetLabel(details)} in the background.`,
		'Completion will automatically wake the session with the condensed report—never poll `action: "status"` or sleep in a loop.',
	);
}

/**
 * Formats the `tool_result` text returned when a synchronous run auto-detaches at the foreground soft-deadline.
 */
export function formatBackgroundAutoDetachText(
	details: SubagentDetails,
	softDeadlineSec: number,
): string {
	return formatBackgroundHandleResponse(
		details,
		`Synchronous ${formatBackgroundTargetLabel(details)} exceeded the ${softDeadlineSec}s foreground soft-deadline and detached into the background without restarting.`,
		'Completion will automatically wake the session via followUp with the condensed report—never poll `action: "status"` or sleep in a loop (end the current Turn if no independent foreground work remains).',
	);
}

/**
 * Formats the session wakeup message delivered when a background `Subagent` settles naturally.
 */
export function formatBackgroundWakeupContent(
	details: SubagentDetails,
	condensedReport: string,
): string {
	return [
		`Background Subagent run \`${details.runId}\` settled with status \`${details.status}\` (${formatDetailsHeadline(details)}; outputPath: ${details.outputPath}).`,
		"",
		condensedReport,
	].join("\n");
}

/**
 * Formats the context notice recorded when the user stops a background `Subagent` via `[Stop]`.
 */
export function formatUserCancelledContextText(details: SubagentDetails): string {
	return `Background Subagent run \`${details.runId}\` was stopped by the user (${formatDetailsHeadline(details)}; status: aborted; outputPath: ${details.outputPath}).`;
}

function formatRunningProgressPreview(details: SubagentDetails): string {
	if (isSubagentBatchDetails(details)) {
		return details.tasks
			.map((item) => {
				const active = item.activeTool ? ` (${item.activeTool.summary})` : "";
				return `- #${item.index + 1} ${item.roleLabel}: ${item.status}${active}`;
			})
			.join("\n");
	}
	const lines: string[] = [];
	if (details.activeTool) {
		lines.push(`Active step: ${details.activeTool.summary}`);
	}
	for (const recent of details.steps.slice(-3)) {
		lines.push(`- [${recent.status}] ${recent.summary}`);
	}
	if (details.finalOutput.trim()) {
		lines.push("", details.finalOutput.trim().slice(0, 2_000));
	}
	return lines.join("\n");
}

/**
 * Formats a non-blocking `action: "status"` snapshot for a background `Subagent` run.
 */
export function formatBackgroundStatusReport(
	entry: BackgroundRunSnapshotView,
	liveElapsed: number,
): string {
	const header = [
		`Background Subagent \`${entry.runId}\` — status: \`${entry.details.status}\``,
		`Summary: ${formatDetailsHeadline(entry.details, liveElapsed)}`,
		`outputPath: ${entry.outputPath}`,
	];
	if (entry.details.status === "running") {
		const preview = formatRunningProgressPreview(entry.details);
		return preview ? [...header, "", preview].join("\n") : header.join("\n");
	}
	const body =
		entry.settledInlineReport ??
		(isSubagentBatchDetails(entry.details) ? "" : entry.details.finalOutput.trim());
	return body ? [...header, "", body].join("\n") : header.join("\n");
}

/**
 * Formats the non-blocking list of all background `Subagent` runs in the session (`action: "list"`).
 */
export function formatBackgroundListReport(
	entries: readonly BackgroundRunSnapshotView[],
	now: number,
): string {
	if (entries.length === 0) {
		return "No background Subagent runs in the current session.";
	}
	const lines = [`Background Subagent runs (${entries.length}):`];
	for (const entry of entries) {
		const mode = isSubagentBatchDetails(entry.details) ? "batch" : "single";
		const target = isSubagentBatchDetails(entry.details)
			? `${entry.details.tasks.length} tasks`
			: entry.details.roleLabel;
		const elapsed =
			entry.details.status === "running"
				? Math.max(entry.details.elapsedMs, now - entry.startedAt)
				: entry.details.elapsedMs;
		lines.push(
			`- \`${entry.runId}\` [${mode} · ${target}] — status: \`${entry.details.status}\` · ${formatCompactDuration(elapsed)} · outputPath: ${entry.outputPath}`,
		);
	}
	return lines.join("\n");
}
