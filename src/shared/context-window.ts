import { homedir } from "node:os";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadPiUiUserConfig } from "./pi-ui-config.ts";
import { readSessionBranchSnapshot, readSessionEntriesSnapshot } from "./turn-session.ts";

const CHARS_PER_TOKEN_ESTIMATE = 3.8;
const DEFAULT_CONTEXT_WINDOW = 200_000;
const MIN_EFFECTIVE_CONTEXT_WINDOW = 1_000;
const CONTEXT_SPEC_PATTERN = /^(\d+(?:\.\d+)?)\s*(%|k|m)?$/iu;

export interface ContextWindowUsageSummary {
	readonly usedTokens: number;
	readonly contextWindow: number;
	readonly rawContextWindow: number;
	readonly percent: number;
}

export interface ContextWindowSnapshot {
	readonly modelLabel: string;
	readonly sessionId: string;
	readonly sessionTitle: string;
	readonly workingDir: string;
	readonly totalTokens: number;
	readonly contextWindow: number;
	readonly rawContextWindow: number;
	readonly percent: number;
	readonly systemTokens: number;
	readonly messageTokens: number;
	readonly reasoningAndOverheadTokens: number;
	readonly freeTokens: number;
	readonly toolCount: number;
	readonly skillCount: number;
}

export interface EffectiveContextModelLike {
	readonly provider?: string;
	readonly id?: string;
	readonly effectiveContextWindow?: unknown;
}

interface RawCategoryTokenEstimate {
	readonly rawSys: number;
	readonly rawMsg: number;
	readonly rawOverhead: number;
	readonly rawTotal: number;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

export function formatTildeWorkspacePath(cwd: string): string {
	const home = homedir();
	if (home && (cwd === home || cwd.startsWith(`${home}/`) || cwd.startsWith(`${home}\\`))) {
		const rest = cwd.slice(home.length);
		return rest ? `~${rest}` : "~";
	}
	return cwd;
}

function stringifyMessageContent(content: unknown): string {
	return typeof content === "string" ? content : JSON.stringify(content ?? "");
}

function accumulateAssistantParts(
	parts: readonly unknown[],
	counts: { messageChars: number; overheadChars: number },
): void {
	for (const part of parts) {
		if (!isObjectRecord(part)) continue;
		if (part.type === "text" && typeof part.text === "string") {
			counts.messageChars += part.text.length;
		} else if (part.type === "thinking" && typeof part.thinking === "string") {
			counts.overheadChars += part.thinking.length;
		} else {
			counts.overheadChars += JSON.stringify(part).length;
		}
	}
}

function estimateRawCategoryTokens(
	systemPrompt: string,
	branch: readonly unknown[],
): RawCategoryTokenEstimate {
	const counts = { messageChars: 0, overheadChars: 0 };

	for (const entry of branch) {
		if (!isObjectRecord(entry) || entry.type !== "message" || !isObjectRecord(entry.message)) {
			continue;
		}
		const msg = entry.message;
		if (msg.role === "user") {
			counts.messageChars += stringifyMessageContent(msg.content).length;
		} else if (msg.role === "assistant" && Array.isArray(msg.content)) {
			accumulateAssistantParts(msg.content, counts);
		} else if (msg.role === "toolResult") {
			counts.overheadChars += stringifyMessageContent(msg.content).length;
		}
	}

	const rawSys = Math.round(systemPrompt.length / CHARS_PER_TOKEN_ESTIMATE);
	const rawMsg = Math.round(counts.messageChars / CHARS_PER_TOKEN_ESTIMATE);
	const rawOverhead = Math.round(counts.overheadChars / CHARS_PER_TOKEN_ESTIMATE);
	return {
		rawSys,
		rawMsg,
		rawOverhead,
		rawTotal: rawSys + rawMsg + rawOverhead,
	};
}

function clampEffectiveCeiling(tokens: number, rawContextWindow: number): number | undefined {
	if (!Number.isFinite(tokens)) return undefined;
	const minCeiling = Math.min(MIN_EFFECTIVE_CONTEXT_WINDOW, rawContextWindow);
	return Math.min(rawContextWindow, Math.max(minCeiling, tokens));
}

function parseContextWindowString(spec: string, rawContextWindow: number): number | undefined {
	const match = CONTEXT_SPEC_PATTERN.exec(spec.trim());
	if (!match) return undefined;
	const value = Number(match[1]);
	if (!Number.isFinite(value) || value <= 0) return undefined;
	const unit = match[2]?.toLowerCase();
	if (unit === "%") {
		if (value > 100) return undefined;
		return clampEffectiveCeiling(Math.round(rawContextWindow * (value / 100)), rawContextWindow);
	}
	const multiplier = unit === "k" ? 1_000 : unit === "m" ? 1_000_000 : 1;
	return clampEffectiveCeiling(Math.round(value * multiplier), rawContextWindow);
}

function readPositiveFiniteTokens(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0
		? Math.max(1, Math.round(value))
		: undefined;
}

function normalizeRawContextWindow(rawContextWindow: number): number {
	return Number.isFinite(rawContextWindow) && rawContextWindow >= 1
		? Math.round(rawContextWindow)
		: DEFAULT_CONTEXT_WINDOW;
}

/**
 * Parses a numeric token ceiling, K/M shorthand, or percentage string into a clamped effective context window.
 */
export function parseContextWindowSpec(
	spec: number | string | undefined,
	rawContextWindow: number,
): number | undefined {
	const safeRaw = normalizeRawContextWindow(rawContextWindow);
	if (typeof spec === "number") {
		return Number.isFinite(spec) && spec > 0
			? clampEffectiveCeiling(Math.round(spec), safeRaw)
			: undefined;
	}
	if (typeof spec === "string") {
		return parseContextWindowString(spec, safeRaw);
	}
	return undefined;
}

function matchesWildcardPattern(pattern: string, candidate: string): boolean {
	const p = pattern.toLowerCase();
	const s = candidate.toLowerCase();
	let pIdx = 0;
	let sIdx = 0;
	let starIdx = -1;
	let matchIdx = 0;

	while (sIdx < s.length) {
		if (pIdx < p.length && p[pIdx] === s[sIdx]) {
			pIdx += 1;
			sIdx += 1;
		} else if (pIdx < p.length && p[pIdx] === "*") {
			/* Collapse consecutive wildcards so each star transition does constant work. */
			while (pIdx < p.length && p[pIdx] === "*") {
				pIdx += 1;
			}
			starIdx = pIdx - 1;
			matchIdx = sIdx;
		} else if (starIdx !== -1) {
			pIdx = starIdx + 1;
			matchIdx += 1;
			sIdx = matchIdx;
		} else {
			return false;
		}
	}

	while (pIdx < p.length && p[pIdx] === "*") {
		pIdx += 1;
	}
	return pIdx === p.length;
}

function findExactOverride(
	entries: ReadonlyArray<readonly [string, number | string]>,
	target: string,
	requireSlash: boolean,
	rawContextWindow: number,
): number | undefined {
	const lowerTarget = target.toLowerCase();
	for (const [key, value] of entries) {
		if (key.includes("*")) continue;
		if (key.includes("/") !== requireSlash) continue;
		if (key.toLowerCase() !== lowerTarget) continue;
		const parsed = parseContextWindowSpec(value, rawContextWindow);
		if (parsed !== undefined) return parsed;
	}
	return undefined;
}

function findWildcardOverride(
	entries: ReadonlyArray<readonly [string, number | string]>,
	target: string,
	requireSlash: boolean,
	rawContextWindow: number,
): number | undefined {
	const matched = entries.filter(
		([key]) =>
			key.includes("*") &&
			key.includes("/") === requireSlash &&
			matchesWildcardPattern(key, target),
	);
	matched.sort((a, b) => b[0].replaceAll("*", "").length - a[0].replaceAll("*", "").length);
	for (const [, value] of matched) {
		const parsed = parseContextWindowSpec(value, rawContextWindow);
		if (parsed !== undefined) return parsed;
	}
	return undefined;
}

function resolveOverrideCeiling(
	provider: string,
	modelId: string,
	rawContextWindow: number,
	overrides: Readonly<Record<string, number | string>>,
): number | undefined {
	const entries = Object.entries(overrides)
		.map(([rawKey, val]) => [rawKey.trim(), val] as const)
		.filter(([key]) => key.length > 0);
	if (entries.length === 0) return undefined;

	const fullId = provider && modelId ? `${provider}/${modelId}` : "";
	if (fullId) {
		const exactFull = findExactOverride(entries, fullId, true, rawContextWindow);
		if (exactFull !== undefined) return exactFull;
	}
	if (modelId) {
		const exactModel = findExactOverride(entries, modelId, false, rawContextWindow);
		if (exactModel !== undefined) return exactModel;
	}
	if (fullId) {
		const globFull = findWildcardOverride(entries, fullId, true, rawContextWindow);
		if (globFull !== undefined) return globFull;
	}
	if (modelId) {
		return findWildcardOverride(entries, modelId, false, rawContextWindow);
	}
	return undefined;
}

/**
 * Resolves the effective display context ceiling from user overrides, optional model metadata, or the raw window.
 */
export function resolveEffectiveContextWindow(
	model: EffectiveContextModelLike | undefined,
	rawContextWindow: number,
	overrides: Readonly<Record<string, number | string>> = loadPiUiUserConfig()
		.contextWindowOverrides,
): number {
	const safeRaw = normalizeRawContextWindow(rawContextWindow);
	const provider = typeof model?.provider === "string" ? model.provider.trim() : "";
	const modelId = typeof model?.id === "string" ? model.id.trim() : "";

	const overrideCeiling = resolveOverrideCeiling(provider, modelId, safeRaw, overrides);
	if (overrideCeiling !== undefined) return overrideCeiling;

	const metaField = (model as Record<string, unknown> | undefined)?.effectiveContextWindow;
	if (typeof metaField === "number" || typeof metaField === "string") {
		const parsedMeta = parseContextWindowSpec(metaField, safeRaw);
		if (parsedMeta !== undefined) return parsedMeta;
	}
	return safeRaw;
}

function resolveContextWindowHeaderInputs(ctx: ExtensionContext): {
	readonly contextWindow: number;
	readonly rawContextWindow: number;
	readonly reportedTokens: number | undefined;
	readonly reportedPercent: number | undefined;
} {
	const usage = ctx.getContextUsage?.();
	const usageContextWindow = readPositiveFiniteTokens(usage?.contextWindow);
	const rawContextWindow =
		usageContextWindow ??
		readPositiveFiniteTokens(ctx.model?.contextWindow) ??
		DEFAULT_CONTEXT_WINDOW;
	const contextWindow = resolveEffectiveContextWindow(ctx.model, rawContextWindow);
	const reportedTokens = readPositiveFiniteTokens(usage?.tokens);
	/* Trust host usage.percent only when usage.contextWindow itself is valid and matches the effective ceiling. */
	const reportedPercent =
		usageContextWindow !== undefined &&
		contextWindow === usageContextWindow &&
		reportedTokens !== undefined &&
		typeof usage?.percent === "number" &&
		Number.isFinite(usage.percent)
			? Math.max(0, Math.min(100, usage.percent))
			: undefined;
	return { contextWindow, rawContextWindow, reportedTokens, reportedPercent };
}

function resolvePercent(
	usedTokens: number,
	contextWindow: number,
	reportedPercent: number | undefined,
): number {
	if (reportedPercent !== undefined) return reportedPercent;
	return Math.min(100, (usedTokens / contextWindow) * 100);
}

/**
 * Computes active context-window usage for the session header using the same rules as `Context Inspector`
 * (with an O(1) fast path when the host already reports `usage.tokens > 0`).
 */
export function measureContextWindowUsage(ctx: ExtensionContext): ContextWindowUsageSummary {
	const { contextWindow, rawContextWindow, reportedTokens, reportedPercent } =
		resolveContextWindowHeaderInputs(ctx);
	if (reportedTokens !== undefined) {
		return {
			usedTokens: reportedTokens,
			contextWindow,
			rawContextWindow,
			percent: resolvePercent(reportedTokens, contextWindow, reportedPercent),
		};
	}
	const sysPrompt = ctx.getSystemPrompt?.() ?? "";
	const sm = ctx.sessionManager;
	const entries =
		typeof sm?.getBranch === "function"
			? readSessionBranchSnapshot(sm)
			: readSessionEntriesSnapshot(sm);
	const { rawTotal } = estimateRawCategoryTokens(sysPrompt, entries);
	return {
		usedTokens: rawTotal,
		contextWindow,
		rawContextWindow,
		percent: resolvePercent(rawTotal, contextWindow, undefined),
	};
}

function readSessionId(sessionManager: unknown): string {
	if (isObjectRecord(sessionManager) && typeof sessionManager.getSessionId === "function") {
		const id: unknown = sessionManager.getSessionId();
		if (typeof id === "string" && id.length > 0) return id;
	}
	return "local-session";
}

/**
 * Builds the full context-window breakdown and session metadata snapshot for `Context Inspector`.
 */
export function buildContextWindowSnapshot(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	branch: readonly unknown[],
): ContextWindowSnapshot {
	const { contextWindow, rawContextWindow, reportedTokens, reportedPercent } =
		resolveContextWindowHeaderInputs(ctx);
	const sysPrompt = ctx.getSystemPrompt?.() ?? "";
	const { rawSys, rawOverhead, rawTotal } = estimateRawCategoryTokens(sysPrompt, branch);
	const rawSum = Math.max(1, rawTotal);

	const totalTokens = reportedTokens ?? rawTotal;
	const scale = totalTokens > 0 ? totalTokens / rawSum : 1;
	const systemTokens = Math.min(totalTokens, Math.round(rawSys * scale));
	const reasoningAndOverheadTokens = Math.min(
		Math.max(0, totalTokens - systemTokens),
		Math.round(rawOverhead * scale),
	);
	const messageTokens = Math.max(0, totalTokens - systemTokens - reasoningAndOverheadTokens);
	const freeTokens = Math.max(0, contextWindow - totalTokens);
	const percent = resolvePercent(totalTokens, contextWindow, reportedPercent);

	const allTools = typeof pi.getAllTools === "function" ? pi.getAllTools() : [];
	const skillMatches = sysPrompt.match(/<skill\b/gu);

	return {
		totalTokens,
		contextWindow,
		rawContextWindow,
		percent,
		systemTokens,
		messageTokens,
		reasoningAndOverheadTokens,
		freeTokens,
		toolCount: allTools.length,
		skillCount: skillMatches ? skillMatches.length : 0,
		modelLabel: ctx.model ? `${ctx.model.name || ctx.model.id}` : "unknown",
		sessionId: readSessionId(ctx.sessionManager),
		sessionTitle: ctx.sessionManager.getSessionName?.()?.trim() || formatTildeWorkspacePath(ctx.cwd),
		workingDir: ctx.cwd,
	};
}
