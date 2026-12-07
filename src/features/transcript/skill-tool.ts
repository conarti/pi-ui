import {
	formatSkillsForPrompt,
	type ExtensionAPI,
	type Skill,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { buildSkillCatalogFromCommands } from "../../shared/skill-tokens.ts";
import { shortenSkillPath } from "../../shared/turn-skill-format.ts";
import { loadSkillFilePayload } from "./skill-document-loader.ts";

export const SKILL_TOOL_NAME = "skill";

export interface SkillToolDetails {
	readonly name: string;
	readonly location: string;
	readonly shortLocation?: string;
	readonly lineCount: number;
}

const skillToolParameters = Type.Object({
	name: Type.String({
		description:
			"Skill name from <available_skills> (optional leading '/' or 'skill:' prefix is accepted).",
	}),
	args: Type.Optional(
		Type.String({
			description: "Optional arguments or task context to attach alongside the loaded skill.",
		}),
	),
});

const SKILL_LOAD_READ_LINE =
	"Use the read tool to load a skill's file when the task matches its description.";
const SKILL_LOAD_TOOL_LINE =
	"Use the skill tool with the skill's name to load a skill when the task matches its description.";

export function normalizeSkillToolName(rawName: string): string {
	let normalized = rawName.trim();
	if (normalized.startsWith("/")) {
		normalized = normalized.slice(1).trim();
	}
	if (normalized.toLowerCase().startsWith("skill:")) {
		normalized = normalized.slice(6).trim();
	}
	return normalized;
}

export function buildSkillToolSkillsSection(skills: readonly Skill[]): string | undefined {
	const visible = skills.filter((skill) => !skill.disableModelInvocation);
	if (visible.length === 0) return undefined;
	const formatted = formatSkillsForPrompt(visible, "read").trim();
	if (!formatted) return undefined;
	if (formatted.includes(SKILL_LOAD_READ_LINE)) {
		return formatted.replace(SKILL_LOAD_READ_LINE, SKILL_LOAD_TOOL_LINE);
	}
	return `${SKILL_LOAD_TOOL_LINE}\n${formatted}`;
}

export function registerSkillTool(pi: ExtensionAPI): void {
	pi.registerTool({
		name: SKILL_TOOL_NAME,
		label: "Skill",
		description:
			"Load a named skill from <available_skills> and return its full Markdown instructions.",
		exposure: "model-only",
		annotations: { readOnlyHint: true },
		promptSnippet: "Load a skill by name to read its full instructions",
		promptGuidelines: [
			'Use the skill tool directly (never batch read("...") on SKILL.md inside codemode) whenever a task matches a skill in <available_skills>.',
		],
		parameters: skillToolParameters,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const requestedName = normalizeSkillToolName(params.name);
			if (!requestedName) {
				throw new Error("Skill name is required.");
			}

			const catalog = buildSkillCatalogFromCommands(pi.getCommands());
			const skill = catalog.skillsByName.get(requestedName);
			if (!skill) {
				throw new Error(`Unknown skill "${requestedName}".`);
			}

			const payload = loadSkillFilePayload(skill.filePath, skill.baseDir);
			if (!payload) {
				throw new Error(`Could not read skill "${skill.name}" at ${skill.filePath}.`);
			}
			if (payload.disableModelInvocation) {
				throw new Error(
					`Skill "${skill.name}" sets disable-model-invocation: true and can only be invoked explicitly by the user.`,
				);
			}

			const trimmedArgs = params.args?.trim();
			const skillXml = `<skill name="${skill.name}" location="${skill.filePath}">\nReferences are relative to ${payload.baseDir}.\n\n${payload.body}\n</skill>`;
			const text = trimmedArgs
				? `${skillXml}\n\n<skill_args>\n${trimmedArgs}\n</skill_args>`
				: skillXml;

			const details: SkillToolDetails = {
				name: skill.name,
				location: skill.filePath,
				shortLocation: shortenSkillPath(skill.filePath, ctx.cwd),
				lineCount: payload.lineCount,
			};

			return {
				content: [{ type: "text", text }],
				details,
			};
		},
	});

	pi.on("before_agent_start", (event) => {
		const opts = event.systemPromptOptions;
		if (!opts || !opts.selectedTools.includes(SKILL_TOOL_NAME)) return;
		const section = buildSkillToolSkillsSection(opts.skills);
		if (!section) return;
		opts.sections.skills = section;
	});
}
