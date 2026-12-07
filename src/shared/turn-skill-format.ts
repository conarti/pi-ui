import { homedir } from "node:os";
import { relative } from "node:path";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { getThemeSurfacePalette, mixRgb, themeBgRgb, themeFgRgb, type RgbTuple } from "./ansi.ts";
import { t } from "./i18n.ts";
import {
	findInlineSkillTokenSpans,
	formatPromptCopyTextFromPreview,
	getActiveSkillCatalog,
	normalizeInlineSkillTokens,
} from "./skill-tokens.ts";

export type TimestampFormat = "datetime" | "time" | "off";

export interface ParsedSkillInvocation {
	readonly id: string;
	readonly name: string;
	readonly location?: string;
	readonly shortLocation?: string;
	readonly body: string;
	readonly lineCount: number;
}

export interface ExtractedSkillPrompt {
	readonly skills: readonly ParsedSkillInvocation[];
	readonly leadingOnlySkills: readonly ParsedSkillInvocation[];
	readonly userText: string;
	readonly cleanCopyText: string;
	readonly previewText: string;
}

interface ExtractSkillOptions {
	readonly cwd?: string;
	readonly collidingCommandNames?: ReadonlySet<string>;
}

interface FormatTurnTimeOptions {
	readonly mode?: TimestampFormat;
	readonly now?: Date;
}

const SHORT_MONTHS = [
	"Jan",
	"Feb",
	"Mar",
	"Apr",
	"May",
	"Jun",
	"Jul",
	"Aug",
	"Sep",
	"Oct",
	"Nov",
	"Dec",
] as const;
const LEADING_SKILL_TAG_RE = /^\s*<skill\s+([^>]+)>([\s\S]*?)<\/skill>/i;
const ATTR_RE = /\b(name|location)="([^"]*)"/gi;
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

export function formatTranscriptTimestamp(
	timestamp: number | string | undefined,
	mode: TimestampFormat,
	now: Date = new Date(),
): string {
	if (mode === "off" || timestamp === undefined) return "";
	const date = new Date(timestamp);
	if (Number.isNaN(date.getTime())) return "";
	const hours = String(date.getHours()).padStart(2, "0");
	const minutes = String(date.getMinutes()).padStart(2, "0");
	const time = `${hours}:${minutes}`;
	if (mode === "time") return time;
	const year = date.getFullYear();
	const month = SHORT_MONTHS[date.getMonth()];
	return `${date.getDate()} ${month}${year === now.getFullYear() ? "" : ` ${year}`}, ${time}`;
}

export function shortenSkillPath(
	filePath: string | undefined,
	cwd = process.cwd(),
): string | undefined {
	if (!filePath) return undefined;
	const trimmed = filePath.trim();
	if (!trimmed) return undefined;
	try {
		const rel = relative(cwd, trimmed).replaceAll("\\", "/");
		if (rel && !rel.startsWith("..") && !rel.startsWith("/")) {
			return rel;
		}
	} catch {
		/* Ignore paths on different filesystem roots */
	}
	const home = homedir();
	if (home && trimmed.startsWith(home)) {
		return `~${trimmed.slice(home.length)}`;
	}
	return trimmed;
}

function cleanSkillBody(rawBody: string): string {
	return rawBody.replace(/^\s*References are relative to [^\n]+\n+/i, "").trim();
}

export function serializeSkillBlockTag(skillBlock: {
	readonly name?: string;
	readonly location?: string;
	readonly content?: string;
}): string {
	const name = String(skillBlock.name ?? "").trim();
	const location = String(skillBlock.location ?? "").trim();
	const content = String(skillBlock.content ?? "");
	const locAttr = location ? ` location="${location}"` : "";
	return `<skill name="${name}"${locAttr}>\n${content}\n</skill>`;
}

function parseSkillTagAttributes(
	attrText: string,
): { readonly name: string; readonly location: string } {
	let rawName = "";
	let rawLoc = "";
	ATTR_RE.lastIndex = 0;
	let match: RegExpExecArray | null;
	while ((match = ATTR_RE.exec(attrText)) !== null) {
		const key = match[1]?.toLowerCase();
		if (key === "name") rawName = match[2] ?? "";
		else if (key === "location") rawLoc = match[2] ?? "";
	}
	return { name: rawName.trim(), location: rawLoc.trim() };
}

export function splitLeadingSkillTagsPrefix(rawText: string): {
	readonly prefix: string;
	readonly remainder: string;
} {
	if (!rawText.includes("<skill")) {
		return { prefix: "", remainder: rawText };
	}
	let remaining = rawText;
	let consumed = 0;
	for (
		let tag = LEADING_SKILL_TAG_RE.exec(remaining);
		tag;
		tag = LEADING_SKILL_TAG_RE.exec(remaining)
	) {
		const [full, attrText = ""] = tag;
		const attrs = parseSkillTagAttributes(attrText);
		if (!attrs.name) break;
		consumed += full.length;
		remaining = remaining.slice(full.length);
	}
	if (consumed === 0) return { prefix: "", remainder: rawText };
	const trailingWs = /^\s*/.exec(remaining)?.[0] ?? "";
	return {
		prefix: rawText.slice(0, consumed + trailingWs.length),
		remainder: remaining.slice(trailingWs.length),
	};
}

export function composeSkillPreviewText(
	extracted: Pick<ExtractedSkillPrompt, "skills" | "leadingOnlySkills">,
	bodyText: string,
): string {
	const trimmedBody = bodyText.trim();
	if (extracted.skills.length === 0) return trimmedBody;
	const skillNames = new Set(extracted.skills.map((skill) => skill.name));
	const inlineSpans = findInlineSkillTokenSpans(trimmedBody, {
		knownSkillNames: skillNames,
		skipCodeFences: true,
		skipSkillTags: false,
		excludePos0Collisions: false,
	});
	const normalizedBody = normalizeInlineSkillTokens(trimmedBody, inlineSpans);
	const inlineNames = new Set(inlineSpans.map((span) => span.name));
	const leadingSkills = extracted.skills.filter((skill) => !inlineNames.has(skill.name));
	if (leadingSkills.length === 0) return normalizedBody;
	const leadingTokens = leadingSkills.map((skill) => `/${skill.name}`).join(" ");
	return normalizedBody ? `${leadingTokens} ${normalizedBody}` : leadingTokens;
}

export function extractSkillInvocations(
	rawText: string,
	options?: ExtractSkillOptions,
): ExtractedSkillPrompt {
	if (!rawText.includes("<skill")) {
		const trimmed = rawText.trim();
		return {
			skills: [],
			leadingOnlySkills: [],
			userText: rawText,
			cleanCopyText: trimmed,
			previewText: trimmed,
		};
	}

	const cwd = options?.cwd ?? process.cwd();
	const skills: ParsedSkillInvocation[] = [];
	let remaining = rawText;

	for (
		let tag = LEADING_SKILL_TAG_RE.exec(remaining);
		tag;
		tag = LEADING_SKILL_TAG_RE.exec(remaining)
	) {
		const [full, attrText = "", rawBody = ""] = tag;
		const attrs = parseSkillTagAttributes(attrText);
		if (!attrs.name) break;

		const body = cleanSkillBody(rawBody);
		const lines = body ? body.split(/\r?\n/) : [];
		skills.push({
			id: `skill:${skills.length}:${attrs.name}`,
			name: attrs.name,
			location: attrs.location || undefined,
			shortLocation: shortenSkillPath(attrs.location, cwd),
			body,
			lineCount: lines.length,
		});
		remaining = remaining.slice(full.length);
	}

	if (skills.length === 0) {
		const trimmed = rawText.trim();
		return {
			skills: [],
			leadingOnlySkills: [],
			userText: rawText,
			cleanCopyText: trimmed,
			previewText: trimmed,
		};
	}

	const userText = remaining.trim();
	const skillNames = new Set(skills.map((skill) => skill.name));
	const inlineSpans = findInlineSkillTokenSpans(userText, {
		knownSkillNames: skillNames,
		skipCodeFences: true,
		skipSkillTags: false,
		excludePos0Collisions: false,
	});
	const inlineNames = new Set(inlineSpans.map((span) => span.name));
	const leadingOnlySkills = skills.filter((skill) => !inlineNames.has(skill.name));
	const normalizedBody = normalizeInlineSkillTokens(userText, inlineSpans);
	const leadingShort = leadingOnlySkills.map((skill) => `/${skill.name}`).join(" ");
	const previewText = leadingShort
		? normalizedBody
			? `${leadingShort} ${normalizedBody}`
			: leadingShort
		: normalizedBody;
	const collidingCommandNames =
		options?.collidingCommandNames ?? getActiveSkillCatalog().collidingCommandNames;
	const cleanCopyText = formatPromptCopyTextFromPreview(
		previewText,
		skillNames,
		collidingCommandNames,
	);

	return { skills, leadingOnlySkills, userText, cleanCopyText, previewText };
}

export function resolveSkillChipColors(
	theme: Theme,
	active = false,
): { readonly bg: RgbTuple; readonly fg: RgbTuple } {
	const palette = getThemeSurfacePalette(theme);
	const light = palette.isLight;
	const bg = active
		? mixRgb(palette.userCardBg, palette.accent, light ? 0.24 : 0.3)
		: mixRgb(palette.userCardBg, palette.accent, light ? 0.14 : 0.2);
	const fg = light
		? mixRgb([15, 23, 42], palette.accent, 0.72)
		: mixRgb([224, 236, 252], palette.accentBright, 0.45);
	return { bg, fg };
}

export function renderStyledSkillChip(
	skillName: string,
	theme: Theme,
	options?: { active?: boolean },
): { styled: string; plainLabel: string } {
	const plainLabel = `/${skillName}`;
	const { bg, fg } = resolveSkillChipColors(theme, Boolean(options?.active));

	return {
		plainLabel,
		styled: themeBgRgb(theme, bg, themeFgRgb(theme, fg, ` ${plainLabel} `)),
	};
}

export function sanitizeTurnText(text: string): string {
	return stripTerminalSequences(text.replace(/\r\n?/g, "\n")).replace(CONTROL_CHARS_RE, "");
}

export function summarizeTurnTitle(prompt: string, ordinal: number): string {
	const preview = extractSkillInvocations(prompt).previewText;
	const oneLine = preview.replace(/\s+/g, " ").trim();
	return oneLine || t("turn.fallbackTitle", { ordinal });
}

export function formatTurnTime(
	timestamp: number | string | undefined,
	options?: FormatTurnTimeOptions,
): string {
	if (timestamp === undefined) return "";
	return formatTranscriptTimestamp(timestamp, options?.mode ?? "datetime", options?.now);
}
