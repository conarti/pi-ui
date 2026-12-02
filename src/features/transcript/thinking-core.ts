import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { fgRgb } from "../../shared/ansi.ts";
import { t } from "../../shared/i18n.ts";

const THINKING_TIMINGS_KEY = Symbol.for("conarti.pi-ui.thinking-timings.v1");
const GLOBAL_THINKING_EXPAND_KEY = Symbol.for("conarti.pi-ui.thinking-expand-all.v1");
const THINKING_DISPLAY_PROVIDER_KEY = Symbol.for("conarti.pi-ui.thinking-display-provider.v1");
const MAX_TRACKED_THINKING_RUNS = 2000;

export const THINKING_DURATION_ENTRY = "pi-ui-thinking-duration";
export const STREAMING_THINKING_PAGE_LINES = 6;
export const STREAMING_THINKING_PAGE_STEP = 3;

export interface ThinkingDisplayProvider {
	transformStreaming?(rawThinking: string, blockKey: string): string;
	transformCompleted?(rawThinking: string, blockKey: string): string;
}

export interface ThinkingWindowState {
	readonly totalLines: number;
	readonly scrollFromBottom: number;
}

export interface ThinkingWindowSlice {
	readonly startIndex: number;
	readonly endIndex: number;
	readonly hiddenAbove: number;
	readonly scrollFromBottom: number;
	readonly isPaused: boolean;
}

export interface ThinkingInteractionSlot {
	hovered: boolean;
	scrollFromBottom: number;
	lastLineCount: number;
}

export interface ThinkingRunTiming {
	startedAt: number;
	endedAt?: number;
	signature: string;
	closedByEvent?: boolean;
}

export interface ParsedThinkingRun {
	readonly runIndex: number;
	readonly startIdx: number;
	readonly endIdx: number;
	readonly joinedText: string;
	readonly signature: string;
	readonly hasVisibleParts: boolean;
	readonly allRedacted: boolean;
	readonly hasSubsequentContent: boolean;
}

interface SharedThinkingTimingStore {
	byRunKey: Map<string, ThinkingRunTiming>;
	restoredByRunKey: Map<string, ThinkingRunTiming>;
	messageStartedAt: Map<number, number>;
	activeTurnStartedAt?: number;
}

export interface GlobalThinkingExpandState {
	expandAll: boolean;
	lastHostHide?: boolean;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function getThinkingProviderSlot(): { provider?: ThinkingDisplayProvider } {
	const g = globalThis as Record<symbol, { provider?: ThinkingDisplayProvider } | undefined>;
	return (g[THINKING_DISPLAY_PROVIDER_KEY] ??= {});
}

export function registerThinkingDisplayProvider(
	provider: ThinkingDisplayProvider | undefined,
): void {
	getThinkingProviderSlot().provider = provider;
}

export function resolveThinkingDisplayText(
	rawThinking: string,
	blockKey: string,
	isStreaming: boolean,
): string {
	const provider = getThinkingProviderSlot().provider;
	if (!provider) return rawThinking;
	try {
		const transformed = isStreaming
			? provider.transformStreaming?.(rawThinking, blockKey)
			: provider.transformCompleted?.(rawThinking, blockKey);
		return typeof transformed === "string" ? transformed : rawThinking;
	} catch {
		return rawThinking;
	}
}

export function computeThinkingWindow(
	totalLines: number,
	scrollFromBottom: number,
	pageSize = STREAMING_THINKING_PAGE_LINES,
	stepSize = STREAMING_THINKING_PAGE_STEP,
): ThinkingWindowSlice {
	const safeTotal = Math.max(0, Math.floor(totalLines));
	const safePage = Math.max(1, Math.floor(pageSize));
	const safeStep = Math.max(1, Math.floor(stepSize));
	if (safeTotal <= safePage) {
		return {
			startIndex: 0,
			endIndex: safeTotal,
			hiddenAbove: 0,
			scrollFromBottom: 0,
			isPaused: false,
		};
	}

	const maxBack = safeTotal - safePage;
	const clampedBack = Math.max(0, Math.min(Math.floor(scrollFromBottom || 0), maxBack));
	if (clampedBack > 0) {
		const endIndex = safeTotal - clampedBack;
		const startIndex = Math.max(0, endIndex - safePage);
		return {
			startIndex,
			endIndex,
			hiddenAbove: startIndex,
			scrollFromBottom: clampedBack,
			isPaused: true,
		};
	}

	const steps = Math.ceil((safeTotal - safePage) / safeStep);
	const startIndex = Math.min(safeTotal - 1, steps * safeStep);
	return {
		startIndex,
		endIndex: safeTotal,
		hiddenAbove: startIndex,
		scrollFromBottom: 0,
		isPaused: false,
	};
}

export function advancePausedThinkingScroll(
	slot: ThinkingInteractionSlot,
	totalNonEmptyLines: number,
): void {
	if (slot.scrollFromBottom > 0 && slot.lastLineCount > 0 && totalNonEmptyLines > slot.lastLineCount) {
		slot.scrollFromBottom += totalNonEmptyLines - slot.lastLineCount;
	}
	slot.lastLineCount = totalNonEmptyLines;
}

export function reduceThinkingWheelScroll(
	state: ThinkingWindowState,
	wheelDelta: number,
	pageSize = STREAMING_THINKING_PAGE_LINES,
): number {
	const maxBack = Math.max(0, Math.floor(state.totalLines) - Math.max(1, Math.floor(pageSize)));
	const current = Math.max(0, Math.min(maxBack, Math.floor(state.scrollFromBottom || 0)));
	if (!Number.isFinite(wheelDelta) || wheelDelta === 0 || maxBack === 0) {
		return current;
	}
	const step = Math.max(1, Math.abs(Math.round(wheelDelta)));
	/* Колесо вверх (wheelDelta < 0) прокручивает к более ранним строкам; вниз — возвращает к живому хвосту (0) */
	return wheelDelta < 0 ? Math.min(maxBack, current + step) : Math.max(0, current - step);
}

export function formatThinkingDuration(durationMs: number | undefined): string | undefined {
	if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs < 0) {
		return undefined;
	}
	const totalSeconds = Math.max(1, Math.round(durationMs / 1000));
	if (totalSeconds < 60) return `${totalSeconds}s`;
	if (totalSeconds < 3600) {
		const minutes = Math.floor(totalSeconds / 60);
		const rem = totalSeconds % 60;
		return rem > 0 ? `${minutes}m ${rem}s` : `${minutes}m`;
	}
	const hours = Math.floor(totalSeconds / 3600);
	const minutes = Math.floor((totalSeconds % 3600) / 60);
	const rem = totalSeconds % 60;
	if (rem > 0) return `${hours}h ${minutes}m ${rem}s`;
	return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
}

export function formatThoughtLabel(durationMs: number | undefined): string {
	return t("thinking.thoughtFor", {
		duration: formatThinkingDuration(durationMs) ?? t("thinking.unknownDuration"),
	});
}

function styleInlineCodeProse(
	line: string,
	bodyColor: (s: string) => string,
	codeColor: (s: string) => string,
): string {
	if (!line.includes("`")) return bodyColor(line);
	const parts = line.split(/`([^`\n]+)`/gu);
	let out = "";
	for (let i = 0; i < parts.length; i += 1) {
		const chunk = parts[i] ?? "";
		if (!chunk) continue;
		out += i % 2 === 1 ? codeColor(chunk) : bodyColor(chunk);
	}
	return out;
}

/**
 * Форматирует текст `Thinking` как спокойную прозу без кодовых ограждений ```/~~~
 * с мягкой подсветкой встроенного `` `code` `` и переносом по ширине.
 */
export function formatThinkingProseLines(
	sourceText: string,
	maxWidth: number,
	light: boolean,
): string[] {
	const safeWidth = Math.max(4, Math.floor(maxWidth));
	const bodyColor = (s: string) => (light ? fgRgb(100, 116, 139, s) : fgRgb(116, 130, 152, s));
	const codeColor = (s: string) => (light ? fgRgb(44, 104, 178, s) : fgRgb(132, 168, 206, s));

	const rawLines = sourceText
		.replace(/\r\n?/gu, "\n")
		.split("\n")
		.filter((line) => !/^\s*(?:`{3,}|~{3,})[^\s`~]*\s*$/u.test(line))
		.map((line) =>
			line
				.replace(/^\s*#{1,6}\s+/u, "")
				.replace(/^\s*[-*+]\s+/u, "· ")
				.replace(/\*\*([^*\n]+)\*\*/gu, "$1")
				.trimEnd(),
		);

	const wrapped: string[] = [];
	for (const rawLine of rawLines) {
		if (!rawLine.trim()) {
			if (wrapped.length > 0 && wrapped[wrapped.length - 1] !== "") wrapped.push("");
			continue;
		}
		const styled = styleInlineCodeProse(rawLine, bodyColor, codeColor);
		for (const item of wrapTextWithAnsi(styled, safeWidth)) {
			wrapped.push(item.replace(/ +$/u, ""));
		}
	}
	while (wrapped.length > 0 && wrapped[wrapped.length - 1] === "") {
		wrapped.pop();
	}
	return wrapped;
}

function getSharedThinkingTimingStore(): SharedThinkingTimingStore {
	const g = globalThis as Record<symbol, SharedThinkingTimingStore | undefined>;
	return (g[THINKING_TIMINGS_KEY] ??= {
		byRunKey: new Map(),
		restoredByRunKey: new Map(),
		messageStartedAt: new Map(),
	});
}

export function getGlobalThinkingExpandState(): GlobalThinkingExpandState {
	const g = globalThis as Record<symbol, GlobalThinkingExpandState | undefined>;
	return (g[GLOBAL_THINKING_EXPAND_KEY] ??= { expandAll: false });
}

export function resetGlobalThinkingExpandState(): void {
	const slot = getGlobalThinkingExpandState();
	slot.expandAll = false;
	slot.lastHostHide = undefined;
}

export function noteThinkingTurnStart(now = Date.now()): void {
	getSharedThinkingTimingStore().activeTurnStartedAt = now;
}

export function clearRecordedThinkingTimings(): void {
	const store = getSharedThinkingTimingStore();
	store.byRunKey.clear();
	store.restoredByRunKey.clear();
	store.messageStartedAt.clear();
	store.activeTurnStartedAt = undefined;
}

export function getMeasuredThinkingDurations(message: {
	timestamp: number;
	content: readonly unknown[];
}): { timestamp: number; runs: Record<number, number> } | undefined {
	const { byRunKey } = getSharedThinkingTimingStore();
	const runs: Record<number, number> = {};
	for (let index = 0; index < message.content.length; index += 1) {
		const timing = byRunKey.get(`${message.timestamp}:${index}`);
		if (timing?.endedAt !== undefined) {
			runs[index] = Math.max(0, timing.endedAt - timing.startedAt);
		}
	}
	return Object.keys(runs).length > 0 ? { timestamp: message.timestamp, runs } : undefined;
}

function recordRestoredRunDuration(
	restored: Map<string, ThinkingRunTiming>,
	timestamp: number,
	index: string,
	duration: unknown,
): void {
	if (!/^\d+$/u.test(index) || typeof duration !== "number" || !Number.isFinite(duration) || duration < 0) {
		return;
	}
	restored.set(`${timestamp}:${index}`, {
		startedAt: 0,
		endedAt: duration,
		signature: "",
		closedByEvent: true,
	});
}

export function restoreThinkingDurations(entries: readonly SessionEntry[]): void {
	const { restoredByRunKey } = getSharedThinkingTimingStore();
	for (const entry of entries) {
		if (entry.type !== "custom" || entry.customType !== THINKING_DURATION_ENTRY) continue;
		const data = entry.data;
		if (!isObjectRecord(data)) continue;
		const ts = data.timestamp;
		if (typeof ts !== "number" || !Number.isFinite(ts) || !isObjectRecord(data.runs)) continue;
		for (const [index, duration] of Object.entries(data.runs)) {
			recordRestoredRunDuration(restoredByRunKey, ts, index, duration);
		}
	}
}

export function makeThinkingRunKey(
	messageTimestamp: number | undefined,
	runIndex: number,
): string | undefined {
	if (typeof messageTimestamp !== "number" || !Number.isFinite(messageTimestamp)) {
		return undefined;
	}
	return `${messageTimestamp}:${runIndex}`;
}

function rememberSharedTiming(key: string | undefined, timing: ThinkingRunTiming): void {
	if (!key) return;
	const { byRunKey } = getSharedThinkingTimingStore();
	byRunKey.set(key, timing);
	if (byRunKey.size > MAX_TRACKED_THINKING_RUNS) {
		const oldest = byRunKey.keys().next().value;
		if (oldest !== undefined) byRunKey.delete(oldest);
	}
}

function rememberMessageStart(ts: number | undefined, now: number): void {
	if (typeof ts !== "number" || !Number.isFinite(ts)) return;
	const { messageStartedAt } = getSharedThinkingTimingStore();
	if (!messageStartedAt.has(ts)) {
		messageStartedAt.set(ts, now);
		if (messageStartedAt.size > MAX_TRACKED_THINKING_RUNS) {
			const oldest = messageStartedAt.keys().next().value;
			if (oldest !== undefined) messageStartedAt.delete(oldest);
		}
	}
}

function lookupSharedTiming(
	key: string | undefined,
	sig: string,
	isStreaming: boolean,
): ThinkingRunTiming | undefined {
	if (!key) return undefined;
	const { byRunKey, restoredByRunKey } = getSharedThinkingTimingStore();
	const existing = byRunKey.get(key) ?? (!isStreaming ? restoredByRunKey.get(key) : undefined);
	if (!existing) return undefined;
	if (!existing.signature || !sig) return existing;
	if (
		existing.signature === sig ||
		sig.startsWith(existing.signature) ||
		(isStreaming && existing.signature.startsWith(sig))
	) {
		return existing;
	}
	return undefined;
}

function hasContentAfterThinkingRun(contents: readonly unknown[], endIdx: number): boolean {
	for (let k = endIdx; k < contents.length; k += 1) {
		const item = contents[k];
		if (isObjectRecord(item) && (item.type === "text" || item.type === "toolCall")) {
			return true;
		}
	}
	return false;
}

function parseSingleThinkingRun(
	contents: readonly unknown[],
	startIdx: number,
	runIndex: number,
): ParsedThinkingRun {
	const thinkingParts: string[] = [];
	let allRedacted = true;
	let endIdx = startIdx;
	for (; endIdx < contents.length; endIdx += 1) {
		const tc = contents[endIdx];
		if (!isObjectRecord(tc) || tc.type !== "thinking") break;
		if (tc.redacted !== true) allRedacted = false;
		const trimmed = String(tc.thinking ?? "").trim();
		if (trimmed) thinkingParts.push(trimmed);
	}
	const joinedText = thinkingParts.join("\n\n");
	return {
		runIndex,
		startIdx,
		endIdx,
		joinedText,
		signature: joinedText.slice(0, 160),
		hasVisibleParts: thinkingParts.length > 0,
		allRedacted,
		hasSubsequentContent: hasContentAfterThinkingRun(contents, endIdx),
	};
}

export function extractAssistantThinkingRuns(
	contents: readonly unknown[],
): ParsedThinkingRun[] {
	const runs: ParsedThinkingRun[] = [];
	let runIndex = 0;
	for (let i = 0; i < contents.length; i += 1) {
		const item = contents[i];
		if (!isObjectRecord(item) || item.type !== "thinking") continue;
		const parsed = parseSingleThinkingRun(contents, i, runIndex);
		runIndex += 1;
		i = parsed.endIdx - 1;
		runs.push(parsed);
	}
	return runs;
}

function didStreamEventCloseRun(
	assistantEvent: unknown,
	startIdx: number,
	endIdx: number,
): boolean {
	if (!isObjectRecord(assistantEvent) || typeof assistantEvent.contentIndex !== "number") {
		return false;
	}
	const idx = assistantEvent.contentIndex;
	if (assistantEvent.type === "thinking_end") {
		return idx >= startIdx && idx < endIdx && idx === endIdx - 1;
	}
	if (assistantEvent.type === "text_start" || assistantEvent.type === "toolcall_start") {
		return idx >= endIdx;
	}
	return false;
}

function recordActiveThinkingTiming(
	run: ParsedThinkingRun,
	runKey: string | undefined,
	existing: ThinkingRunTiming | undefined,
	now: number,
): void {
	if (run.allRedacted && !run.hasVisibleParts) return;
	const timing = existing ?? { startedAt: now, signature: run.signature };
	if (existing && run.signature) timing.signature = run.signature;
	rememberSharedTiming(runKey, timing);
}

function recordCompletedThinkingTiming(
	run: ParsedThinkingRun,
	runKey: string | undefined,
	existing: ThinkingRunTiming | undefined,
	messageTs: number | undefined,
	now: number,
): void {
	let timing = existing;
	if (!timing && !(run.allRedacted && !run.hasVisibleParts)) {
		/* Буферизованные/нестримящие провайдеры могут отдать thinking только в message_end */
		const store = getSharedThinkingTimingStore();
		const fallbackStart =
			(messageTs !== undefined ? store.messageStartedAt.get(messageTs) : undefined) ??
			store.activeTurnStartedAt ??
			now;
		timing = { startedAt: fallbackStart, endedAt: now, signature: run.signature };
	}
	if (!timing) return;
	timing.endedAt ??= now;
	if (run.signature) timing.signature = run.signature;
	rememberSharedTiming(runKey, timing);
}

function observeSingleThinkingRun(params: {
	readonly run: ParsedThinkingRun;
	readonly messageTs: number | undefined;
	readonly isStreaming: boolean;
	readonly assistantEvent: unknown;
	readonly now: number;
}): void {
	const { run, messageTs, isStreaming, assistantEvent, now } = params;
	const runKey = makeThinkingRunKey(messageTs, run.runIndex);
	const timing = lookupSharedTiming(runKey, run.signature, isStreaming);
	const endedViaEvent = didStreamEventCloseRun(assistantEvent, run.startIdx, run.endIdx);

	if (endedViaEvent && timing) {
		timing.closedByEvent = true;
		timing.endedAt ??= now;
	}

	const activelyThinkingNow = Boolean(
		isStreaming && !run.hasSubsequentContent && !endedViaEvent && !timing?.closedByEvent,
	);
	if (activelyThinkingNow) {
		recordActiveThinkingTiming(run, runKey, timing, now);
	} else {
		recordCompletedThinkingTiming(run, runKey, timing, messageTs, now);
	}
}

export function observeAssistantThinkingMessage(
	message: unknown,
	isStreaming: boolean,
	assistantEvent?: unknown,
): void {
	if (!isObjectRecord(message) || message.role !== "assistant" || !Array.isArray(message.content)) {
		return;
	}
	const now = Date.now();
	const messageTs = typeof message.timestamp === "number" ? message.timestamp : undefined;
	if (isStreaming) rememberMessageStart(messageTs, now);

	for (const run of extractAssistantThinkingRuns(message.content)) {
		observeSingleThinkingRun({ run, messageTs, isStreaming, assistantEvent, now });
	}
}

export function resolveComponentThinkingTiming(params: {
	readonly run: ParsedThinkingRun;
	readonly messageTs: number | undefined;
	readonly isStreaming: boolean;
	readonly fallbackTimings: Map<number, ThinkingRunTiming>;
}): {
	readonly runKey: string;
	readonly timing?: ThinkingRunTiming;
	readonly activelyThinkingNow: boolean;
	readonly durationMs?: number;
} {
	const { run, messageTs, isStreaming, fallbackTimings } = params;
	const sharedKey = makeThinkingRunKey(messageTs, run.runIndex);
	let timing =
		fallbackTimings.get(run.runIndex) ?? lookupSharedTiming(sharedKey, run.signature, isStreaming);
	const activelyThinkingNow = Boolean(
		isStreaming && !run.hasSubsequentContent && !timing?.closedByEvent,
	);

	if (activelyThinkingNow) {
		if (!(run.allRedacted && !run.hasVisibleParts)) {
			if (!timing) {
				timing = { startedAt: Date.now(), signature: run.signature };
			} else if (run.signature) {
				timing.signature = run.signature;
			}
			fallbackTimings.set(run.runIndex, timing);
			rememberSharedTiming(sharedKey, timing);
		}
	} else if (timing) {
		timing.endedAt ??= Date.now();
		if (run.signature) timing.signature = run.signature;
		fallbackTimings.set(run.runIndex, timing);
		rememberSharedTiming(sharedKey, timing);
	}

	const durationMs =
		timing && timing.endedAt !== undefined
			? Math.max(0, timing.endedAt - timing.startedAt)
			: undefined;

	return {
		runKey: sharedKey ?? String(run.runIndex),
		timing,
		activelyThinkingNow,
		durationMs,
	};
}

export function shouldRenderThinkingRun(params: {
	readonly run: ParsedThinkingRun;
	readonly activelyThinkingNow: boolean;
	readonly isExpanded: boolean;
	readonly hideThinkingBlock: boolean;
	readonly hasOverride: boolean;
	readonly hiddenLabel: string;
}): boolean {
	const { run, activelyThinkingNow, isExpanded, hideThinkingBlock, hasOverride, hiddenLabel } =
		params;
	if (!run.hasVisibleParts) {
		if (!activelyThinkingNow || run.allRedacted) return false;
		if (hideThinkingBlock && !hasOverride && !isExpanded) return false;
	}
	if (hideThinkingBlock && !hasOverride && !activelyThinkingNow && !isExpanded) {
		if (!hiddenLabel.trim()) return false;
	}
	return true;
}
