import { beforeAll, describe, expect, it } from "vitest";
import {
	initTheme,
	SkillInvocationMessageComponent,
	UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import { Container, Spacer } from "@earendil-works/pi-tui";
import {
	createTurnSession,
	projectBranchTurns,
	resolveTurnForComponent,
	setActiveTurnSession,
} from "../src/shared/turn-session.ts";

beforeAll(() => {
	initTheme("dark", false);
});

function createMarkdownTheme() {
	return {
		heading: (t: string) => t,
		link: (t: string) => t,
		linkUrl: (t: string) => t,
		code: (t: string) => t,
		codeBlock: (t: string) => t,
		codeBlockBorder: (t: string) => t,
		quote: (t: string) => t,
		quoteBorder: (t: string) => t,
		hr: (t: string) => t,
		listBullet: (t: string) => t,
		bold: (t: string) => t,
		italic: (t: string) => t,
		strikethrough: (t: string) => t,
		underline: (t: string) => t,
		codeBlockIndent: "  ",
	};
}

describe("projectBranchTurns (pure in-process Turn projection)", () => {
	const now = new Date(2026, 10, 26, 12, 0);

	it("separates skills from userBodyText without prefix re-parsing and backfills missing image pills", () => {
		const ts1 = new Date(2026, 10, 25, 19, 56).getTime();
		const ts2 = new Date(2026, 10, 25, 19, 58).getTime();
		const entries = [
			{
				type: "message",
				id: "u1",
				message: {
					role: "user",
					timestamp: ts1,
					content:
						'<skill name="tdd" location="/repo/.agents/skills/tdd/SKILL.md">\nRed before green.\n</skill>\n\n/tdd · literal body with paste',
				},
			},
			{
				type: "message",
				id: "u2",
				message: {
					role: "user",
					timestamp: ts2,
					content: [
						{ type: "image", data: "AAAA", mimeType: "image/png" },
						{ type: "image", data: "BBBB", mimeType: "image/png" },
					],
				},
			},
		];

		const turns = projectBranchTurns(entries, {
			cwd: "/repo",
			timestampMode: "datetime",
			now,
			reconstructPrompt: (raw) =>
				raw.replace("literal body with paste", "[📋 Pasted #1 · 5 lines]"),
		});

		expect(turns).toHaveLength(2);
		expect(turns[0]).toMatchObject({
			id: "u1",
			ordinal: 1,
			userBodyText: "/tdd · [📋 Pasted #1 · 5 lines]",
			reconstructedPrompt: "/tdd · /tdd · [📋 Pasted #1 · 5 lines]",
			previewText: "/tdd · /tdd · [📋 Pasted #1 · 5 lines]",
			formattedTime: "25 Nov, 19:56",
		});
		expect(turns[0]!.skills.map((skill) => skill.name)).toEqual(["tdd"]);

		expect(turns[1]).toMatchObject({
			id: "u2",
			ordinal: 2,
			prompt: "[🖼 Image #1] [🖼 Image #2]",
			userBodyText: "[🖼 Image #1] [🖼 Image #2]",
			reconstructedPrompt: "[🖼 Image #1] [🖼 Image #2]",
			skills: [],
			formattedTime: "25 Nov, 19:58",
		});
	});

	it("preserves sequential ordinals across compaction and handles skill-only invocations", () => {
		const ts1 = new Date(2026, 10, 25, 9, 5).getTime();
		const ts2 = new Date(2026, 10, 25, 9, 10).getTime();
		const entries = [
			{
				type: "message",
				id: "u1",
				message: {
					role: "user",
					timestamp: ts1,
					content: '<skill name="grilling" location="/repo/grilling/SKILL.md">\nAsk hard questions.\n</skill>',
				},
			},
			{ type: "compaction", id: "cmp-1", summary: "Compacted", firstKeptEntryId: "u2" },
			{
				type: "message",
				id: "u2",
				message: { role: "user", timestamp: ts2, content: "Follow-up after compaction" },
			},
		];

		const turns = projectBranchTurns(entries, { cwd: "/repo", timestampMode: "time", now });
		expect(turns).toHaveLength(2);
		expect(turns[0]).toMatchObject({
			id: "u1",
			ordinal: 1,
			userBodyText: "",
			reconstructedPrompt: "/grilling",
			previewText: "/grilling",
			title: "/grilling",
			formattedTime: "09:05",
		});
		expect(turns[0]!.skills.map((skill) => skill.name)).toEqual(["grilling"]);
		expect(turns[1]).toMatchObject({
			id: "u2",
			ordinal: 2,
			userBodyText: "Follow-up after compaction",
			formattedTime: "09:10",
		});
	});
});

describe("createTurnSession (mode-agnostic in-process session Turn projection)", () => {
	it("reconciles in-flight message_start user prompts before message_end and retires them once committed", () => {
		const mdTheme = createMarkdownTheme();
		const chat = new Container();
		const ts1 = new Date(2026, 10, 25, 10, 0).getTime();
		const ts2 = new Date(2026, 10, 25, 10, 5).getTime();

		const entries: unknown[] = [
			{ type: "message", id: "u1", message: { role: "user", timestamp: ts1, content: "First prompt" } },
		];
		const card1 = new UserMessageComponent("First prompt", mdTheme);
		chat.addChild(card1);

		let renderPass = 1;
		let configVersion = 1;
		let reconstructVersion = 1;
		let branchCalls = 0;

		const session = createTurnSession({
			getBranch: () => {
				branchCalls += 1;
				return entries as never;
			},
			getChatRoot: () => chat,
			getTimestampFormat: () => "time",
			getConfigVersion: () => configVersion,
			getReconstructVersion: () => reconstructVersion,
			getRenderPassId: () => renderPass,
			cwd: "/repo",
		});
		setActiveTurnSession(session);

		try {
			const firstResolveA = resolveTurnForComponent(card1);
			const firstResolveB = resolveTurnForComponent(card1);
			expect(firstResolveA).toBeDefined();
			expect(firstResolveA).toBe(firstResolveB);
			expect(firstResolveA).toMatchObject({
				id: "u1",
				ordinal: 1,
				userBodyText: "First prompt",
				formattedTime: "10:00",
			});
			expect(branchCalls).toBe(1);

			/* Simulate message_start prior to message_end persistence */
			session.recordPendingUserMessage({
				role: "user",
				timestamp: ts2,
				content: [
					{
						type: "text",
						text: '<skill name="tdd" location="/repo/.agents/skills/tdd/SKILL.md">\nRed first.\n</skill>\n\nSecond prompt',
					},
				],
			});
			const skillCard = new SkillInvocationMessageComponent(
				{
					name: "tdd",
					location: "/repo/.agents/skills/tdd/SKILL.md",
					content: "Red first.",
					userMessage: "Second prompt",
				},
				mdTheme,
			);
			const card2 = new UserMessageComponent("Second prompt", mdTheme);
			chat.addChild(new Spacer(1));
			chat.addChild(skillCard);
			chat.addChild(new Spacer(1));
			chat.addChild(card2);

			renderPass += 1;
			const pendingTurn = resolveTurnForComponent(card2);
			expect(pendingTurn).toMatchObject({
				ordinal: 2,
				userBodyText: "Second prompt",
				reconstructedPrompt: "/tdd · Second prompt",
				formattedTime: "10:05",
			});
			expect(pendingTurn?.skills.map((skill) => skill.name)).toEqual(["tdd"]);
			expect(session.getBranchTurns()).toHaveLength(2);

			/* Same render pass returns referentially identical pending Turn */
			expect(resolveTurnForComponent(card2)).toBe(pendingTurn);

			/* Commit entry to branch and clear pending */
			entries.push({
				type: "message",
				id: "u2",
				message: {
					role: "user",
					timestamp: ts2,
					content:
						'<skill name="tdd" location="/repo/.agents/skills/tdd/SKILL.md">\nRed first.\n</skill>\n\nSecond prompt',
				},
			});
			session.clearPendingUserMessage();
			renderPass += 1;

			const committedTurn = resolveTurnForComponent(card2);
			expect(committedTurn).toMatchObject({
				id: "u2",
				ordinal: 2,
				userBodyText: "Second prompt",
				formattedTime: "10:05",
			});
			expect(committedTurn?.skills.map((skill) => skill.name)).toEqual(["tdd"]);

			/* Config version bump invalidates cached formattedTime */
			configVersion += 1;
			reconstructVersion += 1;
			renderPass += 1;
			const afterBump = resolveTurnForComponent(card2);
			expect(afterBump).not.toBe(committedTurn);
			expect(afterBump?.id).toBe("u2");
		} finally {
			session.dispose();
			setActiveTurnSession(undefined);
		}
	});

	it("merges preceding standalone SkillInvocationMessageComponent metadata onto paired UserMessageComponent when branch is unhydrated", () => {
		const mdTheme = createMarkdownTheme();
		const chat = new Container();
		const skillCard = new SkillInvocationMessageComponent(
			{
				name: "mounted-skill",
				location: "/repo/.agents/skills/mounted-skill/SKILL.md",
				content: "Body",
				userMessage: "inspect mounted turn",
			},
			mdTheme,
		);
		const userCard = new UserMessageComponent("inspect mounted turn", mdTheme);
		chat.addChild(skillCard);
		chat.addChild(new Spacer(1));
		chat.addChild(userCard);

		const session = createTurnSession({
			getBranch: () => [],
			getChatRoot: () => chat,
			cwd: "/repo",
		});

		const resolved = session.resolveTurnForComponent(userCard);
		expect(resolved).toMatchObject({
			ordinal: 1,
			userBodyText: "inspect mounted turn",
			reconstructedPrompt: "/mounted-skill · inspect mounted turn",
			previewText: "/mounted-skill · inspect mounted turn",
		});
		expect(resolved?.skills.map((skill) => skill.name)).toEqual(["mounted-skill"]);
		session.dispose();
	});

	it("aligns post-compaction mounted cards by messageId and tail offset without ScrollView", () => {
		const mdTheme = createMarkdownTheme();
		const chat = new Container();
		const ts = [
			new Date(2026, 10, 25, 9, 0).getTime(),
			new Date(2026, 10, 25, 9, 5).getTime(),
			new Date(2026, 10, 25, 9, 10).getTime(),
		];
		const entries = [
			{ type: "message", id: "u1", message: { role: "user", timestamp: ts[0], content: "Compacted one" } },
			{ type: "message", id: "u2", message: { role: "user", timestamp: ts[1], content: "Kept two" } },
			{ type: "message", id: "u3", message: { role: "user", timestamp: ts[2], content: "Kept three" } },
		];

		const card2 = new UserMessageComponent("Kept two", mdTheme);
		const card3 = new UserMessageComponent("Kept three", mdTheme);
		chat.addChild(card2);
		chat.addChild(card3);

		const session = createTurnSession({
			getBranch: () => entries as never,
			getChatRoot: () => chat,
			getTimestampFormat: () => "time",
		});

		expect(session.resolveTurnForComponent(card2)).toMatchObject({
			id: "u2",
			ordinal: 2,
			formattedTime: "09:05",
		});
		expect(session.resolveTurnForComponent(card3)).toMatchObject({
			id: "u3",
			ordinal: 3,
			formattedTime: "09:10",
		});
		session.dispose();
	});

	it("skips whitespace-only UserMessageComponents so non-empty cards align cleanly with branch turns", () => {
		const mdTheme = createMarkdownTheme();
		const chat = new Container();
		const ts1 = new Date(2026, 10, 25, 9, 0).getTime();
		const entries = [
			{ type: "message", id: "u0", message: { role: "user", timestamp: ts1 - 500, content: "   \n\t  " } },
			{ type: "message", id: "u1", message: { role: "user", timestamp: ts1, content: "Visible prompt" } },
		];

		const emptyCard = new UserMessageComponent("   \n\t  ", mdTheme);
		const visibleCard = new UserMessageComponent("Visible prompt", mdTheme);
		chat.addChild(emptyCard);
		chat.addChild(visibleCard);

		const session = createTurnSession({
			getBranch: () => entries as never,
			getChatRoot: () => chat,
			getTimestampFormat: () => "time",
		});

		expect(session.resolveTurnForComponent(emptyCard)).toBeUndefined();
		expect(session.resolveTurnForComponent(visibleCard)).toMatchObject({
			id: "u1",
			ordinal: 1,
			userBodyText: "Visible prompt",
			formattedTime: "09:00",
		});
		session.dispose();
	});
});
