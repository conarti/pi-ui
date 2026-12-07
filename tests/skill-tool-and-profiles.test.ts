import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	buildSubagentCliArgs,
	BUILTIN_EXPLORER_PROFILE,
	parseSubagentProfileMarkdown,
	resolveBuiltinSubagentProfile,
} from "../src/features/subagent/core.ts";
import {
	contentText,
	createInteractiveHarness,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	getCurrentSystemPrompt,
	getCurrentTools,
} from "./harness/index.ts";

const tempDirs: string[] = [];

function createSkillFixtureDir(
	skills: ReadonlyArray<{
		readonly name: string;
		readonly description: string;
		readonly body: string;
		readonly disableModelInvocation?: boolean;
	}>,
): { readonly rootDir: string; readonly pathsByName: ReadonlyMap<string, string> } {
	const rootDir = mkdtempSync(join(tmpdir(), "pi-ui-skill-tool-"));
	tempDirs.push(rootDir);
	const pathsByName = new Map<string, string>();
	for (const skill of skills) {
		const dir = join(rootDir, skill.name);
		mkdirSync(dir, { recursive: true });
		const filePath = join(dir, "SKILL.md");
		const frontmatter = [
			"---",
			`name: ${skill.name}`,
			`description: ${skill.description}`,
			...(skill.disableModelInvocation ? ["disable-model-invocation: true"] : []),
			"---",
			"",
			skill.body,
		].join("\n");
		writeFileSync(filePath, frontmatter, "utf8");
		pathsByName.set(skill.name, filePath);
	}
	return { rootDir, pathsByName };
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("Ticket #74: Hybrid model-only skill tool, <skills> prompt guidance, and Plan/Auto read-only permissions", () => {
	it("exposes model-only skill tool, updates <skills> prompt guidance, normalizes names, and rejects disable-model-invocation and unknown skills", async () => {
		const fixture = createSkillFixtureDir([
			{ name: "tdd", description: "Red before green", body: "# TDD\nWrite a failing test first." },
			{
				name: "user-only",
				description: "User-invoked workflow",
				body: "User only instructions.",
				disableModelInvocation: true,
			},
		]);

		const harness = await createInteractiveHarness({
			width: 120,
			height: 30,
			additionalSkillPaths: [fixture.rootDir],
			responses: [
				fauxAssistantMessage([
					fauxToolCall("skill", { name: "/tdd", args: "parser module" }),
					fauxToolCall("skill", { name: "user-only" }),
					fauxToolCall("skill", { name: "does-not-exist" }),
				]),
				fauxAssistantMessage(fauxText("Completed skill calls.")),
				fauxAssistantMessage(fauxText("User invoked disabled-for-model skill cleanly.")),
			],
		});

		try {
			await harness.submitInput("Load skills for this task");

			const firstCall = harness.calls[0];
			expect(firstCall).toBeDefined();
			const systemPrompt = getCurrentSystemPrompt(firstCall!.context.messages) ?? "";
			expect(systemPrompt).toContain("<available_skills>");
			expect(systemPrompt).toContain("<name>tdd</name>");
			expect(systemPrompt).not.toContain("<name>user-only</name>");
			expect(systemPrompt).toContain("Use the skill tool");
			expect(systemPrompt).not.toContain("Use the read tool to load a skill's file");

			const tools = getCurrentTools(firstCall!.context.messages) ?? [];
			expect(tools.some((tool) => tool.name === "skill")).toBe(true);

			const secondCall = harness.calls[1];
			expect(secondCall).toBeDefined();
			const toolResults = secondCall!.context.messages.filter((m) => m.role === "toolResult");
			expect(toolResults).toHaveLength(3);

			const tddResult = toolResults[0]!;
			expect(tddResult.isError).toBe(false);
			const tddText = contentText(tddResult.content);
			expect(tddText).toContain(`<skill name="tdd" location="${fixture.pathsByName.get("tdd")}">`);
			expect(tddText).toContain("References are relative to");
			expect(tddText).toContain("Write a failing test first.");
			expect(tddText).toContain("parser module");

			const disabledResult = toolResults[1]!;
			expect(disabledResult.isError).toBe(true);
			expect(contentText(disabledResult.content)).toMatch(/disable-model-invocation|user/i);

			const unknownResult = toolResults[2]!;
			expect(unknownResult.isError).toBe(true);
			expect(contentText(unknownResult.content)).toMatch(/unknown skill/i);

			/* User-invoked /user-only in the composer still expands and works */
			await harness.submitInput("Run /user-only now");
			const thirdCall = harness.calls[2];
			const lastUser = thirdCall!.context.messages.findLast((m) => m.role === "user");
			const userText =
				typeof lastUser?.content === "string"
					? lastUser.content
					: contentText(lastUser?.content ?? []);
			expect(userText).toContain('<skill name="user-only"');
			expect(userText).toContain("User only instructions.");
		} finally {
			await harness.dispose();
		}
	});

	it("permits read-only skill tool in Plan and Auto modes without blocking or Permission Prompt", async () => {
		const fixture = createSkillFixtureDir([
			{ name: "grilling", description: "Ask sharp questions", body: "Grill the requirements." },
		]);

		const planHarness = await createInteractiveHarness({
			width: 120,
			height: 30,
			flags: { plan: true },
			additionalSkillPaths: [fixture.rootDir],
			responses: [
				fauxAssistantMessage([fauxToolCall("skill", { name: "skill:grilling" })]),
				fauxAssistantMessage(fauxText("Planned with grilling.")),
			],
		});

		try {
			await planHarness.submitInput("Plan the architecture");
			const secondCall = planHarness.calls[1];
			const toolResult = secondCall?.context.messages.find((m) => m.role === "toolResult");
			expect(toolResult?.isError).toBe(false);
			expect(contentText(toolResult?.content ?? [])).toContain("Grill the requirements.");
		} finally {
			await planHarness.dispose();
		}

		const autoHarness = await createInteractiveHarness({
			width: 120,
			height: 30,
			additionalSkillPaths: [fixture.rootDir],
			responses: [
				fauxAssistantMessage([fauxToolCall("skill", { name: "grilling" })]),
				fauxAssistantMessage(fauxText("Auto mode completed.")),
			],
		});

		try {
			/* Shift+Tab twice: Always-approve -> Plan -> Auto */
			await autoHarness.pressKey("\x1b[Z");
			await autoHarness.pressKey("\x1b[Z");
			await autoHarness.flush();

			await autoHarness.submitInput("Check requirements in Auto mode");
			const secondCall = autoHarness.calls[1];
			const toolResult = secondCall?.context.messages.find((m) => m.role === "toolResult");
			expect(toolResult?.isError).toBe(false);
			expect(contentText(toolResult?.content ?? [])).toContain("Grill the requirements.");
			expect(autoHarness.screen().text()).not.toContain("Permission");
		} finally {
			await autoHarness.dispose();
		}
	});
});

describe("Ticket #74: Subagent profile skill allowlist resolution", () => {
	it("includes skill in built-in explorer and read-capable profiles (qa, reviewer) while respecting explicit exclusion", () => {
		const explorer = resolveBuiltinSubagentProfile("explorer");
		expect(explorer.ok).toBe(true);
		if (explorer.ok) {
			expect(explorer.profile?.tools).toContain("skill");
		}
		expect(BUILTIN_EXPLORER_PROFILE.tools).toContain("skill");

		const qaProfile = parseSubagentProfileMarkdown({
			filePath: "/home/dev/.pi/agent/agents/qa.md",
			source: "user-pi",
			content: "---\nname: qa\ndescription: QA checker\ntools: read, grep, find, ls, bash\n---\nVerify.",
		})!;
		const qaArgs = buildSubagentCliArgs({
			task: "Run checks",
			profile: qaProfile,
			capabilityExtensions: [],
			planMode: false,
		});
		const qaToolsIdx = qaArgs.indexOf("--tools");
		expect(qaToolsIdx).toBeGreaterThan(-1);
		expect(qaArgs[qaToolsIdx + 1]?.split(",")).toContain("skill");

		const reviewerProfile = parseSubagentProfileMarkdown({
			filePath: "/home/dev/.pi/agent/agents/reviewer.md",
			source: "user-pi",
			content: "---\nname: reviewer\ndescription: Code reviewer\ntools: Read, Grep, Bash\n---\nReview.",
		})!;
		const reviewerArgs = buildSubagentCliArgs({
			task: "Review diff",
			profile: reviewerProfile,
			capabilityExtensions: [],
			planMode: false,
		});
		const revToolsIdx = reviewerArgs.indexOf("--tools");
		expect(revToolsIdx).toBeGreaterThan(-1);
		expect(reviewerArgs[revToolsIdx + 1]?.split(",")).toContain("skill");

		const noSkillProfile = parseSubagentProfileMarkdown({
			filePath: "/home/dev/.pi/agent/agents/no-skill.md",
			source: "user-pi",
			content:
				"---\nname: no-skill\ndescription: No skill\ntools: read, grep\ndisallowedTools: skill\n---\nNo skill.",
		})!;
		const noSkillArgs = buildSubagentCliArgs({
			task: "Check",
			profile: noSkillProfile,
			capabilityExtensions: [],
			planMode: false,
		});
		const noSkillToolsIdx = noSkillArgs.indexOf("--tools");
		expect(noSkillArgs[noSkillToolsIdx + 1]?.split(",")).not.toContain("skill");

		const workerProfile = parseSubagentProfileMarkdown({
			filePath: "/home/dev/.pi/agent/agents/worker.md",
			source: "user-pi",
			content: "---\nname: worker\ndescription: Worker\n---\nImplement.",
		})!;
		const workerArgs = buildSubagentCliArgs({
			task: "Implement feature",
			profile: workerProfile,
			capabilityExtensions: [],
			planMode: false,
		});
		expect(workerArgs).not.toContain("--tools");
		expect(workerArgs[workerArgs.indexOf("--exclude-tools") + 1]?.split(",")).not.toContain("skill");
	});
});
