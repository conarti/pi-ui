import {
	getKeybindings,
	isKeyRelease,
	isKeyRepeat,
	matchesKey,
	TuiAltScreen,
	type ScrollView,
	type TUI,
} from "@earendil-works/pi-tui";
import { getGlobalSlot } from "./global-slot.ts";
import { getActiveHostRuntime } from "./host-runtime.ts";
import {
	findScrollViewLayoutBox,
	getRenderedOverlayLayouts,
	getTopmostVisibleOverlay,
	isCoveredByRenderedOverlay,
	readLayoutRoot,
	unwrapHostTui,
	type LayoutBoxNode,
} from "./host-tui-tree.ts";
import { dismissTransientHoverPopups } from "./hover-popup.ts";
import { withPiUiConfigRenderPass } from "./pi-ui-config.ts";
import { beginHoverMovePass, finishHoverMovePass, hookMethod } from "./runtime-hooks.ts";
import { stripSelectionCopyMetadata } from "./selection-copy.ts";
import {
	findAnchorTop,
	type AltScreenHookTarget,
	type RawSgrMouse,
	type WheelMouseEventLike,
} from "./viewport-line-ops.ts";

export interface CompositorHookTarget {
	readonly scrollRef: ScrollView;
	compositeFrame(
		screen: string[],
		layout: { root?: LayoutBoxNode } | undefined,
		totalWidth: number,
	): string[];
	clampSelectionColumns(
		row: number,
		columns: { start: number; end: number },
	): { start: number; end: number };
	applySelectionWithMask(
		self: AltScreenHookTarget,
		preSelection: string[],
		runOriginal: () => string[],
	): string[];
	isChromeHit(self: AltScreenHookTarget, screenX: number, screenY: number): boolean;
	handleMouseEvent(self: AltScreenHookTarget, raw: RawSgrMouse): boolean;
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

export interface ViewportRegistryState<T extends CompositorHookTarget = CompositorHookTarget> {
	readonly compositors: WeakMap<object, T>;
	pendingAnchor?: ViewportAnchorSnapshot;
}

const VIEWPORT_STATE_KEY = Symbol.for("conarti.pi-ui.fullscreen-viewport.v1");
const RELAYOUT_BINDINGS = [
	["app.tools.expand", "ctrl+o"],
	["app.thinking.toggle", "ctrl+t"],
] as const;

export function isObjectRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

export function getViewportRegistry<
	T extends CompositorHookTarget = CompositorHookTarget,
>(): ViewportRegistryState<T> {
	return getGlobalSlot<ViewportRegistryState<T>>(VIEWPORT_STATE_KEY, () => ({
		compositors: new WeakMap<object, T>(),
	}));
}

export function isRelayoutKey(data: string): boolean {
	if (isKeyRelease(data) || isKeyRepeat(data)) return false;
	const keybindings = getKeybindings();
	return RELAYOUT_BINDINGS.some(([binding, fallback]) =>
		keybindings.getKeys(binding).length > 0
			? keybindings.matches(data, binding)
			: matchesKey(data, fallback),
	);
}

function resolveAnchorScrollView(rawTui: object): ScrollView | undefined {
	return (
		getViewportRegistry().compositors.get(rawTui)?.scrollRef ??
		(rawTui as AnchorTuiLike).getPrimaryScrollView?.()
	);
}

export function captureViewportAnchor(tui?: TUI): void {
	const state = getViewportRegistry();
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
	const state = getViewportRegistry();
	const pending = state.pendingAnchor;
	state.pendingAnchor = undefined;
	const tui = self as AnchorTuiLike;
	if (!pending || pending.columns !== tui.terminal?.columns) return;
	const scrollView = pending.scrollView;
	const child = Reflect.get(scrollView, "child") as
		| { render?: (width: number) => string[] }
		| undefined;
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
		if (res?.render) self.requestRender?.();
	}
	return true;
}

function installRenderAndSelectionHooks(altProto: Record<string, unknown>): void {
	if (Object.hasOwn(altProto, "doRender") && typeof altProto.doRender === "function") {
		hookMethod(altProto, "doRender", "viewport.altConfigRenderPass", (self, args, original) =>
			withPiUiConfigRenderPass(() => {
				if (getViewportRegistry().pendingAnchor) {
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
			const compositor = getViewportRegistry().compositors.get(self);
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

	hookMethod(
		altProto,
		"getSelectionColumns",
		"viewport.clampChromeSelectionColumns",
		(self, args, original) => {
			const columns = original.apply(self, args) as { start: number; end: number };
			const compositor = getViewportRegistry().compositors.get(self);
			if (!compositor) return columns;
			return compositor.clampSelectionColumns(Number(args[1] ?? -1), columns);
		},
	);

	hookMethod(altProto, "applySelection", "viewport.maskChromeSelection", (self, args, original) => {
		const compositor = getViewportRegistry().compositors.get(self);
		if (!compositor) return original.apply(self, args);
		const preSelection = args[0] as string[];
		return compositor.applySelectionWithMask(
			self,
			preSelection,
			() => original.apply(self, args) as string[],
		);
	});
}

function installPointerAndWheelHooks(altProto: Record<string, unknown>): void {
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
				if (
					forwardWheelToTopmostModal(self, {
						...event,
						screenX: event.screenX,
						screenY: event.screenY,
					})
				) {
					return undefined;
				}
				if (!isCoveredByRenderedOverlay(self, event.screenX, event.screenY)) {
					dismissTransientHoverPopups();
				}
				const compositor = getViewportRegistry().compositors.get(self);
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

	hookMethod(
		altProto,
		"createMouseEvent",
		"viewport.preserveSuperMouseModifier",
		(self, args, original) => {
			const ev = original.apply(self, args) as Record<string, unknown> | undefined;
			if (ev && typeof ev === "object" && (Number(args[1] ?? 0) & 128) !== 0) {
				ev.super = true;
			}
			return ev;
		},
	);

	hookMethod(
		altProto,
		"handleMouseEvent",
		"viewport.hoverSweep",
		(self, args, original) => {
			const raw = args[0] as RawSgrMouse;
			const isPureMove = (raw.button & 32) !== 0 && (raw.button & 3) === 3 && !raw.release;
			const compositor = getViewportRegistry().compositors.get(self);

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

export function installFullscreenViewportHooks(): void {
	const altProto: unknown = Reflect.get(TuiAltScreen, "prototype");
	if (!isObjectRecord(altProto)) return;
	installRenderAndSelectionHooks(altProto);
	installPointerAndWheelHooks(altProto);
}
