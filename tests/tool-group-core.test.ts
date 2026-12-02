import { describe, expect, it } from "vitest";
import {
	canSwitchConfigLive,
	DEFAULT_CONFIG,
} from "../src/features/tool-calls/config.ts";
import {
	renderDensityCall,
	renderDensityResult,
} from "../src/features/tool-calls/density.ts";
import {
	partitionTranscriptNodes,
	reconcileGroupExpansion,
	resolveToolBucket,
	toggleGroupExpansion,
	translateCompactTreeMouse,
	type GroupCandidateNode,
} from "../src/features/tool-calls/group-core.ts";
import { buildRowResultSnapshot } from "../src/features/tool-calls/row-renderer.ts";
import type { RowState } from "../src/features/tool-calls/types.ts";
import { findAnchorTop } from "../src/shared/fullscreen-layout.ts";
import { loadPackageThemes } from "./harness/index.ts";

describe("Tool Group Core — pure Tool Density folding and Response Metrics hoisting", () => {
	it("buckets tools accurately across Balanced, Compact, and Grouped presets while never folding image results", () => {
		expect(
			resolveToolBucket({
				toolName: "read",
				hasImage: true,
				lookKind: "read",
				hasExploreActions: true,
				style: "density",
				density: "compact",
			}),
		).toBeUndefined();

		expect(
			resolveToolBucket({
				toolName: "edit",
				hasImage: false,
				hasExploreActions: false,
				style: "density",
				density: "balanced",
			}),
		).toBeUndefined();

		expect(
			resolveToolBucket({
				toolName: "edit",
				hasImage: false,
				hasExploreActions: false,
				style: "density",
				density: "compact",
			}),
		).toBe("all");

		expect(
			resolveToolBucket({
				toolName: "edit",
				hasImage: false,
				hasExploreActions: false,
				style: "density",
				density: "grouped",
			}),
		).toBe("edit");

		expect(
			resolveToolBucket({
				toolName: "codemode",
				hasImage: false,
				hasExploreActions: false,
				style: "density",
				density: "grouped",
			}),
		).toBe("command");
	});

	it("leaves lone Balanced explore rows ungrouped, folds consecutive runs, and hoists the last displayable Response Metrics row beneath the group", () => {
		const singleRun: Array<GroupCandidateNode<string, string>> = [
			{ kind: "tool", node: "read-1", row: "read-1", bucket: "explore" },
			{ kind: "metrics", node: "metrics-1", displayable: true },
		];
		expect(partitionTranscriptNodes(singleRun, { style: "density", density: "balanced" })).toEqual([
			{ kind: "single", node: "read-1" },
			{ kind: "single", node: "metrics-1" },
		]);

		const multiRunWithParallelMetrics: Array<GroupCandidateNode<string, string>> = [
			{ kind: "tool", node: "read-1", row: "read-1", bucket: "explore" },
			{ kind: "metrics", node: "metrics-step-1", displayable: true },
			{ kind: "foldable", node: "spacer-1", isThinkingOnly: false },
			{ kind: "tool", node: "read-2", row: "read-2", bucket: "explore" },
			{ kind: "metrics", node: "metrics-buffered-tail", displayable: false },
			{ kind: "other", node: "assistant-reply" },
		];
		const partitioned = partitionTranscriptNodes(multiRunWithParallelMetrics, {
			style: "density",
			density: "balanced",
		});

		/* Последняя информативная строка метрик поднимается из середины под группу, а буферизованная остаётся внутри */
		expect(partitioned).toEqual([
			{
				kind: "group",
				bucket: "explore",
				rows: ["read-1", "read-2"],
				members: ["read-1", "spacer-1", "read-2", "metrics-buffered-tail"],
				foldedThinkingCount: 0,
			},
			{ kind: "single", node: "metrics-step-1" },
			{ kind: "single", node: "assistant-reply" },
		]);
	});

	it("folds leading thinking-only steps into Compact groups even for a single tool call", () => {
		const compactWithLeadThought: Array<GroupCandidateNode<string, string>> = [
			{ kind: "foldable", node: "thought-1", isThinkingOnly: true },
			{ kind: "tool", node: "bash-1", row: "bash-1", bucket: "all" },
		];
		expect(
			partitionTranscriptNodes(compactWithLeadThought, {
				style: "density",
				density: "compact",
			}),
		).toEqual([
			{
				kind: "group",
				bucket: "all",
				rows: ["bash-1"],
				members: ["thought-1", "bash-1"],
				foldedThinkingCount: 1,
			},
		]);
	});

	it("splits Grouped runs cleanly at bucket boundaries", () => {
		const nodes: Array<GroupCandidateNode<string, string>> = [
			{ kind: "tool", node: "r1", row: "r1", bucket: "explore" },
			{ kind: "tool", node: "r2", row: "r2", bucket: "explore" },
			{ kind: "tool", node: "e1", row: "e1", bucket: "edit" },
			{ kind: "tool", node: "e2", row: "e2", bucket: "edit" },
		];
		expect(partitionTranscriptNodes(nodes, { style: "density", density: "grouped" })).toEqual([
			{
				kind: "group",
				bucket: "explore",
				rows: ["r1", "r2"],
				members: ["r1", "r2"],
				foldedThinkingCount: 0,
			},
			{
				kind: "group",
				bucket: "edit",
				rows: ["e1", "e2"],
				members: ["e1", "e2"],
				foldedThinkingCount: 0,
			},
		]);
	});

	it("keeps group open on single-row collapse while following uniform Ctrl+O toggles", () => {
		let state = reconcileGroupExpansion(undefined, [false, false]);
		expect(state).toEqual({ expanded: false, lastHostExpanded: false });

		/* Клик по заголовку раскрывает группу, хотя строки хоста свёрнуты */
		state = toggleGroupExpansion(state);
		expect(state.expanded).toBe(true);

		/* Раскрытие одной дочерней карточки внутри открытой группы не меняет состояние группы */
		state = reconcileGroupExpansion(state, [true, false]);
		expect(state.expanded).toBe(true);

		/* Однородное переключение Ctrl+O на всех строках обновляет состояние группы */
		state = reconcileGroupExpansion(state, [true, true]);
		expect(state).toEqual({ expanded: true, lastHostExpanded: true });
		state = reconcileGroupExpansion(state, [false, false]);
		expect(state).toEqual({ expanded: false, lastHostExpanded: false });
	});

	it("translates mouse coordinates through compact tree guide rails", () => {
		expect(
			translateCompactTreeMouse(
				{ x: 8, y: 1 },
				{ guideWidth: 4, strippedTopBlank: true, removedMargins: [3, 3] },
			),
		).toEqual({ x: 7, y: 2 });
	});
});

describe("RowResultSnapshot, ADR-0008 line identity, and config transitions", () => {
	it("derives immutable result snapshots and preserves exact string[] reference identity across settled renders", async () => {
		const themes = await loadPackageThemes();
		const theme = themes.dark;
		const state: RowState = { expanded: false, finished: true, durationMs: 420 };
		const result = {
			content: [{ type: "text" as const, text: "line 1\nline 2\nline 3" }],
			details: { diff: "+10 added\n-2 removed" },
		};

		const snapshot = buildRowResultSnapshot({
			name: "edit",
			kind: "file",
			args: { path: "src/app.ts" },
			result,
			output: "",
			isError: false,
			isPartial: false,
		});
		expect(snapshot.changes).toEqual({ added: 1, removed: 1 });
		state.resultSnapshot = snapshot;

		const callComp = renderDensityCall({
			name: "edit",
			args: { path: "src/app.ts" },
			theme,
			state,
			getStatus: () => "success",
			syncRunning: () => {},
		});
		const firstCallLines = callComp.render(100);
		const secondCallLines = callComp.render(100);
		expect(secondCallLines).toBe(firstCallLines);

		const resComp = renderDensityResult({
			name: "edit",
			args: { path: "src/app.ts" },
			result,
			snapshot,
			theme,
			state,
			getDensity: () => "diff-focus",
			canRun: () => false,
			syncRunning: () => {},
		});
		const firstResLines = resComp.render(100);
		const secondResLines = resComp.render(100);
		expect(secondResLines).toBe(firstResLines);
	});

	it("distinguishes live-switchable style/density changes from reload-requiring tool-set changes and anchors scroll", () => {
		expect(
			canSwitchConfigLive(
				{ ...DEFAULT_CONFIG, density: "detailed", thinking: true },
				DEFAULT_CONFIG,
			),
		).toBe(true);
		expect(
			canSwitchConfigLive(
				{ ...DEFAULT_CONFIG, previewLines: 20 },
				DEFAULT_CONFIG,
			),
		).toBe(false);

		const before = ["header", "row A", "anchor line 1", "anchor line 2", "tail"];
		const after = ["header", "exp 1", "exp 2", "exp 3", "anchor line 1", "anchor line 2", "tail"];
		expect(findAnchorTop(before, 2, 3, after)).toBe(4);
	});
});
