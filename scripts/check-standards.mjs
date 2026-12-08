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
	const readArgValue = (flag) => {
		const idx = args.indexOf(flag);
		return idx !== -1 && args[idx + 1] ? args[idx + 1] : undefined;
	};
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
	if (errors.length > 0) {
		for (const err of errors) console.error(`[check-standards] ${err}`);
		process.exit(1);
	}
	process.exit(0);
}
