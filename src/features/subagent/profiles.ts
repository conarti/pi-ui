import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { DEFAULT_MAX_TURNS } from "./stream-reducer.ts";

export const GENERAL_PURPOSE_ROLE = "general-purpose";

export type SubagentThinkingLevel =
	| "off"
	| "minimal"
	| "low"
	| "medium"
	| "high"
	| "xhigh"
	| "max";

export type DiscoveredProfileSource =
	| "user-claude"
	| "user-pi"
	| "project-claude"
	| "project-pi";

export type SubagentProfileSource = "builtin" | DiscoveredProfileSource;

export interface SubagentProfile {
	readonly name: string;
	readonly description: string;
	readonly tools?: readonly string[];
	readonly excludeTools?: readonly string[];
	readonly model?: string;
	readonly thinking?: SubagentThinkingLevel;
	readonly maxTurns?: number;
	readonly permissionMode?: "plan";
	readonly background?: boolean;
	readonly omitContextFiles?: boolean;
	readonly disableMcp?: boolean;
	readonly systemPrompt?: string;
	readonly source: SubagentProfileSource;
	readonly filePath?: string;
}

export interface RawSubagentProfileDocument {
	readonly filePath: string;
	readonly content: string;
	readonly source: DiscoveredProfileSource;
}

export interface MergeSubagentProfilesOptions {
	readonly projectTrusted?: boolean;
}

export type SubagentProfileResolution =
	| { readonly ok: true; readonly roleLabel: string; readonly profile?: SubagentProfile }
	| { readonly ok: false; readonly error: string };

const THINKING_ALIASES: Readonly<Record<string, SubagentThinkingLevel>> = {
	off: "off",
	"0": "off",
	none: "off",
	minimal: "minimal",
	min: "minimal",
	"1": "minimal",
	low: "low",
	"2": "low",
	medium: "medium",
	med: "medium",
	mid: "medium",
	"3": "medium",
	high: "high",
	"4": "high",
	xhigh: "xhigh",
	extra: "xhigh",
	max: "max",
};

const SOURCE_PRECEDENCE: Readonly<Record<SubagentProfileSource, number>> = {
	builtin: 0,
	"user-claude": 1,
	"user-pi": 2,
	"project-claude": 3,
	"project-pi": 4,
};

const TOOL_NAME_ALIASES: Readonly<Record<string, readonly string[]>> = {
	read: ["read"],
	read_file: ["read"],
	write: ["write"],
	write_file: ["write"],
	edit: ["edit"],
	edit_file: ["edit"],
	multiedit: ["edit"],
	fileedit: ["edit"],
	bash: ["bash"],
	run_terminal_cmd: ["bash"],
	run_terminal_command: ["bash"],
	grep: ["grep"],
	glob: ["find", "ls"],
	find: ["find"],
	ls: ["ls"],
	list_dir: ["ls"],
	websearch: ["web_search"],
	web_search: ["web_search"],
	skill: ["skill"],
	askuserquestion: ["ask_user_question"],
};

const ALWAYS_DISALLOWED_PROFILE_TOOLS: ReadonlySet<string> = new Set([
	"subagent",
	"ask_user_question",
]);

const FRONTMATTER_BLOCK_RE = /^---[ \t]*\n(?:[\s\S]*?\n)?---(?:[ \t]*\n|[ \t]*$)/u;

export const BUILTIN_EXPLORER_PROFILE: SubagentProfile = Object.freeze({
	name: "explorer",
	description: "Fast read-only codebase explorer for locating files, symbols, and architecture facts.",
	tools: ["read", "grep", "find", "ls", "skill"],
	omitContextFiles: true,
	maxTurns: DEFAULT_MAX_TURNS,
	systemPrompt: [
		"You are a fast read-only codebase explorer Subagent.",
		"Inspect files thoroughly using read, grep, find, and ls.",
		"Do not attempt to edit files or run shell mutations.",
		"Return concise, structured findings with exact file paths, line numbers, and symbol names.",
	].join("\n"),
	source: "builtin",
});

/**
 * Нормализует уровень размышлений (`off..max`, `mid`, `extra`, `0..4`) в каноническое значение CLI Pi.
 */
export function normalizeThinkingLevel(raw: string | undefined): SubagentThinkingLevel | undefined {
	if (!raw) return undefined;
	const key = raw.trim().toLowerCase();
	return key ? THINKING_ALIASES[key] : undefined;
}

function hasFrontmatterBlock(content: string): boolean {
	const stripped = content.startsWith("\uFEFF") ? content.slice(1) : content;
	const normalized = stripped.replace(/\r\n/gu, "\n").replace(/\r/gu, "\n");
	return FRONTMATTER_BLOCK_RE.test(normalized);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function firstDefinedValue(record: Record<string, unknown>, keys: readonly string[]): unknown {
	for (const key of keys) {
		if (record[key] !== undefined) return record[key];
	}
	return undefined;
}

function firstNonEmptyString(
	record: Record<string, unknown>,
	keys: readonly string[],
): string | undefined {
	for (const key of keys) {
		const value = record[key];
		if (typeof value === "string") {
			const trimmed = value.trim();
			if (trimmed) return trimmed;
		}
	}
	return undefined;
}

function extractFilenameStem(filePath: string): string | undefined {
	const segments = filePath.split(/[/\\]/u);
	const basename = segments[segments.length - 1]?.trim() ?? "";
	if (!basename) return undefined;
	const stem = basename.replace(/\.md$/iu, "").trim();
	if (!stem || stem.toLowerCase() === "readme") return undefined;
	return stem;
}

function splitCommaAware(raw: string): string[] {
	const parts: string[] = [];
	let current = "";
	let parenDepth = 0;

	for (const ch of raw) {
		if (ch === "(") {
			parenDepth += 1;
			current += ch;
		} else if (ch === ")" && parenDepth > 0) {
			parenDepth -= 1;
			current += ch;
		} else if (ch === "," && parenDepth === 0) {
			parts.push(current);
			current = "";
		} else {
			current += ch;
		}
	}
	parts.push(current);
	return parts;
}

interface ParsedToolList {
	readonly wildcard: boolean;
	readonly entries: string[];
}

function parseRawToolEntries(raw: unknown): ParsedToolList | undefined {
	let rawItems: string[];
	if (typeof raw === "string") {
		rawItems = splitCommaAware(raw);
	} else if (Array.isArray(raw)) {
		rawItems = raw.filter((item): item is string => typeof item === "string");
	} else {
		return undefined;
	}

	const entries = rawItems.map((item) => item.trim()).filter(Boolean);
	if (entries.includes("*")) {
		return { wildcard: true, entries: [] };
	}
	return { wildcard: false, entries };
}

function stripPermissionArg(entry: string): string {
	const parenIdx = entry.indexOf("(");
	return (parenIdx > 0 ? entry.slice(0, parenIdx) : entry).trim();
}

function normalizeToolEntries(entries: readonly string[]): string[] {
	const seen = new Set<string>();
	const result: string[] = [];

	for (const entry of entries) {
		const base = stripPermissionArg(entry);
		if (!base) continue;
		const mapped = TOOL_NAME_ALIASES[base.toLowerCase()] ?? [base];
		for (const toolName of mapped) {
			if (!seen.has(toolName)) {
				seen.add(toolName);
				result.push(toolName);
			}
		}
	}

	return result;
}

function parseProfileTools(fm: Record<string, unknown>): {
	readonly tools?: readonly string[];
	readonly excludeTools?: readonly string[];
} {
	const rawDisallowed = firstDefinedValue(fm, ["disallowedTools", "disallowed-tools"]);
	const parsedDisallowed = parseRawToolEntries(rawDisallowed);
	const excludeTools =
		parsedDisallowed && !parsedDisallowed.wildcard
			? normalizeToolEntries(parsedDisallowed.entries)
			: [];

	const rawAllowed = firstDefinedValue(fm, ["tools", "allowedTools", "allowed-tools"]);
	const parsedAllowed = parseRawToolEntries(rawAllowed);

	let tools: string[] | undefined;
	if (parsedAllowed && !parsedAllowed.wildcard) {
		const excludeSet = new Set(excludeTools);
		const filtered = normalizeToolEntries(parsedAllowed.entries).filter(
			(toolName) => !excludeSet.has(toolName) && !ALWAYS_DISALLOWED_PROFILE_TOOLS.has(toolName),
		);
		if (filtered.length > 0) {
			tools = filtered;
		}
	}

	return {
		tools,
		excludeTools: excludeTools.length > 0 ? excludeTools : undefined,
	};
}

function parseThinkingValue(raw: unknown): SubagentThinkingLevel | undefined {
	if (typeof raw === "number" && Number.isFinite(raw)) {
		return normalizeThinkingLevel(String(raw));
	}
	if (typeof raw === "string") {
		return normalizeThinkingLevel(raw);
	}
	return undefined;
}

function parseMaxTurnsValue(raw: unknown): number | undefined {
	if (typeof raw === "number") {
		return Number.isInteger(raw) && raw > 0 ? raw : undefined;
	}
	if (typeof raw === "string") {
		const trimmed = raw.trim();
		if (/^\d+$/u.test(trimmed)) {
			const parsed = Number.parseInt(trimmed, 10);
			return parsed > 0 ? parsed : undefined;
		}
	}
	return undefined;
}

function parsePermissionMode(fm: Record<string, unknown>): "plan" | undefined {
	const raw = firstNonEmptyString(fm, ["permissionMode", "permission_mode", "permission-mode"]);
	return raw?.toLowerCase() === "plan" ? "plan" : undefined;
}

function parseModelValue(fm: Record<string, unknown>): string | undefined {
	const raw = firstNonEmptyString(fm, ["model"]);
	if (!raw || raw.toLowerCase() === "inherit") return undefined;
	return raw;
}

function parseOmitContextFiles(fm: Record<string, unknown>): boolean | undefined {
	const omitClaude = firstDefinedValue(fm, ["omitClaudeMd", "omit_claude_md", "omitContextFiles"]);
	const agentsMd = firstDefinedValue(fm, ["agents_md", "agentsMd", "agents-md"]);
	return omitClaude === true || agentsMd === false ? true : undefined;
}

function parseDisableMcp(fm: Record<string, unknown>): boolean | undefined {
	if (fm.mcp === false) return true;
	const servers = firstDefinedValue(fm, ["mcpServers", "mcp_servers", "mcp-servers"]);
	if (servers === false) return true;
	if (Array.isArray(servers) && servers.length === 0) return true;
	return undefined;
}

function parseFrontmatterDocument(
	content: string,
): { readonly frontmatter: Record<string, unknown>; readonly body: string } | undefined {
	if (!hasFrontmatterBlock(content)) {
		return undefined;
	}
	try {
		const parsed = parseFrontmatter<Record<string, unknown>>(content);
		if (!isPlainRecord(parsed.frontmatter)) {
			return undefined;
		}
		return { frontmatter: parsed.frontmatter, body: parsed.body };
	} catch {
		return undefined;
	}
}

type MutableSubagentProfile = {
	-readonly [K in keyof SubagentProfile]: SubagentProfile[K];
};

function assignOptionalFields(
	target: MutableSubagentProfile,
	frontmatter: Record<string, unknown>,
	body: string,
): void {
	const { tools, excludeTools } = parseProfileTools(frontmatter);
	const model = parseModelValue(frontmatter);
	const thinking = parseThinkingValue(
		firstDefinedValue(frontmatter, ["thinking", "effort", "reasoning_effort", "reasoning-effort"]),
	);
	const maxTurns = parseMaxTurnsValue(
		firstDefinedValue(frontmatter, ["maxTurns", "max_turns", "max-turns"]),
	);
	const permissionMode = parsePermissionMode(frontmatter);
	const omitContextFiles = parseOmitContextFiles(frontmatter);
	const disableMcp = parseDisableMcp(frontmatter);
	const systemPrompt = body.trim() || undefined;

	if (tools) target.tools = tools;
	if (excludeTools) target.excludeTools = excludeTools;
	if (model) target.model = model;
	if (thinking) target.thinking = thinking;
	if (maxTurns !== undefined) target.maxTurns = maxTurns;
	if (permissionMode) target.permissionMode = permissionMode;
	if (frontmatter.background === true) target.background = true;
	if (omitContextFiles) target.omitContextFiles = omitContextFiles;
	if (disableMcp) target.disableMcp = disableMcp;
	if (systemPrompt) target.systemPrompt = systemPrompt;
}

/**
 * Разбирает и нормализует Markdown-файл `Agent Profile` (диалекты Claude Code, community CLI и Pi).
 * Возвращает `undefined` при отсутствии корректного блока frontmatter, ошибке YAML или пропуске `README.md`.
 */
export function parseSubagentProfileMarkdown(
	doc: RawSubagentProfileDocument,
): SubagentProfile | undefined {
	const parsed = parseFrontmatterDocument(doc.content);
	if (!parsed) {
		return undefined;
	}

	const name =
		firstNonEmptyString(parsed.frontmatter, ["name"]) ?? extractFilenameStem(doc.filePath);
	if (!name) {
		return undefined;
	}

	const description =
		firstNonEmptyString(parsed.frontmatter, [
			"description",
			"whenToUse",
			"when_to_use",
			"when-to-use",
		]) ?? "";

	const profile: MutableSubagentProfile = {
		name,
		description,
		source: doc.source,
		filePath: doc.filePath,
	};

	assignOptionalFields(profile, parsed.frontmatter, parsed.body);
	return profile;
}

function isProjectProfileSource(source: DiscoveredProfileSource): boolean {
	return source === "project-claude" || source === "project-pi";
}

/**
 * Объединяет встроенные и обнаруженные `Agent Profile` с приоритетом
 * `builtin < user-claude < user-pi < project-claude < project-pi` и отбрасывает проектные профили без доверия.
 */
export function mergeSubagentProfiles(
	docs: readonly RawSubagentProfileDocument[],
	options?: MergeSubagentProfilesOptions,
): SubagentProfile[] {
	const projectTrusted = options?.projectTrusted === true;
	const merged = new Map<string, SubagentProfile>([
		[BUILTIN_EXPLORER_PROFILE.name.toLowerCase(), BUILTIN_EXPLORER_PROFILE],
	]);

	for (const doc of docs) {
		if (!projectTrusted && isProjectProfileSource(doc.source)) {
			continue;
		}
		const profile = parseSubagentProfileMarkdown(doc);
		if (!profile) {
			continue;
		}
		const key = profile.name.toLowerCase();
		const existing = merged.get(key);
		if (!existing || SOURCE_PRECEDENCE[profile.source] >= SOURCE_PRECEDENCE[existing.source]) {
			merged.set(key, profile);
		}
	}

	return [...merged.values()].sort((a, b) =>
		a.name.localeCompare(b.name, "en", { sensitivity: "base" }),
	);
}

/**
 * Разрешает имя `Agent Profile` по списку доступных профилей (с поддержкой алиаса `explore -> explorer`
 * и режима `general-purpose` при пустом имени).
 */
export function resolveSubagentProfile(
	agentName: string | undefined,
	profiles: readonly SubagentProfile[],
): SubagentProfileResolution {
	const trimmed = agentName?.trim();
	if (!trimmed) {
		return { ok: true, roleLabel: GENERAL_PURPOSE_ROLE };
	}

	const normalized = trimmed.toLowerCase();
	const direct = profiles.find((profile) => profile.name.toLowerCase() === normalized);
	if (direct) {
		return { ok: true, roleLabel: direct.name, profile: direct };
	}

	if (normalized === "explore") {
		const explorer = profiles.find((profile) => profile.name.toLowerCase() === "explorer");
		if (explorer) {
			return { ok: true, roleLabel: explorer.name, profile: explorer };
		}
	}

	const names = profiles.map((profile) => `"${profile.name}"`).join(", ");
	const availableText = names
		? `Available profiles: ${names} (or omit "agent" for ${GENERAL_PURPOSE_ROLE}).`
		: `No Agent Profiles are available (omit "agent" for ${GENERAL_PURPOSE_ROLE}).`;
	return {
		ok: false,
		error: `Unknown Agent Profile "${trimmed}". ${availableText}`,
	};
}

/**
 * Разрешает встроенный `Agent Profile` (`explorer` / `explore`) или общий режим (`general-purpose`).
 */
export function resolveBuiltinSubagentProfile(
	agentName: string | undefined,
): SubagentProfileResolution {
	return resolveSubagentProfile(agentName, [BUILTIN_EXPLORER_PROFILE]);
}

function formatProfileCatalogLine(profile: SubagentProfile): string {
	const meta: string[] = [];
	const modelPart = profile.model ? `model: ${profile.model}` : "model: inherit";
	meta.push(profile.thinking ? `${modelPart}, thinking: ${profile.thinking}` : modelPart);
	meta.push(profile.tools?.length ? `tools: ${profile.tools.join(", ")}` : "tools: default");
	if (profile.excludeTools?.length) {
		meta.push(`exclude: ${profile.excludeTools.join(", ")}`);
	}

	const planBadge = profile.permissionMode === "plan" ? " [plan]" : "";
	const backgroundBadge = profile.background === true ? " [background]" : "";
	const description = profile.description.replace(/\s+/gu, " ").trim();
	const suffix = description ? ` — ${description}` : "";

	return `- \`${profile.name}\`${planBadge}${backgroundBadge} (${meta.join("; ")})${suffix}`;
}

/**
 * Формирует внутреннее содержимое секции `available_subagents` (без оборачивающих XML-тегов)
 * для передачи в `event.systemPromptOptions.sections.available_subagents`.
 */
export function formatAvailableSubagentsSectionBody(
	profiles: readonly SubagentProfile[],
): string {
	const lines: string[] = [];

	if (profiles.length > 0) {
		lines.push("Available Agent Profiles for the `subagent` tool:");
		for (const profile of profiles) {
			lines.push(formatProfileCatalogLine(profile));
		}
	} else {
		lines.push("No custom Agent Profiles are currently configured.");
	}

	lines.push("");
	lines.push(
		`Omit \`agent\` to run a clean-context \`${GENERAL_PURPOSE_ROLE}\` Subagent with default tools.`,
	);
	lines.push(
		'Override `model` and `thinking` per call when needed (e.g., `model: "hydrogen"`, `model: "neon:high"`, or `thinking: "low"`).',
	);
	lines.push(
		'Prefer `run_in_background: true` (single `task` or `tasks[]` batch, max 4 concurrent background runs) for deep-reasoning runs (`carbon`/`opus`, `high`..`xhigh` thinking) and multi-agent review batches—it returns `{ runId, status: "running", outputPath }` immediately without holding tool RPC calls open. Profiles marked `[background]` (and `tasks[]` batches containing one) launch detached by default unless `run_in_background: false` is explicitly passed.',
	);
	lines.push(
		'Even when no parallel foreground work remains, launch with `run_in_background: true` and end the current Turn to await the automatic `followUp` wakeup cleanly. Never poll `action: "status"` or sleep in a loop—completion wakes the session with the condensed report and `outputPath` (use `action: "status" | "cancel" | "list"` with `runId` only for on-demand inspection or cancellation).',
	);

	return lines.join("\n");
}

/**
 * Формирует компактный блок `<available_subagents>` для добавления в системный промпт оркестратора.
 */
export function formatAvailableSubagentsCatalog(profiles: readonly SubagentProfile[]): string {
	return [
		"<available_subagents>",
		formatAvailableSubagentsSectionBody(profiles),
		"</available_subagents>",
	].join("\n");
}
