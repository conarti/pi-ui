import { describe, expect, it } from "vitest";
import {
	buildEditorOpenCommand,
	classifyMarkdownLinkTarget,
	findFilePathSpansInLine,
	parseFilePathReference,
} from "../src/shared/link-targets.ts";
import {
	serializeMarkdownTableToCsv,
	serializeMarkdownTableToMd,
	serializeMarkdownTableToTsv,
	stripBlockquoteMarkers,
	type MarkdownTableToken,
} from "../src/shared/markdown-serializers.ts";
import { projectBranchTurns } from "../src/shared/turn-session.ts";
import {
	extractSkillInvocations,
	formatTranscriptTimestamp,
	formatTurnTime,
	shortenSkillPath,
} from "../src/shared/turn-skill-format.ts";
import {
	classifyBlockActionMeta,
	resolveMarkdownMouseOutcome,
} from "../src/features/transcript/markdown-actions.ts";
import {
	extractAssistantThinkingRuns,
	shouldRenderThinkingRun,
} from "../src/features/transcript/thinking-core.ts";

describe("formatTurnTime", () => {
	const now = new Date(2026, 10, 26, 12, 0);

	it("formats current-year timestamps as D MMM, HH:MM and prior-year as D MMM YYYY, HH:MM in datetime mode", () => {
		const sameYear = new Date(2026, 10, 25, 19, 56).getTime();
		const priorYear = new Date(2025, 10, 25, 19, 56).getTime();
		expect(formatTurnTime(sameYear, { mode: "datetime", now })).toBe("25 Nov, 19:56");
		expect(formatTurnTime(priorYear, { mode: "datetime", now })).toBe("25 Nov 2025, 19:56");
	});

	it("formats time-only and off modes accurately", () => {
		const ts = new Date(2026, 10, 25, 9, 5).getTime();
		expect(formatTurnTime(ts, { mode: "time", now })).toBe("09:05");
		expect(formatTurnTime(ts, { mode: "off", now })).toBe("");
	});
});

describe("extractSkillInvocations", () => {
	it("extracts <skill> XML with user message into Skill Chip metadata, /skill:<name> copy text, and /<skill> · <text> preview", () => {
		const raw = [
			'<skill name="tdd" location="/repo/.agents/skills/tdd/SKILL.md">',
			"References are relative to /repo/.agents/skills/tdd.",
			"",
			"# Test-Driven Development",
			"Red before green.",
			"</skill>",
			"",
			"Implement the parser cleanly",
		].join("\n");

		const res = extractSkillInvocations(raw, { cwd: "/repo" });
		expect(res.skills).toHaveLength(1);
		expect(res.skills[0]).toMatchObject({
			name: "tdd",
			location: "/repo/.agents/skills/tdd/SKILL.md",
			shortLocation: ".agents/skills/tdd/SKILL.md",
			body: "# Test-Driven Development\nRed before green.",
			lineCount: 2,
		});
		expect(res.userText).toBe("Implement the parser cleanly");
		expect(res.cleanCopyText).toBe("/skill:tdd Implement the parser cleanly");
		expect(res.previewText).toBe("/tdd · Implement the parser cleanly");
	});

	it("preserves literal skill XML in a fenced example after a leading invocation", () => {
		const example = 'Show this example:\n```xml\n<skill name="demo">literal</skill>\n```';
		expect(extractSkillInvocations(example).cleanCopyText).toBe(example);
		const prompt = `<skill name="tdd">Use tests</skill>\n\n${example}`;
		const extracted = extractSkillInvocations(prompt);
		expect(extracted.skills.map(({ name }) => name)).toEqual(["tdd"]);
		expect(extracted.cleanCopyText).toBe(`/skill:tdd ${example}`);
	});

	it("handles skill-only invocations and multiple skills without leaving XML wrappers", () => {
		const single = '<skill name="grilling" location="/tmp/grilling/SKILL.md">\nAsk hard questions.\n</skill>';
		const resSingle = extractSkillInvocations(single, { cwd: "/repo" });
		expect(resSingle.skills).toHaveLength(1);
		expect(resSingle.userText).toBe("");
		expect(resSingle.cleanCopyText).toBe("/skill:grilling");
		expect(resSingle.previewText).toBe("/grilling");

		const multi =
			'<skill name="tdd" location="/repo/a/SKILL.md">\nA\n</skill>\n<skill name="code-review" location="/repo/b/SKILL.md">\nB\n</skill>\n\nCheck diff';
		const resMulti = extractSkillInvocations(multi, { cwd: "/repo" });
		expect(resMulti.skills.map((s) => s.name)).toEqual(["tdd", "code-review"]);
		expect(resMulti.cleanCopyText).toBe("/skill:tdd /skill:code-review Check diff");
		expect(resMulti.previewText).toBe("/tdd /code-review · Check diff");
	});

	it("shortens paths relative to cwd cleanly", () => {
		expect(shortenSkillPath("/repo/.agents/skills/tdd/SKILL.md", "/repo")).toBe(
			".agents/skills/tdd/SKILL.md",
		);
		expect(shortenSkillPath("/outside/path/SKILL.md", "/repo")).toBe("/outside/path/SKILL.md");
	});
});

describe("projectBranchTurns (canonical Turn projection)", () => {
	const now = new Date(2026, 10, 26, 12, 0);

	it("projects canonical reconstructedPrompt, skills, previewText, title, and formattedTime via injected reconstructPrompt", () => {
		const ts = new Date(2026, 10, 25, 19, 56).getTime();
		const entries = [
			{
				type: "message",
				id: "u1",
				message: {
					role: "user",
					timestamp: ts,
					content:
						'<skill name="tdd" location="/repo/.agents/skills/tdd/SKILL.md">\nRed before green.\n</skill>\n\nExpanded paste body',
				},
			},
			{
				type: "message",
				id: "a1",
				message: { role: "assistant", content: "Done." },
			},
		];

		const reconstructCalls: Array<{ raw: string; id?: string; cwd?: string }> = [];
		const turns = projectBranchTurns(entries, {
			cwd: "/repo",
			timestampMode: "datetime",
			now,
			reconstructPrompt: (raw, opts) => {
				reconstructCalls.push({ raw, id: opts?.messageId, cwd: opts?.cwd });
				return "[📋 Pasted #1 · 5 lines]";
			},
		});

		expect(turns).toHaveLength(1);
		expect(reconstructCalls).toHaveLength(1);
		expect(reconstructCalls[0]).toMatchObject({ raw: "Expanded paste body", id: "u1", cwd: "/repo" });
		expect(turns[0]).toMatchObject({
			id: "u1",
			ordinal: 1,
			userBodyText: "[📋 Pasted #1 · 5 lines]",
			reconstructedPrompt: "/tdd · [📋 Pasted #1 · 5 lines]",
			previewText: "/tdd · [📋 Pasted #1 · 5 lines]",
			title: "/tdd · [📋 Pasted #1 · 5 lines]",
			formattedTime: "25 Nov, 19:56",
		});
		expect(turns[0]!.skills).toHaveLength(1);
		expect(turns[0]!.skills[0]).toMatchObject({
			name: "tdd",
			shortLocation: ".agents/skills/tdd/SKILL.md",
		});
	});

	it("respects datetime, time, and off timestamp modes and preserves sequential ordinals across compaction", () => {
		const t1 = new Date(2026, 10, 25, 9, 5).getTime();
		const t2 = new Date(2025, 10, 25, 14, 30).getTime();
		const entries = [
			{ type: "message", id: "u1", message: { role: "user", timestamp: t1, content: "Before compaction" } },
			{ type: "compaction", id: "cmp-1", summary: "Summary", firstKeptEntryId: "u2" },
			{ type: "message", id: "u2", message: { role: "user", timestamp: t2, content: "After \x1b[31mcompaction\x1b[0m" } },
			{ type: "message", id: "u-empty", message: { role: "user", timestamp: t2, content: "   " } },
		];

		const datetimeTurns = projectBranchTurns(entries, { timestampMode: "datetime", now });
		expect(datetimeTurns.map((turn) => [turn.id, turn.ordinal, turn.formattedTime, turn.previewText])).toEqual([
			["u1", 1, "25 Nov, 09:05", "Before compaction"],
			["u2", 2, "25 Nov 2025, 14:30", "After compaction"],
		]);

		const timeTurns = projectBranchTurns(entries, { timestampMode: "time", now });
		expect(timeTurns.map((turn) => turn.formattedTime)).toEqual(["09:05", "14:30"]);

		const offTurns = projectBranchTurns(entries, { timestampMode: "off", now });
		expect(offTurns.map((turn) => turn.formattedTime)).toEqual(["", ""]);
		expect(formatTranscriptTimestamp(t1, "time", now)).toBe("09:05");
	});
});

describe("markdown-serializers (table TSV/CSV/MD and blockquote strip)", () => {
	const sampleTable: MarkdownTableToken = {
		align: ["left", "center", "right"],
		header: [
			{ text: "Tool", tokens: [{ type: "text", text: "Tool" }] },
			{ text: "Notes", tokens: [{ type: "text", text: "Notes" }] },
			{ text: "Count", tokens: [{ type: "text", text: "Count" }] },
		],
		rows: [
			[
				{ text: "`read`", tokens: [{ type: "codespan", text: "read" }] },
				{ text: 'Reads "files", fast', tokens: [{ type: "text", text: 'Reads "files", fast' }] },
				{ text: "12", tokens: [{ type: "text", text: "12" }] },
			],
			[
				{ text: "**edit**", tokens: [{ type: "strong", text: "edit", tokens: [{ type: "text", text: "edit" }] }] },
				{
					text: "See [docs](https://pi.dev) | v2",
					tokens: [
						{ type: "text", text: "See " },
						{ type: "link", text: "docs", href: "https://pi.dev", tokens: [{ type: "text", text: "docs" }] },
						{ type: "text", text: " | v2" },
					],
				},
				{ text: "4", tokens: [{ type: "text", text: "4" }] },
			],
		],
	};

	it("serializes Markdown tables into valid TSV, RFC 4180 CSV, and GFM Markdown", () => {
		expect(serializeMarkdownTableToTsv(sampleTable)).toBe(
			[
				"Tool\tNotes\tCount",
				'read\tReads "files", fast\t12',
				"edit\tSee docs | v2\t4",
			].join("\n"),
		);

		expect(serializeMarkdownTableToCsv(sampleTable)).toBe(
			[
				"Tool,Notes,Count",
				'read,"Reads ""files"", fast",12',
				"edit,See docs | v2,4",
			].join("\n"),
		);

		expect(serializeMarkdownTableToMd(sampleTable)).toBe(
			[
				"| Tool | Notes | Count |",
				"| :--- | :---: | ---: |",
				'| `read` | Reads "files", fast | 12 |',
				"| **edit** | See [docs](https://pi.dev) \\| v2 | 4 |",
			].join("\n"),
		);
	});

	it("strips leading > markers from blockquotes while preserving Markdown formatting, links, and nested quotes", () => {
		const raw = [
			"> **Important**: review [Pi docs](https://pi.dev) and `pi-ui.json`.",
			">",
			"> > Nested citation line",
		].join("\n");
		expect(stripBlockquoteMarkers(raw)).toBe(
			[
				"**Important**: review [Pi docs](https://pi.dev) and `pi-ui.json`.",
				"",
				"> Nested citation line",
			].join("\n"),
		);

		expect(stripBlockquoteMarkers(">\n>   ")).toBe("");
	});
});

describe("link-targets (hidden URLs, file path:line[:col], and editor command builder)", () => {
	it("parses file paths with optional :line and :col while rejecting clock times and prose ratios", () => {
		const res1 = parseFilePathReference("src/shared/i18n.ts:42:7", {
			cwd: "/repo",
			checkExists: () => false,
		});
		expect(res1).toMatchObject({
			kind: "path",
			rawPath: "src/shared/i18n.ts",
			resolvedPath: "/repo/src/shared/i18n.ts",
			line: 42,
			column: 7,
			copyText: "src/shared/i18n.ts:42:7",
		});

		const res2 = parseFilePathReference("package.json", {
			cwd: "/repo",
			checkExists: (p) => p === "/repo/package.json",
		});
		expect(res2).toMatchObject({
			kind: "path",
			rawPath: "package.json",
			resolvedPath: "/repo/package.json",
			copyText: "package.json",
		});

		expect(parseFilePathReference("19:56", { cwd: "/repo", checkExists: () => false })).toBeUndefined();
		expect(parseFilePathReference("and/or", { cwd: "/repo", checkExists: () => false })).toBeUndefined();
		expect(
			parseFilePathReference("https://pi.dev/docs", { cwd: "/repo", checkExists: () => false }),
		).toBeUndefined();
	});

	it("classifies hidden Markdown links [text](url) and local file links cleanly", () => {
		expect(
			classifyMarkdownLinkTarget("https://github.com/conarti/pi-ui", "pi-ui repo", {
				cwd: "/repo",
				checkExists: () => false,
			}),
		).toMatchObject({
			kind: "url",
			url: "https://github.com/conarti/pi-ui",
			copyText: "https://github.com/conarti/pi-ui",
		});

		expect(
			classifyMarkdownLinkTarget("src/index.ts#L18", "entry point", {
				cwd: "/repo",
				checkExists: () => false,
			}),
		).toMatchObject({
			kind: "path",
			rawPath: "src/index.ts",
			line: 18,
			copyText: "src/index.ts:18",
		});
	});

	it("finds accurate column spans for local file paths in rendered lines", () => {
		const spans = findFilePathSpansInLine("Inspect src/shared/ansi.ts:120 and `README.md:4` next.", {
			cwd: "/repo",
			checkExists: (p) => p.endsWith("README.md"),
		});
		expect(spans).toHaveLength(2);
		expect(spans[0]!.target.copyText).toBe("src/shared/ansi.ts:120");
		expect(spans[0]!.xStart).toBe("Inspect ".length);
		expect(spans[1]!.target.copyText).toBe("README.md:4");
	});

	it("builds $VISUAL/$EDITOR launch commands with :line support for GUI and terminal editors", () => {
		expect(buildEditorOpenCommand("code --reuse-window", "/repo/a.ts", { line: 42, column: 3 })).toEqual({
			command: "code",
			args: ["--reuse-window", "-g", "/repo/a.ts:42:3"],
		});
		expect(buildEditorOpenCommand("nvim", "/repo/a.ts", { line: 42 })).toEqual({
			command: "nvim",
			args: ["+42", "/repo/a.ts"],
		});
		expect(buildEditorOpenCommand("zed", "/repo/a.ts", { line: 10 })).toEqual({
			command: "zed",
			args: ["/repo/a.ts:10"],
		});
		expect(buildEditorOpenCommand("", "/repo/a.ts", { line: 10 })).toBeUndefined();
	});

	it("strips blocking wait flags for GUI editors while keeping terminal editor flags intact", () => {
		expect(buildEditorOpenCommand("code --wait", "/repo/a.ts", { line: 42, column: 3 })).toEqual({
			command: "code",
			args: ["-g", "/repo/a.ts:42:3"],
		});
		expect(buildEditorOpenCommand("cursor -w --reuse-window", "/repo/a.ts", { line: 7 })).toEqual({
			command: "cursor",
			args: ["--reuse-window", "-g", "/repo/a.ts:7"],
		});
		expect(buildEditorOpenCommand("zed --wait", "/repo/a.ts", { line: 10 })).toEqual({
			command: "zed",
			args: ["/repo/a.ts:10"],
		});
		expect(buildEditorOpenCommand("subl -w", "/repo/a.ts", { line: 10 })).toEqual({
			command: "subl",
			args: ["/repo/a.ts:10"],
		});
		expect(buildEditorOpenCommand("open -W -a Cursor", "/repo/a.ts")).toEqual({
			command: "open",
			args: ["-a", "Cursor", "/repo/a.ts"],
		});
		expect(buildEditorOpenCommand("nvim -u NONE", "/repo/a.ts", { line: 5 })).toEqual({
			command: "nvim",
			args: ["-u", "NONE", "+5", "/repo/a.ts"],
		});
	});
});

describe("transcript pure thinking & markdown action seams", () => {
	it("groups contiguous thinking blocks into runs and gates redacted or hidden runs accurately", () => {
		const runs = extractAssistantThinkingRuns([
			{ type: "thinking", thinking: "Step A", redacted: false },
			{ type: "thinking", thinking: "Step B", redacted: false },
			{ type: "text", text: "Interim answer" },
			{ type: "thinking", thinking: "", redacted: true },
		]);
		expect(runs).toHaveLength(2);
		expect(runs[0]).toMatchObject({
			runIndex: 0,
			startIdx: 0,
			endIdx: 2,
			joinedText: "Step A\n\nStep B",
			hasVisibleParts: true,
			allRedacted: false,
			hasSubsequentContent: true,
		});
		expect(runs[1]).toMatchObject({
			runIndex: 1,
			startIdx: 3,
			endIdx: 4,
			hasVisibleParts: false,
			allRedacted: true,
			hasSubsequentContent: false,
		});

		expect(
			shouldRenderThinkingRun({
				run: runs[1]!,
				activelyThinkingNow: true,
				isExpanded: false,
				hideThinkingBlock: false,
				hasOverride: false,
				hiddenLabel: "Thinking...",
			}),
		).toBe(false);
		expect(
			shouldRenderThinkingRun({
				run: runs[0]!,
				activelyThinkingNow: false,
				isExpanded: false,
				hideThinkingBlock: true,
				hasOverride: false,
				hiddenLabel: "   ",
			}),
		).toBe(false);
	});

	it("classifies code/table/blockquote action zones and distinguishes plain vs modified link clicks", () => {
		const inlineCode = classifyBlockActionMeta({ type: "code", lang: "", text: "npm test" }, 0, 60);
		expect(inlineCode?.kind).toBe("code-inline-hover");

		const fencedTs = classifyBlockActionMeta(
			{ type: "code", lang: "ts", text: "const a = 1;" },
			3,
			60,
		);
		expect(fencedTs).toMatchObject({
			kind: "code-footer",
			lang: "ts",
			actionOffset: 3,
		});

		const linkTarget = {
			kind: "url" as const,
			url: "https://pi.dev",
			displayTarget: "https://pi.dev",
			copyText: "https://pi.dev",
		};
		const plainClick = resolveMarkdownMouseOutcome({
			event: {
				type: "click",
				button: "left",
				shift: false,
				alt: false,
				ctrl: false,
				x: 6,
				y: 2,
				screenX: 10,
				screenY: 8,
				width: 80,
				height: 10,
			},
			zones: [],
			linkHits: [{ y: 2, xStart: 4, xEnd: 12, fromOsc8: true, target: linkTarget }],
			hoveredAction: null,
			copiedAction: null,
		});
		expect(plainClick).toEqual({
			kind: "toggle-link-popup",
			target: linkTarget,
			screenX: 10,
			screenY: 8,
		});

		const modifiedClick = resolveMarkdownMouseOutcome({
			event: {
				type: "click",
				button: "left",
				shift: false,
				alt: true,
				ctrl: false,
				x: 6,
				y: 2,
				screenX: 10,
				screenY: 8,
				width: 80,
				height: 10,
			},
			zones: [],
			linkHits: [{ y: 2, xStart: 4, xEnd: 12, fromOsc8: true, target: linkTarget }],
			hoveredAction: null,
			copiedAction: null,
		});
		expect(modifiedClick).toEqual({ kind: "open-link", target: linkTarget });
	});
});
