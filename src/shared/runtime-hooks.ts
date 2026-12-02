import { getGlobalSlot } from "./global-slot.ts";

export type MethodBehavior = (self: any, args: any[], original: (...args: any[]) => any) => any;
export type LegacyHookMarker = string | symbol;

interface HookRecord {
	behavior: MethodBehavior;
}

function isHookRecord(value: unknown): value is HookRecord {
	return (
		typeof value === "object" &&
		value !== null &&
		typeof (value as HookRecord).behavior === "function"
	);
}

/**
 * Безопасный для `/reload` перехват метода прототипа: оборачивает `target[method]` один раз
 * за жизнь процесса и подменяет обработчик `behavior` на месте без наращивания цепочки обёрток.
 */
export function hookMethod(
	target: object,
	method: string,
	name: string,
	behavior: MethodBehavior,
	legacyMarkers: readonly LegacyHookMarker[] = [],
): boolean {
	const holder = target as Record<PropertyKey, any>;
	const key = Symbol.for(`conarti.pi-ui.hook.${name}`);

	if (Object.hasOwn(holder, key) && isHookRecord(holder[key])) {
		holder[key].behavior = behavior;
		return true;
	}

	let original: ((...args: any[]) => any) | undefined;
	const markers: LegacyHookMarker[] = [
		Symbol.for(`pi-compact-tools.hook.${name}`),
		...legacyMarkers,
	];
	for (const marker of markers) {
		const markerKey = typeof marker === "symbol" ? marker : Symbol.for(marker);
		if (!Object.hasOwn(holder, markerKey)) continue;
		const existing = holder[markerKey];
		if (isHookRecord(existing)) {
			existing.behavior = behavior;
			Object.defineProperty(holder, key, { value: existing });
			return true;
		}
		if (typeof existing === "function" && !original) {
			original = existing as (...args: any[]) => any;
		}
	}

	if (!original) {
		if (typeof holder[method] !== "function") {
			const record: HookRecord = { behavior };
			holder[method] = function (this: unknown, ...args: any[]) {
				return record.behavior(this, args, () => undefined);
			};
			Object.defineProperty(holder, key, { value: record });
			return true;
		}
		original = holder[method];
	}

	const unwrapped = original!;
	const record: HookRecord = { behavior };
	holder[method] = function (this: unknown, ...args: any[]) {
		return record.behavior(this, args, unwrapped);
	};
	Object.defineProperty(holder, key, { value: record });
	return true;
}

interface CopyFeedbackTimerEntry<TTarget extends object> {
	readonly target: TTarget;
	readonly timer: ReturnType<typeof setTimeout>;
}

export interface CopyFeedbackTimerRegistry<TTarget extends object> {
	arm(target: TTarget, onExpire: (target: TTarget) => void, delayMs?: number): void;
	clearAll(): void;
}

/**
 * Общий реестр таймеров сброса бейджа «✓ Copied» с автоматическим `unref()` и очисткой при `session_shutdown`.
 */
export function createCopyFeedbackTimerRegistry<
	TTarget extends { __conartiCopyTimer?: unknown },
>(
	symbolName: string,
	resetTarget: (target: TTarget) => void,
): CopyFeedbackTimerRegistry<TTarget> {
	const key = Symbol.for(symbolName);
	const getSet = (): Set<CopyFeedbackTimerEntry<TTarget>> =>
		getGlobalSlot(key, () => new Set<CopyFeedbackTimerEntry<TTarget>>());

	return {
		arm(target, onExpire, delayMs = 1300) {
			const timers = getSet();
			const prev = target.__conartiCopyTimer as CopyFeedbackTimerEntry<TTarget> | undefined;
			if (prev) {
				clearTimeout(prev.timer);
				timers.delete(prev);
			}
			const entry: CopyFeedbackTimerEntry<TTarget> = {
				target,
				timer: setTimeout(() => {
					timers.delete(entry);
					if (target.__conartiCopyTimer === entry) {
						target.__conartiCopyTimer = undefined;
					}
					onExpire(target);
				}, delayMs),
			};
			entry.timer.unref?.();
			target.__conartiCopyTimer = entry;
			timers.add(entry);
		},
		clearAll() {
			const timers = getSet();
			for (const entry of timers) {
				clearTimeout(entry.timer);
				if (entry.target) {
					resetTarget(entry.target);
					entry.target.__conartiCopyTimer = undefined;
				}
			}
			timers.clear();
		},
	};
}

interface HoverTracker {
	owner: unknown;
	clear?: () => void;
	claimedThisMove?: boolean;
}

const HOVER_KEY = Symbol.for("conarti.pi-ui.hover-tracker.v1");

function getHoverTracker(): HoverTracker {
	return getGlobalSlot<HoverTracker>(HOVER_KEY, () => ({ owner: null }));
}

export function claimHover(owner: unknown, onClear: () => void): void {
	const tracker = getHoverTracker();
	tracker.claimedThisMove = true;
	if (tracker.owner && tracker.owner !== owner) {
		tracker.clear?.();
	}
	tracker.owner = owner;
	tracker.clear = onClear;
}

export function clearHoverExcept(owner?: unknown): boolean {
	const tracker = getHoverTracker();
	if (!tracker.owner || tracker.owner === owner) return false;
	const clearFn = tracker.clear;
	tracker.owner = null;
	tracker.clear = undefined;
	clearFn?.();
	return true;
}

export function beginHoverMovePass(): void {
	getHoverTracker().claimedThisMove = false;
}

export function finishHoverMovePass(): boolean {
	const tracker = getHoverTracker();
	if (!tracker.claimedThisMove && tracker.owner) {
		return clearHoverExcept(undefined);
	}
	return false;
}
