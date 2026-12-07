import { getGlobalSlot, peekGlobalSlot } from "./global-slot.ts";

/** One owner for the Silent Mode process slot, so readers cannot drift. */
const SILENT_MODE_STATE_KEY = Symbol.for("pi-compact-tools.silent.state");

interface SilentState {
	active: boolean;
	enabled: boolean;
	overridden: boolean;
}

function createSilentState(): SilentState {
	return { active: false, enabled: false, overridden: false };
}

/** Returns the mutable process slot, creating the inactive default on first access. */
export function getSilentState(): SilentState {
	return getGlobalSlot(SILENT_MODE_STATE_KEY, createSilentState);
}

/** True only while Silent Mode is both engaged and enabled. */
export function isSilentModeActive(): boolean {
	const state = peekGlobalSlot<SilentState>(SILENT_MODE_STATE_KEY);
	return state !== undefined && state.active && state.enabled;
}
