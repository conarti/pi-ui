import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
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
import type {
	RowKind,
	RowResultCacheKey,
	RowResultSnapshot,
	ToolArgs,
} from "./types.ts";

export interface BuildSnapshotInput {
	readonly name: string;
	readonly kind: RowKind;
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
