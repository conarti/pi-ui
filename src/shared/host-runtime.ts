import {
	InteractiveMode,
	type ExtensionContext,
	type KeybindingsManager,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import {
	Container,
	TuiAltScreen,
	type Component,
	type ScrollView,
	type TUI,
} from "@earendil-works/pi-tui";
import { EMPTY_RENDER_LINES, getActiveGlobalTheme, isLightTheme } from "./ansi.ts";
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
	isSameHostTui,
	pruneOrphanedProbeOverlays,
	unwrapHostTui,
} from "./host-tui-tree.ts";
import { dismissTransientHoverPopups } from "./hover-popup.ts";
import { hasBlockingModalOverlay } from "./modal-card.ts";
import {
	getActivePiUiRenderPassId,
	getPiUiConfigVersion,
	loadPiUiUserConfig,
	withPiUiConfigRenderPass,
} from "./pi-ui-config.ts";
import { hookMethod } from "./runtime-hooks.ts";
import { isSilentModeActive } from "./silent-state.ts";
import { registerSessionAction } from "./ui-action-bridge.ts";

export type HostModeChangeReason =
	| "initial"
	| "switchTuiMode"
	| "setLayoutRoot"
	| "beforeTerminalStart"
	| "dispose";

export interface HostModeSnapshot {
	readonly isFullscreen: boolean;
	readonly renderer: TUI;
	readonly layoutRoot: Component | undefined;
	readonly scroll: ScrollView | undefined;
	readonly reason: HostModeChangeReason;
	readonly disposed: boolean;
}

interface AcquiredHostTui {
	readonly tui: TUI;
	readonly keybindings?: KeybindingsManager;
	readonly theme?: () => Theme;
	readonly clipboard?: HostClipboardProvider;
	readonly externalOpener?: HostExternalOpener;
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
	readonly theme: () => Theme;
	requestRender(): void;
	onModeChange(listener: (snapshot: HostModeSnapshot) => void): () => void;
	dispose(): void;
}

interface LayoutHost {
	readonly layoutRoot: Component;
	setLayoutRoot(root: Component): void;
}

interface InternalHostRuntimeHandle extends HostRuntimeHandle {
	notifyModeChange(reason: HostModeChangeReason): void;
}

interface RuntimeSlot {
	active?: InternalHostRuntimeHandle;
}

const ALL_MOTION_SEQ = "\x1b[?1003h";
const MOTION_APPLIED = Symbol.for("conarti.pi-ui.mouse-motion");
const ACTIVE_RUNTIME_KEY = Symbol.for("conarti.pi-ui.host-runtime.v1");

function isObjectRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function getRuntimeSlot(): RuntimeSlot {
	return getGlobalSlot<RuntimeSlot>(ACTIVE_RUNTIME_KEY, () => ({}));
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

function applyFullscreenRendererDefaults(renderer: TUI, forceMotion = false): void {
	const setCopyOnSelect: unknown = isObjectRecord(renderer)
		? Reflect.get(renderer, "setCopyOnSelect")
		: undefined;
	if (typeof setCopyOnSelect === "function") {
		Reflect.apply(setCopyOnSelect, renderer, [loadPiUiUserConfig().copyOnSelect]);
	}
	enablePointerMotionTracking(renderer, forceMotion);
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
			tui?.stop(runtime?.isFullscreen ? { preserveScreen: true } : undefined);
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

export interface RenderPassContext {
	readonly theme: Theme;
	readonly light: boolean;
	readonly isFullscreen: boolean;
	readonly silent: boolean;
	readonly configVersion: number;
}

interface CachedRenderPassContext {
	readonly passId: number;
	readonly context: RenderPassContext;
}

let lastActiveFullscreenPassId = -1;
let lastActiveFullscreenValue = false;
let cachedRenderPassContext: CachedRenderPassContext | undefined;

export function getActiveHostRuntime(): HostRuntimeHandle | undefined {
	return getRuntimeSlot().active;
}

export function isActiveHostFullscreen(): boolean {
	const passId = getActivePiUiRenderPassId();
	if (passId > 0 && passId === lastActiveFullscreenPassId) {
		return lastActiveFullscreenValue;
	}
	const value = Boolean(getRuntimeSlot().active?.isFullscreen);
	if (passId > 0) {
		lastActiveFullscreenPassId = passId;
		lastActiveFullscreenValue = value;
	}
	return value;
}

export function getRenderPassContext(fallbackTheme?: Theme): RenderPassContext {
	const passId = getActivePiUiRenderPassId();
	const theme = getActiveGlobalTheme(fallbackTheme);
	if (
		passId > 0 &&
		cachedRenderPassContext &&
		cachedRenderPassContext.passId === passId &&
		cachedRenderPassContext.context.theme === theme
	) {
		return cachedRenderPassContext.context;
	}
	const context: RenderPassContext = {
		theme,
		light: isLightTheme(theme),
		isFullscreen: isActiveHostFullscreen(),
		silent: isSilentModeActive(),
		configVersion: getPiUiConfigVersion(),
	};
	if (passId > 0) {
		cachedRenderPassContext = { passId, context };
	}
	return context;
}

function resetRenderPassCaches(): void {
	lastActiveFullscreenPassId = -1;
	cachedRenderPassContext = undefined;
}

export function disposeActiveHostRuntime(): void {
	resetRenderPassCaches();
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

interface FullscreenLayoutResult {
	readonly renderer: TUI;
	readonly layoutHost: (TUI & LayoutHost) | undefined;
	readonly scroll: ScrollView | undefined;
}

interface CachedFullscreenLayout {
	readonly layoutRoot: Component | undefined;
	readonly rootChildCount: number;
	readonly result: FullscreenLayoutResult;
}

const fullscreenLayoutCache = new WeakMap<object, CachedFullscreenLayout>();

function resolveFullscreenLayout(tui: TUI): FullscreenLayoutResult {
	const renderer = unwrapHostTui(tui);
	const layoutHost = hasLayoutHost(renderer) ? renderer : undefined;
	const layoutRoot = layoutHost?.layoutRoot;
	const rootChildCount = layoutRoot instanceof Container ? layoutRoot.children.length : -1;
	const cached = fullscreenLayoutCache.get(renderer);
	if (
		cached &&
		cached.layoutRoot === layoutRoot &&
		cached.rootChildCount === rootChildCount &&
		cached.result.scroll !== undefined
	) {
		return cached.result;
	}
	/* Search layoutRoot first because getPrimaryScrollView() returns implicitScrollView before the first doRender() */
	let scroll: ScrollView | undefined;
	if (layoutHost) {
		scroll = findPrimaryScroll(layoutRoot);
		if (!scroll) {
			const getter: unknown = Reflect.get(renderer, "getPrimaryScrollView");
			if (typeof getter === "function") {
				scroll = Reflect.apply(getter, renderer, []) as ScrollView | undefined;
			}
		}
	}
	const result: FullscreenLayoutResult = { renderer, layoutHost, scroll };
	if (scroll !== undefined) {
		fullscreenLayoutCache.set(renderer, { layoutRoot, rootChildCount, result });
	}
	return result;
}

function installHostRuntimeLifecycleHooks(): void {
	const interactiveProto: unknown = Reflect.get(InteractiveMode, "prototype");
	if (isObjectRecord(interactiveProto)) {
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
					runtime.notifyModeChange("switchTuiMode");
				}
				return switched;
			},
		);
	}

	const altProto: unknown = Reflect.get(TuiAltScreen, "prototype");
	if (!isObjectRecord(altProto)) return;

	const tuiProto: unknown = Object.getPrototypeOf(altProto);
	if (isObjectRecord(tuiProto) && typeof tuiProto.doRender === "function") {
		hookMethod(tuiProto, "doRender", "viewport.configRenderPass", (self, args, original) =>
			withPiUiConfigRenderPass(() => original.apply(self, args)),
		);
	}

	hookMethod(altProto, "beforeTerminalStart", "viewport.beforeTerminalStart", (self, args, original) => {
		const res = original.apply(self, args);
		const runtime = getRuntimeSlot().active;
		if (runtime && isSameHostTui(runtime.tui, self)) {
			/* Re-assert 1003h after super.beforeTerminalStart(), which downgrades to 1002h inside multiplexers */
			enablePointerMotionTracking(self as TUI, true);
			runtime.notifyModeChange("beforeTerminalStart");
		}
		return res;
	});

	hookMethod(altProto, "setLayoutRoot", "viewport.syncOnSetLayoutRoot", (self, args, original) => {
		const res = original.apply(self, args);
		const runtime = getRuntimeSlot().active;
		if (runtime && isSameHostTui(runtime.tui, self)) {
			runtime.notifyModeChange("setLayoutRoot");
		}
		return res;
	});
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
			return { render: () => EMPTY_RENDER_LINES, invalidate() {} };
		},
		{
			overlay: true,
			overlayOptions: { nonCapturing: true, visible: () => false },
			onHandle: () => finishProbe?.(),
		},
	);

	return acquired;
}

/**
 * Acquires the active Pi host TUI strictly via the public extension UI contract (`ctx.ui.custom`)
 * once per session, supporting both `fullscreen` and `regular` modes.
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

	installHostRuntimeLifecycleHooks();

	const modeListeners = new Set<(snapshot: HostModeSnapshot) => void>();
	let disposed = false;
	let disposeRenderAction: (() => void) | undefined;
	let cachedFullscreenPassId = -1;
	let cachedFullscreenState = false;

	const buildModeSnapshot = (reason: HostModeChangeReason): HostModeSnapshot => {
		cachedFullscreenPassId = -1;
		resetRenderPassCaches();
		if (disposed) {
			return {
				isFullscreen: false,
				renderer: unwrapHostTui(tui),
				layoutRoot: undefined,
				scroll: undefined,
				reason,
				disposed: true,
			};
		}
		const { renderer, layoutHost, scroll } = resolveFullscreenLayout(tui);
		const isFullscreen = Boolean(layoutHost && scroll);
		if (isFullscreen) {
			applyFullscreenRendererDefaults(renderer, reason === "beforeTerminalStart");
		}
		return {
			isFullscreen,
			renderer,
			layoutRoot: layoutHost?.layoutRoot,
			scroll,
			reason,
			disposed: false,
		};
	};

	const notifyModeChange = (reason: HostModeChangeReason): void => {
		const snapshot = buildModeSnapshot(reason);
		for (const listener of [...modeListeners]) {
			listener(snapshot);
		}
	};

	/* Apply initial fullscreen defaults immediately upon session acquisition */
	buildModeSnapshot("initial");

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
			if (disposed) return false;
			const passId = getActivePiUiRenderPassId();
			if (passId > 0 && passId === cachedFullscreenPassId) {
				return cachedFullscreenState;
			}
			const { layoutHost, scroll } = resolveFullscreenLayout(tui);
			const nextState = Boolean(layoutHost && scroll);
			if (passId > 0) {
				cachedFullscreenPassId = passId;
				cachedFullscreenState = nextState;
			}
			return nextState;
		},
		get scroll() {
			if (disposed) return undefined;
			return resolveFullscreenLayout(tui).scroll;
		},
		get chatContainer() {
			const { scroll } = resolveFullscreenLayout(tui);
			return findChatContainer(tui, scroll);
		},
		theme,
		requestRender() {
			tui.requestRender();
		},
		onModeChange(listener) {
			if (disposed) {
				listener(buildModeSnapshot("dispose"));
				return () => {};
			}
			modeListeners.add(listener);
			listener(buildModeSnapshot("initial"));
			return () => {
				modeListeners.delete(listener);
			};
		},
		notifyModeChange,
		dispose() {
			if (disposed) return;
			disposed = true;
			notifyModeChange("dispose");
			modeListeners.clear();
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
