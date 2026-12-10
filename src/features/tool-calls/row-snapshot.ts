import type { AgentToolResult, Theme } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { formatDurationMs } from "./core.ts";
import { isCommandLikeTool } from "./density.ts";
import {
	countDiffChangesFromResult,
	countEditChanges,
	extractCommandOutput,
	formatImageResultSummary,
	formatResultLineSummary,
	hasImageContent,
	rawCodemodeOutputFromBlocks,
	summarizeFailure,
	type ExtractedCommandOutput,
} from "./invocation.ts";
import { prefixedSentence, prefixedText } from "./layout.ts";
import { chromePainter, completionPainter } from "./palette.ts";
import type { TailRowKind } from "./tail-rows.ts";
import type {
	RowResultCacheKey,
	RowResultSnapshot,
	RowState,
	ToolArgs,
} from "./types.ts";

function formatDuration(state: RowState): string | undefined {
	if (state.durationMs !== undefined) return formatDurationMs(state.durationMs);
	if (state.startedAt === undefined) return undefined;
	return formatDurationMs((state.endedAt ?? Date.now()) - state.startedAt);
}

export interface ControlsOptions {
	readonly theme: Theme;
	readonly state: RowState;
	readonly running: boolean;
	readonly isError: boolean;
	readonly failureReason?: string;
	readonly changes?: { added: number; removed: number };
	readonly nestedSummary?: string;
	readonly prefix?: string;
	readonly indent?: string;
}

function formatSettledControlSuffix(
	options: ControlsOptions,
	chrome: (text: string) => string,
	metadata: (text: string) => string,
): string {
	const { theme, state, isError, failureReason, changes } = options;
	if (failureReason && isError) return chrome(" · ") + theme.fg("error", failureReason);
	if (changes && !isError) {
		return (
			chrome(" (") +
			theme.fg("toolDiffAdded", `+${changes.added}`) +
			chrome(" ") +
			theme.fg("toolDiffRemoved", `-${changes.removed}`) +
			chrome(")")
		);
	}
	if (state.resultSnapshot?.lineSummary && !isError) {
		return metadata(` (${state.resultSnapshot.lineSummary})`);
	}
	return "";
}

export function renderControls(options: ControlsOptions): Component {
	const {
		theme,
		state,
		running,
		isError,
		nestedSummary,
		prefix = " └ ",
		indent = "   ",
	} = options;
	const duration = running ? undefined : formatDuration(state);
	const status = running
		? (duration ?? "Running")
		: `${isError ? "Failed" : "Done"}${duration ? ` in ${duration}` : ""}`;
	const chrome = chromePainter(theme);
	const metadata = running ? chrome : completionPainter(theme);
	let details = metadata(status);
	if (!running) {
		details += formatSettledControlSuffix(options, chrome, metadata);
		if (nestedSummary) details += chrome(" · ") + nestedSummary;
	}
	return nestedSummary
		? prefixedSentence(details, chrome(prefix), indent, true)
		: prefixedText(details, chrome(prefix), indent);
}

export interface BuildSnapshotInput {
	readonly name: string;
	readonly kind: TailRowKind;
	readonly args: ToolArgs;
	readonly result: AgentToolResult<unknown>;
	readonly output: string;
	readonly isError: boolean;
	readonly isPartial: boolean;
	readonly nestedSummary?: string;
	readonly previousWriteContent?: string;
}

interface RawResultDetails {
	calls?: readonly { name?: unknown; args?: unknown; status?: unknown }[];
	fullOutputPath?: unknown;
	truncation?: { truncated?: unknown };
}

function resolveTruncationMeta(
	rawDetails: RawResultDetails | undefined,
	isPartial: boolean,
): { truncated?: boolean; fullOutputPath?: string } | undefined {
	if (isPartial) return undefined;
	if (rawDetails?.fullOutputPath === undefined && rawDetails?.truncation?.truncated !== true) {
		return undefined;
	}
	return {
		truncated: rawDetails?.truncation?.truncated === true,
		fullOutputPath:
			typeof rawDetails?.fullOutputPath === "string" ? rawDetails.fullOutputPath : undefined,
	};
}

function computeSettledLineSummary(
	input: BuildSnapshotInput,
	hasImages: boolean,
	extractedCmd: ExtractedCommandOutput | undefined,
): string | undefined {
	if (input.isPartial || input.isError) return undefined;
	if (hasImages) return formatImageResultSummary(input.result);
	if (isCommandLikeTool(input.name)) {
		const count = extractedCmd?.lines.length ?? 0;
		return count > 0 ? `${count} ${count === 1 ? "line" : "lines"}` : undefined;
	}
	if (input.name === "edit" || input.name === "write") return undefined;
	if (input.kind === "custom" && !input.output) return undefined;
	return formatResultLineSummary(input.name, input.args, input.result, input.output);
}

/**
 * Вычисляет единый неизменяемый снимок результата вызова инструмента для всех стилей рендеринга.
 */
export function buildRowResultSnapshot(input: BuildSnapshotInput): RowResultSnapshot {
	const { name, args, result, output, isError, isPartial, nestedSummary, previousWriteContent } =
		input;
	const cmdLike = isCommandLikeTool(name);
	const rawDetails = result.details as RawResultDetails | undefined;
	const truncationMeta = resolveTruncationMeta(rawDetails, isPartial);
	const effectiveOutput = name === "codemode" ? rawCodemodeOutputFromBlocks(result, output) : output;
	const extractedCmd = cmdLike
		? extractCommandOutput(name, effectiveOutput, isError, rawDetails?.calls, {
				...truncationMeta,
				previewOnly: isPartial,
			})
		: undefined;
	const diffInfo =
		!isPartial && !isError && (name === "edit" || name === "write")
			? countDiffChangesFromResult(name, args, result, previousWriteContent)
			: undefined;
	const hasImages = hasImageContent(result);

	return {
		output,
		isError,
		isPartial,
		hasImages,
		exitCode: extractedCmd?.exitCode,
		changes: diffInfo?.changes ?? (name === "edit" ? countEditChanges(result) : undefined),
		diffLines: diffInfo?.lines,
		extractedCmd,
		lineSummary: computeSettledLineSummary(input, hasImages, extractedCmd),
		nestedSummary,
		failureReason: isError && !isPartial ? summarizeFailure(name, output) : undefined,
	};
}

const ROW_RESULT_CACHE_FIELDS: ReadonlyArray<keyof RowResultCacheKey> = [
	"content",
	"details",
	"isPartial",
	"expanded",
	"preview",
	"isError",
	"configRevision",
	"palette",
	"durationMs",
	"outputPad",
	"expandKey",
];

export function sameRowResultCacheKey(
	a: RowResultCacheKey | undefined,
	b: RowResultCacheKey,
): boolean {
	if (!a) return false;
	return ROW_RESULT_CACHE_FIELDS.every((field) => a[field] === b[field]);
}
