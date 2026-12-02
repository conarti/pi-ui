import type { Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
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
	SubagentDetails,
	SubagentRunDetails,
	SubagentRunStatus,
	SubagentToolStep,
	SubagentUsage,
} from "./core.ts";

export interface SubagentCardState {
	details?: SubagentDetails;
	expanded?: boolean;
	isPartial?: boolean;
	isError?: boolean;
}

export interface SubagentCallArgsLike {
	readonly task?: string;
	readonly agent?: string;
	readonly model?: string;
	readonly thinking?: string;
	readonly tasks?: readonly {
		readonly task?: string;
		readonly agent?: string;
		readonly model?: string;
		readonly thinking?: string;
	}[];
}

export interface CardPalette {
	readonly theme: Theme;
	readonly key: string;
	readonly titleRgb: RgbTuple;
	readonly badgeRgb: RgbTuple;
	readonly railRgb: RgbTuple;
	readonly dimRgb: RgbTuple;
	readonly bodyRgb: RgbTuple;
	readonly runningRgb: RgbTuple;
}

export function resolveCardPalette(fallbackTheme: Theme): CardPalette {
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
		dimRgb: [108, 124, 148],
		bodyRgb: light ? [54, 72, 98] : [164, 180, 202],
		runningRgb: light ? [29, 78, 216] : [97, 175, 239],
	};
}

export function formatStatusGlyph(status: SubagentRunStatus, pal: CardPalette): string {
	if (status === "running") return themeFgRgb(pal.theme, pal.runningRgb, "◆");
	if (status === "completed") return pal.theme.fg("success", "✓");
	if (status === "failed") return pal.theme.fg("error", "✗");
	if (status === "aborted") return pal.theme.fg("warning", "⊘");
	return pal.theme.fg("warning", "⚠");
}

export function formatStatusLabel(status: SubagentRunStatus): string {
	if (status === "running") return t("subagent.status.running");
	if (status === "completed") return t("subagent.status.completed");
	if (status === "failed") return t("subagent.status.failed");
	if (status === "aborted") return t("subagent.status.aborted");
	return t("subagent.status.maxTurns");
}

export function formatCountLabel(
	count: number,
	singularKey: "subagent.counter.turn" | "subagent.counter.tool",
	pluralKey: "subagent.counter.turns" | "subagent.counter.tools",
): string {
	return count === 1 ? t(singularKey, { count }) : t(pluralKey, { count });
}

export function formatUsageSegments(usage: SubagentUsage): string[] {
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

export function appendRunTelemetrySegments(
	parts: string[],
	item: Pick<SubagentRunDetails, "turns" | "toolCalls" | "elapsedMs" | "usage">,
	includeZeroDuration = false,
): void {
	if (item.turns > 0) {
		parts.push(formatCountLabel(item.turns, "subagent.counter.turn", "subagent.counter.turns"));
	}
	if (item.toolCalls > 0) {
		parts.push(formatCountLabel(item.toolCalls, "subagent.counter.tool", "subagent.counter.tools"));
	}
	if (includeZeroDuration || item.elapsedMs > 0) {
		parts.push(formatCompactDuration(item.elapsedMs));
	}
	parts.push(...formatUsageSegments(item.usage));
}

export function formatModelBadge(
	model: string | undefined,
	thinking: string | undefined,
	pal: CardPalette,
): string {
	if (!model) return "";
	const inner = thinking ? `${model} · ${thinking}` : model;
	return ` ${themeFgRgb(pal.theme, pal.badgeRgb, `[${inner}]`)}`;
}

export function formatStepLine(step: SubagentToolStep, pal: CardPalette, avail: number): string {
	const glyph =
		step.status === "running"
			? themeFgRgb(pal.theme, pal.runningRgb, "▸")
			: step.status === "error"
				? pal.theme.fg("error", "✗")
				: pal.theme.fg("success", "✓");
	const summary = truncateToWidth(stripTerminalSequences(step.summary), Math.max(1, avail - 2), "…");
	const body =
		step.status === "error"
			? pal.theme.fg("error", summary)
			: step.status === "running"
				? themeFgRgb(pal.theme, pal.titleRgb, summary)
				: themeFgRgb(pal.theme, pal.dimRgb, summary);
	return `${glyph} ${body}`;
}

export function pushWrappedRailLines(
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

export function pushErrorSectionLines(
	out: string[],
	details: Pick<SubagentRunDetails, "errorMessage" | "stderrExcerpt">,
	rail: string,
	avail: number,
	pal: CardPalette,
): void {
	if (!details.errorMessage && !details.stderrExcerpt) return;
	out.push(`${rail}${pal.theme.bold(pal.theme.fg("error", t("subagent.section.error")))}`);
	const diag = [details.errorMessage, details.stderrExcerpt].filter(Boolean).join("\n");
	pushWrappedRailLines(out, diag, rail, {
		avail,
		paint: (line) => pal.theme.fg("error", line),
	});
}

export function pushPersistedOutputNotice(
	out: string[],
	details: Pick<SubagentRunDetails, "persistedOutputPath" | "totalOutputChars">,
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
