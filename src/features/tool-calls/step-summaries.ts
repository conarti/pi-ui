import { homedir } from "node:os";
import { basename, isAbsolute, relative } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { formatTildeWorkspacePath } from "../../shared/context-window.ts";
import { t } from "../../shared/i18n.ts";
import { hookMethod } from "../../shared/runtime-hooks.ts";
import {
	readSessionBranchSnapshot,
	readSessionEntriesSnapshot,
} from "../../shared/turn-session.ts";
import { normalizeLineEndings, type RowStatus } from "./core.ts";
import type { ToolArgs } from "./types.ts";

type TranslationKey = Parameters<typeof t>[0];

export const AGY_TOOL_SUMMARIES_ENTRY_TYPE = "pi-agy-tool-summaries";

interface CachedSummaryIndex {
	scannedCount: number;
	scannedLength: number;
	byCallId: Map<string, string>;
}

export interface SessionSummarySource {
	getSessionId?: () => string;
	getEntryCount?: () => number;
	getEntries?: () => readonly unknown[];
	getBranch?: () => readonly unknown[];
}

const managerSummaryCache = new WeakMap<object, CachedSummaryIndex>();
const hostSummaryCache = new WeakMap<SessionManager, { sessionId: string; byCallId: Map<string, string> }>();
const arraySummaryCache = new WeakMap<readonly unknown[], CachedSummaryIndex>();
const liveSummaryOverrides = new WeakMap<object, { sessionId?: string; entries: Map<string, string> }>();
const MAX_LIVE_OVERRIDES = 1_000;

function liveEntries(source: SessionSummarySource | readonly unknown[]): Map<string, string> {
	const sessionId = (source as SessionSummarySource).getSessionId?.();
	const existing = liveSummaryOverrides.get(source);
	if (existing && existing.sessionId === sessionId) return existing.entries;
	const entries = new Map<string, string>();
	liveSummaryOverrides.set(source, { sessionId, entries });
	if (existing) managerSummaryCache.delete(source);
	return entries;
}

export function cleanStepSummaryText(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const cleaned = stripTerminalSequences(value).replace(/\s+/gu, " ").trim();
	return cleaned.length > 0 ? cleaned : undefined;
}

export function rememberLiveToolSummary(
	toolCallId: string,
	summary: string | undefined,
	source: SessionSummarySource | readonly unknown[],
): void {
	if (!toolCallId || !summary) return;
	const entries = liveEntries(source);
	if (entries.get(toolCallId) === summary) return;
	const cleaned = cleanStepSummaryText(summary);
	if (!cleaned) return;
	if (entries.get(toolCallId) === cleaned) return;
	entries.set(toolCallId, cleaned);
	if (entries.size > MAX_LIVE_OVERRIDES) {
		const oldest = entries.keys().next().value;
		if (oldest !== undefined) entries.delete(oldest);
	}
}

export function extractInlineToolSummary(args: unknown): string | undefined {
	if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;
	const rec = args as Record<string, unknown>;
	const direct =
		cleanStepSummaryText(rec.toolSummary) ??
		cleanStepSummaryText(rec.toolAction) ??
		cleanStepSummaryText(rec.summary);
	if (direct) return direct;
	if (rec.input && typeof rec.input === "object" && !Array.isArray(rec.input)) {
		const nested = rec.input as Record<string, unknown>;
		return cleanStepSummaryText(nested.toolSummary) ?? cleanStepSummaryText(nested.toolAction);
	}
	return undefined;
}

function indexSummaryData(data: unknown, target: Map<string, string>): void {
	if (!data || typeof data !== "object") return;
	const summaries = (data as { summaries?: unknown }).summaries;
	if (!summaries || typeof summaries !== "object" || Array.isArray(summaries)) return;
	for (const [callId, value] of Object.entries(summaries)) {
		const cleaned = cleanStepSummaryText(value);
		if (callId && cleaned) target.set(callId, cleaned);
	}
}

function scanEntriesIntoMap(
	entries: readonly unknown[],
	startIndex: number,
	target: Map<string, string>,
): void {
	for (let i = startIndex; i < entries.length; i++) {
		const raw = entries[i];
		if (!raw || typeof raw !== "object") continue;
		const entry = raw as { type?: unknown; customType?: unknown; data?: unknown };
		if (entry.type !== "custom" || entry.customType !== AGY_TOOL_SUMMARIES_ENTRY_TYPE) continue;
		indexSummaryData(entry.data, target);
	}
}

let hostHooksInstalled = false;

function getHostSummaryIndex(manager: SessionManager): Map<string, string> {
	if (!hostHooksInstalled) {
		hostHooksInstalled = true;
		hookMethod(
			SessionManager.prototype,
			"appendCustomEntry",
			"toolCalls.indexSummaryAppend",
			(self, args, original) => {
				const result = original.apply(self, args);
				const host = self as SessionManager;
				const cached = hostSummaryCache.get(host);
				if (args[0] === AGY_TOOL_SUMMARIES_ENTRY_TYPE && cached?.sessionId === host.getSessionId()) {
					indexSummaryData(args[1], cached.byCallId);
				}
				return result;
			},
		);
		hookMethod(SessionManager.prototype, "setSessionFile", "toolCalls.resetSummaryIndex", (self, args, original) => {
			hostSummaryCache.delete(self as SessionManager);
			return original.apply(self, args);
		});
	}
	const sessionId = manager.getSessionId();
	const cached = hostSummaryCache.get(manager);
	if (cached?.sessionId === sessionId) return cached.byCallId;
	const byCallId = new Map<string, string>();
	scanEntriesIntoMap(readSessionEntriesSnapshot(manager), 0, byCallId);
	hostSummaryCache.set(manager, { sessionId, byCallId });
	return byCallId;
}

function resolveArraySummary(
	entries: readonly unknown[],
	toolCallId: string,
	live: string | undefined,
): string | undefined {
	if (entries.length === 0) return live;
	let cached = arraySummaryCache.get(entries);
	if (!cached || cached.scannedLength > entries.length) {
		cached = { scannedCount: 0, scannedLength: 0, byCallId: new Map() };
		arraySummaryCache.set(entries, cached);
	}
	if (cached.scannedLength < entries.length) {
		scanEntriesIntoMap(entries, cached.scannedLength, cached.byCallId);
		cached.scannedLength = entries.length;
		cached.scannedCount = entries.length;
	}
	return cached.byCallId.get(toolCallId) ?? live;
}

function shouldResetManagerCache(
	cached: CachedSummaryIndex | undefined,
	entriesLength: number,
	count: number | undefined,
): boolean {
	if (!cached) return true;
	if (cached.scannedLength > entriesLength) return true;
	return count !== undefined && count < cached.scannedCount;
}

function resolveManagerLikeSummary(
	manager: SessionSummarySource,
	toolCallId: string,
	live: string | undefined,
): string | undefined {
	const count = typeof manager.getEntryCount === "function" ? manager.getEntryCount() : undefined;
	let cached = managerSummaryCache.get(manager);
	if (cached && count !== undefined && cached.scannedCount === count) {
		return cached.byCallId.get(toolCallId) ?? live;
	}
	const entries =
		typeof manager.getEntries === "function"
			? readSessionEntriesSnapshot(manager)
			: readSessionBranchSnapshot(manager);
	if (!entries || entries.length === 0) {
		if (count !== undefined) {
			managerSummaryCache.set(manager, { scannedCount: count, scannedLength: 0, byCallId: new Map() });
		}
		return live;
	}
	if (shouldResetManagerCache(cached, entries.length, count)) {
		cached = { scannedCount: 0, scannedLength: 0, byCallId: new Map() };
		managerSummaryCache.set(manager, cached);
	}
	if (cached!.scannedLength < entries.length) {
		scanEntriesIntoMap(entries, cached!.scannedLength, cached!.byCallId);
		cached!.scannedLength = entries.length;
	}
	cached!.scannedCount = count ?? entries.length;
	return cached!.byCallId.get(toolCallId) ?? live;
}

export function resolveExternalToolSummary(
	toolCallId: string | undefined,
	args: unknown,
	sessionSource?: SessionSummarySource | readonly unknown[],
): string | undefined {
	const inline = extractInlineToolSummary(args);
	if (inline) {
		if (toolCallId && sessionSource) rememberLiveToolSummary(toolCallId, inline, sessionSource);
		return inline;
	}
	if (!toolCallId || !sessionSource) return undefined;
	const live = liveEntries(sessionSource).get(toolCallId);
	if (Array.isArray(sessionSource)) return resolveArraySummary(sessionSource, toolCallId, live);
	if (sessionSource instanceof SessionManager) {
		return getHostSummaryIndex(sessionSource).get(toolCallId) ?? live;
	}
	return resolveManagerLikeSummary(sessionSource as SessionSummarySource, toolCallId, live);
}

export function formatWorkspacePath(rawPath: string, cwd?: string): string {
	const trimmed = rawPath.trim();
	if (!trimmed) return "";
	const activeCwd = cwd || process.cwd();
	if (isAbsolute(trimmed)) {
		const rel = relative(activeCwd, trimmed);
		if (rel === "") return ".";
		if (!rel.startsWith("..") && !isAbsolute(rel)) {
			return rel.replaceAll("\\", "/");
		}
		return formatTildeWorkspacePath(trimmed);
	}
	return trimmed;
}

export function relativizeCommandPaths(cmd: string, cwd?: string): string {
	const activeCwd = (cwd || process.cwd()).replace(/\/+$/u, "");
	let out = cmd;
	if (activeCwd.length > 1 && out.includes(`${activeCwd}/`)) {
		out = out.replaceAll(`${activeCwd}/`, "");
	}
	const home = homedir().replace(/\/+$/u, "");
	if (home.length > 1 && out.includes(`${home}/`)) {
		out = out.replaceAll(`${home}/`, "~/");
	}
	return out;
}

type StepPhase = "failed" | "running" | "done";

function resolveStepPhase(status: RowStatus): StepPhase {
	return status === "error" ? "failed" : status === "running" ? "running" : "done";
}

function collectCodemodeTargets(code: string, cwd?: string): { counts: Map<string, number>; fileTargets: string[] } {
	const counts = new Map<string, number>();
	for (const match of code.matchAll(/\btools\.([a-zA-Z0-9_]+)\s*\(/gu)) {
		const tool = match[1]!;
		counts.set(tool, (counts.get(tool) ?? 0) + 1);
	}
	const fileTargets: string[] = [];
	for (const match of code.matchAll(/\bpath\s*:\s*["'`]([^"'`\n]+)["'`]/gu)) {
		const p = formatWorkspacePath(match[1]!, cwd);
		const short = p.includes("/") ? basename(p) : p;
		if (short && !fileTargets.includes(short)) fileTargets.push(short);
		if (fileTargets.length >= 3) break;
	}
	return { counts, fileTargets };
}

function pushPluralCount(
	parts: string[],
	count: number,
	singularKey: TranslationKey,
	pluralKey: TranslationKey,
): void {
	if (count > 0) parts.push(t(count === 1 ? singularKey : pluralKey, { count }));
}

function buildCodemodeBatchParts(counts: ReadonlyMap<string, number>): string[] {
	const parts: string[] = [];
	const edits = (counts.get("edit") ?? 0) + (counts.get("write") ?? 0);
	const reads = counts.get("read") ?? 0;
	const cmds = (counts.get("bash") ?? 0) + (counts.get("powershell") ?? 0);
	const searches = (counts.get("grep") ?? 0) + (counts.get("find") ?? 0) + (counts.get("ls") ?? 0);
	pushPluralCount(parts, edits, "toolStep.count.edit", "toolStep.count.edits");
	pushPluralCount(parts, reads, "toolStep.count.read", "toolStep.count.reads");
	pushPluralCount(parts, cmds, "toolStep.count.command", "toolStep.count.commands");
	pushPluralCount(parts, searches, "toolStep.count.search", "toolStep.count.searches");
	return parts;
}

export function summarizeCodemodeIntentFallback(
	args: ToolArgs,
	status: RowStatus,
	cwd?: string,
): { verb: string; target: string } {
	const code = typeof args.code === "string" ? normalizeLineEndings(stripTerminalSequences(args.code)) : "";
	const phase = resolveStepPhase(status);
	if (!code.trim()) return { verb: t(`toolStep.batch.${phase}`), target: "" };

	const { counts, fileTargets } = collectCodemodeTargets(code, cwd);
	if (counts.size === 1 && counts.has("read") && fileTargets.length > 0) {
		return { verb: t(`toolStep.read.${phase}`), target: fileTargets.join(", ") };
	}
	if (counts.size === 1 && (counts.has("edit") || counts.has("write")) && fileTargets.length > 0) {
		const tool = counts.has("edit") ? "edit" : "write";
		return { verb: t(`toolStep.${tool}.${phase}`), target: fileTargets.join(", ") };
	}
	const parts = buildCodemodeBatchParts(counts);
	if (parts.length > 0) {
		const fileHint = fileTargets.length > 0 ? ` (${fileTargets.slice(0, 2).join(", ")})` : "";
		return { verb: t(`toolStep.batch.${phase}`), target: `${parts.join(", ")}${fileHint}` };
	}
	return { verb: t(`toolStep.script.${phase}`), target: "codemode" };
}

function cleanCommandDisplayHint(rawCmd: string, cwd?: string): string {
	const single = relativizeCommandPaths(rawCmd.replace(/\s+/gu, " ").trim(), cwd);
	if (!single) return "";
	return single.length <= 40 && !single.includes("&&") && !single.includes("|") ? single : "";
}

function cleanToolDisplayName(name: string): string {
	return name.replace(/^antigravity\s+/iu, "").replace(/^mcp_pi-[0-9a-f]+_pi__/iu, "");
}

function buildReadHeaderParts(
	args: ToolArgs,
	relPath: string,
	phase: StepPhase,
	summaryVerb?: string,
): { verb: string; target: string } {
	const offset = typeof args.offset === "number" && args.offset > 1 ? args.offset : undefined;
	const limit = typeof args.limit === "number" && args.limit > 0 ? args.limit : undefined;
	const rangeSuffix =
		offset !== undefined && limit !== undefined
			? `:${offset}-${offset + limit - 1}`
			: offset !== undefined
				? `:${offset}+`
				: "";
	return { verb: summaryVerb || t(`toolStep.read.${phase}`), target: `${relPath}${rangeSuffix}` };
}

function buildPatternHeaderParts(
	kind: "grep" | "find",
	options: BuildStepHeaderOptions,
	relPath: string,
	phase: StepPhase,
	summaryVerb?: string,
): { verb: string; target: string } {
	if (summaryVerb) return { verb: summaryVerb, target: relPath || "" };
	const rawPat =
		typeof options.args.pattern === "string" ? options.args.pattern.replace(/\s+/gu, " ").trim() : "…";
	const pat = options.expanded ? rawPat : rawPat.slice(0, 48);
	const formattedPat = kind === "grep" ? `/${pat}/` : pat;
	return {
		verb: t(`toolStep.${kind}.${phase}`),
		target: relPath ? t("toolStep.pathFilter", { pattern: formattedPat, path: relPath }) : formattedPat,
	};
}

function buildShellHeaderParts(
	options: BuildStepHeaderOptions,
	phase: StepPhase,
	summaryVerb?: string,
): { verb: string; target: string } {
	const rawCmd =
		typeof options.args.command === "string"
			? normalizeLineEndings(stripTerminalSequences(options.args.command))
			: "";
	if (summaryVerb) return { verb: summaryVerb, target: cleanCommandDisplayHint(rawCmd, options.cwd) };
	const firstLine = relativizeCommandPaths(rawCmd.split("\n")[0]?.trim() ?? "", options.cwd);
	const clipped = options.expanded
		? firstLine
		: firstLine.length > 84
			? `${firstLine.slice(0, 83).trimEnd()}…`
			: firstLine;
	return { verb: t(`toolStep.command.${phase}`), target: clipped || options.name };
}

export interface BuildStepHeaderOptions {
	readonly name: string;
	readonly args: ToolArgs;
	readonly status: RowStatus;
	readonly rawPath: string;
	readonly stepSummary?: string;
	readonly cwd?: string;
	readonly expanded?: boolean;
	readonly summarizeCustomArgs: (args: ToolArgs) => string;
}

function buildCustomToolHeaderParts(
	options: BuildStepHeaderOptions,
	summaryVerb?: string,
): { verb: string; target: string } {
	const { name, args, status, cwd, summarizeCustomArgs } = options;
	const cleanName = cleanToolDisplayName(name);
	if (summaryVerb) return { verb: summaryVerb, target: cleanName !== name ? cleanName : "" };
	const argText = summarizeCustomArgs(args);
	const verb =
		status === "error" || status === "running"
			? t(status === "error" ? "toolStep.failedTool" : "toolStep.calling", { name: cleanName })
			: cleanName;
	return { verb, target: relativizeCommandPaths(argText, cwd) };
}

export function buildStepHeaderParts(options: BuildStepHeaderOptions): { verb: string; target: string } {
	const { name, args, status, rawPath, stepSummary, cwd } = options;
	const phase = resolveStepPhase(status);
	const relPath = formatWorkspacePath(rawPath, cwd);
	const summaryVerb =
		stepSummary && (status === "error" ? t("toolStep.failedSummary", { summary: stepSummary }) : stepSummary);

	if (name === "read") return buildReadHeaderParts(args, relPath, phase, summaryVerb);
	if (name === "edit" || name === "write") {
		return { verb: summaryVerb || t(`toolStep.${name}.${phase}`), target: relPath };
	}
	if (name === "grep" || name === "find") {
		return buildPatternHeaderParts(name, options, relPath, phase, summaryVerb);
	}
	if (name === "ls") return { verb: summaryVerb || t(`toolStep.ls.${phase}`), target: relPath || "." };
	if (name === "bash" || name === "powershell") {
		return buildShellHeaderParts(options, phase, summaryVerb);
	}
	if (name === "codemode") {
		return summaryVerb ? { verb: summaryVerb, target: "" } : summarizeCodemodeIntentFallback(args, status, cwd);
	}
	return buildCustomToolHeaderParts(options, summaryVerb);
}
