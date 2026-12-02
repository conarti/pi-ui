/**
 * Initializes and returns a typed process-wide slot on `globalThis` keyed by `Symbol.for(...)`.
 */
export function getGlobalSlot<T>(key: symbol, create: () => T): T {
	const store = globalThis as Record<symbol, T | undefined>;
	let existing = store[key];
	if (existing === undefined) {
		existing = create();
		store[key] = existing;
	}
	return existing;
}

/**
 * Returns the existing value of a process-wide slot on `globalThis` without creating it.
 */
export function peekGlobalSlot<T>(key: symbol): T | undefined {
	const store = globalThis as Record<symbol, T | undefined>;
	return store[key];
}
