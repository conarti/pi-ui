import { t } from "../../shared/i18n.ts";
import {
	formatIntegerCount,
	formatMetricsDuration,
	formatMetricsRate,
	type ModelEffortSummary,
	type SessionTelemetrySummary,
	type TurnTelemetrySummary,
} from "./telemetry.ts";

export const USAGE_MISSING_CELL = "-";

export type UsageColumnId =
	| "modelGroup"
	| "calls"
	| "ttft"
	| "rate"
	| "decodeRate"
	| "apiTime"
	| "turn"
	| "model"
	| "duration"
	| "output";

export interface UsageTable {
	readonly columns: readonly UsageColumnId[];
	readonly rows: readonly (readonly string[])[];
}

export interface SessionUsageTables {
	readonly modelGroups: UsageTable;
	readonly turns: UsageTable;
}

function formatTtftCell(ms: number | undefined, streamed: boolean | undefined): string {
	if (ms === undefined) return USAGE_MISSING_CELL;
	const duration = formatMetricsDuration(ms);
	return streamed === true ? duration : t("context.usage.ttftUnmeasured", { duration });
}

function formatRateCell(rate: number | undefined): string {
	return rate !== undefined ? formatMetricsRate(rate) : USAGE_MISSING_CELL;
}

function formatOutputCell(outputTokens: number, reasoningTokens = 0): string {
	if (!(outputTokens > 0)) return USAGE_MISSING_CELL;
	const output = formatIntegerCount(outputTokens);
	return reasoningTokens > 0 ? `${output} (${formatIntegerCount(reasoningTokens)})` : output;
}

interface ColumnDraft<Row> {
	readonly id: UsageColumnId;
	readonly format: (row: Row) => string;
}

function buildTable<Row>(rows: readonly Row[], drafts: readonly ColumnDraft<Row>[]): UsageTable {
	return {
		columns: drafts.map((draft) => draft.id),
		rows: rows.map((row) => drafts.map((draft) => draft.format(row))),
	};
}

function timingColumns<Row>(
	read: (row: Row) => { ttftMs?: number; streamed?: boolean; rate?: number },
): ColumnDraft<Row>[] {
	return [
		{
			id: "ttft",
			format: (row) => {
				const sample = read(row);
				return formatTtftCell(sample.ttftMs, sample.streamed);
			},
		},
		{
			id: "rate",
			format: (row) => formatRateCell(read(row).rate),
		},
	];
}

const MODEL_GROUP_COLUMNS: readonly ColumnDraft<ModelEffortSummary>[] = [
	{ id: "modelGroup", format: (group) => group.label },
	{ id: "calls", format: (group) => String(group.calls) },
	...timingColumns<ModelEffortSummary>((group) => ({
		ttftMs: group.medianTtftMs,
		streamed: group.medianTtftStreamed,
		rate: group.medianEffectiveTps,
	})),
	{ id: "decodeRate", format: (group) => formatRateCell(group.medianDecodeTps) },
	{ id: "apiTime", format: (group) => formatMetricsDuration(group.apiTimeMs) },
	{ id: "output", format: (group) => formatOutputCell(group.outputTokens, group.reasoningTokens) },
];

const TURN_COLUMNS: readonly ColumnDraft<TurnTelemetrySummary>[] = [
	{ id: "turn", format: (turn) => `#${turn.turnIndex}` },
	{ id: "model", format: (turn) => turn.model },
	...timingColumns<TurnTelemetrySummary>((turn) => ({
		ttftMs: turn.ttftMs,
		streamed: turn.ttftStreamed,
		rate: turn.tps,
	})),
	{ id: "duration", format: (turn) => formatMetricsDuration(turn.durationMs) },
	{ id: "output", format: (turn) => formatOutputCell(turn.outputTokens) },
];

export function buildSessionUsageTables(summary: SessionTelemetrySummary): SessionUsageTables {
	return {
		modelGroups: buildTable(summary.modelGroups, MODEL_GROUP_COLUMNS),
		turns: buildTable(summary.turnSummaries, TURN_COLUMNS),
	};
}

interface MarkdownColumnSpec {
	readonly headerKey: Parameters<typeof t>[0];
	readonly align: "left" | "right";
}

const MODEL_GROUP_MARKDOWN_SPECS: Partial<Record<UsageColumnId, MarkdownColumnSpec>> = {
	modelGroup: { headerKey: "context.usage.byModel", align: "left" },
	calls: { headerKey: "context.usage.column.calls", align: "right" },
	ttft: { headerKey: "context.usage.markdown.medianTtft", align: "right" },
	rate: { headerKey: "context.usage.markdown.stepRate", align: "right" },
	decodeRate: { headerKey: "context.usage.markdown.decodeRate", align: "right" },
	apiTime: { headerKey: "context.usage.markdown.apiTime", align: "right" },
	output: { headerKey: "context.usage.markdown.outputReasoning", align: "right" },
};

const TURN_MARKDOWN_SPECS: Partial<Record<UsageColumnId, MarkdownColumnSpec>> = {
	turn: { headerKey: "context.usage.column.turn", align: "right" },
	model: { headerKey: "context.usage.column.model", align: "left" },
	ttft: { headerKey: "context.usage.column.ttft", align: "right" },
	rate: { headerKey: "context.usage.column.rate", align: "right" },
	duration: { headerKey: "context.usage.markdown.duration", align: "right" },
	output: { headerKey: "context.usage.markdown.output", align: "right" },
};

function renderUsageMarkdown(
	table: UsageTable,
	specs: Partial<Record<UsageColumnId, MarkdownColumnSpec>>,
): string {
	const headers = table.columns.map((id) => t(specs[id]!.headerKey));
	const rule = table.columns.map((id) => (specs[id]!.align === "right" ? "---:" : "---"));
	const body = table.rows.map((row) => `| ${row.join(" | ")} |`);
	return [`| ${headers.join(" | ")} |`, `|${rule.join("|")}|`, ...body].join("\n");
}

export function buildSessionUsageMarkdownTable(summary: SessionTelemetrySummary): string {
	const tables = buildSessionUsageTables(summary);
	return `${renderUsageMarkdown(tables.modelGroups, MODEL_GROUP_MARKDOWN_SPECS)}\n\n${renderUsageMarkdown(tables.turns, TURN_MARKDOWN_SPECS)}`;
}
