import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	checkBugfixTestLock,
	checkComplexityRatchet,
	checkRepositoryStandards,
	findDisallowedCloseGlyphLines,
	findSingleLineCommentLines,
	findTestAntiMockViolations,
	parseBugfixTestDiffViolations,
	validateCommitMessage,
} from "../scripts/check-standards.mjs";

describe("check-standards mechanical guardrails", () => {
	it("detects single-line comments while ignoring URLs, strings, templates, regexes, and block comments", () => {
		const sample = [
			'const url = "https://example.com/a//b";',
			"const tpl = `prefix ${/* block // inside */ 'http://ok'} // not-comment-no: wait`;",
			"const cleanTpl = `http://inside-template/${1 + 2}/path`;",
			"const rx = /^https:\\/\\/foo\\/\\/bar/gi;",
			"/* Блочный комментарий с // внутри не считается нарушением */",
			"const bad = 42; // нарушение",
		].join("\n");

		expect(findSingleLineCommentLines(sample)).toEqual([6]);
	});

	it("handles single-line comments inside template literal expressions", () => {
		const sample = [
			"const value = `${",
			"  1 + 1 // внутри интерполяции это реальный однострочный комментарий",
			"}`;",
		].join("\n");

		expect(findSingleLineCommentLines(sample)).toEqual([2]);
	});

	it("validates commit messages against prohibited trailers and typography", () => {
		expect(
			validateCommitMessage("feat(viewport): add terminal screen snapshot helper\n\n# git comment — ignored"),
		).toEqual([]);

		expect(
			validateCommitMessage("feat: bad title\n\nCo-Authored-By: Someone <a@b.com>"),
		).toContain("Commit message contains prohibited Co-Authored-By trailer");

		expect(
			validateCommitMessage("feat: title \u2014 with em-dash"),
		).toContain("Commit message contains prohibited em-dash or en-dash");

		expect(
			validateCommitMessage("feat: title -- with double hyphen"),
		).toContain("Commit message contains prohibited double hyphen in prose");
	});

	it("flags banned TUI casts, overlayStack access, direct handleMouse calls, and fake-host imports while ignoring comments and non-import literals", () => {
		const integrationSample = [
			'import { FakeTui } from "./harness/fake-tui.ts";',
			'import "./harness/extension-harness.ts";',
			'import { setHostRuntimeAdapter, type HostRuntimeAdapter } from "../src/shared/host-runtime.ts";',
			"const castTui = raw as unknown as TUI;",
			"const viaHelper = harness.tui.asTui();",
			"const stack = tui.overlayStack;",
			'const bracketStack = tui["overlayStack"];',
			"component.handleMouse(event);",
			"component.handleMouse?.(event);",
			'vi.mock("./harness/fake-theme.ts");',
			"optionalTarget?.handleMouse(event);",
			"const legacyOverlayCheck = tui.hasOverlayEntries;",
			"/* FakeTui tui.overlayStack tui.hasOverlayEntries comp.handleMouse(ev) raw as unknown as TUI */",
			'const safeLiteral = "FakeTui tui.overlayStack comp.handleMouse(ev) as unknown as TUI";',
			"const safeTemplate = `createExtensionHarness ${1 + 1} tui.overlayStack`;",
			"const safeRegex = /tui\\.overlayStack|comp\\.handleMouse\\(/g;",
		].join("\n");

		const violations = findTestAntiMockViolations(integrationSample);
		const byLine = new Map<number, string[]>();
		for (const v of violations) {
			const list = byLine.get(v.line) ?? [];
			list.push(v.message);
			byLine.set(v.line, list);
		}

		expect(byLine.get(1)?.some((m) => m.includes("fake-tui"))).toBe(true);
		expect(byLine.get(1)?.some((m) => m.includes("FakeTui"))).toBe(true);
		expect(byLine.get(2)?.some((m) => m.includes("extension-harness"))).toBe(true);
		expect(byLine.get(3)?.some((m) => m.includes("setHostRuntimeAdapter"))).toBe(true);
		expect(byLine.get(4)?.some((m) => m.includes("as unknown as TUI"))).toBe(true);
		expect(byLine.get(5)?.some((m) => m.includes("asTui"))).toBe(true);
		expect(byLine.get(6)?.some((m) => m.includes("overlayStack"))).toBe(true);
		expect(byLine.get(7)?.some((m) => m.includes("overlayStack"))).toBe(true);
		expect(byLine.get(8)?.some((m) => m.includes("handleMouse"))).toBe(true);
		expect(byLine.get(9)?.some((m) => m.includes("handleMouse"))).toBe(true);
		expect(byLine.get(10)?.some((m) => m.includes("fake-theme"))).toBe(true);
		expect(byLine.get(11)?.some((m) => m.includes("handleMouse"))).toBe(true);
		expect(byLine.get(12)?.some((m) => m.includes("hasOverlayEntries"))).toBe(true);
		expect(byLine.has(13)).toBe(false);
		expect(byLine.has(14)).toBe(false);
		expect(byLine.has(15)).toBe(false);
		expect(byLine.has(16)).toBe(false);

		const pureUnitViolations = findTestAntiMockViolations("widget.handleMouse(ev);\nconst bad = x as unknown as TUI;", {
			isPureUnit: true,
		});
		expect(pureUnitViolations.map((v) => v.line)).toEqual([2]);
	});

	it("fails checkRepositoryStandards if deleted fake-harness files or production adapter backdoors reappear", () => {
		const tmpRoot = mkdtempSync(join(tmpdir(), "pi-ui-standards-"));
		try {
			mkdirSync(join(tmpRoot, "src", "shared"), { recursive: true });
			mkdirSync(join(tmpRoot, "src", "features", "transcript"), { recursive: true });
			mkdirSync(join(tmpRoot, "tests", "harness"), { recursive: true });
			writeFileSync(
				join(tmpRoot, "package.json"),
				JSON.stringify({
					name: "@conarti/pi-ui",
					peerDependencies: {
						"@earendil-works/pi-ai": "*",
						"@earendil-works/pi-agent-core": "*",
						"@earendil-works/pi-coding-agent": "*",
						"@earendil-works/pi-tui": "*",
						typebox: "*",
					},
				}),
				"utf8",
			);
			writeFileSync(join(tmpRoot, "tests", "harness", "fake-tui.ts"), "export const x = 1;\n", "utf8");
			writeFileSync(
				join(tmpRoot, "src", "shared", "host-runtime.ts"),
				'export function setHostRuntimeAdapter(tui: { hasOverlayEntries?: boolean }) { return tui.hasOverlayEntries ? "[✕]" : "[×]"; }\n',
				"utf8",
			);
			writeFileSync(
				join(tmpRoot, "src", "features", "transcript", "bad-render-fs.ts"),
				'import { readFileSync } from "node:fs";\nexport const v = readFileSync;\n',
				"utf8",
			);
			writeFileSync(
				join(tmpRoot, "tests", "sample-integration.test.ts"),
				"const bad = raw as unknown as TUI;\ncomp.handleMouse(ev);\n",
				"utf8",
			);

			const errors = checkRepositoryStandards(tmpRoot);
			expect(errors.some((e) => e.includes("tests/harness/fake-tui.ts"))).toBe(true);
			expect(errors.some((e) => e.includes("setHostRuntimeAdapter"))).toBe(true);
			expect(errors.some((e) => e.includes("hasOverlayEntries"))).toBe(true);
			expect(errors.some((e) => e.includes('standardized close glyph "×"'))).toBe(true);
			expect(errors.some((e) => e.includes("bad-render-fs.ts") && e.includes("ADR-0008"))).toBe(true);
			expect(findDisallowedCloseGlyphLines('/* ✕ allowed in comment */\nconst ok = "[×]";\nconst bad = "[✕]";')).toEqual([3]);
			expect(errors.some((e) => e.includes("tests/sample-integration.test.ts:1:"))).toBe(true);
			expect(errors.some((e) => e.includes("tests/sample-integration.test.ts:2:"))).toBe(true);
		} finally {
			rmSync(tmpRoot, { recursive: true, force: true });
		}
	});

	it("flags disabled or focused test modifiers (.only, .skip, .todo) while ignoring comments and strings", () => {
		const sample = [
			'it.skip("silenced regression", () => {});',
			'describe.only("focused suite", () => {});',
			'test.todo("deferred check");',
			'/* it.skip("commented") describe.only("commented") */',
			'const text = "it.skip and test.only inside string literal";',
		].join("\n");

		const violations = findTestAntiMockViolations(sample, { isPureUnit: true });
		expect(violations.map((v) => v.line)).toEqual([1, 2, 3]);
		expect(violations[0]?.message).toContain("ADR-0009");
	});

	it("enforces bugfix test lock: allows adding regression tests while blocking edits to existing assertions or harness", () => {
		const pureAdditionAndBraceShiftDiff = [
			"diff --git a/tests/sticky-prompt.test.ts b/tests/sticky-prompt.test.ts",
			"--- a/tests/sticky-prompt.test.ts",
			"+++ b/tests/sticky-prompt.test.ts",
			"@@ -40 +40,5 @@",
			"-});",
			"+\tit(\"pins multiline prompt cleanly\", () => {",
			"+\t\texpect(1).toBe(1);",
			"+\t});",
			"+});",
			"diff --git a/tests/new-regression.test.ts b/tests/new-regression.test.ts",
			"new file mode 100644",
			"--- /dev/null",
			"+++ b/tests/new-regression.test.ts",
			"@@ -0,0 +1,4 @@",
			"+import { expect, it } from \"vitest\";",
			"+it(\"covers bug\", () => { expect(true).toBe(true); });",
		].join("\n");

		expect(parseBugfixTestDiffViolations(pureAdditionAndBraceShiftDiff)).toEqual([]);

		const tamperedDiff = [
			"diff --git a/tests/composer.test.ts b/tests/composer.test.ts",
			"--- a/tests/composer.test.ts",
			"+++ b/tests/composer.test.ts",
			"@@ -88 +88 @@",
			"-\t\texpect(draft).toBe(\"[chip] \");",
			"+\t\texpect(draft).toBe(\"[chip]\");",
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

	it("enforces complexity ratchet: bans uncommented empty catches, TS suppressions, oversized files, deep cross-feature imports, and new feature cycles", () => {
		const tmpRoot = mkdtempSync(join(tmpdir(), "pi-ui-ratchet-"));
		try {
			mkdirSync(join(tmpRoot, "src", "features", "alpha"), { recursive: true });
			mkdirSync(join(tmpRoot, "src", "features", "beta"), { recursive: true });
			writeFileSync(
				join(tmpRoot, "src", "features", "alpha", "index.ts"),
				[
					'import { inner } from "../beta/internal.ts";',
					"/* @ts-ignore prohibited */",
					"// @ts-expect-error prohibited",
					"export function runAlpha() {",
					"\ttry { inner(); } catch {}",
					"}",
					...Array.from({ length: 905 }, (_, idx) => `export const pad${idx} = ${idx};`),
				].join("\n"),
				"utf8",
			);
			writeFileSync(
				join(tmpRoot, "src", "features", "beta", "internal.ts"),
				'import { runAlpha } from "../alpha/index.ts";\nexport function inner() { return runAlpha; }\n',
				"utf8",
			);

			const errors = checkComplexityRatchet(tmpRoot);
			expect(errors.some((e) => e.includes("exceeding complexity ratchet ceiling"))).toBe(true);
			expect(errors.some((e) => e.includes('TypeScript suppression "@ts-ignore"'))).toBe(true);
			expect(errors.some((e) => e.includes('TypeScript suppression "@ts-expect-error"'))).toBe(true);
			expect(errors.some((e) => e.includes('silent uncommented "catch {}"'))).toBe(true);
			expect(errors.some((e) => e.includes("bypasses beta/index.ts public interface"))).toBe(true);
			expect(errors.some((e) => e.includes('new cyclic dependency "alpha <-> beta"'))).toBe(true);
		} finally {
			rmSync(tmpRoot, { recursive: true, force: true });
		}
	});

	it("passes repository-wide standards check on clean workspace", () => {
		expect(checkRepositoryStandards()).toEqual([]);
	});
});
