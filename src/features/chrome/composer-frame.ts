import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
	CURSOR_MARKER,
	renderFakeCursor,
	sliceByColumn,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import {
	fgRgb,
	isLightTheme,
	renderPill,
	type HitBox,
	type RgbTuple,
} from "../../shared/ansi.ts";
import { COMPOSER_PLACEHOLDER } from "../../shared/composer-port.ts";
import { t } from "../../shared/i18n.ts";
import { loadPiUiUserConfig } from "../../shared/pi-ui-config.ts";
import { getSessionWorkflow, MODE_META } from "../../shared/session-workflow.ts";
import { setSessionMode, showPlanApproval } from "../plan-approval/index.ts";
import type { ComposerTransientHint } from "./composer-draft-core.ts";
import {
	getActiveComposerPopoverKind,
	openComposerPopover,
} from "./composer-popovers.ts";
import {
	isComposerWorkingSuppressed,
	renderInlineWorkingStatusBorder,
} from "./working-indicator.ts";

export interface ComposerLayoutLine {
	readonly text: string;
	readonly hasCursor: boolean;
	readonly cursorPos?: number;
}

export interface ComposerWorkingIndicatorProbe {
	readonly embedWorkingStatus?: boolean;
	readonly workingStatusIndicator?: {
		readonly kind?: string;
		readonly renderInBorder?: (maxWidth: number) => string;
		readonly renderSpinnerInBorder?: (maxWidth: number) => string;
	};
}

const frameGraphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function firstFrameGrapheme(text: string): string {
	const first = frameGraphemeSegmenter.segment(text)[Symbol.iterator]().next();
	return first.done ? (text[0] ?? "") : first.value.segment;
}

export function fitExactComposerWidth(text: string, targetWidth: number): string {
	if (targetWidth <= 0) return "";
	const w = visibleWidth(text);
	if (w === targetWidth) return text;
	if (w < targetWidth) return text + " ".repeat(targetWidth - w);
	const sliced = sliceByColumn(text, 0, targetWidth, true);
	const slicedW = visibleWidth(sliced);
	return slicedW < targetWidth ? sliced + " ".repeat(targetWidth - slicedW) : sliced;
}

export function resolveComposerFrameBorderRgb(theme: Theme): RgbTuple {
	const st = getSessionWorkflow();
	const light = isLightTheme(theme);
	if (st.mode === "plan") return light ? [180, 83, 9] : [196, 160, 92];
	if (st.mode === "auto") return light ? [2, 132, 199] : [100, 178, 240];
	if (st.isStreaming) return light ? [37, 99, 235] : [97, 175, 239];
	return light ? [148, 163, 184] : [76, 91, 115];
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
	const {
		boxWidth,
		outerPad,
		pi,
		ctx,
		theme,
		paintBorder: bLine,
		hoveredBadge,
		transientHint,
		statusProbe,
		scrollOffset,
		visibleRows,
		onAbortActiveTurn,
		onScrollUp,
	} = params;

	const hits: HitBox[] = [];
	const spanWidth = Math.max(0, boxWidth - 2);
	const margin = " ".repeat(outerPad);
	if (spanWidth === 0) {
		return { line: `${margin}${bLine("╭")}${bLine("╮")}${margin}`, hits };
	}

	const st = getSessionWorkflow();
	const allPills: Array<{ id: string; str: string; onClick: () => void }> = [];
	if (st.mode !== "always-approve") {
		const meta = MODE_META[st.mode];
		allPills.push({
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
		allPills.push({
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

	let fittingPills = allPills;
	const computePillsWidth = (list: typeof allPills) =>
		list.reduce((sum, p) => sum + visibleWidth(p.str) + 1, 0);
	while (fittingPills.length > 0 && computePillsWidth(fittingPills) + 2 > spanWidth) {
		fittingPills = fittingPills.slice(0, -1);
	}
	const pillsWidth = computePillsWidth(fittingPills);

	let leftStatus = "";
	const activeTransientHint = !loadPiUiUserConfig().showShortcutsBar ? transientHint : undefined;
	if (activeTransientHint) {
		const hintRgb: RgbTuple = isLightTheme(theme) ? [180, 83, 9] : [229, 192, 123];
		const maxHintW = Math.max(1, spanWidth - pillsWidth - 4);
		const clippedHint = truncateToWidth(activeTransientHint.text, maxHintW, "…");
		if (visibleWidth(clippedHint) > 0 && visibleWidth(clippedHint) + pillsWidth + 3 <= spanWidth) {
			leftStatus = `${bLine("─")} ${fgRgb(hintRgb, clippedHint)} `;
		}
	} else if (
		statusProbe.embedWorkingStatus &&
		statusProbe.workingStatusIndicator?.kind === "working"
	) {
		const maxWorkingW = Math.max(1, spanWidth - pillsWidth - 4);
		const customText = isComposerWorkingSuppressed()
			? statusProbe.workingStatusIndicator.renderInBorder?.(maxWorkingW)
			: undefined;
		const workingSegment = renderInlineWorkingStatusBorder(maxWorkingW, {
			theme,
			stopHovered: hoveredBadge === "working-stop",
			customText,
		});
		const segW = visibleWidth(workingSegment.text);
		if (segW > 0 && segW + pillsWidth + 3 <= spanWidth) {
			leftStatus = `${bLine("─")} ${workingSegment.text} `;
			if (workingSegment.stopOffset !== undefined && workingSegment.stopWidth !== undefined) {
				const stopXStart = outerPad + 3 + workingSegment.stopOffset;
				hits.push({
					id: "working-stop",
					xStart: stopXStart,
					xEnd: stopXStart + workingSegment.stopWidth,
					y: 0,
					onClick: onAbortActiveTurn,
				});
			}
		}
	} else if (
		statusProbe.embedWorkingStatus &&
		statusProbe.workingStatusIndicator &&
		statusProbe.workingStatusIndicator.kind !== "working"
	) {
		const maxStatusW = Math.max(1, spanWidth - pillsWidth - 4);
		let statusCandidate = statusProbe.workingStatusIndicator.renderInBorder?.(maxStatusW) ?? "";
		if (visibleWidth(statusCandidate) + pillsWidth + 4 > spanWidth) {
			statusCandidate = statusProbe.workingStatusIndicator.renderSpinnerInBorder?.(maxStatusW) ?? "";
		}
		if (
			visibleWidth(statusCandidate) > 0 &&
			visibleWidth(statusCandidate) + pillsWidth + 3 <= spanWidth
		) {
			leftStatus = `${bLine("─")} ${statusCandidate} `;
		}
	}

	const leftPart = leftStatus || bLine("─");
	const leftPartW = visibleWidth(leftPart);
	const overflowLabel = scrollOffset > 0 ? ` ↑ ${scrollOffset} ` : "";
	const overflowText = overflowLabel
		? hoveredBadge === "scroll-up"
			? theme.fg("accent", overflowLabel)
			: theme.fg("dim", overflowLabel)
		: "";
	const overflowW = visibleWidth(overflowText);
	const includeOverflow = overflowW > 0 && leftPartW + overflowW + pillsWidth + 1 <= spanWidth;

	const fillCount = Math.max(
		0,
		spanWidth - leftPartW - (includeOverflow ? overflowW : 0) - pillsWidth,
	);
	let row = `${bLine("╭")}${leftPart}`;
	if (includeOverflow) {
		const leftDashes = Math.floor(fillCount / 2);
		const rightDashes = fillCount - leftDashes;
		const upXStart = outerPad + visibleWidth(row) + leftDashes;
		hits.push({
			id: "scroll-up",
			xStart: upXStart,
			xEnd: upXStart + overflowW,
			y: 0,
			onClick: () => onScrollUp(-Math.max(1, visibleRows - 1)),
		});
		row += `${bLine("─".repeat(leftDashes))}${overflowText}${bLine("─".repeat(rightDashes))}`;
	} else {
		row += bLine("─".repeat(fillCount));
	}

	let curX = outerPad + visibleWidth(row);
	for (const pill of fittingPills) {
		const pw = visibleWidth(pill.str);
		hits.push({
			id: pill.id,
			xStart: curX,
			xEnd: curX + pw,
			y: 0,
			onClick: pill.onClick,
		});
		row += `${pill.str}${bLine("─")}`;
		curX += pw + 1;
	}

	const remaining = Math.max(0, boxWidth - 1 - visibleWidth(row));
	if (remaining > 0) {
		row += bLine("─".repeat(remaining));
	}
	const closed = `${margin}${row}${bLine("╮")}${margin}`;
	return { line: fitExactComposerWidth(closed, boxWidth + outerPad * 2), hits };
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
		paintBorder: bLine,
		hoveredBadge,
		onScrollDown,
	} = params;

	const hits: HitBox[] = [];
	const spanWidth = Math.max(0, boxWidth - 2);
	const margin = " ".repeat(outerPad);
	if (spanWidth === 0) {
		return { line: `${margin}${bLine("╰")}${bLine("╯")}${margin}`, hits };
	}

	const light = isLightTheme(theme);
	const activePopover = getActiveComposerPopoverKind();

	const downLabel = hiddenBelow > 0 ? ` ↓ ${hiddenBelow} ` : "";
	const downText = downLabel
		? hoveredBadge === "scroll-down"
			? theme.fg("accent", downLabel)
			: theme.fg("dim", downLabel)
		: "";
	const downW = visibleWidth(downText);

	let zones: Array<{ id: string; text: string; onClick: () => void }> = [];
	if (spanWidth >= 32) {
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

		zones = [
			{
				id: "popover-model",
				text: paintZone("popover-model", "model", modelLabel),
				onClick: () => openComposerPopover(pi, ctx, "model"),
			},
			{
				id: "popover-thinking",
				text: paintZone("popover-thinking", "thinking", thinkingLabel),
				onClick: () => openComposerPopover(pi, ctx, "thinking"),
			},
			{
				id: "popover-mode",
				text: paintZone("popover-mode", "mode", modeLabel, modeRgb),
				onClick: () => openComposerPopover(pi, ctx, "mode"),
			},
		];
	}

	const sep = theme.fg("dim", " · ");
	const sepW = 3;
	const zonesContentW =
		zones.length > 0
			? zones.reduce((sum, z) => sum + visibleWidth(z.text), 0) + sepW * (zones.length - 1)
			: 0;
	const trailingDashes = 2;
	const rightBlockW = zones.length > 0 ? 1 + zonesContentW + 1 + trailingDashes : 0;
	const includeZones = zones.length > 0 && rightBlockW + 2 <= spanWidth;

	const availLeft = includeZones ? spanWidth - rightBlockW : spanWidth;
	const includeDown = downW > 0 && downW + 2 <= availLeft;

	let row = bLine("╰");
	if (includeDown) {
		const fillLeft = Math.max(0, availLeft - downW);
		const leftDashes = Math.min(2, fillLeft);
		const midDashes = fillLeft - leftDashes;
		const downXStart = outerPad + 1 + leftDashes;
		hits.push({
			id: "scroll-down",
			xStart: downXStart,
			xEnd: downXStart + downW,
			y: bottomRowY,
			onClick: () => onScrollDown(Math.max(1, visibleRows - 1)),
		});
		row += `${bLine("─".repeat(leftDashes))}${downText}${bLine("─".repeat(midDashes))}`;
	} else {
		row += bLine("─".repeat(availLeft));
	}

	if (includeZones) {
		row += " ";
		let curX = outerPad + visibleWidth(row);
		for (let i = 0; i < zones.length; i += 1) {
			const zone = zones[i]!;
			const zw = visibleWidth(zone.text);
			hits.push({
				id: zone.id,
				xStart: curX,
				xEnd: curX + zw,
				y: bottomRowY,
				onClick: zone.onClick,
			});
			row += zone.text;
			curX += zw;
			if (i < zones.length - 1) {
				row += sep;
				curX += sepW;
			}
		}
		row += ` ${bLine("─".repeat(trailingDashes))}`;
	}

	const closed = `${margin}${row}${bLine("╯")}${margin}`;
	return { line: fitExactComposerWidth(closed, boxWidth + outerPad * 2), hits };
}

export function renderComposerLayoutLineWithCursor(params: {
	readonly layoutLine: ComposerLayoutLine;
	readonly contentWidth: number;
	readonly focused: boolean;
	readonly segmentGraphemes?: (text: string) => Iterable<Intl.SegmentData>;
}): string {
	const { layoutLine, contentWidth, focused, segmentGraphemes } = params;
	let displayText = layoutLine.text;
	let lineVisibleWidth = visibleWidth(layoutLine.text);
	if (layoutLine.hasCursor && layoutLine.cursorPos !== undefined) {
		const before = displayText.slice(0, layoutLine.cursorPos);
		const after = displayText.slice(layoutLine.cursorPos);
		const marker = focused ? CURSOR_MARKER : "";
		if (after.length > 0) {
			const segs = segmentGraphemes
				? [...segmentGraphemes(after)]
				: [...frameGraphemeSegmenter.segment(after)];
			const head = segs[0]?.segment || "";
			const restAfter = after.slice(head.length);
			displayText = `${before}${marker}${renderFakeCursor(head)}${restAfter}`;
		} else {
			displayText = `${before}${marker}${renderFakeCursor(" ")}`;
			lineVisibleWidth += 1;
		}
	}
	const padding = " ".repeat(Math.max(0, contentWidth - lineVisibleWidth));
	return `${displayText}${padding}`;
}

export function renderComposerEmptyPlaceholderCell(params: {
	readonly innerWidth: number;
	readonly theme: Theme;
	readonly focused: boolean;
	readonly placeholderText?: string;
}): string {
	const { innerWidth, theme, focused, placeholderText = COMPOSER_PLACEHOLDER } = params;
	const marker = focused ? CURSOR_MARKER : "";
	const clipped = truncateToWidth(placeholderText, innerWidth, "…");
	if (!clipped) {
		return fitExactComposerWidth(`${marker}${renderFakeCursor(" ")}`, innerWidth);
	}
	const head = firstFrameGrapheme(clipped);
	const rest = clipped.slice(head.length);
	const styled = `${marker}${renderFakeCursor(theme.fg("dim", head))}${rest ? theme.fg("dim", rest) : ""}`;
	return fitExactComposerWidth(styled, innerWidth);
}
