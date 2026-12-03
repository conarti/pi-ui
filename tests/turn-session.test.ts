import { describe, expect, it } from "vitest";
import { createTurnSession, projectBranchTurns } from "../src/shared/turn-session.ts";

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

	it("preserves sequential ordinals across compaction, skips whitespace-only prompts, and handles skill-only invocations", () => {
		const ts1 = new Date(2026, 10, 25, 9, 5).getTime();
		const ts2 = new Date(2026, 10, 25, 9, 10).getTime();
		const entries = [
			{
				type: "message",
				id: "u0",
				message: { role: "user", timestamp: ts1 - 1000, content: "   \n\t  " },
			},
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

describe("createTurnSession (pure branch and pending Turn reconciliation)", () => {
	it("reconciles in-flight message_start prompts before commit, caches per render pass, and invalidates on version bumps", () => {
		const ts1 = new Date(2026, 10, 25, 10, 0).getTime();
		const ts2 = new Date(2026, 10, 25, 10, 5).getTime();
		const entries: unknown[] = [
			{ type: "message", id: "u1", message: { role: "user", timestamp: ts1, content: "First prompt" } },
		];

		let renderPass = 1;
		let configVersion = 1;
		let reconstructVersion = 1;
		let branchCalls = 0;

		const session = createTurnSession({
			getBranch: () => {
				branchCalls += 1;
				return entries as never;
			},
			getChatRoot: () => undefined,
			getTimestampFormat: () => "time",
			getConfigVersion: () => configVersion,
			getReconstructVersion: () => reconstructVersion,
			getRenderPassId: () => renderPass,
			cwd: "/repo",
		});

		try {
			const initialTurns = session.getBranchTurns();
			expect(initialTurns).toHaveLength(1);
			expect(initialTurns[0]).toMatchObject({
				id: "u1",
				ordinal: 1,
				userBodyText: "First prompt",
				formattedTime: "10:00",
			});
			expect(session.getBranchTurns()).toBe(initialTurns);
			expect(branchCalls).toBe(1);

			session.recordPendingUserMessage({
				role: "user",
				timestamp: ts2,
				content:
					'<skill name="tdd" location="/repo/.agents/skills/tdd/SKILL.md">\nRed first.\n</skill>\n\nSecond prompt',
			});
			renderPass += 1;

			const withPending = session.getBranchTurns();
			expect(withPending).toHaveLength(2);
			expect(withPending[1]).toMatchObject({
				ordinal: 2,
				userBodyText: "Second prompt",
				reconstructedPrompt: "/tdd · Second prompt",
				formattedTime: "10:05",
			});
			expect(withPending[1]!.skills.map((skill) => skill.name)).toEqual(["tdd"]);
			expect(session.getBranchTurns()).toBe(withPending);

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

			const committed = session.getBranchTurns();
			expect(committed).toHaveLength(2);
			expect(committed[1]).toMatchObject({
				id: "u2",
				ordinal: 2,
				userBodyText: "Second prompt",
				formattedTime: "10:05",
			});

			const versionBeforeBump = session.getVersion();
			configVersion += 1;
			reconstructVersion += 1;
			renderPass += 1;

			const afterBump = session.getBranchTurns();
			expect(afterBump).not.toBe(committed);
			expect(session.getVersion()).toBeGreaterThan(versionBeforeBump);
			expect(afterBump[1]?.id).toBe("u2");
		} finally {
			session.dispose();
		}
	});
});
