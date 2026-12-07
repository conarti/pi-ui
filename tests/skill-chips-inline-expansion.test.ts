import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getActiveComposerEditor } from "../src/shared/composer-port.ts";
import { getActiveViewportGeometry } from "../src/shared/fullscreen-layout.ts";
import { getActiveHostRuntime } from "../src/shared/host-runtime.ts";
import {
	contentText,
	createAssistantMessageEventStream,
	createInteractiveHarness,
	fauxAssistantMessage,
	waitForCondition,
	type InteractiveHarness,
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
	const rootDir = mkdtempSync(join(tmpdir(), "pi-ui-skills-"));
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

function getLastCapturedUserText(harness: InteractiveHarness): string {
	const lastCall = harness.calls.at(-1);
	if (!lastCall) return "";
	for (let i = lastCall.context.messages.length - 1; i >= 0; i -= 1) {
		const msg = lastCall.context.messages[i];
		if (msg?.role === "user") {
			return typeof msg.content === "string" ? msg.content : contentText(msg.content);
		}
	}
	return "";
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("Ticket #73: Inline multi-skill expansion, inline Skill Chips, and 6 text-only surfaces", () => {
	it("expands deduplicated inline /<name> and /skill:<name> tokens ahead of the intact sentence and renders chips inline", async () => {
		const fixture = createSkillFixtureDir([
			{ name: "grilling", description: "Ask sharp questions", body: "# Grilling\nInterrogate assumptions." },
			{ name: "tdd", description: "Red before green", body: "# TDD\nWrite a failing test first." },
		]);

		const harness = await createInteractiveHarness({
			width: 120,
			height: 34,
			additionalSkillPaths: [fixture.rootDir],
			responses: [
				fauxAssistantMessage("First reply complete."),
				fauxAssistantMessage("Second reply complete."),
			],
		});

		try {
			await harness.submitInput(
				"Plan with /grilling then build via /skill:tdd and repeat /grilling",
			);
			const captured = getLastCapturedUserText(harness);
			expect(captured).toContain(
				`<skill name="grilling" location="${fixture.pathsByName.get("grilling")}">`,
			);
			expect(captured).toContain(`<skill name="tdd" location="${fixture.pathsByName.get("tdd")}">`);
			expect(captured.split('<skill name="grilling"').length - 1).toBe(1);
			expect(captured.indexOf('<skill name="grilling"')).toBeLessThan(
				captured.indexOf('<skill name="tdd"'),
			);
			expect(captured).toContain("Interrogate assumptions.");
			expect(captured).toContain("Write a failing test first.");
			expect(captured).not.toContain("description: Ask sharp questions");
			expect(
				captured.trimEnd().endsWith("Plan with /grilling then build via /tdd and repeat /grilling"),
			).toBe(true);

			const screen = harness.screen().text();
			expect(screen).not.toContain("<skill");
			expect(screen).not.toContain("/skill:");
			expect(screen).toContain("Plan with  /grilling  then build via  /tdd  and repeat  /grilling");

			await harness.submitInput("Inspect example:\n```\n/tdd\n```");
			const fencedCaptured = getLastCapturedUserText(harness);
			expect(fencedCaptured).not.toContain('<skill name="tdd"');
			expect(fencedCaptured).toContain("```\n/tdd\n```");
		} finally {
			await harness.dispose();
		}
	});

	it("preserves command priority for bare /btw at position 0 while expanding /skill:btw at position 0 and inline /btw", async () => {
		const fixture = createSkillFixtureDir([
			{ name: "btw", description: "Side thread skill", body: "Side skill body." },
		]);
		let btwCommandArgs: string | undefined;

		const harness = await createInteractiveHarness({
			width: 120,
			height: 34,
			additionalSkillPaths: [fixture.rootDir],
			extensionFactories: [
				(pi) => {
					pi.registerCommand("btw", {
						description: "Side thread command",
						handler: async (args) => {
							btwCommandArgs = args;
						},
					});
				},
			],
			responses: [
				fauxAssistantMessage("Handled position-0 skill."),
				fauxAssistantMessage("Handled mid-sentence skill."),
			],
		});

		try {
			await harness.typeText("/btw quick question");
			await harness.pressKey("\r");
			await harness.flush();
			expect(btwCommandArgs).toBe("quick question");
			expect(harness.calls.length).toBe(0);

			await harness.submitInput("/skill:btw check this");
			const pos0Captured = getLastCapturedUserText(harness);
			expect(pos0Captured).toContain('<skill name="btw"');
			expect(pos0Captured.trimEnd().endsWith("/btw check this")).toBe(true);

			const pos0Card = harness.screen().findText("/btw")!;
			expect(pos0Card).toBeDefined();
			await harness.mouseMove(pos0Card.col + 6, pos0Card.row);
			const copyCol = harness.screen().rowText(pos0Card.row).lastIndexOf("Copy");
			expect(copyCol).toBeGreaterThan(20);
			await harness.mouseClick(copyCol + 1, pos0Card.row);
			expect(await getActiveHostRuntime()!.clipboard.readText?.()).toBe("/skill:btw check this");

			await harness.submitInput("Use /btw for a side note");
			const midCaptured = getLastCapturedUserText(harness);
			expect(midCaptured).toContain('<skill name="btw"');
			expect(midCaptured.trimEnd().endsWith("Use /btw for a side note")).toBe(true);

			const midCard = harness.screen().findText("Use  /btw  for a side note")!;
			expect(midCard).toBeDefined();
			await harness.mouseMove(midCard.col + 2, midCard.row);
			const midCopyCol = harness.screen().rowText(midCard.row).lastIndexOf("Copy");
			expect(midCopyCol).toBeGreaterThan(20);
			await harness.mouseClick(midCopyCol + 1, midCard.row);
			expect(await getActiveHostRuntime()!.clipboard.readText?.()).toBe("Use /btw for a side note");
		} finally {
			await harness.dispose();
		}
	});

	it("expands inline skills in mid-turn Steer and FollowUp, renders inline chips in queue strip, and restores clean inline tokens", async () => {
		const fixture = createSkillFixtureDir([
			{ name: "grilling", description: "Ask sharp questions", body: "Grill body." },
			{ name: "tdd", description: "Red before green", body: "TDD body." },
		]);

		let s1: ReturnType<typeof createAssistantMessageEventStream> | undefined;
		let callCount = 0;
		const harness = await createInteractiveHarness({
			width: 120,
			height: 34,
			additionalSkillPaths: [fixture.rootDir],
			streamSimple: () => {
				callCount += 1;
				if (callCount === 1) {
					s1 = createAssistantMessageEventStream();
					return s1;
				}
				const doneStream = createAssistantMessageEventStream();
				const msg = fauxAssistantMessage("Follow-up handled.");
				queueMicrotask(() => {
					doneStream.push({ type: "start", partial: msg });
					doneStream.push({ type: "done", reason: "stop", message: msg });
					doneStream.end(msg);
				});
				return doneStream;
			},
		});

		try {
			const firstTurn = harness.submitInput("Start initial work");
			await waitForCondition(() => Boolean(s1));
			s1!.push({ type: "start", partial: fauxAssistantMessage("") });
			await harness.flush();

			await harness.typeText("Then run /grilling and /tdd ");
			await harness.pressKey("\x1b\r");
			await waitForCondition(() => harness.screen().text().includes("[Edit · Alt+↑]"));

			const queueScreen = harness.screen().text();
			expect(queueScreen).not.toContain("<skill");
			expect(queueScreen).toContain("Then run  /grilling  and  /tdd");

			const editBtn = harness.screen().findText("[Edit · Alt+↑]")!;
			await harness.mouseClick(editBtn.col + 2, editBtn.row);
			expect(getActiveComposerEditor()!.getText()).toBe("Then run /grilling and /tdd");

			await harness.pressKey("\r");
			await waitForCondition(() => harness.screen().text().includes("[Edit · Alt+↑]"));
			const msg1 = fauxAssistantMessage("First done.");
			s1!.push({ type: "done", reason: "stop", message: msg1 });
			s1!.end(msg1);
			await firstTurn;
			await harness.waitForIdle();

			const followUpCaptured = getLastCapturedUserText(harness);
			expect(followUpCaptured).toContain('<skill name="grilling"');
			expect(followUpCaptured).toContain('<skill name="tdd"');
			expect(followUpCaptured.trimEnd().endsWith("Then run /grilling and /tdd")).toBe(true);
		} finally {
			await harness.dispose();
		}
	});

	it("renders inline Skill Chips in Sticky Prompt, /tree, /fork, and keeps legacy leading <skill> prompts backward-compatible", async () => {
		const fixture = createSkillFixtureDir([
			{ name: "tdd", description: "Red before green", body: "TDD body." },
			{ name: "grilling", description: "Ask sharp questions", body: "Grill body." },
		]);

		const longReply = Array.from({ length: 30 }, (_, i) => `Assistant detail line ${i + 1}`).join("\n");
		const legacyPrompt = [
			`<skill name="tdd" location="${fixture.pathsByName.get("tdd")}">`,
			"References are relative to /workspace.",
			"",
			"TDD body.",
			"</skill>",
			"",
			"Legacy prompt body",
		].join("\n");

		const harness = await createInteractiveHarness({
			width: 120,
			height: 26,
			additionalSkillPaths: [fixture.rootDir],
			initialEntries: [
				{
					type: "message",
					id: "u-legacy",
					parentId: null,
					timestamp: "2026-12-01T10:00:00.000Z",
					message: { role: "user", content: legacyPrompt, timestamp: 1700000000000 },
				},
				{
					type: "message",
					id: "a-legacy",
					parentId: "u-legacy",
					timestamp: "2026-12-01T10:00:01.000Z",
					message: fauxAssistantMessage("Legacy reply."),
				},
			],
			responses: [fauxAssistantMessage(longReply)],
		});

		try {
			/* Legacy prompt renders leading /tdd before body */
			const initialScreen = harness.screen().text();
			expect(initialScreen).toContain("/tdd  Legacy prompt body");

			/* Submit modern inline multi-skill prompt with long response to activate Sticky Prompt */
			await harness.submitInput("Use /grilling before /tdd here");
			const stickyRow = harness.screen().rowText(4);
			expect(stickyRow).toContain("Use  /grilling  before  /tdd  here");
			expect(stickyRow).not.toContain("/grilling /tdd ·");

			/* Draft history recall via Up arrow restores clean inline /<name> tokens */
			await harness.pressKey("\x1b[A");
			await harness.flush();
			expect(getActiveComposerEditor()!.getText()).toBe("Use /grilling before /tdd here");
			getActiveComposerEditor()!.setText("");

			/* Outline Rail hover preview shows clean inline /<name> without · hoisting */
			const railGeo = getActiveViewportGeometry()?.rail;
			expect(railGeo).toBeDefined();
			await harness.mouseMove(119, 3 + railGeo!.ticksY);
			expect(harness.screen().text()).toContain("/tdd Legacy prompt body");
			await harness.mouseMove(0, 0);

			await harness.typeText("/tree");
			await harness.pressKey("\r");
			await waitForCondition(() => harness.screen().text().includes("Use /grilling before /tdd here"));
			const treeText = harness.screen().text();
			expect(treeText).toContain("Use /grilling before /tdd here");
			expect(treeText).toContain("/tdd Legacy prompt body");
			expect(treeText).not.toContain("· Legacy prompt body");
			await harness.pressKey("\x1b");

			await harness.typeText("/fork");
			await harness.pressKey("\r");
			await waitForCondition(() => harness.screen().text().includes("Use /grilling before /tdd here"));
			const forkText = harness.screen().text();
			expect(forkText).toContain("Use /grilling before /tdd here");
			expect(forkText).toContain("/tdd Legacy prompt body");
			await harness.pressKey("\x1b");
		} finally {
			await harness.dispose();
		}
	});
});
