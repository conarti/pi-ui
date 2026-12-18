#!/usr/bin/env node
/**
 * Streaming JSONL session & git fact collector for `.agents/skills/retro/SKILL.md`.
 * Scans pre-compaction `--transcript` (if provided) plus recent Pi sessions for both
 * the primary `pi-ui` checkout and its Worktrunk worktrees under `~/.pi/agent/sessions/`.
 *
 * Usage:
 *   node .agents/skills/retro/scripts/collect-retro-facts.mjs \
 *     [--cwd <path>] [--transcript <path>] [--since-days 5] [--max-sessions 8] [--json]
 */
import { execFileSync } from "node:child_process";
import { createReadStream, existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const DEFAULT_SINCE_DAYS = 5;
const DEFAULT_MAX_SESSIONS = 8;
const DEFAULT_GIT_COMMITS_LIMIT = 25;
const USER_PREVIEW_MAX_CHARS = 280;
const HIGH_TURNS_THRESHOLD = 100;

const REMARK_OR_RETURN_PATTERN =
	/\?|почему|ошибк|косяк|баг|сломал|упал|падает|завис|не работает|нету\b|не так|переделай|поправ|исправ|замечан|возврат|уперс|упёрс|лимит|крив|криво|плох|wrong|broken|regress|revert|fix this|NEEDS_FIX|\bFIX\b/i;

const SUBAGENT_SETTLED_PATTERN =
	/Background Subagent run `([^`]+)` settled with status `([^`]+)` \(([^)]+)\)/;

const NEEDS_FIX_PATTERN = /\bNEEDS_FIX\b/;
const PR_OR_MR_PATTERN = /(?:#|!)(\d{1,6})\b/;

export function encodeSessionCwd(cwd) {
	const trimmed = cwd.replace(/^[/\\]+|[/\\]+$/g, "");
	const encoded = trimmed.replace(/[/\\:.]/g, "-");
	return `--${encoded}--`;
}

export function resolvePrimaryRepoRoot(cwd) {
	try {
		const commonDir = execFileSync("git", ["rev-parse", "--git-common-dir"], {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		const absCommon = resolve(cwd, commonDir);
		return basename(absCommon) === ".git" ? dirname(absCommon) : resolve(cwd);
	} catch {
		return resolve(cwd);
	}
}

export function stripUserRequestEnvelope(raw) {
	let text = String(raw ?? "").trim();
	if (text.startsWith("<USER_REQUEST>")) {
		text = text.replace(/^<USER_REQUEST>\s*/, "");
		const endIdx = text.indexOf("</USER_REQUEST>");
		if (endIdx !== -1) text = text.slice(0, endIdx);
	}
	text = text.replace(/<session_instructions>[\s\S]*?<\/session_instructions>\s*/g, "");
	const unclosedIdx = text.indexOf("<session_instructions>");
	if (unclosedIdx !== -1) text = text.slice(0, unclosedIdx);
	text = text.replace(
		/<skill\s+name="([^"]+)"[^>]*>[\s\S]*?<\/skill>\s*/gi,
		(_match, skillName) => `[/${skillName}] `,
	);
	return text.trim();
}

export function isNoiseUserMessage(text) {
	const trimmed = text.trim();
	if (!trimmed) return true;
	if (/^\[Prompt suggestion\]/i.test(trimmed)) return true;
	if (/^Background Subagent run\b/.test(trimmed)) return true;
	if (/^(?:The following is a )?<SYSTEM_MESSAGE>/i.test(trimmed)) return true;
	if (/^(?:\/(?:skill:)?retro|\[\s*\/retro\s*\])(?:\s+\S+)?\s*$/i.test(trimmed)) return true;
	if (/^<skill\s+name="retro"/i.test(trimmed) && !trimmed.includes("</skill>")) return true;
	return false;
}

function truncatePreview(text, maxChars = USER_PREVIEW_MAX_CHARS) {
	const normalized = text.replace(/\s+/g, " ").trim();
	return normalized.length <= maxChars
		? normalized
		: `${normalized.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function extractMessageContentText(content) {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts = [];
	for (const block of content) {
		if (block && typeof block === "object" && block.type === "text" && typeof block.text === "string") {
			parts.push(block.text);
		}
	}
	return parts.join("\n");
}

export function parseSubagentSettledSignal(text, timestamp, source) {
	const match = SUBAGENT_SETTLED_PATTERN.exec(text);
	if (!match) return null;

	const runId = match[1];
	const status = match[2].trim().toLowerCase();
	const metaRaw = match[3];
	const metaParts = metaRaw
		.split("·")
		.map((p) => p.trim())
		.filter(Boolean);

	const agent = metaParts[0] ?? "unknown";
	const model = metaParts[1] && !/^\d+\s+turns/i.test(metaParts[1]) ? metaParts[1] : null;
	const turnsMatch = metaRaw.match(/\b(\d+)\s+turns?\b/i);
	const turns = turnsMatch ? Number(turnsMatch[1]) : null;
	const durationMatch = metaRaw.match(/\b(\d+h\s*\d+m|\d+m\s*\d+s|\d+m|\d+s)\b/);
	const duration = durationMatch ? durationMatch[1] : null;
	const costMatch = metaRaw.match(/(\$\d+(?:\.\d+)?)/);
	const cost = costMatch ? costMatch[1] : null;

	const reasons = [];
	if (status === "max-turns") reasons.push("max-turns");
	if (status === "failed" || status === "error") reasons.push("failed");
	if (turns !== null && turns > HIGH_TURNS_THRESHOLD) reasons.push(">100-turns");
	if (NEEDS_FIX_PATTERN.test(text)) reasons.push("NEEDS_FIX");
	if (reasons.length === 0) return null;

	const refMatch = text.match(PR_OR_MR_PATTERN);
	const pr = refMatch ? `#${refMatch[1]}` : null;
	const tailLines = text
		.slice(match.index + match[0].length)
		.split("\n")
		.map((l) => l.trim())
		.filter(Boolean);
	const summaryLine =
		tailLines.find((l) => /NEEDS_FIX|max-turns|failed|error|verdict|вердикт|ошиб/i.test(l)) ??
		tailLines[0] ??
		null;

	return {
		timestamp,
		source,
		runId,
		agent,
		model,
		status,
		turns,
		duration,
		cost,
		pr,
		reasons,
		summary: summaryLine ? truncatePreview(summaryLine, 140) : null,
	};
}

function lineMightBeRelevant(line) {
	return (
		line.includes('"CHECKPOINT"') ||
		line.includes('"compaction"') ||
		line.includes('"USER_INPUT"') ||
		line.includes('"conarti-subagent-notification"') ||
		line.includes("Background Subagent run") ||
		line.includes('"role":"user"') ||
		line.includes('"role": "user"')
	);
}

export async function scanJsonlStream(filePath, sourceLabel, options = {}) {
	const sizeBytes = statSync(filePath).size;
	const minTimestampMs = options.minTimestampMs ?? null;
	let compactions = 0;
	let totalSubagentRuns = 0;
	const liveUserMessages = [];
	const subagentSignals = [];
	const seenRunIds = new Set();

	const rl = createInterface({
		input: createReadStream(filePath, { encoding: "utf8" }),
		crlfDelay: Infinity,
	});

	const handleUserText = (rawText, timestamp) => {
		const text = stripUserRequestEnvelope(rawText);
		if (!text) return;
		if (SUBAGENT_SETTLED_PATTERN.test(text)) {
			totalSubagentRuns += 1;
			const signal = parseSubagentSettledSignal(text, timestamp, sourceLabel);
			if (signal && !seenRunIds.has(signal.runId)) {
				seenRunIds.add(signal.runId);
				subagentSignals.push(signal);
			}
			return;
		}
		if (isNoiseUserMessage(text)) return;
		liveUserMessages.push({
			timestamp,
			source: sourceLabel,
			preview: truncatePreview(text),
			flagged: REMARK_OR_RETURN_PATTERN.test(text),
		});
	};

	for await (const line of rl) {
		if (!line || !lineMightBeRelevant(line)) continue;
		let entry;
		try {
			entry = JSON.parse(line);
		} catch {
			continue;
		}

		const type = typeof entry.type === "string" ? entry.type : "";
		const timestamp =
			typeof entry.created_at === "string"
				? entry.created_at
				: typeof entry.timestamp === "string"
					? entry.timestamp
					: null;

		if (minTimestampMs !== null && timestamp) {
			const parsedMs = Date.parse(timestamp);
			if (Number.isFinite(parsedMs) && parsedMs < minTimestampMs) continue;
		}

		if (type === "CHECKPOINT" || type === "compaction") {
			compactions += 1;
			continue;
		}

		if (type === "USER_INPUT" && typeof entry.content === "string") {
			handleUserText(entry.content, timestamp);
			continue;
		}

		if (
			type === "custom_message" &&
			(entry.customType === "conarti-subagent-notification" ||
				(typeof entry.content === "string" && SUBAGENT_SETTLED_PATTERN.test(entry.content)))
		) {
			const text = extractMessageContentText(entry.content);
			if (SUBAGENT_SETTLED_PATTERN.test(text)) {
				totalSubagentRuns += 1;
				const signal = parseSubagentSettledSignal(text, timestamp, sourceLabel);
				if (signal && !seenRunIds.has(signal.runId)) {
					seenRunIds.add(signal.runId);
					subagentSignals.push(signal);
				}
			}
			continue;
		}

		if (type === "message" && entry.message && typeof entry.message === "object") {
			if (entry.message.role === "user") {
				handleUserText(extractMessageContentText(entry.message.content), timestamp);
			} else if (!type && entry.role === "user") {
				handleUserText(extractMessageContentText(entry.content), timestamp);
			}
		} else if (!type && entry.role === "user") {
			handleUserText(extractMessageContentText(entry.content), timestamp);
		}
	}

	return {
		source: sourceLabel,
		path: filePath,
		sizeBytes,
		compactions,
		totalSubagentRuns,
		liveUserMessages,
		subagentSignals,
	};
}

export function discoverRecentSessionFiles(options) {
	const rootDir = options.sessionsRootDir ?? join(homedir(), ".pi", "agent", "sessions");
	if (!existsSync(rootDir)) return [];

	const primaryRoot = resolvePrimaryRepoRoot(options.cwd);
	const repoName = basename(primaryRoot);
	const exactDirs = new Set([encodeSessionCwd(options.cwd), encodeSessionCwd(primaryRoot)]);
	const worktreePattern = new RegExp(`worktrees-${repoName}-`, "i");

	const matchingDirs = [];
	for (const entry of readdirSync(rootDir)) {
		if (exactDirs.has(entry) || worktreePattern.test(entry)) {
			const full = join(rootDir, entry);
			try {
				if (statSync(full).isDirectory()) matchingDirs.push(full);
			} catch {
				// Ignore disappeared directory.
			}
		}
	}

	const cutoffMs = (options.nowMs ?? Date.now()) - options.sinceDays * 86_400_000;
	const candidates = [];
	for (const dir of matchingDirs) {
		for (const name of readdirSync(dir)) {
			if (!name.endsWith(".jsonl")) continue;
			const filePath = join(dir, name);
			try {
				const st = statSync(filePath);
				if (st.isFile() && st.mtimeMs >= cutoffMs) {
					candidates.push({ filePath, mtimeMs: st.mtimeMs });
				}
			} catch {
				// Ignore disappeared file.
			}
		}
	}

	candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
	return candidates.slice(0, Math.max(0, options.maxSessions)).map((c) => c.filePath);
}

function collectRecentGitCommits(cwd, limit = DEFAULT_GIT_COMMITS_LIMIT) {
	try {
		return execFileSync("git", ["log", "-n", String(limit), "--oneline"], {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		})
			.split("\n")
			.map((l) => l.trim())
			.filter(Boolean);
	} catch {
		return [];
	}
}

export async function collectRetroFacts(options) {
	const cwd = resolve(options.cwd ?? process.cwd());
	const sinceDays = options.sinceDays ?? DEFAULT_SINCE_DAYS;
	const maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
	const nowMs = options.nowMs ?? Date.now();
	const cutoffMs = nowMs - sinceDays * 86_400_000;

	const targets = [];
	const seenPaths = new Set();

	if (options.transcriptPath) {
		const abs = resolve(options.transcriptPath);
		if (!existsSync(abs)) throw new Error(`Transcript file not found: ${abs}`);
		targets.push({ path: abs, label: "transcript", minTimestampMs: null });
		seenPaths.add(abs);
	}

	for (const filePath of discoverRecentSessionFiles({
		cwd,
		sessionsRootDir: options.sessionsRootDir,
		sinceDays,
		maxSessions,
		nowMs,
	})) {
		const abs = resolve(filePath);
		if (seenPaths.has(abs)) continue;
		seenPaths.add(abs);
		targets.push({
			path: abs,
			label: `pi:${basename(abs, ".jsonl").slice(0, 24)}`,
			minTimestampMs: cutoffMs,
		});
	}

	const scanned = await Promise.all(
		targets.map((t) => scanJsonlStream(t.path, t.label, { minTimestampMs: t.minTimestampMs })),
	);

	const liveUserMessages = [];
	const seenUserKeys = new Set();
	const subagentSignals = [];
	const seenRuns = new Set();
	let compactions = 0;
	let totalSubagentRuns = 0;

	for (const src of scanned) {
		compactions += src.compactions;
		totalSubagentRuns += src.totalSubagentRuns;
		for (const m of src.liveUserMessages) {
			const key = `${m.timestamp?.slice(0, 16) ?? ""}|${m.preview.toLowerCase()}`;
			if (!seenUserKeys.has(key)) {
				seenUserKeys.add(key);
				liveUserMessages.push(m);
			}
		}
		for (const s of src.subagentSignals) {
			if (!seenRuns.has(s.runId)) {
				seenRuns.add(s.runId);
				subagentSignals.push(s);
			}
		}
	}

	liveUserMessages.sort((a, b) => (a.timestamp ?? "").localeCompare(b.timestamp ?? ""));
	subagentSignals.sort((a, b) => (a.timestamp ?? "").localeCompare(b.timestamp ?? ""));

	return {
		cwd,
		generatedAt: new Date(nowMs).toISOString(),
		sinceDays,
		maxSessions,
		sources: scanned.map((s) => ({
			source: s.source,
			path: s.path,
			sizeBytes: s.sizeBytes,
			compactions: s.compactions,
			liveUserMessages: s.liveUserMessages.length,
			totalSubagentRuns: s.totalSubagentRuns,
			subagentSignals: s.subagentSignals.length,
		})),
		totals: {
			compactions,
			liveUserMessages: liveUserMessages.length,
			flaggedUserMessages: liveUserMessages.filter((m) => m.flagged).length,
			totalSubagentRuns,
			subagentSignals: subagentSignals.length,
			maxTurns: subagentSignals.filter((s) => s.reasons.includes("max-turns")).length,
			failed: subagentSignals.filter((s) => s.reasons.includes("failed")).length,
			over100Turns: subagentSignals.filter((s) => s.reasons.includes(">100-turns")).length,
			needsFix: subagentSignals.filter((s) => s.reasons.includes("NEEDS_FIX")).length,
		},
		liveUserMessages,
		subagentSignals,
		recentCommits: collectRecentGitCommits(cwd, options.gitCommitsLimit),
	};
}

function formatMarkdownReport(report) {
	const lines = [
		`# Retro Facts (${report.sinceDays}d, ${report.sources.length} session(s))`,
		"",
		`- **Live user messages (effort):** ${report.totals.liveUserMessages} (${report.totals.flaggedUserMessages} flagged returns/questions)`,
		`- **Compactions:** ${report.totals.compactions}`,
		`- **Background subagent runs:** ${report.totals.totalSubagentRuns} (signals: ${report.totals.subagentSignals} — max-turns: ${report.totals.maxTurns}, failed: ${report.totals.failed}, >100-turns: ${report.totals.over100Turns}, NEEDS_FIX: ${report.totals.needsFix})`,
		"",
		"## Subagent Signals",
	];
	if (report.subagentSignals.length === 0) {
		lines.push("- None");
	} else {
		for (const s of report.subagentSignals) {
			lines.push(
				`- [${s.timestamp ?? "?"}] \`${s.agent}\` (\`${s.runId}\`${s.pr ? ` ${s.pr}` : ""}) -> **${s.reasons.join(", ")}** (${s.turns ?? "?"} turns${s.duration ? `, ${s.duration}` : ""})${s.summary ? ` — ${s.summary}` : ""}`,
			);
		}
	}
	lines.push("", "## Flagged & Recent User Messages");
	const prioritized = [
		...report.liveUserMessages.filter((m) => m.flagged),
		...report.liveUserMessages.filter((m) => !m.flagged).slice(-12),
	].slice(-25);
	if (prioritized.length === 0) {
		lines.push("- None");
	} else {
		for (const m of prioritized) {
			lines.push(`- ${m.flagged ? "[!] " : ""}[${m.timestamp?.slice(0, 16) ?? m.source}] ${m.preview}`);
		}
	}
	lines.push("", "## Recent Git Commits");
	for (const c of report.recentCommits.slice(0, 15)) {
		lines.push(`- ${c}`);
	}
	return lines.join("\n");
}

const isMain =
	process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
	const args = process.argv.slice(2);
	const readFlag = (flag) => {
		const idx = args.indexOf(flag);
		return idx !== -1 && args[idx + 1] ? args[idx + 1] : undefined;
	};
	const report = await collectRetroFacts({
		cwd: readFlag("--cwd") ?? process.cwd(),
		transcriptPath: readFlag("--transcript") ?? null,
		sinceDays: Number(readFlag("--since-days") ?? DEFAULT_SINCE_DAYS),
		maxSessions: Number(readFlag("--max-sessions") ?? DEFAULT_MAX_SESSIONS),
	});
	if (args.includes("--json")) {
		process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
	} else {
		process.stdout.write(`${formatMarkdownReport(report)}\n`);
	}
}
