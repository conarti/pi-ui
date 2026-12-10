import { generateUnifiedPatch, type AgentToolResult } from "@earendil-works/pi-coding-agent";
import { getImageDimensions, stripTerminalSequences } from "@earendil-works/pi-tui";
import { normalizeLineEndings } from "./core.ts";
import { parseCodeDiff, type CodeDiffLine } from "./layout.ts";
import {
	classifyExploration,
	classifyShellCommand,
	commandSyntaxSegments,
	exploreActions,
	highlightCommand,
	isEmptyOutput,
	paintSegments,
	parseExploreCommand,
	parseShellFailureTrailer,
	pathOf,
	shellOutcome,
	shellSegments,
	summarizeShellCommand,
	type ExploreAction,
	type LookKind,
	type StyledSegment,
} from "./shell-explore.ts";
import type { ToolArgs } from "./types.ts";

export {
	classifyExploration,
	classifyShellCommand,
	commandSyntaxSegments,
	exploreActions,
	highlightCommand,
	isEmptyOutput,
	paintSegments,
	parseExploreCommand,
	parseShellFailureTrailer,
	pathOf,
	shellOutcome,
	shellSegments,
	summarizeShellCommand,
	type ExploreAction,
	type LookKind,
	type StyledSegment,
};

export const COMMAND_PREVIEW_HEAD = 2;
export const COMMAND_PREVIEW_TAIL = 3;

const CODEMODE_SCRIPT_HEADER = /^Script (?:completed|failed)\nWall time [\d.]+ seconds\nOutput:\n?/u;
const INLINE_ARGUMENT_TOOLS = new Set(["grep", "find", "ls"]);
const CUSTOM_SUMMARY_KEYS = [
	"command", "query", "queries", "q", "url", "urls", "path", "file_path", "paths",
	"pattern", "prompt", "question", "claim", "name", "id", "tool",
];
const CUSTOM_SUMMARY_MAX_LENGTH = 160;
const FAILURE_REASON_MAX_LENGTH = 140;
const READ_FOOTER = /\n\n(\[(?:Showing lines |\d+ more lines in file\.)[^\n]*\])$/u;

export function readStartLine(value: unknown): number {
	const numeric = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
	return typeof numeric === "number" && Number.isFinite(numeric) ? numeric : 1;
}

function omitArgument(name: string, key: string): boolean {
	if (key === "path" || key === "file_path") return true;
	if (name === "read" && (key === "offset" || key === "limit")) return true;
	if (name === "write" && key === "content") return true;
	return (name === "grep" || name === "find") && key === "pattern";
}

export function getCallDetails(name: string, args: ToolArgs): string {
	const path = pathOf(args) || (INLINE_ARGUMENT_TOOLS.has(name) ? "." : "");
	if (name === "read") return path;
	if (name !== "grep" && name !== "find") return path;
	const pattern = typeof args.pattern === "string" ? normalizeLineEndings(args.pattern) : "…";
	return name === "grep" ? `/${pattern}/ in ${path}` : `${pattern} in ${path}`;
}

function summaryValue(value: unknown): string | undefined {
	if (typeof value === "string") return value;
	if (typeof value === "number" || typeof value === "boolean") return String(value);
	if (Array.isArray(value)) {
		const parts = value
			.filter((item) => typeof item === "string" || typeof item === "number")
			.map(String);
		return parts.length > 0 ? parts.join(", ") : undefined;
	}
	return undefined;
}

export function summarizeCustomArguments(args: ToolArgs): string {
	const keys = [...CUSTOM_SUMMARY_KEYS.filter((key) => key in args), ...Object.keys(args)];
	for (const key of keys) {
		const value = summaryValue(args[key]);
		if (!value?.trim()) continue;
		const line = stripTerminalSequences(normalizeLineEndings(value))
			.replace(/[\x00-\x1f\x7f]/gu, " ")
			.replace(/\s+/gu, " ")
			.trim();
		return line.length > CUSTOM_SUMMARY_MAX_LENGTH
			? `${line.slice(0, CUSTOM_SUMMARY_MAX_LENGTH - 1).trimEnd()}…`
			: line;
	}
	return "";
}

export function getArgumentDetails(name: string, args: ToolArgs): ToolArgs {
	if (name === "edit" || INLINE_ARGUMENT_TOOLS.has(name)) return {};
	const details: ToolArgs = {};
	for (const [key, value] of Object.entries(args)) {
		if (value !== undefined && !omitArgument(name, key)) details[key] = value;
	}
	return details;
}

export function getTextResult(result: AgentToolResult<unknown>): string {
	const parts: string[] = [];
	for (const item of result.content) {
		if (item.type === "text") parts.push(item.text);
	}
	return normalizeLineEndings(parts.join("\n")).trimEnd();
}

export function summarizeFailure(name: string, output: string): string | undefined {
	const lines = normalizeLineEndings(stripTerminalSequences(output))
		.split("\n")
		.map((line) => line.replace(/[\x00-\x1f\x7f]/gu, " ").trim())
		.filter(Boolean);
	if (lines.length === 0) return undefined;
	const last = lines[lines.length - 1]!;
	const shellStatus =
		(name === "bash" || name === "powershell") &&
		/^Command (?:exited with code \d+|timed out.*|aborted|terminated.*)$/iu.test(last)
			? last
			: undefined;
	const diagnostic = shellStatus
		? lines
				.slice(0, -1)
				.reverse()
				.find((line) =>
					/\b(?:error|failed|failure|fatal|exception|denied|not found|no such file)\b|ENOENT/iu.test(line),
				)
		: undefined;
	const reason = diagnostic ? `${diagnostic} (${shellStatus})` : (shellStatus ?? lines[0]!);
	return reason.length > FAILURE_REASON_MAX_LENGTH
		? `${reason.slice(0, FAILURE_REASON_MAX_LENGTH - 1).trimEnd()}…`
		: reason;
}

interface ResultDetails {
	diff?: unknown;
	patch?: unknown;
	truncation?: {
		firstLineExceedsLimit?: boolean;
		outputLines?: number;
		truncated?: unknown;
	};
	fullOutputPath?: unknown;
	calls?: readonly { name?: unknown; args?: unknown; status?: unknown }[];
	matchLimitReached?: unknown;
	resultLimitReached?: unknown;
	entryLimitReached?: unknown;
	linesTruncated?: unknown;
}

function countTextLines(text: string): number {
	const normalized = normalizeLineEndings(text).trimEnd();
	if (!normalized) return 0;
	let count = 1;
	for (let index = 0; index < normalized.length; index++) {
		if (normalized.charCodeAt(index) === 10) count++;
	}
	return count;
}

export function getEditDiff(result: AgentToolResult<unknown>): string {
	const diff = (result.details as ResultDetails | undefined)?.diff;
	return typeof diff === "string" ? normalizeLineEndings(diff).trimEnd() : "";
}

export function getEditPatch(result: AgentToolResult<unknown>): string {
	const patch = (result.details as ResultDetails | undefined)?.patch;
	return typeof patch === "string" ? normalizeLineEndings(patch).trimEnd() : "";
}

export function getEditChanges(result: AgentToolResult<unknown>): string {
	return getEditDiff(result)
		.split("\n")
		.filter((line) => line.startsWith("-") || line.startsWith("+"))
		.join("\n")
		.trimEnd();
}

export function countEditChanges(
	result: AgentToolResult<unknown>,
): { added: number; removed: number } | undefined {
	const diff = getEditDiff(result);
	if (!diff) return undefined;
	let added = 0;
	let removed = 0;
	for (const line of diff.split("\n")) {
		if (line.startsWith("+")) added++;
		else if (line.startsWith("-")) removed++;
	}
	return { added, removed };
}

function countParsedDiffLines(lines: readonly CodeDiffLine[]): { added: number; removed: number } {
	let added = 0;
	let removed = 0;
	for (const line of lines) {
		if (line.kind === "add") added += 1;
		else if (line.kind === "remove") removed += 1;
	}
	return { added, removed };
}

/**
 * Вычисляет строки диффа и счётчик `+added -removed` для `edit` и `write` (включая перезапись существующего файла).
 */
export function countDiffChangesFromResult(
	name: string,
	args: ToolArgs,
	result: AgentToolResult<unknown>,
	previousWriteContent?: string,
): { lines: CodeDiffLine[]; changes: { added: number; removed: number } } {
	const parsed = parseCodeDiff(getEditPatch(result), getEditDiff(result));
	if (parsed.length > 0) {
		return { lines: parsed, changes: countParsedDiffLines(parsed) };
	}
	if (name === "edit") {
		return { lines: [], changes: countEditChanges(result) ?? { added: 0, removed: 0 } };
	}
	if (name === "write" && previousWriteContent !== undefined) {
		const oldNorm = normalizeLineEndings(previousWriteContent);
		const newNorm = typeof args.content === "string" ? normalizeLineEndings(args.content) : "";
		if (oldNorm === newNorm) return { lines: [], changes: { added: 0, removed: 0 } };
		const generatedPatch = generateUnifiedPatch(pathOf(args) || "file", oldNorm, newNorm, 4);
		const parsedWrite = parseCodeDiff(generatedPatch);
		return { lines: parsedWrite, changes: countParsedDiffLines(parsedWrite) };
	}
	const content =
		typeof args.content === "string" ? normalizeLineEndings(args.content).replace(/\n$/u, "") : "";
	const writeLines: CodeDiffLine[] = content
		? content.split("\n").map((line, index) => ({
				kind: "add",
				lineNumber: index + 1,
				content: line.replace(/\t/gu, "   "),
				hunk: 0,
			}))
		: [];
	return { lines: writeLines, changes: { added: writeLines.length, removed: 0 } };
}

export function splitReadFooter(text: string): { body: string; footer?: string } {
	const match = text.match(READ_FOOTER);
	return match ? { body: text.slice(0, match.index), footer: match[1] } : { body: text };
}

export function hasImageContent(result: { content?: ReadonlyArray<unknown> } | undefined): boolean {
	if (!Array.isArray(result?.content)) return false;
	return result.content.some((item) => {
		if (!item || typeof item !== "object") return false;
		const block = item as { type?: unknown; data?: unknown; mimeType?: unknown };
		return (
			block.type === "image" &&
			typeof block.data === "string" &&
			block.data.length > 0 &&
			typeof block.mimeType === "string" &&
			block.mimeType.length > 0
		);
	});
}

export function formatImageResultSummary(
	result: AgentToolResult<unknown> | undefined,
): string | undefined {
	if (!result || !Array.isArray(result.content)) return undefined;
	const images = result.content.filter(
		(item): item is { type: "image"; data: string; mimeType: string } =>
			item?.type === "image" &&
			typeof (item as { data?: unknown }).data === "string" &&
			typeof (item as { mimeType?: unknown }).mimeType === "string",
	);
	if (images.length === 0) return undefined;
	const first = images[0]!;
	const dims = getImageDimensions(first.data, first.mimeType);
	const dimPart = dims ? ` · ${dims.widthPx}×${dims.heightPx}` : "";
	const countPrefix = images.length > 1 ? `${images.length} images · ` : "";
	return `${countPrefix}${first.mimeType}${dimPart}`;
}

export function isReadTextResult(result: AgentToolResult<unknown>): boolean {
	const details = result.details as ResultDetails | undefined;
	return !details?.truncation?.firstLineExceedsLimit && !hasImageContent(result);
}

function stripGeneratedFooter(name: string, text: string, details: ResultDetails | undefined): string {
	if (name === "read") return splitReadFooter(text).body;
	const hasGeneratedFooter =
		details?.truncation?.outputLines !== undefined ||
		details?.matchLimitReached !== undefined ||
		details?.resultLimitReached !== undefined ||
		details?.entryLimitReached !== undefined ||
		details?.linesTruncated !== undefined;
	return hasGeneratedFooter ? text.replace(/\n\n\[[^\n]*\]$/u, "") : text;
}

function resolveCountableText(
	name: string,
	args: ToolArgs,
	result: AgentToolResult<unknown>,
	output?: string,
): string | undefined {
	if (name === "edit") return getEditChanges(result);
	if (output !== undefined) return output;
	if (name === "write") return String(args.content ?? "");
	return result.content.some((item) => item.type === "text") ? getTextResult(result) : undefined;
}

export function formatResultLineSummary(
	name: string,
	args: ToolArgs,
	result: AgentToolResult<unknown>,
	output?: string,
): string | undefined {
	if (hasImageContent(result)) return formatImageResultSummary(result);
	const details = result.details as ResultDetails | undefined;
	const text = resolveCountableText(name, args, result, output);
	if (text === undefined) return undefined;
	const truncationLines = details?.truncation?.outputLines;
	const useTruncatedCount =
		!details?.truncation?.firstLineExceedsLimit &&
		typeof truncationLines === "number" &&
		Number.isInteger(truncationLines) &&
		truncationLines >= 0;
	const lineCount = useTruncatedCount
		? truncationLines
		: countTextLines(stripGeneratedFooter(name, text, details));
	return `${lineCount} ${lineCount === 1 ? "line" : "lines"}`;
}

export function getFileOutput(
	name: string,
	args: ToolArgs,
	result: AgentToolResult<unknown>,
	isError: boolean,
): string {
	if (isError || name === "read" || name === "grep" || name === "find" || name === "ls") {
		return getTextResult(result);
	}
	return name === "write" ? String(args.content ?? "") : "";
}

export interface HeadTailPreview {
	readonly head: string[];
	readonly omitted: number;
	readonly tail: string[];
}

export function sliceHeadTailPreview(
	lines: readonly string[],
	headCount = COMMAND_PREVIEW_HEAD,
	tailCount = COMMAND_PREVIEW_TAIL,
): HeadTailPreview {
	const limit = headCount + tailCount;
	if (lines.length <= limit) return { head: [...lines], omitted: 0, tail: [] };
	return {
		head: lines.slice(0, headCount),
		omitted: lines.length - limit,
		tail: lines.slice(lines.length - tailCount),
	};
}

export interface ExtractedCommandOutput {
	readonly lines: string[];
	readonly exitCode?: number;
}

export function rawCodemodeOutputFromBlocks(
	result: AgentToolResult<unknown>,
	fallbackOutput: string,
): string {
	const [first, ...rest] = result.content;
	if (
		first?.type === "text" &&
		/^Script (?:completed|failed)\nWall time [\d.]+ seconds\nOutput:\n$/u.test(
			normalizeLineEndings(first.text),
		)
	) {
		return rest
			.filter((item): item is { type: "text"; text: string } => item.type === "text")
			.map((item) => normalizeLineEndings(item.text))
			.join("\n")
			.trimEnd();
	}
	return fallbackOutput;
}

function formatSingleCodemodeCall(call: {
	name?: unknown;
	args?: unknown;
	status?: unknown;
}): string {
	const icon =
		call.status === "ok"
			? "✓"
			: call.status === "error"
				? "✗"
				: call.status === "cancelled"
					? "⊘"
					: "…";
	const tool = typeof call.name === "string" ? call.name : "tool";
	const args = typeof call.args === "string" && call.args ? ` ${call.args}` : "";
	return `${icon} ${tool}${args}`;
}

export function formatCodemodeCallLines(
	detailsCalls?: readonly { name?: unknown; args?: unknown; status?: unknown }[],
): string[] {
	if (!Array.isArray(detailsCalls) || detailsCalls.length === 0) return [];
	return detailsCalls.map(formatSingleCodemodeCall);
}

/* Format only head-2 and tail-3 nested calls on streaming partial updates so N nested calls cost O(N) instead of O(N^2) string allocations. */
function formatCodemodePreviewCallLines(
	detailsCalls?: readonly { name?: unknown; args?: unknown; status?: unknown }[],
): string[] {
	if (!Array.isArray(detailsCalls) || detailsCalls.length === 0) return [];
	const total = detailsCalls.length;
	if (total <= 5) return detailsCalls.map(formatSingleCodemodeCall);
	return [
		formatSingleCodemodeCall(detailsCalls[0]!),
		formatSingleCodemodeCall(detailsCalls[1]!),
		"…",
		formatSingleCodemodeCall(detailsCalls[total - 3]!),
		formatSingleCodemodeCall(detailsCalls[total - 2]!),
		formatSingleCodemodeCall(detailsCalls[total - 1]!),
	];
}

function stripShellTruncationFooter(
	text: string,
	truncationMeta?: { truncated?: boolean; fullOutputPath?: string },
): string {
	if (!(truncationMeta?.truncated || truncationMeta?.fullOutputPath) || !text.trimEnd().endsWith("]")) {
		return text;
	}
	const trimmed = text.trimEnd();
	const footerStart = trimmed.lastIndexOf("\n\n[");
	if (
		footerStart !== -1 &&
		(!truncationMeta.fullOutputPath || trimmed.slice(footerStart).includes(truncationMeta.fullOutputPath))
	) {
		return trimmed.slice(0, footerStart);
	}
	return text;
}

export interface ExtractCommandOutputOptions {
	readonly truncated?: boolean;
	readonly fullOutputPath?: string;
	readonly previewOnly?: boolean;
}

export function extractCommandOutput(
	name: string,
	rawOutput: string,
	isError: boolean,
	detailsCalls?: readonly { name?: unknown; args?: unknown; status?: unknown }[],
	options?: ExtractCommandOutputOptions,
): ExtractedCommandOutput {
	let text = normalizeLineEndings(rawOutput);
	let exitCode: number | undefined;

	if (name === "codemode") {
		text = text.replace(CODEMODE_SCRIPT_HEADER, "");
		text = text.replace(/^<console_output>\n([\s\S]*?)\n<\/console_output>\s*$/u, "$1");
	} else if (name === "bash" || name === "powershell") {
		if (isError) {
			const outcome = shellOutcome(text);
			exitCode = outcome.exitCode;
			text = outcome.output;
		}
		text = stripShellTruncationFooter(text, options);
	}

	const cleaned = stripTerminalSequences(text).replace(/\n+$/u, "");
	if (isEmptyOutput(cleaned)) {
		if (name === "codemode") {
			const callLines = options?.previewOnly
				? formatCodemodePreviewCallLines(detailsCalls)
				: formatCodemodeCallLines(detailsCalls);
			if (callLines.length > 0) return { lines: callLines, exitCode };
		}
		return { lines: [], exitCode };
	}

	return {
		lines: cleaned.split("\n").map((line) => line.replace(/\t/gu, "   ")),
		exitCode,
	};
}
