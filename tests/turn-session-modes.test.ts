import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { UserMessageComponent } from "@earendil-works/pi-coding-agent";
import { Container, type Component } from "@earendil-works/pi-tui";
import { getActiveHostRuntime } from "../src/shared/host-runtime.ts";
import { resolveTurnForComponent } from "../src/shared/turn-session.ts";
import { formatTurnTime } from "../src/shared/turn-skill-format.ts";
import {
	createInteractiveHarness,
	fauxAssistantMessage,
	makeAssistantEntry,
	makeUserEntry,
	type InteractiveHarness,
} from "./harness/index.ts";

const TINY_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAIAAAA2iEnWAAAAEklEQVR4nGOwbvpm3fSNAYUCAGbACjPC8yHSAAAAAElFTkSuQmCC";

function findMountedUserCards(root: Component | undefined, out: UserMessageComponent[] = []): UserMessageComponent[] {
	if (!root) return out;
	if (root instanceof UserMessageComponent) {
		out.push(root);
		return out;
	}
	if (root instanceof Container) {
		for (const child of root.children) {
			findMountedUserCards(child, out);
		}
	}
	return out;
}

describe.each(["regular", "fullscreen"] as const)(
	"Mode-agnostic TurnSession prompt and skill cards (%s mode)",
	(tuiMode) => {
		let harness: InteractiveHarness | undefined;
		const tempDirs: string[] = [];

		function makeTempSkillWorkspace(skillName: string): { readonly cwd: string; readonly skillDir: string } {
			const cwd = mkdtempSync(join(tmpdir(), `pi-ui-turn-mode-${tuiMode}-`));
			tempDirs.push(cwd);
			const skillDir = join(cwd, ".agents", "skills", skillName);
			mkdirSync(skillDir, { recursive: true });
			writeFileSync(
				join(skillDir, "SKILL.md"),
				[
					"---",
					`name: ${skillName}`,
					"description: Verify mode-agnostic Turn projection",
					"---",
					`# ${skillName}`,
					"",
					"Skill body.",
				].join("\n"),
				"utf8",
			);
			return { cwd, skillDir };
		}

		afterEach(async () => {
			if (harness) {
				await harness.dispose();
				harness = undefined;
			}
			while (tempDirs.length > 0) {
				rmSync(tempDirs.pop()!, { recursive: true, force: true });
			}
		});

		it("renders canonical timestamp, Skill Chip, and preserves literal /skill prefix on the very first message_start frame before message_end", async () => {
			const { cwd, skillDir } = makeTempSkillWorkspace("demo-skill");
			harness = await createInteractiveHarness({
				tuiMode,
				theme: "dark",
				cwd,
				additionalSkillPaths: [skillDir],
				width: 110,
				height: 26,
				responses: [fauxAssistantMessage("Done."), fauxAssistantMessage("Standalone done.")],
			});

			const capturedFrames: Array<{
				readonly branchUserCount: number;
				readonly expectedTime: string;
				readonly screenText: string;
			}> = [];

			const unsubscribe = harness.session.subscribe((event) => {
				if (event.type === "message_start" && event.message.role === "user") {
					const branchUserCount = harness!.session.sessionManager
						.getBranch()
						.filter((e) => e.type === "message" && e.message.role === "user").length;
					const expectedTime = formatTurnTime(event.message.timestamp, { mode: "datetime" });
					harness!.flushFrame();
					capturedFrames.push({
						branchUserCount,
						expectedTime,
						screenText: harness!.screen().text(),
					});
				}
			});

			try {
				await harness.typeText("/skill:demo-skill /demo-skill · keep literal prefix");
				await harness.submitDraft();
				await harness.waitForIdle();

				expect(capturedFrames).toHaveLength(1);
				expect(capturedFrames[0]!.branchUserCount).toBe(0);
				expect(capturedFrames[0]!.screenText).toContain("/demo-skill");
				expect(capturedFrames[0]!.screenText).toContain("/demo-skill · keep literal prefix");
				expect(capturedFrames[0]!.screenText).toContain(capturedFrames[0]!.expectedTime);

				const cards = findMountedUserCards(getActiveHostRuntime()?.chatContainer);
				expect(cards).toHaveLength(1);
				const resolved = resolveTurnForComponent(cards[0]!);
				expect(resolved).toMatchObject({
					ordinal: 1,
					userBodyText: "/demo-skill · keep literal prefix",
				});
				expect(resolved?.skills.map((s) => s.name)).toEqual(["demo-skill"]);

				await harness.typeText("/skill:demo-skill");
				await harness.submitDraft();
				await harness.waitForIdle();

				expect(capturedFrames).toHaveLength(2);
				expect(capturedFrames[1]!.branchUserCount).toBe(1);
				expect(capturedFrames[1]!.screenText).toContain("/demo-skill");
				expect(capturedFrames[1]!.screenText).toContain(capturedFrames[1]!.expectedTime);
			} finally {
				unsubscribe();
			}
		});

		it("renders image-only user prompts with canonical timestamp and Prompt Chip on the first message_start frame before message_end", async () => {
			harness = await createInteractiveHarness({
				tuiMode,
				theme: "dark",
				width: 110,
				height: 24,
				responses: [fauxAssistantMessage("Saw the image.")],
			});

			let firstFrame:
				| { readonly branchUserCount: number; readonly expectedTime: string; readonly screenText: string }
				| undefined;

			const unsubscribe = harness.session.subscribe((event) => {
				if (event.type === "message_start" && event.message.role === "user") {
					const branchUserCount = harness!.session.sessionManager
						.getBranch()
						.filter((e) => e.type === "message" && e.message.role === "user").length;
					const expectedTime = formatTurnTime(event.message.timestamp, { mode: "datetime" });
					harness!.flushFrame();
					firstFrame = {
						branchUserCount,
						expectedTime,
						screenText: harness!.screen().text(),
					};
				}
			});

			try {
				await harness.session.prompt("", {
					images: [{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" }],
				});
				await harness.waitForIdle();

				expect(firstFrame).toBeDefined();
				expect(firstFrame!.branchUserCount).toBe(0);
				expect(firstFrame!.screenText).toContain("Image #1");
				expect(firstFrame!.screenText).toContain(firstFrame!.expectedTime);

				const cards = findMountedUserCards(getActiveHostRuntime()?.chatContainer);
				expect(cards).toHaveLength(1);
				const resolved = resolveTurnForComponent(cards[0]!);
				expect(resolved).toMatchObject({
					ordinal: 1,
					prompt: "[🖼 Image #1]",
					userBodyText: "[🖼 Image #1]",
				});
			} finally {
				unsubscribe();
			}
		});

		it("aligns post-compaction mounted UserMessageComponents with canonical branch ordinals and timestamps", async () => {
			const t1 = new Date(2026, 0, 15, 9, 0).getTime();
			const t2 = new Date(2026, 0, 15, 9, 5).getTime();
			const t3 = new Date(2026, 0, 15, 9, 10).getTime();
			harness = await createInteractiveHarness({
				tuiMode,
				theme: "dark",
				width: 110,
				height: 24,
				initialEntries: [
					makeUserEntry("u1", null, "Compacted turn one", t1),
					makeAssistantEntry("a1", "u1", "Early reply", t1 + 1000),
					{
						type: "compaction",
						id: "cmp-1",
						parentId: "a1",
						timestamp: new Date(t1 + 2000).toISOString(),
						summary: "Compacted earlier turn",
						firstKeptEntryId: "u2",
						tokensBefore: 16000,
					},
					makeUserEntry("u2", "cmp-1", "Kept turn two", t2),
					makeAssistantEntry("a2", "u2", "Reply two", t2 + 1000),
					makeUserEntry("u3", "a2", "Kept turn three", t3),
					makeAssistantEntry("a3", "u3", "Reply three", t3 + 1000),
				],
			});

			const cards = findMountedUserCards(getActiveHostRuntime()?.chatContainer);
			expect(cards).toHaveLength(2);
			expect(resolveTurnForComponent(cards[0]!)).toMatchObject({
				id: "u2",
				ordinal: 2,
				userBodyText: "Kept turn two",
			});
			expect(resolveTurnForComponent(cards[1]!)).toMatchObject({
				id: "u3",
				ordinal: 3,
				userBodyText: "Kept turn three",
			});
		});
	},
);
