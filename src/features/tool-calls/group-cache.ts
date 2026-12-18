import {
	AssistantMessageComponent,
	ToolExecutionComponent,
	type AgentToolResult,
} from "@earendil-works/pi-coding-agent";
import { Spacer, Text } from "@earendil-works/pi-tui";
import { isHostComponentKind } from "../../shared/host-tui-tree.ts";
import { classifyIntermediateMetricsNode } from "../context-inspector/index.ts";
import {
	asRecordArgs,
	resolveToolBucket,
	type GroupCandidateNode,
	type GroupStyle,
} from "./group-core.ts";
import {
	classifyExploration,
	exploreActions,
	hasImageContent,
	pathOf,
	type ExploreAction,
	type LookKind,
} from "./invocation.ts";
import type { ToolDensity } from "./types.ts";

export interface ToolRowLike {
	toolName: string;
	toolCallId: string;
	args: unknown;
	result?: AgentToolResult<unknown> & { isError?: boolean; durationMs?: number };
	isPartial: boolean;
	expanded: boolean;
	outputPad?: number;
	render(width: number): string[];
	handleMouse?(event: unknown): unknown;
	invalidate(): void;
	setExpanded?(expanded: boolean): void;
}

export type CanRun = (row: ToolRowLike) => boolean;

export type SkillRowClassifier = (
	row: ToolRowLike,
	cwd: string,
) => { readonly isError?: boolean } | undefined;

export function isSettledRow(row: ToolRowLike): boolean {
	return Boolean(row.result) && !row.isPartial;
}

export function rowArgsFingerprint(row: ToolRowLike): string {
	const a = asRecordArgs(row.args);
	const cmd = typeof a.command === "string" ? a.command : "";
	const pat = typeof a.pattern === "string" ? a.pattern : "";
	return `${pathOf(a)}\0${cmd}\0${pat}`;
}

const kindsCache = new WeakMap<
	object,
	{ args: unknown; fingerprint: string; kind: LookKind | undefined }
>();

export function kindOf(row: ToolRowLike): LookKind | undefined {
	const cached = kindsCache.get(row);
	if (cached && cached.args === row.args && isSettledRow(row)) return cached.kind;
	const fingerprint = rowArgsFingerprint(row);
	if (cached && cached.args === row.args && cached.fingerprint === fingerprint) return cached.kind;
	const kind = classifyExploration(row.toolName, asRecordArgs(row.args));
	kindsCache.set(row, { args: row.args, fingerprint, kind });
	return kind;
}

const explorationsCache = new WeakMap<object, { args: unknown; actions: ExploreAction[] | undefined }>();

export function exploreOf(row: ToolRowLike): ExploreAction[] | undefined {
	const cached = explorationsCache.get(row);
	if (cached && cached.args === row.args) return cached.actions;
	const actions = exploreActions(row.toolName, asRecordArgs(row.args));
	explorationsCache.set(row, { args: row.args, actions });
	return actions;
}

const imageResultCache = new WeakMap<object, boolean>();

function hasCachedImageContent(result: ToolRowLike["result"]): boolean {
	if (!result || typeof result !== "object") return false;
	const cached = imageResultCache.get(result);
	if (cached !== undefined) return cached;
	const computed = hasImageContent(result);
	imageResultCache.set(result, computed);
	return computed;
}

interface AssistantNodeLike {
	isStreaming?: boolean;
	thinkingVisibilityOverrides?: Map<number, boolean>;
	lastMessage?: { content?: Array<{ type: string; text?: string; thinking?: string }> };
}

function hasExpandedThinkingOverride(assistant: AssistantNodeLike): boolean {
	if (!assistant.thinkingVisibilityOverrides) return false;
	for (const hidden of assistant.thinkingVisibilityOverrides.values()) {
		if (hidden === false) return true;
	}
	return false;
}

function unexpandedTextlessAssistant(child: unknown): AssistantNodeLike | undefined {
	if (!isHostComponentKind(child, AssistantMessageComponent)) return undefined;
	const assistant = child as AssistantNodeLike;
	if (assistant.isStreaming || hasExpandedThinkingOverride(assistant)) return undefined;
	const content = assistant.lastMessage?.content ?? [];
	if (content.some((block) => block.type === "text" && block.text?.trim())) return undefined;
	return assistant;
}

export function isThinkingOnlyAssistant(child: unknown): boolean {
	const assistant = unexpandedTextlessAssistant(child);
	if (!assistant) return false;
	const content = assistant.lastMessage?.content ?? [];
	return content.some((block) => block.type === "thinking" && block.thinking?.trim());
}

interface CachedToolClassification {
	readonly style: GroupStyle;
	readonly density: ToolDensity;
	readonly cwd: string;
	readonly args: unknown;
	readonly result: unknown;
	readonly candidate: GroupCandidateNode<unknown, ToolRowLike>;
}

const settledToolCandidateCache = new WeakMap<object, CachedToolClassification>();

export interface TranscriptClassifyContext {
	readonly style: GroupStyle;
	readonly density: ToolDensity;
	readonly cwd: string;
	readonly classifySkill: SkillRowClassifier;
}

function classifyToolChild(
	child: object,
	row: ToolRowLike,
	ctx: TranscriptClassifyContext,
): GroupCandidateNode<unknown, ToolRowLike> {
	const { style, density, cwd, classifySkill } = ctx;
	const settled = isSettledRow(row);
	if (settled) {
		const cached = settledToolCandidateCache.get(child);
		if (
			cached &&
			cached.style === style &&
			cached.density === density &&
			cached.cwd === cwd &&
			cached.args === row.args &&
			cached.result === row.result
		) {
			return cached.candidate;
		}
	}
	const agentSkill = classifySkill(row, cwd);
	const bucket = resolveToolBucket({
		toolName: row.toolName,
		hasImage: hasCachedImageContent(row.result),
		lookKind: kindOf(row),
		hasExploreActions: exploreOf(row) !== undefined,
		isAgentSkill: agentSkill !== undefined,
		isAgentSkillError: agentSkill?.isError,
		style,
		density,
	});
	const candidate: GroupCandidateNode<unknown, ToolRowLike> =
		bucket !== undefined ? { kind: "tool", node: child, row, bucket } : { kind: "other", node: child };
	if (settled) {
		settledToolCandidateCache.set(child, {
			style,
			density,
			cwd,
			args: row.args,
			result: row.result,
			candidate,
		});
	}
	return candidate;
}

export function classifyTranscriptChild(
	child: unknown,
	ctx: TranscriptClassifyContext,
): GroupCandidateNode<unknown, ToolRowLike> {
	if (isHostComponentKind(child, ToolExecutionComponent)) {
		const row = child as ToolRowLike;
		return classifyToolChild(row, row, ctx);
	}
	if (isHostComponentKind(child, Spacer)) {
		return { kind: "foldable", node: child, isThinkingOnly: false, isSpacer: true };
	}
	if (isHostComponentKind(child, Text)) {
		return { kind: "foldable", node: child, isThinkingOnly: false, isSpacer: false };
	}
	const metricsKind = classifyIntermediateMetricsNode(child);
	if (metricsKind !== undefined) {
		return { kind: "metrics", node: child, displayable: metricsKind === "displayable" };
	}
	const textlessAssistant = unexpandedTextlessAssistant(child);
	if (textlessAssistant !== undefined) {
		const content = textlessAssistant.lastMessage?.content ?? [];
		const isThinkingOnly = content.some((block) => block.type === "thinking" && block.thinking?.trim());
		return { kind: "foldable", node: child, isThinkingOnly, isSpacer: false };
	}
	return { kind: "other", node: child };
}

export interface ChildGroupingSnapshot {
	readonly node: unknown;
	readonly kind: "other" | "tool" | "assistant";
	readonly args?: unknown;
	readonly fingerprint?: string;
	readonly result?: unknown;
	readonly isPartial?: boolean;
	readonly expanded?: boolean;
	readonly isStreaming?: boolean;
	readonly lastMessage?: unknown;
	readonly hasExpandedThinking?: boolean;
}

export interface GroupedLayoutCache {
	readonly chat: object;
	readonly tui: object;
	readonly style: GroupStyle;
	readonly density: ToolDensity;
	readonly cwd: string;
	readonly revision: number;
	readonly snapshots: readonly ChildGroupingSnapshot[];
	readonly grouped: unknown[];
}

const settledSnapshotCache = new WeakMap<object, ChildGroupingSnapshot>();

export function captureChildGroupingSnapshot(child: unknown): ChildGroupingSnapshot {
	if (typeof child === "object" && child !== null) {
		const cached = settledSnapshotCache.get(child);
		if (cached && matchesChildGroupingSnapshot(child, cached)) {
			return cached;
		}
	}
	if (isHostComponentKind(child, ToolExecutionComponent)) {
		const row = child as ToolRowLike;
		const settled = isSettledRow(row);
		const snap: ChildGroupingSnapshot = {
			node: child,
			kind: "tool",
			args: row.args,
			fingerprint: settled ? undefined : rowArgsFingerprint(row),
			result: row.result,
			isPartial: row.isPartial,
			expanded: row.expanded,
		};
		if (settled) settledSnapshotCache.set(row, snap);
		return snap;
	}
	if (isHostComponentKind(child, AssistantMessageComponent)) {
		const assistant = child as AssistantNodeLike;
		const isStreaming = Boolean(assistant.isStreaming);
		const snap: ChildGroupingSnapshot = {
			node: child,
			kind: "assistant",
			isStreaming,
			lastMessage: isStreaming ? undefined : assistant.lastMessage,
			hasExpandedThinking: isStreaming ? undefined : hasExpandedThinkingOverride(assistant),
		};
		if (!isStreaming && typeof child === "object" && child !== null) {
			settledSnapshotCache.set(child, snap);
		}
		return snap;
	}
	const snap: ChildGroupingSnapshot = { node: child, kind: "other" };
	if (typeof child === "object" && child !== null) {
		settledSnapshotCache.set(child, snap);
	}
	return snap;
}

function matchesChildGroupingSnapshot(child: unknown, snap: ChildGroupingSnapshot): boolean {
	if (snap.node !== child) return false;
	if (snap.kind === "tool") {
		const row = child as ToolRowLike;
		return (
			row.args === snap.args &&
			row.result === snap.result &&
			row.isPartial === snap.isPartial &&
			row.expanded === snap.expanded &&
			(snap.fingerprint === undefined || rowArgsFingerprint(row) === snap.fingerprint)
		);
	}
	if (snap.kind === "assistant") {
		const assistant = child as AssistantNodeLike;
		const isStreaming = Boolean(assistant.isStreaming);
		if (isStreaming !== snap.isStreaming) return false;
		if (isStreaming) return true;
		return (
			assistant.lastMessage === snap.lastMessage &&
			hasExpandedThinkingOverride(assistant) === snap.hasExpandedThinking
		);
	}
	return true;
}

export function matchesGroupedLayoutCache(
	cache: GroupedLayoutCache | undefined,
	input: {
		readonly chat: object;
		readonly tui: object;
		readonly style: GroupStyle;
		readonly density: ToolDensity;
		readonly cwd: string;
		readonly revision: number;
		readonly children: readonly unknown[];
	},
): boolean {
	if (
		!cache ||
		cache.chat !== input.chat ||
		cache.tui !== input.tui ||
		cache.style !== input.style ||
		cache.density !== input.density ||
		cache.cwd !== input.cwd ||
		cache.revision !== input.revision ||
		cache.snapshots.length !== input.children.length
	) {
		return false;
	}
	for (let i = 0; i < input.children.length; i += 1) {
		if (!matchesChildGroupingSnapshot(input.children[i], cache.snapshots[i]!)) {
			return false;
		}
	}
	return true;
}
