import type { ThemeColor } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { normalizeLineEndings } from "./core.ts";
import {
	paintSegments,
	shellOutcome,
	type ExploreAction,
	type StyledSegment,
} from "./invocation.ts";

export { paintSegments, type StyledSegment as Segment, type ThemeColor };

export const TAIL_PREVIEW_ROWS = 3;
export const TAIL_RESULT_PREFIX = "   └ ";
export const TAIL_INDENT = "     ";
export const TAIL_COMMAND_INDENT = "     ";
export const TAIL_MARGIN = " ";
export const TAIL_BULLET = "•";
export const TAIL_TAB = "    ";

export function tailExpandKey(
	platform: string = process.env.PI_COMPACT_TOOLS_PLATFORM ?? process.platform,
): string {
	return platform === "darwin" ? "⌃o" : platform === "linux" ? "^o" : "ctrl+o";
}

export function formatTailDuration(milliseconds: number): string {
	const millis = Math.max(0, Math.floor(milliseconds));
	if (millis < 1000) return `${millis}ms`;
	if (millis < 60_000) return `${(millis / 1000).toFixed(2)}s`;
	const seconds = Math.floor((millis % 60_000) / 1000);
	return `${Math.floor(millis / 60_000)}m ${String(seconds).padStart(2, "0")}s`;
}

export function tailDisclosure(
	width: number,
	expanded: boolean,
	hiddenLines?: number,
	expandKey = "ctrl+o",
): string {
	const indent = TAIL_MARGIN + " ".repeat(Math.min(Math.floor(width / 4), 4));
	if (expanded) return `${indent}− Show less`;
	if (hiddenLines === undefined) return `${indent}+ Show details`;
	const label = `+ ${hiddenLines} ${hiddenLines === 1 ? "line" : "lines"}`;
	const key = expandKey === "ctrl+o" ? tailExpandKey() : expandKey;
	const hint = key ? ` (${key} to expand)` : "";
	return visibleWidth(indent + label + hint) <= width ? indent + label + hint : indent + label;
}

export interface ExploreLine {
	verb: "Read" | "Search" | "List";
	parts: Array<{ text: string; dim?: boolean }>;
	failure?: { text: string; quiet: boolean };
}

export interface ExploreCall {
	actions: ExploreAction[];
	failure?: { text: string; quiet: boolean };
}

function oneLine(text: string): string {
	const lines = text.split("\n");
	return lines.length > 1 ? `${lines[0]} …` : text;
}

function actionLine(action: ExploreAction): ExploreLine {
	if (action.kind === "read") return { verb: "Read", parts: [{ text: oneLine(action.name) }] };
	if (action.kind === "list") {
		return { verb: "List", parts: [{ text: oneLine(action.path ?? action.command) }] };
	}
	if (action.query === undefined) return { verb: "Search", parts: [{ text: oneLine(action.command) }] };
	const query = oneLine(action.query);
	return {
		verb: "Search",
		parts: action.path
			? [{ text: query }, { text: " in ", dim: true }, { text: oneLine(action.path) }]
			: [{ text: query }],
	};
}

function isSuccessfulReadCall(call: ExploreCall | undefined): boolean {
	return Boolean(call && !call.failure && call.actions.every((action) => action.kind === "read"));
}

function collectConsecutiveReadNames(calls: readonly ExploreCall[], startIndex: number): {
	names: string[];
	nextIndex: number;
} {
	const names: string[] = [];
	let index = startIndex;
	while (isSuccessfulReadCall(calls[index])) {
		for (const action of calls[index]!.actions) {
			if (action.kind === "read" && !names.includes(action.name)) names.push(action.name);
		}
		index++;
	}
	return { names, nextIndex: index };
}

export function exploreLines(calls: readonly ExploreCall[]): ExploreLine[] {
	const lines: ExploreLine[] = [];
	let index = 0;
	while (index < calls.length) {
		const call = calls[index]!;
		if (isSuccessfulReadCall(call)) {
			const merged = collectConsecutiveReadNames(calls, index);
			const parts = merged.names.flatMap((name, pos) =>
				pos === 0 ? [{ text: name }] : [{ text: ", ", dim: true }, { text: name }],
			);
			lines.push({ verb: "Read", parts });
			index = merged.nextIndex;
			continue;
		}
		call.actions.forEach((action, position) => {
			const line = actionLine(action);
			if (call.failure && position === call.actions.length - 1) line.failure = call.failure;
			lines.push(line);
		});
		index++;
	}
	return lines;
}

export function exploreFailure(
	name: string,
	output: string,
	isError: boolean,
	actions: readonly ExploreAction[],
): ExploreCall["failure"] {
	if (!isError) return undefined;
	if (name !== "bash" && name !== "powershell") return { text: " (failed)", quiet: false };
	const { exitCode } = shellOutcome(output);
	if (exitCode === undefined) return { text: " (failed)", quiet: false };
	const quiet = exitCode === 1 && actions.some((action) => action.kind === "search");
	return {
		text: actions.length > 1 ? ` (command exit ${exitCode})` : ` (exit ${exitCode})`,
		quiet,
	};
}

export function tailLines(text: string, count = TAIL_PREVIEW_ROWS): string[] {
	const lines = normalizeLineEndings(text).replace(/\n+$/u, "").split("\n");
	return lines.slice(Math.max(0, lines.length - count));
}

export function textLines(text: string, color?: ThemeColor): StyledSegment[][] {
	return normalizeLineEndings(text)
		.split("\n")
		.map((line) => (line ? [{ text: line, color }] : []));
}

function advanceWrapEnd(characters: readonly string[], start: number, limit: number): number {
	let end = start;
	let used = 0;
	while (end < characters.length) {
		const columns = visibleWidth(characters[end]!);
		if (used + columns > limit && end > start) break;
		used += columns;
		end++;
	}
	if (end < characters.length && characters[end] !== " ") {
		const space = characters.lastIndexOf(" ", end - 1);
		if (space > start) end = space;
	}
	return end;
}

function wrapRanges(
	characters: readonly string[],
	first: number,
	rest: number,
): Array<[number, number]> {
	const rows: Array<[number, number]> = [];
	let start = 0;
	while (start < characters.length) {
		if (rows.length > 0) {
			while (characters[start] === " ") start++;
		}
		if (start >= characters.length) break;
		const limit = Math.max(1, rows.length === 0 ? first : rest);
		const end = advanceWrapEnd(characters, start, limit);
		let trimmed = end;
		while (trimmed > start && characters[trimmed - 1] === " ") trimmed--;
		rows.push([start, trimmed > start ? trimmed : end]);
		start = end;
	}
	return rows;
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function wrapSegments(
	segments: readonly StyledSegment[],
	first: number,
	rest: number,
): StyledSegment[][] {
	const owners: number[] = [];
	const characters: string[] = [];
	segments.forEach((segment, index) => {
		for (const { segment: character } of graphemes.segment(segment.text)) {
			characters.push(character);
			owners.push(index);
		}
	});
	if (characters.length === 0) return [[]];
	return wrapRanges(characters, first, rest).map(([start, end]) => {
		const row: Array<{ text: string; color?: ThemeColor }> = [];
		for (let position = start; position < end; position++) {
			const color = segments[owners[position]!]!.color;
			const last = row.at(-1);
			if (last && owners[position] === owners[position - 1] && position > start) {
				last.text += characters[position];
			} else {
				row.push({ text: characters[position]!, color });
			}
		}
		return row;
	});
}
