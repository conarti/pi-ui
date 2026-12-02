export const SUBAGENT_DEPTH_ENV = "PI_UI_SUBAGENT_DEPTH";
export const DEFAULT_MAX_TURNS = 200;
export const MAX_INLINE_OUTPUT_CHARS = 100_000;
export const SPILL_PREVIEW_CHARS = 8_000;
export const GENERAL_PURPOSE_ROLE = "general-purpose";
export const ALWAYS_EXCLUDED_SUBAGENT_TOOLS: readonly string[] = ["subagent", "ask_user_question"];

const BUILTIN_CAPABILITY_EXTENSIONS: ReadonlySet<string> = new Set([
	"builtin:codemode",
	"builtin:tool-search",
	"builtin:mcp",
]);

export type SubagentThinkingLevel =
	| "off"
	| "minimal"
	| "low"
	| "medium"
	| "high"
	| "xhigh"
	| "max";

export interface SubagentModelCandidate {
	readonly provider: string;
	readonly id: string;
	readonly name?: string;
	readonly reasoning?: boolean;
}

export interface SubagentModelResolutionInput {
	readonly callModel?: string;
	readonly callThinking?: string;
	readonly profileModel?: string;
	readonly profileThinking?: string;
	readonly parentModel?: SubagentModelCandidate;
	readonly parentThinking?: string;
	readonly availableModels: readonly SubagentModelCandidate[];
}

export type SubagentModelResolution =
	| {
			readonly ok: true;
			readonly modelSpec?: string;
			readonly modelDisplay?: string;
			readonly thinking?: SubagentThinkingLevel;
			readonly candidate?: SubagentModelCandidate;
	  }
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

const VALID_THINKING_LIST = "off, minimal, low, medium, high, xhigh, max";

const KNOWN_MODEL_FAMILY_ALIASES: ReadonlySet<string> = new Set([
	"hydrogen",
	"neon",
	"carbon",
	"argon",
	"astra",
	"flash",
	"opus",
	"sonnet",
	"haiku",
]);

export interface SubagentProfile {
	readonly name: string;
	readonly description: string;
	readonly tools?: readonly string[];
	readonly excludeTools?: readonly string[];
	readonly model?: string;
	readonly thinking?: SubagentThinkingLevel;
	readonly maxTurns?: number;
	readonly permissionMode?: "plan";
	readonly omitContextFiles?: boolean;
	readonly disableMcp?: boolean;
	readonly systemPrompt?: string;
	readonly source: "builtin";
}

export const BUILTIN_EXPLORER_PROFILE: SubagentProfile = Object.freeze({
	name: "explorer",
	description: "Fast read-only codebase explorer for locating files, symbols, and architecture facts.",
	tools: ["read", "grep", "find", "ls"],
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

export type BuiltinProfileResolution =
	| { readonly ok: true; readonly roleLabel: string; readonly profile?: SubagentProfile }
	| { readonly ok: false; readonly error: string };

/**
 * Читает глубину вложенности дочернего `Subagent` из переменной окружения `PI_UI_SUBAGENT_DEPTH`.
 */
export function readSubagentDepth(
	env: Readonly<Record<string, string | undefined>> = process.env,
): number {
	const raw = env[SUBAGENT_DEPTH_ENV]?.trim();
	if (!raw) return 0;
	const parsed = Number.parseInt(raw, 10);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/**
 * Возвращает `true`, если текущий процесс уже является дочерним `Subagent` (глубина >= 1).
 */
export function isSubagentChildProcess(
	env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
	return readSubagentDepth(env) >= 1;
}

/**
 * Разрешает встроенный `Agent Profile` (`explorer` / `explore`) или общий режим (`general-purpose`).
 */
export function resolveBuiltinSubagentProfile(
	agentName: string | undefined,
): BuiltinProfileResolution {
	const trimmed = agentName?.trim();
	if (!trimmed) {
		return { ok: true, roleLabel: GENERAL_PURPOSE_ROLE };
	}
	const normalized = trimmed.toLowerCase();
	if (normalized === "explorer" || normalized === "explore") {
		return {
			ok: true,
			roleLabel: BUILTIN_EXPLORER_PROFILE.name,
			profile: BUILTIN_EXPLORER_PROFILE,
		};
	}
	return {
		ok: false,
		error: `Unknown Agent Profile "${trimmed}". Available built-in profile: "explorer" (or omit "agent" for general-purpose).`,
	};
}

/**
 * Нормализует уровень размышлений (`off..max`, `mid`, `extra`, `0..4`) в каноническое значение CLI Pi.
 */
export function normalizeThinkingLevel(raw: string | undefined): SubagentThinkingLevel | undefined {
	if (!raw) return undefined;
	const key = raw.trim().toLowerCase();
	return key ? THINKING_ALIASES[key] : undefined;
}

interface ParsedModelSpec {
	readonly modelQuery?: string;
	readonly isInherit: boolean;
	readonly inlineThinking?: SubagentThinkingLevel;
}

function parseModelSpec(raw: string | undefined): ParsedModelSpec {
	const trimmed = raw?.trim();
	if (!trimmed) return { isInherit: false };

	const colonIdx = trimmed.lastIndexOf(":");
	let base = trimmed;
	let inlineThinking: SubagentThinkingLevel | undefined;
	if (colonIdx > 0) {
		const suffix = trimmed.slice(colonIdx + 1);
		const parsedThinking = normalizeThinkingLevel(suffix);
		if (parsedThinking) {
			base = trimmed.slice(0, colonIdx).trim();
			inlineThinking = parsedThinking;
		}
	}

	if (!base || base.toLowerCase() === "inherit") {
		return { isInherit: true, inlineThinking };
	}
	return { modelQuery: base, isInherit: false, inlineThinking };
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function pickPreferredCandidate(
	matches: readonly SubagentModelCandidate[],
	parentProvider: string | undefined,
): SubagentModelCandidate | undefined {
	if (matches.length === 0) return undefined;
	if (parentProvider) {
		const sameProvider = matches.find(
			(candidate) => candidate.provider.toLowerCase() === parentProvider.toLowerCase(),
		);
		if (sameProvider) return sameProvider;
	}
	return matches[0];
}

function matchModelQuery(
	query: string,
	availableModels: readonly SubagentModelCandidate[],
	parentProvider: string | undefined,
): SubagentModelCandidate | undefined {
	const normalized = query.trim().toLowerCase();
	if (!normalized || availableModels.length === 0) return undefined;

	const exactFull = availableModels.find(
		(candidate) => `${candidate.provider}/${candidate.id}`.toLowerCase() === normalized,
	);
	if (exactFull) return exactFull;

	let pool = availableModels;
	let needle = normalized;
	const slashIdx = normalized.indexOf("/");
	if (slashIdx > 0) {
		const providerPrefix = normalized.slice(0, slashIdx);
		const scoped = availableModels.filter(
			(candidate) => candidate.provider.toLowerCase() === providerPrefix,
		);
		if (scoped.length === 0) return undefined;
		pool = scoped;
		needle = normalized.slice(slashIdx + 1);
	}

	const exactId = pickPreferredCandidate(
		pool.filter((candidate) => candidate.id.toLowerCase() === needle),
		parentProvider,
	);
	if (exactId) return exactId;

	const boundaryRe = new RegExp(`(?<![a-z0-9])${escapeRegExp(needle)}(?![a-z0-9])`, "iu");
	if (KNOWN_MODEL_FAMILY_ALIASES.has(needle)) {
		const familyRe = new RegExp(`(?:^|[^a-z])${escapeRegExp(needle)}(?:$|[^a-z])`, "iu");
		const familyMatch = pickPreferredCandidate(
			pool.filter((candidate) => familyRe.test(candidate.id) || familyRe.test(candidate.name ?? "")),
			parentProvider,
		);
		if (familyMatch) return familyMatch;
	}

	const wordMatch = pickPreferredCandidate(
		pool.filter((candidate) => boundaryRe.test(candidate.id) || boundaryRe.test(candidate.name ?? "")),
		parentProvider,
	);
	if (wordMatch) return wordMatch;

	return pickPreferredCandidate(
		pool.filter((candidate) => {
			const full = `${candidate.provider}/${candidate.id}`.toLowerCase();
			return (
				full.includes(needle) ||
				candidate.id.toLowerCase().includes(needle) ||
				(candidate.name?.toLowerCase().includes(needle) ?? false)
			);
		}),
		parentProvider,
	);
}

function formatAvailableModelList(availableModels: readonly SubagentModelCandidate[]): string {
	if (availableModels.length === 0) return "(none)";
	const maxListed = 20;
	const listed = availableModels.slice(0, maxListed).map((m) => `${m.provider}/${m.id}`);
	const remaining = availableModels.length - listed.length;
	return remaining > 0 ? `${listed.join(", ")} (+${remaining} more)` : listed.join(", ");
}

/**
 * Разрешает модель и уровень размышлений по цепочке приоритетов:
 * `call -> profile -> parent` для модели и `call -> inline -> profile -> parent` для thinking.
 */
export function resolveSubagentModelAndThinking(
	input: SubagentModelResolutionInput,
): SubagentModelResolution {
	const rawCallThinking = input.callThinking?.trim();
	const explicitCallThinking = normalizeThinkingLevel(rawCallThinking);
	if (rawCallThinking && !explicitCallThinking) {
		return {
			ok: false,
			error: `Invalid thinking level "${rawCallThinking}". Valid values: ${VALID_THINKING_LIST}.`,
		};
	}

	const parsedCall = parseModelSpec(input.callModel);
	const parsedProfile = parseModelSpec(input.profileModel);
	const parentProvider = input.parentModel?.provider;

	let candidate: SubagentModelCandidate | undefined;
	if (parsedCall.modelQuery) {
		candidate = matchModelQuery(parsedCall.modelQuery, input.availableModels, parentProvider);
		if (!candidate) {
			return {
				ok: false,
				error: `Unknown model "${parsedCall.modelQuery}". Available models: ${formatAvailableModelList(input.availableModels)}.`,
			};
		}
	} else if (!parsedCall.isInherit && parsedProfile.modelQuery) {
		candidate =
			matchModelQuery(parsedProfile.modelQuery, input.availableModels, parentProvider) ??
			input.parentModel;
	} else {
		candidate = input.parentModel;
	}

	const thinking =
		explicitCallThinking ??
		parsedCall.inlineThinking ??
		normalizeThinkingLevel(input.profileThinking) ??
		parsedProfile.inlineThinking ??
		normalizeThinkingLevel(input.parentThinking);

	return {
		ok: true,
		modelSpec: candidate ? `${candidate.provider}/${candidate.id}` : undefined,
		modelDisplay: candidate?.id,
		thinking,
		candidate,
	};
}

export interface ExtensionCapabilityDescriptor {
	readonly path: string;
	readonly resolvedPath?: string;
	readonly hasProvider: boolean;
	readonly hasMcpServer: boolean;
	readonly toolCount: number;
	readonly hasToolCallHandler: boolean;
	readonly hasPlanFlag: boolean;
}

export interface BuildSubagentCliArgsInput {
	readonly task: string;
	readonly profile?: SubagentProfile;
	readonly capabilityExtensions: readonly string[];
	readonly modelSpec?: string;
	readonly thinking?: SubagentThinkingLevel;
	readonly planMode: boolean;
	readonly appendSystemPromptPath?: string;
}

function isCapabilityExtension(
	descriptor: ExtensionCapabilityDescriptor,
	disableMcp: boolean,
): boolean {
	if (disableMcp && descriptor.path === "builtin:mcp") {
		return false;
	}
	if (BUILTIN_CAPABILITY_EXTENSIONS.has(descriptor.path)) {
		return true;
	}
	return (
		descriptor.hasProvider ||
		descriptor.hasMcpServer ||
		descriptor.toolCount > 0 ||
		descriptor.hasToolCallHandler ||
		descriptor.hasPlanFlag
	);
}

/**
 * Отбирает только расширения с headless-возможностями (провайдеры, MCP, тулы, `tool_call`, `--plan`,
 * встроенные `codemode`/`tool-search`/`mcp`), исключая чисто UI-расширения и синтетические `<inline:...>`.
 */
export function selectCapabilityExtensionSpecs(
	descriptors: readonly ExtensionCapabilityDescriptor[],
	options?: { readonly disableMcp?: boolean },
): string[] {
	const disableMcp = options?.disableMcp === true;
	const seen = new Set<string>();
	const specs: string[] = [];

	for (const descriptor of descriptors) {
		if (!isCapabilityExtension(descriptor, disableMcp)) continue;
		const isBuiltin = descriptor.path.startsWith("builtin:");
		if (!isBuiltin && descriptor.path.startsWith("<")) continue;
		const spec = (isBuiltin ? descriptor.path : (descriptor.resolvedPath || descriptor.path)).trim();
		if (!spec || spec.startsWith("<") || seen.has(spec)) continue;
		seen.add(spec);
		specs.push(spec);
	}

	return specs;
}

function collectExcludedTools(profile: SubagentProfile | undefined): string[] {
	const excluded = new Set<string>(ALWAYS_EXCLUDED_SUBAGENT_TOOLS);
	for (const name of profile?.excludeTools ?? []) {
		const trimmed = name.trim();
		if (trimmed) excluded.add(trimmed);
	}
	return [...excluded];
}

function appendOptionalFlag(args: string[], flag: string, value: string | undefined): void {
	if (value) args.push(flag, value);
}

/**
 * Формирует список CLI-аргументов дочернего процесса `pi --mode json -p --no-session` (ADR-0011).
 */
export function buildSubagentCliArgs(input: BuildSubagentCliArgsInput): string[] {
	const args: string[] = [
		"--mode",
		"json",
		"-p",
		"--no-session",
		"--no-themes",
		"--no-prompt-templates",
		"--no-extensions",
	];

	for (const spec of input.capabilityExtensions) {
		args.push("-e", spec);
	}

	args.push("--exclude-tools", collectExcludedTools(input.profile).join(","));

	const profile = input.profile;
	if (profile?.tools?.length) {
		args.push("--tools", profile.tools.join(","));
	}
	if (profile?.omitContextFiles) {
		args.push("--no-context-files");
	}
	if (profile?.disableMcp) {
		args.push("--no-mcp");
	}
	if (input.planMode || profile?.permissionMode === "plan") {
		args.push("--plan");
	}
	appendOptionalFlag(args, "--model", input.modelSpec);
	appendOptionalFlag(args, "--thinking", input.thinking);
	appendOptionalFlag(args, "--append-system-prompt", input.appendSystemPromptPath);

	args.push("--", `Task: ${input.task}`);
	return args;
}

export type SubagentRunStatus = "running" | "completed" | "failed" | "aborted" | "max-turns";

export interface SubagentToolStep {
	readonly id: string;
	readonly toolName: string;
	readonly summary: string;
	readonly status: "running" | "done" | "error";
}

export interface SubagentUsage {
	readonly input: number;
	readonly output: number;
	readonly cacheRead: number;
	readonly cacheWrite: number;
	readonly totalTokens: number;
	readonly cost: {
		readonly input: number;
		readonly output: number;
		readonly cacheRead: number;
		readonly cacheWrite: number;
		readonly total: number;
	};
}

export interface SubagentStreamState {
	readonly maxTurns: number;
	readonly turns: number;
	readonly assistantMessages: number;
	readonly toolCalls: number;
	readonly activeTool?: SubagentToolStep;
	readonly steps: readonly SubagentToolStep[];
	readonly usage: SubagentUsage;
	readonly finalOutput: string;
	readonly stopReason?: string;
	readonly errorMessage?: string;
	readonly reportedModel?: string;
	readonly settled: boolean;
	readonly settledAborted: boolean;
}

export interface SubagentStreamReduction {
	readonly state: SubagentStreamState;
	readonly changed: boolean;
	readonly shouldStopForMaxTurns: boolean;
}

export interface SubagentRunDetails {
	readonly agent?: string;
	readonly roleLabel: string;
	readonly task: string;
	readonly cwd: string;
	readonly status: SubagentRunStatus;
	readonly resolvedModel?: string;
	readonly resolvedModelSpec?: string;
	readonly resolvedThinking?: SubagentThinkingLevel;
	readonly planMode: boolean;
	readonly activeTool?: SubagentToolStep;
	readonly steps: readonly SubagentToolStep[];
	readonly turns: number;
	readonly maxTurns: number;
	readonly toolCalls: number;
	readonly elapsedMs: number;
	readonly usage: SubagentUsage;
	readonly finalOutput: string;
	readonly errorMessage?: string;
	readonly stderrExcerpt?: string;
	readonly exitCode?: number | null;
	readonly stoppedAtMaxTurns: boolean;
	readonly persistedOutputPath?: string;
	readonly totalOutputChars: number;
}

export function createEmptySubagentUsage(): SubagentUsage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

export function createInitialStreamState(maxTurns = DEFAULT_MAX_TURNS): SubagentStreamState {
	return {
		maxTurns: Math.max(1, Math.floor(maxTurns)),
		turns: 0,
		assistantMessages: 0,
		toolCalls: 0,
		steps: [],
		usage: createEmptySubagentUsage(),
		finalOutput: "",
		settled: false,
		settledAborted: false,
	};
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function readFiniteNumber(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function addSubagentUsage(base: SubagentUsage, raw: unknown): SubagentUsage {
	const rec = asRecord(raw);
	if (!rec) return base;
	const costRec = asRecord(rec.cost);
	return {
		input: base.input + readFiniteNumber(rec.input),
		output: base.output + readFiniteNumber(rec.output),
		cacheRead: base.cacheRead + readFiniteNumber(rec.cacheRead),
		cacheWrite: base.cacheWrite + readFiniteNumber(rec.cacheWrite),
		totalTokens: base.totalTokens + readFiniteNumber(rec.totalTokens),
		cost: {
			input: base.cost.input + readFiniteNumber(costRec?.input),
			output: base.cost.output + readFiniteNumber(costRec?.output),
			cacheRead: base.cost.cacheRead + readFiniteNumber(costRec?.cacheRead),
			cacheWrite: base.cost.cacheWrite + readFiniteNumber(costRec?.cacheWrite),
			total: base.cost.total + readFiniteNumber(costRec?.total),
		},
	};
}

function clipSingleLine(text: string, maxChars: number): string {
	const clean = text.replace(/\s+/gu, " ").trim();
	if (clean.length <= maxChars) return clean;
	return `${clean.slice(0, Math.max(1, maxChars - 1))}…`;
}

function readStringField(args: Record<string, unknown> | undefined, keys: readonly string[]): string {
	if (!args) return "";
	for (const key of keys) {
		const val = args[key];
		if (typeof val === "string" && val.trim()) return val.trim();
	}
	return "";
}

/**
 * Формирует компактное описание дочернего шага инструмента для карточки `Subagent`.
 */
export function summarizeSubagentToolCall(
	toolName: string,
	rawArgs: unknown,
): string {
	const args = asRecord(rawArgs);
	if (toolName === "bash" || toolName === "powershell") {
		const cmd = readStringField(args, ["command"]);
		return cmd ? `$ ${clipSingleLine(cmd, 64)}` : toolName;
	}
	if (toolName === "read" || toolName === "edit" || toolName === "write" || toolName === "ls") {
		const target = readStringField(args, ["path", "file_path"]);
		return target ? `${toolName} ${clipSingleLine(target, 64)}` : toolName;
	}
	if (toolName === "grep" || toolName === "find") {
		const pattern = readStringField(args, ["pattern"]);
		const target = readStringField(args, ["path"]);
		if (pattern && target) return `${toolName} ${clipSingleLine(pattern, 32)} in ${clipSingleLine(target, 32)}`;
		if (pattern) return `${toolName} ${clipSingleLine(pattern, 56)}`;
		return target ? `${toolName} ${clipSingleLine(target, 56)}` : toolName;
	}
	const fallback = readStringField(args, ["toolSummary", "query", "path", "url", "name"]);
	return fallback ? `${toolName} ${clipSingleLine(fallback, 56)}` : toolName;
}

function extractAssistantTextFromBlocks(content: unknown): string {
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		const rec = asRecord(block);
		if (rec?.type === "text" && typeof rec.text === "string" && rec.text.length > 0) {
			parts.push(rec.text);
		}
	}
	return parts.join("\n").trim();
}

function reduceToolExecutionStart(
	state: SubagentStreamState,
	event: Record<string, unknown>,
): SubagentStreamReduction {
	const toolName = typeof event.toolName === "string" && event.toolName ? event.toolName : "tool";
	const id =
		typeof event.toolCallId === "string" && event.toolCallId
			? event.toolCallId
			: `step-${state.steps.length + 1}`;
	const summary = summarizeSubagentToolCall(toolName, event.args);
	const step: SubagentToolStep = { id, toolName, summary, status: "running" };
	const existingIdx = state.steps.findIndex((item) => item.id === id);
	const steps =
		existingIdx >= 0
			? state.steps.map((item, idx) => (idx === existingIdx ? step : item))
			: [...state.steps, step];
	return {
		state: {
			...state,
			toolCalls: existingIdx >= 0 ? state.toolCalls : state.toolCalls + 1,
			activeTool: step,
			steps,
			settled: false,
			settledAborted: false,
		},
		changed: true,
		shouldStopForMaxTurns: false,
	};
}

function reduceToolExecutionEnd(
	state: SubagentStreamState,
	event: Record<string, unknown>,
): SubagentStreamReduction {
	const id = typeof event.toolCallId === "string" ? event.toolCallId : "";
	const nextStatus = event.isError === true ? "error" : "done";
	let matched = false;
	const steps = state.steps.map((item) => {
		if (id && item.id === id) {
			matched = true;
			return { ...item, status: nextStatus } as SubagentToolStep;
		}
		return item;
	});
	const activeTool =
		state.activeTool && (!id || state.activeTool.id === id) ? undefined : state.activeTool;
	return {
		state: { ...state, activeTool, steps },
		changed: matched || activeTool !== state.activeTool,
		shouldStopForMaxTurns: false,
	};
}

function reduceAssistantMessageEnd(
	state: SubagentStreamState,
	message: Record<string, unknown>,
): SubagentStreamReduction {
	const text = extractAssistantTextFromBlocks(message.content);
	const usage = addSubagentUsage(state.usage, message.usage);
	const reportedModel =
		typeof message.model === "string" && message.model.trim()
			? message.model.trim()
			: state.reportedModel;
	const stopReason = typeof message.stopReason === "string" ? message.stopReason : state.stopReason;
	const errorMessage =
		typeof message.errorMessage === "string" && message.errorMessage.trim()
			? message.errorMessage.trim()
			: state.errorMessage;
	return {
		state: {
			...state,
			assistantMessages: state.assistantMessages + 1,
			usage,
			finalOutput: text || state.finalOutput,
			reportedModel,
			stopReason,
			errorMessage,
		},
		changed: true,
		shouldStopForMaxTurns: false,
	};
}

const RUN_START_EVENTS = new Set(["agent_start", "turn_start", "message_start"]);
const unchanged = (state: SubagentStreamState): SubagentStreamReduction => ({
	state, changed: false, shouldStopForMaxTurns: false,
});

function reduceTurnEnd(state: SubagentStreamState): SubagentStreamReduction {
	const turns = state.turns + 1;
	const shouldStopForMaxTurns =
		turns > state.maxTurns || (turns === state.maxTurns && state.stopReason !== "stop");
	return { state: { ...state, turns }, changed: true, shouldStopForMaxTurns };
}

function reduceLifecycleEvent(state: SubagentStreamState, type: string, event: Record<string, unknown>): SubagentStreamReduction {
	if (type === "agent_settled") {
		const next = { ...state, activeTool: undefined, settled: true, settledAborted: event.aborted === true };
		return { state: next, changed: state.activeTool !== undefined, shouldStopForMaxTurns: false };
	}
	return state.settled && RUN_START_EVENTS.has(type)
		? unchanged({ ...state, settled: false, settledAborted: false })
		: unchanged(state);
}

/**
 * Чистый редьюсер NDJSON-событий дочернего процесса `pi --mode json`.
 */
export function reduceSubagentJsonEvent(
	state: SubagentStreamState,
	rawEvent: unknown,
): SubagentStreamReduction {
	const event = asRecord(rawEvent);
	const type = typeof event?.type === "string" ? event.type : "";
	if (!event || !type) return unchanged(state);
	if (type === "tool_execution_start") return reduceToolExecutionStart(state, event);
	if (type === "tool_execution_end") return reduceToolExecutionEnd(state, event);
	if (type === "message_end") {
		const message = asRecord(event.message);
		return message?.role === "assistant" ? reduceAssistantMessageEnd(state, message) : unchanged(state);
	}
	if (type === "turn_end") return reduceTurnEnd(state);
	return reduceLifecycleEvent(state, type, event);
}

export interface FormatSubagentReportInput {
	readonly status: Exclude<SubagentRunStatus, "running">;
	readonly finalOutput: string;
	readonly maxTurns: number;
	readonly exitCode?: number | null;
	readonly errorMessage?: string;
	readonly stderr?: string;
	readonly persistOutput: (fullText: string) => string;
}

export interface FormattedSubagentReport {
	readonly text: string;
	readonly persistedOutputPath?: string;
	readonly totalOutputChars: number;
}

function buildPersistedOutputBlock(fullText: string, filePath: string): string {
	const preview = fullText.slice(0, SPILL_PREVIEW_CHARS);
	const omitted = fullText.length - preview.length;
	return [
		"<persisted-output>",
		`Subagent output exceeded ${MAX_INLINE_OUTPUT_CHARS.toLocaleString("en-US")} characters (${fullText.length.toLocaleString("en-US")} chars total).`,
		`Full output saved to: ${filePath}`,
		`Preview (first ${preview.length.toLocaleString("en-US")} chars; ${omitted.toLocaleString("en-US")} chars omitted):`,
		"",
		preview,
		"</persisted-output>",
	].join("\n");
}

function applyOutputSpill(
	rawText: string,
	persistOutput: (fullText: string) => string,
): FormattedSubagentReport {
	if (rawText.length <= MAX_INLINE_OUTPUT_CHARS) {
		return { text: rawText, totalOutputChars: rawText.length };
	}
	const filePath = persistOutput(rawText);
	return {
		text: buildPersistedOutputBlock(rawText, filePath),
		persistedOutputPath: filePath,
		totalOutputChars: rawText.length,
	};
}

/**
 * Формирует итоговый текст ответа `Subagent` для родительского хода:
 * добавляет заметку о лимите ходов / диагностику сбоя и сбрасывает отчёты > 100 000 символов в файл.
 */
export function formatSubagentFinalReport(
	input: FormatSubagentReportInput,
): FormattedSubagentReport {
	const trimmedOutput = input.finalOutput.trim();

	if (input.status === "max-turns") {
		const notice = `[Subagent stopped after reaching the maximum limit of ${input.maxTurns} turns. Returned work gathered so far.]`;
		const combined = trimmedOutput ? `${trimmedOutput}\n\n${notice}` : notice;
		return applyOutputSpill(combined, input.persistOutput);
	}

	if (input.status === "aborted") {
		const notice = "[Subagent was aborted before completing.]";
		const combined = trimmedOutput ? `${trimmedOutput}\n\n${notice}` : notice;
		return applyOutputSpill(combined, input.persistOutput);
	}

	if (input.status === "failed") {
		const parts: string[] = [];
		const reasonParts: string[] = [];
		if (typeof input.exitCode === "number" && input.exitCode !== 0) {
			reasonParts.push(`exit code ${input.exitCode}`);
		}
		if (input.errorMessage?.trim()) {
			reasonParts.push(input.errorMessage.trim());
		}
		parts.push(
			reasonParts.length > 0
				? `Subagent failed (${reasonParts.join(": ")}).`
				: "Subagent failed.",
		);
		const stderrTrimmed = input.stderr?.trim();
		if (stderrTrimmed) {
			parts.push(`stderr:\n${stderrTrimmed.slice(0, 2000)}`);
		}
		if (trimmedOutput) {
			parts.push(`Partial output:\n${trimmedOutput}`);
		}
		return applyOutputSpill(parts.join("\n\n"), input.persistOutput);
	}

	const body = trimmedOutput || "(Subagent completed with no text output.)";
	return applyOutputSpill(body, input.persistOutput);
}
