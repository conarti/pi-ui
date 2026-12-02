import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getGlobalSlot } from "./global-slot.ts";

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
	return getGlobalSlot<UiActionBridgeState>(BRIDGE_KEY, () => ({}));
}

function setSlot<K extends keyof UiActionBridgeState>(
	key: K,
	fn: UiActionBridgeState[K],
): void {
	getBridgeState()[key] = fn;
}

function getSlot<K extends keyof UiActionBridgeState>(key: K): UiActionBridgeState[K] {
	return getBridgeState()[key];
}

export const setRequestRender = (fn: RenderRequester | undefined): void =>
	setSlot("requestRender", fn);
export const requestRender = (): void => {
	getSlot("requestRender")?.();
};

export const setAppActionRunner = (fn: AppActionRunner | undefined): void =>
	setSlot("runAppAction", fn);
export const runAppAction = (actionId: string): boolean =>
	getSlot("runAppAction")?.(actionId) ?? false;

export const setShortcutsBarSync = (fn: ShortcutsBarSynchronizer | undefined): void =>
	setSlot("syncShortcutsBar", fn);
export const syncShortcutsBarBridge = (): void => {
	getSlot("syncShortcutsBar")?.();
};

export const setModePopoverOpener = (fn: ModePopoverOpener | undefined): void =>
	setSlot("openModePopover", fn);
export const openModePopoverBridge = (pi: ExtensionAPI, ctx: ExtensionContext): void => {
	getSlot("openModePopover")?.(pi, ctx);
};

export const setCommandPaletteOpener = (fn: CommandPaletteOpener | undefined): void =>
	setSlot("openCommandPalette", fn);
export const openCommandPaletteBridge = (pi: ExtensionAPI, ctx: ExtensionContext): void => {
	void getSlot("openCommandPalette")?.(pi, ctx);
};

export function resetUiActionBridge(): void {
	const state = getBridgeState();
	state.requestRender = undefined;
	state.runAppAction = undefined;
}
