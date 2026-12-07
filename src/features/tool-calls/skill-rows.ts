import { homedir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	truncateToWidth,
	visibleWidth,
	type Component,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { getActiveGlobalTheme } from "../../shared/ansi.ts";
import { computeOuterCanvasMargin } from "../../shared/host-margins.ts";
import { getActiveSkillCatalog } from "../../shared/skill-tokens.ts";
import {
	renderStyledSkillChip,
	shortenSkillPath,
	type ParsedSkillInvocation,
} from "../../shared/turn-skill-format.ts";
import { toggleSkillPreviewPopup } from "../transcript/index.ts";
import { asRecordArgs } from "./group-core.ts";
import { getTextResult, pathOf } from "./invocation.ts";
import type { ToolRowLike } from "./grouping.ts";

export interface AgentSkillInvocation {
	readonly skill: ParsedSkillInvocation;
	readonly isError: boolean;
	readonly isRunning: boolean;
	readonly errorReason?: string;
}

interface SkillChipRowHit {
	readonly y: number;
	readonly xStart: number;
	readonly xEnd: number;
	readonly skill: ParsedSkillInvocation;
}

interface ValidatedSkillToolDetails {
	readonly name?: string;
	readonly location?: string;
	readonly shortLocation?: string;
	readonly lineCount?: number;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function normalizeSkillPath(rawPath: string, cwd: string): string {
	const trimmed = rawPath.trim();
	if (!trimmed) return "";
	const expanded = trimmed.startsWith("~/") ? `${homedir()}${trimmed.slice(1)}` : trimmed;
	return resolve(cwd, expanded).replaceAll("\\", "/");
}

function normalizeSkillNameArg(raw: unknown): string {
	if (typeof raw !== "string") return "";
	let normalized = raw.trim();
	if (normalized.startsWith("/")) normalized = normalized.slice(1).trim();
	if (normalized.toLowerCase().startsWith("skill:")) normalized = normalized.slice(6).trim();
	return normalized;
}

function readSkillToolDetails(raw: unknown): ValidatedSkillToolDetails {
	if (!isObjectRecord(raw)) return {};
	return {
		name: typeof raw.name === "string" ? raw.name.trim() : undefined,
		location: typeof raw.location === "string" ? raw.location.trim() : undefined,
		shortLocation: typeof raw.shortLocation === "string" ? raw.shortLocation.trim() : undefined,
		lineCount: typeof raw.lineCount === "number" ? raw.lineCount : undefined,
	};
}

function extractFirstErrorLine(result: ToolRowLike["result"]): string | undefined {
	if (!result) return undefined;
	const text = getTextResult(result).trim();
	if (!text) return undefined;
	const firstLine = text.split(/\r?\n/u).find((line) => line.trim().length > 0);
	return firstLine?.trim();
}

function classifySkillToolRow(row: ToolRowLike, cwd: string): AgentSkillInvocation {
	const args = asRecordArgs(row.args);
	const details = readSkillToolDetails(row.result?.details);
	const rawName = details.name || normalizeSkillNameArg(args.name) || "skill";
	const catalogMatch = getActiveSkillCatalog().skillsByName.get(rawName);
	const location = details.location || catalogMatch?.filePath || undefined;
	const shortLocation = details.shortLocation || shortenSkillPath(location, cwd);
	const isRunning = !row.result || row.isPartial;
	const isError = Boolean(row.result?.isError && !row.isPartial);
	const errorReason = isError ? extractFirstErrorLine(row.result) : undefined;

	return {
		skill: {
			id: `agent-skill:${row.toolCallId}:${rawName}`,
			name: rawName,
			location,
			shortLocation,
			body: "",
			lineCount: details.lineCount ?? 0,
		},
		isError,
		isRunning,
		errorReason,
	};
}

function classifyReadSkillRow(row: ToolRowLike, cwd: string): AgentSkillInvocation | undefined {
	const rawPath = pathOf(asRecordArgs(row.args)).trim();
	if (!rawPath) return undefined;
	const normalizedTarget = normalizeSkillPath(rawPath, cwd);
	if (!normalizedTarget) return undefined;

	const catalog = getActiveSkillCatalog();
	let matchedName: string | undefined;
	let matchedLocation: string | undefined;

	for (const skill of catalog.skillsByName.values()) {
		if (!skill.filePath) continue;
		if (normalizeSkillPath(skill.filePath, cwd) === normalizedTarget) {
			matchedName = skill.name;
			matchedLocation = skill.filePath;
			break;
		}
	}

	/* Fallback for resumed sessions: match exact SKILL.md entry file under a named skill directory */
	if (!matchedName) {
		if (basename(normalizedTarget) !== "SKILL.md") return undefined;
		const parentDirName = basename(dirname(normalizedTarget)).trim();
		if (!parentDirName || parentDirName === "." || parentDirName === "/") return undefined;
		matchedName = parentDirName;
		matchedLocation = normalizedTarget;
	}

	const isRunning = !row.result || row.isPartial;
	const isError = Boolean(row.result?.isError && !row.isPartial);
	const errorReason = isError ? extractFirstErrorLine(row.result) : undefined;

	return {
		skill: {
			id: `agent-read-skill:${row.toolCallId}:${matchedName}`,
			name: matchedName,
			location: matchedLocation,
			shortLocation: shortenSkillPath(matchedLocation, cwd),
			body: "",
			lineCount: 0,
		},
		isError,
		isRunning,
		errorReason,
	};
}

export function classifyAgentSkillInvocation(
	row: ToolRowLike,
	cwd: string,
): AgentSkillInvocation | undefined {
	if (row.toolName === "skill") return classifySkillToolRow(row, cwd);
	if (row.toolName === "read") return classifyReadSkillRow(row, cwd);
	return undefined;
}

export function deduplicateAgentSkillInvocations(
	invocations: readonly AgentSkillInvocation[],
): readonly AgentSkillInvocation[] {
	const seen = new Set<string>();
	const out: AgentSkillInvocation[] = [];
	for (const item of invocations) {
		if (seen.has(item.skill.name)) continue;
		seen.add(item.skill.name);
		out.push(item);
	}
	return out;
}

function buildSuccessSkillRow(params: {
	readonly invocations: readonly AgentSkillInvocation[];
	readonly width: number;
	readonly theme: Theme;
}): { readonly lines: string[]; readonly hits: readonly SkillChipRowHit[] } {
	const { invocations, width, theme } = params;
	const outer = computeOuterCanvasMargin(width);
	const avail = Math.max(8, width - outer * 2);
	const running = invocations.some((item) => item.isRunning);
	const glyph = running ? theme.fg("accent", "◐") : theme.fg("success", "●");
	const label = theme.fg("toolTitle", theme.bold("Skill"));
	const prefix = `${" ".repeat(outer)}${glyph} ${label} `;
	let col = outer + visibleWidth(`${glyph} ${label} `);
	const maxEndCol = outer + avail;

	let line = prefix;
	const hits: SkillChipRowHit[] = [];

	for (let i = 0; i < invocations.length; i += 1) {
		const item = invocations[i]!;
		const chip = renderStyledSkillChip(item.skill.name, theme);
		const sep = i > 0 ? " " : "";
		const chipW = visibleWidth(chip.styled);
		const startCol = col + sep.length;
		if (startCol + chipW > maxEndCol) {
			line = truncateToWidth(`${line}${sep}${chip.styled}`, maxEndCol, "…");
			break;
		}
		line += `${sep}${chip.styled}`;
		hits.push({
			y: 0,
			xStart: startCol,
			xEnd: startCol + chipW,
			skill: item.skill,
		});
		col = startCol + chipW;
	}

	return { lines: [line], hits };
}

function buildErrorSkillRow(params: {
	readonly invocation: AgentSkillInvocation;
	readonly width: number;
	readonly theme: Theme;
}): { readonly lines: string[]; readonly hits: readonly SkillChipRowHit[] } {
	const { invocation, width, theme } = params;
	const outer = computeOuterCanvasMargin(width);
	const maxEndCol = outer + Math.max(8, width - outer * 2);
	const glyph = theme.fg("error", "×");
	const label = theme.fg("error", theme.bold("Skill"));
	const prefix = `${" ".repeat(outer)}${glyph} ${label} `;
	const chip = renderStyledSkillChip(invocation.skill.name, theme);
	const startCol = outer + visibleWidth(`${glyph} ${label} `);
	const chipW = visibleWidth(chip.styled);

	const reason = invocation.errorReason?.trim();
	const reasonTail = reason ? theme.fg("error", ` — ${reason}`) : "";
	const rawLine = `${prefix}${chip.styled}${reasonTail}`;
	const line = truncateToWidth(rawLine, maxEndCol, "…");
	const hits: SkillChipRowHit[] =
		startCol + chipW <= maxEndCol
			? [{ y: 0, xStart: startCol, xEnd: startCol + chipW, skill: invocation.skill }]
			: [];

	return { lines: [line], hits };
}

export function createAgentSkillRowComponent(params: {
	readonly rows: readonly ToolRowLike[];
	readonly isErrorRow: boolean;
	readonly getTheme: () => Theme | undefined;
	readonly getCwd: () => string;
}): Component {
	let cachedWidth = -1;
	let cachedTheme: Theme | undefined;
	let cachedSignature = "";
	let cachedLines: string[] = [];
	let cachedHits: readonly SkillChipRowHit[] = [];

	const resolveInvocations = (): readonly AgentSkillInvocation[] => {
		const cwd = params.getCwd();
		const parsed: AgentSkillInvocation[] = [];
		for (const row of params.rows) {
			const item = classifyAgentSkillInvocation(row, cwd);
			if (item) parsed.push(item);
		}
		return params.isErrorRow ? parsed.slice(0, 1) : deduplicateAgentSkillInvocations(parsed);
	};

	const buildSignature = (items: readonly AgentSkillInvocation[]): string =>
		items
			.map(
				(item) =>
					`${item.skill.name}:${item.isRunning ? "r" : item.isError ? "e" : "s"}:${item.errorReason ?? ""}`,
			)
			.join("|");

	return {
		render(width: number): string[] {
			const theme = getActiveGlobalTheme(params.getTheme());
			const items = resolveInvocations();
			if (items.length === 0) {
				cachedLines = [];
				cachedHits = [];
				return cachedLines;
			}
			const sig = buildSignature(items);
			if (width === cachedWidth && theme === cachedTheme && sig === cachedSignature) {
				return cachedLines;
			}
			const built = params.isErrorRow
				? buildErrorSkillRow({ invocation: items[0]!, width, theme })
				: buildSuccessSkillRow({ invocations: items, width, theme });
			cachedWidth = width;
			cachedTheme = theme;
			cachedSignature = sig;
			cachedLines = built.lines;
			cachedHits = built.hits;
			return cachedLines;
		},

		invalidate(): void {
			cachedWidth = -1;
		},

		handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
			if (event.button !== "left" || (event.type !== "press" && event.type !== "click")) {
				return undefined;
			}
			const hit = cachedHits.find(
				(item) => item.y === event.y && event.x >= item.xStart && event.x < item.xEnd,
			);
			if (!hit) return undefined;
			if (event.type === "press") return { handled: true, render: false };
			toggleSkillPreviewPopup(hit.skill, event.screenX ?? event.x, event.screenY ?? event.y);
			return { handled: true, render: true };
		},
	};
}
