import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { formatNewCloneDiagnostics } from "../scripts/check-duplication.mjs";
import {
	checkBaselineAndAllowlistInvariants,
	checkBugfixPrTestLock,
	checkBugfixTestLock,
	checkHostPiVersionParity,
	checkRepositoryStandards,
	checkReviewedPullRequestGate,
	hasBugfixCommitsInRange,
	isBugfixCommitSubject,
	parseBugfixTestDiffViolations,
} from "../scripts/check-standards.mjs";

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OXLINT_BIN = join(
	ROOT_DIR,
	"node_modules",
	".bin",
	process.platform === "win32" ? "oxlint.cmd" : "oxlint",
);
const COMMITLINT_BIN = join(
	ROOT_DIR,
	"node_modules",
	".bin",
	process.platform === "win32" ? "commitlint.cmd" : "commitlint",
);
const JSCPD_BIN = join(
	ROOT_DIR,
	"node_modules",
	".bin",
	process.platform === "win32" ? "jscpd.cmd" : "jscpd",
);

function runOxlintJson(cwd: string, targets: string[]): Array<{ code: string; message: string; filename: string }> {
	const res = spawnSync(
		OXLINT_BIN,
		["-c", join(cwd, "oxlint.config.ts"), "-f", "json", ...targets],
		{ cwd, encoding: "utf8", maxBuffer: 20 * 1024 * 1024 },
	);
	const parsed = JSON.parse(res.stdout || '{"diagnostics":[]}') as {
		diagnostics?: Array<{ code: string; message: string; filename: string }>;
	};
	return parsed.diagnostics ?? [];
}

function runCommitlint(message: string): { status: number | null; output: string } {
	const res = spawnSync(
		COMMITLINT_BIN,
		["--config", join(ROOT_DIR, "commitlint.config.mjs")],
		{ cwd: ROOT_DIR, input: message, encoding: "utf8" },
	);
	return { status: res.status, output: `${res.stdout ?? ""}\n${res.stderr ?? ""}` };
}

describe("static analysis and repository guardrails", () => {
	let prevAllowTestEdits: string | undefined;
	let prevAllowHarnessEdits: string | undefined;

	beforeEach(() => {
		prevAllowTestEdits = process.env.ALLOW_TEST_EDITS;
		prevAllowHarnessEdits = process.env.ALLOW_HARNESS_EDITS;
		delete process.env.ALLOW_TEST_EDITS;
		delete process.env.ALLOW_HARNESS_EDITS;
	});

	afterEach(() => {
		if (prevAllowTestEdits === undefined) delete process.env.ALLOW_TEST_EDITS;
		else process.env.ALLOW_TEST_EDITS = prevAllowTestEdits;
		if (prevAllowHarnessEdits === undefined) delete process.env.ALLOW_HARNESS_EDITS;
		else process.env.ALLOW_HARNESS_EDITS = prevAllowHarnessEdits;
	});

	it("enforces AST, comment, anti-mock, and architectural boundary rules via oxlint", () => {
		const tmpRoot = mkdtempSync(join(realpathSync(tmpdir()), "pi-ui-oxlint-guard-"));
		const singleSlashComment = `${"/"}/ single-line comment prohibited`;
		const cyrillicBlockComment = "/* \u041f\u0440\u0438\u043c\u0435\u0440 */";
		const tsIgnoreComment = `/* @ts-${"ignore"} prohibited */`;
		const oxlintDisableComment = `/* oxlint-${"disable"} prohibited */`;
		const jscpdIgnoreComment = `/* jscpd:ignore-${"start"} */`;
		try {
			for (const linked of ["node_modules", "baselines", "scripts", "oxlint.config.ts"]) {
				symlinkSync(join(ROOT_DIR, linked), join(tmpRoot, linked));
			}
			mkdirSync(join(tmpRoot, "src", "shared"), { recursive: true });
			mkdirSync(join(tmpRoot, "src", "features", "alpha"), { recursive: true });
			mkdirSync(join(tmpRoot, "src", "features", "beta"), { recursive: true });
			mkdirSync(join(tmpRoot, "tests"), { recursive: true });

			writeFileSync(
				join(tmpRoot, "src", "shared", "leaking.ts"),
				'import { runAlpha } from "../features/alpha/index.ts";\nexport const leak = runAlpha;\n',
				"utf8",
			);

			writeFileSync(
				join(tmpRoot, "src", "features", "alpha", "leaf.ts"),
				"export const leafValue = 1;\n",
				"utf8",
			);

			writeFileSync(
				join(tmpRoot, "src", "features", "alpha", "alpha-card.ts"),
				[
					"const EMPTY_LINES: string[] = [];",
					"const hookMethod = (_t: unknown, _m: string, _id: string, fn: () => string[]) => fn();",
					"export const badConciseRender = { render: () => [] };",
					"export class BadRenderCard {",
					"\trender(width: number): string[] {",
					"\t\tconst localScratch: string[] = [];",
					"\t\tvoid localScratch;",
					"\t\tif (width <= 0) return [];",
					"\t\treturn EMPTY_LINES;",
					"\t}",
					"}",
					'hookMethod({}, "render", "test.render", () => []);',
					'export const cardLabel = "card";',
				].join("\n"),
				"utf8",
			);

			writeFileSync(
				join(tmpRoot, "src", "features", "alpha", "background.ts"),
				[
					'import type { Component } from "@earendil-works/pi-tui";',
					'import { cardLabel } from "./alpha-card.ts";',
					"export const bgRef: Component | string = cardLabel;",
				].join("\n"),
				"utf8",
			);

			writeFileSync(
				join(tmpRoot, "src", "features", "alpha", "index.ts"),
				[
					'import { execFileSync } from "node:child_process";',
					'import { readFileSync } from "node:fs";',
					'import { inner } from "../beta/internal.ts";',
					'export * from "./leaf.ts";',
					singleSlashComment,
					cyrillicBlockComment,
					tsIgnoreComment,
					oxlintDisableComment,
					jscpdIgnoreComment,
					'export const closeLabel = "[\u2715]";',
					'const fakePi = { registerTool: (_cfg: unknown) => undefined };',
					'fakePi.registerTool({ name: "custom_card", renderShell: "self" });',
					"void Promise.resolve().then(() => 1);",
					"void Promise.resolve().then(() => 1).catch(() => undefined);",
					"export function runAlpha(x: unknown): number {",
					"\tconst slot = (globalThis as Record<string, unknown>).slot;",
					"\tconst packed = x ? (x === 1 ? 10 : x === 2 ? 20 : x === 3 ? 30 : x === 4 ? 40 : x === 5 ? 50 : x === 6 ? 60 : x === 7 ? 70 : x === 8 ? 80 : 90) : 0;",
					"\tconst casted = (x as unknown) as { hasOverlayEntries?: boolean };",
					"\ttry { inner(); void readFileSync; void execFileSync; void slot; void packed; } catch {}",
					"\treturn casted.hasOverlayEntries ? 1 : 0;",
					"}",
				].join("\n"),
				"utf8",
			);

			writeFileSync(
				join(tmpRoot, "src", "features", "beta", "internal.ts"),
				'import { runAlpha } from "../alpha/index.ts";\nexport function inner() { return runAlpha(1); }\n',
				"utf8",
			);

			writeFileSync(
				join(tmpRoot, "tests", "anti-mock-sample.test.ts"),
				[
					'import type { TUI } from "@earendil-works/pi-tui";',
					'import { describe, it } from "vitest";',
					'describe("suite", () => {',
					'\tit.only("focused", () => {',
					"\t\tconst tui = {} as unknown as TUI;",
					"\t\tconst stack = (tui as { overlayStack?: unknown[] }).overlayStack;",
					"\t\tconst comp = { handleMouse: (_ev: unknown) => undefined };",
					"\t\tcomp.handleMouse(stack);",
					"\t});",
				"});",
				].join("\n"),
				"utf8",
			);

			const diagnostics = runOxlintJson(tmpRoot, ["src", "tests"]);
			const codes = new Set(diagnostics.map((d) => d.code));
			const messages = diagnostics.map((d) => d.message);

			expect(codes.has("boundaries(dependencies)")).toBe(true);
			expect(codes.has("import(no-cycle)")).toBe(true);
			expect(codes.has("oxc(no-barrel-file)")).toBe(true);
			expect(codes.has("eslint(no-restricted-imports)")).toBe(true);
			expect(codes.has("eslint(no-restricted-globals)")).toBe(true);
			expect(codes.has("eslint(no-empty)")).toBe(true);
			expect(codes.has("typescript(ban-ts-comment)")).toBe(true);
			expect(codes.has("pi-ui(no-double-cast)")).toBe(true);
			expect(codes.has("pi-ui(no-host-backdoors)")).toBe(true);
			expect(codes.has("pi-ui(standardized-close-glyph)")).toBe(true);
			expect(codes.has("pi-ui(self-rendered-tool-exposure)")).toBe(true);
			expect(codes.has("pi-ui(no-fresh-empty-render-lines)")).toBe(true);
			expect(codes.has("pi-ui(comment-discipline)")).toBe(true);
			expect(codes.has("pi-ui(no-uncaught-void-promise)")).toBe(true);
			expect(codes.has("pi-ui(core-ui-boundary)")).toBe(true);
			expect(codes.has("pi-ui(max-code-line-length)")).toBe(true);
			expect(codes.has("vitest(no-focused-tests)")).toBe(true);

			expect(
				diagnostics.filter((d) => d.code === "pi-ui(no-fresh-empty-render-lines)"),
			).toHaveLength(3);

			expect(
				diagnostics.filter((d) => d.code === "pi-ui(no-uncaught-void-promise)"),
			).toHaveLength(1);
			expect(messages.some((m) => m.includes("inline linter suppression comments"))).toBe(true);
			expect(messages.some((m) => m.includes("jscpd:ignore-start/end"))).toBe(true);
			expect(messages.some((m) => m.includes("instead of single-line //"))).toBe(true);
			expect(messages.some((m) => m.includes("write comments in English instead of Cyrillic"))).toBe(
				true,
			);
			expect(
				messages.some((m) =>
					m.includes("must not import sibling TUI adapter modules"),
				),
			).toBe(true);
			expect(
				messages.some((m) =>
					m.includes("must not import @earendil-works/pi-tui"),
				),
			).toBe(true);
			expect(messages.some((m) => m.includes(".hasOverlayEntries"))).toBe(true);
			expect(messages.some((m) => m.includes(".overlayStack"))).toBe(true);
			expect(messages.some((m) => m.includes(".handleMouse(...)"))).toBe(true);
			expect(messages.some((m) => m.includes("as unknown as TUI"))).toBe(true);
			expect(messages.some((m) => m.includes('exposure: "model-only"'))).toBe(true);
			expect(messages.some((m) => m.includes("child_process"))).toBe(true);
			expect(messages.some((m) => m.includes("getGlobalSlot()"))).toBe(true);
		} finally {
			rmSync(tmpRoot, { recursive: true, force: true });
		}
	});

	it("validates commit messages through commitlint.config.mjs", () => {
		expect(runCommitlint("feat(chrome): refine status header alignment\n").status).toBe(0);
		expect(
			runCommitlint("fix(composer): keep --flag inside command example\n").status,
		).toBe(0);

		const coAuthor = runCommitlint("feat: add card\n\nCo-Authored-By: Bot <bot@example.com>\n");
		expect(coAuthor.status).not.toBe(0);
		expect(coAuthor.output).toContain("Co-Authored-By");

		const emDash = runCommitlint("feat: add card\n\nBody with \u2014 dash\n");
		expect(emDash.status).not.toBe(0);
		expect(emDash.output).toContain("em-dash");

		const proseDoubleHyphen = runCommitlint("feat: add card\n\nBody -- prose separator\n");
		expect(proseDoubleHyphen.status).not.toBe(0);
		expect(proseDoubleHyphen.output).toContain("double hyphen");
	});

	it("locks existing test lines and tests/harness during bugfixes while allowing additive regression tests", () => {
		const additiveDiff = [
			"diff --git a/tests/composer.test.ts b/tests/composer.test.ts",
			"--- a/tests/composer.test.ts",
			"+++ b/tests/composer.test.ts",
			"@@ -120,0 +121,6 @@",
			'+\tit("preserves trailing space after chip insertion", () => {',
			"+\t\texpect(true).toBe(true);",
			"+\t});",
		].join("\n");
		expect(parseBugfixTestDiffViolations(additiveDiff)).toEqual([]);

		const tamperedDiff = [
			"diff --git a/tests/composer.test.ts b/tests/composer.test.ts",
			"--- a/tests/composer.test.ts",
			"+++ b/tests/composer.test.ts",
			"@@ -88,1 +88,1 @@",
			"-\t\texpect(screen.text()).toContain(\"Sticky\");",
			"+\t\texpect(screen.text()).toContain(\"Other\");",
			"diff --git a/tests/harness/interactive-harness.ts b/tests/harness/interactive-harness.ts",
			"--- a/tests/harness/interactive-harness.ts",
			"+++ b/tests/harness/interactive-harness.ts",
			"@@ -10,0 +11,2 @@",
			"+export const extra = true;",
		].join("\n");

		const errors = parseBugfixTestDiffViolations(tamperedDiff);
		expect(errors.some((e) => e.includes("tests/composer.test.ts:88:"))).toBe(true);
		expect(errors.some((e) => e.includes("tests/harness/interactive-harness.ts"))).toBe(true);
		expect(
			parseBugfixTestDiffViolations(tamperedDiff, {
				allowTestEdits: true,
				allowHarnessEdits: true,
			}),
		).toEqual([]);

		const tmpRepo = mkdtempSync(join(tmpdir(), "pi-ui-bugfix-lock-"));
		try {
			mkdirSync(join(tmpRepo, "tests", "harness"), { recursive: true });
			writeFileSync(
				join(tmpRepo, "tests", "sample.test.ts"),
				'describe("suite", () => {\n\tit("existing", () => {\n\t\texpect(1).toBe(1);\n\t});\n});\n',
				"utf8",
			);
			writeFileSync(join(tmpRepo, "tests", "harness", "helper.ts"), "export const h = 1;\n", "utf8");
			execFileSync("git", ["init"], { cwd: tmpRepo, stdio: "ignore" });
			execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: tmpRepo, stdio: "ignore" });
			execFileSync("git", ["config", "user.name", "Test"], { cwd: tmpRepo, stdio: "ignore" });
			execFileSync("git", ["add", "."], { cwd: tmpRepo, stdio: "ignore" });
			execFileSync("git", ["commit", "-m", "initial"], { cwd: tmpRepo, stdio: "ignore" });

			writeFileSync(
				join(tmpRepo, "tests", "sample.test.ts"),
				'describe("suite", () => {\n\tit("existing", () => {\n\t\texpect(1).toBe(1);\n\t});\n\n\tit("new regression", () => {\n\t\texpect(2).toBe(2);\n\t});\n});\n',
				"utf8",
			);
			expect(checkBugfixTestLock(tmpRepo)).toEqual([]);

			writeFileSync(
				join(tmpRepo, "tests", "sample.test.ts"),
				'describe("suite", () => {\n\tit("existing", () => {\n\t\texpect(1).toBe(2);\n\t});\n});\n',
				"utf8",
			);
			expect(
				checkBugfixTestLock(tmpRepo).some((e) => e.includes("tests/sample.test.ts:3:")),
			).toBe(true);
		} finally {
			rmSync(tmpRepo, { recursive: true, force: true });
		}
	});

	it("blocks newly introduced Type-1/Type-2/Type-3 clones via jscpd baseline ratchet while accepting recorded clones", () => {
		const tmpDir = mkdtempSync(join(realpathSync(tmpdir()), "pi-ui-jscpd-guard-"));
		try {
			mkdirSync(join(tmpDir, "src"), { recursive: true });
			mkdirSync(join(tmpDir, "baselines"), { recursive: true });
			symlinkSync(join(ROOT_DIR, ".jscpd.json"), join(tmpDir, ".jscpd.json"));

			const legacyBody = [
				"export function computeLegacyMetric(items: readonly number[], scale: number): number {",
				"\tlet total = 0;",
				"\tfor (let idx = 0; idx < items.length; idx += 1) {",
				"\t\tconst current = items[idx] ?? 0;",
				"\t\tif (current > 0) {",
				"\t\t\ttotal += current * scale;",
				"\t\t} else {",
				"\t\t\ttotal -= current;",
				"\t\t}",
				"\t}",
				"\treturn Math.round(total);",
				"}",
			].join("\n");

			writeFileSync(join(tmpDir, "src", "one.ts"), legacyBody, "utf8");
			writeFileSync(
				join(tmpDir, "src", "two.ts"),
				legacyBody.replaceAll("items", "values").replaceAll("total", "acc"),
				"utf8",
			);

			const initRes = spawnSync(
				JSCPD_BIN,
				["--config", ".jscpd.json", "--threshold", "100", "--update-baseline"],
				{ cwd: tmpDir, encoding: "utf8" },
			);
			expect(initRes.status).toBe(0);

			const cleanGate = spawnSync(
				JSCPD_BIN,
				["--config", ".jscpd.json", "--threshold", "100"],
				{ cwd: tmpDir, encoding: "utf8" },
			);
			expect(cleanGate.status).toBe(0);

			writeFileSync(
				join(tmpDir, "src", "three.ts"),
				legacyBody.replaceAll("items", "entries").replaceAll("scale", "factor"),
				"utf8",
			);
			const newCloneGate = spawnSync(
				JSCPD_BIN,
				["--config", ".jscpd.json", "--threshold", "100"],
				{ cwd: tmpDir, encoding: "utf8" },
			);
			expect(newCloneGate.status).not.toBe(0);
			expect(`${newCloneGate.stdout}\n${newCloneGate.stderr}`).toContain("new clones not in the baseline");
		} finally {
			rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("enforces staged and PR-range bugfix test lock for fix commits", () => {
		expect(isBugfixCommitSubject("fix: keep focus")).toBe(true);
		expect(isBugfixCommitSubject("fix(ui): paint popup")).toBe(true);
		expect(isBugfixCommitSubject("fix(ui)!: drop broken path")).toBe(true);
		expect(isBugfixCommitSubject("# comment\nfix(core): after comment\n")).toBe(true);
		expect(isBugfixCommitSubject("feat(ui): new popup")).toBe(false);
		expect(isBugfixCommitSubject("refactor(ui): simplify metrics")).toBe(false);

		const tmpRepo = mkdtempSync(join(tmpdir(), "pi-ui-bugfix-hooks-"));
		try {
			mkdirSync(join(tmpRepo, "tests", "harness"), { recursive: true });
			writeFileSync(
				join(tmpRepo, "tests", "sample.test.ts"),
				'describe("suite", () => {\n\tit("existing", () => {\n\t\texpect(1).toBe(1);\n\t});\n});\n',
				"utf8",
			);
			writeFileSync(join(tmpRepo, "tests", "harness", "helper.ts"), "export const h = 1;\n", "utf8");
			execFileSync("git", ["init", "-b", "main"], { cwd: tmpRepo, stdio: "ignore" });
			execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: tmpRepo, stdio: "ignore" });
			execFileSync("git", ["config", "user.name", "Test"], { cwd: tmpRepo, stdio: "ignore" });
			execFileSync("git", ["add", "."], { cwd: tmpRepo, stdio: "ignore" });
			execFileSync("git", ["commit", "-m", "chore: initial"], { cwd: tmpRepo, stdio: "ignore" });

			writeFileSync(
				join(tmpRepo, "tests", "sample.test.ts"),
				'describe("suite", () => {\n\tit("existing", () => {\n\t\texpect(1).toBe(1);\n\t});\n\n\tit("added", () => {\n\t\texpect(2).toBe(2);\n\t});\n});\n',
				"utf8",
			);
			execFileSync("git", ["add", "tests/sample.test.ts"], { cwd: tmpRepo, stdio: "ignore" });
			writeFileSync(join(tmpRepo, "tests", "harness", "untracked.ts"), "export const u = 1;\n", "utf8");
			expect(checkBugfixTestLock(tmpRepo, { cached: true })).toEqual([]);

			execFileSync("git", ["add", "tests/harness/untracked.ts"], { cwd: tmpRepo, stdio: "ignore" });
			expect(
				checkBugfixTestLock(tmpRepo, { cached: true }).some((e) =>
					e.includes("tests/harness/untracked.ts"),
				),
			).toBe(true);
			execFileSync("git", ["reset", "HEAD", "tests/harness/untracked.ts"], {
				cwd: tmpRepo,
				stdio: "ignore",
			});
			rmSync(join(tmpRepo, "tests", "harness", "untracked.ts"));

			execFileSync("git", ["checkout", "-b", "fix/sample"], { cwd: tmpRepo, stdio: "ignore" });
			writeFileSync(
				join(tmpRepo, "tests", "sample.test.ts"),
				'describe("suite", () => {\n\tit("existing", () => {\n\t\texpect(1).toBe(999);\n\t});\n});\n',
				"utf8",
			);
			execFileSync("git", ["add", "tests/sample.test.ts"], { cwd: tmpRepo, stdio: "ignore" });
			expect(
				checkBugfixTestLock(tmpRepo, { cached: true }).some((e) =>
					e.includes("tests/sample.test.ts:3:"),
				),
			).toBe(true);
			execFileSync("git", ["commit", "-m", "fix(ui): weaken assertion"], {
				cwd: tmpRepo,
				stdio: "ignore",
			});

			expect(hasBugfixCommitsInRange(tmpRepo, "main", "HEAD")).toBe(true);
			expect(
				checkBugfixTestLock(tmpRepo, { baseRef: "main", headRef: "HEAD" }).some((e) =>
					e.includes("tests/sample.test.ts:3:"),
				),
			).toBe(true);
			expect(
				checkBugfixTestLock(tmpRepo, {
					baseRef: "main",
					headRef: "HEAD",
					allowTestEdits: true,
				}),
			).toEqual([]);
		} finally {
			rmSync(tmpRepo, { recursive: true, force: true });
		}
	});

	it("passes repository-wide environment and peer-isolation check on clean workspace", () => {
		expect(checkRepositoryStandards()).toEqual([]);
	});

	it("formats only new jscpd clones with exact src file and line ranges", () => {
		const lines = formatNewCloneDiagnostics({
			duplicates: [
				{
					isNew: false,
					kind: "exact",
					lines: 14,
					firstFile: { name: "shared/old.ts", start: 1, end: 14 },
					secondFile: { name: "shared/other.ts", start: 10, end: 23 },
				},
				{
					isNew: true,
					kind: "renamed",
					lines: 12,
					firstFile: { name: "features/subagent/card.ts", start: 117, end: 128 },
					secondFile: { name: "features/tool-calls/density.ts", start: 143, end: 154 },
				},
			],
		});
		expect(lines).toEqual([
			"  - [renamed, 12 lines] src/features/subagent/card.ts:117-128 <-> src/features/tool-calls/density.ts:143-154",
		]);
	});

	it("scopes PR bugfix test lock to individual fix commits on feature PRs without flagging earlier feat commits", () => {
		const tmpRepo = mkdtempSync(join(tmpdir(), "pi-ui-bugfix-pr-mixed-"));
		try {
			mkdirSync(join(tmpRepo, "tests", "harness"), { recursive: true });
			writeFileSync(
				join(tmpRepo, "tests", "sample.test.ts"),
				'describe("suite", () => {\n\tit("existing", () => {\n\t\texpect(1).toBe(1);\n\t});\n});\n',
				"utf8",
			);
			writeFileSync(join(tmpRepo, "tests", "harness", "helper.ts"), "export const h = 1;\n", "utf8");
			execFileSync("git", ["init", "-b", "main"], { cwd: tmpRepo, stdio: "ignore" });
			execFileSync("git", ["config", "user.email", "test@example.com"], {
				cwd: tmpRepo,
				stdio: "ignore",
			});
			execFileSync("git", ["config", "user.name", "Test"], { cwd: tmpRepo, stdio: "ignore" });
			execFileSync("git", ["add", "."], { cwd: tmpRepo, stdio: "ignore" });
			execFileSync("git", ["commit", "-m", "chore: initial"], { cwd: tmpRepo, stdio: "ignore" });

			execFileSync("git", ["checkout", "-b", "feat/mixed"], { cwd: tmpRepo, stdio: "ignore" });
			writeFileSync(
				join(tmpRepo, "tests", "harness", "helper.ts"),
				"export const h = 2;\n",
				"utf8",
			);
			writeFileSync(
				join(tmpRepo, "tests", "sample.test.ts"),
				'describe("suite", () => {\n\tit("existing", () => {\n\t\texpect(1).toBe(1);\n\t\texpect(2).toBe(2);\n\t});\n});\n',
				"utf8",
			);
			execFileSync("git", ["add", "."], { cwd: tmpRepo, stdio: "ignore" });
			execFileSync("git", ["commit", "-m", "feat(ui): extend harness and update test"], {
				cwd: tmpRepo,
				stdio: "ignore",
			});

			writeFileSync(
				join(tmpRepo, "tests", "sample.test.ts"),
				'describe("suite", () => {\n\tit("existing", () => {\n\t\texpect(1).toBe(1);\n\t\texpect(2).toBe(2);\n\t});\n\n\tit("regression", () => {\n\t\texpect(3).toBe(3);\n\t});\n});\n',
				"utf8",
			);
			execFileSync("git", ["add", "."], { cwd: tmpRepo, stdio: "ignore" });
			execFileSync("git", ["commit", "-m", "fix(ui): add clean regression test"], {
				cwd: tmpRepo,
				stdio: "ignore",
			});

			expect(
				checkBugfixPrTestLock(tmpRepo, {
					baseRef: "main",
					headRef: "HEAD",
					prTitle: "feat(ui): new feature",
				}),
			).toEqual([]);
			expect(
				checkBugfixPrTestLock(tmpRepo, {
					baseRef: "main",
					headRef: "HEAD",
					prTitle: "fix(ui): whole PR is a bugfix",
				}).some((e) => e.includes("tests/harness/helper.ts")),
			).toBe(true);

			writeFileSync(
				join(tmpRepo, "tests", "sample.test.ts"),
				'describe("suite", () => {\n\tit("existing", () => {\n\t\texpect(1).toBe(999);\n\t\texpect(2).toBe(2);\n\t});\n\n\tit("regression", () => {\n\t\texpect(3).toBe(3);\n\t});\n});\n',
				"utf8",
			);
			execFileSync("git", ["add", "."], { cwd: tmpRepo, stdio: "ignore" });
			execFileSync("git", ["commit", "-m", "fix(ui): alter existing assertion"], {
				cwd: tmpRepo,
				stdio: "ignore",
			});

			expect(
				checkBugfixPrTestLock(tmpRepo, {
					baseRef: "main",
					headRef: "HEAD",
					prTitle: "feat(ui): new feature",
				}).some((e) => e.includes("tests/sample.test.ts:3:")),
			).toBe(true);
		} finally {
			rmSync(tmpRepo, { recursive: true, force: true });
		}
	});

	it("blocks direct commits onto main in .githooks/pre-commit unless bypassed or on a worktree branch", () => {
		const tmpRepo = mkdtempSync(join(realpathSync(tmpdir()), "pi-ui-precommit-main-"));
		const fakeBin = join(tmpRepo, "fake-bin");
		try {
			mkdirSync(fakeBin, { recursive: true });
			writeFileSync(join(fakeBin, "npm"), "#!/usr/bin/env sh\nexit 0\n", {
				encoding: "utf8",
				mode: 0o755,
			});
			execFileSync("git", ["init", "-b", "main"], { cwd: tmpRepo, stdio: "ignore" });
			execFileSync("git", ["config", "user.email", "test@example.com"], {
				cwd: tmpRepo,
				stdio: "ignore",
			});
			execFileSync("git", ["config", "user.name", "Test"], { cwd: tmpRepo, stdio: "ignore" });

			const hookPath = join(ROOT_DIR, ".githooks", "pre-commit");
			const envBase = {
				...process.env,
				PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
				ALLOW_MAIN_COMMIT: "",
			};

			const blocked = spawnSync("sh", [hookPath], {
				cwd: tmpRepo,
				encoding: "utf8",
				env: envBase,
			});
			expect(blocked.status).not.toBe(0);
			expect(`${blocked.stdout ?? ""}\n${blocked.stderr ?? ""}`).toContain("wt switch -c");

			const bypassed = spawnSync("sh", [hookPath], {
				cwd: tmpRepo,
				encoding: "utf8",
				env: { ...envBase, ALLOW_MAIN_COMMIT: "1" },
			});
			expect(bypassed.status).toBe(0);

			writeFileSync(join(tmpRepo, ".git", "MERGE_HEAD"), "0000000000000000000000000000000000000000\n", "utf8");
			const duringMerge = spawnSync("sh", [hookPath], {
				cwd: tmpRepo,
				encoding: "utf8",
				env: envBase,
			});
			expect(duringMerge.status).toBe(0);
			rmSync(join(tmpRepo, ".git", "MERGE_HEAD"), { force: true });

			execFileSync("git", ["checkout", "-b", "feat/sample"], { cwd: tmpRepo, stdio: "ignore" });
			const onBranch = spawnSync("sh", [hookPath], {
				cwd: tmpRepo,
				encoding: "utf8",
				env: envBase,
			});
			expect(onBranch.status).toBe(0);
		} finally {
			rmSync(tmpRepo, { recursive: true, force: true });
		}
	});

	it("rejects stale ratchet/allowlist paths and UI component modules in process-edge allowlists", () => {
		const tmpRoot = mkdtempSync(join(realpathSync(tmpdir()), "pi-ui-baseline-invariants-"));
		try {
			mkdirSync(join(tmpRoot, "baselines"), { recursive: true });
			mkdirSync(join(tmpRoot, "src", "features", "demo"), { recursive: true });
			mkdirSync(join(tmpRoot, "src", "shared"), { recursive: true });
			writeFileSync(join(tmpRoot, "src", "features", "demo", "demo-popup.ts"), "export {};\n");
			writeFileSync(join(tmpRoot, "src", "features", "demo", "demo-loader.ts"), "export {};\n");
			writeFileSync(join(tmpRoot, "src", "shared", "demo-card.ts"), "export {};\n");

			writeFileSync(
				join(tmpRoot, "baselines", "complexity-ratchet.json"),
				JSON.stringify({
					"src/features/demo/demo-loader.ts": { complexity: 18 },
					"src/shared/deleted-module.ts": { maxLines: 900 },
				}),
				"utf8",
			);
			writeFileSync(
				join(tmpRoot, "baselines", "oxlint-allowlists.json"),
				JSON.stringify({
					fsOnly: ["src/features/demo/demo-loader.ts", "src/features/demo/demo-popup.ts"],
					childProcessOnly: ["src/shared/demo-card.ts"],
					fsAndChildProcess: ["src/shared/gone-runner.ts"],
					globalThis: ["src/features/demo/demo-popup.ts"],
				}),
				"utf8",
			);

			const errors = checkBaselineAndAllowlistInvariants(tmpRoot);
			expect(errors.some((e) => e.includes('stale entry "src/shared/deleted-module.ts"'))).toBe(
				true,
			);
			expect(errors.some((e) => e.includes('stale entry "src/shared/gone-runner.ts"'))).toBe(true);
			expect(
				errors.some((e) => e.includes('UI module "src/features/demo/demo-popup.ts"')),
			).toBe(true);
			expect(errors.some((e) => e.includes('UI module "src/shared/demo-card.ts"'))).toBe(true);
			expect(
				checkBaselineAndAllowlistInvariants(tmpRoot).some((e) => e.includes("demo-loader.ts")),
			).toBe(false);
		} finally {
			rmSync(tmpRoot, { recursive: true, force: true });
		}
	});

	it("enforces exact host Pi version parity unless ALLOW_HOST_VERSION_DRIFT is enabled", () => {
		expect(
			checkHostPiVersionParity({ installedVersion: "1.8.0", expectedVersion: "1.8.0", allowDrift: false }),
		).toEqual([]);

		const older = checkHostPiVersionParity({
			installedVersion: "1.6.1",
			expectedVersion: "1.8.0",
			allowDrift: true,
		});
		expect(older).toHaveLength(1);
		expect(older[0]).toContain("older than CI target 1.8.0");

		const newerBlocked = checkHostPiVersionParity({
			installedVersion: "1.8.0",
			expectedVersion: "1.6.1",
			allowDrift: false,
		});
		expect(newerBlocked).toHaveLength(1);
		expect(newerBlocked[0]).toContain("newer than CI target 1.6.1");
		expect(newerBlocked[0]).toContain("EXPECTED_PI_HOST_VERSION");

		expect(
			checkHostPiVersionParity({ installedVersion: "1.8.0", expectedVersion: "1.6.1", allowDrift: true }),
		).toEqual([]);
	});

	it("forbids capturing or leaking raw ToolRenderContext in renderCall and renderResult", () => {
		const tmpRoot = mkdtempSync(join(realpathSync(tmpdir()), "pi-ui-render-ctx-guard-"));
		try {
			for (const linked of ["node_modules", "baselines", "scripts", "oxlint.config.ts"]) {
				symlinkSync(join(ROOT_DIR, linked), join(tmpRoot, linked));
			}
			mkdirSync(join(tmpRoot, "src", "features", "sample"), { recursive: true });

			writeFileSync(
				join(tmpRoot, "src", "features", "sample", "bad-renderers.ts"),
				[
					"interface Ctx { toolCallId: string; isError: boolean; lastComponent?: unknown; invalidate: () => void }",
					"const forwardCtx = (value: unknown) => value;",
					"export const badRenderers = {",
					"\trenderCall(_args: unknown, _theme: unknown, ctx: Ctx) {",
					"\t\treturn { render: () => [ctx.toolCallId], invalidate: () => ctx.invalidate() };",
					"\t},",
					"\trenderResult(_res: unknown, _opts: unknown, _theme: unknown, rawCtx: unknown) {",
					"\t\tconst typedCtx = rawCtx as Ctx;",
					"\t\tconst buildAuthor = (expanded: boolean) => ({ ...typedCtx, expanded });",
					"\t\treturn forwardCtx({ rawCtx, spread: { ...typedCtx, expanded: false }, buildAuthor });",
					"\t},",
					"};",
				].join("\n"),
				"utf8",
			);

			writeFileSync(
				join(tmpRoot, "src", "features", "sample", "good-renderers.ts"),
				[
					"interface Ctx { toolCallId: string; isError: boolean; state: object; lastComponent?: unknown; invalidate: () => void }",
					"function detachLastComponent(ctx: Ctx) {",
					"\treturn { cleanCtx: { ...ctx, lastComponent: undefined }, lastComponent: ctx.lastComponent };",
					"}",
					"const forwardClean = (value: unknown) => value;",
					"export const goodRenderers = {",
					"\trenderCall(_args: unknown, _theme: unknown, rawCtx: Ctx) {",
					"\t\tconst { cleanCtx } = detachLastComponent(rawCtx);",
					"\t\treturn forwardClean({ clean: cleanCtx, inlineSanitized: { ...rawCtx, lastComponent: undefined } });",
					"\t},",
					"\trenderResult(_res: unknown, _opts: unknown, _theme: unknown, ctx: Ctx) {",
					"\t\tconst toolCallId = ctx.toolCallId;",
					"\t\tconst invalidate = ctx.invalidate;",
					"\t\treturn forwardClean({ state: ctx.state, isError: ctx.isError, invalidate, getId: () => toolCallId });",
					"\t},",
					"};",
				].join("\n"),
				"utf8",
			);

			const badDiagnostics = runOxlintJson(tmpRoot, ["src/features/sample/bad-renderers.ts"]).filter(
				(d) => d.code === "pi-ui(no-tool-render-context-closure)",
			);
			expect(badDiagnostics).toHaveLength(5);
			expect(
				badDiagnostics.some((d) =>
					d.message.includes('do not capture ToolRenderContext "ctx" inside a nested function in renderCall'),
				),
			).toBe(true);
			expect(
				badDiagnostics.some((d) =>
					d.message.includes('do not capture ToolRenderContext "typedCtx" inside a nested function in renderResult'),
				),
			).toBe(true);
			expect(
				badDiagnostics.some((d) =>
					d.message.includes('do not pass or spread raw ToolRenderContext "rawCtx" in renderResult'),
				),
			).toBe(true);
			expect(
				badDiagnostics.some((d) =>
					d.message.includes('do not pass or spread raw ToolRenderContext "typedCtx" in renderResult'),
				),
			).toBe(true);

			const goodDiagnostics = runOxlintJson(tmpRoot, ["src/features/sample/good-renderers.ts"]);
			expect(goodDiagnostics).toEqual([]);
		} finally {
			rmSync(tmpRoot, { recursive: true, force: true });
		}
	});

	it("blocks wt pre-merge until a non-draft GitHub PR at HEAD passes CI, finishes bot checks, and resolves all review threads", () => {
		const baseOpts = {
			targetBranch: "main",
			branch: "fix/sample-bug",
			headSha: "c90b6e3c27a548ea75d4419eddf0a1d512d63035",
			allowDirectMerge: false,
		};

		expect(
			checkReviewedPullRequestGate(ROOT_DIR, { ...baseOpts, pullRequest: null })[0],
		).toContain('has no GitHub PR targeting "main"');

		expect(
			checkReviewedPullRequestGate(ROOT_DIR, {
				...baseOpts,
				allowDirectMerge: true,
				pullRequest: null,
			}),
		).toEqual([]);

		expect(
			checkReviewedPullRequestGate(ROOT_DIR, {
				...baseOpts,
				branch: "main",
				pullRequest: null,
			}),
		).toEqual([]);

		const draftErrors = checkReviewedPullRequestGate(ROOT_DIR, {
			...baseOpts,
			pullRequest: {
				number: 82,
				state: "OPEN",
				isDraft: true,
				headRefOid: baseOpts.headSha,
				checks: [],
				unresolvedThreadCount: 0,
			},
		});
		expect(draftErrors.some((e) => e.includes("still a Draft"))).toBe(true);

		const staleHeadErrors = checkReviewedPullRequestGate(ROOT_DIR, {
			...baseOpts,
			pullRequest: {
				number: 82,
				state: "OPEN",
				isDraft: false,
				headRefOid: "1111111111111111111111111111111111111111",
				checks: [],
				unresolvedThreadCount: 0,
			},
		});
		expect(staleHeadErrors.some((e) => e.includes("differs from local HEAD"))).toBe(true);

		const runningBotAndThreads = checkReviewedPullRequestGate(ROOT_DIR, {
			...baseOpts,
			pullRequest: {
				number: 82,
				state: "OPEN",
				isDraft: false,
				headRefOid: baseOpts.headSha,
				checks: [
					{ name: "check", isRunning: false, isFailed: false, isBot: false },
					{ name: "Appwrite", isRunning: true, isFailed: false, isBot: true },
				],
				unresolvedThreadCount: 2,
			},
		});
		expect(runningBotAndThreads.some((e) => e.includes("running CI or review-bot check(s) (Appwrite)"))).toBe(
			true,
		);
		expect(runningBotAndThreads.some((e) => e.includes("2 unresolved review thread(s)"))).toBe(
			true,
		);

		const failedCi = checkReviewedPullRequestGate(ROOT_DIR, {
			...baseOpts,
			pullRequest: {
				number: 82,
				state: "OPEN",
				isDraft: false,
				headRefOid: baseOpts.headSha,
				checks: [{ name: "check", isRunning: false, isFailed: true, isBot: false }],
				unresolvedThreadCount: 0,
			},
		});
		expect(failedCi.some((e) => e.includes("failing CI check(s) (check)"))).toBe(true);

		expect(
			checkReviewedPullRequestGate(ROOT_DIR, {
				...baseOpts,
				pullRequest: {
					number: 82,
					state: "OPEN",
					isDraft: false,
					headRefOid: baseOpts.headSha,
					checks: [
						{ name: "check", isRunning: false, isFailed: false, isBot: false },
						{ name: "Appwrite", isRunning: false, isFailed: true, isBot: true },
					],
					unresolvedThreadCount: 0,
				},
			}),
		).toEqual([]);

		expect(
			checkReviewedPullRequestGate(ROOT_DIR, {
				...baseOpts,
				pullRequest: {
					number: 82,
					state: "MERGED",
					isDraft: false,
					headRefOid: baseOpts.headSha,
					checks: [
						{ name: "check", isRunning: false, isFailed: false, isSuccess: true, isBot: false },
						{ name: "Appwrite", isRunning: false, isFailed: false, isSuccess: true, isBot: true },
					],
					unresolvedThreadCount: 0,
				},
			}),
		).toEqual([]);

		const mergedStaleHead = checkReviewedPullRequestGate(ROOT_DIR, {
			...baseOpts,
			pullRequest: {
				number: 82,
				state: "MERGED",
				isDraft: false,
				headRefOid: "1111111111111111111111111111111111111111",
				checks: [],
				unresolvedThreadCount: 0,
			},
		});
		expect(mergedStaleHead.some((e) => e.includes("unreviewed commits beyond merged PR #82"))).toBe(
			true,
		);

		const mergedEmptyHead = checkReviewedPullRequestGate(ROOT_DIR, {
			...baseOpts,
			pullRequest: {
				number: 82,
				state: "MERGED",
				isDraft: false,
				headRefOid: "",
				checks: [],
				unresolvedThreadCount: 0,
			},
		});
		expect(mergedEmptyHead.some((e) => e.includes("unreviewed commits beyond merged PR #82"))).toBe(
			true,
		);

		const emptyChecks = checkReviewedPullRequestGate(ROOT_DIR, {
			...baseOpts,
			pullRequest: {
				number: 82,
				state: "OPEN",
				isDraft: false,
				headRefOid: baseOpts.headSha,
				checks: [],
				unresolvedThreadCount: 0,
			},
		});
		expect(emptyChecks.some((e) => e.includes("GitHub Actions CI"))).toBe(true);
		expect(emptyChecks.some((e) => e.includes("review-bot"))).toBe(true);

		const ciOnlyChecks = checkReviewedPullRequestGate(ROOT_DIR, {
			...baseOpts,
			pullRequest: {
				number: 82,
				state: "OPEN",
				isDraft: false,
				headRefOid: baseOpts.headSha,
				checks: [{ name: "check", isRunning: false, isFailed: false, isBot: false }],
				unresolvedThreadCount: 0,
			},
		});
		expect(ciOnlyChecks.some((e) => e.includes("review-bot"))).toBe(true);
		expect(
			checkReviewedPullRequestGate(ROOT_DIR, {
				...baseOpts,
				requireBotCheck: false,
				pullRequest: {
					number: 82,
					state: "OPEN",
					isDraft: false,
					headRefOid: baseOpts.headSha,
					checks: [{ name: "check", isRunning: false, isFailed: false, isBot: false }],
					unresolvedThreadCount: 0,
				},
			}),
		).toEqual([]);

		const botOnlyChecks = checkReviewedPullRequestGate(ROOT_DIR, {
			...baseOpts,
			pullRequest: {
				number: 82,
				state: "OPEN",
				isDraft: false,
				headRefOid: baseOpts.headSha,
				checks: [{ name: "Appwrite", isRunning: false, isFailed: false, isBot: true }],
				unresolvedThreadCount: 0,
			},
		});
		expect(botOnlyChecks.some((e) => e.includes("GitHub Actions CI"))).toBe(true);

		const truncatedChecks = checkReviewedPullRequestGate(ROOT_DIR, {
			...baseOpts,
			pullRequest: {
				number: 82,
				state: "OPEN",
				isDraft: false,
				headRefOid: baseOpts.headSha,
				checks: [
					{ name: "check", isRunning: false, isFailed: false, isBot: false },
					{ name: "Appwrite", isRunning: false, isFailed: false, isBot: true },
				],
				unresolvedThreadCount: 0,
				hasMoreChecks: true,
			},
		});
		expect(truncatedChecks.some((e) => e.includes("truncated"))).toBe(true);

		const truncatedThreads = checkReviewedPullRequestGate(ROOT_DIR, {
			...baseOpts,
			pullRequest: {
				number: 82,
				state: "OPEN",
				isDraft: false,
				headRefOid: baseOpts.headSha,
				checks: [
					{ name: "check", isRunning: false, isFailed: false, isBot: false },
					{ name: "Appwrite", isRunning: false, isFailed: false, isBot: true },
				],
				unresolvedThreadCount: 0,
				hasMoreReviewThreads: true,
			},
		});
		expect(truncatedThreads.some((e) => e.includes("truncated"))).toBe(true);
	});

	it("blocks raw session history cloning and unmemoized fullscreen probes in src/", () => {
		const tmpRoot = mkdtempSync(join(realpathSync(tmpdir()), "pi-ui-session-fullscreen-guard-"));
		try {
			for (const linked of ["node_modules", "baselines", "scripts", "oxlint.config.ts"]) {
				symlinkSync(join(ROOT_DIR, linked), join(tmpRoot, linked));
			}
			mkdirSync(join(tmpRoot, "src", "features", "demo"), { recursive: true });
			mkdirSync(join(tmpRoot, "src", "shared"), { recursive: true });

			writeFileSync(
				join(tmpRoot, "src", "features", "demo", "bad.ts"),
				[
					"interface RuntimeLike { readonly isFullscreen: boolean }",
					"interface SessionLike { getEntries?: () => unknown[]; getBranch?: () => unknown[] }",
					"declare function getActiveHostRuntime(): RuntimeLike | undefined;",
					"declare function acquireHostRuntime(ctx: unknown): Promise<RuntimeLike | undefined>;",
					"export async function badProbes(sm: SessionLike, ctx: unknown): Promise<unknown> {",
					"\tconst a = sm.getEntries?.();",
					"\tconst b = sm.getBranch?.();",
					"\tconst c = Reflect.get(sm, \"getEntries\");",
					"\tconst d = Reflect.get(sm, \"getBranch\");",
					"\tconst e = getActiveHostRuntime()?.isFullscreen;",
					"\tconst f = (await acquireHostRuntime(ctx))?.isFullscreen;",
					"\tconst runtime = getActiveHostRuntime();",
					"\tconst g = runtime?.isFullscreen;",
					"\tconst acquired = await acquireHostRuntime(ctx);",
					"\tconst h = acquired ? acquired.isFullscreen : false;",
					"\treturn { a, b, c, d, e, f, g, h };",
					"}",
				].join("\n"),
				"utf8",
			);

			writeFileSync(
				join(tmpRoot, "src", "features", "demo", "good.ts"),
				[
					"interface RenderCtx { readonly isFullscreen: boolean }",
					"interface SessionLike { getEntries?: () => unknown[] }",
					"declare function getRenderPassContext(): RenderCtx;",
					"declare function isActiveHostFullscreen(): boolean;",
					"export function goodProbes(sm: SessionLike): unknown {",
					"\tconst hasEntries = typeof sm.getEntries === \"function\";",
					"\tconst ctx = getRenderPassContext();",
					"\treturn { hasEntries, a: ctx.isFullscreen, b: getRenderPassContext().isFullscreen, c: isActiveHostFullscreen() };",
					"}",
				].join("\n"),
				"utf8",
			);

			writeFileSync(
				join(tmpRoot, "src", "shared", "turn-session.ts"),
				[
					"interface SessionLike { getEntries: () => unknown[]; getBranch: () => unknown[] }",
					"export function readSnapshots(sm: SessionLike): unknown {",
					"\treturn { entries: sm.getEntries(), branch: sm.getBranch() };",
					"}",
				].join("\n"),
				"utf8",
			);

			const badDiagnostics = runOxlintJson(tmpRoot, ["src/features/demo/bad.ts"]);
			const cloneDiagnostics = badDiagnostics.filter(
				(d) => d.code === "pi-ui(no-raw-session-history-clone)",
			);
			const fullscreenDiagnostics = badDiagnostics.filter(
				(d) => d.code === "pi-ui(no-unmemoized-fullscreen-probe)",
			);
			expect(cloneDiagnostics).toHaveLength(4);
			expect(fullscreenDiagnostics).toHaveLength(4);

			const goodDiagnostics = runOxlintJson(tmpRoot, ["src/features/demo/good.ts"]);
			expect(goodDiagnostics).toEqual([]);

			const turnSessionDiagnostics = runOxlintJson(tmpRoot, ["src/shared/turn-session.ts"]).filter(
				(d) => d.code === "pi-ui(no-raw-session-history-clone)",
			);
			expect(turnSessionDiagnostics).toEqual([]);
		} finally {
			rmSync(tmpRoot, { recursive: true, force: true });
		}
	});

	it("respects lexical shadowing and let reassignment in no-unmemoized-fullscreen-probe", () => {
		const tmpRoot = mkdtempSync(join(realpathSync(tmpdir()), "pi-ui-fullscreen-scope-"));
		try {
			for (const linked of ["node_modules", "baselines", "scripts", "oxlint.config.ts"]) {
				symlinkSync(join(ROOT_DIR, linked), join(tmpRoot, linked));
			}
			mkdirSync(join(tmpRoot, "src", "features", "demo"), { recursive: true });

			writeFileSync(
				join(tmpRoot, "src", "features", "demo", "scoped-good.ts"),
				[
					"interface RuntimeLike { readonly isFullscreen: boolean }",
					"declare function getActiveHostRuntime(): RuntimeLike | undefined;",
					"export function scopedGood(): boolean {",
					"\tconst rt = getActiveHostRuntime();",
					"\tvoid rt;",
					"\tfunction helper(rt: { isFullscreen: boolean }): boolean {",
					"\t\treturn rt.isFullscreen;",
					"\t}",
					"\tlet innerVal = false;",
					"\t{",
					"\t\tconst rt = { isFullscreen: false };",
					"\t\tinnerVal = rt.isFullscreen;",
					"\t}",
					"\tlet mutableRt: { isFullscreen?: boolean } | undefined = getActiveHostRuntime();",
					"\tmutableRt = { isFullscreen: false };",
					"\treturn helper({ isFullscreen: false }) || innerVal || Boolean(mutableRt.isFullscreen);",
					"}",
				].join("\n"),
				"utf8",
			);

			writeFileSync(
				join(tmpRoot, "src", "features", "demo", "scoped-bad.ts"),
				[
					"interface RuntimeLike { readonly isFullscreen: boolean }",
					"declare function getActiveHostRuntime(): RuntimeLike | undefined;",
					"declare function acquireHostRuntime(ctx: unknown): Promise<RuntimeLike | undefined>;",
					"export async function scopedBad(ctx: unknown): Promise<boolean> {",
					"\tconst direct = Boolean(getActiveHostRuntime()?.isFullscreen);",
					"\tconst acquired = await acquireHostRuntime(ctx);",
					"\tconst fromConst = Boolean(acquired?.isFullscreen);",
					"\tlet rt: { isFullscreen?: boolean } | undefined = getActiveHostRuntime();",
					"\trt = { isFullscreen: false };",
					"\tconst afterSafe = Boolean(rt.isFullscreen);",
					"\trt = await acquireHostRuntime(ctx);",
					"\tconst afterReacquire = Boolean(rt?.isFullscreen);",
					"\treturn direct || fromConst || afterSafe || afterReacquire;",
					"}",
				].join("\n"),
				"utf8",
			);

			const goodDiagnostics = runOxlintJson(tmpRoot, ["src/features/demo/scoped-good.ts"]).filter(
				(d) => d.code === "pi-ui(no-unmemoized-fullscreen-probe)",
			);
			expect(goodDiagnostics).toEqual([]);

			const badDiagnostics = runOxlintJson(tmpRoot, ["src/features/demo/scoped-bad.ts"]).filter(
				(d) => d.code === "pi-ui(no-unmemoized-fullscreen-probe)",
			);
			expect(badDiagnostics).toHaveLength(3);

			writeFileSync(
				join(tmpRoot, "src", "features", "demo", "scoped-rhs-var.ts"),
				[
					"interface RuntimeLike { readonly isFullscreen: boolean }",
					"declare function getActiveHostRuntime(): RuntimeLike | undefined;",
					"export function scopedRhsAndVar(): boolean {",
					"\tvar hoistedRt = getActiveHostRuntime();",
					"\tvar hoistedRt;",
					"\tconst badHoisted = Boolean(hoistedRt?.isFullscreen);",
					"\tlet rhsRt: { isFullscreen?: boolean } | undefined = getActiveHostRuntime();",
					"\trhsRt = rhsRt?.isFullscreen ? { isFullscreen: false } : { isFullscreen: false };",
					"\tconst afterRhsSafe = Boolean(rhsRt.isFullscreen);",
					"\tvar redeclRhs = getActiveHostRuntime();",
					"\tvar redeclRhs = redeclRhs?.isFullscreen ? undefined : undefined;",
					"\treturn badHoisted || afterRhsSafe || Boolean(redeclRhs);",
					"}",
				].join("\n"),
				"utf8",
			);

			const rhsVarDiagnostics = runOxlintJson(tmpRoot, [
				"src/features/demo/scoped-rhs-var.ts",
			]).filter((d) => d.code === "pi-ui(no-unmemoized-fullscreen-probe)");
			expect(rhsVarDiagnostics).toHaveLength(3);
		} finally {
			rmSync(tmpRoot, { recursive: true, force: true });
		}
	});

	it("isolates StaticBlock, TSModuleBlock, SwitchStatement discriminant, and param default scopes", () => {
		const tmpRoot = mkdtempSync(join(realpathSync(tmpdir()), "pi-ui-scope-boundaries-"));
		try {
			for (const linked of ["node_modules", "baselines", "scripts", "oxlint.config.ts"]) {
				symlinkSync(join(ROOT_DIR, linked), join(tmpRoot, linked));
			}
			mkdirSync(join(tmpRoot, "src", "features", "demo"), { recursive: true });

			writeFileSync(
				join(tmpRoot, "src", "features", "demo", "static-and-namespace.ts"),
				[
					"interface RuntimeLike { readonly isFullscreen: boolean }",
					"declare function getActiveHostRuntime(): RuntimeLike | undefined;",
					"export const rt = getActiveHostRuntime();",
					"export class StaticHolder {",
					"\tstatic {",
					"\t\tvar rt = { isFullscreen: false };",
					"\t\tconst safeStatic = rt.isFullscreen;",
					"\t\tvoid safeStatic;",
					"\t}",
					"}",
					"export namespace DemoNs {",
					"\tvar rt = { isFullscreen: false };",
					"\texport const safeNs = rt.isFullscreen;",
					"}",
					"export const badOuterAfterBlocks = Boolean(rt?.isFullscreen);",
				].join("\n"),
				"utf8",
			);

			const staticNsDiagnostics = runOxlintJson(tmpRoot, [
				"src/features/demo/static-and-namespace.ts",
			]).filter((d) => d.code === "pi-ui(no-unmemoized-fullscreen-probe)");
			expect(staticNsDiagnostics).toHaveLength(1);

			writeFileSync(
				join(tmpRoot, "src", "features", "demo", "switch-discriminant.ts"),
				[
					"interface RuntimeLike { readonly isFullscreen: boolean }",
					"declare function getActiveHostRuntime(): RuntimeLike | undefined;",
					"export function probeSwitch(): boolean {",
					"\tconst rt = getActiveHostRuntime();",
					"\tswitch (rt?.isFullscreen) {",
					"\t\tcase true:",
					"\t\t\treturn Boolean(rt.isFullscreen);",
					"\t\tdefault:",
					"\t\t\tconst rt = { isFullscreen: false };",
					"\t\t\treturn rt.isFullscreen;",
					"\t}",
					"}",
				].join("\n"),
				"utf8",
			);

			const switchDiagnostics = runOxlintJson(tmpRoot, [
				"src/features/demo/switch-discriminant.ts",
			]).filter((d) => d.code === "pi-ui(no-unmemoized-fullscreen-probe)");
			expect(switchDiagnostics).toHaveLength(1);

			writeFileSync(
				join(tmpRoot, "src", "features", "demo", "param-default-var.ts"),
				[
					"interface RuntimeLike { readonly isFullscreen: boolean }",
					"declare function getActiveHostRuntime(): RuntimeLike | undefined;",
					"export function probeDefault(flag = getActiveHostRuntime() ? true : false): boolean {",
					"\tconst rt = getActiveHostRuntime();",
					"\tfunction inner(probe = rt?.isFullscreen): boolean {",
					"\t\tvar rt = { isFullscreen: false };",
					"\t\treturn Boolean(probe) || rt.isFullscreen;",
					"\t}",
					"\treturn flag || inner();",
					"}",
				].join("\n"),
				"utf8",
			);

			const paramDefaultDiagnostics = runOxlintJson(tmpRoot, [
				"src/features/demo/param-default-var.ts",
			]).filter((d) => d.code === "pi-ui(no-unmemoized-fullscreen-probe)");
			expect(paramDefaultDiagnostics).toHaveLength(1);
		} finally {
			rmSync(tmpRoot, { recursive: true, force: true });
		}
	});
});
