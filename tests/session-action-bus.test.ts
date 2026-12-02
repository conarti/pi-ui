import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	hasSessionAction,
	invokeOpenCommandPalette,
	invokeOpenModePopover,
	invokeSyncShortcutsBar,
	registerSessionAction,
	registerSessionActions,
	requestRender,
	resetSessionActionBus,
	runAppAction,
	SESSION_ACTION_NAMES,
} from "../src/shared/ui-action-bridge.ts";

describe("session-scoped UI action bus", () => {
	afterEach(() => {
		resetSessionActionBus();
	});

	it("registers and invokes all five session actions and clears all of them atomically on reset", () => {
		const onRender = vi.fn();
		const onAppAction = vi.fn((actionId: string) => actionId === "app.session.tree");
		const onSyncShortcuts = vi.fn();
		const onOpenMode = vi.fn();
		const onOpenPalette = vi.fn();

		registerSessionActions({
			requestRender: onRender,
			runAppAction: onAppAction,
			syncShortcutsBar: onSyncShortcuts,
			openModePopover: onOpenMode,
			openCommandPalette: onOpenPalette,
		});

		for (const name of SESSION_ACTION_NAMES) {
			expect(hasSessionAction(name)).toBe(true);
		}

		const fakePi = {} as ExtensionAPI;
		const fakeCtx = {} as ExtensionContext;

		requestRender();
		expect(runAppAction("app.session.tree")).toBe(true);
		expect(runAppAction("app.other")).toBe(false);
		invokeSyncShortcutsBar();
		invokeOpenModePopover(fakePi, fakeCtx);
		invokeOpenCommandPalette(fakePi, fakeCtx);

		expect(onRender).toHaveBeenCalledOnce();
		expect(onAppAction).toHaveBeenCalledTimes(2);
		expect(onSyncShortcuts).toHaveBeenCalledOnce();
		expect(onOpenMode).toHaveBeenCalledWith(fakePi, fakeCtx);
		expect(onOpenPalette).toHaveBeenCalledWith(fakePi, fakeCtx);

		resetSessionActionBus();

		for (const name of SESSION_ACTION_NAMES) {
			expect(hasSessionAction(name)).toBe(false);
		}

		requestRender();
		expect(runAppAction("app.session.tree")).toBe(false);
		invokeSyncShortcutsBar();
		invokeOpenModePopover(fakePi, fakeCtx);
		invokeOpenCommandPalette(fakePi, fakeCtx);

		expect(onRender).toHaveBeenCalledOnce();
		expect(onAppAction).toHaveBeenCalledTimes(2);
		expect(onSyncShortcuts).toHaveBeenCalledOnce();
		expect(onOpenMode).toHaveBeenCalledOnce();
		expect(onOpenPalette).toHaveBeenCalledOnce();
	});

	it("prevents stale disposers from clearing handlers registered by a newer session", () => {
		const firstRender = vi.fn();
		const secondRender = vi.fn();
		const thirdRender = vi.fn();

		const disposeFirst = registerSessionAction("requestRender", firstRender);
		const disposeSecond = registerSessionAction("requestRender", secondRender);

		disposeFirst();
		expect(hasSessionAction("requestRender")).toBe(true);
		requestRender();
		expect(secondRender).toHaveBeenCalledOnce();
		expect(firstRender).not.toHaveBeenCalled();

		resetSessionActionBus();
		registerSessionAction("requestRender", thirdRender);

		disposeSecond();
		expect(hasSessionAction("requestRender")).toBe(true);
		requestRender();
		expect(thirdRender).toHaveBeenCalledOnce();
	});
});
