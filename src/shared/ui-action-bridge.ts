import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getGlobalSlot } from "./global-slot.ts";

export interface SessionActionHandlers {
	requestRender: () => void;
	runAppAction: (actionId: string) => boolean;
	syncShortcutsBar: () => void;
	openModePopover: (pi: ExtensionAPI, ctx: ExtensionContext) => void;
	openCommandPalette: (pi: ExtensionAPI, ctx: ExtensionContext) => void | Promise<void>;
}

export type SessionActionName = keyof SessionActionHandlers;

export const SESSION_ACTION_NAMES: readonly SessionActionName[] = [
	"requestRender",
	"runAppAction",
	"syncShortcutsBar",
	"openModePopover",
	"openCommandPalette",
];

interface SessionActionBusSlot {
	handlers: Partial<SessionActionHandlers>;
}

const SESSION_ACTION_BUS_KEY = Symbol.for("conarti.pi-ui.session-action-bus.v2");

function getBusSlot(): SessionActionBusSlot {
	return getGlobalSlot<SessionActionBusSlot>(SESSION_ACTION_BUS_KEY, () => ({ handlers: {} }));
}

/**
 * Регистрирует обработчик одного действия в сессионной шине и возвращает диспоузер,
 * защищённый от снятия более поздней регистрации следующей сессии.
 */
export function registerSessionAction<K extends SessionActionName>(
	action: K,
	handler: SessionActionHandlers[K] | undefined,
): () => void {
	const slot = getBusSlot();
	const targetHandlers = slot.handlers;
	if (handler) {
		targetHandlers[action] = handler;
	} else {
		delete targetHandlers[action];
	}
	return () => {
		if (slot.handlers === targetHandlers && slot.handlers[action] === handler) {
			delete slot.handlers[action];
		}
	};
}

/**
 * Пакетно регистрирует набор обработчиков активной сессии и возвращает общий диспоузер.
 */
export function registerSessionActions(handlers: Partial<SessionActionHandlers>): () => void {
	const disposers: Array<() => void> = [];
	const bind = <K extends SessionActionName>(action: K): void => {
		if (Object.hasOwn(handlers, action)) {
			disposers.push(registerSessionAction(action, handlers[action]));
		}
	};
	bind("requestRender");
	bind("runAppAction");
	bind("syncShortcutsBar");
	bind("openModePopover");
	bind("openCommandPalette");
	return () => {
		for (const dispose of disposers) {
			dispose();
		}
	};
}

export function hasSessionAction(action: SessionActionName): boolean {
	return typeof getBusSlot().handlers[action] === "function";
}

/**
 * Атомарно очищает все обработчики сессионной шины при `session_shutdown`,
 * гарантируя отсутствие «зависших» колбэков после `/reload` или смены сессии.
 */
export function resetSessionActionBus(): void {
	getBusSlot().handlers = {};
}

export function requestRender(): void {
	getBusSlot().handlers.requestRender?.();
}

export function runAppAction(actionId: string): boolean {
	return getBusSlot().handlers.runAppAction?.(actionId) ?? false;
}

export function invokeSyncShortcutsBar(): void {
	getBusSlot().handlers.syncShortcutsBar?.();
}

export function invokeOpenModePopover(pi: ExtensionAPI, ctx: ExtensionContext): void {
	getBusSlot().handlers.openModePopover?.(pi, ctx);
}

export function invokeOpenCommandPalette(pi: ExtensionAPI, ctx: ExtensionContext): void {
	void getBusSlot().handlers.openCommandPalette?.(pi, ctx);
}
