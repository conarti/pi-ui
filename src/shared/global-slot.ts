/**
 * Инициализирует и возвращает типизированный процессный слот в `globalThis` по `Symbol.for(...)`.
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
