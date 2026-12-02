import type { Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { evictSettledOrOldest } from "./core.ts";
import { chromePainter, nestedCountPainter, nestedTitlePainter } from "./palette.ts";

const SUMMARY_KEY = Symbol.for("pi-compact-tools.nested-summaries.v1");
const MAX_PARENTS = 2_000;
const MAX_CALLS = 256;
const MAX_NAME_LENGTH = 256;
const MAX_ID_LENGTH = 1_024;

type CallStatus = "ok" | "error" | "unfinished";
interface NestedCall {
	readonly name: string;
	readonly status: CallStatus;
}

interface ParentSummary {
	readonly calls: Map<string, NestedCall>;
	partial: boolean;
	finished: boolean;
	live: boolean;
	revision: object;
}

interface NestedEvent {
	readonly toolCallId: string;
	readonly toolName: string;
	readonly parentToolCallId?: string;
	readonly isError?: boolean;
	readonly result?: unknown;
}

interface PersistedNestedCall {
	readonly id: string;
	readonly name: string;
	readonly status: CallStatus;
}

interface NestedToolGroup {
	readonly name: string;
	readonly calls: NestedCall[];
}

function isValidPersistedStatus(value: unknown): value is CallStatus {
	return value === "ok" || value === "error" || value === "unfinished";
}

function parsePersistedCall(raw: unknown): PersistedNestedCall | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const rec = raw as { id?: unknown; name?: unknown; status?: unknown };
	if (typeof rec.id !== "string" || rec.id.length > MAX_ID_LENGTH) return undefined;
	if (typeof rec.name !== "string" || rec.name.length > MAX_NAME_LENGTH) return undefined;
	if (!isValidPersistedStatus(rec.status)) return undefined;
	return { id: rec.id, name: rec.name, status: rec.status };
}

function isCodemodeResultWithNestedCalls(
	message: unknown,
): message is {
	toolCallId: string;
	nestedCalls: { calls: unknown[]; complete?: unknown };
} {
	if (!message || typeof message !== "object") return false;
	const rec = message as {
		role?: unknown;
		toolName?: unknown;
		toolCallId?: unknown;
		nestedCalls?: { calls?: unknown };
	};
	return (
		rec.role === "toolResult" &&
		rec.toolName === "codemode" &&
		typeof rec.toolCallId === "string" &&
		rec.toolCallId.length <= MAX_ID_LENGTH &&
		Array.isArray(rec.nestedCalls?.calls)
	);
}

function markPartial(summary: ParentSummary): void {
	if (!summary.partial) {
		summary.partial = true;
		summary.revision = {};
	}
}

function isValidEventIdentity(event: NestedEvent): boolean {
	return (
		typeof event.toolCallId === "string" &&
		typeof event.toolName === "string" &&
		event.toolCallId.length <= MAX_ID_LENGTH &&
		event.toolName.length <= MAX_NAME_LENGTH
	);
}

function groupNestedCalls(calls: Iterable<NestedCall>): NestedToolGroup[] {
	const groups: NestedToolGroup[] = [];
	const byTool = new Map<string, NestedToolGroup>();
	for (const call of calls) {
		let group = byTool.get(call.name);
		if (!group) {
			group = { name: call.name, calls: [] };
			byTool.set(call.name, group);
			groups.push(group);
		}
		group.calls.push(call);
	}
	const editIndex = groups.findIndex((group) => group.name === "edit");
	if (editIndex >= 0) groups.push(...groups.splice(editIndex, 1));
	return groups;
}

function sanitizeNestedToolName(rawName: string): string {
	return (
		stripTerminalSequences(rawName)
			.replace(/[\x00-\x20\x7f-\x9f]/gu, " ")
			.replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/gu, "")
			.trim() || "tool"
	);
}

function formatNestedGroup(group: NestedToolGroup, theme: Theme): string {
	const title = nestedTitlePainter(theme);
	const chrome = chromePainter(theme);
	const success = nestedCountPainter(theme, "success");
	const error = nestedCountPainter(theme, "error");
	const warning = nestedCountPainter(theme, "warning");

	const name = sanitizeNestedToolName(group.name);
	const successes = group.calls.filter((call) => call.status === "ok").length;
	const failures = group.calls.filter((call) => call.status === "error").length;
	const unfinished = group.calls.filter((call) => call.status === "unfinished").length;
	const counts = [successes ? success(String(successes)) : "", failures ? error(String(failures)) : ""].filter(
		Boolean,
	);
	const settled = counts.length > 0;
	if (!settled) counts.push(warning(String(unfinished)));
	const suffix = settled && unfinished ? chrome(" ") + warning(`${unfinished} unfinished`) : "";
	return title(name) + chrome(" ") + counts.join(chrome(" ")) + suffix;
}

/**
 * Ведёт ограниченную учётную сводку вложенных вызовов `codemode` без удержания аргументов или результатов.
 */
export class NestedCallSummaries {
	private readonly summaries: Map<string, ParentSummary>;

	constructor() {
		const holder = globalThis as Record<symbol, Map<string, ParentSummary> | undefined>;
		let shared = holder[SUMMARY_KEY];
		if (!shared) {
			shared = new Map();
			holder[SUMMARY_KEY] = shared;
		}
		this.summaries = shared;
	}

	clear(): void {
		this.summaries.clear();
	}

	begin(id: string, name: string): void {
		if (name !== "codemode" || id.length > MAX_ID_LENGTH) return;
		this.summaries.delete(id);
		this.summaries.set(id, {
			calls: new Map(),
			partial: false,
			finished: false,
			live: true,
			revision: {},
		});
		this.trim();
	}

	finish(id: string): void {
		const summary = this.summaries.get(id);
		if (summary) {
			summary.finished = true;
			summary.revision = {};
		}
	}

	revision(id: string): object | undefined {
		return this.summaries.get(id)?.revision;
	}

	private root(parent: string): string | undefined {
		let id = parent;
		while (id) {
			if (this.summaries.has(id)) return id;
			const slash = id.lastIndexOf("/");
			if (slash < 0) return undefined;
			id = id.slice(0, slash);
		}
		return undefined;
	}

	note(event: NestedEvent, ended: boolean): boolean {
		if (typeof event.parentToolCallId !== "string" || event.parentToolCallId.length > MAX_ID_LENGTH) {
			return false;
		}
		const root = this.root(event.parentToolCallId);
		const summary = root === undefined ? undefined : this.summaries.get(root);
		if (!summary) return false;
		if (!isValidEventIdentity(event)) {
			markPartial(summary);
			return summary.finished;
		}
		const previous = summary.calls.get(event.toolCallId);
		if (!ended && previous) return false;
		if (!previous && summary.calls.size >= MAX_CALLS) {
			markPartial(summary);
			return summary.finished;
		}
		const status: CallStatus = ended ? (event.isError ? "error" : "ok") : "unfinished";
		if (previous?.name === event.toolName && previous.status === status) return false;
		summary.calls.set(event.toolCallId, { name: event.toolName, status });
		summary.live = true;
		summary.revision = {};
		return summary.finished;
	}

	restore(message: unknown): boolean {
		if (!isCodemodeResultWithNestedCalls(message)) return false;
		const existing = this.summaries.get(message.toolCallId);
		if (existing?.live && existing.calls.size > 0) return false;

		const summary: ParentSummary = {
			calls: new Map(),
			partial: message.nestedCalls.complete !== true,
			finished: true,
			live: false,
			revision: {},
		};
		let inspected = 0;
		for (const item of message.nestedCalls.calls) {
			if (inspected++ >= MAX_CALLS) {
				summary.partial = true;
				break;
			}
			const parsed = parsePersistedCall(item);
			if (!parsed) {
				summary.partial = true;
				continue;
			}
			if (!summary.calls.has(parsed.id) && summary.calls.size >= MAX_CALLS) {
				summary.partial = true;
				break;
			}
			summary.calls.set(parsed.id, { name: parsed.name, status: parsed.status });
		}
		this.summaries.set(message.toolCallId, summary);
		this.trim();
		return true;
	}

	restoreBranch(entries: readonly unknown[]): void {
		for (const entry of entries) {
			if (entry && typeof entry === "object") {
				this.restore((entry as { message?: unknown }).message);
			}
		}
	}

	format(id: string, theme: Theme, _expanded = false): string | undefined {
		const summary = this.summaries.get(id);
		if (!summary || (summary.calls.size === 0 && !summary.partial)) return undefined;
		const chrome = chromePainter(theme);
		const warning = nestedCountPainter(theme, "warning");
		const groups = groupNestedCalls(summary.calls.values());
		const parts = groups.map((group) => formatNestedGroup(group, theme));
		const partial =
			summary.partial || [...summary.calls.values()].some((call) => call.status === "unfinished");
		const partialSuffix = partial ? (parts.length ? " " : "") + warning("(partial)") : "";
		return parts.join(chrome(" · ")) + partialSuffix;
	}

	private trim(): void {
		evictSettledOrOldest(this.summaries, MAX_PARENTS, (summary) => summary.finished);
	}
}
