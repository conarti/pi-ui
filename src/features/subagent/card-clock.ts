import { getGlobalSlot } from "../../shared/global-slot.ts";
import { requestRender } from "../../shared/ui-action-bridge.ts";
import {
	bindSubagentCardClock,
	hasRunningBackgroundCardSubscribers,
} from "./background.ts";

const CARD_CLOCK_KEY = Symbol.for("conarti.pi-ui.subagent-card-clock.v1");
const CARD_CLOCK_INTERVAL_MS = 1000;

interface CardClockSlot {
	timer: ReturnType<typeof setInterval> | undefined;
}

function getCardClockSlot(): CardClockSlot {
	return getGlobalSlot<CardClockSlot>(CARD_CLOCK_KEY, () => ({ timer: undefined }));
}

function clearCardClockTimer(): void {
	const slot = getCardClockSlot();
	if (slot.timer === undefined) return;
	clearInterval(slot.timer);
	slot.timer = undefined;
}

/**
 * Starts one unref'd 1s repaint while a running background card is subscribed.
 * Does not notify card subscribers or rewrite `outputPath`.
 */
export function syncSubagentCardClock(): void {
	if (!hasRunningBackgroundCardSubscribers()) {
		clearCardClockTimer();
		return;
	}
	const slot = getCardClockSlot();
	if (slot.timer !== undefined) return;
	const timer = setInterval(() => {
		if (!hasRunningBackgroundCardSubscribers()) {
			clearCardClockTimer();
			return;
		}
		requestRender();
	}, CARD_CLOCK_INTERVAL_MS);
	timer.unref?.();
	slot.timer = timer;
}

let installed = false;

/**
 * Binds the repaint callback into the background registry.
 * Safe to call more than once in the same module instance.
 */
export function installSubagentCardClock(): void {
	if (installed) return;
	installed = true;
	bindSubagentCardClock(syncSubagentCardClock);
}
