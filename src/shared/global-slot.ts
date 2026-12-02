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

/**
 * Возвращает существующее значение процессного слота в `globalThis` без его создания.
 */
export function peekGlobalSlot<T>(key: symbol): T | undefined {
	const store = globalThis as Record<symbol, T | undefined>;
	return store[key];
}
