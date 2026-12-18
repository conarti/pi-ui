import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	compareSemver,
	EXPECTED_PI_HOST_VERSION,
	HOST_PEER_PACKAGES,
	readHostPiVersion,
} from "./resolve-host-pi.mjs";

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const DELETED_FAKE_HARNESS_FILES = [
	"tests/harness/fake-tui.ts",
	"tests/harness/fake-theme.ts",
	"tests/harness/extension-harness.ts",
];

const UI_COMPONENT_FILENAME_RE = /(?:^|\/)[^/]*(?:popup|modal|card|overlay|view)\.ts$/u;
const PROCESS_EDGE_ALLOWLIST_KEYS = ["fsOnly", "childProcessOnly", "fsAndChildProcess"];
const ALL_ALLOWLIST_KEYS = [...PROCESS_EDGE_ALLOWLIST_KEYS, "globalThis"];

/**
 * Validates that every path referenced by `baselines/complexity-ratchet.json` and
 * `baselines/oxlint-allowlists.json` exists on disk, and blocks UI component filenames
 * from being added to filesystem or subprocess allowlists (ADR-0008).
 */
export function checkBaselineAndAllowlistInvariants(rootDir = ROOT_DIR) {
	const errors = [];

	const ratchetPath = join(rootDir, "baselines", "complexity-ratchet.json");
	if (existsSync(ratchetPath)) {
		const ratchet = JSON.parse(readFileSync(ratchetPath, "utf8"));
		for (const relPath of Object.keys(ratchet)) {
			if (!existsSync(join(rootDir, relPath))) {
				errors.push(
					`baselines/complexity-ratchet.json: stale entry "${relPath}" does not exist on disk`,
				);
			}
		}
	}

	const allowlistsPath = join(rootDir, "baselines", "oxlint-allowlists.json");
	if (existsSync(allowlistsPath)) {
		const allowlists = JSON.parse(readFileSync(allowlistsPath, "utf8"));
		for (const bucket of ALL_ALLOWLIST_KEYS) {
			const paths = Array.isArray(allowlists[bucket]) ? allowlists[bucket] : [];
			for (const relPath of paths) {
				if (!existsSync(join(rootDir, relPath))) {
					errors.push(
						`baselines/oxlint-allowlists.json (${bucket}): stale entry "${relPath}" does not exist on disk`,
					);
				}
				if (
					PROCESS_EDGE_ALLOWLIST_KEYS.includes(bucket) &&
					UI_COMPONENT_FILENAME_RE.test(relPath)
				) {
					errors.push(
						`baselines/oxlint-allowlists.json (${bucket}): UI module "${relPath}" must not import node:fs or child_process; move I/O to a non-UI loader/edge module (ADR-0008)`,
					);
				}
			}
		}
	}

	return errors;
}

/**
 * Разбирает вывод `git diff --unified=0 -- tests` в режиме багфикса (ADR-0009):
 * разрешает только чистое добавление новых регрессионных тестов и блокирует изменение/удаление
 * существующих строк в `tests/`, а также любые правки `tests/harness/` без явного разрешения.
 */
export function parseBugfixTestDiffViolations(diffOutput, options = {}) {
	const { allowTestEdits = false, allowHarnessEdits = false } = options;
	const errors = [];
	let oldFile = null;
	let newFile = null;
	let activeHunk = null;

	const isExactLineSubsequence = (needles, haystack) => {
		let idx = 0;
		for (const item of haystack) {
			if (idx < needles.length && item === needles[idx]) {
				idx += 1;
			}
		}
		return idx === needles.length;
	};

	const flushHunk = () => {
		if (!activeHunk) return;
		const { target, oldLine, removedLines, addedLines } = activeHunk;
		activeHunk = null;
		if (
			removedLines.length > 0 &&
			!allowTestEdits &&
			!isExactLineSubsequence(removedLines, addedLines)
		) {
			errors.push(
				`${target}:${oldLine}: do not modify or delete existing test lines (${removedLines.length} line(s) altered) during a bugfix; add a new regression test instead, or pass --allow-test-edits / ALLOW_TEST_EDITS=1 with user approval (ADR-0009)`,
			);
		}
	};

	for (const line of diffOutput.split(/\r?\n/)) {
		if (line.startsWith("diff --git ")) {
			flushHunk();
			oldFile = null;
			newFile = null;
			continue;
		}
		if (line.startsWith("--- ")) {
			flushHunk();
			const raw = line.slice(4).trim();
			oldFile = raw === "/dev/null" ? null : raw.replace(/^a\//, "");
			continue;
		}
		if (line.startsWith("+++ ")) {
			flushHunk();
			const raw = line.slice(4).trim();
			newFile = raw === "/dev/null" ? null : raw.replace(/^b\//, "");
			const target = newFile ?? oldFile;
			if (target && target.startsWith("tests/harness/") && !allowHarnessEdits) {
				errors.push(
					`${target}: do not modify shared test harness during a bugfix without explicit user approval (--allow-harness-edits or ALLOW_HARNESS_EDITS=1, ADR-0009)`,
				);
			}
			if (oldFile && !newFile && !allowTestEdits) {
				errors.push(
					`${oldFile}: do not delete existing test file during a bugfix (--allow-test-edits or ALLOW_TEST_EDITS=1 required, ADR-0009)`,
				);
			}
			continue;
		}
		if (line.startsWith("rename from ") && !allowTestEdits) {
			flushHunk();
			const renamedFrom = line.slice("rename from ".length).trim();
			errors.push(
				`${renamedFrom}: do not rename existing test file during a bugfix (--allow-test-edits or ALLOW_TEST_EDITS=1 required, ADR-0009)`,
			);
			continue;
		}
		const hunkMatch = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
		if (hunkMatch) {
			flushHunk();
			const target = newFile ?? oldFile;
			if (target && !target.startsWith("tests/harness/")) {
				activeHunk = {
					target,
					oldLine: Number(hunkMatch[1]),
					removedLines: [],
					addedLines: [],
				};
			}
			continue;
		}
		if (activeHunk) {
			if (line.startsWith("-")) {
				activeHunk.removedLines.push(line.slice(1));
			} else if (line.startsWith("+")) {
				activeHunk.addedLines.push(line.slice(1));
			}
		}
	}

	flushHunk();
	return errors;
}

/**
 * Определяет по тексту коммита или заголовку PR (Conventional Commits),
 * относится ли изменение к багфиксу (`fix:`, `fix(scope):`, `fix!:`).
 */
export function isBugfixCommitSubject(message) {
	if (typeof message !== "string") return false;
	for (const rawLine of message.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line || line.startsWith("#")) continue;
		return /^fix(?:\([^)]+\))?!?:/.test(line);
	}
	return false;
}

/**
 * Возвращает SHA `fix`-коммитов (без merge-коммитов) в диапазоне `baseRef..headRef`.
 */
function listBugfixCommitsInRange(rootDir = ROOT_DIR, baseRef = "HEAD~1", headRef = "HEAD") {
	const raw = execFileSync(
		"git",
		["log", "--no-merges", "--format=%H%x09%s", `${baseRef}..${headRef}`],
		{
			cwd: rootDir,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		},
	);
	const commits = [];
	for (const line of raw.split(/\r?\n/)) {
		if (!line) continue;
		const tabIdx = line.indexOf("\t");
		if (tabIdx === -1) continue;
		const sha = line.slice(0, tabIdx);
		const subject = line.slice(tabIdx + 1);
		if (isBugfixCommitSubject(subject)) {
			commits.push(sha);
		}
	}
	return commits;
}

/**
 * Проверяет, содержит ли диапазон коммитов `baseRef..headRef` хотя бы один `fix`-коммит.
 */
export function hasBugfixCommitsInRange(rootDir = ROOT_DIR, baseRef = "HEAD~1", headRef = "HEAD") {
	return listBugfixCommitsInRange(rootDir, baseRef, headRef).length > 0;
}

/**
 * Проверяет PR-диапазон `baseRef...headRef` (ADR-0009):
 * если сам PR озаглавлен как багфикс (`fix:`), блокируются правки тестов и `tests/harness/`
 * по всему PR-диффу; для feature/refactor PR проверяется отдельно каждый `fix`-коммит в ветке,
 * чтобы легитимные правки тестов из ранних `feat`-коммитов не давали ложных срабатываний.
 */
export function checkBugfixPrTestLock(rootDir = ROOT_DIR, options = {}) {
	const baseRef = options.baseRef ?? "origin/main";
	const headRef = options.headRef ?? "HEAD";
	const prTitle = options.prTitle ?? "";
	const allowTestEdits = options.allowTestEdits ?? process.env.ALLOW_TEST_EDITS === "1";
	const allowHarnessEdits = options.allowHarnessEdits ?? process.env.ALLOW_HARNESS_EDITS === "1";

	if (isBugfixCommitSubject(prTitle)) {
		return checkBugfixTestLock(rootDir, {
			baseRef,
			headRef,
			allowTestEdits,
			allowHarnessEdits,
		});
	}

	const bugfixCommits = listBugfixCommitsInRange(rootDir, baseRef, headRef);
	if (bugfixCommits.length === 0) return [];

	const errors = [];
	for (const sha of bugfixCommits) {
		const diffOutput = execFileSync(
			"git",
			[
				"diff-tree",
				"--no-commit-id",
				"-p",
				"--root",
				"--histogram",
				"--unified=0",
				"--no-color",
				sha,
				"--",
				"tests",
			],
			{ cwd: rootDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
		);
		const violations = parseBugfixTestDiffViolations(diffOutput, {
			allowTestEdits,
			allowHarnessEdits,
		});
		for (const violation of violations) {
			errors.push(`[${sha.slice(0, 7)}] ${violation}`);
		}
	}
	return errors;
}

/**
 * Проверяет неизменность существующих тестов и `tests/harness/` относительно `baseRef` (по умолчанию `HEAD`),
 * в staged-индексе (`cached: true`) или в диапазоне PR (`baseRef...headRef`) при исправлении бага (ADR-0009).
 */
export function checkBugfixTestLock(rootDir = ROOT_DIR, options = {}) {
	const baseRef = options.baseRef ?? "HEAD";
	const headRef = options.headRef;
	const cached = options.cached ?? false;
	const allowTestEdits = options.allowTestEdits ?? process.env.ALLOW_TEST_EDITS === "1";
	const allowHarnessEdits = options.allowHarnessEdits ?? process.env.ALLOW_HARNESS_EDITS === "1";
	const freezeUnstagedTests = options.freezeUnstagedTests ?? false;

	const errors = [];
	const diffArgs = cached
		? ["diff", "--cached", "--histogram", "--unified=0", "--no-color", "--", "tests"]
		: headRef
			? ["diff", "--histogram", "--unified=0", "--no-color", `${baseRef}...${headRef}`, "--", "tests"]
			: ["diff", "--histogram", "--unified=0", "--no-color", baseRef, "--", "tests"];
	const diffOutput = execFileSync("git", diffArgs, {
		cwd: rootDir,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	errors.push(
		...parseBugfixTestDiffViolations(diffOutput, { allowTestEdits, allowHarnessEdits }),
	);

	if (!allowHarnessEdits && !cached && !headRef) {
		const untrackedHarness = execFileSync(
			"git",
			["ls-files", "--others", "--exclude-standard", "--", "tests/harness"],
			{ cwd: rootDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
		)
			.split(/\r?\n/)
			.map((s) => s.trim())
			.filter(Boolean);
		for (const relPath of untrackedHarness) {
			errors.push(
				`${relPath}: do not add files to tests/harness/ during a bugfix without explicit user approval (--allow-harness-edits or ALLOW_HARNESS_EDITS=1, ADR-0009)`,
			);
		}
	}

	if (freezeUnstagedTests) {
		const unstagedTests = execFileSync(
			"git",
			["diff", "--name-only", "--", "tests"],
			{ cwd: rootDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
		)
			.split(/\r?\n/)
			.map((s) => s.trim())
			.filter(Boolean);
		for (const relPath of unstagedTests) {
			errors.push(
				`${relPath}: unstaged edits in tests/ detected while --freeze-unstaged-tests is active; stage the red test first and modify only src/ during the fix step`,
			);
		}
	}

	return errors;
}

const REVIEW_BOT_CHECK_RE = /appwrite|coderabbit|copilot|qodo|codium|greptile|bugbot|claude|cursor/i;
const MAX_REVIEW_THREAD_PAGES = 5;

const REVIEW_THREADS_PAGE_QUERY = `
query($owner: String!, $repo: String!, $pr: Int!, $after: String!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $pr) {
      reviewThreads(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { isResolved }
      }
    }
  }
}`;

export function selectBestPullRequestNode(nodes, headSha = "") {
	if (!Array.isArray(nodes) || nodes.length === 0) return null;
	const normalizedSha = String(headSha ?? "").trim();
	if (normalizedSha) {
		const openExact = nodes.find(
			(n) => String(n?.state ?? "").toUpperCase() === "OPEN" && n?.headRefOid === normalizedSha,
		);
		if (openExact) return openExact;
		const mergedExact = nodes.find(
			(n) => String(n?.state ?? "").toUpperCase() === "MERGED" && n?.headRefOid === normalizedSha,
		);
		if (mergedExact) return mergedExact;
	}
	const firstOpen = nodes.find((n) => String(n?.state ?? "").toUpperCase() === "OPEN");
	if (firstOpen) return firstOpen;
	return nodes[0] ?? null;
}

export function readCliFlagValue(args, flag) {
	const idx = args.indexOf(flag);
	if (idx === -1) return undefined;
	const next = args[idx + 1];
	if (!next || next.startsWith("-")) return undefined;
	return next;
}

function fetchBranchPullRequestSnapshot(rootDir, branch, targetBranch, headSha = "") {
	const repoRaw = execFileSync("gh", ["repo", "view", "--json", "nameWithOwner"], {
		cwd: rootDir,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	const { nameWithOwner } = JSON.parse(repoRaw);
	const [owner, repo] = String(nameWithOwner).split("/");
	const query = `
query($owner: String!, $repo: String!, $headRefName: String!, $baseRefName: String!) {
  repository(owner: $owner, name: $repo) {
    pullRequests(
      headRefName: $headRefName,
      baseRefName: $baseRefName,
      states: [OPEN, MERGED],
      orderBy: { field: UPDATED_AT, direction: DESC },
      first: 20
    ) {
      nodes {
        number
        state
        isDraft
        headRefOid
        commits(last: 1) {
          nodes {
            commit {
              statusCheckRollup {
                contexts(first: 100) {
                  pageInfo { hasNextPage endCursor }
                  nodes {
                    __typename
                    ... on CheckRun { name status conclusion }
                    ... on StatusContext { context state description }
                  }
                }
              }
            }
          }
        }
        reviewThreads(first: 100) {
          pageInfo { hasNextPage endCursor }
          nodes { isResolved }
        }
        reviews(last: 40) {
          nodes {
            state
            body
            author { login }
          }
        }
      }
    }
  }
}`;
	const raw = execFileSync(
		"gh",
		[
			"api",
			"graphql",
			"-f",
			`query=${query}`,
			"-f",
			`owner=${owner}`,
			"-f",
			`repo=${repo}`,
			"-f",
			`headRefName=${branch}`,
			"-f",
			`baseRefName=${targetBranch}`,
		],
		{ cwd: rootDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
	);
	const nodes = JSON.parse(raw)?.data?.repository?.pullRequests?.nodes ?? [];
	const node = selectBestPullRequestNode(nodes, headSha);
	if (!node) return null;

	const contextsConn = node.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts;
	const contexts = contextsConn?.nodes ?? [];
	const hasMoreChecks = Boolean(contextsConn?.pageInfo?.hasNextPage);
	const checks = [];
	for (const ctx of contexts) {
		if (!ctx || typeof ctx !== "object") continue;
		if (ctx.__typename === "CheckRun") {
			const name = ctx.name ?? "unknown";
			const rawStatus = String(ctx.status ?? "").toUpperCase();
			const conclusion = ctx.conclusion ? String(ctx.conclusion).toUpperCase() : null;
			const isRunning = rawStatus !== "COMPLETED";
			const isSkipped = !isRunning && conclusion === "SKIPPED";
			const isFailed =
				!isRunning &&
				!isSkipped &&
				conclusion !== null &&
				!["SUCCESS", "NEUTRAL"].includes(conclusion);
			const isSuccess = !isRunning && conclusion === "SUCCESS";
			checks.push({
				name,
				isRunning,
				isFailed,
				isSuccess,
				isSkipped,
				isBot: REVIEW_BOT_CHECK_RE.test(name),
			});
		} else if (ctx.__typename === "StatusContext") {
			const name = ctx.context ?? "unknown";
			const rawState = String(ctx.state ?? "").toUpperCase();
			const desc = String(ctx.description ?? "");
			const isRunning = rawState === "PENDING" || rawState === "EXPECTED";
			const isSkipped = !isRunning && /review skipped/i.test(desc);
			const isFailed = !isRunning && !isSkipped && (rawState === "FAILURE" || rawState === "ERROR");
			const isSuccess = !isRunning && !isSkipped && rawState === "SUCCESS";
			checks.push({
				name,
				isRunning,
				isFailed,
				isSuccess,
				isSkipped,
				isBot: REVIEW_BOT_CHECK_RE.test(name),
			});
		}
	}

	let unresolvedThreadCount = (node.reviewThreads?.nodes ?? []).filter(
		(t) => !t.isResolved,
	).length;
	let hasMoreReviewThreads = Boolean(node.reviewThreads?.pageInfo?.hasNextPage);
	let threadsCursor = node.reviewThreads?.pageInfo?.endCursor ?? null;
	let extraPages = 0;

	while (hasMoreReviewThreads && threadsCursor && extraPages < MAX_REVIEW_THREAD_PAGES) {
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
				`pr=${node.number}`,
				"-f",
				`after=${threadsCursor}`,
			],
			{ cwd: rootDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
		);
		const conn = JSON.parse(pageRaw)?.data?.repository?.pullRequest?.reviewThreads;
		unresolvedThreadCount += (conn?.nodes ?? []).filter((t) => !t.isResolved).length;
		hasMoreReviewThreads = Boolean(conn?.pageInfo?.hasNextPage);
		threadsCursor = conn?.pageInfo?.endCursor ?? null;
	}

	const hasSubstantiveBotReview = (node.reviews?.nodes ?? []).some((r) => {
		const author = r?.author?.login ?? "";
		if (!REVIEW_BOT_CHECK_RE.test(author)) return false;
		const state = String(r?.state ?? "").toUpperCase();
		return (
			state === "APPROVED" ||
			state === "CHANGES_REQUESTED" ||
			String(r?.body ?? "").trim().length > 0
		);
	});

	return {
		number: node.number,
		state: node.state,
		isDraft: Boolean(node.isDraft),
		headRefOid: node.headRefOid ?? "",
		checks,
		unresolvedThreadCount,
		hasSubstantiveBotReview,
		hasMoreChecks,
		hasMoreReviewThreads,
	};
}

/**
 * Blocks local `wt merge` until the worktree branch has an open (or already merged)
 * GitHub PR at local `HEAD` with completed CI & review-bot check runs, green CI,
 * and zero unresolved review threads (`ALLOW_DIRECT_MERGE=1` bypasses on explicit user request).
 */
export function checkReviewedPullRequestGate(rootDir = ROOT_DIR, options = {}) {
	const allowDirectMerge = options.allowDirectMerge ?? process.env.ALLOW_DIRECT_MERGE === "1";
	if (allowDirectMerge) return [];

	const targetBranch = String(options.targetBranch ?? "main").replace(/^origin\//, "");
	const branch =
		options.branch ??
		execFileSync("git", ["symbolic-ref", "--quiet", "--short", "HEAD"], {
			cwd: rootDir,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();
	if (!branch || branch === targetBranch) return [];

	const headSha =
		options.headSha ??
		execFileSync("git", ["rev-parse", "HEAD"], {
			cwd: rootDir,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();

	let pr;
	try {
		pr =
			options.pullRequest !== undefined
				? options.pullRequest
				: fetchBranchPullRequestSnapshot(rootDir, branch, targetBranch, headSha);
	} catch (err) {
		const msg = err?.stderr ? String(err.stderr).trim() : String(err?.message ?? err);
		return [
			`Unable to verify GitHub PR review state for branch "${branch}" (${msg}); ensure gh is authenticated or set ALLOW_DIRECT_MERGE=1 when explicitly requested by the user`,
		];
	}

	if (!pr) {
		return [
			`Direct merge blocked: branch "${branch}" has no GitHub PR targeting "${targetBranch}". Push the branch, open a PR with /tmp/pi-ui-acceptance-<slug>/proof.md, and run subagent "pr-triage" before merging (or set ALLOW_DIRECT_MERGE=1 when explicitly requested by the user)`,
		];
	}

	if (String(pr.state).toUpperCase() === "MERGED") {
		if (!pr.headRefOid || (headSha && pr.headRefOid !== headSha)) {
			const prShaLabel = pr.headRefOid ? pr.headRefOid.slice(0, 7) : "unknown";
			const localShaLabel = headSha ? headSha.slice(0, 7) : "unknown";
			return [
				`Local HEAD (${localShaLabel}) has unreviewed commits beyond merged PR #${pr.number} (${prShaLabel}); open a new PR and run subagent "pr-triage" before merging`,
			];
		}
	}

	const errors = [];
	if (pr.isDraft) {
		errors.push(
			`PR #${pr.number} is still a Draft; mark it ready ("gh pr ready ${pr.number}") and complete external bot review + subagent "pr-triage" before merging`,
		);
	}
	if (pr.headRefOid && headSha && pr.headRefOid !== headSha) {
		errors.push(
			`PR #${pr.number} HEAD (${pr.headRefOid.slice(0, 7)}) differs from local HEAD (${headSha.slice(0, 7)}); push the latest commits and re-run subagent "pr-triage", then land reviewed branches with "wt merge --no-commit --no-rebase --yes" (if "${targetBranch}" advanced, rebase, push, and re-run "pr-triage" first)`,
		);
	}

	if (pr.hasMoreChecks) {
		errors.push(
			`PR #${pr.number} has truncated status checks (>100 checks); cannot verify all CI and review-bot checks safely`,
		);
	}
	if (pr.hasMoreReviewThreads) {
		errors.push(
			`PR #${pr.number} has truncated review threads (more pages remain); cannot verify all review threads are resolved`,
		);
	}

	const isBotCheck = (c) => c.isBot ?? REVIEW_BOT_CHECK_RE.test(c.name);
	const checks = pr.checks ?? [];
	const ciChecks = checks.filter((c) => !isBotCheck(c));
	const botChecks = checks.filter((c) => isBotCheck(c) && !c.isSkipped);
	const requireBotCheck = options.requireBotCheck !== false;
	const requiredCiCheck = options.requiredCiCheck ?? "check";

	if (ciChecks.length === 0) {
		errors.push(
			`PR #${pr.number} has no registered GitHub Actions CI checks yet; wait for CI check registration and run subagent "pr-triage" before merging`,
		);
	} else if (requiredCiCheck) {
		const requiredEntries = ciChecks.filter((c) => c.name === requiredCiCheck);
		if (requiredEntries.length === 0) {
			errors.push(
				`PR #${pr.number} is missing required CI check "${requiredCiCheck}"; wait for CI registration and run subagent "pr-triage" before merging`,
			);
		} else if (
			requiredEntries.every((c) => !c.isRunning) &&
			!requiredEntries.some((c) => c.isSuccess ?? (!c.isRunning && !c.isFailed && !c.isSkipped))
		) {
			errors.push(
				`PR #${pr.number} required CI check "${requiredCiCheck}" did not complete with SUCCESS; fix via worker and re-run subagent "pr-triage" before merging`,
			);
		}
	}
	if (requireBotCheck && botChecks.length === 0 && !pr.hasSubstantiveBotReview) {
		errors.push(
			`PR #${pr.number} has no registered review-bot checks or substantive bot reviews yet; wait for review-bot completion and run subagent "pr-triage" before merging`,
		);
	}

	const runningChecks = checks.filter((c) => c.isRunning).map((c) => c.name);
	if (runningChecks.length > 0) {
		errors.push(
			`PR #${pr.number} still has running CI or review-bot check(s) (${runningChecks.join(", ")}); wait and complete subagent "pr-triage" before merging`,
		);
	}

	const failedCiChecks = ciChecks
		.filter((c) => !c.isRunning && c.isFailed)
		.map((c) => c.name);
	if (failedCiChecks.length > 0) {
		errors.push(
			`PR #${pr.number} has failing CI check(s) (${failedCiChecks.join(", ")}); fix via worker and re-run subagent "pr-triage" before merging`,
		);
	}

	const unresolved = Number(pr.unresolvedThreadCount ?? 0);
	if (unresolved > 0) {
		errors.push(
			`PR #${pr.number} has ${unresolved} unresolved review thread(s); run subagent "pr-triage" to fix or resolve them before merging`,
		);
	}

	return errors;
}

/**
 * Verifies exact semver parity between the installed global Pi host and CI's
 * pinned `EXPECTED_PI_HOST_VERSION` so local runs never silently depend on
 * newer host APIs that fail in CI. Set `ALLOW_HOST_VERSION_DRIFT=1` to bypass
 * newer-host errors temporarily.
 */
export function checkHostPiVersionParity(options = {}) {
	const installedVersion = options.installedVersion ?? readHostPiVersion();
	const expectedVersion = options.expectedVersion ?? EXPECTED_PI_HOST_VERSION;
	const allowDrift = options.allowDrift ?? process.env.ALLOW_HOST_VERSION_DRIFT === "1";
	const cmp = compareSemver(installedVersion, expectedVersion);
	if (cmp < 0) {
		return [
			`Host @earendil-works/pi-coding-agent (${installedVersion}) is older than CI target ${expectedVersion}; upgrade global pi for CI parity`,
		];
	}
	if (cmp > 0 && !allowDrift) {
		return [
			`Host @earendil-works/pi-coding-agent (${installedVersion}) is newer than CI target ${expectedVersion}; bump EXPECTED_PI_HOST_VERSION in scripts/resolve-host-pi.mjs (or set ALLOW_HOST_VERSION_DRIFT=1) to prevent local/CI API drift`,
		];
	}
	return [];
}

/**
 * Проверяет инварианты окружения хоста Pi и манифеста пакета (ADR-0001, ADR-0006),
 * которые не относятся к AST/графу кода: отсутствие локальных копий `@earendil-works/*`
 * в `node_modules`, версию глобального `pi`, `peerDependencies: "*"`, `pi.skills` и удаление старых фейков.
 */
export function checkRepositoryStandards(rootDir = ROOT_DIR) {
	const errors = [];

	if (resolve(rootDir) === ROOT_DIR) {
		errors.push(...checkHostPiVersionParity());
	}

	if (existsSync(join(rootDir, "node_modules", "@earendil-works"))) {
		errors.push("node_modules/@earendil-works must not exist (host-provided peer invariant)");
	}
	if (existsSync(join(rootDir, "node_modules", "typebox"))) {
		errors.push("node_modules/typebox must not exist (host-provided peer invariant)");
	}

	const pkgJson = JSON.parse(readFileSync(join(rootDir, "package.json"), "utf8"));
	for (const peer of HOST_PEER_PACKAGES) {
		if (pkgJson.peerDependencies?.[peer] !== "*") {
			errors.push(`package.json must declare ${peer} in peerDependencies as "*"`);
		}
		if (pkgJson.dependencies?.[peer] || pkgJson.devDependencies?.[peer]) {
			errors.push(`package.json must not declare ${peer} in dependencies or devDependencies`);
		}
	}
	if (pkgJson.pi?.skills !== undefined) {
		errors.push("package.json must keep pi.skills unset for repository-local skill isolation");
	}

	for (const bannedRel of DELETED_FAKE_HARNESS_FILES) {
		if (existsSync(join(rootDir, bannedRel))) {
			errors.push(`${bannedRel}: legacy fake-host harness file must remain deleted (ADR-0006)`);
		}
	}

	errors.push(...checkBaselineAndAllowlistInvariants(rootDir));

	return errors;
}

const isMain =
	process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
	const args = process.argv.slice(2);
	const readArgValue = (flag) => readCliFlagValue(args, flag);
	const allowTestEdits = args.includes("--allow-test-edits") || process.env.ALLOW_TEST_EDITS === "1";
	const allowHarnessEdits =
		args.includes("--allow-harness-edits") || process.env.ALLOW_HARNESS_EDITS === "1";

	const errors = checkRepositoryStandards(ROOT_DIR);
	if (args.includes("--bugfix")) {
		const baseRef = readArgValue("--base") ?? "HEAD";
		const headRef = readArgValue("--head");
		errors.push(
			...checkBugfixTestLock(ROOT_DIR, {
				baseRef,
				headRef,
				cached: args.includes("--cached"),
				allowTestEdits,
				allowHarnessEdits,
				freezeUnstagedTests: args.includes("--freeze-unstaged-tests"),
			}),
		);
	}
	const commitMsgFile = readArgValue("--commit-msg-file");
	if (commitMsgFile) {
		const commitMsg = readFileSync(commitMsgFile, "utf8");
		if (isBugfixCommitSubject(commitMsg)) {
			errors.push(
				...checkBugfixTestLock(ROOT_DIR, {
					cached: true,
					allowTestEdits,
					allowHarnessEdits,
				}),
			);
		}
	}
	const bugfixPrBase = readArgValue("--bugfix-pr");
	if (bugfixPrBase) {
		const prTitle = readArgValue("--pr-title") ?? process.env.PR_TITLE ?? "";
		errors.push(
			...checkBugfixPrTestLock(ROOT_DIR, {
				baseRef: bugfixPrBase,
				headRef: "HEAD",
				prTitle,
				allowTestEdits,
				allowHarnessEdits,
			}),
		);
	}
	const reviewedPrTarget = readArgValue("--require-reviewed-pr");
	if (reviewedPrTarget || args.includes("--require-reviewed-pr")) {
		errors.push(
			...checkReviewedPullRequestGate(ROOT_DIR, {
				targetBranch: reviewedPrTarget ?? "main",
				allowDirectMerge:
					args.includes("--allow-direct-merge") || process.env.ALLOW_DIRECT_MERGE === "1",
			}),
		);
	}
	if (errors.length > 0) {
		for (const err of errors) console.error(`[check-standards] ${err}`);
		process.exit(1);
	}
	process.exit(0);
}
