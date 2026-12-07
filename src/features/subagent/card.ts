import type { Theme, ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
import {
	truncateToWidth,
	visibleWidth,
	type Component,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { formatCompactDuration, themeFgRgb } from "../../shared/ansi.ts";
import { t } from "../../shared/i18n.ts";
import {
	getLiveBackgroundCardDetails,
	getRunningBackgroundElapsedMs,
	isBackgroundRunStoppable,
	stopBackgroundRunByUser,
	subscribeBackgroundRun,
} from "./background.ts";
import { buildBatchBodyLines, buildBatchHeaderLines } from "./batch-card.ts";
import {
	appendFooterBody,
	appendRunTelemetrySegments,
	formatBackgroundBadge,
	formatMarkdownInlinePreview,
	formatModelBadge,
	formatStatusGlyph,
	formatStatusLabel,
	formatStepLine,
	pushErrorSectionLines,
	pushMarkdownRailLines,
	pushPersistedOutputNotice,
	pushWrappedRailLines,
	resolveCardPalette,
	type CardPalette,
	type SubagentCallArgsLike,
	type SubagentCardState,
	type SubagentFooterRenderOptions,
	type SubagentRenderedBody,
	type SubagentStopHit,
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
	readonly stoppable: boolean;
	readonly clockLabel: string | undefined;
	readonly lines: readonly string[];
	readonly stopHit?: SubagentStopHit;
}

const COLLAPSED_PREVIEW_LINES = 3;
const RUNNING_RECENT_STEPS = 2;

function parsePersistedDetails(rawDetails: unknown): SubagentDetails | undefined {
	if (isSubagentBatchDetails(rawDetails)) return rawDetails;
	if (isSubagentSingleDetails(rawDetails)) return rawDetails;
	return undefined;
}

function isBackgroundLaunchDetails(details: SubagentDetails | undefined): boolean {
	return Boolean(details?.background && details.runId && !details.controlAction);
}

function resolveEffectiveDetails(persisted: SubagentDetails | undefined): SubagentDetails | undefined {
	if (!persisted || !isBackgroundLaunchDetails(persisted)) {
		return persisted;
	}
	return getLiveBackgroundCardDetails(persisted.runId) ?? persisted;
}

function clearCardSubscription(state: SubagentCardState): void {
	state.unsubscribe?.();
	state.unsubscribe = undefined;
	state.subscribedRunId = undefined;
}

function syncCardSubscription(
	state: SubagentCardState,
	persisted: SubagentDetails | undefined,
	invalidate: (() => void) | undefined,
): void {
	state.onInvalidate = invalidate;
	if (!persisted || !isBackgroundLaunchDetails(persisted) || !persisted.runId) {
		clearCardSubscription(state);
		return;
	}
	const live = getLiveBackgroundCardDetails(persisted.runId);
	if (!live || live.status !== "running") {
		clearCardSubscription(state);
		return;
	}
	if (state.subscribedRunId === persisted.runId && state.unsubscribe) {
		return;
	}
	clearCardSubscription(state);
	state.subscribedRunId = persisted.runId;
	state.unsubscribe = subscribeBackgroundRun(persisted.runId, () => {
		state.onInvalidate?.();
	});
}

function buildControlHeaderLines(
	action: string,
	runId: string | undefined,
	state: SubagentCardState,
	width: number,
	pal: CardPalette,
): readonly string[] {
	const safeWidth = Math.max(1, width);
	const details = resolveEffectiveDetails(state.details);
	const status: SubagentRunStatus = details
		? details.status
		: state.isError
			? "failed"
			: action === "cancel"
				? "aborted"
				: "completed";
	const glyph = formatStatusGlyph(status, pal);
	const idLabel = runId?.trim() || details?.runId || "—";
	const subTitle =
		action === "status"
			? t("subagent.control.statusTitle", { runId: idLabel })
			: action === "cancel"
				? t("subagent.control.cancelTitle", { runId: idLabel })
				: t("subagent.control.listTitle");
	const title = pal.theme.bold(
		themeFgRgb(pal.theme, pal.titleRgb, `${t("subagent.label")} · ${subTitle}`),
	);
	return [truncateToWidth(`${glyph} ${title}`, safeWidth, "…")];
}

function resolveHeaderMeta(
	args: SubagentCallArgsLike,
	details: SubagentDetails | undefined,
	isError: boolean,
): {
	readonly status: SubagentRunStatus;
	readonly role: string;
	readonly model?: string;
	readonly thinking?: string;
	readonly planMode: boolean;
	readonly background: boolean;
	readonly taskText: string;
} {
	if (details && !isSubagentBatchDetails(details)) {
		return {
			status: details.status,
			role: details.roleLabel || t("subagent.role.general"),
			model: details.resolvedModel,
			thinking: details.resolvedThinking,
			planMode: details.planMode,
			background: details.background === true || args.run_in_background === true,
			taskText: details.task.trim(),
		};
	}
	return {
		status: isError ? "failed" : "running",
		role: args.agent?.trim() || t("subagent.role.general"),
		model: args.model?.trim(),
		thinking: args.thinking?.trim(),
		planMode: false,
		background: args.run_in_background === true,
		taskText: (args.task ?? "").trim(),
	};
}

function buildHeaderLines(
	args: SubagentCallArgsLike,
	state: SubagentCardState,
	width: number,
	pal: CardPalette,
): readonly string[] {
	const action = args.action?.trim();
	if (action === "status" || action === "cancel" || action === "list") {
		return buildControlHeaderLines(action, args.runId, state, width, pal);
	}
	const effectiveDetails = resolveEffectiveDetails(state.details);
	const liveState: SubagentCardState =
		effectiveDetails === state.details ? state : { ...state, details: effectiveDetails };

	if (isSubagentBatchDetails(effectiveDetails) || Array.isArray(args.tasks)) {
		return buildBatchHeaderLines(args, liveState, width, pal);
	}
	const safeWidth = Math.max(1, width);
	const meta = resolveHeaderMeta(args, effectiveDetails, state.isError === true);
	const glyph = formatStatusGlyph(meta.status, pal);
	const title = pal.theme.bold(
		themeFgRgb(pal.theme, pal.titleRgb, `${t("subagent.label")} · ${meta.role}`),
	);
	const modelBadge = formatModelBadge(meta.model, meta.thinking, pal);
	const bgBadge = formatBackgroundBadge(meta.background, pal);
	const planBadge = meta.planMode
		? ` ${pal.theme.fg("warning", `[${t("subagent.badge.plan")}]`)}`
		: "";
	const header = truncateToWidth(
		`${glyph} ${title}${modelBadge}${bgBadge}${planBadge}`,
		safeWidth,
		"…",
	);

	if (state.expanded === true || !meta.taskText) {
		return [header];
	}

	const rail = `${themeFgRgb(pal.theme, pal.railRgb, "│")} `;
	const avail = Math.max(1, safeWidth - visibleWidth(rail));
	const taskPreview = formatMarkdownInlinePreview(meta.taskText, avail, pal);
	return taskPreview ? [header, `${rail}${taskPreview}`] : [header];
}

type SingleBodyOptions = SubagentFooterRenderOptions;

function footerTelemetry(
	details: SubagentRunDetails,
	elapsedMs: number | undefined,
): SubagentRunDetails {
	return elapsedMs === undefined ? details : { ...details, elapsedMs };
}

function appendSingleFooter(
	out: string[],
	details: SubagentRunDetails,
	expanded: boolean,
	opts: SingleBodyOptions,
): SubagentRenderedBody {
	const parts: string[] = [formatStatusLabel(details.status)];
	appendRunTelemetrySegments(parts, footerTelemetry(details, opts.elapsedMs), true);
	if (details.status !== "running") {
		parts.push(expanded ? t("subagent.collapseHint") : t("subagent.expandHint"));
	}
	return appendFooterBody(out, parts, opts);
}

function buildRunningBodyLines(
	details: SubagentRunDetails,
	opts: SingleBodyOptions,
): SubagentRenderedBody {
	const out: string[] = [];
	if (details.activeTool) {
		out.push(`${opts.rail}${formatStepLine(details.activeTool, opts.pal, opts.avail)}`);
	} else {
		out.push(`${opts.rail}${themeFgRgb(opts.pal.theme, opts.pal.dimRgb, t("subagent.running"))}`);
	}

	const completed = details.steps.filter((step) => step.status !== "running");
	for (const recent of completed.slice(-RUNNING_RECENT_STEPS)) {
		out.push(`${opts.rail}${formatStepLine(recent, opts.pal, opts.avail)}`);
	}

	return appendSingleFooter(out, details, false, opts);
}

function pushOutputLinesOrPlaceholder(
	out: string[],
	finalOutput: string,
	rail: string,
	opts: { readonly avail: number; readonly pal: CardPalette; readonly maxLines?: number },
): void {
	if (finalOutput.trim()) {
		pushMarkdownRailLines(out, finalOutput, rail, {
			avail: opts.avail,
			pal: opts.pal,
			maxLines: opts.maxLines,
		});
	} else {
		out.push(`${rail}${themeFgRgb(opts.pal.theme, opts.pal.dimRgb, t("subagent.noOutput"))}`);
	}
}

function buildCollapsedSettledLines(
	details: SubagentRunDetails,
	opts: SingleBodyOptions,
): SubagentRenderedBody {
	const out: string[] = [];
	if (details.status === "failed" && (details.errorMessage || details.stderrExcerpt)) {
		const msg = details.errorMessage || details.stderrExcerpt || "";
		pushWrappedRailLines(out, msg, opts.rail, {
			avail: opts.avail,
			paint: (line) => opts.pal.theme.fg("error", line),
			maxLines: 2,
		});
	} else {
		pushOutputLinesOrPlaceholder(out, details.finalOutput, opts.rail, {
			avail: opts.avail,
			pal: opts.pal,
			maxLines: COLLAPSED_PREVIEW_LINES,
		});
	}

	pushPersistedOutputNotice(out, details, opts.rail, opts.avail, opts.pal);
	return appendSingleFooter(out, details, false, opts);
}

function buildExpandedBodyLines(
	details: SubagentRunDetails,
	opts: SingleBodyOptions,
): SubagentRenderedBody {
	const out: string[] = [];
	const sectionTitle = (label: string) =>
		opts.pal.theme.bold(themeFgRgb(opts.pal.theme, opts.pal.titleRgb, label));

	out.push(`${opts.rail}${sectionTitle(t("subagent.section.task"))}`);
	pushMarkdownRailLines(out, details.task, opts.rail, {
		avail: opts.avail,
		pal: opts.pal,
	});

	if (details.steps.length > 0) {
		out.push(`${opts.rail}${sectionTitle(`${t("subagent.section.steps")} (${details.steps.length})`)}`);
		for (const step of details.steps) {
			out.push(`${opts.rail}${formatStepLine(step, opts.pal, opts.avail)}`);
		}
	}

	pushErrorSectionLines(out, details, opts.rail, opts.avail, opts.pal);

	out.push(`${opts.rail}${sectionTitle(t("subagent.section.output"))}`);
	pushOutputLinesOrPlaceholder(out, details.finalOutput, opts.rail, {
		avail: opts.avail,
		pal: opts.pal,
	});
	pushPersistedOutputNotice(out, details, opts.rail, opts.avail, opts.pal);
	return appendSingleFooter(out, details, true, opts);
}

function renderDetailsBody(
	details: SubagentDetails,
	expanded: boolean,
	isPartial: boolean,
	opts: SingleBodyOptions,
): SubagentRenderedBody {
	if (isSubagentBatchDetails(details)) {
		return buildBatchBodyLines(details, expanded, opts);
	}
	if (expanded) {
		return buildExpandedBodyLines(details, opts);
	}
	if (details.status === "running" || isPartial) {
		return buildRunningBodyLines(details, opts);
	}
	return buildCollapsedSettledLines(details, opts);
}

interface CacheKeySnapshot {
	readonly details: SubagentDetails | undefined;
	readonly expanded: boolean;
	readonly isPartial: boolean;
	readonly isError: boolean;
	readonly stoppable: boolean;
	readonly clockLabel: string | undefined;
}

const DISPLAY_CLOCK_QUANTUM_MS = 100;

function displayClockNow(now = Date.now()): number {
	return now - (now % DISPLAY_CLOCK_QUANTUM_MS);
}

function resolveDisplayedRunningElapsed(
	persisted: SubagentDetails | undefined,
	details: SubagentDetails | undefined,
): number | undefined {
	if (!isBackgroundLaunchDetails(persisted) || details?.status !== "running") return undefined;
	return getRunningBackgroundElapsedMs(details.runId, displayClockNow()) ?? details.elapsedMs;
}

function resolveRunningClockLabel(
	persisted: SubagentDetails | undefined,
	details: SubagentDetails | undefined,
): string | undefined {
	const elapsed = resolveDisplayedRunningElapsed(persisted, details);
	return elapsed === undefined ? undefined : formatCompactDuration(elapsed);
}

function handleCardMouseEvent(
	event: TuiMouseEvent,
	stopHit: SubagentStopHit | undefined,
	onCardClick: (() => void) | undefined,
	clearCache: () => void,
): TuiMouseEventResult | undefined {
	if (stopHit) {
		const inside =
			event.y === stopHit.y && event.x >= stopHit.xStart && event.x < stopHit.xEnd;
		if (!inside) return undefined;
		if (event.type === "press" && event.button === "left") {
			return { handled: true, render: false };
		}
		if (event.type === "click" && event.button === "left") {
			stopBackgroundRunByUser(stopHit.runId);
			clearCache();
			return { handled: true, render: true };
		}
		return undefined;
	}
	if (!onCardClick) return undefined;
	if (event.type === "press" && event.button === "left") {
		return { handled: true, render: false };
	}
	if (event.type === "click" && event.button === "left") {
		onCardClick();
		clearCache();
		return { handled: true, render: true };
	}
	return undefined;
}

function createCachedCardComponent(
	fallbackTheme: Theme,
	getKey: () => CacheKeySnapshot,
	renderBody: (width: number, pal: CardPalette, key: CacheKeySnapshot) => SubagentRenderedBody,
	onCardClick?: () => void,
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
				cache.isError === key.isError &&
				cache.stoppable === key.stoppable &&
				cache.clockLabel === key.clockLabel
			) {
				return cache.lines as string[];
			}
			const rendered = renderBody(width, pal, key);
			cache = {
				width,
				themeKey: pal.key,
				...key,
				lines: rendered.lines,
				stopHit: rendered.stopHit,
			};
			return rendered.lines as string[];
		},
		handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
			return handleCardMouseEvent(event, cache?.stopHit, onCardClick, () => {
				cache = undefined;
			});
		},
	};
}

/**
 * Creates the `Subagent` card header component (status glyph, role, `[model · thinking]`, `[Background]`, task preview).
 */
export function createSubagentCallComponent(
	args: SubagentCallArgsLike,
	fallbackTheme: Theme,
	state: SubagentCardState,
): Component {
	return createCachedCardComponent(
		fallbackTheme,
		() => {
			const effective = resolveEffectiveDetails(state.details);
			return {
				details: effective,
				expanded: state.expanded === true,
				isPartial: state.isPartial === true,
				isError: state.isError === true || effective?.status === "failed",
				stoppable: false,
				clockLabel: undefined,
			};
		},
		(width, pal) => ({ lines: buildHeaderLines(args, state, width, pal) }),
	);
}

export interface SubagentResultRenderMeta {
	readonly fallbackText?: string;
	readonly isError?: boolean;
	readonly invalidate?: () => void;
}

/**
 * Creates the `Subagent` card body component (live `runId` subscription, `[Stop]` control, summary, telemetry)
 * with referential line caching (`ADR-0008`).
 */
export function createSubagentResultComponent(
	rawDetails: unknown,
	options: ToolRenderResultOptions,
	fallbackTheme: Theme,
	state: SubagentCardState,
	meta?: SubagentResultRenderMeta,
): Component {
	const persisted = parsePersistedDetails(rawDetails);
	const isError = meta?.isError === true;
	const fallbackText = meta?.fallbackText;
	const initialEffective = resolveEffectiveDetails(persisted);
	state.details = initialEffective;
	state.expanded = options.expanded;
	state.isPartial = options.isPartial;
	state.isError = isError || initialEffective?.status === "failed";

	syncCardSubscription(state, persisted, meta?.invalidate);

	return createCachedCardComponent(
		fallbackTheme,
		() => {
			const details = resolveEffectiveDetails(persisted);
			const errFlag = isError || details?.status === "failed";
			state.details = details;
			state.isError = errFlag;
			const stoppable = Boolean(
				isBackgroundLaunchDetails(persisted) &&
					details?.runId &&
					isBackgroundRunStoppable(details.runId),
			);
			if (!stoppable && state.unsubscribe) {
				clearCardSubscription(state);
			}
			return {
				details,
				expanded: options.expanded,
				isPartial: options.isPartial,
				isError: errFlag,
				stoppable,
				clockLabel: resolveRunningClockLabel(persisted, details),
			};
		},
		(width, pal, key) => {
			const safeWidth = Math.max(1, width);
			const rail = `${themeFgRgb(pal.theme, pal.railRgb, "│")} `;
			const avail = Math.max(1, safeWidth - visibleWidth(rail));
			if (!key.details) {
				const lines: string[] = [];
				pushWrappedRailLines(lines, fallbackText || t("subagent.noOutput"), rail, {
					avail,
					paint: (line) =>
						key.isError
							? pal.theme.fg("error", line)
							: themeFgRgb(pal.theme, pal.bodyRgb, line),
				});
				return { lines };
			}
			const stopRunId = key.stoppable ? key.details.runId : undefined;
			return renderDetailsBody(key.details, key.expanded, key.isPartial, {
				rail,
				avail,
				pal,
				stopRunId,
				elapsedMs: resolveDisplayedRunningElapsed(persisted, key.details),
			});
		},
	);
}

export interface SubagentNotificationMessageLike {
	readonly content: string | readonly { readonly type: string; readonly text?: string }[];
	readonly details?: unknown;
}

function extractMessageText(content: SubagentNotificationMessageLike["content"]): string {
	if (typeof content === "string") return content;
	return content
		.filter((block): block is { readonly type: "text"; readonly text: string } => block.type === "text" && typeof block.text === "string")
		.map((block) => block.text)
		.join("\n");
}

/**
 * Creates the collapsible background `Subagent` completion notification card (`pi.registerMessageRenderer`)
 * with referential line caching (`ADR-0008`).
 */
export function createSubagentNotificationComponent(
	message: SubagentNotificationMessageLike,
	options: { readonly expanded: boolean },
	fallbackTheme: Theme,
): Component {
	const details = parsePersistedDetails(message.details);
	const fallbackText = extractMessageText(message.content);
	let expanded = options.expanded;

	return createCachedCardComponent(
		fallbackTheme,
		() => ({
			details,
			expanded,
			isPartial: false,
			isError: details?.status === "failed",
			stoppable: false,
			clockLabel: undefined,
		}),
		(width, pal, key) => {
			const safeWidth = Math.max(1, width);
			const rail = `${themeFgRgb(pal.theme, pal.railRgb, "│")} `;
			const avail = Math.max(1, safeWidth - visibleWidth(rail));
			if (!key.details) {
				const lines: string[] = [];
				pushWrappedRailLines(lines, fallbackText || t("subagent.noOutput"), rail, {
					avail,
					paint: (line) => themeFgRgb(pal.theme, pal.bodyRgb, line),
				});
				return { lines };
			}
			const headerState: SubagentCardState = {
				details: key.details,
				expanded: key.expanded,
				isPartial: false,
				isError: key.isError,
			};
			const callArgs: SubagentCallArgsLike = isSubagentBatchDetails(key.details)
				? {
						run_in_background: true,
						tasks: key.details.tasks.map((item) => ({
							task: item.task,
							agent: item.roleLabel,
						})),
					}
				: {
						task: key.details.task,
						agent: key.details.roleLabel,
						model: key.details.resolvedModel,
						thinking: key.details.resolvedThinking,
						run_in_background: true,
					};
			const headerLines = buildHeaderLines(callArgs, headerState, safeWidth, pal);
			const body = renderDetailsBody(key.details, key.expanded, false, { rail, avail, pal });
			return { lines: [...headerLines, ...body.lines] };
		},
		() => {
			expanded = !expanded;
		},
	);
}
