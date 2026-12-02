import { existsSync, readFileSync, statSync } from "node:fs";
import type { ParsedSkillInvocation } from "../../shared/turn-skill-format.ts";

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
