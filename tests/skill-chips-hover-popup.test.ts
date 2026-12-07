import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getActiveComposerEditor } from "../src/shared/composer-port.ts";
import { getActiveHostRuntime } from "../src/shared/host-runtime.ts";
import {
	createAssistantMessageEventStream,
	createInteractiveHarness,
	fauxAssistantMessage,
	waitForCondition,
} from "./harness/index.ts";

const tempDirs: string[] = [];

function createSkillFixtureDir(
	skills: ReadonlyArray<{
		readonly name: string;
		readonly description: string;
		readonly body: string;
	}>,
): { readonly rootDir: string; readonly pathsByName: ReadonlyMap<string, string> } {
	const rootDir = mkdtempSync(join(tmpdir(), "pi-ui-skill-popup-"));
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

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("Ticket #76: Click-only Skill Chip Hover Popup with [Copy], [Open], and composer [Remove]", () => {
	it("never opens on hover or caret adjacency in composer, opens on click with [Copy], [Open], [Remove], and supports undo after Remove", async () => {
		const body = "# TDD Discipline\nWrite a failing red test before green implementation.";
		const fixture = createSkillFixtureDir([
			{ name: "tdd", description: "Red before green", body },
		]);

		const harness = await createInteractiveHarness({
			width: 112,
			height: 30,
			additionalSkillPaths: [fixture.rootDir],
		});

		try {
			const editor = getActiveComposerEditor()!;
			editor.setText("Use /tdd now");
			await harness.flush();

			const chipHit = harness.screen().findText("/tdd")!;
			expect(chipHit).toBeDefined();

			/* Caret adjacent to /tdd must NOT auto-open popup */
			while (editor.getCursor().col > "Use /tdd".length) {
				await harness.pressKey("\x1b[D");
			}
			await harness.flush();
			expect(harness.screen().text()).not.toContain("Write a failing red test");

			/* Hovering mouse over /tdd must NOT auto-open popup */
			await harness.mouseMove(chipHit.col + 1, chipHit.row);
			await harness.flush();
			expect(harness.screen().text()).not.toContain("Write a failing red test");

			/* Clicking /tdd opens Hover Popup with path, body, [Copy], [Open], and composer-only [Remove] */
			await harness.mouseClick(chipHit.col + 1, chipHit.row);
			const popupScreen = harness.screen();
			expect(popupScreen.text()).toContain("✦ /tdd");
			expect(popupScreen.text()).toContain("/tdd/");
			expect(popupScreen.text()).toContain("Write a failing red test");
			expect(popupScreen.findText("[Copy]")).toBeDefined();
			expect(popupScreen.findText("[Open]")).toBeDefined();
			expect(popupScreen.findText("[Remove]")).toBeDefined();

			/* Esc dismisses the popup */
			await harness.pressKey("\x1b");
			expect(harness.screen().text()).not.toContain("Write a failing red test");

			/* Re-open and click [Copy] -> copies clean Markdown body without YAML frontmatter */
			await harness.mouseClick(chipHit.col + 1, chipHit.row);
			const copyBtn = harness.screen().findText("[Copy]")!;
			await harness.mouseClick(copyBtn.col + 1, copyBtn.row);
			const copied = await getActiveHostRuntime()!.clipboard.readText?.();
			expect(copied).toBe(body);
			expect(copied).not.toContain("description: Red before green");

			/* Re-open and click [Open] -> invokes HostExternalOpener with SKILL.md path */
			await harness.mouseClick(chipHit.col + 1, chipHit.row);
			const openBtn = harness.screen().findText("[Open]")!;
			await harness.mouseClick(openBtn.col + 1, openBtn.row);
			expect(
				harness.openedExternals.some(
					(entry) => entry.kind === "path" && entry.path === fixture.pathsByName.get("tdd"),
				),
			).toBe(true);

			/* Re-open and click [Remove] -> removes chip span cleanly and Ctrl+Z restores it */
			await harness.mouseClick(chipHit.col + 1, chipHit.row);
			const removeBtn = harness.screen().findText("[Remove]")!;
			await harness.mouseClick(removeBtn.col + 1, removeBtn.row);
			expect(harness.screen().text()).not.toContain("Write a failing red test");
			expect(editor.getText()).toBe("Use now");

			await harness.pressKey("\x1a");
			expect(editor.getText()).toBe("Use /tdd now");
		} finally {
			await harness.dispose();
		}
	});

	it("opens click-only popup with [Copy] and [Open] (no [Remove]) from submitted prompt card, Sticky Prompt, and mid-turn queue strip", async () => {
		const body = "# Grilling Rules\nChallenge hidden assumptions relentlessly.";
		const fixture = createSkillFixtureDir([
			{ name: "grilling", description: "Ask sharp questions", body },
		]);

		let s1: ReturnType<typeof createAssistantMessageEventStream> | undefined;
		let callCount = 0;
		const longReply = Array.from({ length: 28 }, (_, i) => `Detailed answer row ${i + 1}`).join("\n");

		const harness = await createInteractiveHarness({
			width: 112,
			height: 26,
			additionalSkillPaths: [fixture.rootDir],
			streamSimple: () => {
				callCount += 1;
				if (callCount === 1) {
					const done = createAssistantMessageEventStream();
					const msg = fauxAssistantMessage(longReply);
					queueMicrotask(() => {
						done.push({ type: "start", partial: msg });
						done.push({ type: "done", reason: "stop", message: msg });
						done.end(msg);
					});
					return done;
				}
				if (callCount === 2) {
					s1 = createAssistantMessageEventStream();
					return s1;
				}
				const done = createAssistantMessageEventStream();
				const msg = fauxAssistantMessage("Queued turn done.");
				queueMicrotask(() => {
					done.push({ type: "start", partial: msg });
					done.push({ type: "done", reason: "stop", message: msg });
					done.end(msg);
				});
				return done;
			},
		});

		try {
			await harness.submitInput("Please apply /grilling to this spec");

			/* Sticky Prompt chip click opens popup with [Copy] & [Open], without [Remove] */
			const stickyRow = 4;
			const stickyCol = harness.screen().rowText(stickyRow).indexOf("/grilling");
			expect(stickyCol).toBeGreaterThan(2);
			await harness.mouseClick(stickyCol + 1, stickyRow);
			const stickyPopup = harness.screen();
			expect(stickyPopup.text()).toContain("Challenge hidden assumptions relentlessly.");
			expect(stickyPopup.findText("[Copy]")).toBeDefined();
			expect(stickyPopup.findText("[Open]")).toBeDefined();
			expect(stickyPopup.findText("[Remove]")).toBeUndefined();
			await harness.pressKey("\x1b");

			/* Scroll up to submitted prompt card and click its inline /grilling chip */
			await harness.mouseWheel("up", 12, 12, 30);
			const cardHit = harness.screen().findText("/grilling")!;
			expect(cardHit).toBeDefined();
			await harness.mouseClick(cardHit.col + 1, cardHit.row);
			const cardPopup = harness.screen();
			expect(cardPopup.text()).toContain("Challenge hidden assumptions relentlessly.");
			expect(cardPopup.findText("[Copy]")).toBeDefined();
			expect(cardPopup.findText("[Open]")).toBeDefined();
			expect(cardPopup.findText("[Remove]")).toBeUndefined();
			await harness.pressKey("\x1b");

			/* Mid-turn queue strip chip click opens popup with [Copy] & [Open], without [Remove] */
			const secondTurn = harness.submitInput("Start slow turn");
			await waitForCondition(() => Boolean(s1));
			s1!.push({ type: "start", partial: fauxAssistantMessage("") });
			await harness.flush();

			await harness.typeText("Queue /grilling check");
			await harness.pressKey("\x1b\r");
			await waitForCondition(() => harness.screen().text().includes("[Edit · Alt+↑]"));
			const queueRow = harness.screen().findText("Steer:")!.row;
			const queueChipCol = harness.screen().rowText(queueRow).indexOf("/grilling");
			expect(queueChipCol).toBeGreaterThan(0);
			await harness.mouseClick(queueChipCol + 1, queueRow);
			const queuePopup = harness.screen();
			expect(queuePopup.text()).toContain("Challenge hidden assumptions relentlessly.");
			expect(queuePopup.findText("[Copy]")).toBeDefined();
			expect(queuePopup.findText("[Open]")).toBeDefined();
			expect(queuePopup.findText("[Remove]")).toBeUndefined();

			const msg2 = fauxAssistantMessage("Slow turn finished.");
			s1!.push({ type: "done", reason: "stop", message: msg2 });
			s1!.end(msg2);
			await secondTurn;
			await harness.waitForIdle();
		} finally {
			await harness.dispose();
		}
	});
});
