#!/usr/bin/env node
/**
 * Bot-agnostic GitHub PR state collector, active-bot waiter, conditional re-review trigger,
 * and adversarial DECLINE reply verifier for `.pi/agents/pr-triage.md`
 * (supports Appwrite Reviews, CodeRabbit, Copilot, and human reviews).
 *
 * Commands:
 *   node .agents/skills/deliver/scripts/pr-triage-collect.mjs collect --pr <number> [--wait-bots-sec 150] [--context-lines 30] [--round 0] [--require-clean]
 *   node .agents/skills/deliver/scripts/pr-triage-collect.mjs wait --pr <number> [--timeout-sec 150] [--round 0]
 *   node .agents/skills/deliver/scripts/pr-triage-collect.mjs decline-thread --pr <number> --thread-id <PRRT_...> --comment-id <db_id> --body "..." [--wait-reply-sec 75]
 *   node .agents/skills/deliver/scripts/pr-triage-collect.mjs resolve-fixed --pr <number> --thread-id <PRRT_...> --comment-id <db_id> --body "Fixed in <sha>."
 *   node .agents/skills/deliver/scripts/pr-triage-collect.mjs rerequest-bots --pr <number> [--round 1] [--since-sha <sha>]
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyAcceptanceArtifacts } from "./verify-proof.mjs";

const BOT_NAME_RE = /appwrite|coderabbit|copilot|qodo|codium|greptile|bugbot|claude|cursor/i;
const LOGIC_FILE_RE =
	/^(?:src\/|scripts\/|\.config\/|oxlint\.config\.ts$|package\.json$|tsconfig\.json$|vitest\.config\.ts$|\.pi\/agents\/|\.agents\/skills\/[^/]+\/scripts\/)/;

const BOT_CONCEDE_RE =
	/\bdismissed\b|\bwithdrawn?\b|\bno longer applies\b|\bgood catch\b|\byou(?:'re| are) (?:right|correct)\b|\bagreed?\b|\bvalid point\b|\bmakes sense\b|\bresolved\b/i;
const BOT_AFFIRMATIVE_DISMISSED_RE = /^Dismissed\b|(?:^|[.!?]\s+|\n\s*)Dismissed\.?\s*$/i;
const BOT_NEGATED_CONCEDE_RE =
	/\b(?:not|never|cannot|can't|won't|isn't|aren't|don't|doesn't|hardly|no)\s+(?:[a-z']+\s+){0,3}(?:dismissed|withdrawn?|resolved|agreed?|right|correct|valid|fixed|addressed)\b|\byet\s+to\s+be\s+(?:dismissed|withdrawn?|resolved|fixed|addressed)\b|\bstill\s+open\b|\bremains\s+unresolved\b/i;
const BOT_PUSHBACK_RE =
	/\bhowever\b[\s\S]{0,120}\b(?:still|must|need|can|fails?|breaks?|allows?|bypasses?)\b|\bstill\s+(?:a\s+bug|fails?|breaks?|allows?|bypasses?|vulnerable|missing|unresolved|incorrect|applies)\b|\bnot\s+(?:fixed|addressed|ruled out|guaranteed)\b|\bdoes not (?:prevent|handle|fix|address|rule out)\b/i;
const BOT_TRANSIENT_ERROR_RE =
	/^(?:@[a-z0-9_-]+\s+)?(?:sorry,\s+i\s+(?:couldn['’]?t|could\s+not|can['’]?t|cannot|was\s+unable\s+to)\s+(?:answer|respond|process|complete|review)(?:\s+(?:that|your\s+request|this))?(?:\s+right\s+now)?(?:\s+due\s+to\s+a\s+temporary\s+error)?|rate\s+limit\s+exceeded|(?:the\s+)?service\s+(?:is\s+)?temporarily\s+unavailable|something\s+went\s+wrong\s+while\s+processing(?:\s+your\s+request)?)(?:(?:,\s*|[.!]+\s+)please\s+try\s+again(?:\s+(?:later|shortly|in\s+a\s+moment))?)?[.!]?$/i;
const CODERABBIT_TRIGGER_CHECKBOX_RE =
	/^(\s*(?:>\s*)?-\s*)\[ \](\s*(?:<!--[^>]*-->\s*)?Trigger review\b.*)$/im;

const PR_GRAPHQL_QUERY = `
query($owner: String!, $repo: String!, $pr: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $pr) {
      number
      title
      url
      state
      isDraft
      mergeable
      baseRefName
      headRefName
      headRefOid
      body
      labels(first: 20) {
        nodes {
          name
        }
      }
      commits(last: 1) {
        nodes {
          commit {
            oid
            committedDate
            statusCheckRollup {
              state
              contexts(first: 100) {
                pageInfo {
                  hasNextPage
                }
                nodes {
                  __typename
                  ... on CheckRun {
                    name
                    status
                    conclusion
                    detailsUrl
                  }
                  ... on StatusContext {
                    context
                    state
                    targetUrl
                    description
                  }
                }
              }
            }
          }
        }
      }
      reviews(last: 40) {
        nodes {
          id
          databaseId
          state
          body
          submittedAt
          commit {
            oid
          }
          author {
            login
          }
        }
      }
      comments(last: 40) {
        nodes {
          databaseId
          body
          createdAt
          author {
            login
          }
        }
      }
      reviewThreads(first: 100) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          id
          isResolved
          isOutdated
          path
          line
          originalLine
          comments(first: 25) {
            nodes {
              id
              databaseId
              body
              createdAt
              author {
                login
              }
            }
          }
        }
      }
    }
  }
}
`;

const REVIEW_THREADS_PAGE_QUERY = `
query($owner: String!, $repo: String!, $pr: Int!, $after: String!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $pr) {
      reviewThreads(first: 100, after: $after) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          id
          isResolved
          isOutdated
          path
          line
          originalLine
          comments(first: 25) {
            nodes {
              id
              databaseId
              body
              createdAt
              author {
                login
              }
            }
          }
        }
      }
    }
  }
}
`;

const SINGLE_THREAD_QUERY = `
query($threadId: ID!) {
  node(id: $threadId) {
    ... on PullRequestReviewThread {
      id
      isResolved
      firstComment: comments(first: 1) {
        nodes {
          author {
            login
          }
        }
      }
      comments(last: 20) {
        nodes {
          id
          databaseId
          body
          createdAt
          author {
            login
          }
        }
      }
    }
  }
}
`;

export function normalizeBotLogin(login) {
	return String(login ?? "")
		.trim()
		.replace(/\[bot\]$/i, "")
		.toLowerCase();
}

export function resolveOwnerRepo(cwd = process.cwd()) {
	const raw = execFileSync("gh", ["repo", "view", "--json", "nameWithOwner"], {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	const { nameWithOwner } = JSON.parse(raw);
	const [owner, repo] = String(nameWithOwner).split("/");
	if (!owner || !repo) {
		throw new Error(`Unable to parse owner/repo from "${nameWithOwner}"`);
	}
	return { owner, repo, nameWithOwner };
}

export function inferAcceptanceDir(headRefName, explicitDir) {
	if (explicitDir) return resolve(explicitDir);
	if (!headRefName) return null;
	const fullSlug = headRefName.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
	const shortSlug = headRefName.replace(/^[a-z]+\//i, "").replace(/[^a-zA-Z0-9._-]+/g, "-");
	for (const candidate of [
		join("/tmp", `pi-ui-acceptance-${shortSlug}`),
		join("/tmp", `pi-ui-acceptance-${fullSlug}`),
	]) {
		if (existsSync(candidate)) return candidate;
	}
	return join("/tmp", `pi-ui-acceptance-${shortSlug}`);
}

export function parseMergeConfidenceGrade(text) {
	if (typeof text !== "string" || !text) return null;
	const patterns = [
		/\bTier\s+\*{0,2}`?([SABCDF])`?\*{0,2}\b/i,
		/\|\s*[^|\n]*\*\*([SABCDF])\*\*\s*·/,
		/merge confidence(?:\s+grade)?\s*[:|-]?\s*\*{0,2}`?([SABCDF])`?\*{0,2}\b/i,
		/\bgrade\s*[:|-]\s*\*{0,2}`?([SABCDF])`?\*{0,2}\b/i,
	];
	for (const re of patterns) {
		const m = re.exec(text);
		if (m) return m[1].toUpperCase();
	}
	return null;
}

/**
 * Classifies a review bot's counter-reply after `pr-triage` posts a `DECLINE` explanation:
 * - `"dismissed_by_bot"` when the bot withdraws/dismisses its finding (e.g. Appwrite `Dismissed.`);
 * - `"bot_transient_error"` when the bot replies with a short transient infrastructure/inability apology;
 * - `"bot_pushed_back"` when the bot maintains its objection or refutes the explanation.
 */
export function classifyBotDeclineReply(botBody) {
	const cleaned = String(botBody ?? "")
		.replace(/<!--[\s\S]*?-->/g, "")
		.trim();
	if (!cleaned) return "bot_pushed_back";
	if (BOT_PUSHBACK_RE.test(cleaned) || BOT_NEGATED_CONCEDE_RE.test(cleaned)) {
		return "bot_pushed_back";
	}
	if (BOT_AFFIRMATIVE_DISMISSED_RE.test(cleaned) || BOT_CONCEDE_RE.test(cleaned)) {
		return "dismissed_by_bot";
	}
	if (
		cleaned.length <= 240 &&
		!cleaned.includes("`") &&
		!/\bdisagree\b/i.test(cleaned) &&
		BOT_TRANSIENT_ERROR_RE.test(cleaned)
	) {
		return "bot_transient_error";
	}
	return "bot_pushed_back";
}

export function classifyStatusChecks(contexts = []) {
	const ciChecks = [];
	const botChecks = [];

	for (const node of contexts) {
		if (!node || typeof node !== "object") continue;
		if (node.__typename === "CheckRun") {
			const name = node.name ?? "unknown";
			const rawStatus = String(node.status ?? "").toUpperCase();
			const conclusion = node.conclusion ? String(node.conclusion).toUpperCase() : null;
			const isRunning = rawStatus !== "COMPLETED";
			const isSkipped = !isRunning && conclusion === "SKIPPED";
			const isFailed =
				!isRunning &&
				!isSkipped &&
				conclusion !== null &&
				!["SUCCESS", "NEUTRAL"].includes(conclusion);
			const item = {
				name,
				kind: "CheckRun",
				status: isRunning ? "running" : isSkipped ? "skipped" : isFailed ? "failed" : "success",
				rawStatus,
				conclusion,
				url: node.detailsUrl ?? null,
			};
			if (BOT_NAME_RE.test(name)) botChecks.push(item);
			else ciChecks.push(item);
		} else if (node.__typename === "StatusContext") {
			const name = node.context ?? "unknown";
			const rawState = String(node.state ?? "").toUpperCase();
			const desc = String(node.description ?? "");
			const isRunning = rawState === "PENDING" || rawState === "EXPECTED";
			const isSkipped = !isRunning && /review skipped/i.test(desc);
			const isFailed = !isRunning && (rawState === "FAILURE" || rawState === "ERROR");
			const item = {
				name,
				kind: "StatusContext",
				status: isRunning ? "running" : isSkipped ? "skipped" : isFailed ? "failed" : "success",
				rawStatus: rawState,
				conclusion: isSkipped ? "SKIPPED" : rawState,
				description: node.description ?? null,
				url: node.targetUrl ?? null,
			};
			if (BOT_NAME_RE.test(name)) botChecks.push(item);
			else ciChecks.push(item);
		}
	}

	const summarize = (items) => {
		if (items.length === 0) {
			return { status: "none", running: [], failed: [], passed: [], skipped: [] };
		}
		const failed = items.filter((i) => i.status === "failed");
		const running = items.filter((i) => i.status === "running");
		const passed = items.filter((i) => i.status === "success");
		const skipped = items.filter((i) => i.status === "skipped");
		const status =
			failed.length > 0
				? "failed"
				: running.length > 0
					? "running"
					: passed.length > 0
						? "success"
						: "skipped";
		return { status, running, failed, passed, skipped };
	};

	return {
		ci: summarize(ciChecks),
		botChecks: summarize(botChecks),
	};
}

function readLocalCodeSnippet(worktree, relPath, centerLine, contextLines = 30) {
	if (!worktree || !relPath || contextLines <= 0) return null;
	const fullPath = resolve(worktree, relPath);
	if (!existsSync(fullPath)) return null;
	try {
		const allLines = readFileSync(fullPath, "utf8").split(/\r?\n/);
		const target = Number(centerLine) > 0 ? Number(centerLine) : 1;
		const half = Math.max(5, Math.floor(contextLines / 2));
		const start = Math.max(1, target - half);
		const end = Math.min(allLines.length, target + half);
		const numbered = [];
		for (let ln = start; ln <= end; ln += 1) {
			const marker = ln === target ? ">" : " ";
			numbered.push(`${marker}${String(ln).padStart(4, " ")} | ${allLines[ln - 1]}`);
		}
		return numbered.join("\n");
	} catch {
		return null;
	}
}

export function hasLogicChangesSince(worktree, sinceSha, baseRefName = "main") {
	if (!worktree) return true;
	const refRange = sinceSha ? `${sinceSha}..HEAD` : `origin/${baseRefName}...HEAD`;
	try {
		const files = execFileSync("git", ["diff", "--name-only", refRange], {
			cwd: worktree,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		})
			.split(/\r?\n/)
			.map((f) => f.trim())
			.filter(Boolean);
		if (files.length === 0) return false;
		return files.some((f) => LOGIC_FILE_RE.test(f));
	} catch {
		return true;
	}
}

export function normalizePullRequestPayload(prNode, options = {}) {
	const headOid = prNode.headRefOid;
	const worktree = options.worktree ?? process.cwd();
	const contextLines = Number(options.contextLines ?? 30);
	const commitNode = prNode.commits?.nodes?.[0]?.commit;
	const contexts = commitNode?.statusCheckRollup?.contexts?.nodes ?? [];
	const { ci, botChecks } = classifyStatusChecks(contexts);

	const reviews = (prNode.reviews?.nodes ?? []).map((r) => ({
		id: r.id,
		databaseId: r.databaseId ?? null,
		author: r.author?.login ?? "unknown",
		state: r.state,
		commitOid: r.commit?.oid ?? null,
		onHeadCommit: r.commit?.oid === headOid,
		submittedAt: r.submittedAt ?? null,
		mergeConfidenceGrade: parseMergeConfidenceGrade(r.body ?? ""),
		bodyPreview: String(r.body ?? "").trim().slice(0, 600),
	}));

	const allComments = prNode.comments?.nodes ?? [];
	const botIssueComments = allComments
		.filter((c) => BOT_NAME_RE.test(c.author?.login ?? ""))
		.map((c) => ({
			databaseId: c.databaseId ?? null,
			author: c.author?.login ?? "unknown",
			createdAt: c.createdAt ?? null,
			mergeConfidenceGrade: parseMergeConfidenceGrade(c.body ?? ""),
			bodyPreview: String(c.body ?? "").trim().slice(0, 600),
		}));

	const coderabbitSkippedAutoReview =
		botChecks.skipped.some((c) => /coderabbit/i.test(c.name)) ||
		allComments.some(
			(c) =>
				/coderabbit/i.test(c.author?.login ?? "") &&
				/skip review by coderabbit\.ai|fewer than 10 stars/i.test(c.body ?? ""),
		);
	const coderabbitInProgressComment = allComments.some(
		(c) =>
			/coderabbit/i.test(c.author?.login ?? "") &&
			/review in progress by coderabbit\.ai/i.test(c.body ?? ""),
	);
	const coderabbitSkipComment =
		[...allComments]
			.reverse()
			.find(
				(c) =>
					/coderabbit/i.test(c.author?.login ?? "") &&
					CODERABBIT_TRIGGER_CHECKBOX_RE.test(c.body ?? ""),
			) ?? null;
	const coderabbitTriggerCommentId = coderabbitSkipComment?.databaseId ?? null;
	const triggerMarker = headOid ? `<!-- pi-ui-coderabbit-trigger:${headOid} -->` : null;
	const coderabbitTriggerComment = triggerMarker
		? allComments.find((c) => String(c.body ?? "").includes(triggerMarker))
		: null;
	const coderabbitTriggerSentForHead = Boolean(coderabbitTriggerComment);
	const coderabbitTriggerAtMs = coderabbitTriggerComment?.createdAt
		? Date.parse(coderabbitTriggerComment.createdAt)
		: null;

	const isSubstantiveReview = (r) =>
		r.state === "APPROVED" || r.state === "CHANGES_REQUESTED" || r.bodyPreview.length > 0;
	const botReviews = reviews.filter((r) => BOT_NAME_RE.test(r.author) && isSubstantiveReview(r));
	const botReviewsOnHead = botReviews.filter((r) => r.onHeadCommit);
	const hasCompletedCodeRabbitReview = botReviews.some((r) => /coderabbit/i.test(r.author));
	const coderabbitReviewedHead =
		botReviewsOnHead.some((r) => /coderabbit/i.test(r.author)) ||
		botChecks.passed.some((c) => /coderabbit/i.test(c.name)) ||
		botChecks.failed.some((c) => /coderabbit/i.test(c.name));

	const lastReviewedSha =
		[...botReviews]
			.reverse()
			.find((r) => r.commitOid && r.commitOid !== headOid)?.commitOid ?? null;

	const labelNames = (prNode.labels?.nodes ?? [])
		.map((l) => String(l?.name ?? "").trim())
		.filter(Boolean);

	const unresolvedThreads = (prNode.reviewThreads?.nodes ?? [])
		.filter((t) => !t.isResolved)
		.map((t) => {
			const comments = (t.comments?.nodes ?? []).map((c) => ({
				id: c.id,
				databaseId: c.databaseId ?? null,
				author: c.author?.login ?? "unknown",
				createdAt: c.createdAt ?? null,
				body: String(c.body ?? "").trim(),
			}));
			const line = t.line ?? t.originalLine ?? null;
			return {
				threadId: t.id,
				firstCommentId: comments[0]?.databaseId ?? null,
				path: t.path ?? null,
				line,
				isOutdated: Boolean(t.isOutdated),
				author: comments[0]?.author ?? "unknown",
				codeSnippet: t.path ? readLocalCodeSnippet(worktree, t.path, line, contextLines) : null,
				comments,
			};
		});

	const acceptanceDir = inferAcceptanceDir(prNode.headRefName, options.acceptanceDir);
	const acceptance = verifyAcceptanceArtifacts({
		acceptanceDir,
		worktree,
		baseRef: `origin/${prNode.baseRefName}`,
		prTitle: prNode.title,
		prBody: prNode.body ?? "",
		allowTestEdits: labelNames.includes("allow-test-edits"),
		allowHarnessEdits: labelNames.includes("allow-harness-edits"),
		runStandardsCheck: options.runStandardsCheck !== false,
	});

	const committedAtMs = commitNode?.committedDate ? Date.parse(commitNode.committedDate) : NaN;
	const commitAgeSec = Number.isFinite(committedAtMs)
		? Math.max(0, Math.round((Date.now() - committedAtMs) / 1000))
		: null;
	const botSessionStatus =
		botChecks.running.length > 0 || coderabbitInProgressComment
			? "in_progress"
			: botReviewsOnHead.length > 0 || botChecks.passed.length > 0 || botChecks.failed.length > 0
				? "completed"
				: commitAgeSec !== null && commitAgeSec < 420
					? "in_progress"
					: "not_started_or_timed_out";

	return {
		pr: {
			number: prNode.number,
			title: prNode.title,
			url: prNode.url,
			state: prNode.state,
			isDraft: Boolean(prNode.isDraft),
			mergeable: prNode.mergeable,
			baseRefName: prNode.baseRefName,
			headRefName: prNode.headRefName,
			headRefOid: headOid,
			lastReviewedSha,
			labels: labelNames,
		},
		ci: {
			status: ci.status,
			blockingFailedChecks: ci.failed,
			runningChecks: ci.running,
			passedCount: ci.passed.length,
		},
		botReviewStatus: {
			status: botSessionStatus,
			...(botSessionStatus === "in_progress"
				? { hint: "Call collect or wait again for the next 150s window until review bots settle." }
				: {}),
			checkStatus: botChecks.status,
			hasCompletedCodeRabbitReview,
			coderabbitInProgressComment,
			coderabbitTriggerCommentId,
			coderabbitSkippedAutoReview,
			coderabbitReviewedHead,
			coderabbitTriggerSentForHead,
			coderabbitTriggerAtMs: Number.isFinite(coderabbitTriggerAtMs) ? coderabbitTriggerAtMs : null,
			runningBotChecks: botChecks.running,
			failedBotChecks: botChecks.failed,
			skippedBotChecks: botChecks.skipped,
			botReviewsOnHead,
			allBotReviews: botReviews.slice(-5),
			recentBotComments: botIssueComments.slice(-3),
		},
		unresolvedCount: unresolvedThreads.length,
		unresolvedThreads,
		hasMoreChecks: Boolean(commitNode?.statusCheckRollup?.contexts?.pageInfo?.hasNextPage),
		hasMoreReviewThreads: Boolean(prNode.reviewThreads?.pageInfo?.hasNextPage),
		acceptance,
	};
}

function fetchPrSnapshot(prNumber, options = {}) {
	const cwd = options.worktree ?? process.cwd();
	const { owner, repo } = resolveOwnerRepo(cwd);
	const raw = execFileSync(
		"gh",
		[
			"api",
			"graphql",
			"-f",
			`query=${PR_GRAPHQL_QUERY}`,
			"-f",
			`owner=${owner}`,
			"-f",
			`repo=${repo}`,
			"-F",
			`pr=${Number(prNumber)}`,
		],
		{ cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
	);
	const parsed = JSON.parse(raw);
	const prNode = parsed?.data?.repository?.pullRequest;
	if (!prNode) {
		throw new Error(`Pull request #${prNumber} not found in ${owner}/${repo}`);
	}

	let threadPageInfo = prNode.reviewThreads?.pageInfo;
	const threadNodes = [...(prNode.reviewThreads?.nodes ?? [])];
	let extraPages = 0;
	while (threadPageInfo?.hasNextPage && threadPageInfo.endCursor && extraPages < 5) {
		extraPages += 1;
		const pageRaw = execFileSync(
			"gh",
			[
				"api",
				"graphql",
				"-f",
				`query=${REVIEW_THREADS_PAGE_QUERY}`,
				"-f",
				`owner=${owner}`,
				"-f",
				`repo=${repo}`,
				"-F",
				`pr=${Number(prNumber)}`,
				"-f",
				`after=${threadPageInfo.endCursor}`,
			],
			{ cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
		);
		const pageConn = JSON.parse(pageRaw)?.data?.repository?.pullRequest?.reviewThreads;
		if (!pageConn) break;
		threadNodes.push(...(pageConn.nodes ?? []));
		threadPageInfo = pageConn.pageInfo;
	}
	prNode.reviewThreads = {
		nodes: threadNodes,
		pageInfo: { hasNextPage: Boolean(threadPageInfo?.hasNextPage) },
	};

	return normalizePullRequestPayload(prNode, options);
}

/**
 * Conditionally triggers `@coderabbitai review` when CodeRabbit skips auto-review (`<10` stars):
 * - Runs on round `0` (initial PR review), or on follow-up rounds `< 2` ONLY when runtime/gate
 *   logic files changed since the previous reviewed commit (skipping cosmetic doc/proof edits
 *   and skipping ceiling `round >= 2`, mirroring `platform` conditional re-review rules).
 */
function maybeTriggerSkippedCodeRabbit(prNumber, snapshot, options = {}) {
	if (options.autoTriggerBots === false) return false;
	const round = Number(options.round ?? 0);
	const headOid = snapshot.pr.headRefOid;
	const bot = snapshot.botReviewStatus;
	const hasCompletedCodeRabbitReview = Boolean(bot.hasCompletedCodeRabbitReview);
	if (round >= 2 && hasCompletedCodeRabbitReview) return false;

	if (
		!headOid ||
		!bot.coderabbitSkippedAutoReview ||
		bot.coderabbitReviewedHead ||
		bot.coderabbitTriggerSentForHead ||
		bot.coderabbitInProgressComment ||
		bot.runningBotChecks.some((c) => /coderabbit/i.test(c.name))
	) {
		return false;
	}

	const worktree = options.worktree ?? process.cwd();
	if (round > 0 && hasCompletedCodeRabbitReview && snapshot.pr.lastReviewedSha) {
		const logicChanged = hasLogicChangesSince(
			worktree,
			snapshot.pr.lastReviewedSha,
			snapshot.pr.baseRefName,
		);
		if (!logicChanged && !options.forceRerequest) {
			return false;
		}
	}

	if (bot.coderabbitTriggerCommentId) {
		try {
			const { owner, repo } = resolveOwnerRepo(worktree);
			const commentRaw = execFileSync(
				"gh",
				["api", `repos/${owner}/${repo}/issues/comments/${bot.coderabbitTriggerCommentId}`],
				{ cwd: worktree, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
			);
			const currentBody = String(JSON.parse(commentRaw)?.body ?? "");
			if (CODERABBIT_TRIGGER_CHECKBOX_RE.test(currentBody)) {
				const updatedBody = currentBody.replace(CODERABBIT_TRIGGER_CHECKBOX_RE, "$1[x]$2");
				execFileSync(
					"gh",
					[
						"api",
						"--method",
						"PATCH",
						`repos/${owner}/${repo}/issues/comments/${bot.coderabbitTriggerCommentId}`,
						"-f",
						`body=${updatedBody}`,
					],
					{ cwd: worktree, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
				);
				return true;
			}
		} catch {
			// Fall back to @coderabbitai review comment if PATCH fails (e.g. 403 on bot-owned comment).
		}
	}

	const body = `@coderabbitai review\n\n<!-- pi-ui-coderabbit-trigger:${headOid} -->`;
	execFileSync("gh", ["pr", "comment", String(Number(prNumber)), "--body", body], {
		cwd: worktree,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	return true;
}

async function waitForChecksAndBots(prNumber, options = {}) {
	const timeoutMs = Number(options.timeoutSec ?? 150) * 1000;
	const pollMs = Number(options.pollSec ?? 10) * 1000;
	const graceMs = Number(options.graceSec ?? 20) * 1000;
	const coderabbitWaitCapMs = Number(options.coderabbitWaitSec ?? 135) * 1000;
	const waitForCi = options.waitForCi !== false;
	const startedAt = Date.now();
	const deadline = startedAt + timeoutMs;
	let localTriggerAtMs = null;

	const evaluateSettled = (snap, atMs) => {
		const inGracePeriod = atMs - startedAt < graceMs;
		const waitingForRegistration =
			inGracePeriod &&
			((waitForCi && snap.ci.status === "none") ||
				snap.botReviewStatus.status === "in_progress");
		const triggerOriginMs =
			localTriggerAtMs ?? snap.botReviewStatus.coderabbitTriggerAtMs ?? null;
		const waitingForTriggeredCodeRabbit =
			triggerOriginMs !== null &&
			!snap.botReviewStatus.coderabbitReviewedHead &&
			atMs - triggerOriginMs < coderabbitWaitCapMs;
		const ciDone = !waitForCi || snap.ci.status === "success" || snap.ci.status === "none";
		const botsDone =
			snap.botReviewStatus.status !== "in_progress" && !waitingForTriggeredCodeRabbit;
		return !waitingForRegistration && ciDone && botsDone;
	};

	while (true) {
		let snapshot = fetchPrSnapshot(prNumber, options);
		if (maybeTriggerSkippedCodeRabbit(prNumber, snapshot, options)) {
			localTriggerAtMs = Date.now();
			snapshot = fetchPrSnapshot(prNumber, options);
		}
		if (waitForCi && snapshot.ci.status === "failed") {
			return { status: "ci_failed", snapshot };
		}
		const now = Date.now();
		if (evaluateSettled(snapshot, now)) {
			/* Brief 3s settle so trailing inline review comments land alongside summary reviews. */
			if (now - startedAt > 1000) {
				await new Promise((r) => setTimeout(r, 3000));
				snapshot = fetchPrSnapshot(prNumber, options);
				if (waitForCi && snapshot.ci.status === "failed") {
					return { status: "ci_failed", snapshot };
				}
				if (!evaluateSettled(snapshot, Date.now())) {
					if (Date.now() + pollMs > deadline) {
						return { status: "still_running", snapshot };
					}
					continue;
				}
			}
			return { status: "settled", snapshot };
		}
		if (now + pollMs > deadline) {
			return { status: "still_running", snapshot };
		}
		await new Promise((r) => setTimeout(r, pollMs));
	}
}

function postThreadReply(owner, repo, prNumber, commentId, body, cwd) {
	const raw = execFileSync(
		"gh",
		[
			"api",
			"--method",
			"POST",
			`repos/${owner}/${repo}/pulls/${Number(prNumber)}/comments/${Number(commentId)}/replies`,
			"-f",
			`body=${body}`,
		],
		{ cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
	);
	return JSON.parse(raw);
}

function resolveThreadById(threadId, cwd) {
	const resolveMutation = `
mutation($threadId: ID!) {
  resolveReviewThread(input: { threadId: $threadId }) {
    thread {
      id
      isResolved
    }
  }
}`;
	const out = execFileSync(
		"gh",
		["api", "graphql", "-f", `query=${resolveMutation}`, "-f", `threadId=${threadId}`],
		{ cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
	);
	return JSON.parse(out);
}

function fetchSingleThread(threadId, cwd) {
	const raw = execFileSync(
		"gh",
		["api", "graphql", "-f", `query=${SINGLE_THREAD_QUERY}`, "-f", `threadId=${threadId}`],
		{ cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
	);
	return JSON.parse(raw)?.data?.node ?? null;
}

/**
 * Posts a `DECLINE` technical explanation to a review thread WITHOUT immediately resolving it,
 * waits for the review bot's counter-verification reply (e.g. Appwrite `Dismissed.` or pushback),
 * and only resolves the thread if the bot dismisses/concedes, returns a transient bot error,
 * or does not reply within timeout.
 * If the bot pushes back, leaves the thread OPEN so `pr-triage` re-evaluates (`FIX` or `AUTHOR_DECISION`).
 */
export async function declineAndVerifyThread(options, deps = {}) {
	const cwd = options.worktree ?? process.cwd();
	const resolveRepo = deps.resolveOwnerRepo ?? resolveOwnerRepo;
	const getThread = deps.fetchSingleThread ?? fetchSingleThread;
	const postReply = deps.postThreadReply ?? postThreadReply;
	const resolveThread = deps.resolveThreadById ?? resolveThreadById;
	const sleep =
		deps.sleep ??
		((ms) =>
			new Promise((r) => {
				setTimeout(r, ms);
			}));
	const { owner, repo } = resolveRepo(cwd);
	const { prNumber, threadId, commentId, body } = options;
	const waitReplyMs = Number(options.waitReplySec ?? 75) * 1000;
	const pollMs = Number(options.pollSec ?? 6) * 1000;

	if (!prNumber || !threadId || !commentId || !body) {
		throw new Error("decline-thread requires --pr, --thread-id, --comment-id, and --body");
	}

	const beforeThread = getThread(threadId, cwd);
	const originalAuthor =
		beforeThread?.firstComment?.nodes?.[0]?.author?.login ??
		beforeThread?.comments?.nodes?.[0]?.author?.login ??
		"";
	const normalizedOriginalAuthor = normalizeBotLogin(originalAuthor);
	const isBotThread = BOT_NAME_RE.test(originalAuthor);

	const posted = postReply(owner, repo, prNumber, commentId, body, cwd);
	const replyDatabaseId = Number(posted?.id ?? 0);
	const replyCreatedAtMs = posted?.created_at ? Date.parse(posted.created_at) : Date.now();

	if (!isBotThread || waitReplyMs <= 0) {
		resolveThread(threadId, cwd);
		return {
			outcome: "resolved_non_bot",
			resolved: true,
			replyCommentId: replyDatabaseId,
			botReply: null,
		};
	}

	const deadline = Date.now() + waitReplyMs;
	while (Date.now() < deadline) {
		await sleep(Math.min(pollMs, Math.max(1000, deadline - Date.now())));
		const thread = getThread(threadId, cwd);
		const comments = thread?.comments?.nodes ?? [];
		const botCounter = comments.find((c) => {
			const author = c.author?.login ?? "";
			if (!BOT_NAME_RE.test(author)) return false;
			if (normalizedOriginalAuthor && normalizeBotLogin(author) !== normalizedOriginalAuthor) {
				return false;
			}
			if (replyDatabaseId > 0 && Number(c.databaseId ?? 0) > replyDatabaseId) return true;
			if (replyDatabaseId > 0 && String(c.body ?? "").includes(`reply:${replyDatabaseId}`)) {
				return true;
			}
			const createdMs = c.createdAt ? Date.parse(c.createdAt) : 0;
			return createdMs > replyCreatedAtMs + 500;
		});

		if (botCounter) {
			const verdict = classifyBotDeclineReply(botCounter.body);
			if (verdict === "dismissed_by_bot" || verdict === "bot_transient_error") {
				resolveThread(threadId, cwd);
				return {
					outcome: verdict,
					resolved: true,
					replyCommentId: replyDatabaseId,
					botAuthor: botCounter.author?.login ?? originalAuthor,
					botReply: String(botCounter.body ?? "").trim(),
				};
			}
			return {
				outcome: "bot_pushed_back",
				resolved: false,
				replyCommentId: replyDatabaseId,
				botAuthor: botCounter.author?.login ?? originalAuthor,
				botReply: String(botCounter.body ?? "").trim(),
				hint: "Bot maintained its finding after your reply. Re-verify its counter-argument against the code: promote to FIX (if round < 2 and valid) or leave unresolved for AUTHOR_DECISION.",
			};
		}
	}

	resolveThread(threadId, cwd);
	return {
		outcome: "no_bot_reply_timeout",
		resolved: true,
		replyCommentId: replyDatabaseId,
		botAuthor: originalAuthor,
		botReply: null,
	};
}

function resolveFixedThread(options) {
	const cwd = options.worktree ?? process.cwd();
	const { owner, repo } = resolveOwnerRepo(cwd);
	const { prNumber, threadId, commentId, body } = options;
	if (!prNumber || !threadId || !commentId || !body) {
		throw new Error("resolve-fixed requires --pr, --thread-id, --comment-id, and --body");
	}
	const posted = postThreadReply(owner, repo, prNumber, commentId, body, cwd);
	resolveThreadById(threadId, cwd);
	return {
		outcome: "resolved_fixed",
		resolved: true,
		replyCommentId: Number(posted?.id ?? 0),
	};
}

function rerequestBotsConditionally(prNumber, options = {}) {
	const worktree = options.worktree ?? process.cwd();
	const round = Number(options.round ?? 1);
	const snapshot = fetchPrSnapshot(prNumber, { ...options, worktree });
	const hasCompletedCodeRabbitReview = Boolean(
		snapshot.botReviewStatus.hasCompletedCodeRabbitReview,
	);
	if (round >= 2 && hasCompletedCodeRabbitReview) {
		return { triggered: false, reason: "round_cap_reached (2/2)" };
	}
	const sinceSha = options.sinceSha ?? snapshot.pr.lastReviewedSha;
	const logicChanged = hasLogicChangesSince(worktree, sinceSha, snapshot.pr.baseRefName);
	if (hasCompletedCodeRabbitReview && !logicChanged && !options.force) {
		return {
			triggered: false,
			reason: "cosmetic_or_non_logic_diff_only",
			sinceSha,
		};
	}
	const triggeredCodeRabbit = maybeTriggerSkippedCodeRabbit(prNumber, snapshot, {
		...options,
		worktree,
		round,
		forceRerequest: true,
	});
	return {
		triggered: triggeredCodeRabbit,
		reason: triggeredCodeRabbit ? "coderabbit_review_requested" : "bots_auto_triggered_by_push",
		sinceSha,
	};
}

const isMain =
	process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
	const [subcommand, ...rest] = process.argv.slice(2);
	const readFlag = (flag) => {
		const idx = rest.indexOf(flag);
		return idx !== -1 && rest[idx + 1] ? rest[idx + 1] : undefined;
	};

	const prRaw = readFlag("--pr");
	const worktree = readFlag("--worktree") ?? process.cwd();
	const acceptanceDir = readFlag("--dir");
	const round = Number(readFlag("--round") ?? 0);
	const contextLines = Number(readFlag("--context-lines") ?? 30);

	if (subcommand === "collect") {
		if (!prRaw) throw new Error("Missing --pr <number>");
		const waitBotsSec = Number(readFlag("--wait-bots-sec") ?? 0);
		let snapshot;
		if (waitBotsSec > 0) {
			const waited = await waitForChecksAndBots(Number(prRaw), {
				worktree,
				acceptanceDir,
				contextLines,
				round,
				timeoutSec: waitBotsSec,
				waitForCi: false,
				autoTriggerBots: !rest.includes("--no-trigger-bots"),
			});
			snapshot = waited.snapshot;
		} else {
			snapshot = fetchPrSnapshot(Number(prRaw), { worktree, acceptanceDir, contextLines });
			if (
				rest.includes("--trigger-bots") &&
				maybeTriggerSkippedCodeRabbit(Number(prRaw), snapshot, { worktree, round })
			) {
				snapshot = fetchPrSnapshot(Number(prRaw), { worktree, acceptanceDir, contextLines });
			}
		}
		process.stdout.write(`${JSON.stringify(snapshot, null, 2)}\n`);
		if (rest.includes("--require-clean") && !snapshot.acceptance.ok) {
			process.exitCode = 1;
		}
	} else if (subcommand === "wait") {
		if (!prRaw) throw new Error("Missing --pr <number>");
		const result = await waitForChecksAndBots(Number(prRaw), {
			worktree,
			acceptanceDir,
			contextLines,
			round,
			timeoutSec: Number(readFlag("--timeout-sec") ?? 150),
			pollSec: Number(readFlag("--poll-sec") ?? 10),
			graceSec: Number(readFlag("--grace-sec") ?? 20),
			autoTriggerBots: !rest.includes("--no-trigger-bots"),
		});
		process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
	} else if (subcommand === "decline-thread" || subcommand === "reply-and-resolve") {
		const res = await declineAndVerifyThread({
			prNumber: prRaw,
			threadId: readFlag("--thread-id"),
			commentId: readFlag("--comment-id"),
			body: readFlag("--body"),
			waitReplySec: Number(readFlag("--wait-reply-sec") ?? 75),
			worktree,
		});
		process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
	} else if (subcommand === "resolve-fixed") {
		const res = resolveFixedThread({
			prNumber: prRaw,
			threadId: readFlag("--thread-id"),
			commentId: readFlag("--comment-id"),
			body: readFlag("--body"),
			worktree,
		});
		process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
	} else if (subcommand === "rerequest-bots") {
		if (!prRaw) throw new Error("Missing --pr <number>");
		const res = rerequestBotsConditionally(Number(prRaw), {
			worktree,
			round,
			sinceSha: readFlag("--since-sha"),
			force: rest.includes("--force"),
		});
		process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
	} else {
		process.stderr.write(
			"Usage: pr-triage-collect.mjs <collect|wait|decline-thread|resolve-fixed|rerequest-bots> --pr <number> [...flags]\n",
		);
		process.exit(1);
	}
}
