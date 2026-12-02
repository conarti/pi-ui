import type { Theme, ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
import {
	stripTerminalSequences,
	truncateToWidth,
	visibleWidth,
	type Component,
} from "@earendil-works/pi-tui";
import { formatCompactDuration } from "../../shared/ansi.ts";
import { t } from "../../shared/i18n.ts";
import { buildBatchBodyLines, buildBatchHeaderLines } from "./batch-card.ts";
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
	resolveCardPalette,
	type CardPalette,
	type SubagentCallArgsLike,
	type SubagentCardState,
} from "./card-shared.ts";
import {
	isSubagentBatchDetails,
	isSubagentSingleDetails,
	type SubagentDetails,
	type SubagentRunDetails,
	type SubagentRunStatus,
} from "./core.ts";

export { type SubagentCallArgsLike, type SubagentCardState };

interface RenderCache {
	readonly width: number;
	readonly themeKey: string;
	readonly details: SubagentDetails | undefined;
	readonly expanded: boolean;
	readonly isPartial: boolean;
	readonly isError: boolean;
	readonly lines: readonly string[];
}

const COLLAPSED_PREVIEW_LINES = 3;
const RUNNING_RECENT_STEPS = 2;

function resolveHeaderMeta(
	args: SubagentCallArgsLike,
	state: SubagentCardState,
): {
	readonly status: SubagentRunStatus;
	readonly role: string;
	readonly model?: string;
	readonly thinking?: string;
	readonly planMode: boolean;
	readonly taskText: string;
} {
	const details = state.details;
	if (details && !isSubagentBatchDetails(details)) {
		return {
			status: details.status,
			role: details.roleLabel || t("subagent.role.general"),
			model: details.resolvedModel,
			thinking: details.resolvedThinking,
			planMode: details.planMode,
			taskText: details.task.replace(/\s+/gu, " ").trim(),
		};
	}
	return {
		status: state.isError ? "failed" : "running",
		role: args.agent?.trim() || t("subagent.role.general"),
		model: args.model?.trim(),
		thinking: args.thinking?.trim(),
		planMode: false,
		taskText: (args.task ?? "").replace(/\s+/gu, " ").trim(),
	};
}

function buildHeaderLines(
	args: SubagentCallArgsLike,
	state: SubagentCardState,
	width: number,
	pal: CardPalette,
): readonly string[] {
	if (isSubagentBatchDetails(state.details) || Array.isArray(args.tasks)) {
		return buildBatchHeaderLines(args, state, width, pal);
	}
	const safeWidth = Math.max(1, width);
	const meta = resolveHeaderMeta(args, state);
	const glyph = formatStatusGlyph(meta.status, pal);
	const title = pal.theme.bold(paintRgb(pal.theme, pal.titleRgb, `${t("subagent.label")} · ${meta.role}`));
	const modelBadge = formatModelBadge(meta.model, meta.thinking, pal);
	const planBadge = meta.planMode
		? ` ${pal.theme.fg("warning", `[${t("subagent.badge.plan")}]`)}`
		: "";
	const header = truncateToWidth(`${glyph} ${title}${modelBadge}${planBadge}`, safeWidth, "…");

	if (state.expanded === true || !meta.taskText) {
		return [header];
	}

	const rail = `${paintRgb(pal.theme, pal.railRgb, "│")} `;
	const avail = Math.max(1, safeWidth - visibleWidth(rail));
	const taskPreview = truncateToWidth(stripTerminalSequences(meta.taskText), avail, "…");
	return [header, `${rail}${paintRgb(pal.theme, pal.dimRgb, taskPreview)}`];
}

function buildFooterMeta(
	details: SubagentRunDetails,
	expanded: boolean,
	pal: CardPalette,
	avail: number,
): string {
	const parts: string[] = [formatStatusLabel(details.status)];
	if (details.turns > 0) {
		parts.push(formatCountLabel(details.turns, "subagent.counter.turn", "subagent.counter.turns"));
	}
	if (details.toolCalls > 0) {
		parts.push(formatCountLabel(details.toolCalls, "subagent.counter.tool", "subagent.counter.tools"));
	}
	parts.push(formatCompactDuration(details.elapsedMs));
	parts.push(...formatUsageSegments(details.usage));
	if (details.status !== "running") {
		parts.push(expanded ? t("subagent.collapseHint") : t("subagent.expandHint"));
	}
	return paintRgb(pal.theme, pal.dimRgb, truncateToWidth(parts.join(" · "), Math.max(1, avail), "…"));
}

function buildRunningBodyLines(
	details: SubagentRunDetails,
	rail: string,
	avail: number,
	pal: CardPalette,
): string[] {
	const out: string[] = [];
	if (details.activeTool) {
		out.push(`${rail}${formatStepLine(details.activeTool, pal, avail)}`);
	} else {
		out.push(`${rail}${paintRgb(pal.theme, pal.dimRgb, t("subagent.running"))}`);
	}

	const completed = details.steps.filter((step) => step.status !== "running");
	for (const recent of completed.slice(-RUNNING_RECENT_STEPS)) {
		out.push(`${rail}${formatStepLine(recent, pal, avail)}`);
	}

	out.push(`${rail}${buildFooterMeta(details, false, pal, avail)}`);
	return out;
}

function pushOutputLinesOrPlaceholder(
	out: string[],
	finalOutput: string,
	rail: string,
	opts: { readonly avail: number; readonly pal: CardPalette; readonly maxLines?: number },
): void {
	if (finalOutput.trim()) {
		pushWrappedRailLines(out, finalOutput, rail, {
			avail: opts.avail,
			paint: (line) => paintRgb(opts.pal.theme, opts.pal.bodyRgb, line),
			maxLines: opts.maxLines,
		});
	} else {
		out.push(`${rail}${paintRgb(opts.pal.theme, opts.pal.dimRgb, t("subagent.noOutput"))}`);
	}
}

function buildCollapsedSettledLines(
	details: SubagentRunDetails,
	rail: string,
	avail: number,
	pal: CardPalette,
): string[] {
	const out: string[] = [];
	if (details.status === "failed" && (details.errorMessage || details.stderrExcerpt)) {
		const msg = details.errorMessage || details.stderrExcerpt || "";
		pushWrappedRailLines(out, msg, rail, {
			avail,
			paint: (line) => pal.theme.fg("error", line),
			maxLines: 2,
		});
	} else {
		pushOutputLinesOrPlaceholder(out, details.finalOutput, rail, {
			avail,
			pal,
			maxLines: COLLAPSED_PREVIEW_LINES,
		});
	}

	pushPersistedOutputNotice(out, details, rail, avail, pal);
	out.push(`${rail}${buildFooterMeta(details, false, pal, avail)}`);
	return out;
}

function buildExpandedBodyLines(
	details: SubagentRunDetails,
	rail: string,
	avail: number,
	pal: CardPalette,
): string[] {
	const out: string[] = [];
	const sectionTitle = (label: string) => pal.theme.bold(paintRgb(pal.theme, pal.titleRgb, label));

	out.push(`${rail}${sectionTitle(t("subagent.section.task"))}`);
	pushWrappedRailLines(out, details.task, rail, {
		avail,
		paint: (line) => paintRgb(pal.theme, pal.bodyRgb, line),
	});

	if (details.steps.length > 0) {
		out.push(`${rail}${sectionTitle(`${t("subagent.section.steps")} (${details.steps.length})`)}`);
		for (const step of details.steps) {
			out.push(`${rail}${formatStepLine(step, pal, avail)}`);
		}
	}

	if (details.errorMessage || details.stderrExcerpt) {
		out.push(`${rail}${pal.theme.bold(pal.theme.fg("error", t("subagent.section.error")))}`);
		const diag = [details.errorMessage, details.stderrExcerpt].filter(Boolean).join("\n");
		pushWrappedRailLines(out, diag, rail, {
			avail,
			paint: (line) => pal.theme.fg("error", line),
		});
	}

	out.push(`${rail}${sectionTitle(t("subagent.section.output"))}`);
	pushOutputLinesOrPlaceholder(out, details.finalOutput, rail, { avail, pal });
	pushPersistedOutputNotice(out, details, rail, avail, pal);
	out.push(`${rail}${buildFooterMeta(details, true, pal, avail)}`);
	return out;
}

interface CacheKeySnapshot {
	readonly details: SubagentDetails | undefined;
	readonly expanded: boolean;
	readonly isPartial: boolean;
	readonly isError: boolean;
}

function createCachedCardComponent(
	fallbackTheme: Theme,
	getKey: () => CacheKeySnapshot,
	renderLines: (width: number, pal: CardPalette) => readonly string[],
): Component {
	let cache: RenderCache | undefined;
	return {
		invalidate() {
			cache = undefined;
		},
		render(width: number): string[] {
			const pal = resolveCardPalette(fallbackTheme);
			const key = getKey();
			if (
				cache &&
				cache.width === width &&
				cache.themeKey === pal.key &&
				cache.details === key.details &&
				cache.expanded === key.expanded &&
				cache.isPartial === key.isPartial &&
				cache.isError === key.isError
			) {
				return cache.lines as string[];
			}
			const lines = renderLines(width, pal);
			cache = { width, themeKey: pal.key, ...key, lines };
			return lines as string[];
		},
	};
}

/**
 * Создаёт компонент заголовка карточки `Subagent` (статус, роль, `[model · thinking]`, превью задачи).
 */
export function createSubagentCallComponent(
	args: SubagentCallArgsLike,
	fallbackTheme: Theme,
	state: SubagentCardState,
): Component {
	return createCachedCardComponent(
		fallbackTheme,
		() => ({
			details: state.details,
			expanded: state.expanded === true,
			isPartial: state.isPartial === true,
			isError: state.isError === true,
		}),
		(width, pal) => buildHeaderLines(args, state, width, pal),
	);
}

export interface SubagentResultRenderMeta {
	readonly fallbackText?: string;
	readonly isError?: boolean;
}

/**
 * Создаёт компонент тела карточки `Subagent` (живой шаг, сводка, телеметрия и раскрытая история)
 * с референсным кэшированием строк (ADR-0008).
 */
export function createSubagentResultComponent(
	rawDetails: unknown,
	options: ToolRenderResultOptions,
	fallbackTheme: Theme,
	state: SubagentCardState,
	meta?: SubagentResultRenderMeta,
): Component {
	const details: SubagentDetails | undefined = isSubagentBatchDetails(rawDetails)
		? rawDetails
		: isSubagentSingleDetails(rawDetails)
			? rawDetails
			: undefined;
	const isError = meta?.isError === true;
	const fallbackText = meta?.fallbackText;
	const errFlag = isError || details?.status === "failed";
	state.details = details;
	state.expanded = options.expanded;
	state.isPartial = options.isPartial;
	state.isError = errFlag;

	return createCachedCardComponent(
		fallbackTheme,
		() => ({
			details,
			expanded: options.expanded,
			isPartial: options.isPartial,
			isError: errFlag,
		}),
		(width, pal) => {
			const safeWidth = Math.max(1, width);
			const rail = `${paintRgb(pal.theme, pal.railRgb, "│")} `;
			const avail = Math.max(1, safeWidth - visibleWidth(rail));
			if (!details) {
				const lines: string[] = [];
				pushWrappedRailLines(lines, fallbackText || t("subagent.noOutput"), rail, {
					avail,
					paint: (line) =>
						errFlag ? pal.theme.fg("error", line) : paintRgb(pal.theme, pal.bodyRgb, line),
				});
				return lines;
			}
			if (isSubagentBatchDetails(details)) {
				return buildBatchBodyLines(details, options.expanded, rail, avail, pal);
			}
			if (options.expanded) return buildExpandedBodyLines(details, rail, avail, pal);
			if (details.status === "running" || options.isPartial) {
				return buildRunningBodyLines(details, rail, avail, pal);
			}
			return buildCollapsedSettledLines(details, rail, avail, pal);
		},
	);
}
