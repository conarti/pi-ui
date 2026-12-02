import {
	ScrollView,
	sliceByColumn,
	stripTerminalSequences,
	TuiAltScreen,
	visibleWidth,
	type TUI,
} from "@earendil-works/pi-tui";
import {
	findScrollViewLayoutBox,
	isCoveredByRenderedOverlay,
} from "../../shared/fullscreen-layout.ts";
import {
	getActiveHostRuntime,
	installViewportScrollDismissHooks,
	isSameHostTui,
	registerTransientHoverDismisser,
	unwrapHostTui,
} from "../../shared/host-runtime.ts";
import { t } from "../../shared/i18n.ts";
import { hasBlockingModalOverlay } from "../../shared/modal-card.ts";
import { loadPiUiUserConfig } from "../../shared/pi-ui-config.ts";
import { copyToClipboard, hookMethod } from "../../shared/runtime-hooks.ts";
import {
	extractCleanSelectionText,
	type SelectedTranscriptLine,
} from "../../shared/selection-copy.ts";
import {
	resolveSelectionReleaseOutcome,
	type SelectionPointGeometry,
} from "./selection-core.ts";
import type { SelectionQuoteOverlayController } from "./selection-popup.ts";

type LayoutRootNode = Parameters<typeof findScrollViewLayoutBox>[0];

interface RawSelectionPoint {
	readonly row: number;
	readonly col: number;
	readonly scrollView?: ScrollView;
}

interface RawSelectionBounds {
	readonly start?: RawSelectionPoint;
	readonly end?: RawSelectionPoint;
}

interface RawAltMouseEvent {
	readonly button: number;
	readonly x: number;
	readonly y: number;
	readonly release: boolean;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function invokeHostMethod(target: unknown, method: string, ...args: unknown[]): unknown {
	if (!isObjectRecord(target)) return undefined;
	const fn = Reflect.get(target, method);
	return typeof fn === "function" ? Reflect.apply(fn, target, args) : undefined;
}

export function readHostActiveSelectionText(tui: TUI | undefined): string | undefined {
	if (!tui) return undefined;
	const raw = invokeHostMethod(unwrapHostTui(tui), "getActiveSelectionText");
	return typeof raw === "string" ? raw : undefined;
}

export function clearHostTextSelection(tui: TUI | undefined): void {
	if (!tui) return;
	const renderer = unwrapHostTui(tui);
	invokeHostMethod(renderer, "resetTextSelection");
	invokeHostMethod(renderer, "clearTextSelection");
	invokeHostMethod(renderer, "requestRender");
}

export function copySelectionAndFlash(selectedText: string, tui: TUI): void {
	if (!selectedText.trim()) return;
	copyToClipboard(selectedText);
	const renderer = unwrapHostTui(tui);
	invokeHostMethod(renderer, "resetTextSelection");
	invokeHostMethod(renderer, "clearTextSelection");
	invokeHostMethod(renderer, "flash", t("quotes.selectionPopup.copied"), 1200);
	invokeHostMethod(renderer, "requestRender");
}

function readLayoutRoot(renderer: TuiAltScreen): LayoutRootNode {
	const layout = Reflect.get(renderer, "currentLayout");
	if (!isObjectRecord(layout)) return undefined;
	return Reflect.get(layout, "root") as LayoutRootNode;
}

function readSelectionPoint(value: unknown): RawSelectionPoint | undefined {
	if (!isObjectRecord(value)) return undefined;
	const row = Reflect.get(value, "row");
	const col = Reflect.get(value, "col");
	if (typeof row !== "number" || typeof col !== "number") return undefined;
	const sv = Reflect.get(value, "scrollView");
	return {
		row,
		col,
		scrollView: sv instanceof ScrollView ? sv : undefined,
	};
}

function readSelectionBounds(renderer: TuiAltScreen): RawSelectionBounds | undefined {
	const raw = invokeHostMethod(renderer, "getSelectionBounds");
	if (!isObjectRecord(raw)) return undefined;
	return {
		start: readSelectionPoint(Reflect.get(raw, "start")),
		end: readSelectionPoint(Reflect.get(raw, "end")),
	};
}

function toPointGeometry(point: RawSelectionPoint | undefined): SelectionPointGeometry | undefined {
	if (!point) return undefined;
	return {
		row: point.row,
		col: point.col,
		scrollTop: point.scrollView ? point.scrollView.scrollTop : undefined,
	};
}

/**
 * Временно делает `nonCapturing`-попапы невидимыми для `this.hasOverlay()` внутри
 * методов выделения и скроллбара `TuiAltScreen`, чтобы открытый Hover Popup не
 * ломал выделение текста и автоскролл транскрипта.
 */
function withNonCapturingOverlaysTransparent<T>(self: TuiAltScreen, run: () => T): T {
	const hadOwn = Object.hasOwn(self, "hasOverlay");
	const prevDesc = hadOwn ? Object.getOwnPropertyDescriptor(self, "hasOverlay") : undefined;
	Object.defineProperty(self, "hasOverlay", {
		configurable: true,
		writable: true,
		value: () => hasBlockingModalOverlay(self),
	});
	try {
		return run();
	} finally {
		if (prevDesc) {
			Object.defineProperty(self, "hasOverlay", prevDesc);
		} else {
			Reflect.deleteProperty(self, "hasOverlay");
		}
	}
}

function readNumericColumnRange(rawCols: unknown): { readonly start: number; readonly end: number } {
	if (!isObjectRecord(rawCols)) return { start: 0, end: 0 };
	return {
		start: typeof rawCols.start === "number" ? rawCols.start : 0,
		end: typeof rawCols.end === "number" ? rawCols.end : 0,
	};
}

function buildSelectedTranscriptLines(
	self: TuiAltScreen,
	sourceLines: readonly string[],
	selection: { readonly start: RawSelectionPoint; readonly end: RawSelectionPoint },
	contentWidth: number,
): SelectedTranscriptLine[] {
	const selectedLines: SelectedTranscriptLine[] = [];
	for (let row = selection.start.row; row <= selection.end.row; row += 1) {
		const fullLine = sourceLines[row] ?? "";
		const { start, end } = readNumericColumnRange(
			invokeHostMethod(self, "getSelectionColumns", fullLine, row, selection),
		);
		selectedLines.push({
			fullLine,
			selectedAnsi: sliceByColumn(fullLine, start, Math.max(0, end - start), true),
			startCol: start,
			endCol: end,
			contentWidth,
		});
	}
	return selectedLines;
}

function extractFullscreenTranscriptSelection(self: TuiAltScreen): string | undefined | null {
	const runtime = getActiveHostRuntime();
	if (!runtime?.isFullscreen || !isSameHostTui(runtime.tui, self) || !runtime.scroll) {
		return null;
	}
	const selection = readSelectionBounds(self);
	if (!selection?.start || !selection.end || selection.start.scrollView !== runtime.scroll) {
		return null;
	}
	const scrollBox = findScrollViewLayoutBox(readLayoutRoot(self), runtime.scroll);
	if (!scrollBox?.scrollContentLines) return null;

	const selectedLines = buildSelectedTranscriptLines(
		self,
		scrollBox.scrollContentLines,
		{ start: selection.start, end: selection.end },
		scrollBox.rect.width,
	);
	const cleaned = extractCleanSelectionText(selectedLines, { theme: runtime.theme() });
	return cleaned.length > 0 ? cleaned : undefined;
}

function promoteClickableRowDragToSelection(
	self: TuiAltScreen,
	raw: RawAltMouseEvent,
	controller: SelectionQuoteOverlayController,
): void {
	if (Reflect.get(self, "mouseCapture") || Reflect.get(self, "selectionPressActive")) return;
	if (!Reflect.get(self, "mousePressTarget")) return;
	const pressPoint = Reflect.get(self, "mousePressPoint");
	if (!isObjectRecord(pressPoint)) return;
	const startX = Number(pressPoint.x);
	const startY = Number(pressPoint.y);
	if (raw.x === startX && raw.y === startY) return;
	if (controller.containsScreenPoint(startX, startY)) return;

	invokeHostMethod(self, "clearComponentMouseGesture");
	invokeHostMethod(self, "handleSelectionMouseEvent", {
		button: 0,
		x: startX,
		y: startY,
		release: false,
	});
}

function shouldDispatchModalSelectionDirectly(
	self: TuiAltScreen,
	hadSelectionPress: boolean,
	isLeftDrag: boolean,
	isLeftRelease: boolean,
): boolean {
	if (!hadSelectionPress || !hasBlockingModalOverlay(self)) return false;
	if (Reflect.get(self, "mouseCapture") || Reflect.get(self, "scrollbarDrag")) return false;
	return isLeftDrag || (isLeftRelease && Boolean(Reflect.get(self, "selectionDragged")));
}

function readTrimmedFocusLineWidth(
	self: TuiAltScreen,
	focusPoint: RawSelectionPoint | undefined,
): number {
	if (!focusPoint) return 0;
	const rawLine = invokeHostMethod(self, "getSelectionSourceLine", focusPoint);
	return typeof rawLine === "string"
		? visibleWidth(stripTerminalSequences(rawLine).trimEnd())
		: 0;
}

function readStickyVisibleHeight(
	runtime: NonNullable<ReturnType<typeof getActiveHostRuntime>>,
): number {
	const topSlot = runtime.viewportSlots?.topSlot;
	const raw = isObjectRecord(topSlot) ? Reflect.get(topSlot, "lastVisibleHeight") : 0;
	return typeof raw === "number" ? raw : 0;
}

function measureViewportGeometry(
	self: TuiAltScreen,
	runtime: NonNullable<ReturnType<typeof getActiveHostRuntime>>,
	activeScrollView: ScrollView | undefined,
) {
	const layoutRoot = readLayoutRoot(self);
	const primaryScrollBox = runtime.scroll
		? findScrollViewLayoutBox(layoutRoot, runtime.scroll)?.rect
		: undefined;
	const activeScrollBox = activeScrollView
		? findScrollViewLayoutBox(layoutRoot, activeScrollView)?.rect
		: undefined;
	const termRows = Math.max(8, self.terminal?.rows ?? 30);
	const termCols = Math.max(8, self.terminal?.columns ?? 80);
	const railVisible = Boolean(
		runtime.viewportSlots?.rightRail?.isVisible({
			width: activeScrollBox?.width ?? termCols,
			height: activeScrollBox?.height ?? termRows,
		}),
	);
	return {
		primaryScrollBox,
		activeScrollBox,
		termRows,
		stickyVisibleHeight: readStickyVisibleHeight(runtime),
		railVisible,
	};
}

function resolveOptionalText(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function resolveOptionalString(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function isSelectionStartCoveredByOverlay(
	self: TuiAltScreen,
	bounds: RawSelectionBounds | undefined,
): boolean {
	return (
		bounds?.start !== undefined &&
		isCoveredByRenderedOverlay(self, bounds.start.col, bounds.start.row)
	);
}

function handleSelectionReleasePopup(
	self: TuiAltScreen,
	raw: RawAltMouseEvent,
	controller: SelectionQuoteOverlayController,
): void {
	const runtime = getActiveHostRuntime();
	if (!runtime) return;

	const bounds = readSelectionBounds(self);
	const focusPoint = readSelectionPoint(Reflect.get(self, "selectionFocus"));
	const anchorPoint = readSelectionPoint(Reflect.get(self, "selectionAnchor"));
	const activeScrollView = bounds?.start?.scrollView;
	const viewport = measureViewportGeometry(self, runtime, activeScrollView);

	const outcome = resolveSelectionReleaseOutcome({
		selectedText: resolveOptionalText(invokeHostMethod(self, "getActiveSelectionText")),
		rawX: raw.x,
		rawY: raw.y,
		boundsStart: toPointGeometry(bounds?.start),
		boundsEnd: toPointGeometry(bounds?.end),
		focusPoint: toPointGeometry(focusPoint),
		anchorPoint: toPointGeometry(anchorPoint),
		trimmedFocusLineWidth: readTrimmedFocusLineWidth(self, focusPoint),
		granularity: resolveOptionalString(Reflect.get(self, "selectionGranularity")),
		inModal: hasBlockingModalOverlay(self),
		inPrimaryScroll: Boolean(runtime.scroll && activeScrollView === runtime.scroll),
		startedOnOverlay: isSelectionStartCoveredByOverlay(self, bounds),
		primaryScrollBox: viewport.primaryScrollBox,
		activeScrollBox: viewport.activeScrollBox,
		termRows: viewport.termRows,
		stickyVisibleHeight: viewport.stickyVisibleHeight,
		railVisible: viewport.railVisible,
		copyOnSelect: loadPiUiUserConfig().copyOnSelect,
	});

	if (outcome.kind === "show") {
		controller.show(runtime.tui, outcome.selectedText, outcome.anchor);
		self.requestRender();
	} else {
		controller.hide();
	}
}

function parseRawMouseEvent(arg: unknown): RawAltMouseEvent | undefined {
	if (!isObjectRecord(arg)) return undefined;
	if (typeof arg.button !== "number" || typeof arg.x !== "number" || typeof arg.y !== "number") {
		return undefined;
	}
	return {
		button: arg.button,
		x: arg.x,
		y: arg.y,
		release: Boolean(arg.release),
	};
}

interface DecodedMouseGesture {
	readonly isPress: boolean;
	readonly isLeftDrag: boolean;
	readonly isLeftRelease: boolean;
}

function decodeMouseGesture(raw: RawAltMouseEvent): DecodedMouseGesture {
	const isMotion = (raw.button & 32) !== 0;
	const isLeftButton = (raw.button & 3) === 0;
	return {
		isPress: !raw.release && !isMotion,
		isLeftDrag: !raw.release && isMotion && isLeftButton,
		isLeftRelease: raw.release && !isMotion && isLeftButton,
	};
}

function handleAltScreenMouseLifecycle(
	self: TuiAltScreen,
	args: unknown[],
	original: (...fnArgs: unknown[]) => unknown,
	controller: SelectionQuoteOverlayController,
): unknown {
	const raw = parseRawMouseEvent(args[0]);
	const runtime = getActiveHostRuntime();
	if (!raw || !runtime?.isFullscreen || !isSameHostTui(runtime.tui, self)) {
		return original.apply(self, args);
	}

	const { isPress, isLeftDrag, isLeftRelease } = decodeMouseGesture(raw);
	if (isPress && controller.isShowing && !controller.containsScreenPoint(raw.x, raw.y)) {
		controller.hide();
	}
	/* Переводим зажатие на кликабельной строке в текстовое выделение при начале перетаскивания мышью */
	if (isLeftDrag) {
		promoteClickableRowDragToSelection(self, raw, controller);
	}

	const hadSelectionPress = Boolean(Reflect.get(self, "selectionPressActive"));
	const res = shouldDispatchModalSelectionDirectly(self, hadSelectionPress, isLeftDrag, isLeftRelease)
		? invokeHostMethod(self, "handleSelectionMouseEvent", raw)
		: original.apply(self, args);

	if (isLeftRelease && hadSelectionPress) {
		handleSelectionReleasePopup(self, raw, controller);
	}
	return res;
}

export function installSelectionQuoteRuntimeHooks(
	controller: SelectionQuoteOverlayController,
): void {
	registerTransientHoverDismisser("quotes.selection", () => controller.hide());
	installViewportScrollDismissHooks(
		"quotes.selection",
		() => controller.isShowing,
		() => controller.hide(),
	);

	const altProto = TuiAltScreen.prototype;
	if (!altProto) return;

	hookMethod(
		altProto,
		"getActiveSelectionText",
		"quotes.cleanSelectionText",
		(self: unknown, args: unknown[], original: (...fnArgs: unknown[]) => unknown) => {
			if (!(self instanceof TuiAltScreen)) return original.apply(self, args);
			const extracted = extractFullscreenTranscriptSelection(self);
			return extracted === null ? original.apply(self, args) : extracted;
		},
	);

	hookMethod(
		altProto,
		"copySelectionToClipboard",
		"quotes.cleanCopySelectionToClipboard",
		(self: unknown, args: unknown[], original: (...fnArgs: unknown[]) => unknown) => {
			if (!(self instanceof TuiAltScreen)) return original.apply(self, args);
			const runtime = getActiveHostRuntime();
			if (!runtime || !runtime.isFullscreen || !isSameHostTui(runtime.tui, self)) {
				return original.apply(self, args);
			}
			const text = invokeHostMethod(self, "getActiveSelectionText");
			if (typeof text !== "string" || !text) return Promise.resolve(false);
			copyToClipboard(text);
			return Promise.resolve(true);
		},
	);

	hookMethod(
		altProto,
		"handleSelectionMouseEvent",
		"quotes.allowSelectionWithHoverOverlays",
		(self: unknown, args: unknown[], original: (...fnArgs: unknown[]) => unknown) => {
			if (!(self instanceof TuiAltScreen)) return original.apply(self, args);
			const runtime = getActiveHostRuntime();
			if (runtime && isSameHostTui(runtime.tui, self)) {
				Reflect.set(self, "copyOnSelect", loadPiUiUserConfig().copyOnSelect);
			}
			return withNonCapturingOverlaysTransparent(self, () => original.apply(self, args));
		},
	);

	hookMethod(
		altProto,
		"getScrollbarTargetAt",
		"quotes.allowScrollbarWithHoverOverlays",
		(self: unknown, args: unknown[], original: (...fnArgs: unknown[]) => unknown) => {
			if (!(self instanceof TuiAltScreen)) return original.apply(self, args);
			const x = Number(args[0] ?? -1);
			const y = Number(args[1] ?? -1);
			if (isCoveredByRenderedOverlay(self, x, y)) return undefined;
			return withNonCapturingOverlaysTransparent(self, () => original.apply(self, args));
		},
	);

	hookMethod(
		altProto,
		"handleMouseEvent",
		"quotes.selectionMouseLifecycle",
		(self: unknown, args: unknown[], original: (...fnArgs: unknown[]) => unknown) => {
			if (!(self instanceof TuiAltScreen)) return original.apply(self, args);
			return handleAltScreenMouseLifecycle(self, args, original, controller);
		},
	);
}
