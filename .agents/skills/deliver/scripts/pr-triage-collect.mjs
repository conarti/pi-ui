#!/usr/bin/env node
/**
 * Bot-agnostic GitHub PR state collector, bounded CI/review-bot waiter, and thread resolver
 * for `.pi/agents/pr-triage.md` (supports Appwrite Reviews, CodeRabbit, Copilot, and human reviews).
 *
 * Commands:
 *   node .agents/skills/deliver/scripts/pr-triage-collect.mjs collect --pr <number> [--dir <acceptance-dir>] [--worktree <path>]
 *   node .agents/skills/deliver/scripts/pr-triage-collect.mjs wait --pr <number> [--timeout-sec 150] [--poll-sec 10]
 *   node .agents/skills/deliver/scripts/pr-triage-collect.mjs reply-and-resolve --pr <number> --thread-id <PRRT_...> --comment-id <db_id> --body "..."
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyAcceptanceArtifacts } from "./verify-proof.mjs";

const BOT_NAME_RE = /appwrite|coderabbit|copilot|qodo|codium|greptile|bugbot|claude|cursor/i;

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
      commits(last: 1) {
        nodes {
          commit {
            oid
            statusCheckRollup {
              state
              contexts(first: 100) {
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
      comments(last: 30) {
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
			const isFailed =
				!isRunning &&
				conclusion !== null &&
				!["SUCCESS", "NEUTRAL", "SKIPPED"].includes(conclusion);
			const item = {
				name,
				kind: "CheckRun",
				status: isRunning ? "running" : isFailed ? "failed" : "success",
				rawStatus,
				conclusion,
				url: node.detailsUrl ?? null,
			};
			if (BOT_NAME_RE.test(name)) botChecks.push(item);
			else ciChecks.push(item);
		} else if (node.__typename === "StatusContext") {
			const name = node.context ?? "unknown";
			const rawState = String(node.state ?? "").toUpperCase();
			const isRunning = rawState === "PENDING" || rawState === "EXPECTED";
			const isFailed = rawState === "FAILURE" || rawState === "ERROR";
			const item = {
				name,
				kind: "StatusContext",
				status: isRunning ? "running" : isFailed ? "failed" : "success",
				rawStatus: rawState,
				conclusion: rawState,
				description: node.description ?? null,
				url: node.targetUrl ?? null,
			};
			if (BOT_NAME_RE.test(name)) botChecks.push(item);
			else ciChecks.push(item);
		}
	}

	const summarize = (items) => {
		if (items.length === 0) {
			return { status: "none", running: [], failed: [], passed: [] };
		}
		const failed = items.filter((i) => i.status === "failed");
		const running = items.filter((i) => i.status === "running");
		const passed = items.filter((i) => i.status === "success");
		const status = failed.length > 0 ? "failed" : running.length > 0 ? "running" : "success";
		return { status, running, failed, passed };
	};

	return {
		ci: summarize(ciChecks),
		botChecks: summarize(botChecks),
	};
}

export function normalizePullRequestPayload(prNode, options = {}) {
	const headOid = prNode.headRefOid;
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

	const botIssueComments = (prNode.comments?.nodes ?? [])
		.filter((c) => BOT_NAME_RE.test(c.author?.login ?? ""))
		.map((c) => ({
			databaseId: c.databaseId ?? null,
			author: c.author?.login ?? "unknown",
			createdAt: c.createdAt ?? null,
			mergeConfidenceGrade: parseMergeConfidenceGrade(c.body ?? ""),
			bodyPreview: String(c.body ?? "").trim().slice(0, 600),
		}));

	const allComments = prNode.comments?.nodes ?? [];
	const coderabbitSkippedAutoReview = allComments.some(
		(c) =>
			/coderabbit/i.test(c.author?.login ?? "") &&
			/skip review by coderabbit\.ai|fewer than 10 stars/i.test(c.body ?? ""),
	);
	const triggerMarker = headOid ? `<!-- pi-ui-coderabbit-trigger:${headOid} -->` : null;
	const coderabbitTriggerComment = triggerMarker
		? allComments.find((c) => String(c.body ?? "").includes(triggerMarker))
		: null;
	const coderabbitTriggerSentForHead = Boolean(coderabbitTriggerComment);
	const coderabbitTriggerAtMs = coderabbitTriggerComment?.createdAt
		? Date.parse(coderabbitTriggerComment.createdAt)
		: null;

	const botReviews = reviews.filter((r) => BOT_NAME_RE.test(r.author));
	const botReviewsOnHead = botReviews.filter((r) => r.onHeadCommit);
	const coderabbitReviewedHead =
		botReviewsOnHead.some((r) => /coderabbit/i.test(r.author)) ||
		botChecks.passed.some((c) => /coderabbit/i.test(c.name)) ||
		botChecks.failed.some((c) => /coderabbit/i.test(c.name));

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
			return {
				threadId: t.id,
				firstCommentId: comments[0]?.databaseId ?? null,
				path: t.path ?? null,
				line: t.line ?? t.originalLine ?? null,
				isOutdated: Boolean(t.isOutdated),
				author: comments[0]?.author ?? "unknown",
				comments,
			};
		});

	const acceptanceDir = inferAcceptanceDir(prNode.headRefName, options.acceptanceDir);
	const acceptance = verifyAcceptanceArtifacts({
		acceptanceDir,
		worktree: options.worktree ?? process.cwd(),
		baseRef: `origin/${prNode.baseRefName}`,
		prTitle: prNode.title,
		prBody: prNode.body ?? "",
		runStandardsCheck: options.runStandardsCheck !== false,
	});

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
		},
		ci: {
			status: ci.status,
			blockingFailedChecks: ci.failed,
			runningChecks: ci.running,
			passedCount: ci.passed.length,
		},
		botReviewStatus: {
			checkStatus: botChecks.status,
			coderabbitSkippedAutoReview,
			coderabbitReviewedHead,
			coderabbitTriggerSentForHead,
			coderabbitTriggerAtMs: Number.isFinite(coderabbitTriggerAtMs) ? coderabbitTriggerAtMs : null,
			runningBotChecks: botChecks.running,
			failedBotChecks: botChecks.failed,
			botReviewsOnHead,
			allBotReviews: botReviews.slice(-5),
			recentBotComments: botIssueComments.slice(-3),
		},
		unresolvedThreads,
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

function maybeTriggerSkippedCodeRabbit(prNumber, snapshot, options = {}) {
	if (options.autoTriggerBots === false) return false;
	const headOid = snapshot.pr.headRefOid;
	const bot = snapshot.botReviewStatus;
	if (
		!headOid ||
		!bot.coderabbitSkippedAutoReview ||
		bot.coderabbitReviewedHead ||
		bot.coderabbitTriggerSentForHead ||
		bot.runningBotChecks.some((c) => /coderabbit/i.test(c.name))
	) {
		return false;
	}
	const cwd = options.worktree ?? process.cwd();
	const body = `@coderabbitai review\n\n<!-- pi-ui-coderabbit-trigger:${headOid} -->`;
	execFileSync("gh", ["pr", "comment", String(Number(prNumber)), "--body", body], {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	return true;
}

async function waitForChecksAndBots(prNumber, options = {}) {
	const timeoutMs = Number(options.timeoutSec ?? 150) * 1000;
	const pollMs = Number(options.pollSec ?? 10) * 1000;
	const graceMs = Number(options.graceSec ?? 20) * 1000;
	const coderabbitWaitCapMs = Number(options.coderabbitWaitSec ?? 120) * 1000;
	const startedAt = Date.now();
	const deadline = startedAt + timeoutMs;
	let localTriggerAtMs = null;

	while (true) {
		let snapshot = fetchPrSnapshot(prNumber, options);
		if (maybeTriggerSkippedCodeRabbit(prNumber, snapshot, options)) {
			localTriggerAtMs = Date.now();
			snapshot = fetchPrSnapshot(prNumber, options);
		}
		if (snapshot.ci.status === "failed") {
			return { status: "ci_failed", snapshot };
		}
		const now = Date.now();
		const inGracePeriod = now - startedAt < graceMs;
		const waitingForRegistration =
			inGracePeriod &&
			(snapshot.ci.status === "none" || snapshot.botReviewStatus.checkStatus === "none");
		const triggerOriginMs =
			localTriggerAtMs ?? snapshot.botReviewStatus.coderabbitTriggerAtMs ?? null;
		const waitingForTriggeredCodeRabbit =
			triggerOriginMs !== null &&
			!snapshot.botReviewStatus.coderabbitReviewedHead &&
			now - triggerOriginMs < coderabbitWaitCapMs;
		const ciDone = snapshot.ci.status === "success" || snapshot.ci.status === "none";
		const botsDone =
			snapshot.botReviewStatus.checkStatus !== "running" && !waitingForTriggeredCodeRabbit;
		if (!waitingForRegistration && ciDone && botsDone) {
			return { status: "settled", snapshot };
		}
		if (now + pollMs > deadline) {
			return { status: "still_running", snapshot };
		}
		await new Promise((r) => setTimeout(r, pollMs));
	}
}

function replyAndResolveThread(options) {
	const cwd = options.worktree ?? process.cwd();
	const { owner, repo } = resolveOwnerRepo(cwd);
	const { prNumber, threadId, commentId, body } = options;
	if (!prNumber || !threadId || !commentId || !body) {
		throw new Error("reply-and-resolve requires --pr, --thread-id, --comment-id, and --body");
	}

	execFileSync(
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

	if (subcommand === "collect") {
		if (!prRaw) throw new Error("Missing --pr <number>");
		let snapshot = fetchPrSnapshot(Number(prRaw), { worktree, acceptanceDir });
		if (rest.includes("--trigger-bots") && maybeTriggerSkippedCodeRabbit(Number(prRaw), snapshot, { worktree })) {
			snapshot = fetchPrSnapshot(Number(prRaw), { worktree, acceptanceDir });
		}
		process.stdout.write(`${JSON.stringify(snapshot, null, 2)}\n`);
	} else if (subcommand === "wait") {
		if (!prRaw) throw new Error("Missing --pr <number>");
		const result = await waitForChecksAndBots(Number(prRaw), {
			worktree,
			acceptanceDir,
			timeoutSec: Number(readFlag("--timeout-sec") ?? 150),
			pollSec: Number(readFlag("--poll-sec") ?? 10),
			graceSec: Number(readFlag("--grace-sec") ?? 20),
			autoTriggerBots: !rest.includes("--no-trigger-bots"),
		});
		process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
	} else if (subcommand === "reply-and-resolve") {
		const res = replyAndResolveThread({
			prNumber: prRaw,
			threadId: readFlag("--thread-id"),
			commentId: readFlag("--comment-id"),
			body: readFlag("--body"),
			worktree,
		});
		process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
	} else {
		process.stderr.write(
			"Usage: pr-triage-collect.mjs <collect|wait|reply-and-resolve> --pr <number> [...flags]\n",
		);
		process.exit(1);
	}
}
