import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TOOL_DENSITY_PRESETS } from "../src/shared/pi-ui-config.ts";
import {
	createInteractiveHarness,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
} from "./harness/index.ts";

const tempDirs: string[] = [];

function createSkillFixtureDir(): {
	readonly rootDir: string;
	readonly paths: {
		readonly grilling: string;
		readonly tdd: string;
		readonly tddAux: string;
		readonly userOnly: string;
	};
} {
	const rootDir = mkdtempSync(join(tmpdir(), "pi-ui-agent-skill-rows-"));
	tempDirs.push(rootDir);

	const grillingDir = join(rootDir, "grilling");
	mkdirSync(grillingDir, { recursive: true });
	const grilling = join(grillingDir, "SKILL.md");
	writeFileSync(
		grilling,
		"---\nname: grilling\ndescription: Ask sharp questions\n---\n\n# Grilling\nInterrogate assumptions.\n",
		"utf8",
	);

	const tddDir = join(rootDir, "tdd");
	const tddRefsDir = join(tddDir, "references");
	mkdirSync(tddRefsDir, { recursive: true });
	const tdd = join(tddDir, "SKILL.md");
	writeFileSync(
		tdd,
		"---\nname: tdd\ndescription: Red before green\n---\n\n# TDD\nWrite failing tests first.\nLine 2.\nLine 3.\n",
		"utf8",
	);
	const tddAux = join(tddRefsDir, "mocking.md");
	writeFileSync(tddAux, "# Mocking guidance\nAvoid internal mocks.\n", "utf8");

	const userOnlyDir = join(rootDir, "user-only");
	mkdirSync(userOnlyDir, { recursive: true });
	const userOnly = join(userOnlyDir, "SKILL.md");
	writeFileSync(
		userOnly,
		"---\nname: user-only\ndescription: User-only skill\ndisable-model-invocation: true\n---\n\n# User Only\nManual run only.\n",
		"utf8",
	);

	return { rootDir, paths: { grilling, tdd, tddAux, userOnly } };
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("Ticket #77: Standalone agent Skill transcript rows across Tool Density presets and Silent Mode", () => {
	it("groups and deduplicates consecutive skill tool + chunked read(SKILL.md) calls into one clickable Skill row across all 5 Tool Density presets while keeping auxiliary skill files in Explored", async () => {
		const fixture = createSkillFixtureDir();

		for (const preset of TOOL_DENSITY_PRESETS) {
			const harness = await createInteractiveHarness({
				width: 112,
				height: 30,
				additionalSkillPaths: [fixture.rootDir],
				responses: [
					fauxAssistantMessage([
						fauxToolCall("skill", { name: "grilling" }),
						fauxToolCall("read", { path: fixture.paths.tdd, offset: 1, limit: 3 }),
						fauxToolCall("read", { path: fixture.paths.tdd, offset: 4, limit: 5 }),
						fauxToolCall("read", { path: fixture.paths.tddAux }),
					]),
					fauxAssistantMessage(fauxText(`Finished in ${preset} preset.`)),
				],
			});

			try {
				await harness.submitInput(`/density ${preset}`);
				await harness.submitInput("Load grilling and tdd then read mocking reference");

				const screen = harness.screen();
				const text = screen.text();
				expect(text).toContain("● Skill");
				expect(text).toContain("/grilling");
				expect(text).toContain("/tdd");

				const skillRow = screen.findText("● Skill")!;
				expect(skillRow).toBeDefined();
				const rowText = screen.rowText(skillRow.row);
				expect(rowText).toContain("/grilling");
				expect(rowText).toContain("/tdd");
				expect(rowText.indexOf("/grilling")).toBeLessThan(rowText.indexOf("/tdd"));
				expect(rowText.split("/tdd").length - 1).toBe(1);

				/* Auxiliary skill reference file stays separate from the Skill row */
				expect(rowText).not.toContain("mocking.md");
				expect(text).toContain(`Finished in ${preset} preset.`);

				/* Clicking /grilling pill on the agent Skill row opens the read-only Hover Popup */
				if (preset === "balanced") {
					const pillCol = rowText.indexOf("/grilling");
					await harness.mouseClick(pillCol + 1, skillRow.row);
					const popup = harness.screen();
					expect(popup.text()).toContain("Interrogate assumptions.");
					expect(popup.findText("[Copy]")).toBeDefined();
					expect(popup.findText("[Open]")).toBeDefined();
					expect(popup.findText("[Remove]")).toBeUndefined();
					await harness.pressKey("\x1b");
				}
			} finally {
				await harness.dispose();
			}
		}
	});

	it("renders failed skill tool calls as standalone error rows without grouping into successful Skill rows", async () => {
		const fixture = createSkillFixtureDir();

		const harness = await createInteractiveHarness({
			width: 112,
			height: 30,
			additionalSkillPaths: [fixture.rootDir],
			responses: [
				fauxAssistantMessage([
					fauxToolCall("skill", { name: "grilling" }),
					fauxToolCall("skill", { name: "user-only" }),
					fauxToolCall("skill", { name: "missing-skill" }),
				]),
				fauxAssistantMessage(fauxText("Handled mixed skill outcomes.")),
			],
		});

		try {
			await harness.submitInput("Try loading valid and invalid skills");
			const screen = harness.screen();
			const okRow = screen.findText("● Skill")!;
			expect(okRow).toBeDefined();
			expect(screen.rowText(okRow.row)).toContain("/grilling");
			expect(screen.rowText(okRow.row)).not.toContain("/user-only");
			expect(screen.rowText(okRow.row)).not.toContain("/missing-skill");

			const errUserOnly = screen.findText("/user-only")!;
			expect(errUserOnly).toBeDefined();
			expect(screen.rowText(errUserOnly.row)).toContain("× Skill");
			expect(screen.rowText(errUserOnly.row)).not.toContain("/missing-skill");

			const errMissing = screen.findText("/missing-skill")!;
			expect(errMissing).toBeDefined();
			expect(screen.rowText(errMissing.row)).toContain("× Skill");
			expect(errMissing.row).not.toBe(errUserOnly.row);
		} finally {
			await harness.dispose();
		}
	});

	it("suppresses agent Skill rows in Silent Mode alongside other intermediate tool calls", async () => {
		const fixture = createSkillFixtureDir();

		const harness = await createInteractiveHarness({
			width: 112,
			height: 30,
			additionalSkillPaths: [fixture.rootDir],
			responses: [
				fauxAssistantMessage([fauxToolCall("skill", { name: "grilling" })]),
				fauxAssistantMessage(fauxText("Final quiet answer.")),
			],
		});

		try {
			await harness.submitInput("/silent on");
			await harness.submitInput("Run silently with grilling");

			const text = harness.screen().text();
			expect(text).toContain("Final quiet answer.");
			expect(text).not.toContain("● Skill");
			expect(text).not.toContain("/grilling");
		} finally {
			await harness.dispose();
		}
	});
});
