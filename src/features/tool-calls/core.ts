/** Pure timing and text helpers for compact tool rendering. */

export type RowStatus = "pending" | "running" | "success" | "error";

export const TOOL_DIAMOND = "✦";

export function indicatorGlyph(_status: RowStatus, _frame = 0): string {
	return TOOL_DIAMOND;
}

export function normalizeLineEndings(value: string): string {
	return value.replace(/\r\n?|\n/g, "\n");
}

export function classifyCallStatus(isError: boolean, executionStarted: boolean, completed: boolean): RowStatus {
	if (isError) return "error";
	if (completed) return "success";
	return executionStarted ? "running" : "pending";
}

export function evictSettledOrOldest<K, V>(
	entries: Map<K, V>,
	maxEntries: number,
	isSettled: (value: V) => boolean,
): void {
	if (entries.size <= maxEntries) return;
	for (const [key, value] of entries) {
		if (isSettled(value)) {
			entries.delete(key);
			return;
		}
	}
	const oldest = entries.keys().next().value;
	if (oldest !== undefined) entries.delete(oldest);
}
