import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, type OverlayOptions } from "@earendil-works/pi-tui";
import { fgRgb, paintThemeSurfaceRow, type RgbTuple } from "./ansi.ts";

export interface AnchoredPopupRect {
	readonly col: number;
	readonly row: number;
	readonly width: number;
	readonly height: number;
}

export interface AnchoredTriggerBounds {
	readonly xStart: number;
	readonly xEnd: number;
	readonly y: number;
}

export interface ClampAnchoredPopupParams {
	readonly anchorCol: number;
	readonly rowAbove: number;
	readonly rowBelow?: number;
	readonly width: number;
	readonly height: number;
	readonly termCols: number;
	readonly termRows: number;
}

export interface AnchoredHoverBridgeParams {
	readonly screenX: number;
	readonly screenY: number;
	readonly popupRect: AnchoredPopupRect;
	readonly enteredPopup: boolean;
	readonly triggerBounds?: AnchoredTriggerBounds;
}

export interface PopupFramedTopRowParams {
	readonly theme: Theme;
	readonly width: number;
	readonly title: string;
	readonly borderRgb: RgbTuple;
	readonly titleRgb: RgbTuple;
	readonly popupBg: RgbTuple;
	readonly rightSuffix?: string;
}

export interface PopupFramedBottomRowParams {
	readonly theme: Theme;
	readonly width: number;
	readonly borderRgb: RgbTuple;
	readonly popupBg: RgbTuple;
}

function isPointInRect(screenX: number, screenY: number, rect: AnchoredPopupRect): boolean {
	return (
		screenX >= rect.col &&
		screenX < rect.col + rect.width &&
		screenY >= rect.row &&
		screenY < rect.row + rect.height
	);
}

/**
 * Clamps an anchored Hover Popup rect inside terminal bounds, flipping below
 * the trigger row when placing it above overflows row 0 and space permits below.
 */
export function clampAnchoredPopupRect(params: ClampAnchoredPopupParams): AnchoredPopupRect {
	const { anchorCol, rowAbove, rowBelow, width, height, termCols, termRows } = params;
	const col = Math.max(1, Math.min(anchorCol, Math.max(1, termCols - width - 1)));
	let row = rowAbove - height;
	if (row < 0 && rowBelow !== undefined && rowBelow + height <= termRows) {
		row = rowBelow;
	}
	const clampedRow = Math.max(0, Math.min(row, Math.max(0, termRows - height)));
	return { col, row: clampedRow, width, height };
}

/**
 * Checks whether screen pointer coordinates lie inside the popup rect or in
 * the vertical hover bridge corridor between the trigger and popup before entry.
 */
export function isPointInAnchoredHoverBridge(params: AnchoredHoverBridgeParams): boolean {
	const { screenX, screenY, popupRect, enteredPopup, triggerBounds } = params;
	if (isPointInRect(screenX, screenY, popupRect)) {
		return true;
	}
	if (enteredPopup || !triggerBounds) {
		return false;
	}
	const { col, row, width, height } = popupRect;
	const minX = Math.min(triggerBounds.xStart, col) - 1;
	const maxX = Math.max(triggerBounds.xEnd, col + width);
	if (screenX < minX || screenX > maxX) {
		return false;
	}
	const popupBottom = row + height - 1;
	if (popupBottom < triggerBounds.y) {
		return screenY > popupBottom && screenY < triggerBounds.y;
	}
	if (row > triggerBounds.y) {
		return screenY > triggerBounds.y && screenY < row;
	}
	return false;
}

/**
 * Renders the top rounded border row of a framed Hover Popup on popupSurfaceBg.
 */
export function renderPopupFramedTopRow(params: PopupFramedTopRowParams): string {
	const { theme, width, title, borderRgb, titleRgb, popupBg, rightSuffix = "" } = params;
	const innerSpan = Math.max(2, width - 2);
	const suffixWidth = rightSuffix ? visibleWidth(rightSuffix) : 0;
	const clippedTitle = truncateToWidth(` ${title} `, Math.max(1, innerSpan - 2 - suffixWidth), "…");
	const titleWidth = visibleWidth(clippedTitle);
	const rightDashes = Math.max(0, innerSpan - 1 - titleWidth - suffixWidth);
	const b = (s: string) => fgRgb(borderRgb, s);
	return paintThemeSurfaceRow(
		theme,
		`${b("╭─")}${fgRgb(titleRgb, clippedTitle)}${b("─".repeat(rightDashes))}${rightSuffix}${b("╮")}`,
		width,
		popupBg,
	);
}

/**
 * Renders the bottom rounded border row of a framed Hover Popup on popupSurfaceBg.
 */
export function renderPopupFramedBottomRow(params: PopupFramedBottomRowParams): string {
	const { theme, width, borderRgb, popupBg } = params;
	const innerSpan = Math.max(2, width - 2);
	const b = (s: string) => fgRgb(borderRgb, s);
	return paintThemeSurfaceRow(
		theme,
		`${b("╰")}${b("─".repeat(innerSpan))}${b("╯")}`,
		width,
		popupBg,
	);
}

/**
 * Создаёт или обновляет геометрию неперехватывающего `Hover Popup` оверлея по координатам прямоугольника.
 */
export function syncNonCapturingOverlayOptions(
	existing: OverlayOptions | undefined,
	bounds: { readonly col: number; readonly row: number; readonly width: number },
	visible: () => boolean,
): OverlayOptions {
	if (!existing) {
		return {
			nonCapturing: true,
			width: bounds.width,
			col: bounds.col,
			row: bounds.row,
			visible,
		};
	}
	existing.width = bounds.width;
	existing.col = bounds.col;
	existing.row = bounds.row;
	return existing;
}
