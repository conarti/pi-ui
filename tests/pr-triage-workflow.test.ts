import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
	classifyBotDeclineReply,
	classifyStatusChecks,
	normalizePullRequestPayload,
	parseMergeConfidenceGrade,
} from "../.agents/skills/deliver/scripts/pr-triage-collect.mjs";
import { checkReviewedPullRequestGate } from "../scripts/check-standards.mjs";

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");

describe("PR triage collector & adversarial DECLINE verification", () => {
	it("classifies bot counter-replies into dismissed_by_bot vs bot_pushed_back", () => {
		expect(
			classifyBotDeclineReply(
				"Dismissed. I verified `ToolExecutionComponent.render` returns `[]` for empty self-rendered content.\n\n<!-- appwrite-hansi:reply:4979967171 -->",
			),
		).toBe("dismissed_by_bot");

		expect(
			classifyBotDeclineReply(
				"The described sequence is ruled out: the trigger comment is posted after the skip notice is observed. Dismissed.\n\n<!-- appwrite-hansi:reply:4980163508 -->",
			),
		).toBe("dismissed_by_bot");

		expect(classifyBotDeclineReply("Good catch, makes sense — resolved.")).toBe(
			"dismissed_by_bot",
		);

		expect(
			classifyBotDeclineReply(
				"However, `imageComponents` can still be populated after initial mount via `updateResult`, which still breaks spacing.",
			),
		).toBe("bot_pushed_back");

		expect(
			classifyBotDeclineReply(
				"This does not prevent a race when `checks` is empty right after PR creation.",
			),
		).toBe("bot_pushed_back");

		expect(
			classifyBotDeclineReply(
				"The finding is not dismissed. However, it still fails when checks is empty.",
			),
		).toBe("bot_pushed_back");

		expect(
			classifyBotDeclineReply(
				"Not resolved — this issue cannot be dismissed because headRefOid is unchecked.",
			),
		).toBe("bot_pushed_back");

		expect(classifyBotDeclineReply("I don't agree that this is withdrawn.")).toBe(
			"bot_pushed_back",
		);

		expect(classifyBotDeclineReply("")).toBe("bot_pushed_back");
	});

	it("treats SKIPPED CodeRabbit check runs as unreviewed so auto-trigger fires and pre-merge waits for a real bot review", () => {
		const { ci, botChecks } = classifyStatusChecks([
			{ __typename: "CheckRun", name: "check", status: "COMPLETED", conclusion: "SUCCESS" },
			{ __typename: "CheckRun", name: "CodeRabbit", status: "COMPLETED", conclusion: "SKIPPED" },
		]);
		expect(ci.status).toBe("success");
		expect(botChecks.status).toBe("skipped");
		expect(botChecks.passed).toHaveLength(0);
		expect(botChecks.skipped).toHaveLength(1);

		const normalized = normalizePullRequestPayload(
			{
				number: 83,
				title: "chore(workflow): test",
				url: "https://github.com/conarti/pi-ui/pull/83",
				state: "OPEN",
				isDraft: false,
				mergeable: "MERGEABLE",
				baseRefName: "main",
				headRefName: "chore/test",
				headRefOid: "abc1234",
				body: "",
				commits: {
					nodes: [
						{
							commit: {
								oid: "abc1234",
								statusCheckRollup: {
									contexts: {
										nodes: [
											{
												__typename: "CheckRun",
												name: "CodeRabbit",
												status: "COMPLETED",
												conclusion: "SKIPPED",
											},
										],
									},
								},
							},
						},
					],
				},
				reviews: { nodes: [] },
				comments: {
					nodes: [
						{
							databaseId: 1,
							author: { login: "coderabbitai" },
							body: "<!-- This is an auto-generated comment: skip review by coderabbit.ai -->",
						},
					],
				},
				reviewThreads: { nodes: [] },
			},
			{ runStandardsCheck: false },
		) as {
			botReviewStatus: {
				coderabbitSkippedAutoReview: boolean;
				coderabbitReviewedHead: boolean;
			};
		};

		expect(normalized.botReviewStatus.coderabbitSkippedAutoReview).toBe(true);
		expect(normalized.botReviewStatus.coderabbitReviewedHead).toBe(false);

		const gateWithOnlySkippedBot = checkReviewedPullRequestGate(ROOT_DIR, {
			targetBranch: "main",
			branch: "chore/test",
			headSha: "abc1234",
			allowDirectMerge: false,
			pullRequest: {
				number: 83,
				state: "OPEN",
				isDraft: false,
				headRefOid: "abc1234",
				checks: [
					{ name: "check", isRunning: false, isFailed: false, isBot: false },
					{
						name: "CodeRabbit",
						isRunning: false,
						isFailed: false,
						isSkipped: true,
						isBot: true,
					},
				],
				unresolvedThreadCount: 0,
			},
		});
		expect(gateWithOnlySkippedBot.some((e) => e.includes("review-bot"))).toBe(true);
	});

	it("parses Appwrite Tier S..F badges and markdown summary tables", () => {
		expect(parseMergeConfidenceGrade("🟢 **Tier S** · Looks good to merge.")).toBe("S");
		expect(parseMergeConfidenceGrade("🟡 **Tier B** · 1 blocking finding.")).toBe("B");
		expect(
			parseMergeConfidenceGrade("| `efd940f` | _Reviewed_ | 🔵 **A** · Mergeable |"),
		).toBe("A");
	});
});
