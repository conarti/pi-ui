import {
	InteractiveMode,
	type ExtensionContext,
	type KeybindingsManager,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import {
	TuiAltScreen,
	type Component,
	type Container,
	type ScrollView,
	type TUI,
} from "@earendil-works/pi-tui";
import {
	ViewportChromeCompositor,
	type CompositedFrameGeometry,
	type FullscreenShellContext,
	type MountedViewportSlots,
} from "./fullscreen-layout.ts";
import { getGlobalSlot } from "./global-slot.ts";
import {
	defaultHostClipboardProvider,
	defaultHostExternalOpener,
	getHostClipboardProvider,
	getHostExternalOpener,
	registerHostTerminalBridge,
	type HostClipboardProvider,
	type HostExternalOpener,
} from "./host-os-adapters.ts";
import {
	findChatContainer,
	findPrimaryScroll,
	getRenderedOverlayLayouts,
	getTopmostVisibleOverlay,
	isCoveredByRenderedOverlay,
	isSameHostTui,
	pruneOrphanedProbeOverlays,
	unwrapHostTui,
	type LayoutBoxNode,
} from "./host-tui-tree.ts";
import { dismissTransientHoverPopups } from "./hover-popup.ts";
import { hasBlockingModalOverlay } from "./modal-card.ts";
import { loadPiUiUserConfig, withPiUiConfigRenderPass } from "./pi-ui-config.ts";
import { beginHoverMovePass, finishHoverMovePass, hookMethod } from "./runtime-hooks.ts";
import { stripSelectionCopyMetadata } from "./selection-copy.ts";
import { registerSessionAction } from "./ui-action-bridge.ts";

export type { FullscreenShellContext, MountedViewportSlots };

interface AcquiredHostTui {
	tui: TUI;
	keybindings?: KeybindingsManager;
	theme?: () => Theme;
	clipboard?: HostClipboardProvider;
	externalOpener?: HostExternalOpener;
}

export interface HostRuntimeHandle {
	readonly ctx: ExtensionContext;
	readonly tui: TUI;
	readonly keybindings: KeybindingsManager | undefined;
	readonly clipboard: HostClipboardProvider;
	readonly externalOpener: HostExternalOpener;
	readonly isFullscreen: boolean;
	readonly scroll: ScrollView | undefined;
	readonly chatContainer: Container | undefined;
	readonly viewportSlots: MountedViewportSlots | undefined;
	readonly theme: () => Theme;
	requestRender(): void;
	mountViewportSlots(
		buildSlots: (shell: FullscreenShellContext) => MountedViewportSlots,
	): (() => void) | undefined;
	dispose(): void;
}

interface LayoutHost {
	layoutRoot: Component;
	setLayoutRoot(root: Component): void;
}

interface InternalHostRuntimeHandle extends HostRuntimeHandle {
	syncRendererState(): void;
}

interface RuntimeSlot {
	active?: InternalHostRuntimeHandle;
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

const LEGACY_OUTLINE_GUTTER = Symbol.for("pi-outline.gutter");
const ALL_MOTION_SEQ = "\x1b[?1003h";
const MOTION_APPLIED = Symbol.for("conarti.pi-ui.mouse-motion");
const ACTIVE_RUNTIME_KEY = Symbol.for("conarti.pi-ui.host-runtime.v1");
const COMPOSITOR_MAP_KEY = Symbol.for("conarti.pi-ui.viewport-compositors.v1");

function isObjectRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function getRuntimeSlot(): RuntimeSlot {
	return getGlobalSlot<RuntimeSlot>(ACTIVE_RUNTIME_KEY, () => ({}));
}

function getCompositorMap(): WeakMap<object, ViewportChromeCompositor> {
	return getGlobalSlot(COMPOSITOR_MAP_KEY, () => new WeakMap<object, ViewportChromeCompositor>());
}

function enablePointerMotionTracking(tui: TUI, force = false): void {
	const renderer: unknown = unwrapHostTui(tui);
	if (!isObjectRecord(renderer)) return;
	if (Reflect.get(renderer, "altScreenActive") === false && !force) {
		return;
	}
	if (force || !Reflect.get(renderer, MOTION_APPLIED)) {
		const terminal: unknown = Reflect.get(renderer, "terminal");
		const writeFn: unknown = isObjectRecord(terminal) ? Reflect.get(terminal, "write") : undefined;
		if (typeof writeFn === "function") {
			Reflect.apply(writeFn, terminal, [ALL_MOTION_SEQ]);
		}
		Reflect.set(renderer, MOTION_APPLIED, true);
	}
}

registerHostTerminalBridge({
	getClipboardProvider() {
		return getRuntimeSlot().active?.clipboard;
	},
	getExternalOpener() {
		return getRuntimeSlot().active?.externalOpener;
	},
	writeTerminal(sequence: string): boolean {
		const terminal = getRuntimeSlot().active?.tui?.terminal;
		if (typeof terminal?.write !== "function") return false;
		terminal.write(sequence);
		return true;
	},
	async withSuspendedTerminal<T>(run: () => Promise<T>): Promise<T> {
		const runtime = getRuntimeSlot().active;
		const tui = runtime?.tui;
		try {
			tui?.stop();
			return await run();
		} finally {
			if (tui && getRuntimeSlot().active === runtime) {
				tui.start();
				if (runtime.isFullscreen) enablePointerMotionTracking(tui, true);
				tui.requestRender(true);
			}
		}
	},
});

export function getActiveHostRuntime(): HostRuntimeHandle | undefined {
	return getRuntimeSlot().active;
}

export function getActiveViewportGeometry(tui?: TUI): CompositedFrameGeometry | undefined {
	const targetTui = tui ?? getRuntimeSlot().active?.tui;
	if (!targetTui) return undefined;
	const raw = unwrapHostTui(targetTui);
	if (!isObjectRecord(raw)) return undefined;
	return getCompositorMap().get(raw)?.getLastGeometry();
}

export function disposeActiveHostRuntime(): void {
	const slot = getRuntimeSlot();
	const active = slot.active;
	slot.active = undefined;
	if (active) {
		active.dispose();
	}
}

function hasLayoutHost(tui: unknown): tui is TUI & LayoutHost {
	if (!isObjectRecord(tui)) return false;
	const rawRoot: unknown = Reflect.get(tui, "layoutRoot");
	return Boolean(isObjectRecord(rawRoot) && typeof Reflect.get(tui, "setLayoutRoot") === "function");
}

function installSwitchTuiModeHook(): void {
	const interactiveProto: unknown = Reflect.get(InteractiveMode, "prototype");
	if (!isObjectRecord(interactiveProto)) return;
	hookMethod(
		interactiveProto,
		"switchTuiMode",
		"viewport.syncOnSwitchTuiMode",
		(self, args, original) => {
			const runtime = getRuntimeSlot().active;
			const mode = self as { ui?: TUI; renderer?: TUI };
			const currentUi = mode.ui ?? mode.renderer;
			if (currentUi && !hasBlockingModalOverlay(currentUi)) {
				dismissTransientHoverPopups();
				pruneOrphanedProbeOverlays(unwrapHostTui(currentUi), false);
			}
			const switched = original.apply(self, args);
			if (switched && runtime && currentUi && isSameHostTui(runtime.tui, currentUi)) {
				runtime.syncRendererState();
			}
			return switched;
		},
	);
}

function installAltScreenRenderHooks(altProto: Record<string, unknown>): void {
	const tuiProto: unknown = Object.getPrototypeOf(altProto);
	if (isObjectRecord(tuiProto) && typeof tuiProto.doRender === "function") {
		hookMethod(tuiProto, "doRender", "viewport.configRenderPass", (self, args, original) =>
			withPiUiConfigRenderPass(() => original.apply(self, args)),
		);
	}
	if (Object.hasOwn(altProto, "doRender") && typeof altProto.doRender === "function") {
		hookMethod(altProto, "doRender", "viewport.altConfigRenderPass", (self, args, original) =>
			withPiUiConfigRenderPass(() => original.apply(self, args)),
		);
	}

	hookMethod(altProto, "beforeTerminalStart", "viewport.beforeTerminalStart", (self, args, original) => {
		const res = original.apply(self, args);
		const runtime = getRuntimeSlot().active;
		if (runtime && isSameHostTui(runtime.tui, self)) {
			/* Перезаписываем 1003h после super.beforeTerminalStart(), который в мультиплексорах ставит 1002h */
			enablePointerMotionTracking(self as TUI, true);
			runtime.syncRendererState();
		}
		return res;
	});

	hookMethod(altProto, "setLayoutRoot", "viewport.syncOnSetLayoutRoot", (self, args, original) => {
		const res = original.apply(self, args);
		const runtime = getRuntimeSlot().active;
		if (runtime && (isSameHostTui(runtime.tui, self) || getCompositorMap().has(self))) {
			runtime.syncRendererState();
		}
		return res;
	});

	hookMethod(
		altProto,
		"compositeScrollToEndIndicator",
		"viewport.passthroughEndIndicator",
		(self, args, original) => {
			const compositor = getCompositorMap().get(self);
			if (!compositor) return original.apply(self, args) as string[];
			/* Подавляем нативный баннер «Jump to latest message» хоста и рисуем компактный кликабельный ▼ */
			self.scrollToEndIndicatorRect = undefined;
			const screen = args[0] as string[];
			const layout = args[1] as { root?: LayoutBoxNode } | undefined;
			const width = Number(args[2] ?? self.terminal?.columns ?? 80);
			/* Метки остаются в строках документа для выделения, но не отправляются в терминал. */
			return compositor.compositeFrame(screen, layout, width).map(stripSelectionCopyMetadata);
		},
		["pi.grok-ui.hook.chat.timelineComposite"],
	);

	hookMethod(altProto, "getSelectionColumns", "viewport.clampChromeSelectionColumns", (self, args, original) => {
		const columns = original.apply(self, args) as { start: number; end: number };
		const compositor = getCompositorMap().get(self);
		if (!compositor || !compositor.applyingSelection) return columns;
		return compositor.clampSelectionColumns(Number(args[1] ?? -1), columns);
	});

	hookMethod(altProto, "applySelection", "viewport.maskChromeSelection", (self, args, original) => {
		const compositor = getCompositorMap().get(self);
		if (!compositor) return original.apply(self, args);
		const preSelection = args[0] as string[];
		const selectionBounds = self.getSelectionBounds?.();
		const isPrimaryScrollSelection = selectionBounds?.start?.scrollView === compositor.scrollRef;
		compositor.applyingSelection = isPrimaryScrollSelection;
		try {
			const postSelection = original.apply(self, args) as string[];
			if (postSelection === preSelection) return postSelection;
			const width = Math.max(1, Number(self.terminal?.columns ?? 80));
			return compositor.maskSelection(self, preSelection, postSelection, width, isPrimaryScrollSelection);
		} finally {
			compositor.applyingSelection = false;
		}
	});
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

function installAltScreenMouseHooks(altProto: Record<string, unknown>): void {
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
				const compositor = getCompositorMap().get(self);
				if (compositor?.isChromeHit(self, event.screenX, event.screenY)) {
					return undefined;
				}
			}
			return original.apply(self, args);
		},
	);

	hookMethod(altProto, "routeWheel", "viewport.wheelOverscrollContain", (self, args, original) => {
		if (getTopmostVisibleOverlay(self)) {
			/* overscroll = "contain": колесо при открытой модальной карточке не прокручивает ScrollView под ней */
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
			const raw = args[0] as { button: number; x: number; y: number; release: boolean };
			const isPureMove = (raw.button & 32) !== 0 && (raw.button & 3) === 3 && !raw.release;
			const compositor = getCompositorMap().get(self);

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

function installViewportChromeHooks(): void {
	installSwitchTuiModeHook();
	const altProto: unknown = Reflect.get(TuiAltScreen, "prototype");
	if (!isObjectRecord(altProto)) return;
	installAltScreenRenderHooks(altProto);
	installAltScreenMouseHooks(altProto);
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

async function acquireHostTuiFromExtensionUi(
	ctx: ExtensionContext,
): Promise<AcquiredHostTui | undefined> {
	if (ctx.mode !== "tui" || !ctx.hasUI) return undefined;
	let acquired: AcquiredHostTui | undefined;
	let finishProbe: (() => void) | undefined;

	await ctx.ui.custom<void>(
		(tui, _theme, keybindings, done) => {
			finishProbe = () => done();
			pruneOrphanedProbeOverlays(tui, true);
			acquired = {
				tui,
				keybindings,
				theme: () => ctx.ui.theme,
			};
			return { render: () => [], invalidate() {} };
		},
		{
			overlay: true,
			overlayOptions: { nonCapturing: true, visible: () => false },
			onHandle: () => finishProbe?.(),
		},
	);

	return acquired;
}

function resolveFullscreenLayout(tui: TUI): {
	renderer: TUI;
	layoutHost: (TUI & LayoutHost) | undefined;
	scroll: ScrollView | undefined;
} {
	const renderer = unwrapHostTui(tui);
	const layoutHost = hasLayoutHost(renderer) ? renderer : undefined;
	/* Сначала ищем основной ScrollView в layoutRoot, т.к. до первого doRender() getPrimaryScrollView() возвращает implicitScrollView */
	const scroll = layoutHost
		? (findPrimaryScroll(layoutHost.layoutRoot) ??
				(
					renderer as TUI & { getPrimaryScrollView?: () => ScrollView | undefined }
				).getPrimaryScrollView?.())
		: undefined;
	return { renderer, layoutHost, scroll };
}

function createCompositorBinding(
	tui: TUI,
	theme: () => Theme,
	keybindings: KeybindingsManager | undefined,
): {
	syncRendererState(): void;
	mountViewportSlots(
		buildSlots: (shell: FullscreenShellContext) => MountedViewportSlots,
	): (() => void) | undefined;
	getViewportSlots(): MountedViewportSlots | undefined;
	dispose(): void;
} {
	let registeredSlotBuilder:
		| ((shell: FullscreenShellContext) => MountedViewportSlots)
		| undefined;
	let activeCompositor: ViewportChromeCompositor | undefined;
	let mountedRenderer: object | undefined;
	let currentViewportSlots: MountedViewportSlots | undefined;
	let disposed = false;

	const detachCompositor = () => {
		const compositor = activeCompositor;
		const prevRenderer = mountedRenderer;
		activeCompositor = undefined;
		mountedRenderer = undefined;
		currentViewportSlots = undefined;
		if (!compositor) return;
		const compositorMap = getCompositorMap();
		if (prevRenderer && compositorMap.get(prevRenderer) === compositor) {
			compositorMap.delete(prevRenderer);
		}
		const liveRenderer = unwrapHostTui(tui);
		if (compositorMap.get(liveRenderer) === compositor) {
			compositorMap.delete(liveRenderer);
		}
		compositor.dispose();
	};

	const syncRendererState = () => {
		if (disposed) {
			detachCompositor();
			return;
		}
		const { renderer, layoutHost, scroll } = resolveFullscreenLayout(tui);
		if (!layoutHost || !scroll) {
			if (activeCompositor) detachCompositor();
			return;
		}

		(renderer as { setCopyOnSelect?: (enabled: boolean) => void }).setCopyOnSelect?.(
			loadPiUiUserConfig().copyOnSelect,
		);

		if (!registeredSlotBuilder || !keybindings) {
			healLegacyTranscriptPatches(scroll);
			enablePointerMotionTracking(renderer);
			if (activeCompositor) detachCompositor();
			return;
		}

		if (
			activeCompositor &&
			mountedRenderer === renderer &&
			activeCompositor.scrollRef === scroll
		) {
			enablePointerMotionTracking(renderer);
			return;
		}

		healLegacyTranscriptPatches(scroll);
		enablePointerMotionTracking(renderer);
		detachCompositor();

		const slots = registeredSlotBuilder({
			tui,
			theme,
			keybindings,
			scroll,
			requestRender: () => tui.requestRender(),
		});
		currentViewportSlots = slots;

		const compositor = new ViewportChromeCompositor(tui, scroll, slots, layoutHost.layoutRoot, theme);
		activeCompositor = compositor;
		mountedRenderer = renderer;
		getCompositorMap().set(renderer, compositor);
		tui.requestRender();
	};

	return {
		syncRendererState,
		getViewportSlots: () => currentViewportSlots,
		mountViewportSlots(buildSlots) {
			if (disposed || !keybindings) return undefined;
			registeredSlotBuilder = buildSlots;
			detachCompositor();
			syncRendererState();
			return () => {
				if (registeredSlotBuilder === buildSlots) registeredSlotBuilder = undefined;
				detachCompositor();
				tui.requestRender();
			};
		},
		dispose() {
			if (disposed) return;
			disposed = true;
			registeredSlotBuilder = undefined;
			detachCompositor();
		},
	};
}

/**
 * Получает активный хост TUI строго через публичный UI-контракт расширения Pi (`ctx.ui.custom`)
 * один раз при старте сессии, поддерживая как `fullscreen`, так и `regular` режим.
 */
export async function acquireHostRuntime(
	ctx: ExtensionContext,
	options?: { clipboard?: HostClipboardProvider; externalOpener?: HostExternalOpener },
): Promise<HostRuntimeHandle | undefined> {
	const slot = getRuntimeSlot();
	if (slot.active && slot.active.ctx === ctx) {
		return slot.active;
	}

	disposeActiveHostRuntime();

	const acquired = await acquireHostTuiFromExtensionUi(ctx);
	if (!acquired) return undefined;

	const { tui, keybindings } = acquired;
	const theme = acquired.theme ?? (() => ctx.ui.theme);
	const explicitClipboard = options?.clipboard ?? acquired.clipboard;
	const explicitExternalOpener = options?.externalOpener ?? acquired.externalOpener;

	installViewportChromeHooks();

	const binding = createCompositorBinding(tui, theme, keybindings);
	binding.syncRendererState();

	let disposed = false;
	let disposeRenderAction: (() => void) | undefined;
	const handle: InternalHostRuntimeHandle = {
		ctx,
		tui,
		keybindings,
		get clipboard() {
			return explicitClipboard ?? getHostClipboardProvider() ?? defaultHostClipboardProvider;
		},
		get externalOpener() {
			return explicitExternalOpener ?? getHostExternalOpener() ?? defaultHostExternalOpener;
		},
		get isFullscreen() {
			binding.syncRendererState();
			const { layoutHost, scroll } = resolveFullscreenLayout(tui);
			return Boolean(layoutHost && scroll);
		},
		get scroll() {
			binding.syncRendererState();
			return resolveFullscreenLayout(tui).scroll;
		},
		get chatContainer() {
			const { scroll } = resolveFullscreenLayout(tui);
			return findChatContainer(tui, scroll);
		},
		get viewportSlots() {
			binding.syncRendererState();
			return binding.getViewportSlots();
		},
		theme,
		requestRender() {
			tui.requestRender();
		},
		syncRendererState: () => binding.syncRendererState(),
		mountViewportSlots: (buildSlots) => binding.mountViewportSlots(buildSlots),
		dispose() {
			if (disposed) return;
			disposed = true;
			binding.dispose();
			dismissTransientHoverPopups();
			if (slot.active === handle) {
				slot.active = undefined;
			}
			disposeRenderAction?.();
			disposeRenderAction = undefined;
		},
	};

	slot.active = handle;
	disposeRenderAction = registerSessionAction("requestRender", () => handle.requestRender());
	return handle;
}
