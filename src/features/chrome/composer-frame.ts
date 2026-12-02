import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	CURSOR_MARKER,
	renderFakeCursor,
	sliceByColumn,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import type { HitBox, RgbTuple } from "../../shared/ansi.ts";
import { COMPOSER_PLACEHOLDER } from "../../shared/composer-port.ts";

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

export interface ComposerTopBorderPill {
	readonly id: string;
	readonly str: string;
	readonly onClick: () => void;
}

export interface ComposerTopBorderLeftStatus {
	readonly text: string;
	readonly stopOffset?: number;
	readonly stopWidth?: number;
	readonly onStopClick?: () => void;
}

export interface ComposerTopBorderViewModel {
	readonly boxWidth: number;
	readonly outerPad: number;
	readonly theme: Theme;
	readonly paintBorder: (s: string) => string;
	readonly hoveredBadge: string | null;
	readonly pills: readonly ComposerTopBorderPill[];
	readonly resolveLeftStatus?: (maxWidth: number, pillsWidth: number) => ComposerTopBorderLeftStatus | undefined;
	readonly scrollOffset: number;
	readonly visibleRows: number;
	readonly onScrollUp: (step: number) => void;
}

export interface ComposerBottomBorderZone {
	readonly id: string;
	readonly text: string;
	readonly onClick: () => void;
}

export interface ComposerBottomBorderViewModel {
	readonly boxWidth: number;
	readonly outerPad: number;
	readonly hiddenBelow: number;
	readonly bottomRowY: number;
	readonly visibleRows: number;
	readonly theme: Theme;
	readonly paintBorder: (s: string) => string;
	readonly hoveredBadge: string | null;
	readonly zones: readonly ComposerBottomBorderZone[];
	readonly onScrollDown: (step: number) => void;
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

export function resolvePureComposerBorderRgb(
	mode: string,
	isStreaming: boolean,
	light: boolean,
): RgbTuple {
	if (mode === "plan") return light ? [180, 83, 9] : [196, 160, 92];
	if (mode === "auto") return light ? [2, 132, 199] : [100, 178, 240];
	if (isStreaming) return light ? [37, 99, 235] : [97, 175, 239];
	return light ? [148, 163, 184] : [76, 91, 115];
}

function selectFittingPills(
	pills: readonly ComposerTopBorderPill[],
	spanWidth: number,
): { readonly fitting: readonly ComposerTopBorderPill[]; readonly pillsWidth: number } {
	let fitting = [...pills];
	const computeWidth = (list: readonly ComposerTopBorderPill[]): number =>
		list.reduce((sum, p) => sum + visibleWidth(p.str) + 1, 0);
	while (fitting.length > 0 && computeWidth(fitting) + 2 > spanWidth) {
		fitting = fitting.slice(0, -1);
	}
	return { fitting, pillsWidth: computeWidth(fitting) };
}

function resolveTopLeftStatusPart(params: {
	readonly spanWidth: number;
	readonly pillsWidth: number;
	readonly outerPad: number;
	readonly paintBorder: (s: string) => string;
	readonly resolveLeftStatus?: (
		maxWidth: number,
		pillsWidth: number,
	) => ComposerTopBorderLeftStatus | undefined;
	readonly hits: HitBox[];
}): string {
	const { spanWidth, pillsWidth, outerPad, paintBorder, resolveLeftStatus, hits } = params;
	const maxStatusW = Math.max(1, spanWidth - pillsWidth - 4);
	const statusInfo = resolveLeftStatus?.(maxStatusW, pillsWidth);
	if (!statusInfo) return paintBorder("─");

	const segW = visibleWidth(statusInfo.text);
	if (segW <= 0 || segW + pillsWidth + 3 > spanWidth) {
		return paintBorder("─");
	}
	if (
		statusInfo.stopOffset !== undefined &&
		statusInfo.stopWidth !== undefined &&
		statusInfo.onStopClick
	) {
		const stopXStart = outerPad + 3 + statusInfo.stopOffset;
		hits.push({
			id: "working-stop",
			xStart: stopXStart,
			xEnd: stopXStart + statusInfo.stopWidth,
			y: 0,
			onClick: statusInfo.onStopClick,
		});
	}
	return `${paintBorder("─")} ${statusInfo.text} `;
}

function renderScrollArrowSpan(params: {
	readonly id: string;
	readonly text: string;
	readonly textWidth: number;
	readonly leftDashes: number;
	readonly rightDashes: number;
	readonly xStart: number;
	readonly y: number;
	readonly paintBorder: (s: string) => string;
	readonly onClick: () => void;
	readonly hits: HitBox[];
}): string {
	params.hits.push({
		id: params.id,
		xStart: params.xStart,
		xEnd: params.xStart + params.textWidth,
		y: params.y,
		onClick: params.onClick,
	});
	return `${params.paintBorder("─".repeat(params.leftDashes))}${params.text}${params.paintBorder("─".repeat(params.rightDashes))}`;
}

function formatScrollArrowText(
	theme: Theme,
	hoveredBadge: string | null,
	id: string,
	arrow: "↑" | "↓",
	count: number,
): string {
	if (count <= 0) return "";
	const label = ` ${arrow} ${count} `;
	return hoveredBadge === id ? theme.fg("accent", label) : theme.fg("dim", label);
}

function createEmptyBorderResult(
	outerPad: number,
	paintBorder: (s: string) => string,
	leftCorner: string,
	rightCorner: string,
): { readonly line: string; readonly hits: HitBox[] } {
	const margin = " ".repeat(outerPad);
	return {
		line: `${margin}${paintBorder(leftCorner)}${paintBorder(rightCorner)}${margin}`,
		hits: [],
	};
}

export function renderPureComposerTopBorder(
	vm: ComposerTopBorderViewModel,
): { readonly line: string; readonly hits: HitBox[] } {
	const {
		boxWidth,
		outerPad,
		theme,
		paintBorder: bLine,
		hoveredBadge,
		pills,
		resolveLeftStatus,
		scrollOffset,
		visibleRows,
		onScrollUp,
	} = vm;

	const spanWidth = Math.max(0, boxWidth - 2);
	if (spanWidth === 0) {
		return createEmptyBorderResult(outerPad, bLine, "╭", "╮");
	}
	const hits: HitBox[] = [];
	const margin = " ".repeat(outerPad);

	const { fitting: fittingPills, pillsWidth } = selectFittingPills(pills, spanWidth);
	const leftPart = resolveTopLeftStatusPart({
		spanWidth,
		pillsWidth,
		outerPad,
		paintBorder: bLine,
		resolveLeftStatus,
		hits,
	});
	const leftPartW = visibleWidth(leftPart);
	const overflowText = formatScrollArrowText(theme, hoveredBadge, "scroll-up", "↑", scrollOffset);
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
		row += renderScrollArrowSpan({
			id: "scroll-up",
			text: overflowText,
			textWidth: overflowW,
			leftDashes,
			rightDashes,
			xStart: outerPad + visibleWidth(row) + leftDashes,
			y: 0,
			paintBorder: bLine,
			onClick: () => onScrollUp(-Math.max(1, visibleRows - 1)),
			hits,
		});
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

export function renderPureComposerBottomBorder(
	vm: ComposerBottomBorderViewModel,
): { readonly line: string; readonly hits: HitBox[] } {
	const {
		boxWidth,
		outerPad,
		hiddenBelow,
		bottomRowY,
		visibleRows,
		theme,
		paintBorder: bLine,
		hoveredBadge,
		zones,
		onScrollDown,
	} = vm;

	const spanWidth = Math.max(0, boxWidth - 2);
	if (spanWidth === 0) {
		return createEmptyBorderResult(outerPad, bLine, "╰", "╯");
	}
	const hits: HitBox[] = [];
	const margin = " ".repeat(outerPad);

	const downText = formatScrollArrowText(theme, hoveredBadge, "scroll-down", "↓", hiddenBelow);
	const downW = visibleWidth(downText);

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
		row += renderScrollArrowSpan({
			id: "scroll-down",
			text: downText,
			textWidth: downW,
			leftDashes,
			rightDashes: fillLeft - leftDashes,
			xStart: outerPad + 1 + leftDashes,
			y: bottomRowY,
			paintBorder: bLine,
			onClick: () => onScrollDown(Math.max(1, visibleRows - 1)),
			hits,
		});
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
