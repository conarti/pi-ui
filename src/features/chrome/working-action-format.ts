import { homedir } from "node:os";
import { isAbsolute, relative } from "node:path";
import { stripTerminalSequences, truncateToWidth } from "@earendil-works/pi-tui";
import { t } from "../../shared/i18n.ts";

type WorkingI18nKey = Parameters<typeof t>[0];

const PATH_TOOL_KEYS: Readonly<Record<string, readonly [WorkingI18nKey, WorkingI18nKey]>> = {
	read: ["working.reading", "working.readingFile"],
	edit: ["working.editing", "working.editingFile"],
	write: ["working.writing", "working.writingFile"],
	ls: ["working.listing", "working.listingDirectory"],
};

const SEARCH_TOOL_KEYS: Readonly<Record<string, readonly [WorkingI18nKey, WorkingI18nKey]>> = {
	grep: ["working.searching", "working.searchingFiles"],
	find: ["working.finding", "working.findingFiles"],
};

function cleanActionText(raw: string, maxChars = 46): string | undefined {
	const cleaned = stripTerminalSequences(raw)
		.replace(/[\u0000-\u001f\u007f]/gu, " ")
		.replace(/`([^`]+)`/gu, "$1")
		.replace(/[*_#~[\]()]/gu, "")
		.replace(/\s+/gu, " ")
		.trim();
	if (!cleaned) return undefined;
	if (cleaned.length <= maxChars) return cleaned;
	const cut = cleaned.slice(0, maxChars - 1).replace(/\s+\S*$/u, "");
	return `${cut || cleaned.slice(0, maxChars - 1)}…`;
}

function ensureEllipsis(text: string): string {
	const trimmed = text.replace(/\.{3}$/u, "…").trim();
	if (!trimmed) return "";
	return trimmed.endsWith("…") ? trimmed : `${trimmed}…`;
}

function extractHeadingFromLine(line: string): string | undefined {
	const boldMatch = /^\*\*([^*]{3,60})\*\*(?::|\s|$)/u.exec(line);
	if (boldMatch?.[1]) {
		const cleaned = cleanActionText(boldMatch[1], 44);
		return cleaned ? ensureEllipsis(cleaned) : undefined;
	}
	const mdMatch = /^#{1,6}\s+(.{3,60})$/u.exec(line);
	if (mdMatch?.[1]) {
		const cleaned = cleanActionText(mdMatch[1], 44);
		return cleaned ? ensureEllipsis(cleaned) : undefined;
	}
	return undefined;
}

/**
 * Извлекает последний явный заголовок (`**Heading**` или `### Heading`) из потока мыслей вне fenced-блоков
 * без фонового расхода токенов.
 */
export function extractThinkingHeading(rawThinking: string): string | undefined {
	if (!rawThinking || !rawThinking.trim()) return undefined;
	const lines = rawThinking.replace(/\r\n?/gu, "\n").split("\n");
	let inFence = false;
	let latest: string | undefined;

	for (const rawLine of lines) {
		const line = rawLine.trim();
		if (!line) continue;
		if (/^(?:`{3,}|~{3,})/u.test(line)) {
			inFence = !inFence;
			continue;
		}
		if (inFence) continue;
		const heading = extractHeadingFromLine(line);
		if (heading) latest = heading;
	}

	return latest;
}

function formatRelativeTargetPath(rawPath: unknown, cwd?: string): string | undefined {
	if (typeof rawPath !== "string") return undefined;
	const trimmed = rawPath.trim().replace(/^@/u, "");
	if (!trimmed) return undefined;
	const home = homedir();
	let display = trimmed;
	if (cwd && isAbsolute(trimmed)) {
		const rel = relative(cwd, trimmed);
		if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
			display = rel;
		}
	}
	if (display === home) {
		display = "~";
	} else if (display.startsWith(`${home}/`) || display.startsWith(`${home}\\`)) {
		display = `~/${display.slice(home.length + 1)}`;
	}
	display = display.replaceAll("\\", "/").replace(/^\.\//u, "");
	return truncateToWidth(display, 34, "…");
}

export function humanizeToolName(
	toolName: string,
	args: Readonly<Record<string, unknown>>,
): string {
	const routed =
		(toolName === "mcp" || toolName.startsWith("mcp__")) && typeof args.tool === "string"
			? args.tool
			: toolName;
	return stripTerminalSequences(routed)
		.replace(/[\u0000-\u001f\u007f]/gu, " ")
		.replace(/^mcp__/iu, "")
		.replace(/[_-]mcp$/iu, "")
		.replace(/([A-Z]+)([A-Z][a-z])/gu, "$1 $2")
		.replace(/([a-z\d])([A-Z])/gu, "$1 $2")
		.replace(/[_-]+/gu, " ")
		.replace(/\s+/gu, " ")
		.trim();
}

function toArgsRecord(rawArgs: unknown): Readonly<Record<string, unknown>> {
	return typeof rawArgs === "object" && rawArgs !== null
		? (rawArgs as Record<string, unknown>)
		: {};
}

function extractExplicitToolSummary(
	args: Readonly<Record<string, unknown>>,
): string | undefined {
	const explicit =
		typeof args.toolSummary === "string"
			? args.toolSummary
			: typeof args.toolAction === "string"
				? args.toolAction
				: undefined;
	if (!explicit) return undefined;
	const cleaned = cleanActionText(explicit, 46);
	return cleaned ? ensureEllipsis(cleaned) : undefined;
}

function formatSearchToolAction(
	keys: readonly [WorkingI18nKey, WorkingI18nKey],
	args: Readonly<Record<string, unknown>>,
	relPath: string | undefined,
): string {
	const pattern = typeof args.pattern === "string" ? cleanActionText(args.pattern, 24) : undefined;
	const target = pattern || relPath;
	return target ? t(keys[0], { target }) : t(keys[1]);
}

function formatShellToolAction(args: Readonly<Record<string, unknown>>): string {
	const firstLine = typeof args.command === "string" ? (args.command.split("\n")[0] ?? "") : "";
	const cmd = firstLine ? cleanActionText(firstLine, 34) : undefined;
	return cmd ? t("working.running", { target: cmd }) : t("working.runningCommand");
}

function formatFallbackToolAction(
	toolName: string,
	args: Readonly<Record<string, unknown>>,
): string {
	const label = humanizeToolName(toolName, args);
	return label
		? ensureEllipsis(truncateToWidth(t("working.using", { target: label }), 44, "…"))
		: t("working.runningTool");
}

/**
 * Формирует человекочитаемое описание шага инструмента для строки `Working`:
 * приоритет у `toolSummary`/`toolAction`, иначе семантическое действие с относительным путём.
 */
export function formatWorkingToolAction(
	toolName: string,
	rawArgs: unknown,
	cwd?: string,
): string {
	const args = toArgsRecord(rawArgs);
	const explicit = extractExplicitToolSummary(args);
	if (explicit) return explicit;

	const relPath = formatRelativeTargetPath(args.path ?? args.file_path ?? args.target, cwd);
	const pathKeys = PATH_TOOL_KEYS[toolName];
	if (pathKeys) {
		return relPath ? t(pathKeys[0], { target: relPath }) : t(pathKeys[1]);
	}
	const searchKeys = SEARCH_TOOL_KEYS[toolName];
	if (searchKeys) {
		return formatSearchToolAction(searchKeys, args, relPath);
	}
	if (toolName === "bash" || toolName === "powershell") {
		return formatShellToolAction(args);
	}
	if (toolName === "codemode") {
		return t("working.runningBatch");
	}
	return formatFallbackToolAction(toolName, args);
}

export function formatWorkingElapsed(elapsedMs: number): string {
	if (!Number.isFinite(elapsedMs) || elapsedMs < 100) return "0.1s";
	if (elapsedMs < 10_000) return `${(elapsedMs / 1000).toFixed(1)}s`;
	if (elapsedMs < 60_000) return `${Math.round(elapsedMs / 1000)}s`;
	const totalSec = Math.floor(elapsedMs / 1000);
	const mins = Math.floor(totalSec / 60);
	const rem = totalSec % 60;
	return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}
