import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { parseFrontmatter, stripFrontmatter } from "@earendil-works/pi-coding-agent";
import type { LoadedSkillSummary } from "../../shared/skill-tokens.ts";
import type { ParsedSkillInvocation } from "../../shared/turn-skill-format.ts";

export interface LoadedSkillFilePayload {
	readonly body: string;
	readonly baseDir: string;
	readonly disableModelInvocation: boolean;
	readonly lineCount: number;
}

interface CachedSkillDocument {
	readonly mtimeMs: number;
	readonly body: string;
}

const MAX_CACHED_SKILL_DOCS = 16;
const skillDocumentCache = new Map<string, CachedSkillDocument>();

/**
 * Loads `SKILL.md` contents once when opening the `Skill Chip` popup,
 * caching by `(path, mtimeMs)` outside the `render()` path.
 */
export function loadSkillDocumentBody(skill: ParsedSkillInvocation): string {
	if (skill.body.trim().length > 0) return skill.body;
	const location = skill.location;
	if (!location || !existsSync(location)) return "";
	try {
		const mtimeMs = statSync(location).mtimeMs;
		const cached = skillDocumentCache.get(location);
		if (cached && cached.mtimeMs === mtimeMs) {
			return cached.body;
		}
		const body = readFileSync(location, "utf8").trim();
		if (skillDocumentCache.size >= MAX_CACHED_SKILL_DOCS) {
			const oldestKey = skillDocumentCache.keys().next().value;
			if (oldestKey !== undefined) skillDocumentCache.delete(oldestKey);
		}
		skillDocumentCache.set(location, { mtimeMs, body });
		return body;
	} catch {
		/* If the file is unreadable, display only the path. */
		return "";
	}
}

export function loadSkillFilePayload(
	filePath: string,
	baseDir?: string,
): LoadedSkillFilePayload | undefined {
	if (!filePath || !existsSync(filePath)) return undefined;
	try {
		const raw = readFileSync(filePath, "utf8");
		const parsed = parseFrontmatter<Record<string, unknown>>(raw);
		const body = stripFrontmatter(raw).trim();
		const disableModelInvocation = parsed.frontmatter?.["disable-model-invocation"] === true;
		const resolvedBaseDir = baseDir || dirname(filePath);
		const lineCount = body ? body.split(/\r?\n/).length : 0;
		return {
			body,
			baseDir: resolvedBaseDir,
			disableModelInvocation,
			lineCount,
		};
	} catch {
		/* Unreadable skill file cannot be expanded. */
		return undefined;
	}
}

export function readSkillBlockForExpansion(skill: LoadedSkillSummary): string | undefined {
	const payload = loadSkillFilePayload(skill.filePath, skill.baseDir);
	if (!payload) return undefined;
	return `<skill name="${skill.name}" location="${skill.filePath}">\nReferences are relative to ${payload.baseDir}.\n\n${payload.body}\n</skill>`;
}
