import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import {
	fgRgb,
	isLightTheme,
	renderPill,
	type HitBox,
	type RgbTuple,
} from "../../shared/ansi.ts";
import { getActiveComposerEditor } from "../../shared/composer-port.ts";
import { t } from "../../shared/i18n.ts";
import { loadPiUiUserConfig } from "../../shared/pi-ui-config.ts";
import { getSessionWorkflow, MODE_META } from "../../shared/session-workflow.ts";
import {
	invokeOpenCommandPalette as showCommandPalette,
	runAppAction,
} from "../../shared/ui-action-bridge.ts";
import { cycleSessionMode, setSessionMode, showPlanApproval } from "../plan-approval/index.ts";
import {
	acceptActivePromptSuggestion,
	dismissActivePromptSuggestion,
	hasActivePromptSuggestion,
} from "../prompt-suggestion/index.ts";
import type { ChromeComposerAccess as ComposerPort, ComposerTransientHint } from "./composer-draft-core.ts";
import {
	fitExactComposerWidth,
	renderComposerEmptyPlaceholderCell,
	renderPureComposerBottomBorder,
	renderPureComposerTopBorder,
	resolvePureComposerBorderRgb,
	type ComposerBottomBorderZone,
	type ComposerTopBorderLeftStatus,
	type ComposerTopBorderPill,
	type ComposerWorkingIndicatorProbe,
} from "./composer-frame.ts";
import { getActiveComposerPopoverKind, openComposerPopover } from "./composer-popovers.ts";
import {
	isComposerWorkingSuppressed,
	renderInlineWorkingStatusBorder,
} from "./working-indicator.ts";

export {
	fitExactComposerWidth,
	renderComposerEmptyPlaceholderCell,
	type ComposerWorkingIndicatorProbe,
};

export interface ShortcutHintItem {
	readonly id: string;
	readonly label: string;
	readonly tone?: "default" | "warning" | "accent";
	readonly onClick: () => void;
}

export interface ParkedAskUserLike {
	isParked(): boolean;
	returnToQuestion(): void;
}

export function resolveComposerFrameBorderRgb(theme: Theme): RgbTuple {
	const st = getSessionWorkflow();
	return resolvePureComposerBorderRgb(st.mode, st.isStreaming, isLightTheme(theme));
}

function buildTopBorderPills(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	theme: Theme,
	hoveredBadge: string | null,
): ComposerTopBorderPill[] {
	const st = getSessionWorkflow();
	const pills: ComposerTopBorderPill[] = [];
	if (st.mode !== "always-approve") {
		const meta = MODE_META[st.mode];
		pills.push({
			id: "mode",
			str: renderPill(meta.label, {
				hovered: hoveredBadge === "mode",
				active: true,
				variant: st.mode === "plan" ? "warning" : "secondary",
				theme,
			}),
			onClick: () => setSessionMode(pi, ctx, "always-approve"),
		});
	}
	if (st.planLines.length > 0) {
		const commentCount = Object.keys(st.planComments).length;
		pills.push({
			id: "plan",
			str: renderPill(
				commentCount > 0
					? t("composer.pill.planWithComments", { count: commentCount })
					: t("composer.pill.plan"),
				{
					hovered: hoveredBadge === "plan",
					active: true,
					variant: "warning",
					theme,
				},
			),
			onClick: () => void showPlanApproval(pi, ctx),
		});
	}
	return pills;
}

function buildTopBorderLeftStatus(params: {
	readonly maxWidth: number;
	readonly spanWidth: number;
	readonly pillsWidth: number;
	readonly theme: Theme;
	readonly hoveredBadge: string | null;
	readonly transientHint: ComposerTransientHint | undefined;
	readonly statusProbe: ComposerWorkingIndicatorProbe;
	readonly onAbortActiveTurn: () => void;
}): ComposerTopBorderLeftStatus | undefined {
	const {
		maxWidth,
		spanWidth,
		pillsWidth,
		theme,
		hoveredBadge,
		transientHint,
		statusProbe,
		onAbortActiveTurn,
	} = params;

	const activeTransientHint = !loadPiUiUserConfig().showShortcutsBar ? transientHint : undefined;
	if (activeTransientHint) {
		const hintRgb: RgbTuple = isLightTheme(theme) ? [180, 83, 9] : [229, 192, 123];
		const clippedHint = truncateToWidth(activeTransientHint.text, maxWidth, "…");
		if (visibleWidth(clippedHint) > 0) {
			return { text: fgRgb(hintRgb, clippedHint) };
		}
		return undefined;
	}

	if (!statusProbe.embedWorkingStatus || !statusProbe.workingStatusIndicator) {
		return undefined;
	}

	if (statusProbe.workingStatusIndicator.kind === "working") {
		const customText = isComposerWorkingSuppressed()
			? statusProbe.workingStatusIndicator.renderInBorder?.(maxWidth)
			: undefined;
		const workingSegment = renderInlineWorkingStatusBorder(maxWidth, {
			theme,
			stopHovered: hoveredBadge === "working-stop",
			customText,
		});
		return {
			text: workingSegment.text,
			stopOffset: workingSegment.stopOffset,
			stopWidth: workingSegment.stopWidth,
			onStopClick: onAbortActiveTurn,
		};
	}

	let statusCandidate = statusProbe.workingStatusIndicator.renderInBorder?.(maxWidth) ?? "";
	if (visibleWidth(statusCandidate) + pillsWidth + 4 > spanWidth) {
		statusCandidate = statusProbe.workingStatusIndicator.renderSpinnerInBorder?.(maxWidth) ?? "";
	}
	return visibleWidth(statusCandidate) > 0 ? { text: statusCandidate } : undefined;
}

export function renderComposerTopBorder(params: {
	readonly boxWidth: number;
	readonly outerPad: number;
	readonly pi: ExtensionAPI;
	readonly ctx: ExtensionContext;
	readonly theme: Theme;
	readonly paintBorder: (s: string) => string;
	readonly hoveredBadge: string | null;
	readonly transientHint: ComposerTransientHint | undefined;
	readonly statusProbe: ComposerWorkingIndicatorProbe;
	readonly scrollOffset: number;
	readonly visibleRows: number;
	readonly onAbortActiveTurn: () => void;
	readonly onScrollUp: (step: number) => void;
}): { readonly line: string; readonly hits: HitBox[] } {
	const spanWidth = Math.max(0, params.boxWidth - 2);
	const pills = buildTopBorderPills(params.pi, params.ctx, params.theme, params.hoveredBadge);

	return renderPureComposerTopBorder({
		boxWidth: params.boxWidth,
		outerPad: params.outerPad,
		theme: params.theme,
		paintBorder: params.paintBorder,
		hoveredBadge: params.hoveredBadge,
		pills,
		resolveLeftStatus: (maxWidth, pillsWidth) =>
			buildTopBorderLeftStatus({
				maxWidth,
				spanWidth,
				pillsWidth,
				theme: params.theme,
				hoveredBadge: params.hoveredBadge,
				transientHint: params.transientHint,
				statusProbe: params.statusProbe,
				onAbortActiveTurn: params.onAbortActiveTurn,
			}),
		scrollOffset: params.scrollOffset,
		visibleRows: params.visibleRows,
		onScrollUp: params.onScrollUp,
	});
}

function buildBottomBorderZones(params: {
	readonly spanWidth: number;
	readonly pi: ExtensionAPI;
	readonly ctx: ExtensionContext;
	readonly theme: Theme;
	readonly hoveredBadge: string | null;
}): ComposerBottomBorderZone[] {
	const { spanWidth, pi, ctx, theme, hoveredBadge } = params;
	if (spanWidth < 32) return [];

	const light = isLightTheme(theme);
	const activePopover = getActiveComposerPopoverKind();
	const wf = getSessionWorkflow();
	const modeMeta = MODE_META[wf.mode];
	const thinkingLevel = pi.getThinkingLevel?.() ?? "off";
	const rawModelLabel = ctx.model?.name || ctx.model?.id || t("composer.noModel");
	const maxModelChars = Math.max(10, Math.min(28, spanWidth - 26));
	const modelLabel = truncateToWidth(rawModelLabel, maxModelChars, "…");
	const thinkingLabel = `(${thinkingLevel})`;
	const modeLabel = modeMeta.label;

	const paintZone = (
		id: string,
		popKind: "model" | "thinking" | "mode",
		label: string,
		modeRgb?: RgbTuple,
	): string => {
		const isHighlighted =
			activePopover !== undefined ? activePopover === popKind : hoveredBadge === id;
		if (isHighlighted) {
			return fgRgb(light ? [29, 78, 216] : [125, 207, 255], label);
		}
		if (modeRgb) {
			return fgRgb(modeRgb, label);
		}
		return theme.fg("muted", label);
	};

	const modeRgb: RgbTuple | undefined =
		wf.mode === "plan"
			? light
				? [180, 83, 9]
				: [229, 192, 123]
			: wf.mode === "auto"
				? light
					? [2, 132, 199]
					: [100, 178, 240]
				: undefined;

	const zoneSpecs: readonly (readonly [string, "model" | "thinking" | "mode", string, RgbTuple?])[] = [
		["popover-model", "model", modelLabel],
		["popover-thinking", "thinking", thinkingLabel],
		["popover-mode", "mode", modeLabel, modeRgb],
	];

	return zoneSpecs.map(([id, kind, label, rgb]) => ({
		id,
		text: paintZone(id, kind, label, rgb),
		onClick: () => openComposerPopover(pi, ctx, kind),
	}));
}

export function renderComposerBottomBorder(params: {
	readonly boxWidth: number;
	readonly outerPad: number;
	readonly hiddenBelow: number;
	readonly bottomRowY: number;
	readonly visibleRows: number;
	readonly pi: ExtensionAPI;
	readonly ctx: ExtensionContext;
	readonly theme: Theme;
	readonly paintBorder: (s: string) => string;
	readonly hoveredBadge: string | null;
	readonly onScrollDown: (step: number) => void;
}): { readonly line: string; readonly hits: HitBox[] } {
	const {
		boxWidth,
		outerPad,
		hiddenBelow,
		bottomRowY,
		visibleRows,
		pi,
		ctx,
		theme,
		paintBorder,
		hoveredBadge,
		onScrollDown,
	} = params;
	const zones = buildBottomBorderZones({
		spanWidth: Math.max(0, boxWidth - 2),
		pi,
		ctx,
		theme,
		hoveredBadge,
	});

	return renderPureComposerBottomBorder({
		boxWidth,
		outerPad,
		hiddenBelow,
		bottomRowY,
		visibleRows,
		theme,
		paintBorder,
		hoveredBadge,
		zones,
		onScrollDown,
	});
}

function buildTrailingShortcutHints(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
): ShortcutHintItem[] {
	return [
		{
			id: "commands",
			label: t("shortcutsBar.commands"),
			onClick: () => void showCommandPalette(pi, ctx),
		},
		{
			id: "mode",
			label: t("shortcutsBar.mode"),
			onClick: () => cycleSessionMode(pi, ctx),
		},
	];
}

function buildMidTurnShortcutHints(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	editor: ComposerPort | undefined,
): ShortcutHintItem[] {
	const midTurn = loadPiUiUserConfig().midTurnEnter;
	return [
		{
			id: "midturn-enter",
			label: midTurn === "steer" ? t("shortcutsBar.steer") : t("shortcutsBar.queue"),
			onClick: () => editor?.triggerMidTurnAction(midTurn === "steer" ? "steer" : "queue"),
		},
		{
			id: "midturn-send-now",
			label: t("shortcutsBar.sendNow"),
			onClick: () => editor?.triggerMidTurnAction("send-now"),
		},
		{
			id: "midturn-alt",
			label: midTurn === "steer" ? t("shortcutsBar.altQueue") : t("shortcutsBar.altSteer"),
			onClick: () => editor?.triggerMidTurnAction(midTurn === "steer" ? "queue" : "steer"),
		},
		{
			id: "midturn-stop",
			label: t("shortcutsBar.stop"),
			tone: "warning",
			onClick: () => ctx.abort(),
		},
		...buildTrailingShortcutHints(pi, ctx),
	];
}

function buildIdleShortcutHints(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	editor: ComposerPort | undefined,
): ShortcutHintItem[] {
	const isEmpty = editor ? editor.isDraftCompletelyEmpty() : true;
	if (isEmpty && hasActivePromptSuggestion()) {
		return [
			{
				id: "sug-accept",
				label: t("shortcutsBar.accept"),
				tone: "accent",
				onClick: () => {
					if (editor) acceptActivePromptSuggestion(editor);
				},
			},
			{
				id: "sug-dismiss",
				label: t("shortcutsBar.dismiss"),
				onClick: () => dismissActivePromptSuggestion(),
			},
			...buildTrailingShortcutHints(pi, ctx),
		];
	}

	if (!isEmpty) {
		return [
			{
				id: "send",
				label: t("shortcutsBar.send"),
				onClick: () => {
					if (editor) editor.handleInput("\r");
				},
			},
			{
				id: "newline",
				label: t("shortcutsBar.newline"),
				onClick: () => {
					if (editor) editor.handleInput("\x1b[13;2u");
				},
			},
			{
				id: "clear",
				label: t("shortcutsBar.clear"),
				onClick: () => editor?.clearDraftWithUndo(),
			},
			{
				id: "undo",
				label: t("shortcutsBar.undo"),
				onClick: () => editor?.performUndo(),
			},
			{
				id: "commands",
				label: t("shortcutsBar.commands"),
				onClick: () => void showCommandPalette(pi, ctx),
			},
		];
	}

	return [
		{
			id: "mode",
			label: t("shortcutsBar.mode"),
			onClick: () => cycleSessionMode(pi, ctx),
		},
		{
			id: "model",
			label: t("shortcutsBar.model"),
			onClick: () => openComposerPopover(pi, ctx, "model"),
		},
		{
			id: "thinking",
			label: t("shortcutsBar.thinking"),
			onClick: () => openComposerPopover(pi, ctx, "thinking"),
		},
		{
			id: "commands",
			label: t("shortcutsBar.commands"),
			onClick: () => void showCommandPalette(pi, ctx),
		},
		{
			id: "tree",
			label: t("shortcutsBar.tree"),
			onClick: () => runAppAction("app.session.tree"),
		},
	];
}

export function resolveShortcutsBarHints(params: {
	readonly pi: ExtensionAPI;
	readonly ctx: ExtensionContext;
	readonly parkedController?: ParkedAskUserLike;
}): ShortcutHintItem[] {
	const { pi, ctx, parkedController } = params;
	const editor = getActiveComposerEditor<ComposerPort>();
	const transient = editor?.getTransientHint();

	if (parkedController?.isParked()) {
		return [
			{
				id: "return-question",
				label: t("shortcutsBar.returnQuestion"),
				tone: "accent",
				onClick: () => parkedController.returnToQuestion(),
			},
		];
	}

	if (transient) {
		if (transient.kind === "esc-clear") {
			return [
				{
					id: "transient-clear",
					label: transient.text,
					tone: "warning",
					onClick: () => editor?.clearDraftWithUndo(),
				},
			];
		}
		return [
			{
				id: "transient-stop",
				label: transient.text,
				tone: "warning",
				onClick: () => ctx.abort(),
			},
		];
	}

	const isIdle = ctx.isIdle?.() ?? true;
	if (!isIdle) {
		return buildMidTurnShortcutHints(pi, ctx, editor);
	}

	return buildIdleShortcutHints(pi, ctx, editor);
}
