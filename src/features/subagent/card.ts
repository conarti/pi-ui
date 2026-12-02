import type { Theme, ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
import {
	stripTerminalSequences,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
	type Component,
} from "@earendil-works/pi-tui";
import {
	formatCompactDuration,
	formatCompactTokens,
	getActiveGlobalTheme,
	isLightTheme,
	themeFgRgb,
	type RgbTuple,
} from "../../shared/ansi.ts";
import { t } from "../../shared/i18n.ts";
import type {
	SubagentRunDetails,
	SubagentRunStatus,
	SubagentToolStep,
	SubagentUsage,
} from "./core.ts";

export interface SubagentCardState {
	details?: SubagentRunDetails;
	expanded?: boolean;
	isPartial?: boolean;
	isError?: boolean;
}

function isSubagentRunDetails(value: unknown): value is SubagentRunDetails {
	if (typeof value !== "object" || value === null) return false;
	const rec = value as Record<string, unknown>;
	return (
		typeof rec.status === "string" &&
		typeof rec.roleLabel === "string" &&
		typeof rec.finalOutput === "string" &&
		Array.isArray(rec.steps) &&
		typeof rec.usage === "object" &&
		rec.usage !== null
	);
}

export interface SubagentCallArgsLike {
	readonly task?: string;
	readonly agent?: string;
	readonly model?: string;
	readonly thinking?: string;
}

interface CardPalette {
	readonly theme: Theme;
	readonly key: string;
	readonly titleRgb: RgbTuple;
	readonly badgeRgb: RgbTuple;
	readonly railRgb: RgbTuple;
	readonly dimRgb: RgbTuple;
	readonly bodyRgb: RgbTuple;
	readonly runningRgb: RgbTuple;
}

interface RenderCache {
	readonly width: number;
	readonly themeKey: string;
	readonly details: SubagentRunDetails | undefined;
	readonly expanded: boolean;
	readonly isPartial: boolean;
	readonly isError: boolean;
	readonly lines: readonly string[];
}

const COLLAPSED_PREVIEW_LINES = 3;
const RUNNING_RECENT_STEPS = 2;

function resolveCardPalette(fallbackTheme: Theme): CardPalette {
	const theme = getActiveGlobalTheme(fallbackTheme);
	const light = isLightTheme(theme);
	const colorMode = theme.getColorMode?.() ?? "truecolor";
	const key = `${light ? "light" : "dark"}:${colorMode}:${theme.getFgAnsi?.("text") ?? ""}`;
	return {
		theme,
		key,
		titleRgb: light ? [24, 52, 92] : [178, 206, 238],
		badgeRgb: light ? [37, 99, 235] : [118, 178, 242],
		railRgb: light ? [154, 172, 196] : [76, 94, 120],
		dimRgb: light ? [108, 124, 148] : [108, 124, 148],
		bodyRgb: light ? [54, 72, 98] : [164, 180, 202],
		runningRgb: light ? [29, 78, 216] : [97, 175, 239],
	};
}

function paintRgb(theme: Theme, rgb: RgbTuple, text: string): string {
	return themeFgRgb(theme, rgb, text);
}

function formatStatusGlyph(status: SubagentRunStatus, pal: CardPalette): string {
	if (status === "running") return paintRgb(pal.theme, pal.runningRgb, "◆");
	if (status === "completed") return pal.theme.fg("success", "✓");
	if (status === "failed") return pal.theme.fg("error", "✗");
	if (status === "aborted") return pal.theme.fg("warning", "⊘");
	return pal.theme.fg("warning", "⚠");
}

function formatStatusLabel(status: SubagentRunStatus): string {
	if (status === "running") return t("subagent.status.running");
	if (status === "completed") return t("subagent.status.completed");
	if (status === "failed") return t("subagent.status.failed");
	if (status === "aborted") return t("subagent.status.aborted");
	return t("subagent.status.maxTurns");
}

function formatCountLabel(count: number, singularKey: "subagent.counter.turn" | "subagent.counter.tool", pluralKey: "subagent.counter.turns" | "subagent.counter.tools"): string {
	return count === 1 ? t(singularKey, { count }) : t(pluralKey, { count });
}

function formatUsageSegments(usage: SubagentUsage): string[] {
	const parts: string[] = [];
	if (usage.input > 0 || usage.output > 0) {
		parts.push(`↑${formatCompactTokens(usage.input)} ↓${formatCompactTokens(usage.output)}`);
	}
	if (usage.cacheRead > 0) {
		parts.push(`R${formatCompactTokens(usage.cacheRead)}`);
	}
	if (usage.cost.total > 0) {
		parts.push(`$${usage.cost.total.toFixed(4)}`);
	}
	return parts;
}

function formatModelBadge(
	model: string | undefined,
	thinking: string | undefined,
	pal: CardPalette,
): string {
	if (!model) return "";
	const inner = thinking ? `${model} · ${thinking}` : model;
	return ` ${paintRgb(pal.theme, pal.badgeRgb, `[${inner}]`)}`;
}

function formatStepLine(step: SubagentToolStep, pal: CardPalette, avail: number): string {
	const glyph =
		step.status === "running"
			? paintRgb(pal.theme, pal.runningRgb, "▸")
			: step.status === "error"
				? pal.theme.fg("error", "✗")
				: pal.theme.fg("success", "✓");
	const summary = truncateToWidth(stripTerminalSequences(step.summary), Math.max(1, avail - 2), "…");
	const body =
		step.status === "error"
			? pal.theme.fg("error", summary)
			: step.status === "running"
				? paintRgb(pal.theme, pal.titleRgb, summary)
				: paintRgb(pal.theme, pal.dimRgb, summary);
	return `${glyph} ${body}`;
}

function pushWrappedRailLines(
	out: string[],
	text: string,
	rail: string,
	opts: { readonly avail: number; readonly paint: (line: string) => string; readonly maxLines?: number },
): void {
	const cleaned = stripTerminalSequences(text).replace(/\r\n?/gu, "\n").trimEnd();
	if (!cleaned) return;
	const wrapped: string[] = [];
	for (const rawLine of cleaned.split("\n")) {
		if (!rawLine) {
			wrapped.push("");
			continue;
		}
		for (const seg of wrapTextWithAnsi(rawLine, Math.max(1, opts.avail))) {
			wrapped.push(seg);
		}
	}
	const limit = opts.maxLines !== undefined ? Math.min(opts.maxLines, wrapped.length) : wrapped.length;
	for (let i = 0; i < limit; i += 1) {
		out.push(`${rail}${opts.paint(wrapped[i] ?? "")}`);
	}
	if (opts.maxLines !== undefined && wrapped.length > opts.maxLines) {
		out.push(`${rail}${opts.paint("…")}`);
	}
}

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
	if (details) {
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

function pushPersistedOutputNotice(
	out: string[],
	details: SubagentRunDetails,
	rail: string,
	avail: number,
	pal: CardPalette,
): void {
	if (!details.persistedOutputPath) return;
	const notice = t("subagent.persistedHint", {
		path: details.persistedOutputPath,
		chars: details.totalOutputChars.toLocaleString("en-US"),
	});
	out.push(`${rail}${pal.theme.fg("warning", truncateToWidth(notice, Math.max(1, avail), "…"))}`);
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
	} else if (details.finalOutput.trim()) {
		pushWrappedRailLines(out, details.finalOutput, rail, {
			avail,
			paint: (line) => paintRgb(pal.theme, pal.bodyRgb, line),
			maxLines: COLLAPSED_PREVIEW_LINES,
		});
	} else {
		out.push(`${rail}${paintRgb(pal.theme, pal.dimRgb, t("subagent.noOutput"))}`);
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
	if (details.finalOutput.trim()) {
		pushWrappedRailLines(out, details.finalOutput, rail, {
			avail,
			paint: (line) => paintRgb(pal.theme, pal.bodyRgb, line),
		});
	} else {
		out.push(`${rail}${paintRgb(pal.theme, pal.dimRgb, t("subagent.noOutput"))}`);
	}

	pushPersistedOutputNotice(out, details, rail, avail, pal);
	out.push(`${rail}${buildFooterMeta(details, true, pal, avail)}`);
	return out;
}

interface CacheKeySnapshot {
	readonly details: SubagentRunDetails | undefined;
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
	const details = isSubagentRunDetails(rawDetails) ? rawDetails : undefined;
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
			if (options.expanded) return buildExpandedBodyLines(details, rail, avail, pal);
			if (details.status === "running" || options.isPartial) {
				return buildRunningBodyLines(details, rail, avail, pal);
			}
			return buildCollapsedSettledLines(details, rail, avail, pal);
		},
	);
}
