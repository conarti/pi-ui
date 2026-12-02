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
 * Проверяет, содержит ли диапазон коммитов `baseRef..headRef` хотя бы один `fix`-коммит.
 */
export function hasBugfixCommitsInRange(rootDir = ROOT_DIR, baseRef = "HEAD~1", headRef = "HEAD") {
	const subjects = execFileSync("git", ["log", "--format=%s", `${baseRef}..${headRef}`], {
		cwd: rootDir,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	return subjects
		.split(/\r?\n/)
		.filter(Boolean)
		.some((subject) => isBugfixCommitSubject(subject));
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
 * Проверяет инварианты окружения хоста Pi и манифеста пакета (ADR-0001, ADR-0006),
 * которые не относятся к AST/графу кода: отсутствие локальных копий `@earendil-works/*`
 * в `node_modules`, версию глобального `pi`, `peerDependencies: "*"`, `pi.skills` и удаление старых фейков.
 */
export function checkRepositoryStandards(rootDir = ROOT_DIR) {
	const errors = [];

	if (resolve(rootDir) === ROOT_DIR) {
		const installedHostVersion = readHostPiVersion();
		if (compareSemver(installedHostVersion, EXPECTED_PI_HOST_VERSION) < 0) {
			errors.push(
				`Host @earendil-works/pi-coding-agent (${installedHostVersion}) is older than CI target ${EXPECTED_PI_HOST_VERSION}; upgrade global pi for CI parity`,
			);
		}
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
		if (isBugfixCommitSubject(prTitle) || hasBugfixCommitsInRange(ROOT_DIR, bugfixPrBase, "HEAD")) {
			errors.push(
				...checkBugfixTestLock(ROOT_DIR, {
					baseRef: bugfixPrBase,
					headRef: "HEAD",
					allowTestEdits,
					allowHarnessEdits,
				}),
			);
		}
	}
	if (errors.length > 0) {
		for (const err of errors) console.error(`[check-standards] ${err}`);
		process.exit(1);
	}
	process.exit(0);
}
