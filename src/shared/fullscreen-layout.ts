import type { KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import {
	getKeybindings,
	isKeyRelease,
	isKeyRepeat,
	matchesKey,
	TuiAltScreen,
	type Component,
	type ScrollView,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { getGlobalSlot } from "./global-slot.ts";
import {
	getActiveHostRuntime,
	type HostModeSnapshot,
	type HostRuntimeHandle,
} from "./host-runtime.ts";
import {
	findScrollViewLayoutBox,
	getRenderedOverlayLayouts,
	getTopmostVisibleOverlay,
	isCoveredByRenderedOverlay,
	readLayoutRoot,
	unwrapHostTui,
	type LayoutBoxNode,
	type LayoutRect,
} from "./host-tui-tree.ts";
import { dismissTransientHoverPopups } from "./hover-popup.ts";
import { hasBlockingModalOverlay } from "./modal-card.ts";
import { withPiUiConfigRenderPass } from "./pi-ui-config.ts";
import { beginHoverMovePass, finishHoverMovePass, hookMethod } from "./runtime-hooks.ts";
import { stripSelectionCopyMetadata } from "./selection-copy.ts";
import {
	compositeRailLineOverBase,
	compositeScrollArrowLines,
	compositeStickyLines,
	cropKittyLineBelowSticky,
	extractActiveBgSgrAtColumn,
	findAnchorTop,
	maskChromeSelectionLines,
	maskOverlaySelectionLines,
	stripInlineImageSequences,
} from "./viewport-line-ops.ts";

export {
	cropKittyLineBelowSticky,
	extractActiveBgSgrAtColumn,
	findAnchorTop,
	stripInlineImageSequences,
};

export interface FullscreenShellContext {
	tui: TUI;
	theme: () => Theme;
	keybindings: KeybindingsManager;
	scroll: ScrollView;
	requestRender: () => void;
}

export interface StickyOverlayRender {
	readonly lines: readonly string[];
	readonly visibleLines: readonly string[];
	readonly fullHeight: number;
	readonly pushOffset: number;
}

export interface MountedViewportSlots {
	pinnedHeader?: Component & {
		isVisible?: (viewport: { width: number; height: number }) => boolean;
		handleMouse?(event: TuiMouseEvent): TuiMouseEventResult | undefined;
		dispose?(): void;
	};
	topSlot?: Component & {
		renderStickyOverlay?(width: number, viewportWidth?: number): StickyOverlayRender;
		handleMouse?(event: TuiMouseEvent): TuiMouseEventResult | undefined;
		dispose?(): void;
	};
	rightRail?: Component & {
		basisWidth: number;
		geometry?: { readonly upY: number; readonly downY: number };
		isVisible: (viewport: { width: number; height: number }) => boolean;
		render(width: number, explicitHeight?: number, minTop?: number): string[];
		handleMouse?(event: TuiMouseEvent): TuiMouseEventResult | undefined;
		clearHover?(): void;
		dispose?(): void;
	};
}

export interface StickyPushOffset {
	readonly pushOffset: number;
	readonly visibleHeight: number;
	readonly distanceToNext: number;
}

export interface CompositedFrameGeometry {
	readonly boxRect: LayoutRect;
	readonly stickyRect?: LayoutRect & {
		readonly pushOffset: number;
		readonly fullHeight: number;
	};
	readonly railRect?: LayoutRect & {
		readonly originY: number;
	};
	readonly bottomArrowHit?: {
		readonly x: number;
		readonly y: number;
		readonly xStart: number;
		readonly xEnd: number;
	};
}

export interface ActiveViewportGeometry extends CompositedFrameGeometry {
	readonly sticky?: {
		readonly rect: LayoutRect;
		readonly visibleHeight: number;
		readonly fullHeight: number;
		readonly pushOffset: number;
	};
	readonly rail?: {
		readonly rect: LayoutRect;
		readonly originY: number;
		readonly upY?: number;
		readonly downY?: number;
	};
}

interface RawSgrMouse {
	readonly button: number;
	readonly x: number;
	readonly y: number;
	readonly release: boolean;
}

interface WheelMouseEventLike {
	readonly type?: string;
	readonly screenX?: number;
	readonly screenY?: number;
	readonly wheelDelta?: number;
	readonly button?: string;
	readonly shift?: boolean;
	readonly alt?: boolean;
	readonly ctrl?: boolean;
}

interface AnchorTuiLike {
	terminal?: { columns?: number };
	getPrimaryScrollView?(): ScrollView | undefined;
}

interface ViewportAnchorSnapshot {
	readonly scrollView: ScrollView;
	readonly columns: number | undefined;
	readonly width: number;
	readonly lines: string[];
	readonly top: number;
	readonly height: number;
}

interface ViewportRegistryState {
	readonly compositors: WeakMap<object, ViewportChromeCompositor>;
	pendingAnchor?: ViewportAnchorSnapshot;
}

const RAIL_COLUMNS = 2;
const LEGACY_OUTLINE_GUTTER = Symbol.for("pi-outline.gutter");
const VIEWPORT_STATE_KEY = Symbol.for("conarti.pi-ui.fullscreen-viewport.v1");
const RELAYOUT_BINDINGS = [
	["app.tools.expand", "ctrl+o"],
	["app.thinking.toggle", "ctrl+t"],
] as const;

function isObjectRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function getViewportState(): ViewportRegistryState {
	return getGlobalSlot<ViewportRegistryState>(VIEWPORT_STATE_KEY, () => ({
		compositors: new WeakMap<object, ViewportChromeCompositor>(),
	}));
}

function isPointInRect(rect: LayoutRect | undefined, x: number, y: number): boolean {
	return Boolean(
		rect && x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height,
	);
}

export function computeStickyPushOffset(
	stickyHeight: number,
	scrollTop: number,
	nextTurnStart: number | undefined,
): StickyPushOffset {
	const safeHeight = Math.max(0, Math.floor(stickyHeight));
	const distanceToNext =
		nextTurnStart !== undefined ? nextTurnStart - scrollTop : Number.POSITIVE_INFINITY;
	if (safeHeight === 0 || distanceToNext >= safeHeight) {
		return { pushOffset: 0, visibleHeight: safeHeight, distanceToNext };
	}
	const pushOffset = Math.max(0, Math.min(safeHeight, safeHeight - distanceToNext));
	return { pushOffset, visibleHeight: safeHeight - pushOffset, distanceToNext };
}

function decodeButtonName(button: number): "left" | "middle" | "right" | "none" {
	const code = button & 3;
	return code === 0 ? "left" : code === 1 ? "middle" : code === 2 ? "right" : "none";
}

function createChromeMouseEvent(
	type: TuiMouseEvent["type"],
	button: TuiMouseEvent["button"],
	localX: number,
	localY: number,
	raw: RawSgrMouse,
	width: number,
	height: number,
): TuiMouseEvent {
	return {
		type,
		button,
		x: localX,
		y: localY,
		screenX: raw.x,
		screenY: raw.y,
		width,
		height,
		shift: (raw.button & 4) !== 0,
		alt: (raw.button & 8) !== 0,
		ctrl: (raw.button & 16) !== 0,
		...(type === "click" ? { clickCount: 1 } : {}),
	};
}

function isCoveredByScrollToEndIndicator(self: any, screenX: number, screenY: number): boolean {
	const rect = self?.scrollToEndIndicatorRect;
	if (!rect) return false;
	return screenY === rect.row && screenX >= rect.column && screenX < rect.column + rect.width;
}

function healLegacyTranscriptPatches(scroll: ScrollView): void {
	const legacyGutter: unknown = Reflect.get(scroll, LEGACY_OUTLINE_GUTTER);
	if (isObjectRecord(legacyGutter)) {
		if (typeof legacyGutter.getContentWidth === "function") {
			Reflect.set(scroll, "getContentWidth", legacyGutter.getContentWidth);
		}
		Reflect.deleteProperty(scroll, LEGACY_OUTLINE_GUTTER);
	}
	if (scroll.scrollbar === "hidden") {
		scroll.setScrollbar("auto");
	}
}

function isRelayoutKey(data: string): boolean {
	if (isKeyRelease(data) || isKeyRepeat(data)) return false;
	const keybindings = getKeybindings();
	return RELAYOUT_BINDINGS.some(([binding, fallback]) =>
		keybindings.getKeys(binding).length > 0
			? keybindings.matches(data, binding)
			: matchesKey(data, fallback),
	);
}

function resolveAnchorScrollView(rawTui: object): ScrollView | undefined {
	return getViewportState().compositors.get(rawTui)?.scrollRef ?? (rawTui as AnchorTuiLike).getPrimaryScrollView?.();
}

function captureViewportAnchor(tui?: TUI): void {
	const state = getViewportState();
	state.pendingAnchor = undefined;
	const targetTui = tui ?? getActiveHostRuntime()?.tui;
	if (!targetTui) return;
	const raw = unwrapHostTui(targetTui);
	if (!isObjectRecord(raw)) return;
	const scrollView = resolveAnchorScrollView(raw);
	if (!scrollView || scrollView.isFollowingEnd) return;
	const box = findScrollViewLayoutBox(readLayoutRoot(raw), scrollView);
	if (!box?.scrollContentLines || !box.rect) return;
	state.pendingAnchor = {
		scrollView,
		columns: (raw as AnchorTuiLike).terminal?.columns,
		width: scrollView.getContentWidth?.(box.rect.width) ?? box.rect.width,
		lines: box.scrollContentLines.slice(),
		top: scrollView.scrollTop,
		height: scrollView.viewportHeight,
	};
}

function restoreViewportAnchor(self: object): void {
	const state = getViewportState();
	const pending = state.pendingAnchor;
	state.pendingAnchor = undefined;
	const tui = self as AnchorTuiLike;
	if (!pending || pending.columns !== tui.terminal?.columns) return;
	const scrollView = pending.scrollView;
	const child = Reflect.get(scrollView, "child") as { render?: (width: number) => string[] } | undefined;
	if (scrollView !== resolveAnchorScrollView(self) || scrollView.isFollowingEnd || !child?.render) {
		return;
	}
	if (scrollView.scrollTop !== pending.top) return;
	const after = child.render(pending.width);
	const top = findAnchorTop(pending.lines, pending.top, pending.height, after);
	if (top === undefined || top === scrollView.scrollTop) return;
	const updateLayout = Reflect.get(scrollView, "updateLayout");
	if (typeof updateLayout === "function") {
		Reflect.apply(updateLayout, scrollView, [
			after.length,
			scrollView.viewportHeight,
			Reflect.get(scrollView, "requestRenderCallback"),
		]);
	}
	scrollView.scrollTo(top, { disableFollow: true });
}

/**
 * Captures the currently anchored reading line of the fullscreen `ScrollView` before a transcript
 * relayout (such as `Silent Mode`, `Tool Density` folding, or expand/thinking shortcuts) so the next
 * rendered frame restores scroll position without a visual jump.
 */
export function preserveViewportAnchor<T = void>(
	mutate?: () => T,
	options?: { readonly tui?: TUI },
): T | undefined {
	installFullscreenViewportHooks();
	captureViewportAnchor(options?.tui);
	return mutate ? mutate() : undefined;
}

/**
 * Composites Sticky Prompt, Outline Rail (`width - 2 .. width - 1`), and centered scroll indicators
 * over the full-width ScrollView with hidden native scrollbar and pinned Header (ADR-0002).
 */
class ViewportChromeCompositor {
	private readonly origGetContentWidth: (width: number) => number;
	private readonly detachPinnedHeader: (() => void) | undefined;
	private lastGeometry: ActiveViewportGeometry | undefined;
	private activePress: { zone: "rail" | "sticky" | "bottomArrow"; x: number; y: number } | undefined;
	private bottomArrowHovered = false;
	private scrollbarHiddenByCompositor = false;
	private disposed = false;
	private applyingSelection = false;

	get scrollRef(): ScrollView {
		return this.scroll;
	}

	constructor(
		private readonly tui: TUI,
		private readonly scroll: ScrollView,
		readonly slots: MountedViewportSlots,
		layoutRoot?: unknown,
		private readonly getTheme?: () => Theme,
	) {
		this.origGetContentWidth = scroll.getContentWidth.bind(scroll);
		this.detachPinnedHeader = this.mountPinnedHeaderIntoLayout(layoutRoot);
		if (this.scroll.scrollbar !== "hidden") {
			this.scroll.setScrollbar("hidden");
			this.scrollbarHiddenByCompositor = true;
		}
	}

	private mountPinnedHeaderIntoLayout(layoutRoot: unknown): (() => void) | undefined {
		const header = this.slots.pinnedHeader;
		if (!header || !layoutRoot || typeof layoutRoot !== "object") return undefined;
		const stack = layoutRoot as {
			children?: Component[];
			entries?: Array<{
				component: Component;
				basis?: "auto" | number;
				grow?: number;
				shrink?: number;
				minSize?: number;
				visible?: (vp: { width: number; height: number }) => boolean;
			}>;
			removeChild?: (c: Component) => void;
		};
		if (!Array.isArray(stack.children) || !Array.isArray(stack.entries)) return undefined;

		if (!stack.children.includes(header)) {
			stack.children.unshift(header);
			stack.entries.unshift({
				component: header,
				basis: "auto",
				grow: 0,
				shrink: 0,
				minSize: 0,
				visible: (vp) => (header.isVisible ? header.isVisible(vp) : vp.width >= 24 && vp.height >= 8),
			});
		}

		/* Suppress the duplicate headerContainer inside ScrollView.documentContainer while pinnedHeader is active */
		const docContainer = this.scroll.children?.[0] as { children?: Component[] } | undefined;
		const headerContainer = docContainer?.children?.[0] as
			| (Component & { render: (width: number) => string[] })
			| undefined;
		let restoreDocHeader: (() => void) | undefined;
		if (headerContainer && typeof headerContainer.render === "function") {
			const origRender = headerContainer.render.bind(headerContainer);
			headerContainer.render = (width: number): string[] => {
				const rows = this.tui.terminal?.rows ?? 24;
				const pinnedActive = header.isVisible
					? header.isVisible({ width, height: rows })
					: width >= 24 && rows >= 8;
				return pinnedActive ? [] : [...origRender(width)];
			};
			restoreDocHeader = () => {
				headerContainer.render = origRender;
			};
		}

		return () => {
			restoreDocHeader?.();
			if (typeof stack.removeChild === "function") {
				stack.removeChild(header);
			} else {
				const cIdx = stack.children?.indexOf(header) ?? -1;
				if (cIdx !== -1) stack.children?.splice(cIdx, 1);
				const eIdx = stack.entries?.findIndex((e) => e.component === header) ?? -1;
				if (eIdx !== -1) stack.entries?.splice(eIdx, 1);
			}
			header.dispose?.();
		};
	}

	private compositeStickyOverlay(
		screen: string[],
		boxRect: LayoutRect,
		stickyWidth: number,
		totalWidth: number,
	): { result?: string[]; stickyRect?: CompositedFrameGeometry["stickyRect"] } {
		const topSlot = this.slots.topSlot;
		if (!topSlot) return {};

		const stickyRender: StickyOverlayRender = topSlot.renderStickyOverlay
			? topSlot.renderStickyOverlay(stickyWidth, boxRect.width)
			: (() => {
					const raw = topSlot.render(stickyWidth);
					return { lines: raw, visibleLines: raw, fullHeight: raw.length, pushOffset: 0 };
				})();

		const visibleCount = Math.min(stickyRender.visibleLines.length, boxRect.height);
		if (visibleCount <= 0) return {};

		return {
			result: compositeStickyLines({
				screen,
				visibleLines: stickyRender.visibleLines,
				boxRect,
				stickyWidth,
				totalWidth,
			}),
			stickyRect: {
				x: boxRect.x,
				y: boxRect.y,
				width: stickyWidth,
				height: visibleCount,
				pushOffset: stickyRender.pushOffset,
				fullHeight: stickyRender.fullHeight,
			},
		};
	}

	private compositeRailOverlay(
		baseScreen: string[],
		existingResult: string[] | undefined,
		boxRect: LayoutRect,
		stickyCoveredRows: number,
		totalWidth: number,
	): {
		result: string[] | undefined;
		railRect?: CompositedFrameGeometry["railRect"];
		railBounds?: { readonly upY: number; readonly downY: number };
	} {
		const rightRail = this.slots.rightRail;
		const railVisible = Boolean(
			rightRail?.isVisible({ width: boxRect.width, height: boxRect.height }) &&
				boxRect.width >= RAIL_COLUMNS + 1,
		);
		if (!railVisible || !rightRail) {
			rightRail?.clearHover?.();
			return { result: existingResult };
		}

		const railStartCol = boxRect.x + boxRect.width - RAIL_COLUMNS;
		const railLines = rightRail.render(RAIL_COLUMNS, boxRect.height, stickyCoveredRows);
		const railGeo = rightRail.geometry;
		if (railLines.length === 0 || (rightRail.geometry && !railGeo)) {
			return { result: existingResult };
		}

		const maxRowIdx = Math.min(railLines.length, boxRect.height) - 1;
		const startIdx = railGeo ? Math.max(0, railGeo.upY) : 0;
		const endIdx = railGeo ? Math.min(maxRowIdx, railGeo.downY) : maxRowIdx;
		if (endIdx < startIdx) return { result: existingResult };

		const result = existingResult ?? [...baseScreen];
		for (let i = startIdx; i <= endIdx; i++) {
			const row = boxRect.y + i;
			if (row < 0 || row >= result.length) continue;
			result[row] = compositeRailLineOverBase(
				result[row] ?? "",
				railLines[i]!,
				railStartCol,
				RAIL_COLUMNS,
				totalWidth,
			);
		}
		return {
			result,
			railRect: {
				x: railStartCol,
				y: boxRect.y + startIdx,
				width: RAIL_COLUMNS,
				height: endIdx - startIdx + 1,
				originY: boxRect.y,
			},
			railBounds: railGeo,
		};
	}

	compositeFrame(screen: string[], layout: { root?: LayoutBoxNode } | undefined, totalWidth: number): string[] {
		if (this.disposed) {
			this.lastGeometry = undefined;
			return screen;
		}

		const box = findScrollViewLayoutBox(layout?.root, this.scroll);
		if (!box || box.rect.width <= 0 || box.rect.height <= 0) {
			this.lastGeometry = undefined;
			return screen;
		}

		if (this.scroll.scrollbar !== "hidden") {
			this.scroll.setScrollbar("hidden");
			this.scrollbarHiddenByCompositor = true;
		}

		const boxRect = box.rect;
		const stickyWidth = Math.max(1, this.origGetContentWidth(Math.max(1, Math.floor(boxRect.width))));
		const stickyPass = this.compositeStickyOverlay(screen, boxRect, stickyWidth, totalWidth);
		const railPass = this.compositeRailOverlay(
			screen,
			stickyPass.result,
			boxRect,
			stickyPass.stickyRect?.height ?? 0,
			totalWidth,
		);
		const rawContentHeight: unknown = Reflect.get(this.scroll, "contentHeight");
		const arrowPass = compositeScrollArrowLines({
			baseScreen: screen,
			existingResult: railPass.result,
			boxRect,
			stickyRect: stickyPass.stickyRect,
			scrollTop: this.scroll.scrollTop ?? 0,
			contentHeight: typeof rawContentHeight === "number" ? rawContentHeight : 0,
			bottomArrowHovered: this.bottomArrowHovered,
			theme: this.getTheme?.(),
			totalWidth,
		});
		if (!arrowPass.notAtBottom) {
			this.bottomArrowHovered = false;
		}

		const { stickyRect } = stickyPass;
		const { railRect, railBounds } = railPass;
		this.lastGeometry = {
			boxRect,
			stickyRect,
			railRect,
			bottomArrowHit: arrowPass.bottomArrowHit,
			sticky: stickyRect
				? {
						rect: { x: stickyRect.x, y: stickyRect.y, width: stickyRect.width, height: stickyRect.height },
						visibleHeight: stickyRect.height,
						fullHeight: stickyRect.fullHeight,
						pushOffset: stickyRect.pushOffset,
					}
				: undefined,
			rail: railRect
				? {
						rect: { x: railRect.x, y: railRect.y, width: railRect.width, height: railRect.height },
						originY: railRect.originY,
						upY: railBounds?.upY,
						downY: railBounds?.downY,
					}
				: undefined,
		};

		return arrowPass.result ?? screen;
	}

	getLastGeometry(): ActiveViewportGeometry | undefined {
		return this.disposed ? undefined : this.lastGeometry;
	}

	clampSelectionColumns(
		row: number,
		columns: { start: number; end: number },
	): { start: number; end: number } {
		if (this.disposed || !this.applyingSelection || !this.lastGeometry) {
			return columns;
		}
		const { stickyRect, railRect } = this.lastGeometry;
		if (stickyRect && row >= stickyRect.y && row < stickyRect.y + stickyRect.height) {
			return { start: 0, end: 0 };
		}
		const onRailRow =
			railRect !== undefined && row >= railRect.y && row < railRect.y + railRect.height;
		const maxCol = onRailRow ? railRect.x : undefined;
		if (maxCol !== undefined && columns.end > maxCol) {
			const clampedStart = Math.min(columns.start, maxCol);
			const clampedEnd = Math.min(columns.end, maxCol);
			return { start: clampedStart, end: Math.max(clampedStart, clampedEnd) };
		}
		return columns;
	}

	applySelectionWithMask(
		self: any,
		preSelection: string[],
		runOriginal: () => string[],
	): string[] {
		const selectionBounds = self.getSelectionBounds?.();
		const isPrimaryScrollSelection = selectionBounds?.start?.scrollView === this.scroll;
		this.applyingSelection = isPrimaryScrollSelection;
		try {
			const postSelection = runOriginal();
			if (this.disposed || postSelection === preSelection || !this.lastGeometry) {
				return postSelection;
			}
			const width = Math.max(1, Number(self.terminal?.columns ?? 80));
			if (isPrimaryScrollSelection) {
				return maskOverlaySelectionLines(preSelection, postSelection, getRenderedOverlayLayouts(self), width);
			}
			return maskChromeSelectionLines({
				preSelection,
				postSelection,
				boxRect: this.lastGeometry.boxRect,
				stickyRect: this.lastGeometry.stickyRect,
				railRect: this.lastGeometry.railRect,
				railColumns: RAIL_COLUMNS,
				totalWidth: width,
			});
		} finally {
			this.applyingSelection = false;
		}
	}

	isChromeHit(self: any, screenX: number, screenY: number): boolean {
		if (this.disposed || !this.lastGeometry) return false;
		if (hasBlockingModalOverlay(self) || isCoveredByRenderedOverlay(self, screenX, screenY)) {
			return false;
		}
		const { stickyRect, railRect, bottomArrowHit } = this.lastGeometry;
		if (
			bottomArrowHit &&
			screenY === bottomArrowHit.y &&
			screenX >= bottomArrowHit.xStart &&
			screenX <= bottomArrowHit.xEnd
		) {
			return true;
		}
		return isPointInRect(railRect, screenX, screenY) || isPointInRect(stickyRect, screenX, screenY);
	}

	private dispatchSlotMoveOrPress(options: {
		readonly self: any;
		readonly zone: "rail" | "sticky";
		readonly slot: { handleMouse?(event: TuiMouseEvent): TuiMouseEventResult | undefined } | undefined;
		readonly type: TuiMouseEvent["type"];
		readonly buttonName: TuiMouseEvent["button"];
		readonly localX: number;
		readonly localY: number;
		readonly raw: RawSgrMouse;
		readonly width: number;
		readonly height: number;
	}): boolean {
		const { self, zone, slot, type, buttonName, localX, localY, raw, width, height } = options;
		if (type === "move") {
			const res = slot?.handleMouse?.(createChromeMouseEvent("move", "none", localX, localY, raw, width, height));
			if (res?.render) self.requestRender?.();
			return true;
		}
		if (type === "press" && buttonName === "left") {
			self.clearTextSelection?.();
			this.activePress = { zone, x: raw.x, y: raw.y };
			slot?.handleMouse?.(createChromeMouseEvent("press", "left", localX, localY, raw, width, height));
			return true;
		}
		return false;
	}

	handleMouseEvent(self: any, raw: RawSgrMouse): boolean {
		if (this.disposed || !this.lastGeometry) return false;

		if (hasBlockingModalOverlay(self)) {
			this.activePress = undefined;
			return false;
		}
		if (self.mouseCapture || self.mousePressTarget || self.scrollbarDrag || self.selectionPressActive) {
			return false;
		}

		const isMotion = (raw.button & 32) !== 0;
		const buttonName = decodeButtonName(raw.button);
		const type: TuiMouseEvent["type"] = raw.release
			? "release"
			: isMotion
				? buttonName === "none"
					? "move"
					: "drag"
				: "press";

		if (this.activePress) {
			if (type === "move") {
				this.activePress = undefined;
			} else if (type === "drag") {
				return true;
			} else if (type === "release") {
				const press = this.activePress;
				this.activePress = undefined;
				const { railRect, stickyRect, bottomArrowHit } = this.lastGeometry;
				if (press.zone === "bottomArrow" && bottomArrowHit) {
					if (raw.y === bottomArrowHit.y && raw.x >= bottomArrowHit.xStart && raw.x <= bottomArrowHit.xEnd) {
						this.bottomArrowHovered = false;
						this.scroll.scrollToEnd();
						self.requestRender?.();
					}
				} else if (press.zone === "rail" && railRect && this.slots.rightRail?.handleMouse) {
					if (raw.x >= railRect.x && raw.x < railRect.x + railRect.width && raw.y === press.y) {
						const res = this.slots.rightRail.handleMouse(
							createChromeMouseEvent(
								"click",
								"left",
								raw.x - railRect.x,
								raw.y - railRect.originY,
								raw,
								railRect.width,
								this.lastGeometry.boxRect.height,
							),
						);
						if (res?.render !== false) self.requestRender?.();
					}
				} else if (press.zone === "sticky" && stickyRect && this.slots.topSlot?.handleMouse) {
					if (isPointInRect(stickyRect, raw.x, raw.y)) {
						const res = this.slots.topSlot.handleMouse(
							createChromeMouseEvent(
								"click",
								"left",
								raw.x - stickyRect.x,
								raw.y - stickyRect.y,
								raw,
								stickyRect.width,
								stickyRect.height,
							),
						);
						if (res?.render !== false) self.requestRender?.();
					}
				}
				return true;
			}
		}

		if (isCoveredByRenderedOverlay(self, raw.x, raw.y)) {
			if (this.bottomArrowHovered) {
				this.bottomArrowHovered = false;
				self.requestRender?.();
			}
			return false;
		}

		const { railRect, stickyRect, bottomArrowHit } = this.lastGeometry;
		const onBottomArrow = Boolean(
			bottomArrowHit &&
				raw.y === bottomArrowHit.y &&
				raw.x >= bottomArrowHit.xStart &&
				raw.x <= bottomArrowHit.xEnd,
		);
		if (onBottomArrow && bottomArrowHit) {
			if (type === "move") {
				if (!this.bottomArrowHovered) {
					this.bottomArrowHovered = true;
					self.requestRender?.();
				}
				return true;
			}
			if (type === "press" && buttonName === "left") {
				self.clearTextSelection?.();
				this.activePress = { zone: "bottomArrow", x: raw.x, y: raw.y };
				return true;
			}
			return false;
		} else if (this.bottomArrowHovered && type === "move") {
			this.bottomArrowHovered = false;
			self.requestRender?.();
		}

		if (isPointInRect(railRect, raw.x, raw.y) && railRect) {
			return this.dispatchSlotMoveOrPress({
				self,
				zone: "rail",
				slot: this.slots.rightRail,
				type,
				buttonName,
				localX: raw.x - railRect.x,
				localY: raw.y - railRect.originY,
				raw,
				width: railRect.width,
				height: this.lastGeometry.boxRect.height,
			});
		}

		if (isCoveredByScrollToEndIndicator(self, raw.x, raw.y)) {
			return false;
		}

		if (isPointInRect(stickyRect, raw.x, raw.y) && stickyRect) {
			return this.dispatchSlotMoveOrPress({
				self,
				zone: "sticky",
				slot: this.slots.topSlot,
				type,
				buttonName,
				localX: raw.x - stickyRect.x,
				localY: raw.y - stickyRect.y,
				raw,
				width: stickyRect.width,
				height: stickyRect.height,
			});
		}

		return false;
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.activePress = undefined;
		this.bottomArrowHovered = false;
		this.lastGeometry = undefined;
		this.detachPinnedHeader?.();
		if (this.scrollbarHiddenByCompositor) {
			this.scrollbarHiddenByCompositor = false;
			if (this.scroll.scrollbar === "hidden") {
				this.scroll.setScrollbar("auto");
			}
		}
		(this.scroll as any).getContentWidth = this.origGetContentWidth;
		this.scroll.invalidate();
		this.slots.topSlot?.dispose?.();
		this.slots.rightRail?.dispose?.();
	}
}

function forwardWheelToTopmostModal(
	self: { requestRender?: () => void },
	event: WheelMouseEventLike & { readonly screenX: number; readonly screenY: number },
): boolean {
	const topmostModal = getTopmostVisibleOverlay(self);
	if (!topmostModal) return false;
	const layout = getRenderedOverlayLayouts(self).find((item) => item.entry === topmostModal);
	const modalComp = topmostModal.component as
		| { handleMouse?: (ev: unknown) => { handled?: boolean; render?: boolean } | undefined }
		| undefined;
	if (layout && typeof modalComp?.handleMouse === "function") {
		const res = modalComp.handleMouse({
			...event,
			x: event.screenX - layout.col,
			y: event.screenY - layout.row,
			width: layout.width,
			height: layout.height,
		});
		if (res?.render) {
			self.requestRender?.();
		}
	}
	return true;
}

function installFullscreenViewportHooks(): void {
	const altProto: unknown = Reflect.get(TuiAltScreen, "prototype");
	if (!isObjectRecord(altProto)) return;

	if (Object.hasOwn(altProto, "doRender") && typeof altProto.doRender === "function") {
		hookMethod(altProto, "doRender", "viewport.altConfigRenderPass", (self, args, original) =>
			withPiUiConfigRenderPass(() => {
				if (getViewportState().pendingAnchor) {
					try {
						restoreViewportAnchor(self);
					} catch {
						/* Anchor restoration failure must not block frame rendering */
					}
				}
				return original.apply(self, args);
			}),
		);
	}

	hookMethod(
		altProto,
		"compositeScrollToEndIndicator",
		"viewport.passthroughEndIndicator",
		(self, args, original) => {
			const compositor = getViewportState().compositors.get(self);
			if (!compositor) return original.apply(self, args) as string[];
			/* Suppress the host's native "Jump to latest message" banner in favor of the compact ▼ indicator */
			self.scrollToEndIndicatorRect = undefined;
			const screen = args[0] as string[];
			const layout = args[1] as { root?: LayoutBoxNode } | undefined;
			const width = Number(args[2] ?? self.terminal?.columns ?? 80);
			/* Selection-copy metadata stays in document lines for selection extraction, stripped before terminal output */
			return compositor.compositeFrame(screen, layout, width).map(stripSelectionCopyMetadata);
		},
		["pi.grok-ui.hook.chat.timelineComposite"],
	);

	hookMethod(altProto, "getSelectionColumns", "viewport.clampChromeSelectionColumns", (self, args, original) => {
		const columns = original.apply(self, args) as { start: number; end: number };
		const compositor = getViewportState().compositors.get(self);
		if (!compositor) return columns;
		return compositor.clampSelectionColumns(Number(args[1] ?? -1), columns);
	});

	hookMethod(altProto, "applySelection", "viewport.maskChromeSelection", (self, args, original) => {
		const compositor = getViewportState().compositors.get(self);
		if (!compositor) return original.apply(self, args);
		const preSelection = args[0] as string[];
		return compositor.applySelectionWithMask(self, preSelection, () => original.apply(self, args) as string[]);
	});

	hookMethod(
		altProto,
		"dispatchMouseToLayout",
		"viewport.blockChromeWheelPassthrough",
		(self, args, original) => {
			const event = args[0] as WheelMouseEventLike | undefined;
			if (
				event?.type === "wheel" &&
				typeof event.screenX === "number" &&
				typeof event.screenY === "number"
			) {
				if (forwardWheelToTopmostModal(self, { ...event, screenX: event.screenX, screenY: event.screenY })) {
					return undefined;
				}
				if (!isCoveredByRenderedOverlay(self, event.screenX, event.screenY)) {
					dismissTransientHoverPopups();
				}
				const compositor = getViewportState().compositors.get(self);
				if (compositor?.isChromeHit(self, event.screenX, event.screenY)) {
					return undefined;
				}
			}
			return original.apply(self, args);
		},
	);

	hookMethod(altProto, "routeWheel", "viewport.wheelOverscrollContain", (self, args, original) => {
		if (getTopmostVisibleOverlay(self)) {
			/* overscroll = "contain": wheel events over an open Modal Card must not scroll the underlying ScrollView */
			return undefined;
		}
		dismissTransientHoverPopups();
		return original.apply(self, args);
	});

	hookMethod(altProto, "createMouseEvent", "viewport.preserveSuperMouseModifier", (self, args, original) => {
		const ev = original.apply(self, args) as Record<string, unknown> | undefined;
		if (ev && typeof ev === "object" && (Number(args[1] ?? 0) & 128) !== 0) {
			ev.super = true;
		}
		return ev;
	});

	hookMethod(
		altProto,
		"handleMouseEvent",
		"viewport.hoverSweep",
		(self, args, original) => {
			const raw = args[0] as RawSgrMouse;
			const isPureMove = (raw.button & 32) !== 0 && (raw.button & 3) === 3 && !raw.release;
			const compositor = getViewportState().compositors.get(self);

			if (isPureMove) {
				beginHoverMovePass();
				const handledByChrome = compositor?.handleMouseEvent(self, raw) ?? false;
				const res = handledByChrome ? undefined : original.apply(self, args);
				if (finishHoverMovePass()) {
					self.requestRender?.();
				}
				return res;
			}

			if (compositor?.handleMouseEvent(self, raw)) {
				return undefined;
			}
			return original.apply(self, args);
		},
		["pi.grok-ui.hook.chat.timelineMouse"],
	);
}

function resolveCompositor(tui?: TUI): ViewportChromeCompositor | undefined {
	const targetTui = tui ?? getActiveHostRuntime()?.tui;
	if (!targetTui) return undefined;
	const raw = unwrapHostTui(targetTui);
	if (!isObjectRecord(raw)) return undefined;
	return getViewportState().compositors.get(raw);
}

export function getActiveViewportGeometry(tui?: TUI): ActiveViewportGeometry | undefined {
	return resolveCompositor(tui)?.getLastGeometry();
}

export function getActiveViewportSlots(tui?: TUI): Readonly<MountedViewportSlots> | undefined {
	return resolveCompositor(tui)?.slots;
}

export function mountFullscreenViewport(
	runtime: HostRuntimeHandle | undefined,
	buildSlots: (shell: FullscreenShellContext) => MountedViewportSlots,
): (() => void) | undefined {
	if (!runtime || !runtime.keybindings) return undefined;
	const keybindings = runtime.keybindings;

	installFullscreenViewportHooks();

	let activeCompositor: ViewportChromeCompositor | undefined;
	let mountedRenderer: object | undefined;
	let disposed = false;

	const unsubscribeRelayoutKeys =
		runtime.ctx.mode === "tui" && runtime.ctx.hasUI
			? runtime.ctx.ui.onTerminalInput((data) => {
					if (isRelayoutKey(data)) {
						captureViewportAnchor(runtime.tui);
					}
					return undefined;
				})
			: undefined;

	const detachCompositor = () => {
		const compositor = activeCompositor;
		const prevRenderer = mountedRenderer;
		activeCompositor = undefined;
		mountedRenderer = undefined;
		const state = getViewportState();
		state.pendingAnchor = undefined;
		if (!compositor) return;
		if (prevRenderer && state.compositors.get(prevRenderer) === compositor) {
			state.compositors.delete(prevRenderer);
		}
		const liveRenderer = unwrapHostTui(runtime.tui);
		if (state.compositors.get(liveRenderer) === compositor) {
			state.compositors.delete(liveRenderer);
		}
		compositor.dispose();
	};

	const syncFromSnapshot = (snapshot: HostModeSnapshot) => {
		if (disposed || snapshot.disposed || !snapshot.isFullscreen || !snapshot.scroll || !snapshot.layoutRoot) {
			detachCompositor();
			return;
		}
		if (
			activeCompositor &&
			mountedRenderer === snapshot.renderer &&
			activeCompositor.scrollRef === snapshot.scroll
		) {
			return;
		}

		healLegacyTranscriptPatches(snapshot.scroll);
		detachCompositor();

		const slots = buildSlots({
			tui: runtime.tui,
			theme: runtime.theme,
			keybindings,
			scroll: snapshot.scroll,
			requestRender: () => runtime.requestRender(),
		});
		const compositor = new ViewportChromeCompositor(
			runtime.tui,
			snapshot.scroll,
			slots,
			snapshot.layoutRoot,
			runtime.theme,
		);
		activeCompositor = compositor;
		mountedRenderer = snapshot.renderer;
		getViewportState().compositors.set(snapshot.renderer, compositor);
		runtime.requestRender();
	};

	const unsubscribeMode = runtime.onModeChange(syncFromSnapshot);

	return () => {
		if (disposed) return;
		disposed = true;
		unsubscribeRelayoutKeys?.();
		unsubscribeMode();
		detachCompositor();
		runtime.requestRender();
	};
}
