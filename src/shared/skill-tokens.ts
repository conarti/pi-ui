import { dirname } from "node:path";
import type { SlashCommandInfo } from "@earendil-works/pi-coding-agent";
import { getGlobalSlot } from "./global-slot.ts";

export const BUILTIN_SLASH_COMMAND_NAMES: ReadonlySet<string> = new Set([
	"settings",
	"model",
	"tree",
	"thinking",
	"scoped-models",
	"export",
	"import",
	"share",
	"bug",
	"copy",
	"name",
	"session",
	"changelog",
	"hotkeys",
	"fork",
	"clone",
	"trust",
	"login",
	"logout",
	"new",
	"compact",
	"resume",
	"reload",
	"quit",
]);

export interface LoadedSkillSummary {
	readonly name: string;
	readonly description: string;
	readonly filePath: string;
	readonly baseDir: string;
}

export interface SkillCatalogSnapshot {
	readonly skillsByName: ReadonlyMap<string, LoadedSkillSummary>;
	readonly collidingCommandNames: ReadonlySet<string>;
}

export interface InlineSkillTokenSpan {
	readonly start: number;
	readonly end: number;
	readonly raw: string;
	readonly name: string;
	readonly explicitPrefix: boolean;
	readonly isAtPositionZero: boolean;
}

export interface FindInlineSkillSpansOptions {
	readonly knownSkillNames: ReadonlySet<string>;
	readonly collidingCommandNames?: ReadonlySet<string>;
	readonly skipCodeFences?: boolean;
	readonly skipSkillTags?: boolean;
	readonly excludePos0Collisions?: boolean;
}

interface SkillCatalogSlot {
	provider?: () => SkillCatalogSnapshot;
}

const SKILL_CATALOG_SLOT_KEY = Symbol.for("conarti.pi-ui.skill-catalog-provider.v1");
const EMPTY_CATALOG: SkillCatalogSnapshot = {
	skillsByName: new Map(),
	collidingCommandNames: BUILTIN_SLASH_COMMAND_NAMES,
};
const SKILL_PREFIX = "skill:";
const TRAILING_PUNCT_RE = /[.,;!?)\]]+$/u;
const SKILL_BLOCK_RE = /<skill\s+[^>]+>[\s\S]*?<\/skill>/gi;

function getSkillCatalogSlot(): SkillCatalogSlot {
	return getGlobalSlot<SkillCatalogSlot>(SKILL_CATALOG_SLOT_KEY, () => ({}));
}

export function setActiveSkillCatalogProvider(
	provider: (() => SkillCatalogSnapshot) | undefined,
): void {
	getSkillCatalogSlot().provider = provider;
}

export function getActiveSkillCatalog(): SkillCatalogSnapshot {
	return getSkillCatalogSlot().provider?.() ?? EMPTY_CATALOG;
}

export function normalizeSkillIdentifier(raw: string): string {
	let normalized = raw.trim();
	if (normalized.startsWith("/")) {
		normalized = normalized.slice(1).trim();
	}
	if (normalized.toLowerCase().startsWith(SKILL_PREFIX)) {
		normalized = normalized.slice(SKILL_PREFIX.length).trim();
	}
	return normalized;
}

export function buildSkillCatalogFromCommands(
	commands: readonly SlashCommandInfo[],
): SkillCatalogSnapshot {
	const skillsByName = new Map<string, LoadedSkillSummary>();
	const collidingCommandNames = new Set<string>(BUILTIN_SLASH_COMMAND_NAMES);

	for (const cmd of commands) {
		if (cmd.source === "skill") {
			const name = cmd.name.startsWith(SKILL_PREFIX)
				? cmd.name.slice(SKILL_PREFIX.length)
				: cmd.name;
			if (!name) continue;
			const filePath = cmd.sourceInfo?.path ?? "";
			const baseDir = cmd.sourceInfo?.baseDir ?? (filePath ? dirname(filePath) : "");
			skillsByName.set(name, {
				name,
				description: cmd.description ?? "",
				filePath,
				baseDir,
			});
		} else if (cmd.name) {
			collidingCommandNames.add(cmd.name);
		}
	}

	return { skillsByName, collidingCommandNames };
}

function collectSkippedRanges(
	text: string,
	skipCodeFences: boolean,
	skipSkillTags: boolean,
): readonly { readonly start: number; readonly end: number }[] {
	const ranges: { start: number; end: number }[] = [];

	if (skipSkillTags && text.includes("<skill")) {
		SKILL_BLOCK_RE.lastIndex = 0;
		let match: RegExpExecArray | null;
		while ((match = SKILL_BLOCK_RE.exec(text)) !== null) {
			ranges.push({ start: match.index, end: match.index + match[0].length });
		}
	}

	if (skipCodeFences && (text.includes("```") || text.includes("~~~"))) {
		let offset = 0;
		let fenceMarker: string | undefined;
		let fenceStart = -1;
		const lines = text.split("\n");
		for (let i = 0; i < lines.length; i += 1) {
			const line = lines[i]!;
			const lineEnd = offset + line.length + (i < lines.length - 1 ? 1 : 0);
			const trimmed = line.trimStart();
			const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
			if (!fenceMarker && fenceMatch) {
				fenceMarker = fenceMatch[1]![0]!.repeat(fenceMatch[1]!.length);
				fenceStart = offset;
			} else if (fenceMarker && trimmed.startsWith(fenceMarker)) {
				ranges.push({ start: fenceStart, end: lineEnd });
				fenceMarker = undefined;
				fenceStart = -1;
			}
			offset = lineEnd;
		}
		if (fenceMarker && fenceStart >= 0) {
			ranges.push({ start: fenceStart, end: text.length });
		}
	}

	ranges.sort((a, b) => a.start - b.start);
	return ranges;
}

function isOffsetInsideRanges(
	offset: number,
	ranges: readonly { readonly start: number; readonly end: number }[],
): boolean {
	for (const range of ranges) {
		if (offset < range.start) return false;
		if (offset < range.end) return true;
	}
	return false;
}

function matchCandidateSkillWord(
	rawWord: string,
	knownSkillNames: ReadonlySet<string>,
): { readonly name: string; readonly explicitPrefix: boolean; readonly matchedLength: number } | undefined {
	if (!rawWord.startsWith("/") || rawWord.length < 2) return undefined;
	const afterSlash = rawWord.slice(1);
	if (afterSlash.includes("/")) return undefined;

	const explicitPrefix = afterSlash.startsWith(SKILL_PREFIX);
	const candidateBody = explicitPrefix ? afterSlash.slice(SKILL_PREFIX.length) : afterSlash;
	if (!candidateBody) return undefined;

	if (knownSkillNames.has(candidateBody)) {
		return { name: candidateBody, explicitPrefix, matchedLength: rawWord.length };
	}

	const stripped = candidateBody.replace(TRAILING_PUNCT_RE, "");
	if (stripped && stripped !== candidateBody && knownSkillNames.has(stripped)) {
		const trimLen = candidateBody.length - stripped.length;
		return {
			name: stripped,
			explicitPrefix,
			matchedLength: rawWord.length - trimLen,
		};
	}

	return undefined;
}

function shouldSkipPos0Collision(
	options: FindInlineSkillSpansOptions,
	isAtPositionZero: boolean,
	explicitPrefix: boolean,
	name: string,
): boolean {
	return Boolean(
		options.excludePos0Collisions &&
			isAtPositionZero &&
			!explicitPrefix &&
			options.collidingCommandNames?.has(name),
	);
}

export function findInlineSkillTokenSpans(
	text: string,
	options: FindInlineSkillSpansOptions,
): readonly InlineSkillTokenSpan[] {
	if (!text || !text.includes("/") || options.knownSkillNames.size === 0) return [];

	const skipped = collectSkippedRanges(
		text,
		options.skipCodeFences ?? true,
		options.skipSkillTags ?? true,
	);
	const spans: InlineSkillTokenSpan[] = [];
	let i = 0;

	while (i < text.length) {
		if (/\s/u.test(text[i]!)) {
			i += 1;
			continue;
		}
		const wordStart = i;
		while (i < text.length && !/\s/u.test(text[i]!)) {
			i += 1;
		}
		if (text[wordStart] !== "/" || isOffsetInsideRanges(wordStart, skipped)) {
			continue;
		}
		const matched = matchCandidateSkillWord(text.slice(wordStart, i), options.knownSkillNames);
		if (!matched) continue;

		const isAtPositionZero = text.slice(0, wordStart).trim().length === 0;
		if (shouldSkipPos0Collision(options, isAtPositionZero, matched.explicitPrefix, matched.name)) {
			continue;
		}

		const spanEnd = wordStart + matched.matchedLength;
		spans.push({
			start: wordStart,
			end: spanEnd,
			raw: text.slice(wordStart, spanEnd),
			name: matched.name,
			explicitPrefix: matched.explicitPrefix,
			isAtPositionZero,
		});
	}

	return spans;
}

export function normalizeInlineSkillTokens(
	text: string,
	spans: readonly InlineSkillTokenSpan[],
): string {
	if (spans.length === 0) return text;
	let out = "";
	let pos = 0;
	for (const span of spans) {
		if (span.start < pos) continue;
		out += text.slice(pos, span.start);
		out += `/${span.name}`;
		pos = span.end;
	}
	if (pos < text.length) out += text.slice(pos);
	return out;
}

export function formatSkillCopyToken(
	skillName: string,
	options: {
		readonly atPositionZero: boolean;
		readonly collidingCommandNames?: ReadonlySet<string>;
	},
): string {
	if (options.atPositionZero && options.collidingCommandNames?.has(skillName)) {
		return `/skill:${skillName}`;
	}
	return `/${skillName}`;
}

export function formatPromptCopyTextFromPreview(
	previewText: string,
	knownSkillNames: ReadonlySet<string>,
	collidingCommandNames: ReadonlySet<string> | undefined,
): string {
	if (!previewText || !collidingCommandNames || collidingCommandNames.size === 0) {
		return previewText;
	}
	const leadingMatch = /^(\s*)\/([^\s/]+)/u.exec(previewText);
	if (!leadingMatch) return previewText;
	const leadingWs = leadingMatch[1] ?? "";
	const rawName = leadingMatch[2] ?? "";
	const strippedName = rawName.replace(TRAILING_PUNCT_RE, "");
	const matchedName = knownSkillNames.has(rawName)
		? rawName
		: strippedName && knownSkillNames.has(strippedName)
			? strippedName
			: undefined;
	if (!matchedName || !collidingCommandNames.has(matchedName)) {
		return previewText;
	}
	const tokenStart = leadingWs.length;
	const tokenEnd = tokenStart + 1 + matchedName.length;
	return `${leadingWs}/skill:${matchedName}${previewText.slice(tokenEnd)}`;
}
