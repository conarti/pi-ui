#!/usr/bin/env node
/**
 * Mechanically verifies `/deliver` acceptance artifacts (`spec-brief.md` + `proof.md` or PR body)
 * and `ADR-0009` bugfix test-lock invariants before pushing or approving a PR.
 *
 * Usage:
 *   node .agents/skills/deliver/scripts/verify-proof.mjs \
 *     --dir /tmp/pi-ui-acceptance-<slug> [--worktree <path>] [--base origin/main] [--pr-title "..."] [--json]
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REQUIRED_SECTIONS = [
	{ heading: /^##\s+Summary\b/im, label: "## Summary" },
	{ heading: /^##\s+TUI Proof\b/im, label: "## TUI Proof" },
	{ heading: /^##\s+Decisions\b/im, label: "## Decisions" },
	{ heading: /^##\s+Checks\b/im, label: "## Checks" },
];

function extractMarkdownSection(markdown, sectionTitle) {
	const lines = markdown.split(/\r?\n/);
	const headerRe = new RegExp(`^##\\s+${sectionTitle}\\b`, "i");
	let startIdx = -1;
	for (let i = 0; i < lines.length; i += 1) {
		if (headerRe.test(lines[i])) {
			startIdx = i + 1;
			break;
		}
	}
	if (startIdx === -1) return null;
	const bodyLines = [];
	for (let i = startIdx; i < lines.length; i += 1) {
		if (/^##\s+\S/.test(lines[i])) break;
		bodyLines.push(lines[i]);
	}
	return bodyLines.join("\n").trim();
}

export function validateProofMarkdown(markdown, label = "proof.md") {
	const issues = [];
	if (typeof markdown !== "string" || markdown.trim().length === 0) {
		return [`${label}: empty or missing content`];
	}

	for (const section of REQUIRED_SECTIONS) {
		if (!section.heading.test(markdown)) {
			issues.push(`${label}: missing required section "${section.label}"`);
		}
	}

	const tuiBody = extractMarkdownSection(markdown, "TUI Proof");
	if (tuiBody !== null) {
		const hasCodeFence = /```[\s\S]{10,}?```/.test(tuiBody);
		const hasNonVisualTag = /\[non-visual slice:\s*[^\]]+\]/i.test(tuiBody);
		if (!hasCodeFence && !hasNonVisualTag) {
			issues.push(
				`${label}: "## TUI Proof" must include a fenced screen capture block (\`\`\`text ... \`\`\`) or an explicit "[non-visual slice: <reason>]" tag`,
			);
		}
	}

	const decisionsBody = extractMarkdownSection(markdown, "Decisions");
	if (decisionsBody !== null) {
		if (!/^[-*]\s+\S+/m.test(decisionsBody)) {
			issues.push(
				`${label}: "## Decisions" must contain at least one bullet ("- <decision>" or "- None (followed spec-brief verbatim).")`,
			);
		}
	}

	return issues;
}

export function verifyAcceptanceArtifacts(options = {}) {
	const acceptanceDir = options.acceptanceDir ? resolve(options.acceptanceDir) : null;
	const worktree = resolve(options.worktree ?? process.cwd());
	const baseRef = options.baseRef ?? "origin/main";
	const prTitle = options.prTitle ?? "";
	const prBody = options.prBody ?? null;

	const issues = [];
	let specBriefPath = null;
	let proofPath = null;

	if (acceptanceDir) {
		specBriefPath = join(acceptanceDir, "spec-brief.md");
		proofPath = join(acceptanceDir, "proof.md");
		if (!existsSync(specBriefPath)) {
			issues.push(`spec-brief.md missing at ${specBriefPath}`);
		} else if (readFileSync(specBriefPath, "utf8").trim().length < 40) {
			issues.push(`spec-brief.md at ${specBriefPath} is unexpectedly empty`);
		}

		if (existsSync(proofPath)) {
			issues.push(...validateProofMarkdown(readFileSync(proofPath, "utf8"), "proof.md"));
		} else if (!prBody) {
			issues.push(`proof.md missing at ${proofPath}`);
		}
	}

	if (prBody !== null) {
		issues.push(...validateProofMarkdown(prBody, "PR body"));
	}

	const scratchDir = join(worktree, "tests", ".scratch");
	if (existsSync(scratchDir)) {
		try {
			const trackedScratch = execFileSync(
				"git",
				["ls-files", "--", "tests/.scratch"],
				{ cwd: worktree, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
			).trim();
			if (trackedScratch) {
				issues.push(`tests/.scratch files must never be git-tracked: ${trackedScratch}`);
			}
		} catch {
			// Ignore if worktree is not a git directory during unit tests.
		}
	}

	const checkStandardsPath = join(worktree, "scripts", "check-standards.mjs");
	if (existsSync(checkStandardsPath) && options.runStandardsCheck !== false) {
		try {
			const args = [checkStandardsPath, "--bugfix-pr", baseRef];
			if (prTitle) args.push("--pr-title", prTitle);
			if (options.allowTestEdits) args.push("--allow-test-edits");
			if (options.allowHarnessEdits) args.push("--allow-harness-edits");
			execFileSync(process.execPath, args, {
				cwd: worktree,
				encoding: "utf8",
				stdio: ["ignore", "pipe", "pipe"],
			});
		} catch (err) {
			const stderr = err?.stderr ? String(err.stderr).trim() : String(err.message ?? err);
			issues.push(`check-standards failed: ${stderr}`);
		}
	}

	return {
		ok: issues.length === 0,
		acceptanceDir,
		specBriefPath: specBriefPath && existsSync(specBriefPath) ? specBriefPath : null,
		proofPath: proofPath && existsSync(proofPath) ? proofPath : null,
		issues,
	};
}

const isMain =
	process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
	const args = process.argv.slice(2);
	const readFlag = (flag) => {
		const idx = args.indexOf(flag);
		return idx !== -1 && args[idx + 1] ? args[idx + 1] : undefined;
	};
	const asJson = args.includes("--json");
	const result = verifyAcceptanceArtifacts({
		acceptanceDir: readFlag("--dir"),
		worktree: readFlag("--worktree") ?? process.cwd(),
		baseRef: readFlag("--base") ?? "origin/main",
		prTitle: readFlag("--pr-title") ?? "",
		allowTestEdits: args.includes("--allow-test-edits"),
		allowHarnessEdits: args.includes("--allow-harness-edits"),
	});

	if (asJson) {
		process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
	} else if (result.ok) {
		process.stdout.write("[verify-proof] PASS: spec-brief, TUI proof, Decisions, Checks, and standards verified.\n");
	} else {
		for (const issue of result.issues) {
			process.stderr.write(`[verify-proof] FAIL: ${issue}\n`);
		}
	}
	process.exit(result.ok ? 0 : 1);
}
