import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
	classifyBotDeclineReply,
	classifyStatusChecks,
	declineAndVerifyThread,
	normalizeBotLogin,
	normalizePullRequestPayload,
	parseMergeConfidenceGrade,
} from "../.agents/skills/deliver/scripts/pr-triage-collect.mjs";
import {
	checkReviewedPullRequestGate,
	readCliFlagValue,
	selectBestPullRequestNode,
} from "../scripts/check-standards.mjs";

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

		expect(classifyBotDeclineReply("This is not yet resolved.")).toBe("bot_pushed_back");
		expect(classifyBotDeclineReply("This issue is still not fully resolved.")).toBe(
			"bot_pushed_back",
		);
		expect(classifyBotDeclineReply("This finding is yet to be addressed.")).toBe("bot_pushed_back");
		expect(classifyBotDeclineReply("Still open on the latest commit.")).toBe("bot_pushed_back");
		expect(classifyBotDeclineReply("This remains unresolved.")).toBe("bot_pushed_back");

		expect(classifyBotDeclineReply("")).toBe("bot_pushed_back");
	});

	it("classifies transient bot infrastructure apologies as bot_transient_error without misclassifying polite technical pushbacks", () => {
		expect(classifyBotDeclineReply("Sorry, I couldn't answer that right now.")).toBe(
			"bot_transient_error",
		);
		expect(
			classifyBotDeclineReply(
				"Sorry, I couldn't answer that right now.\n\n<!-- appwrite-hansi:reply:123 -->",
			),
		).toBe("bot_transient_error");
		expect(
			classifyBotDeclineReply(
				"Sorry, I could not process your request due to a temporary error.",
			),
		).toBe("bot_transient_error");
		expect(classifyBotDeclineReply("Rate limit exceeded, please try again later.")).toBe(
			"bot_transient_error",
		);
		expect(classifyBotDeclineReply("Service temporarily unavailable.")).toBe(
			"bot_transient_error",
		);
		expect(classifyBotDeclineReply("Something went wrong while processing your request.")).toBe(
			"bot_transient_error",
		);

		expect(classifyBotDeclineReply("Sorry, this still fails when opts is aliased.")).toBe(
			"bot_pushed_back",
		);
		expect(
			classifyBotDeclineReply(
				"Sorry, I disagree: the variable is not invalidated on reassignment.",
			),
		).toBe("bot_pushed_back");
		expect(classifyBotDeclineReply("Sorry, this does not prevent shadowing.")).toBe(
			"bot_pushed_back",
		);
		expect(
			classifyBotDeclineReply(
				"Sorry, I cannot review `opts` because the finding is not dismissed.",
			),
		).toBe("bot_pushed_back");
	});

	it("resolves review thread on bot_transient_error and leaves it open on bot_pushed_back", async () => {
		const resolvedIds: string[] = [];
		const makeDeps = (botReplyBody: string) => {
			let fetchCount = 0;
			return {
				resolveOwnerRepo: () => ({ owner: "conarti", repo: "pi-ui" }),
				postThreadReply: () => ({ id: 500, created_at: "2026-01-01T00:00:00Z" }),
				resolveThreadById: (threadId: string) => {
					resolvedIds.push(threadId);
					return { ok: true };
				},
				sleep: async () => {},
				fetchSingleThread: () => {
					fetchCount += 1;
					const baseNodes = [
						{
							id: "c1",
							databaseId: 100,
							body: "Original bot finding.",
							createdAt: "2026-01-01T00:00:00Z",
							author: { login: "appwrite-reviews" },
						},
					];
					if (fetchCount === 1) {
						return {
							id: "PRRT_1",
							isResolved: false,
							firstComment: { nodes: [{ author: { login: "appwrite-reviews" } }] },
							comments: { nodes: baseNodes },
						};
					}
					return {
						id: "PRRT_1",
						isResolved: false,
						firstComment: { nodes: [{ author: { login: "appwrite-reviews" } }] },
						comments: {
							nodes: [
								...baseNodes,
								{
									id: "c2",
									databaseId: 501,
									body: botReplyBody,
									createdAt: "2026-01-01T00:00:10Z",
									author: { login: "appwrite-reviews" },
								},
							],
						},
					};
				},
			};
		};

		const transientResult = await declineAndVerifyThread(
			{
				prNumber: 86,
				threadId: "PRRT_transient",
				commentId: 100,
				body: "Current scope tracker already resets bindings on shadowing.",
				waitReplySec: 10,
				pollSec: 1,
			},
			makeDeps("Sorry, I couldn't answer that right now.\n\n<!-- appwrite-hansi:reply:500 -->"),
		);
		expect(transientResult.outcome).toBe("bot_transient_error");
		expect(transientResult.resolved).toBe(true);
		expect(transientResult.botAuthor).toBe("appwrite-reviews");
		expect(resolvedIds).toEqual(["PRRT_transient"]);

		const pushbackResult = await declineAndVerifyThread(
			{
				prNumber: 86,
				threadId: "PRRT_pushback",
				commentId: 100,
				body: "Current scope tracker already resets bindings on shadowing.",
				waitReplySec: 10,
				pollSec: 1,
			},
			makeDeps("Sorry, this still fails when opts is aliased."),
		);
		expect(pushbackResult.outcome).toBe("bot_pushed_back");
		expect(pushbackResult.resolved).toBe(false);
		expect(resolvedIds).toEqual(["PRRT_transient"]);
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

	it("normalizes bot logins by stripping [bot] suffix and lowercasing", () => {
		expect(normalizeBotLogin("appwrite-hansi[bot]")).toBe("appwrite-hansi");
		expect(normalizeBotLogin("CodeRabbitAI[bot]")).toBe("coderabbitai");
		expect(normalizeBotLogin("coderabbitai")).toBe("coderabbitai");
	});

	it("enforces required CI check SUCCESS, MERGED PR parity, and wt merge guidance", () => {
		const baseOpts = {
			targetBranch: "main",
			branch: "chore/test",
			headSha: "abcdef1234567890abcdef1234567890abcdef12",
			allowDirectMerge: false,
		};

		const missingRequiredCi = checkReviewedPullRequestGate(ROOT_DIR, {
			...baseOpts,
			pullRequest: {
				number: 83,
				state: "OPEN",
				isDraft: false,
				headRefOid: baseOpts.headSha,
				checks: [
					{ name: "lint-only", isRunning: false, isFailed: false, isSuccess: true, isBot: false },
					{ name: "Appwrite", isRunning: false, isFailed: false, isSuccess: true, isBot: true },
				],
				unresolvedThreadCount: 0,
			},
		});
		expect(missingRequiredCi.some((e) => e.includes('missing required CI check "check"'))).toBe(true);

		const neutralRequiredCi = checkReviewedPullRequestGate(ROOT_DIR, {
			...baseOpts,
			pullRequest: {
				number: 83,
				state: "OPEN",
				isDraft: false,
				headRefOid: baseOpts.headSha,
				checks: [
					{ name: "check", isRunning: false, isFailed: false, isSuccess: false, isBot: false },
					{ name: "Appwrite", isRunning: false, isFailed: false, isSuccess: true, isBot: true },
				],
				unresolvedThreadCount: 0,
			},
		});
		expect(neutralRequiredCi.some((e) => e.includes("did not complete with SUCCESS"))).toBe(true);

		const skippedRequiredCi = checkReviewedPullRequestGate(ROOT_DIR, {
			...baseOpts,
			pullRequest: {
				number: 83,
				state: "OPEN",
				isDraft: false,
				headRefOid: baseOpts.headSha,
				checks: [
					{ name: "check", isRunning: false, isFailed: false, isSkipped: true, isBot: false },
					{ name: "Appwrite", isRunning: false, isFailed: false, isSuccess: true, isBot: true },
				],
				unresolvedThreadCount: 0,
			},
		});
		expect(skippedRequiredCi.some((e) => e.includes("did not complete with SUCCESS"))).toBe(true);

		const mergedWithUnresolved = checkReviewedPullRequestGate(ROOT_DIR, {
			...baseOpts,
			pullRequest: {
				number: 83,
				state: "MERGED",
				isDraft: false,
				headRefOid: baseOpts.headSha,
				checks: [],
				unresolvedThreadCount: 2,
			},
		});
		expect(mergedWithUnresolved.some((e) => e.includes("GitHub Actions CI"))).toBe(true);
		expect(mergedWithUnresolved.some((e) => e.includes("review-bot"))).toBe(true);
		expect(mergedWithUnresolved.some((e) => e.includes("2 unresolved review thread(s)"))).toBe(true);

		const shaMismatch = checkReviewedPullRequestGate(ROOT_DIR, {
			...baseOpts,
			pullRequest: {
				number: 83,
				state: "OPEN",
				isDraft: false,
				headRefOid: "1111111111111111111111111111111111111111",
				checks: [
					{ name: "check", isRunning: false, isFailed: false, isSuccess: true, isBot: false },
					{ name: "Appwrite", isRunning: false, isFailed: false, isSuccess: true, isBot: true },
				],
				unresolvedThreadCount: 0,
			},
		});
		expect(shaMismatch.some((e) => e.includes("wt merge --no-commit --no-rebase --yes"))).toBe(
			true,
		);
	});

	it("selects best matching PR node when multiple PRs share a branch name", () => {
		const nodes = [
			{ number: 10, state: "MERGED", headRefOid: "oldsha" },
			{ number: 11, state: "MERGED", headRefOid: "targetsha" },
			{ number: 12, state: "OPEN", headRefOid: "othersha" },
			{ number: 13, state: "OPEN", headRefOid: "targetsha" },
		];
		expect(selectBestPullRequestNode(nodes, "targetsha")?.number).toBe(13);
		expect(selectBestPullRequestNode(nodes.slice(0, 3), "targetsha")?.number).toBe(11);
		expect(selectBestPullRequestNode(nodes.slice(0, 3), "nomatch")?.number).toBe(12);
		expect(selectBestPullRequestNode(nodes.slice(0, 2), "nomatch")?.number).toBe(10);
		expect(selectBestPullRequestNode([], "targetsha")).toBeNull();
	});

	it("does not consume subsequent CLI flags in readCliFlagValue", () => {
		expect(readCliFlagValue(["--require-reviewed-pr", "--allow-direct-merge"], "--require-reviewed-pr")).toBeUndefined();
		expect(readCliFlagValue(["--require-reviewed-pr", "main", "--allow-direct-merge"], "--require-reviewed-pr")).toBe("main");
		expect(readCliFlagValue(["--require-reviewed-pr"], "--require-reviewed-pr")).toBeUndefined();
	});

	it("extracts PR labels, CodeRabbit in-progress comment, trigger checkbox ID, and completed review state", () => {
		const normalized = normalizePullRequestPayload(
			{
				number: 83,
				title: "fix(workflow): test",
				url: "https://github.com/conarti/pi-ui/pull/83",
				state: "OPEN",
				isDraft: false,
				mergeable: "MERGEABLE",
				baseRefName: "main",
				headRefName: "chore/test",
				headRefOid: "abc1234",
				body: "",
				labels: {
					nodes: [{ name: "allow-test-edits" }, { name: "allow-harness-edits" }],
				},
				commits: { nodes: [{ commit: { oid: "abc1234", statusCheckRollup: { contexts: { nodes: [] } } } }] },
				reviews: { nodes: [] },
				comments: {
					nodes: [
						{
							databaseId: 4201,
							author: { login: "coderabbitai" },
							body: "<!-- This is an auto-generated comment: skip review by coderabbit.ai -->\n- [ ] <!-- trigger --> Trigger review\n",
						},
						{
							databaseId: 4202,
							author: { login: "coderabbitai" },
							body: "Currently processing new changes in this PR. Review in progress by coderabbit.ai",
						},
					],
				},
				reviewThreads: { nodes: [] },
			},
			{ runStandardsCheck: false },
		) as {
			pr: { labels: string[] };
			botReviewStatus: {
				status: string;
				hasCompletedCodeRabbitReview: boolean;
				coderabbitInProgressComment: boolean;
				coderabbitTriggerCommentId: number | null;
			};
		};

		expect(normalized.pr.labels).toEqual(["allow-test-edits", "allow-harness-edits"]);
		expect(normalized.botReviewStatus.status).toBe("in_progress");
		expect(normalized.botReviewStatus.hasCompletedCodeRabbitReview).toBe(false);
		expect(normalized.botReviewStatus.coderabbitInProgressComment).toBe(true);
		expect(normalized.botReviewStatus.coderabbitTriggerCommentId).toBe(4201);

		expect(
			checkReviewedPullRequestGate(ROOT_DIR, {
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
						{ name: "check", isRunning: false, isFailed: false, isSuccess: true, isBot: false },
						{ name: "CodeRabbit", isRunning: false, isFailed: false, isSkipped: true, isBot: true },
					],
					hasSubstantiveBotReview: true,
					unresolvedThreadCount: 0,
				},
			}),
		).toEqual([]);
	});

	it("anchors transient bot outage matching so quoted outage phrases in pushbacks return bot_pushed_back", () => {
		expect(
			classifyBotDeclineReply(
				"The retry handler drops requests on 'Service temporarily unavailable' responses. Please retain this finding.",
			),
		).toBe("bot_pushed_back");
		expect(
			classifyBotDeclineReply(
				"Returning 'Rate limit exceeded' without backoff breaks callers. Keep this thread open.",
			),
		).toBe("bot_pushed_back");
		expect(
			classifyBotDeclineReply(
				"When the upstream logs 'Something went wrong while processing', the UI swallows the error.",
			),
		).toBe("bot_pushed_back");
		expect(
			classifyBotDeclineReply("@coderabbitai Service temporarily unavailable!"),
		).toBe("bot_transient_error");
		expect(
			classifyBotDeclineReply("The service is temporarily unavailable."),
		).toBe("bot_transient_error");
	});

	it("accepts trailing retry suffixes across all transient bot error branches without matching substantive pushbacks", () => {
		expect(
			classifyBotDeclineReply("Sorry, I couldn't answer that right now. Please try again later."),
		).toBe("bot_transient_error");
		expect(
			classifyBotDeclineReply("Service temporarily unavailable. Please try again."),
		).toBe("bot_transient_error");
		expect(
			classifyBotDeclineReply(
				"Something went wrong while processing your request, please try again shortly.",
			),
		).toBe("bot_transient_error");
		expect(
			classifyBotDeclineReply("Rate limit exceeded. Please try again in a moment."),
		).toBe("bot_transient_error");
		expect(
			classifyBotDeclineReply("This still fails on shadowed variables. Please try again."),
		).toBe("bot_pushed_back");
	});
});
