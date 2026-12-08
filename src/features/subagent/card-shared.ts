import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	stripTerminalSequences,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import {
	formatCompactDuration,
	getActiveGlobalTheme,
	isLightTheme,
	themeFgRgb,
	type RgbTuple,
} from "../../shared/ansi.ts";
import { t } from "../../shared/i18n.ts";
import { renderSanitizedMarkdownLines } from "../../shared/markdown-render.ts";
import {
	formatUsageSegments,
	type SubagentDetails,
	type SubagentRunDetails,
	type SubagentRunStatus,
	type SubagentToolStep,
} from "./core.ts";

export { formatUsageSegments };

export interface SubagentCardState {
	details?: SubagentDetails;
	expanded?: boolean;
	isPartial?: boolean;
	isError?: boolean;
	subscribedRunId?: string;
	unsubscribe?: () => void;
	onInvalidate?: () => void;
}

export interface SubagentStopHit {
	readonly y: number;
	readonly xStart: number;
	readonly xEnd: number;
	readonly runId: string;
}

export interface SubagentFooterRenderOptions {
	readonly rail: string;
	readonly avail: number;
	readonly pal: CardPalette;
	readonly stopRunId?: string;
	readonly elapsedMs?: number;
}

export function appendFooterBody(
	out: string[],
	parts: readonly string[],
	opts: SubagentFooterRenderOptions,
): SubagentRenderedBody {
	const footer = formatFooterWithOptionalStop(
		parts,
		opts.rail,
		opts.avail,
		opts.pal,
		opts.stopRunId,
	);
	out.push(footer.line);
	const stopHit =
		footer.stopRange && opts.stopRunId
			? {
					y: out.length - 1,
					xStart: footer.stopRange.xStart,
					xEnd: footer.stopRange.xEnd,
					runId: opts.stopRunId,
				}
			: undefined;
	return { lines: out, stopHit };
}

export interface SubagentRenderedBody {
	readonly lines: readonly string[];
	readonly stopHit?: SubagentStopHit;
}

export interface SubagentCallArgsLike {
	readonly task?: string;
	readonly agent?: string;
	readonly model?: string;
	readonly thinking?: string;
	readonly run_in_background?: boolean;
	readonly action?: string;
	readonly runId?: string;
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

export function formatBackgroundBadge(isBackground: boolean, pal: CardPalette): string {
	if (!isBackground) return "";
	return ` ${themeFgRgb(pal.theme, pal.badgeRgb, `[${t("subagent.badge.background")}]`)}`;
}

function formatFooterWithOptionalStop(
	parts: readonly string[],
	rail: string,
	avail: number,
	pal: CardPalette,
	stopRunId?: string,
): { readonly line: string; readonly stopRange?: { readonly xStart: number; readonly xEnd: number } } {
	const safeAvail = Math.max(1, avail);
	if (!stopRunId) {
		return {
			line: `${rail}${themeFgRgb(pal.theme, pal.dimRgb, truncateToWidth(parts.join(" · "), safeAvail, "…"))}`,
		};
	}

	const railCols = visibleWidth(rail);
	const stopLabel = `[${t("subagent.action.stop")}]`;
	const stopCols = visibleWidth(stopLabel);
	const sep = " · ";
	if (safeAvail <= stopCols + sep.length) {
		const clipped = truncateToWidth(stopLabel, safeAvail, "…");
		return {
			line: `${rail}${pal.theme.fg("warning", clipped)}`,
			stopRange: { xStart: railCols, xEnd: railCols + visibleWidth(clipped) },
		};
	}

	const metaAvail = Math.max(1, safeAvail - sep.length - stopCols);
	const metaClipped = truncateToWidth(parts.join(" · "), metaAvail, "…");
	const xStart = railCols + visibleWidth(metaClipped) + sep.length;
	return {
		line: `${rail}${themeFgRgb(pal.theme, pal.dimRgb, `${metaClipped}${sep}`)}${pal.theme.fg("warning", stopLabel)}`,
		stopRange: { xStart, xEnd: xStart + stopCols },
	};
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

export function pushMarkdownRailLines(
	out: string[],
	text: string,
	rail: string,
	opts: { readonly avail: number; readonly pal: CardPalette; readonly maxLines?: number },
): void {
	const rendered = renderSanitizedMarkdownLines(
		text,
		opts.avail,
		opts.pal.theme,
		{
			color: (s) => themeFgRgb(opts.pal.theme, opts.pal.bodyRgb, s),
		},
		opts.maxLines !== undefined ? { maxLines: opts.maxLines } : undefined,
	);
	if (rendered.length === 0) return;

	const truncated = opts.maxLines !== undefined && rendered.length > opts.maxLines;
	const sliced = truncated ? rendered.slice(0, opts.maxLines) : rendered;
	let visibleCount = sliced.length;
	if (truncated) {
		while (visibleCount > 1 && stripTerminalSequences(sliced[visibleCount - 1] ?? "").trim().length === 0) {
			visibleCount -= 1;
		}
	}
	for (let i = 0; i < visibleCount; i += 1) {
		out.push(`${rail}${sliced[i] ?? ""}`);
	}
	if (truncated) {
		out.push(`${rail}${themeFgRgb(opts.pal.theme, opts.pal.bodyRgb, "…")}`);
	}
}

export function formatMarkdownInlinePreview(
	text: string,
	avail: number,
	pal: CardPalette,
): string {
	const safeAvail = Math.max(1, avail);
	const rendered = renderSanitizedMarkdownLines(
		text,
		safeAvail,
		pal.theme,
		{
			color: (s) => themeFgRgb(pal.theme, pal.bodyRgb, s),
		},
		{ maxLines: 1 },
	);
	const nonEmpty = rendered.filter((line) => stripTerminalSequences(line).trim().length > 0);
	const first = nonEmpty[0];
	if (!first) return "";
	if (nonEmpty.length > 1) {
		if (visibleWidth(first) >= safeAvail) {
			return truncateToWidth(first, safeAvail, "…");
		}
		return `${first}${themeFgRgb(pal.theme, pal.bodyRgb, "…")}`;
	}
	return visibleWidth(first) > safeAvail ? truncateToWidth(first, safeAvail, "…") : first;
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
	details: { readonly persistedOutputPath?: string; readonly totalOutputChars?: number },
	rail: string,
	avail: number,
	pal: CardPalette,
): void {
	if (!details.persistedOutputPath) return;
	const notice = t("subagent.persistedHint", {
		path: details.persistedOutputPath,
		chars: (details.totalOutputChars ?? 0).toLocaleString("en-US"),
	});
	out.push(`${rail}${pal.theme.fg("warning", truncateToWidth(notice, Math.max(1, avail), "…"))}`);
}
