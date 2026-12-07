import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getActiveComposerEditor } from "../src/shared/composer-port.ts";
import {
	contentText,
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
	}>,
): { readonly rootDir: string; readonly pathsByName: ReadonlyMap<string, string> } {
	const rootDir = mkdtempSync(join(tmpdir(), "pi-ui-skill-author-"));
	tempDirs.push(rootDir);
	const pathsByName = new Map<string, string>();
	for (const skill of skills) {
		const dir = join(rootDir, skill.name);
		mkdirSync(dir, { recursive: true });
		const filePath = join(dir, "SKILL.md");
		writeFileSync(
			filePath,
			`---\nname: ${skill.name}\ndescription: ${skill.description}\n---\n\n${skill.body}\n`,
			"utf8",
		);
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

describe("Ticket #75: Context-sensitive / autocomplete, Command Palette caret insert, and atomic composer Skill Chips", () => {
	it("shows clean labels without skill: at pos 0 and skills-only menu inline, ignores paths/URLs, and respects enableSkillCommands: false", async () => {
		const fixture = createSkillFixtureDir([
			{ name: "grilling", description: "Interrogate plan", body: "Grill body." },
			{ name: "tdd", description: "Red before green", body: "TDD body." },
		]);

		const harness = await createInteractiveHarness({
			width: 110,
			height: 30,
			additionalSkillPaths: [fixture.rootDir],
		});

		try {
			const editor = getActiveComposerEditor()!;

			/* Position 0: full menu with commands + clean skill names (no skill: prefix) */
			await harness.typeText("/gril");
			await waitForCondition(() => editor.isShowingAutocomplete());
			const pos0Screen = harness.screen().text();
			expect(pos0Screen).toContain("grilling");
			expect(pos0Screen).not.toContain("skill:grilling");
			await harness.pressKey("\x1b");
			editor.setText("");

			/* skill: fuzzy query still matches clean skill item */
			await harness.typeText("/skill:tdd");
			await waitForCondition(() => editor.isShowingAutocomplete());
			expect(harness.screen().text()).toContain("tdd");
			await harness.pressKey("\x1b");
			editor.setText("");

			/* Mid-sentence after whitespace: skills-only menu (does not suggest /model) */
			await harness.typeText("Plan with /");
			await waitForCondition(() => editor.isShowingAutocomplete());
			const inlineMenu = harness.screen().text();
			expect(inlineMenu).toContain("grilling");
			expect(inlineMenu).toContain("tdd");
			expect(inlineMenu).not.toContain("Select model");

			/* Typing a second / dismisses the skill menu */
			await harness.typeText("/");
			await waitForCondition(() => !editor.isShowingAutocomplete());
			editor.setText("");

			/* Paths and URLs never trigger skill autocomplete */
			await harness.typeText("Check src/foo and https://example.com/api and /Users/dev");
			await harness.flush();
			expect(editor.isShowingAutocomplete()).toBe(false);

			/* Line > 0 start triggers skills-only menu */
			await harness.pressKey("\x1b[13;2u");
			await harness.typeText("/tdd");
			await waitForCondition(() => editor.isShowingAutocomplete());
			expect(harness.screen().text()).toContain("tdd");
		} finally {
			await harness.dispose();
		}

		/* enableSkillCommands: false suppresses skill autocomplete everywhere, while /skill:<name> still expands */
		const disabledHarness = await createInteractiveHarness({
			width: 110,
			height: 30,
			additionalSkillPaths: [fixture.rootDir],
			settings: { enableSkillCommands: false },
			responses: [fauxAssistantMessage("Expanded explicit skill.")],
		});

		try {
			const editor = getActiveComposerEditor()!;
			await disabledHarness.typeText("/gril");
			await disabledHarness.flush();
			expect(editor.isShowingAutocomplete()).toBe(false);

			editor.setText("");
			await disabledHarness.typeText("Run /gril");
			await disabledHarness.flush();
			expect(editor.isShowingAutocomplete()).toBe(false);

			editor.setText("");
			await disabledHarness.submitInput("Run /skill:tdd now");
			expect(getLastCapturedUserText(disabledHarness)).toContain('<skill name="tdd"');
		} finally {
			await disabledHarness.dispose();
		}
	});

	it("inserts skills non-submitting on Enter/Tab/click/Ctrl+K while commands at pos 0 still submit on Enter, and resolves pos-0 collisions", async () => {
		const fixture = createSkillFixtureDir([
			{ name: "grilling", description: "Interrogate plan", body: "Grill body." },
			{ name: "tdd", description: "Red before green", body: "TDD body." },
			{ name: "btw", description: "Side skill", body: "Side skill body." },
		]);
		let pingRan = 0;
		let btwCmdRan = 0;

		const harness = await createInteractiveHarness({
			width: 110,
			height: 30,
			additionalSkillPaths: [fixture.rootDir],
			extensionFactories: [
				(pi) => {
					pi.registerCommand("ping-now", {
						description: "Immediate ping command",
						handler: async () => {
							pingRan += 1;
						},
					});
					pi.registerCommand("btw", {
						description: "Side command",
						handler: async () => {
							btwCmdRan += 1;
						},
					});
				},
			],
			responses: [fauxAssistantMessage("Pos-0 colliding skill handled.")],
		});

		try {
			const editor = getActiveComposerEditor()!;

			/* Position-0 Enter on a skill inserts chip + space without submitting */
			await harness.typeText("/gril");
			await waitForCondition(() => editor.isShowingAutocomplete());
			await harness.pressKey("\r");
			await harness.flush();
			expect(editor.getText()).toBe("/grilling ");
			expect(harness.calls.length).toBe(0);

			/* Inline Tab completion inserts skill + space without submitting */
			await harness.typeText("and /td");
			await waitForCondition(() => editor.isShowingAutocomplete());
			await harness.pressKey("\t");
			await harness.flush();
			expect(editor.getText()).toBe("/grilling and /tdd ");
			expect(harness.calls.length).toBe(0);

			/* Position-0 Enter on a command executes immediately */
			editor.setText("");
			await harness.typeText("/ping-n");
			await waitForCondition(() => editor.isShowingAutocomplete());
			await harness.pressKey("\r");
			await waitForCondition(() => pingRan === 1);
			expect(editor.getText()).toBe("");

			/* Command Palette (Ctrl+K) inserts skill at caret without wiping existing draft and omits skill: label */
			await harness.typeText("Start draft");
			await harness.pressKey("\x0b");
			await waitForCondition(() => harness.screen().text().includes("Command Palette"));
			await harness.typeText("skill:tdd");
			await waitForCondition(() => harness.screen().text().includes("/tdd"));
			expect(harness.screen().text()).not.toContain("/skill:tdd");
			await harness.pressKey("\r");
			await harness.flush();
			expect(editor.getText()).toBe("Start draft /tdd ");

			/* Mouse click on inline autocomplete item inserts skill + space */
			await harness.typeText("and /gril");
			await waitForCondition(() => editor.isShowingAutocomplete());
			const menuHit = harness.screen().findText("Interrogate plan")!;
			expect(menuHit).toBeDefined();
			await harness.mouseClick(menuHit.col, menuHit.row);
			await harness.flush();
			expect(editor.getText()).toBe("Start draft /tdd and /grilling ");

			/* Position-0 colliding skill selected from menu inserts /skill:btw logically, renders without skill:, and submits as skill */
			editor.setText("");
			await harness.typeText("/skill:btw");
			await waitForCondition(() => editor.isShowingAutocomplete());
			await harness.pressKey("\r");
			await harness.flush();
			expect(editor.getText()).toBe("/skill:btw ");
			expect(harness.screen().text()).not.toContain("/skill:btw");
			expect(harness.screen().text()).toContain("/btw");

			await harness.typeText("help");
			await harness.pressKey("\r");
			await harness.waitForIdle();
			expect(btwCmdRan).toBe(0);
			expect(getLastCapturedUserText(harness)).toContain('<skill name="btw"');
		} finally {
			await harness.dispose();
		}
	});

	it("keeps prefix-overlapping skills editable before crystallization, then supports atomic cursor jumps, space-collapsing delete, undo/redo, and plain unknown /words", async () => {
		const fixture = createSkillFixtureDir([
			{ name: "pr", description: "Pull request", body: "PR body." },
			{ name: "prototype", description: "Build prototype", body: "Prototype body." },
		]);

		for (const tuiMode of ["fullscreen", "regular"] as const) {
			const harness = await createInteractiveHarness({
				tuiMode,
				width: 110,
				height: 28,
				additionalSkillPaths: [fixture.rootDir],
			});

			try {
				const editor = getActiveComposerEditor()!;

				/* Prefix-overlapping /pr stays editable before trailing space -> can continue to /prototype */
				await harness.typeText("/pr");
				await harness.pressKey("\x1b");
				await harness.typeText("ototype");
				expect(editor.getText()).toBe("/prototype");

				/* Backspace while unfinished deletes only one character */
				await harness.pressKey("\x7f");
				expect(editor.getText()).toBe("/prototyp");
				await harness.typeText("e ");
				expect(editor.getText()).toBe("/prototype ");

				/* After trailing space, /prototype is crystallized with styled pill background */
				const chipHit = harness.screen().findText("/prototype")!;
				expect(chipHit).toBeDefined();
				const chipCell = harness.screen().cellAt(chipHit.row, chipHit.col + 1);
				expect(chipCell?.bg).toBeDefined();

				/* Add another word, then step back and delete crystallized chip atomically */
				await harness.typeText("now");
				expect(editor.getText()).toBe("/prototype now");

				/* Move cursor to left of "now" then left over space to end of /prototype, then Left jumps over whole chip */
				await harness.pressKey("\x1b[D");
				await harness.pressKey("\x1b[D");
				await harness.pressKey("\x1b[D");
				await harness.pressKey("\x1b[D");
				expect(editor.getCursor().col).toBe("/prototype".length);
				await harness.pressKey("\x1b[D");
				expect(editor.getCursor().col).toBe(0);
				await harness.pressKey("\x1b[C");
				expect(editor.getCursor().col).toBe("/prototype".length);

				/* Insert prefix word to test space-collapsing Backspace + Undo/Redo */
				editor.setText("Use /prototype now");
				await harness.flush();
				/* Cursor at end of /prototype (col 14) -> Backspace deletes entire chip + collapses double space */
				const endCol = "Use /prototype".length;
				while (editor.getCursor().col > endCol) {
					await harness.pressKey("\x1b[D");
				}
				await harness.pressKey("\x7f");
				expect(editor.getText()).toBe("Use now");

				/* Undo restores the chip; Redo removes it again */
				await harness.pressKey("\x1a");
				expect(editor.getText()).toBe("Use /prototype now");
				await harness.pressKey("\x19");
				expect(editor.getText()).toBe("Use now");

				/* Unknown /health stays plain text and deletes one char on Backspace */
				editor.setText("Check /health ");
				await harness.flush();
				const healthHit = harness.screen().findText("/health")!;
				expect(healthHit).toBeDefined();
				await harness.pressKey("\x1b[D");
				await harness.pressKey("\x7f");
				expect(editor.getText()).toBe("Check /healt ");
			} finally {
				await harness.dispose();
			}
		}
	});
});
