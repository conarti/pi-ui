export const DEFAULT_MAX_TURNS = 200;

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

interface SubagentStreamReduction {
	readonly state: SubagentStreamState;
	readonly changed: boolean;
	readonly shouldStopForMaxTurns: boolean;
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

function readStringField(
	args: Record<string, unknown> | undefined,
	keys: readonly string[],
): string {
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
function summarizeSubagentToolCall(toolName: string, rawArgs: unknown): string {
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
		if (pattern && target) {
			return `${toolName} ${clipSingleLine(pattern, 32)} in ${clipSingleLine(target, 32)}`;
		}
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

function unchanged(state: SubagentStreamState): SubagentStreamReduction {
	return {
		state,
		changed: false,
		shouldStopForMaxTurns: false,
	};
}

function reduceTurnEnd(state: SubagentStreamState): SubagentStreamReduction {
	const turns = state.turns + 1;
	const shouldStopForMaxTurns =
		turns > state.maxTurns || (turns === state.maxTurns && state.stopReason !== "stop");
	return { state: { ...state, turns }, changed: true, shouldStopForMaxTurns };
}

function reduceLifecycleEvent(
	state: SubagentStreamState,
	type: string,
	event: Record<string, unknown>,
): SubagentStreamReduction {
	if (type === "agent_settled") {
		return {
			state: {
				...state,
				activeTool: undefined,
				settled: true,
				settledAborted: event.aborted === true,
			},
			changed: state.activeTool !== undefined,
			shouldStopForMaxTurns: false,
		};
	}
	if (state.settled && RUN_START_EVENTS.has(type)) {
		return unchanged({ ...state, settled: false, settledAborted: false });
	}
	return unchanged(state);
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
		return message?.role === "assistant"
			? reduceAssistantMessageEnd(state, message)
			: unchanged(state);
	}
	if (type === "turn_end") return reduceTurnEnd(state);
	return reduceLifecycleEvent(state, type, event);
}
