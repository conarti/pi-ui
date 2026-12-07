import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	buildSkillCatalogFromCommands,
	findInlineSkillTokenSpans,
	normalizeInlineSkillTokens,
	setActiveSkillCatalogProvider,
	type SkillCatalogSnapshot,
} from "../../shared/skill-tokens.ts";
import { readSkillBlockForExpansion } from "./skill-document-loader.ts";

export function expandInlineSkillsInPrompt(
	text: string,
	catalog: SkillCatalogSnapshot,
): { readonly transformed: boolean; readonly text: string } {
	if (!text || !text.includes("/") || catalog.skillsByName.size === 0) {
		return { transformed: false, text };
	}

	const knownSkillNames = new Set(catalog.skillsByName.keys());
	const spans = findInlineSkillTokenSpans(text, {
		knownSkillNames,
		collidingCommandNames: catalog.collidingCommandNames,
		skipCodeFences: true,
		skipSkillTags: true,
		excludePos0Collisions: true,
	});
	if (spans.length === 0) {
		return { transformed: false, text };
	}

	const seen = new Set<string>();
	const blocks: string[] = [];
	const expandedNames = new Set<string>();

	for (const span of spans) {
		if (seen.has(span.name)) continue;
		seen.add(span.name);
		const skill = catalog.skillsByName.get(span.name);
		if (!skill) continue;
		const block = readSkillBlockForExpansion(skill);
		if (!block) continue;
		blocks.push(block);
		expandedNames.add(span.name);
	}

	if (blocks.length === 0) {
		return { transformed: false, text };
	}

	const expandedSpans = spans.filter((span) => expandedNames.has(span.name));
	const normalizedBody = normalizeInlineSkillTokens(text, expandedSpans);
	return {
		transformed: true,
		text: `${blocks.join("\n\n")}\n\n${normalizedBody}`,
	};
}

export function registerInlineSkillExpansion(pi: ExtensionAPI): void {
	const provideCatalog = () => buildSkillCatalogFromCommands(pi.getCommands());
	setActiveSkillCatalogProvider(provideCatalog);

	pi.on("session_start", () => {
		setActiveSkillCatalogProvider(provideCatalog);
	});

	pi.on("input", (event) => {
		const expanded = expandInlineSkillsInPrompt(event.text, provideCatalog());
		if (!expanded.transformed) {
			return { action: "continue" };
		}
		return {
			action: "transform",
			text: expanded.text,
			images: event.images,
		};
	});

	pi.on("session_shutdown", () => {
		setActiveSkillCatalogProvider(undefined);
	});
}
