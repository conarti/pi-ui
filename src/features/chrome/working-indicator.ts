import type {
	ExtensionAPI,
	ExtensionContext,
	Theme,
	WorkingIndicatorOptions,
} from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import {
	POLARIS_STAR,
	activateAnimationSurface,
	deactivateAnimationSurface,
	getAnimationElapsedMs,
	paintGlimmerSweepText,
	renderComposerWorkingFrame,
	stopAllAnimations,
	type WaveSampleOptions,
} from "../../shared/animation-scheduler.ts";
import { fgRgb, getActiveGlobalTheme, isLightTheme, type HitBox } from "../../shared/ansi.ts";
import { computeOuterCanvasMargin } from "../../shared/fullscreen-layout.ts";
import { t } from "../../shared/i18n.ts";
import {
	isSlotOwnedByPiUi,
	PI_UI_OWNER_ID,
	registerSlotOwnershipChangeListener,
} from "../../shared/slot-arbitration.ts";
import { requestRender } from "../../shared/ui-action-bridge.ts";
import {
	extractThinkingHeading,
	formatWorkingElapsed,
	formatWorkingToolAction,
	humanizeToolName,
} from "./working-action-format.ts";

export { extractThinkingHeading, formatWorkingToolAction, humanizeToolName };

const COMPOSER_SURFACE_KEY = "composer.working-indicator";
const WORKING_CONTROLLER_KEY = Symbol.for("conarti.pi-ui.composer-working-controller.v2");

export const WORKING_CONTEXTUAL_HOLD_MS = 4500;
export const WORKING_TOOL_COMPLETION_HOLD_MS = 1800;

export const WORKING_VERBS: readonly string[] = [
	"Tinkering…",
	"Simmering…",
	"Unspooling…",
	"Dovetailing…",
	"Steeping…",
	"Refracting…",
	"Whittling…",
	"Sifting…",
	"Triangulating…",
	"Burnishing…",
	"Noodling…",
	"Distilling…",
	"Spelunking…",
	"Weaving…",
	"Percolating…",
	"Sketching…",
	"Tempering…",
	"Untangling…",
	"Decanting…",
	"Stargazing…",
	"Kneading…",
	"Charting…",
	"Riffing…",
	"Sculpting…",
	"Infusing…",
	"Mulling…",
	"Calibrating…",
	"Forging…",
];

export type WorkingPhase = "idle" | "ttft" | "thinking" | "tool" | "text";

export interface WorkingStatusSnapshot {
	readonly active: boolean;
	readonly phase: WorkingPhase;
	readonly label: string;
	readonly turnVerb: string;
	readonly elapsedMs: number;
	readonly elapsedText: string;
}

export class WorkingStatusController {
	private phase: WorkingPhase = "idle";
	private turnStartedAt: number | undefined;
	private turnVerbSeed = Math.floor(Math.random() * WORKING_VERBS.length);
	private currentTurnVerb = WORKING_VERBS[0]!;
	private contextualSummary: string | undefined;
	private contextualUpdatedAt: number | undefined;
	private contextualExpiresAt: number | undefined;
	private readonly activeTools = new Map<string, string>();

	isActive(): boolean {
		return this.phase !== "idle";
	}

	beginTurn(now = Date.now()): void {
		this.phase = "ttft";
		this.turnStartedAt = now;
		this.turnVerbSeed = (this.turnVerbSeed + 5 + Math.floor(Math.abs(now) % 7)) % WORKING_VERBS.length;
		this.currentTurnVerb = WORKING_VERBS[this.turnVerbSeed] ?? WORKING_VERBS[0]!;
		this.contextualSummary = undefined;
		this.contextualUpdatedAt = undefined;
		this.contextualExpiresAt = undefined;
		this.activeTools.clear();
	}

	onThinkingDelta(fullThinkingText: string, now = Date.now()): void {
		if (this.phase === "idle") {
			this.beginTurn(now);
		}
		this.phase = "thinking";
		const heading = extractThinkingHeading(fullThinkingText);
		if (heading) {
			this.tryAdoptContextualSummary(heading, now);
		}
	}

	onToolStart(
		toolCallId: string,
		toolName: string,
		args: unknown,
		cwd?: string,
		now = Date.now(),
	): void {
		if (this.phase === "idle") {
			this.beginTurn(now);
		}
		this.phase = "tool";
		const action = formatWorkingToolAction(toolName, args, cwd);
		this.activeTools.set(toolCallId, action);
		this.tryAdoptContextualSummary(action, now);
	}

	onToolEnd(toolCallId: string, now = Date.now()): void {
		this.activeTools.delete(toolCallId);
		if (this.phase === "idle") return;
		const remaining = [...this.activeTools.values()].at(-1);
		if (remaining) {
			this.tryAdoptContextualSummary(remaining, now);
			return;
		}
		if (this.contextualSummary) {
			this.contextualExpiresAt = Math.max(
				now + WORKING_TOOL_COMPLETION_HOLD_MS,
				(this.contextualUpdatedAt ?? now) + WORKING_CONTEXTUAL_HOLD_MS,
			);
		}
	}

	onTextStream(now = Date.now()): void {
		if (this.phase === "idle") {
			this.beginTurn(now);
		}
		this.phase = "text";
		this.contextualSummary = t("working.drafting");
		this.contextualUpdatedAt = now;
		this.contextualExpiresAt = undefined;
	}

	endTurn(): void {
		this.phase = "idle";
		this.turnStartedAt = undefined;
		this.contextualSummary = undefined;
		this.contextualUpdatedAt = undefined;
		this.contextualExpiresAt = undefined;
		this.activeTools.clear();
	}

	snapshot(now = Date.now()): WorkingStatusSnapshot {
		if (this.phase === "idle") {
			return {
				active: false,
				phase: "idle",
				label: "",
				turnVerb: this.currentTurnVerb,
				elapsedMs: 0,
				elapsedText: "0.1s",
			};
		}

		this.clearExpiredContextualSummary(now);
		if (this.phase === "tool") {
			const active = [...this.activeTools.values()].at(-1);
			if (active) this.tryAdoptContextualSummary(active, now);
		}

		const elapsedMs =
			this.turnStartedAt !== undefined ? Math.max(0, now - this.turnStartedAt) : 0;
		const label =
			this.phase === "text"
				? t("working.drafting")
				: this.contextualSummary ?? this.currentTurnVerb;

		return {
			active: true,
			phase: this.phase,
			label,
			turnVerb: this.currentTurnVerb,
			elapsedMs,
			elapsedText: formatWorkingElapsed(elapsedMs),
		};
	}

	private clearExpiredContextualSummary(now: number): void {
		if (
			this.contextualSummary &&
			this.contextualExpiresAt !== undefined &&
			now >= this.contextualExpiresAt
		) {
			this.contextualSummary = undefined;
			this.contextualUpdatedAt = undefined;
			this.contextualExpiresAt = undefined;
		}
	}

	private tryAdoptContextualSummary(nextSummary: string, now: number): void {
		this.clearExpiredContextualSummary(now);
		if (this.contextualSummary === nextSummary) {
			this.contextualExpiresAt = undefined;
			return;
		}
		if (
			this.contextualSummary &&
			this.contextualUpdatedAt !== undefined &&
			now - this.contextualUpdatedAt < WORKING_CONTEXTUAL_HOLD_MS
		) {
			return;
		}
		this.contextualSummary = nextSummary;
		this.contextualUpdatedAt = now;
		this.contextualExpiresAt = undefined;
	}
}

interface ComposerWorkingState {
	ctx?: ExtensionContext;
	suppressed?: boolean;
	controller: WorkingStatusController;
}

function getWorkingState(): ComposerWorkingState {
	const g = globalThis as Record<symbol, ComposerWorkingState | undefined>;
	if (!g[WORKING_CONTROLLER_KEY]) {
		g[WORKING_CONTROLLER_KEY] = {
			controller: new WorkingStatusController(),
		};
	}
	return g[WORKING_CONTROLLER_KEY]!;
}

function getWorkingStatusController(): WorkingStatusController {
	return getWorkingState().controller;
}

export function isComposerWorkingSuppressed(): boolean {
	return getWorkingState().suppressed === true || !isSlotOwnedByPiUi("workingIndicator");
}

function buildWaveIndicator(options?: WaveSampleOptions): WorkingIndicatorOptions {
	return {
		frames: [renderComposerWorkingFrame(options)],
	};
}

export interface RenderWorkingRowOptions {
	readonly theme?: Theme;
	readonly now?: number;
	readonly animElapsedMs?: number;
	readonly snapshot?: WorkingStatusSnapshot;
	readonly stopHovered?: boolean;
	readonly customText?: string;
	readonly onStop?: () => void;
}

interface ResolvedWorkingRenderContext {
	readonly theme: Theme;
	readonly light: boolean;
	readonly animMs: number;
	readonly snap: WorkingStatusSnapshot;
}

interface WorkingStatusSuffix {
	readonly elapsedPlain: string;
	readonly elapsedStyled: string;
	readonly stopStyled: string;
	readonly stopW: number;
}

interface WorkingStepRenderParams {
	readonly theme: Theme;
	readonly light: boolean;
	readonly animMs: number;
	readonly label: string;
	readonly leftBudget: number;
	readonly customText?: string;
}

function resolveWorkingRenderContext(
	options: RenderWorkingRowOptions,
): ResolvedWorkingRenderContext {
	const theme = options.theme ?? getActiveGlobalTheme();
	return {
		theme,
		light: isLightTheme(theme),
		animMs: options.animElapsedMs ?? getAnimationElapsedMs(),
		snap: options.snapshot ?? getWorkingStatusController().snapshot(options.now),
	};
}

function paintStopLabel(stopLabel: string, light: boolean, hovered: boolean): string {
	if (hovered) {
		return light ? fgRgb(220, 38, 38, stopLabel) : fgRgb(248, 113, 113, stopLabel);
	}
	return light ? fgRgb(100, 116, 139, stopLabel) : fgRgb(118, 134, 158, stopLabel);
}

function formatWorkingStatusSuffix(
	elapsedPlain: string,
	light: boolean,
	stopHovered: boolean,
): WorkingStatusSuffix {
	const stopLabel = t("working.stop");
	const stopStyled = paintStopLabel(stopLabel, light, stopHovered);
	const elapsedStyled = light
		? fgRgb(124, 138, 160, elapsedPlain)
		: fgRgb(104, 118, 142, elapsedPlain);
	return {
		elapsedPlain,
		elapsedStyled,
		stopStyled,
		stopW: visibleWidth(stopLabel),
	};
}

function renderWorkingStepText(params: WorkingStepRenderParams): string {
	const trimmedCustom = params.customText?.trim();
	if (trimmedCustom) {
		return truncateToWidth(trimmedCustom, params.leftBudget, "…");
	}
	const rawStep = params.label || WORKING_VERBS[0]!;
	const leftPlain = `${POLARIS_STAR} ${rawStep}`;
	const clippedLeft = stripTerminalSequences(truncateToWidth(leftPlain, params.leftBudget, "…"));
	return paintGlimmerSweepText(clippedLeft, {
		theme: params.theme,
		light: params.light,
		elapsedMs: params.animMs,
		charsPerSecond: 17,
		leadPad: 7,
		trailPad: 13,
	});
}

/**
 * Рендерит спокойную строку статуса `Working` над Composer:
 * слева с `x = 4` — `✦ <step>` с 30fps каустической волной, справа — `<turn elapsed> [stop]`.
 */
export function renderWorkingStatusRow(
	width: number,
	options: RenderWorkingRowOptions = {},
): { readonly line: string; readonly stopHit?: HitBox } {
	if (width <= 0) return { line: "" };
	const { theme, light, animMs, snap } = resolveWorkingRenderContext(options);

	const outerPad = computeOuterCanvasMargin(width);
	const leftPad = Math.min(width - 1, outerPad + 2);
	const rightPad = outerPad;
	const leftMargin = " ".repeat(leftPad);
	const rightMargin = " ".repeat(rightPad);

	const suffix = formatWorkingStatusSuffix(snap.elapsedText, light, Boolean(options.stopHovered));
	const rightCluster = `${suffix.elapsedStyled} ${suffix.stopStyled}`;
	const rightClusterW = visibleWidth(rightCluster);

	const innerAvail = Math.max(1, width - leftPad - rightPad);
	const showRight = innerAvail >= rightClusterW + 6;
	const minGap = showRight ? 2 : 0;
	const leftBudget = showRight ? Math.max(1, innerAvail - rightClusterW - minGap) : innerAvail;

	const leftStyled = renderWorkingStepText({
		theme,
		light,
		animMs,
		label: snap.label,
		leftBudget,
		customText: options.customText,
	});
	const leftW = visibleWidth(leftStyled);

	if (!showRight) {
		const row = `${leftMargin}${leftStyled}`;
		return {
			line: row + " ".repeat(Math.max(0, width - visibleWidth(row))),
		};
	}

	const gapSpaces = Math.max(1, width - leftPad - leftW - rightClusterW - rightPad);
	const stopXStart = leftPad + leftW + gapSpaces + visibleWidth(suffix.elapsedPlain) + 1;
	const stopHit: HitBox = {
		id: "working-stop",
		xStart: stopXStart,
		xEnd: stopXStart + suffix.stopW,
		onClick: () => {
			options.onStop?.();
		},
	};

	const line = `${leftMargin}${leftStyled}${" ".repeat(gapSpaces)}${rightCluster}${rightMargin}`;
	const padTail = Math.max(0, width - visibleWidth(line));
	return {
		line: padTail > 0 ? `${line}${" ".repeat(padTail)}` : line,
		stopHit,
	};
}

/**
 * Форматирует компактный сегмент статуса `Working` для верхней рамки Composer (`╭─ ✦ Weaving… · 3.2s [stop] ─╮`),
 * возвращая стилизованный текст и локальное смещение кнопки `[stop]` внутри сегмента.
 */
export function renderInlineWorkingStatusBorder(
	maxWidth: number,
	options: RenderWorkingRowOptions = {},
): { readonly text: string; readonly stopOffset?: number; readonly stopWidth?: number } {
	if (maxWidth <= 2) return { text: "" };
	const { theme, light, animMs, snap } = resolveWorkingRenderContext(options);
	const suffix = formatWorkingStatusSuffix(snap.elapsedText, light, Boolean(options.stopHovered));
	const sepStyled = theme.fg("dim", " · ");

	const elapsedW = visibleWidth(suffix.elapsedPlain);
	const suffixPlainW = 3 + elapsedW + 1 + suffix.stopW;
	const includeSuffix = maxWidth >= suffixPlainW + 14;
	const leftBudget = includeSuffix ? Math.max(4, maxWidth - suffixPlainW) : maxWidth;

	const leftStyled = renderWorkingStepText({
		theme,
		light,
		animMs,
		label: snap.label,
		leftBudget,
		customText: options.customText,
	});
	const leftW = visibleWidth(leftStyled);
	if (leftW === 0) return { text: "" };
	if (!includeSuffix) return { text: leftStyled };

	const stopOffset = leftW + 3 + elapsedW + 1;
	return {
		text: `${leftStyled}${sepStyled}${suffix.elapsedStyled} ${suffix.stopStyled}`,
		stopOffset,
		stopWidth: suffix.stopW,
	};
}

function resumeWorkingWaveIfBusy(state: ComposerWorkingState, ctx: ExtensionContext): void {
	if (ctx.isIdle?.() !== false) return;
	if (!state.controller.isActive()) {
		state.controller.beginTurn();
	}
	startComposerWorkingWave();
}

export function bindComposerWorkingIndicator(ctx: ExtensionContext): void {
	if (ctx.mode !== "tui" || !ctx.hasUI) return;
	const state = getWorkingState();
	state.ctx = ctx;
	deactivateAnimationSurface(COMPOSER_SURFACE_KEY);
	if (state.suppressed) return;
	/* Однокадровый индикатор не запускает 80ms таймер в Loader хоста */
	ctx.ui.setWorkingIndicator(buildWaveIndicator({ theme: ctx.ui.theme }));
	resumeWorkingWaveIfBusy(state, ctx);
}

export function setComposerWorkingSuppressed(suppressed: boolean, ctx?: ExtensionContext): void {
	const state = getWorkingState();
	state.suppressed = suppressed;
	if (suppressed) {
		deactivateAnimationSurface(COMPOSER_SURFACE_KEY);
		return;
	}
	const targetCtx = ctx ?? state.ctx;
	if (targetCtx && targetCtx.mode === "tui" && targetCtx.hasUI) {
		targetCtx.ui.setWorkingIndicator(buildWaveIndicator({ theme: targetCtx.ui.theme }));
		resumeWorkingWaveIfBusy(state, targetCtx);
	}
}

export function restoreDefaultWorkingIndicator(ctx?: ExtensionContext): void {
	const state = getWorkingState();
	if (state.ctx && (!ctx || state.ctx === ctx)) {
		setComposerWorkingSuppressed(false, ctx ?? state.ctx);
		return;
	}
	state.suppressed = false;
	ctx?.ui.setWorkingIndicator();
}

function startComposerWorkingWave(): void {
	const state = getWorkingState();
	const ctx = state.ctx;
	if (isComposerWorkingSuppressed() || !ctx || ctx.mode !== "tui" || !ctx.hasUI) return;
	activateAnimationSurface(COMPOSER_SURFACE_KEY, () => {
		const current = getWorkingState();
		const activeCtx = current.ctx;
		if (
			isComposerWorkingSuppressed() ||
			!activeCtx ||
			activeCtx.mode !== "tui" ||
			!activeCtx.hasUI
		) {
			deactivateAnimationSurface(COMPOSER_SURFACE_KEY);
			return;
		}
		requestRender();
	});
}

function stopComposerWorkingWave(clearContext = false): void {
	deactivateAnimationSurface(COMPOSER_SURFACE_KEY);
	if (clearContext) {
		const state = getWorkingState();
		state.ctx = undefined;
		state.suppressed = false;
	}
}

function finishWorkingTurn(clearContext: boolean): void {
	getWorkingStatusController().endTurn();
	stopComposerWorkingWave(clearContext);
	stopAllAnimations();
}

function extractLatestThinkingText(message: unknown): string {
	if (!message || typeof message !== "object") return "";
	const content = (message as { content?: unknown }).content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (let i = content.length - 1; i >= 0; i -= 1) {
		const item = content[i] as { type?: unknown; thinking?: unknown } | undefined;
		if (item?.type !== "thinking") {
			if (parts.length > 0) break;
			continue;
		}
		if (typeof item.thinking === "string" && item.thinking.trim()) {
			parts.unshift(item.thinking);
		}
	}
	return parts.join("\n\n");
}

export function registerComposerWorkingAnimation(pi: ExtensionAPI): void {
	registerSlotOwnershipChangeListener("workingIndicator.wave", (slotId, ownerId) => {
		if (slotId !== "workingIndicator") return;
		if (ownerId !== PI_UI_OWNER_ID) {
			deactivateAnimationSurface(COMPOSER_SURFACE_KEY);
			return;
		}
		const state = getWorkingState();
		if (state.ctx && !state.suppressed) {
			resumeWorkingWaveIfBusy(state, state.ctx);
		}
	});

	pi.on("agent_start", () => {
		getWorkingStatusController().beginTurn();
		startComposerWorkingWave();
	});

	pi.on("turn_start", () => {
		const ctrl = getWorkingStatusController();
		if (!ctrl.isActive()) {
			ctrl.beginTurn();
		}
		startComposerWorkingWave();
	});

	pi.on("message_update", (event) => {
		const ctrl = getWorkingStatusController();
		const type = event.assistantMessageEvent?.type;
		if (type === "thinking_start" || type === "thinking_delta") {
			ctrl.onThinkingDelta(extractLatestThinkingText(event.message));
		} else if (type === "text_start" || type === "text_delta") {
			ctrl.onTextStream();
		}
	});

	pi.on("tool_execution_start", (event, ctx) => {
		if (typeof event.toolName !== "string") return;
		getWorkingStatusController().onToolStart(
			event.toolCallId,
			event.toolName,
			event.args,
			ctx?.cwd,
		);
	});

	pi.on("tool_execution_end", (event) => {
		getWorkingStatusController().onToolEnd(event.toolCallId);
	});

	pi.on("agent_end", () => finishWorkingTurn(false));
	pi.on("agent_settled", () => finishWorkingTurn(false));
	pi.on("session_shutdown", () => finishWorkingTurn(true));
}
