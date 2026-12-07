import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import {
	classifyExploration,
	countDiffChangesFromResult,
	pathOf,
	type LookKind,
} from "./invocation.ts";
import type { ToolArgs, ToolDensity } from "./types.ts";

export type GroupStyle = "density" | "classic-rows" | "exploration-tail";
export type GroupBucket = "all" | "explore" | "edit" | "command" | "custom" | "skill" | "skill-error";

export interface ExplorationRowInput {
	readonly toolName: string;
	readonly toolCallId: string;
	readonly args: unknown;
	readonly result?: { readonly isError?: boolean } | undefined;
	readonly isPartial: boolean;
}

export interface DensityExplorationCounts {
	readonly files: number;
	readonly searches: number;
	readonly directories: number;
}

export interface DensityGroupSummary {
	readonly summary: string;
	readonly changes?: { readonly added: number; readonly removed: number };
}

const CLASSIC_PHRASES: ReadonlyArray<{
	readonly kind: LookKind;
	readonly running: string;
	readonly done: string;
	readonly singular: string;
	readonly plural: string;
}> = [
	{ kind: "search", running: "searching for", done: "searched for", singular: "pattern", plural: "patterns" },
	{ kind: "read", running: "reading", done: "read", singular: "file", plural: "files" },
	{ kind: "list", running: "listing", done: "listed", singular: "directory", plural: "directories" },
];

export function asRecordArgs(raw: unknown): ToolArgs {
	return typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as ToolArgs) : {};
}

export function countExploration(rows: readonly ExplorationRowInput[]): DensityExplorationCounts {
	const readPaths = new Set<string>();
	let unnamedReads = 0;
	let searches = 0;
	let directories = 0;

	for (const row of rows) {
		const args = asRecordArgs(row.args);
		const kind = classifyExploration(row.toolName, args);
		if (kind === "read") {
			if (row.toolName === "read") {
				const p = pathOf(args).trim();
				if (p) readPaths.add(p);
				else unnamedReads += 1;
			} else {
				unnamedReads += 1;
			}
		} else if (kind === "search") {
			searches += 1;
		} else if (kind === "list") {
			directories += 1;
		}
	}

	return {
		files: readPaths.size + unnamedReads,
		searches,
		directories,
	};
}

export function formatExploredSummary<TRow extends ExplorationRowInput>(
	rows: readonly TRow[],
	canRun: (row: TRow) => boolean = () => true,
): string {
	const { files, searches, directories } = countExploration(rows);
	const running = rows.some((row) => (!row.result || row.isPartial) && canRun(row));
	const verb = running ? "Exploring" : "Explored";
	const parts: string[] = [];
	if (files > 0) parts.push(`${files} ${files === 1 ? "file" : "files"}`);
	if (searches > 0) parts.push(`${searches} ${searches === 1 ? "search" : "searches"}`);
	if (directories > 0) {
		parts.push(`${directories} ${directories === 1 ? "directory" : "directories"}`);
	}
	return parts.length > 0 ? `${verb} ${parts.join(", ")}` : verb;
}

interface GroupedCategoryAccumulator<TRow> {
	readonly editedPaths: Set<string>;
	unnamedEdits: number;
	commandCount: number;
	customCount: number;
	totalAdded: number;
	totalRemoved: number;
	readonly exploreRows: TRow[];
}

function accumulateGroupRow<
	TRow extends ExplorationRowInput & {
		result?: AgentToolResult<unknown> & { isError?: boolean };
	},
>(acc: GroupedCategoryAccumulator<TRow>, row: TRow): void {
	const args = asRecordArgs(row.args);
	if (classifyExploration(row.toolName, args) !== undefined) {
		acc.exploreRows.push(row);
		return;
	}
	if (row.toolName === "edit" || row.toolName === "write") {
		const p = pathOf(args).trim();
		if (p) acc.editedPaths.add(p);
		else acc.unnamedEdits += 1;
		if (row.result && !row.isPartial && !row.result.isError) {
			const diff = countDiffChangesFromResult(row.toolName, args, row.result);
			acc.totalAdded += diff.changes.added;
			acc.totalRemoved += diff.changes.removed;
		}
		return;
	}
	if (row.toolName === "bash" || row.toolName === "powershell" || row.toolName === "codemode") {
		acc.commandCount += 1;
		return;
	}
	acc.customCount += 1;
}

function buildExplorationClause(
	counts: DensityExplorationCounts,
	isFirstClause: boolean,
	running: boolean,
): string | undefined {
	const { files, searches, directories } = counts;
	if (files + searches + directories === 0) return undefined;
	const parts: string[] = [];
	if (files > 0) parts.push(`${files} ${files === 1 ? "file" : "files"}`);
	if (searches > 0) parts.push(`${searches} ${searches === 1 ? "search" : "searches"}`);
	if (directories > 0) {
		parts.push(`${directories} ${directories === 1 ? "directory" : "directories"}`);
	}
	const verb = isFirstClause
		? running
			? "Exploring"
			: "Explored"
		: running
			? "exploring"
			: "explored";
	return `${verb} ${parts.join(", ")}`;
}

function buildMixedGroupClauses<TRow extends ExplorationRowInput>(
	acc: GroupedCategoryAccumulator<TRow>,
	editCount: number,
	running: boolean,
): string[] {
	const clauses: string[] = [];
	if (editCount > 0) {
		clauses.push(`${running ? "Editing" : "Edited"} ${editCount} ${editCount === 1 ? "file" : "files"}`);
	}
	if (acc.commandCount > 0) {
		const verb = clauses.length === 0 ? (running ? "Running" : "Ran") : running ? "running" : "ran";
		clauses.push(`${verb} ${acc.commandCount} ${acc.commandCount === 1 ? "command" : "commands"}`);
	}
	const expClause = buildExplorationClause(countExploration(acc.exploreRows), clauses.length === 0, running);
	if (expClause) clauses.push(expClause);
	if (acc.customCount > 0) {
		const verb = clauses.length === 0 ? (running ? "Calling" : "Called") : "called";
		clauses.push(`${verb} ${acc.customCount} ${acc.customCount === 1 ? "tool" : "tools"}`);
	}
	return clauses;
}

/**
 * Сводит произвольную группу вызовов инструментов (`Compact`, `Grouped`, `Balanced`)
 * в единую строку с агрегированными счётками правок `+added -removed`.
 */
export function formatAllGroupedSummary<
	TRow extends ExplorationRowInput & {
		result?: AgentToolResult<unknown> & { isError?: boolean };
	},
>(
	rows: readonly TRow[],
	canRun: (row: TRow) => boolean = () => true,
): DensityGroupSummary {
	const running = rows.some((row) => (!row.result || row.isPartial) && canRun(row));
	const acc: GroupedCategoryAccumulator<TRow> = {
		editedPaths: new Set(),
		unnamedEdits: 0,
		commandCount: 0,
		customCount: 0,
		totalAdded: 0,
		totalRemoved: 0,
		exploreRows: [],
	};
	for (const row of rows) accumulateGroupRow(acc, row);

	const editCount = acc.editedPaths.size + acc.unnamedEdits;
	if (editCount === 0 && acc.commandCount === 0 && acc.customCount === 0) {
		return { summary: formatExploredSummary(rows, canRun) };
	}

	const clauses = buildMixedGroupClauses(acc, editCount, running);
	return {
		summary: clauses.join(", "),
		changes:
			acc.totalAdded > 0 || acc.totalRemoved > 0
				? { added: acc.totalAdded, removed: acc.totalRemoved }
				: undefined,
	};
}

export function countClassicGroup(
	rows: readonly ExplorationRowInput[],
	resolveKind: (row: ExplorationRowInput) => LookKind | undefined = (row) =>
		classifyExploration(row.toolName, asRecordArgs(row.args)),
): Record<LookKind, number> {
	const counts: Record<LookKind, number> = { search: 0, read: 0, list: 0 };
	const paths = new Set<string>();
	let readCommands = 0;
	for (const row of rows) {
		const kind = resolveKind(row);
		if (kind === "read" && row.toolName === "read") paths.add(pathOf(asRecordArgs(row.args)));
		else if (kind === "read") readCommands++;
		else if (kind) counts[kind]++;
	}
	counts.read = paths.size > 0 ? paths.size : readCommands;
	return counts;
}

export function summarizeClassicGroup<TRow extends ExplorationRowInput>(
	rows: readonly TRow[],
	bold: (text: string) => string = (text) => text,
	isRowRunning: (row: TRow) => boolean = (row) => !row.result || row.isPartial,
	resolveKind?: (row: ExplorationRowInput) => LookKind | undefined,
): string {
	const counts = countClassicGroup(rows, resolveKind);
	const running = rows.some((row) => isRowRunning(row));
	const text = CLASSIC_PHRASES.filter((phrase) => counts[phrase.kind] > 0)
		.map((phrase) => {
			const count = counts[phrase.kind];
			const word = count === 1 ? phrase.singular : phrase.plural;
			return `${running ? phrase.running : phrase.done} ${bold(String(count))} ${word}`;
		})
		.join(", ");
	return text.charAt(0).toUpperCase() + text.slice(1);
}

export interface ToolBucketInput {
	readonly toolName: string;
	readonly hasImage: boolean;
	readonly lookKind?: LookKind;
	readonly hasExploreActions: boolean;
	readonly isAgentSkill?: boolean;
	readonly isAgentSkillError?: boolean;
	readonly style: GroupStyle;
	readonly density: ToolDensity;
}

function resolveGroupedDensityBucket(toolName: string, lookKind?: LookKind): GroupBucket {
	if (lookKind !== undefined) return "explore";
	if (toolName === "edit" || toolName === "write") return "edit";
	if (toolName === "bash" || toolName === "powershell" || toolName === "codemode") {
		return "command";
	}
	return "custom";
}

/**
 * Resolves the grouping bucket for a tool execution row under the active style and Tool Density preset.
 */
export function resolveToolBucket(input: ToolBucketInput): GroupBucket | undefined {
	if (input.isAgentSkill) {
		return input.isAgentSkillError ? "skill-error" : "skill";
	}
	if (input.hasImage || input.toolName === "subagent") return undefined;
	if (input.style === "exploration-tail") return input.hasExploreActions ? "explore" : undefined;
	if (input.style === "classic-rows") return input.lookKind !== undefined ? "explore" : undefined;
	if (input.density === "compact") return "all";
	if (input.density === "grouped") {
		return resolveGroupedDensityBucket(input.toolName, input.lookKind);
	}
	return input.lookKind !== undefined ? "explore" : undefined;
}

export interface GroupExpansionState {
	readonly expanded: boolean;
	readonly lastHostExpanded: boolean;
}

/**
 * Согласует собственное раскрытие группы с однородным переключением хоста (`Ctrl+O`),
 * не закрывая всю группу при сворачивании одной дочерней карточки.
 */
export function reconcileGroupExpansion(
	previous: GroupExpansionState | undefined,
	hostExpandedFlags: readonly boolean[],
): GroupExpansionState {
	const firstExpanded = hostExpandedFlags[0] ?? false;
	if (!previous) {
		return { expanded: firstExpanded, lastHostExpanded: firstExpanded };
	}
	const uniform = hostExpandedFlags.every((flag) => flag === firstExpanded);
	if (uniform && previous.lastHostExpanded !== firstExpanded) {
		return { expanded: firstExpanded, lastHostExpanded: firstExpanded };
	}
	return previous;
}

export function toggleGroupExpansion(state: GroupExpansionState): GroupExpansionState {
	return { ...state, expanded: !state.expanded };
}

export type GroupCandidateNode<TNode = unknown, TRow = TNode> =
	| {
			readonly kind: "tool";
			readonly node: TNode;
			readonly row: TRow;
			readonly bucket: GroupBucket;
	  }
	| {
			readonly kind: "foldable";
			readonly node: TNode;
			readonly isThinkingOnly: boolean;
			readonly isSpacer?: boolean;
	  }
	| {
			readonly kind: "metrics";
			readonly node: TNode;
			readonly displayable: boolean;
	  }
	| {
			readonly kind: "other";
			readonly node: TNode;
	  };

export type PartitionedTranscriptNode<TNode = unknown, TRow = TNode> =
	| {
			readonly kind: "single";
			readonly node: TNode;
	  }
	| {
			readonly kind: "group";
			readonly bucket: GroupBucket;
			readonly rows: readonly TRow[];
			readonly members: readonly TNode[];
			readonly foldedThinkingCount: number;
	  };

function findLastIndex<T>(items: readonly T[], predicate: (item: T) => boolean): number {
	for (let i = items.length - 1; i >= 0; i -= 1) {
		if (predicate(items[i]!)) return i;
	}
	return -1;
}

function hoistTrailingMetrics<TNode, TRow>(
	members: Array<GroupCandidateNode<TNode, TRow>>,
	pending: Array<GroupCandidateNode<TNode, TRow>>,
): {
	readonly nextMembers: Array<GroupCandidateNode<TNode, TRow>>;
	readonly nextPending: Array<GroupCandidateNode<TNode, TRow>>;
} {
	const hasPendingDisplayable = pending.some((item) => item.kind === "metrics" && item.displayable);
	if (hasPendingDisplayable) return { nextMembers: members, nextPending: pending };

	let hoistIdx = findLastIndex(members, (item) => item.kind === "metrics" && item.displayable);
	if (hoistIdx === -1 && !pending.some((item) => item.kind === "metrics")) {
		hoistIdx = findLastIndex(members, (item) => item.kind === "metrics");
	}
	if (hoistIdx === -1) return { nextMembers: members, nextPending: pending };

	const nextMembers = [...members];
	const [hoisted] = nextMembers.splice(hoistIdx, 1);
	const displacedMetrics = pending.filter((item) => item.kind === "metrics");
	if (displacedMetrics.length > 0) nextMembers.push(...displacedMetrics);
	const remainingPending = pending.filter((item) => item.kind !== "metrics");
	return {
		nextMembers,
		nextPending: [hoisted!, ...remainingPending],
	};
}

function shouldKeepSingleRowAsStandalone(
	style: GroupStyle,
	rowCount: number,
	hasLeadThought: boolean,
	bucket: GroupBucket | undefined,
): boolean {
	return (
		style === "density" &&
		rowCount === 1 &&
		!hasLeadThought &&
		bucket !== "skill" &&
		bucket !== "skill-error"
	);
}

function hasNonSpacerItems<TNode, TRow>(
	items: readonly GroupCandidateNode<TNode, TRow>[],
): boolean {
	return items.some((item) => !(item.kind === "foldable" && item.isSpacer));
}

/**
 * Partitions a flat list of transcript nodes into standalone cards and collapsed groups,
 * keeping trailing Response Metrics below groups and isolating agent skill rows.
 */
export function partitionTranscriptNodes<TNode, TRow = TNode>(
	candidates: readonly GroupCandidateNode<TNode, TRow>[],
	options: { readonly style: GroupStyle; readonly density: ToolDensity },
): PartitionedTranscriptNode<TNode, TRow>[] {
	const output: PartitionedTranscriptNode<TNode, TRow>[] = [];
	let rows: TRow[] = [];
	let members: Array<GroupCandidateNode<TNode, TRow>> = [];
	let pending: Array<GroupCandidateNode<TNode, TRow>> = [];
	let leadingThinking: Array<GroupCandidateNode<TNode, TRow>> = [];
	let currentBucket: GroupBucket | undefined;
	const allowLeadThinkingFold = options.style === "density" && options.density === "compact";

	const pushSingles = (items: ReadonlyArray<GroupCandidateNode<TNode, TRow>>) => {
		for (const item of items) output.push({ kind: "single", node: item.node });
	};

	const flush = () => {
		const hasLeadThought = leadingThinking.some(
			(item) => item.kind === "foldable" && item.isThinkingOnly,
		);
		if (shouldKeepSingleRowAsStandalone(options.style, rows.length, hasLeadThought, currentBucket)) {
			pushSingles(leadingThinking);
			pushSingles(members);
		} else if (rows.length > 0 && currentBucket !== undefined) {
			const hoisted = hoistTrailingMetrics(members, pending);
			pending = hoisted.nextPending;
			const combined = [...leadingThinking, ...hoisted.nextMembers];
			const foldedThinkingCount = combined.filter(
				(item) => item.kind === "foldable" && item.isThinkingOnly,
			).length;
			output.push({
				kind: "group",
				bucket: currentBucket,
				rows,
				members: combined.map((item) => item.node),
				foldedThinkingCount,
			});
		} else if (leadingThinking.length > 0) {
			pushSingles(leadingThinking);
		}
		rows = [];
		members = [];
		leadingThinking = [];
		currentBucket = undefined;
	};

	const prepareForSkillBucket = () => {
		if (currentBucket !== undefined && currentBucket !== "skill") flush();
		if (currentBucket === undefined && leadingThinking.length > 0) {
			pushSingles(leadingThinking);
			leadingThinking = [];
		}
		if (currentBucket === "skill" && hasNonSpacerItems(pending)) {
			flush();
			pushSingles(pending);
			pending = [];
		}
	};

	for (const item of candidates) {
		if (item.kind === "tool") {
			if (item.bucket === "skill-error") {
				flush();
				pushSingles(pending);
				pending = [];
				output.push({
					kind: "group",
					bucket: "skill-error",
					rows: [item.row],
					members: [item.node],
					foldedThinkingCount: 0,
				});
				continue;
			}
			if (item.bucket === "skill") prepareForSkillBucket();
			else if (currentBucket !== undefined && currentBucket !== item.bucket) flush();
			currentBucket = item.bucket;
			rows.push(item.row);
			members.push(...pending, item);
			pending = [];
			continue;
		}
		if (rows.length === 0 && allowLeadThinkingFold && item.kind === "foldable") {
			leadingThinking.push(item);
			continue;
		}
		if (rows.length > 0 && (item.kind === "foldable" || item.kind === "metrics")) {
			pending.push(item);
			continue;
		}
		flush();
		pushSingles(pending);
		output.push({ kind: "single", node: item.node });
		pending = [];
	}
	flush();
	pushSingles(pending);
	return output;
}

export interface CompactTreeMouseLayout {
	readonly guideWidth: number;
	readonly strippedTopBlank: boolean;
	readonly removedMargins: readonly number[];
}

export function translateCompactTreeMouse<TEvent extends { x?: number; y?: number }>(
	event: TEvent,
	layout: CompactTreeMouseLayout,
): TEvent {
	const xOffset = (layout.removedMargins[event.y ?? 0] ?? 0) - layout.guideWidth;
	return {
		...event,
		...(typeof event.x === "number" ? { x: Math.max(0, event.x + xOffset) } : {}),
		...(typeof event.y === "number" ? { y: event.y + (layout.strippedTopBlank ? 1 : 0) } : {}),
	};
}
