import { visibleWidth } from "@earendil-works/pi-tui";
import { t } from "../../shared/i18n.ts";

export const QUOTE_SELECTION_POPUP_HEIGHT = 1;

export type SelectionPopupAction = "copy" | "quote";

export interface ActionZone {
	readonly action: SelectionPopupAction;
	readonly xStart: number;
	readonly xEnd: number;
}

export interface SelectionPopupAnchorContext {
	readonly focusCol: number;
	readonly focusRow: number;
	readonly anchorCol?: number;
	readonly anchorRow?: number;
	readonly viewportTop: number;
	readonly viewportBottom: number;
	readonly stickyBottom?: number;
	readonly rightReservedCols?: number;
	readonly copyOnSelect?: boolean;
	readonly copyOnly?: boolean;
}

export interface SelectionQuotePopupAnchorParams {
	readonly popupWidth: number;
	readonly popupHeight: number;
	readonly focusCol: number;
	readonly focusRow: number;
	readonly anchorCol?: number;
	readonly anchorRow?: number;
	readonly viewportTop: number;
	readonly viewportBottom: number;
	readonly stickyBottom?: number;
	readonly termCols: number;
	readonly rightReservedCols?: number;
}

function clampInt(value: number, min: number, max: number): number {
	return Math.max(min, Math.min(max, value));
}

function isUpwardSelectionDrag(params: SelectionQuotePopupAnchorParams): boolean {
	if (params.anchorRow === undefined) return false;
	if (params.focusRow < params.anchorRow) return true;
	return (
		params.focusRow === params.anchorRow &&
		params.anchorCol !== undefined &&
		params.focusCol < params.anchorCol
	);
}

function selectPreferredPopupRow(
	focusRow: number,
	popupHeight: number,
	minRow: number,
	maxRow: number,
	preferAbove: boolean,
): number {
	const rowAbove = focusRow - popupHeight;
	const rowBelow = focusRow + 1;
	const first = preferAbove ? rowAbove : rowBelow;
	const second = preferAbove ? rowBelow : rowAbove;
	if (first >= minRow && first <= maxRow) return first;
	if (second >= minRow && second <= maxRow) return second;
	return clampInt(focusRow, minRow, maxRow);
}

export function computeSelectionQuotePopupAnchor(
	params: SelectionQuotePopupAnchorParams,
): { readonly col: number; readonly row: number } {
	const popupWidth = Math.max(1, Math.floor(params.popupWidth));
	const popupHeight = Math.max(1, Math.floor(params.popupHeight));
	const termCols = Math.max(popupWidth, Math.floor(params.termCols));
	const rightReserved = Math.max(0, Math.floor(params.rightReservedCols ?? 0));

	const maxRightEdge = Math.max(popupWidth, termCols - rightReserved);
	const minCol = termCols > popupWidth + 1 ? 1 : 0;
	const maxCol = Math.max(minCol, maxRightEdge - popupWidth);
	const col = clampInt(Math.floor(params.focusCol - popupWidth / 2), minCol, maxCol);

	const stickyBottom = Math.max(
		params.viewportTop,
		Math.floor(params.stickyBottom ?? params.viewportTop),
	);
	const viewportBottom = Math.max(
		params.viewportTop + popupHeight,
		Math.floor(params.viewportBottom),
	);
	const minRow =
		viewportBottom - stickyBottom >= popupHeight ? stickyBottom : Math.max(0, params.viewportTop);
	const maxRow = Math.max(minRow, viewportBottom - popupHeight);

	const row = selectPreferredPopupRow(
		params.focusRow,
		popupHeight,
		minRow,
		maxRow,
		isUpwardSelectionDrag(params),
	);

	/* В верхних строках (0..3) TuiAltScreen рисует правый верхний тост Copied! поверх оверлеев */
	const flashSafeRightEdge =
		row <= 3 && termCols >= popupWidth + 18
			? Math.min(maxRightEdge, termCols - 15)
			: maxRightEdge;
	const effectiveMaxCol = Math.max(minCol, flashSafeRightEdge - popupWidth);

	return { col: clampInt(col, minCol, effectiveMaxCol), row };
}

export interface SelectionPopupLabels {
	readonly copyLabel: string;
	readonly quoteLabel: string;
	readonly copiedWord: string;
	readonly copiedPrefix: string;
}

export function getSelectionPopupLabels(): SelectionPopupLabels {
	const copiedWord = t("quotes.selectionPopup.copied");
	return {
		copyLabel: `[${t("quotes.selectionPopup.copy")}]`,
		quoteLabel: `[${t("quotes.selectionPopup.quoteAction")}]`,
		copiedWord,
		copiedPrefix: `${copiedWord} · `,
	};
}

export function computeSelectionPopupWidth(
	copyOnSelectMode: boolean,
	copyOnlyMode = false,
): number {
	const { copyLabel, quoteLabel, copiedWord, copiedPrefix } = getSelectionPopupLabels();
	if (copyOnlyMode) {
		return copyOnSelectMode
			? visibleWidth(` ${copiedWord} `)
			: visibleWidth(` ${copyLabel} `);
	}
	if (copyOnSelectMode) {
		return visibleWidth(` ${copiedPrefix}${quoteLabel} `);
	}
	return visibleWidth(` ${copyLabel}  ${quoteLabel} `);
}

export interface ScrollViewportRect {
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
}

export interface SelectionPointGeometry {
	readonly row: number;
	readonly col: number;
	readonly scrollTop?: number;
}

export function projectSelectionPointToScreen(
	point: SelectionPointGeometry | undefined,
	scrollBox: ScrollViewportRect | undefined,
	fallbackX: number,
	fallbackY: number,
): { readonly col: number; readonly row: number } {
	if (!point) return { col: fallbackX, row: fallbackY };
	if (point.scrollTop !== undefined && scrollBox) {
		const rawScreenRow = scrollBox.y + (point.row - point.scrollTop);
		return {
			col: clampInt(scrollBox.x + point.col, scrollBox.x, scrollBox.x + scrollBox.width - 1),
			row: clampInt(rawScreenRow, scrollBox.y, scrollBox.y + scrollBox.height - 1),
		};
	}
	return { col: point.col, row: point.row };
}

function computeEffectiveFocusColumn(params: {
	readonly baseCol: number;
	readonly rawX: number;
	readonly hasFocusPoint: boolean;
	readonly trimmedLineWidth: number;
	readonly lineOffset: number;
	readonly granularity?: string;
}): number {
	if (!params.hasFocusPoint) return params.baseCol;
	const lineEndScreenCol = params.lineOffset + params.trimmedLineWidth;
	if (params.granularity === "line") {
		return params.trimmedLineWidth > 0
			? clampInt(params.rawX, params.lineOffset, lineEndScreenCol)
			: params.rawX;
	}
	if (params.trimmedLineWidth > 0 && params.baseCol > lineEndScreenCol) {
		return lineEndScreenCol;
	}
	return params.baseCol;
}

export interface SelectionReleaseInput {
	readonly selectedText: string;
	readonly rawX: number;
	readonly rawY: number;
	readonly boundsStart?: SelectionPointGeometry;
	readonly boundsEnd?: SelectionPointGeometry;
	readonly focusPoint?: SelectionPointGeometry;
	readonly anchorPoint?: SelectionPointGeometry;
	readonly trimmedFocusLineWidth: number;
	readonly granularity?: string;
	readonly inModal: boolean;
	readonly inPrimaryScroll: boolean;
	readonly startedOnOverlay: boolean;
	readonly primaryScrollBox?: ScrollViewportRect;
	readonly activeScrollBox?: ScrollViewportRect;
	readonly termRows: number;
	readonly stickyVisibleHeight: number;
	readonly railVisible: boolean;
	readonly copyOnSelect: boolean;
}

export type SelectionReleaseOutcome =
	| { readonly kind: "hide" }
	| {
			readonly kind: "show";
			readonly selectedText: string;
			readonly anchor: SelectionPopupAnchorContext;
	  };

interface ClassifiedSelectionRegion {
	readonly inPrimaryTranscript: boolean;
	readonly inComposerDock: boolean;
	readonly crossedDockIntoTranscript: boolean;
}

function classifySelectionRegion(
	input: SelectionReleaseInput,
	boundsStart: SelectionPointGeometry,
	boundsEnd: SelectionPointGeometry,
): ClassifiedSelectionRegion {
	const inPrimaryTranscript = !input.inModal && input.inPrimaryScroll;
	const nonTranscriptPlain =
		!inPrimaryTranscript &&
		!input.inModal &&
		!input.startedOnOverlay &&
		input.primaryScrollBox !== undefined;
	if (!nonTranscriptPlain || !input.primaryScrollBox) {
		return {
			inPrimaryTranscript,
			inComposerDock: false,
			crossedDockIntoTranscript: false,
		};
	}
	const primaryBottom = input.primaryScrollBox.y + input.primaryScrollBox.height;
	return {
		inPrimaryTranscript,
		inComposerDock: boundsStart.row >= primaryBottom,
		crossedDockIntoTranscript:
			(boundsStart.row < primaryBottom) !== (boundsEnd.row < primaryBottom),
	};
}

function resolveTranscriptViewportSpan(
	inPrimaryTranscript: boolean,
	activeScrollBox: ScrollViewportRect | undefined,
	termRows: number,
	stickyVisibleHeight: number,
): { readonly viewportTop: number; readonly viewportBottom: number; readonly stickyBottom: number } {
	if (inPrimaryTranscript && activeScrollBox) {
		const viewportTop = activeScrollBox.y;
		return {
			viewportTop,
			viewportBottom: viewportTop + activeScrollBox.height,
			stickyBottom: viewportTop + Math.max(0, stickyVisibleHeight),
		};
	}
	return {
		viewportTop: 0,
		viewportBottom: Math.max(8, termRows),
		stickyBottom: 0,
	};
}

export function resolveSelectionReleaseOutcome(
	input: SelectionReleaseInput,
): SelectionReleaseOutcome {
	if (!input.selectedText.trim() || !input.boundsStart || !input.boundsEnd) {
		return { kind: "hide" };
	}

	/* Отсекаем случайные протяжки из нижнего дока Composer сквозь границу в ленту чата */
	const region = classifySelectionRegion(input, input.boundsStart, input.boundsEnd);
	if (region.crossedDockIntoTranscript) {
		return { kind: "hide" };
	}

	const focusCoords = projectSelectionPointToScreen(
		input.focusPoint,
		input.activeScrollBox,
		input.rawX,
		input.rawY,
	);
	const anchorCoords = input.anchorPoint
		? projectSelectionPointToScreen(input.anchorPoint, input.activeScrollBox, input.rawX, input.rawY)
		: undefined;

	const effectiveFocusCol = computeEffectiveFocusColumn({
		baseCol: focusCoords.col,
		rawX: input.rawX,
		hasFocusPoint: input.focusPoint !== undefined,
		trimmedLineWidth: input.trimmedFocusLineWidth,
		lineOffset: input.activeScrollBox?.x ?? 0,
		granularity: input.granularity,
	});

	const span = resolveTranscriptViewportSpan(
		region.inPrimaryTranscript,
		input.activeScrollBox,
		input.termRows,
		input.stickyVisibleHeight,
	);

	return {
		kind: "show",
		selectedText: input.selectedText,
		anchor: {
			focusCol: effectiveFocusCol,
			focusRow: focusCoords.row,
			anchorCol: anchorCoords?.col,
			anchorRow: anchorCoords?.row,
			viewportTop: span.viewportTop,
			viewportBottom: span.viewportBottom,
			stickyBottom: span.stickyBottom,
			rightReservedCols: region.inPrimaryTranscript && input.railVisible ? 2 : 1,
			copyOnSelect: input.copyOnSelect,
			copyOnly: input.inModal || region.inComposerDock,
		},
	};
}
