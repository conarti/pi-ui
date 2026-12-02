import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import {
	analyzeShell,
	isHarmlessRedirect,
	unwrapCommandWords,
	type ShellDialect,
	type ShellTokenKind,
} from "../../shared/shell-analysis.ts";
import { normalizeLineEndings } from "./core.ts";
import type { ToolArgs } from "./types.ts";

export type LookKind = "search" | "read" | "list";

export type ExploreAction =
	| { readonly kind: "read"; readonly name: string }
	| { readonly kind: "search"; readonly query?: string; readonly path?: string; readonly command: string }
	| { readonly kind: "list"; readonly path?: string; readonly command: string };

export interface StyledSegment {
	readonly text: string;
	readonly color?: ThemeColor;
}

const SHELL_STATUS = /^Command (?:exited with code (\d+)|(timed out.*|aborted|terminated.*))$/iu;

const TOKEN_COLOR: Readonly<Record<ShellTokenKind, ThemeColor | undefined>> = {
	command: "syntaxFunction",
	flag: "syntaxKeyword",
	number: "syntaxNumber",
	string: "syntaxString",
	variable: "syntaxVariable",
	operator: "syntaxOperator",
	comment: "syntaxComment",
	whitespace: undefined,
	plain: undefined,
};

const EXPLORATION_NEUTRAL_COMMANDS = new Set([
	"cd",
	"pushd",
	"popd",
	"set-location",
	"sl",
	"push-location",
	"pop-location",
	"echo",
	"printf",
	"write-output",
	"write-host",
	"true",
	"false",
	":",
]);

const EXPLORATION_SEARCH_COMMANDS = new Set([
	"find",
	"fd",
	"fdfind",
	"grep",
	"egrep",
	"fgrep",
	"rg",
	"ag",
	"ack",
	"pt",
	"locate",
	"which",
	"whereis",
	"select-string",
	"sls",
	"get-command",
	"gcm",
]);

const EXPLORATION_LIST_COMMANDS = new Set([
	"ls",
	"dir",
	"tree",
	"du",
	"df",
	"pwd",
	"dirs",
	"get-childitem",
	"gci",
	"get-location",
	"gl",
]);

const SEARCH_OPTIONS_WITH_VALUES = new Set([
	"-a", "--after-context", "-b", "--before-context", "-c", "--context", "--context-separator",
	"-d", "--max-depth", "--dfa-size-limit", "-f", "--file", "-g", "--glob", "--iglob",
	"-m", "--max-count", "--max-columns", "--path-separator", "--pre", "--pre-glob",
	"--regex-size-limit", "--replace", "--sort", "--sortr", "-t", "--type", "--type-not",
	"--encoding", "--engine", "--field-context-separator", "--field-match-separator", "--hostname-bin",
	"--binary-files", "--exclude", "--exclude-from", "--exclude-dir", "--include", "--label",
]);

const FD_OPTIONS_WITH_VALUES = new Set(
	[
		"-d", "--max-depth", "-e", "--extension", "-E", "--exclude", "-t", "--type",
		"-x", "--exec", "-X", "--exec-batch", "-j", "--threads", "--base-directory",
		"--changed-before", "--changed-within", "--format", "--glob", "--path-separator",
		"--search-path", "--size", "--strip-cwd-prefix",
	].map((option) => option.toLowerCase()),
);

/**
 * Единое извлечение пути целевого файла из аргументов инструмента (`path` или `file_path`).
 */
export function pathOf(args: ToolArgs): string {
	const value = args.path ?? args.file_path;
	return typeof value === "string" ? normalizeLineEndings(value) : "";
}

export function shortDisplayPath(path: string): string {
	const trimmed = path.replace(/\\/gu, "/").replace(/\/+$/u, "");
	const parts = trimmed
		.split("/")
		.reverse()
		.filter((part) => part && part !== "build" && part !== "dist" && part !== "node_modules" && part !== "src");
	return parts[0] ?? trimmed;
}

export function paintSegments(segments: readonly StyledSegment[], theme: Theme): string {
	return segments
		.map((segment) => (segment.color ? theme.fg(segment.color, segment.text) : segment.text))
		.join("");
}

export function commandSyntaxSegments(
	command: string,
	dialect: ShellDialect = "bash",
): StyledSegment[][] {
	const lines: StyledSegment[][] = [[]];
	const { tokens } = analyzeShell(command, dialect);
	for (const token of tokens) {
		const color = TOKEN_COLOR[token.kind];
		const parts = token.text.split("\n");
		for (let index = 0; index < parts.length; index++) {
			if (index > 0) lines.push([]);
			const part = parts[index]!;
			if (part) lines[lines.length - 1]!.push({ text: part, color });
		}
	}
	return lines;
}

export function highlightCommand(
	command: string,
	theme: Theme,
	dialect: ShellDialect = "bash",
): string[] {
	return commandSyntaxSegments(command, dialect).map((line) => paintSegments(line, theme));
}

export function shellSegments(command: string, dialect: ShellDialect = "bash"): string[] {
	return analyzeShell(command, dialect)
		.commands.map((entry) => entry.raw)
		.filter(Boolean);
}

export function shellOutcome(output: string): { exitCode?: number; output: string } {
	const lines = normalizeLineEndings(output).trimEnd().split("\n");
	const status = lines.at(-1)?.trim().match(SHELL_STATUS);
	if (status?.[1] === undefined) return { output: lines.join("\n") };
	return { exitCode: Number(status[1]), output: lines.slice(0, -1).join("\n").trimEnd() };
}

export function parseShellFailureTrailer(
	output: string,
): { readonly headline: string; readonly detail: string } | undefined {
	const lines = normalizeLineEndings(output).trimEnd().split("\n");
	const status = lines.at(-1)?.trim().match(SHELL_STATUS);
	if (!status) return undefined;
	const headline = status[1] !== undefined ? `Error: Exit code ${status[1]}` : `Error: ${status[2]}`;
	return { headline, detail: lines.slice(0, -1).join("\n").trimEnd() };
}

export function isEmptyOutput(output: string): boolean {
	const trimmed = normalizeLineEndings(output).trim();
	return !trimmed || trimmed === "(no output)";
}

function normalizeExplorationProgram(raw: string, dialect: ShellDialect): string {
	const base = raw.includes("/") ? raw.slice(raw.lastIndexOf("/") + 1) : raw;
	return dialect === "powershell" ? base.replace(/\.exe$/iu, "").toLowerCase() : base.toLowerCase();
}

function classifyReadOnlyGitSubcommand(args: readonly string[]): LookKind {
	let idx = 0;
	while (idx < args.length && args[idx]!.startsWith("-")) {
		const flag = args[idx]!;
		idx += flag === "-C" || flag === "--git-dir" || flag === "--work-tree" || flag === "--namespace" ? 2 : 1;
	}
	const sub = args[idx];
	if (sub === "grep") return "search";
	if (sub === "ls-files" || sub === "ls-tree") return "list";
	return "read";
}

function classifySingleProgramKind(
	program: string,
	rest: readonly string[],
	dialect: ShellDialect,
): LookKind | "neutral" {
	if (EXPLORATION_NEUTRAL_COMMANDS.has(program)) return "neutral";
	if (program === "git") return classifyReadOnlyGitSubcommand(rest);
	if ((program === "rg" || program === "ripgrep") && rest.includes("--files")) return "list";
	if (EXPLORATION_SEARCH_COMMANDS.has(program) || (dialect === "bash" && program === "type")) {
		return "search";
	}
	if (EXPLORATION_LIST_COMMANDS.has(program)) return "list";
	return "read";
}

/**
 * Классифицирует безопасную команду оболочки (`Shell Effect` `read-only`) как `search | list | read`.
 */
export function classifyShellCommand(
	command: string,
	dialect: ShellDialect = "bash",
): LookKind | undefined {
	if (!command.trim()) return undefined;
	const analysis = analyzeShell(command, dialect);
	if (!analysis.valid || analysis.opaque || analysis.effect.kind !== "read-only") return undefined;
	let hasSearch = false;
	let hasRead = false;
	let hasList = false;
	for (const cmd of analysis.commands) {
		if (!cmd.redirects.every(isHarmlessRedirect)) return undefined;
		const unwrapped = unwrapCommandWords(cmd.words);
		if (unwrapped.kind !== "command" || unwrapped.words.length === 0) continue;
		const kind = classifySingleProgramKind(
			normalizeExplorationProgram(unwrapped.words[0]!, dialect),
			unwrapped.words.slice(1),
			dialect,
		);
		if (kind === "search") hasSearch = true;
		else if (kind === "list") hasList = true;
		else if (kind === "read") hasRead = true;
	}
	return hasSearch ? "search" : hasList ? "list" : hasRead ? "read" : undefined;
}

export function classifyExploration(name: string, args: ToolArgs): LookKind | undefined {
	if (name === "read") return "read";
	if (name === "grep" || name === "find") return "search";
	if (name === "ls") return "list";
	if (name === "bash" || name === "powershell") {
		const cmd = typeof args.command === "string" ? args.command : "";
		if (!cmd.trim()) return undefined;
		return classifyShellCommand(cmd, name === "powershell" ? "powershell" : "bash");
	}
	return undefined;
}

function operands(args: readonly string[], flagsWithValues: readonly string[] = []): string[] {
	const out: string[] = [];
	let afterDashes = false;
	for (let index = 0; index < args.length; index++) {
		const arg = args[index]!;
		if (afterDashes) out.push(arg);
		else if (arg === "--") afterDashes = true;
		else if (arg.startsWith("--") && arg.includes("=")) continue;
		else if (flagsWithValues.includes(arg)) index++;
		else if (!arg.startsWith("-")) out.push(arg);
	}
	return out;
}

const digits = (value: string | undefined) => value !== undefined && /^\d+$/u.test(value);
const signedDigits = (value: string | undefined) => value !== undefined && /^\+?\d+$/u.test(value);
const isSedRange = (value: string | undefined) => value !== undefined && /^\d+(?:,\d+)?p$/u.test(value);

function sedReadPath(args: readonly string[]): string | undefined {
	if (args.some((arg) => arg.startsWith("-i") || arg === "--in-place") || !args.includes("-n")) {
		return undefined;
	}
	let range = false;
	for (let index = 0; index < args.length; index++) {
		if (args[index] === "-e" || args[index] === "--expression") {
			if (isSedRange(args[index + 1])) range = true;
			index++;
		}
	}
	if (!range) range = args.some((arg) => !arg.startsWith("-") && isSedRange(arg));
	if (!range) return undefined;
	const rest = operands(args, ["-e", "-f", "--expression", "--file"]);
	if (rest.length === 0) return undefined;
	return isSedRange(rest[0]) ? rest[1] : rest[0];
}

const FORMATTING_PROGRAMS = new Set(["wc", "tr", "cut", "sort", "uniq", "column", "yes", "printf"]);

function isHeadOrTailFormatting(args: readonly string[], signed: boolean): boolean {
	const check = signed ? signedDigits : digits;
	if (args.length === 0) return true;
	if (args.length === 1) return args[0]!.startsWith("-");
	return args.length === 2 && (args[0] === "-n" || args[0] === "-c") && check(args[1]);
}

function isFormattingStage(words: readonly string[]): boolean {
	const [program, ...args] = words;
	if (!program) return false;
	if (FORMATTING_PROGRAMS.has(program)) return true;
	if (program === "head") return isHeadOrTailFormatting(args, false);
	if (program === "tail") return isHeadOrTailFormatting(args, true);
	if (program === "sed") return !args.some((arg) => arg.startsWith("-i")) && sedReadPath(args) === undefined;
	return false;
}

function headTailPath(args: readonly string[], signed: boolean): string | undefined {
	const count = signed ? signedDigits : digits;
	const first = args[0];
	const counted =
		(first === "-n" && count(args[1])) ||
		(first?.startsWith("-n") === true && first.length > 2 && count(first.slice(2)));
	if (counted) {
		const rest = first === "-n" ? args.slice(2) : args.slice(1);
		const path = rest.find((arg) => !arg.startsWith("-"));
		if (path !== undefined) return path;
	}
	return args.length === 1 && !args[0]!.startsWith("-") ? args[0] : undefined;
}

const singleOperand = (values: readonly string[]) => (values.length === 1 ? values[0] : undefined);
const readAction = (path: string | undefined): ExploreAction | undefined =>
	path === undefined ? undefined : { kind: "read", name: shortDisplayPath(path) };
const shortOrUndefined = (path: string | undefined) =>
	path === undefined ? undefined : shortDisplayPath(path);

function summarizeGrepExplore(
	args: readonly string[],
	command: string,
): Extract<ExploreAction, { kind: "search" }> {
	let pattern: string | undefined;
	const rest: string[] = [];
	for (let index = 0; index < args.length; index++) {
		const arg = args[index]!;
		if (arg === "-e" || arg === "--regexp" || arg === "-f" || arg === "--file") pattern ??= args[++index];
		else if (["-m", "--max-count", "-C", "--context", "-A", "--after-context", "-B", "--before-context"].includes(arg)) {
			index++;
		} else if (!arg.startsWith("-")) {
			rest.push(arg);
		}
	}
	if (pattern === undefined) pattern = rest.shift();
	return { kind: "search", query: pattern, path: shortOrUndefined(rest[0]), command };
}

function summarizeFdExplore(args: readonly string[], command: string): ExploreAction {
	const rest = operands(args, ["-t", "--type", "-e", "--extension", "-E", "--exclude", "--search-path"]);
	if (rest.length === 1) {
		return /[/\\]|^\.\.?$/u.test(rest[0]!)
			? { kind: "list", path: shortOrUndefined(rest[0]), command }
			: { kind: "search", query: rest[0], command };
	}
	return rest.length === 0
		? { kind: "list", command }
		: { kind: "search", query: rest[0], path: shortOrUndefined(rest[1]), command };
}

function summarizeFindExplore(args: readonly string[], command: string): ExploreAction {
	const root = args.find((arg) => !arg.startsWith("-") && arg !== "!" && arg !== "(" && arg !== ")");
	const flag = args.findIndex(
		(arg) => arg === "-name" || arg === "-iname" || arg === "-path" || arg === "-regex",
	);
	const query = flag >= 0 ? args[flag + 1] : undefined;
	return query === undefined
		? { kind: "list", path: shortOrUndefined(root), command }
		: { kind: "search", query, path: shortOrUndefined(root), command };
}

function summarizeGitExplore(args: readonly string[], command: string): ExploreAction | undefined {
	const [sub, ...rest] = args;
	if (sub === "grep") {
		const search = summarizeGrepExplore(rest, command);
		return { ...search, command };
	}
	if (sub === "ls-files") {
		const target = operands(rest, ["--exclude", "--exclude-from", "--pathspec-from-file"])[0];
		return { kind: "list", path: shortOrUndefined(target), command };
	}
	return undefined;
}

function summarizeListProgramAction(
	program: string,
	args: readonly string[],
	command: string,
): ExploreAction | undefined {
	if (program === "ls" || program === "eza" || program === "exa") {
		const target = operands(args, ["-I", "-w", "--block-size", "--format", "--time-style", "--color", "--quoting-style", "--ignore-glob", "--sort", "--time"])[0];
		return { kind: "list", path: shortOrUndefined(target), command };
	}
	if (program === "tree") {
		return { kind: "list", path: shortOrUndefined(operands(args, ["-L", "-P", "-I", "--charset", "--filelimit", "--sort"])[0]), command };
	}
	if (program === "du") {
		return { kind: "list", path: shortOrUndefined(operands(args, ["-d", "--max-depth", "-B", "--block-size", "--exclude", "--time-style"])[0]), command };
	}
	return undefined;
}

function summarizeSearchProgramAction(
	program: string,
	args: readonly string[],
	command: string,
): ExploreAction | undefined {
	if (program === "rg" || program === "rga" || program === "ripgrep-all") {
		const rest = operands(args, ["-g", "--glob", "--iglob", "-t", "--type", "--type-add", "--type-not", "-m", "--max-count", "-A", "-B", "-C", "--context", "--max-depth"]);
		return args.includes("--files")
			? { kind: "list", path: shortOrUndefined(rest[0]), command }
			: { kind: "search", query: rest[0], path: shortOrUndefined(rest[1]), command };
	}
	if (program === "grep" || program === "egrep" || program === "fgrep") return summarizeGrepExplore(args, command);
	if (program === "ag" || program === "ack" || program === "pt") {
		const rest = operands(args, ["-G", "-g", "--file-search-regex", "--ignore-dir", "--ignore-file", "--path-to-ignore"]);
		return { kind: "search", query: rest[0], path: shortOrUndefined(rest[1]), command };
	}
	if (program === "fd") return summarizeFdExplore(args, command);
	if (program === "find") return summarizeFindExplore(args, command);
	if (program === "git") return summarizeGitExplore(args, command);
	return undefined;
}

function summarizeReadProgramAction(program: string, args: readonly string[]): ExploreAction | undefined {
	if (program === "cat" || program === "more") return readAction(singleOperand(operands(args)));
	if (program === "bat" || program === "batcat") {
		return readAction(singleOperand(operands(args, ["--theme", "--language", "--style", "--terminal-width", "--tabs", "--line-range", "--map-syntax"])));
	}
	if (program === "less") {
		return readAction(singleOperand(operands(args, ["-p", "-P", "-x", "-y", "-z", "-j", "--pattern", "--prompt", "--tabs", "--shift", "--jump-target"])));
	}
	if (program === "head") return readAction(headTailPath(args, false));
	if (program === "tail") return readAction(headTailPath(args, true));
	if (program === "nl") return readAction(operands(args, ["-s", "-w", "-v", "-i", "-b"])[0]);
	if (program === "sed") return readAction(sedReadPath(args));
	return undefined;
}

function summarizeExploreWords(words: readonly string[]): ExploreAction | undefined {
	const [program, ...args] = words;
	if (!program) return undefined;
	const command = words.join(" ");
	return (
		summarizeListProgramAction(program, args, command) ??
		summarizeSearchProgramAction(program, args, command) ??
		summarizeReadProgramAction(program, args)
	);
}

export function parseExploreCommand(
	command: string,
	dialect: ShellDialect = "bash",
): ExploreAction[] | undefined {
	const analysis = analyzeShell(command, dialect);
	if (!analysis.valid || analysis.opaque || analysis.effect.kind !== "read-only") return undefined;
	if (analysis.commands.some((each) => each.redirects.length > 0)) return undefined;
	let commands = analysis.commands.map((each) => [...each.words]);
	if (commands.length > 1) commands = commands.filter((each) => !isFormattingStage(each));
	commands = commands.filter(
		(each, index) =>
			each[0] !== "cd" &&
			!(each.length === 1 && each[0] === "true") &&
			!(each[0] === "echo" && index === 0 && commands.length > 1),
	);
	if (commands.length === 0) return undefined;
	const actions: ExploreAction[] = [];
	for (const each of commands) {
		const action = summarizeExploreWords(each);
		if (!action) return undefined;
		actions.push(action);
	}
	return actions;
}

function firstNonEmptyLine(text: string): string {
	return (
		normalizeLineEndings(stripTerminalSequences(text))
			.split("\n")
			.find((line) => line.trim())
			?.trim() ?? ""
	);
}

export function exploreActions(name: string, args: ToolArgs): ExploreAction[] | undefined {
	const rawPath = pathOf(args).trim();
	const short = rawPath ? shortDisplayPath(rawPath) : undefined;
	if (name === "read") return rawPath ? [{ kind: "read", name: shortDisplayPath(rawPath) }] : undefined;
	if (name === "grep" || name === "find") {
		const pattern = typeof args.pattern === "string" && args.pattern.trim() ? args.pattern : undefined;
		return pattern ? [{ kind: "search", query: firstNonEmptyLine(pattern), path: short, command: name }] : undefined;
	}
	if (name === "ls") return [{ kind: "list", path: short, command: "ls" }];
	if (name === "bash" || name === "powershell") {
		const command = typeof args.command === "string" && args.command.trim() ? args.command : undefined;
		return command ? parseExploreCommand(command, name === "powershell" ? "powershell" : "bash") : undefined;
	}
	return undefined;
}

function selectStringPattern(args: readonly string[]): string | undefined {
	for (let index = 0; index < args.length; index++) {
		const argument = args[index] ?? "";
		const lower = argument.toLowerCase();
		if (lower === "-pattern") return args[index + 1];
		if (lower.startsWith("-pattern:")) return argument.slice(argument.indexOf(":") + 1);
		if (!argument.startsWith("-")) return argument;
	}
	return undefined;
}

function searchPattern(executable: string, words: readonly string[]): string | undefined {
	const args = words.slice(1);
	if (executable === "select-string") return selectStringPattern(args);
	for (let index = 0; index < args.length; index++) {
		const argument = args[index] ?? "";
		const lower = argument.toLowerCase();
		if (lower === "-e" || lower === "--regexp") return args[index + 1];
		if (lower.startsWith("--regexp=")) return argument.slice(argument.indexOf("=") + 1);
		if (/^-e.+/u.test(argument)) return argument.slice(2);
		if (argument === "--") return args[index + 1];
		const optionName = lower.split("=", 1)[0] ?? lower;
		if (SEARCH_OPTIONS_WITH_VALUES.has(optionName) && !argument.includes("=")) {
			index++;
			continue;
		}
		if (!argument.startsWith("-")) return argument;
	}
	return undefined;
}

function summarizeTextSearch(executable: string, words: readonly string[]): string {
	const pattern = searchPattern(executable, words);
	return pattern === undefined ? "Search text" : `Search text ${JSON.stringify(pattern)}`;
}

function formatTargets(targets: readonly string[]): string {
	const visible = targets.slice(0, 2).map((target) => JSON.stringify(target)).join(", ");
	const remaining = targets.length - 2;
	return remaining > 0 ? `${visible} + ${remaining} more` : visible;
}

function plainOperands(words: readonly string[]): string[] {
	const separator = words.indexOf("--");
	if (separator >= 0) return words.slice(separator + 1);
	return words.slice(1).filter((word) => !word.startsWith("-"));
}

function optionValue(words: readonly string[], names: readonly string[]): string | undefined {
	for (let index = 1; index < words.length; index++) {
		const word = words[index] ?? "";
		const lower = word.toLowerCase();
		if (names.includes(lower)) return words[index + 1];
		const prefix = names.find((name) => lower.startsWith(`${name}=`) || lower.startsWith(`${name}:`));
		if (prefix) return word.slice(prefix.length + 1);
	}
	return undefined;
}

function fdOperands(words: readonly string[]): string[] {
	const out: string[] = [];
	for (let index = 1; index < words.length; index++) {
		const word = words[index] ?? "";
		if (word === "--") return [...out, ...words.slice(index + 1)];
		const optionName = word.toLowerCase().split("=", 1)[0] ?? word.toLowerCase();
		if (FD_OPTIONS_WITH_VALUES.has(optionName) && !word.includes("=")) {
			index++;
			continue;
		}
		if (!word.startsWith("-")) out.push(word);
	}
	return out;
}

function summarizeFileDiscovery(executable: string, words: readonly string[]): string {
	if (executable === "find") {
		const paths: string[] = [];
		for (let index = 1; index < words.length; index++) {
			const word = words[index] ?? "";
			if (word.startsWith("-") || word === "!" || word === "(") break;
			paths.push(word);
		}
		const pattern = optionValue(words, ["-name", "-iname", "-path", "-ipath", "-regex"]);
		const location = formatTargets(paths.length > 0 ? paths : ["."]);
		return pattern ? `Find files ${JSON.stringify(pattern)} in ${location}` : `Find files in ${location}`;
	}
	if (executable === "fd") {
		const ops = fdOperands(words);
		const pattern = ops[0];
		const locations = ops.slice(1);
		if (!pattern) return "Find files";
		return locations.length > 0
			? `Find files ${JSON.stringify(pattern)} in ${formatTargets(locations)}`
			: `Find files ${JSON.stringify(pattern)}`;
	}
	const explicitPath = optionValue(words, ["-path", "-literalpath"]);
	const targets = explicitPath ? [explicitPath] : plainOperands(words);
	return targets.length > 0 ? `List files ${formatTargets(targets)}` : "List files";
}

function summarizeFileOperation(executable: string, words: readonly string[]): string | undefined {
	const targets = plainOperands(words);
	if (targets.length === 0) return undefined;
	if (["rm", "del", "erase", "remove-item"].includes(executable)) return `Run ${executable} ${formatTargets(targets)}`;
	if (["cat", "type", "get-content"].includes(executable)) return `Read file ${formatTargets(targets)}`;
	if (["mkdir", "md", "new-item"].includes(executable)) return `Create ${formatTargets(targets)}`;
	if (["rmdir", "rd"].includes(executable)) return `Remove directory ${formatTargets(targets)}`;
	if (executable === "touch") return `Touch ${formatTargets(targets)}`;
	if (["cp", "copy", "copy-item"].includes(executable) && targets.length >= 2) {
		return `Copy ${JSON.stringify(targets[0])} to ${JSON.stringify(targets.at(-1))}`;
	}
	if (["mv", "move", "move-item", "ren", "rename-item"].includes(executable) && targets.length >= 2) {
		return `Move ${JSON.stringify(targets[0])} to ${JSON.stringify(targets.at(-1))}`;
	}
	return undefined;
}

function summarizePackageOrGit(executable: string, action: string, subject: string): string | undefined {
	if (["npm", "pnpm", "yarn", "bun"].includes(executable)) {
		if (action === "run" && subject) return `Run ${subject} task`;
		if (action === "test") return "Run tests";
		if (action === "check") return "Run project checks";
		if (["install", "i", "ci"].includes(action)) return "Install dependencies";
	}
	if (executable === "git") {
		if (action === "status") return "Check repository status";
		if (action === "diff") return "Review repository changes";
		if (action === "log") return "Review commit history";
		if (["fetch", "pull", "push", "clone"].includes(action)) {
			return `${action[0]!.toUpperCase()}${action.slice(1)} repository`;
		}
	}
	return undefined;
}

function summarizePrimaryExecutable(
	name: string,
	executable: string,
	words: readonly string[],
): string {
	const action = (words[1] ?? "").toLowerCase();
	const subject = words[2] ?? "";
	const pkgOrGit = summarizePackageOrGit(executable, action, subject);
	if (pkgOrGit) return pkgOrGit;
	if (["rg", "grep", "select-string"].includes(executable)) return summarizeTextSearch(executable, words);
	if (["find", "fd", "get-childitem", "ls", "dir"].includes(executable)) {
		return summarizeFileDiscovery(executable, words);
	}
	const fileOp = summarizeFileOperation(executable, words);
	if (fileOp) return fileOp;
	if (["tsc", "mypy", "pyright"].includes(executable)) return "Check types";
	if (["jest", "vitest", "pytest", "invoke-pester"].includes(executable)) return "Run tests";
	if (executable) return `Run ${executable.replace(/[-_]+/gu, " ")}`;
	return name === "powershell" ? "Run PowerShell command" : "Run shell command";
}

export function summarizeShellCommand(name: string, command: string): string {
	const dialect: ShellDialect = name === "powershell" ? "powershell" : "bash";
	const allCommands = analyzeShell(command, dialect).commands;
	const commands = allCommands.filter(
		(entry) => !/^(?:cd|pushd|popd|set-location|push-location|pop-location)$/iu.test(entry.words[0] ?? ""),
	);
	const primary = commands[0] ?? allCommands[0];
	if (!primary || primary.words.length === 0) {
		return name === "powershell" ? "Prepare PowerShell command" : "Prepare shell command";
	}
	const unwrapped = unwrapCommandWords(primary.words, { unwrapSudo: true });
	const words = unwrapped.kind === "command" ? unwrapped.words : [];
	const executable = (words[0] ?? "")
		.replace(/^.*[\\/]/u, "")
		.replace(/\.(?:cmd|exe|ps1)$/iu, "")
		.toLowerCase();
	const summary = summarizePrimaryExecutable(name, executable, words);
	const remainingSteps = Math.max(0, commands.length - 1);
	return remainingSteps > 0
		? `${summary} + ${remainingSteps} more ${remainingSteps === 1 ? "step" : "steps"}`
		: summary;
}
