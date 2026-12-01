import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export type RenderRequester = () => void;
export type AppActionRunner = (actionId: string) => boolean;
export type ShortcutsBarSynchronizer = () => void;
export type ModePopoverOpener = (pi: ExtensionAPI, ctx: ExtensionContext) => void;
export type CommandPaletteOpener = (pi: ExtensionAPI, ctx: ExtensionContext) => void | Promise<void>;

interface UiActionBridgeState {
	requestRender?: RenderRequester;
	runAppAction?: AppActionRunner;
	syncShortcutsBar?: ShortcutsBarSynchronizer;
	openModePopover?: ModePopoverOpener;
	openCommandPalette?: CommandPaletteOpener;
}

const BRIDGE_KEY = Symbol.for("conarti.pi-ui.ui-action-bridge.v1");

function getBridgeState(): UiActionBridgeState {
	const g = globalThis as Record<symbol, UiActionBridgeState | undefined>;
	if (!g[BRIDGE_KEY]) {
		g[BRIDGE_KEY] = {};
	}
	return g[BRIDGE_KEY]!;
}

export function setRequestRender(fn: RenderRequester | undefined): void {
	getBridgeState().requestRender = fn;
}

export function requestRender(): void {
	getBridgeState().requestRender?.();
}

export function setAppActionRunner(fn: AppActionRunner | undefined): void {
	getBridgeState().runAppAction = fn;
}

export function runAppAction(actionId: string): boolean {
	return getBridgeState().runAppAction?.(actionId) ?? false;
}

export function setShortcutsBarSync(fn: ShortcutsBarSynchronizer | undefined): void {
	getBridgeState().syncShortcutsBar = fn;
}

export function syncShortcutsBarBridge(): void {
	getBridgeState().syncShortcutsBar?.();
}

export function setModePopoverOpener(fn: ModePopoverOpener | undefined): void {
	getBridgeState().openModePopover = fn;
}

export function openModePopoverBridge(pi: ExtensionAPI, ctx: ExtensionContext): void {
	getBridgeState().openModePopover?.(pi, ctx);
}

export function setCommandPaletteOpener(fn: CommandPaletteOpener | undefined): void {
	getBridgeState().openCommandPalette = fn;
}

export function openCommandPaletteBridge(pi: ExtensionAPI, ctx: ExtensionContext): void {
	void getBridgeState().openCommandPalette?.(pi, ctx);
}

export function resetUiActionBridge(): void {
	const state = getBridgeState();
	state.requestRender = undefined;
	state.runAppAction = undefined;
}
