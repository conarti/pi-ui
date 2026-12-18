import { homedir } from "node:os";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readSessionBranchSnapshot, readSessionEntriesSnapshot } from "./turn-session.ts";

const CHARS_PER_TOKEN_ESTIMATE = 3.8;
const DEFAULT_CONTEXT_WINDOW = 200_000;

export interface ContextWindowUsageSummary {
	readonly usedTokens: number;
	readonly contextWindow: number;
	readonly percent: number;
}

export interface ContextWindowSnapshot {
	readonly modelLabel: string;
	readonly sessionId: string;
	readonly sessionTitle: string;
	readonly workingDir: string;
	readonly totalTokens: number;
	readonly contextWindow: number;
	readonly percent: number;
	readonly systemTokens: number;
	readonly messageTokens: number;
	readonly reasoningAndOverheadTokens: number;
	readonly freeTokens: number;
	readonly toolCount: number;
	readonly skillCount: number;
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

function resolveContextWindowHeaderInputs(ctx: ExtensionContext): {
	readonly contextWindow: number;
	readonly reportedTokens: number | undefined;
	readonly reportedPercent: number | undefined;
} {
	const usage = ctx.getContextUsage?.();
	const contextWindow = Math.max(
		1,
		usage?.contextWindow ?? ctx.model?.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
	);
	const reportedTokens =
		typeof usage?.tokens === "number" && Number.isFinite(usage.tokens) && usage.tokens > 0
			? Math.round(usage.tokens)
			: undefined;
	const reportedPercent =
		reportedTokens !== undefined &&
		typeof usage?.percent === "number" &&
		Number.isFinite(usage.percent)
			? Math.max(0, Math.min(100, usage.percent))
			: undefined;
	return { contextWindow, reportedTokens, reportedPercent };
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
 * Вычисляет активное заполнение контекстного окна для шапки сессии по тем же правилам,
 * что и `Context Inspector` (с быстрым путём O(1), когда хост уже сообщил `usage.tokens > 0`).
 */
export function measureContextWindowUsage(ctx: ExtensionContext): ContextWindowUsageSummary {
	const { contextWindow, reportedTokens, reportedPercent } = resolveContextWindowHeaderInputs(ctx);
	if (reportedTokens !== undefined) {
		return {
			usedTokens: reportedTokens,
			contextWindow,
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
 * Строит полный снимок контекстного окна и метаданных сессии для `Context Inspector`.
 */
export function buildContextWindowSnapshot(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	branch: readonly unknown[],
): ContextWindowSnapshot {
	const { contextWindow, reportedTokens, reportedPercent } = resolveContextWindowHeaderInputs(ctx);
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
