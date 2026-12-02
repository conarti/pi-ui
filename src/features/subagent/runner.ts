import { spawn, type ChildProcess } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";
import type { SubagentOutputSink } from "./background.ts";
import {
	applyOutputSpill,
	buildRawSubagentReport,
	buildSubagentCliArgs,
	createInitialStreamState,
	DEFAULT_MAX_TURNS,
	formatSubagentFinalReport,
	mergeSubagentProfiles,
	readSubagentDepth,
	reduceSubagentJsonEvent,
	SUBAGENT_DEPTH_ENV,
	type DiscoveredProfileSource,
	type FormattedSubagentReport,
	type RawSubagentProfileDocument,
	type SubagentExecutionOutcome,
	type SubagentProfile,
	type SubagentRunDetails,
	type SubagentRunStatus,
	type SubagentStreamState,
	type SubagentThinkingLevel,
} from "./core.ts";

export interface SubagentSpawnRequest {
	readonly args: readonly string[];
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
}

export interface SubagentProcessLauncher {
	spawn(request: SubagentSpawnRequest): ChildProcess;
	readonly killEscalationMs?: number;
	readonly settleExitGraceMs?: number;
	readonly pipeCloseGraceMs?: number;
	readonly autoDetachMs?: number;
}

export interface SubagentDiscoveryRootsOverride {
	readonly userClaudeAgentsDir?: string | null;
	readonly userPiAgentsDir?: string | null;
}

const DEFAULT_KILL_ESCALATION_MS = 2_000;
const DEFAULT_SETTLE_EXIT_GRACE_MS = 1_500;
const DEFAULT_PIPE_CLOSE_GRACE_MS = 250;
const SUBAGENT_DEBUG_ENV = "PI_UI_DEBUG_SUBAGENT";
const PROCESS_LAUNCHER_KEY = Symbol.for("conarti.pi-ui.subagent-process-launcher.v1");
const DISCOVERY_ROOTS_KEY = Symbol.for("conarti.pi-ui.subagent-discovery-roots.v1");
const DETACHED_CHILDREN = new WeakSet<ChildProcess>();

/**
 * Переопределяет пользовательские корни поиска `Agent Profile` (`~/.claude/agents`, `~/.pi/agent/agents`)
 * для изоляции интеграционных тестов.
 */
export function setSubagentDiscoveryRoots(roots: SubagentDiscoveryRootsOverride | undefined): void {
	(globalThis as Record<symbol, SubagentDiscoveryRootsOverride | undefined>)[DISCOVERY_ROOTS_KEY] =
		roots;
}

function resolveUserDiscoveryRoots(): {
	readonly userClaudeAgentsDir: string | null;
	readonly userPiAgentsDir: string | null;
} {
	const override = (globalThis as Record<symbol, SubagentDiscoveryRootsOverride | undefined>)[
		DISCOVERY_ROOTS_KEY
	];
	const defaultClaude = join(homedir(), ".claude", "agents");
	const defaultPi = join(getAgentDir(), "agents");

	return {
		userClaudeAgentsDir:
			override && override.userClaudeAgentsDir !== undefined
				? override.userClaudeAgentsDir
				: defaultClaude,
		userPiAgentsDir:
			override && override.userPiAgentsDir !== undefined ? override.userPiAgentsDir : defaultPi,
	};
}

function safeRealpath(targetPath: string): string | undefined {
	try {
		return realpathSync(targetPath);
	} catch {
		return undefined;
	}
}

function isExistingDirectory(dirPath: string): boolean {
	try {
		return statSync(dirPath).isDirectory();
	} catch {
		return false;
	}
}

function isReadableMarkdownFile(fullPath: string, isFile: boolean, isSymlink: boolean): boolean {
	if (isFile) return true;
	if (!isSymlink) return false;
	try {
		return statSync(fullPath).isFile();
	} catch {
		return false;
	}
}

function scanAgentMarkdownDir(
	dirPath: string | null | undefined,
	source: DiscoveredProfileSource,
): RawSubagentProfileDocument[] {
	if (!dirPath || !isExistingDirectory(dirPath)) return [];
	let entries;
	try {
		entries = readdirSync(dirPath, { withFileTypes: true });
	} catch {
		return [];
	}

	const sorted = entries
		.filter((entry) => entry.name.toLowerCase().endsWith(".md"))
		.sort((a, b) => a.name.localeCompare(b.name, "en"));

	const docs: RawSubagentProfileDocument[] = [];
	for (const entry of sorted) {
		const fullPath = join(dirPath, entry.name);
		if (!isReadableMarkdownFile(fullPath, entry.isFile(), entry.isSymbolicLink())) continue;
		try {
			docs.push({ filePath: fullPath, content: readFileSync(fullPath, "utf8"), source });
		} catch {
			/* Игнорируем нечитаемые файлы профилей без прерывания обнаружения */
		}
	}
	return docs;
}

function findNearestProjectAgentDirs(
	cwd: string,
	userRootRealPaths: ReadonlySet<string>,
): { readonly projectClaudeDir?: string; readonly projectPiDir?: string } {
	const startDir = resolve(cwd);

	let projectClaudeDir: string | undefined;
	let projectPiDir: string | undefined;
	let current = startDir;

	for (;;) {
		if (!projectClaudeDir) {
			const candidate = join(current, ".claude", "agents");
			const real = isExistingDirectory(candidate) ? safeRealpath(candidate) : undefined;
			if (real && !userRootRealPaths.has(real)) projectClaudeDir = candidate;
		}
		if (!projectPiDir) {
			const candidate = join(current, CONFIG_DIR_NAME, "agents");
			const real = isExistingDirectory(candidate) ? safeRealpath(candidate) : undefined;
			if (real && !userRootRealPaths.has(real)) projectPiDir = candidate;
		}
		if (projectClaudeDir && projectPiDir) break;

		const parent = dirname(current);
		if (parent === current) break;
		current = parent;
	}

	return { projectClaudeDir, projectPiDir };
}

/**
 * Обнаруживает доступные `Agent Profile` на диске (`user-claude`, `user-pi`, а при доверии проекту —
 * ближайшие предковые `.claude/agents` и `${CONFIG_DIR_NAME}/agents`) и объединяет их по приоритету.
 */
export function discoverSubagentProfiles(cwd: string, projectTrusted: boolean): SubagentProfile[] {
	const { userClaudeAgentsDir, userPiAgentsDir } = resolveUserDiscoveryRoots();
	const docs: RawSubagentProfileDocument[] = [
		...scanAgentMarkdownDir(userClaudeAgentsDir, "user-claude"),
		...scanAgentMarkdownDir(userPiAgentsDir, "user-pi"),
	];

	if (projectTrusted) {
		const userRealPaths = new Set<string>();
		for (const dir of [userClaudeAgentsDir, userPiAgentsDir]) {
			const real = dir ? safeRealpath(dir) : undefined;
			if (real) userRealPaths.add(real);
		}
		const { projectClaudeDir, projectPiDir } = findNearestProjectAgentDirs(cwd, userRealPaths);
		docs.push(
			...scanAgentMarkdownDir(projectClaudeDir, "project-claude"),
			...scanAgentMarkdownDir(projectPiDir, "project-pi"),
		);
	}

	return mergeSubagentProfiles(docs, { projectTrusted });
}

function createSubagentTracer(requestEnv: NodeJS.ProcessEnv): (event: string, detail?: string) => void {
	const enabled =
		process.env[SUBAGENT_DEBUG_ENV] === "1" || requestEnv[SUBAGENT_DEBUG_ENV] === "1";
	if (!enabled) return () => {};
	const startedAt = Date.now();
	return (event, detail) => {
		const suffix = detail ? ` ${detail}` : "";
		process.stderr.write(`[pi-ui:subagent +${Date.now() - startedAt}ms] ${event}${suffix}\n`);
	};
}

function readTracedEventType(parsed: unknown): string | undefined {
	if (!parsed || typeof parsed !== "object") return undefined;
	const type = (parsed as Record<string, unknown>).type;
	return type === "agent_end" || type === "agent_settled" ? type : undefined;
}

function createNdjsonLineSplitter(onLine: (line: string) => void): {
	readonly push: (chunk: Buffer | string) => void;
	readonly flush: () => void;
} {
	let buffer = "";
	return {
		push(chunk) {
			const parts = chunk.toString().split("\n");
			parts[0] = buffer + (parts[0] ?? "");
			buffer = parts.pop() ?? "";
			for (const part of parts) onLine(part);
		},
		flush() {
			const tail = buffer.trim();
			buffer = "";
			if (tail) onLine(tail);
		},
	};
}

/**
 * Устанавливает граничный порт запуска дочернего процесса `pi` (используется интеграционными тестами ADR-0006).
 */
export function setSubagentProcessLauncher(launcher: SubagentProcessLauncher | undefined): void {
	(globalThis as Record<symbol, SubagentProcessLauncher | undefined>)[PROCESS_LAUNCHER_KEY] = launcher;
}

function resolveDefaultPiInvocation(args: readonly string[]): { command: string; args: string[] } {
	const currentScript = process.argv[1];
	const isBunVirtual =
		currentScript !== undefined &&
		(currentScript.startsWith("/$bunfs/root/") || /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/u.test(currentScript));
	const looksLikePiCli =
		currentScript !== undefined &&
		!isBunVirtual &&
		/(?:^|[/\\])(?:pi(?:\.js|\.mjs)?|cli\.js)$/u.test(currentScript) &&
		existsSync(currentScript);
	if (looksLikePiCli) {
		return { command: process.execPath, args: [currentScript, ...args] };
	}

	const execName = basename(process.execPath).toLowerCase();
	if (!/^(?:node|bun)(?:\.exe)?$/u.test(execName)) {
		return { command: process.execPath, args: [...args] };
	}

	return { command: "pi", args: [...args] };
}

const defaultProcessLauncher: SubagentProcessLauncher = {
	spawn(request: SubagentSpawnRequest): ChildProcess {
		const invocation = resolveDefaultPiInvocation(request.args);
		const useProcessGroup = process.platform !== "win32";
		const child = spawn(invocation.command, invocation.args, {
			cwd: request.cwd,
			env: request.env,
			detached: useProcessGroup,
			shell: false,
			stdio: ["ignore", "pipe", "pipe"],
		});
		if (useProcessGroup) {
			DETACHED_CHILDREN.add(child);
		}
		return child;
	},
	killEscalationMs: DEFAULT_KILL_ESCALATION_MS,
	settleExitGraceMs: DEFAULT_SETTLE_EXIT_GRACE_MS,
	pipeCloseGraceMs: DEFAULT_PIPE_CLOSE_GRACE_MS,
};

function sendTerminationSignal(proc: ChildProcess, sig: NodeJS.Signals): boolean {
	if (DETACHED_CHILDREN.has(proc) && typeof proc.pid === "number" && proc.pid > 0) {
		try {
			process.kill(-proc.pid, sig);
			return true;
		} catch {
			/* Группа процессов могла уже завершиться; пробуем прямой сигнал дочернему процессу */
		}
	}
	try {
		proc.kill(sig);
		return true;
	} catch {
		return false;
	}
}

function getActiveLauncher(): SubagentProcessLauncher {
	return (
		(globalThis as Record<symbol, SubagentProcessLauncher | undefined>)[PROCESS_LAUNCHER_KEY] ??
		defaultProcessLauncher
	);
}

/**
 * Returns the optional `autoDetachMs` test override from the active `SubagentProcessLauncher`.
 */
export function getSubagentAutoDetachMsOverride(): number | undefined {
	const override = getActiveLauncher().autoDetachMs;
	return typeof override === "number" && Number.isFinite(override) && override > 0
		? override
		: undefined;
}

function writePrivateTempFile(
	prefix: string,
	fileName: string,
	content: string,
): { dir: string; filePath: string } {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	const filePath = join(dir, fileName);
	writeFileSync(filePath, content, { encoding: "utf8", mode: 0o600 });
	chmodSync(filePath, 0o600);
	return { dir, filePath };
}

/**
 * Spills a settled foreground `Subagent` report exceeding `MAX_INLINE_OUTPUT_CHARS` to a private temp file.
 */
export function spillSubagentReportToTempFile(rawText: string): FormattedSubagentReport {
	return applyOutputSpill(
		rawText,
		(full) => writePrivateTempFile("pi-ui-subagent-out-", "output.md", full).filePath,
	);
}

/**
 * Creates a private (`0o600`) temporary `outputPath` file for a background `Subagent` run
 * and returns an incremental overwrite port inside the `runner.ts` edge boundary.
 */
export function createSubagentOutputSink(
	runId: string,
	initialContent: string,
): SubagentOutputSink {
	const safeId = runId.replace(/[^\w.-]+/gu, "_") || "run";
	const created = writePrivateTempFile(
		"pi-ui-subagent-bg-",
		`subagent-${safeId}.md`,
		initialContent,
	);
	return {
		outputPath: created.filePath,
		write(content: string): void {
			try {
				writeFileSync(created.filePath, content, { encoding: "utf8", mode: 0o600 });
			} catch {
				/* Ignore transient write errors if the OS cleaned up tempdir during shutdown */
			}
		},
	};
}

/**
 * Проверяет и разрешает рабочий каталог `Subagent` относительно каталога родительской сессии.
 */
export function resolveSubagentWorkingDir(
	parentCwd: string,
	requestedCwd: string | undefined,
): { readonly ok: true; readonly cwd: string } | { readonly ok: false; readonly error: string } {
	const target = requestedCwd?.trim() ? resolve(parentCwd, requestedCwd.trim()) : parentCwd;
	if (!existsSync(target)) {
		return { ok: false, error: `Working directory does not exist: ${target}` };
	}
	try {
		if (!statSync(target).isDirectory()) {
			return { ok: false, error: `Working directory path is not a directory: ${target}` };
		}
	} catch (error) {
		return {
			ok: false,
			error: `Cannot access working directory "${target}": ${error instanceof Error ? error.message : String(error)}`,
		};
	}
	return { ok: true, cwd: target };
}

export interface RunSingleSubagentInput {
	readonly task: string;
	readonly agent?: string;
	readonly roleLabel: string;
	readonly profile?: SubagentProfile;
	readonly cwd: string;
	readonly capabilityExtensions: readonly string[];
	readonly modelSpec?: string;
	readonly modelDisplay?: string;
	readonly thinking?: SubagentThinkingLevel;
	readonly planMode: boolean;
	readonly signal?: AbortSignal;
	readonly skipOutputSpill?: boolean | (() => boolean);
	readonly onUpdate?: (details: SubagentRunDetails) => void;
}

export type RunSingleSubagentOutput = SubagentExecutionOutcome<SubagentRunDetails>;

interface ProcessOutcome {
	readonly code: number | null;
	readonly signal: NodeJS.Signals | null;
	readonly spawnError?: Error;
	readonly wasAborted: boolean;
	readonly stoppedAtMaxTurns: boolean;
	readonly terminatedAfterSettle: boolean;
	readonly stderr: string;
	readonly streamState: SubagentStreamState;
}

function buildRunDetails(
	input: RunSingleSubagentInput,
	streamState: SubagentStreamState,
	meta: {
		readonly status: SubagentRunStatus;
		readonly elapsedMs: number;
		readonly exitCode?: number | null;
		readonly errorMessage?: string;
		readonly stderrExcerpt?: string;
		readonly stoppedAtMaxTurns: boolean;
		readonly persistedOutputPath?: string;
		readonly totalOutputChars: number;
	},
): SubagentRunDetails {
	return {
		agent: input.agent,
		roleLabel: input.roleLabel,
		task: input.task,
		cwd: input.cwd,
		status: meta.status,
		resolvedModel: input.modelDisplay ?? streamState.reportedModel,
		resolvedModelSpec: input.modelSpec,
		resolvedThinking: input.thinking,
		planMode: input.planMode || input.profile?.permissionMode === "plan",
		activeTool: meta.status === "running" ? streamState.activeTool : undefined,
		steps: streamState.steps,
		turns: streamState.turns || streamState.assistantMessages,
		maxTurns: streamState.maxTurns,
		toolCalls: streamState.toolCalls,
		elapsedMs: meta.elapsedMs,
		usage: streamState.usage,
		finalOutput: streamState.finalOutput,
		errorMessage: meta.errorMessage ?? streamState.errorMessage,
		stderrExcerpt: meta.stderrExcerpt,
		exitCode: meta.exitCode,
		stoppedAtMaxTurns: meta.stoppedAtMaxTurns,
		persistedOutputPath: meta.persistedOutputPath,
		totalOutputChars: meta.totalOutputChars,
	};
}

function resolveSettledStatus(outcome: ProcessOutcome): Exclude<SubagentRunStatus, "running"> {
	if (outcome.wasAborted) return "aborted";
	if (outcome.stoppedAtMaxTurns) return "max-turns";
	if (outcome.spawnError) return "failed";
	if (outcome.terminatedAfterSettle) {
		if (outcome.streamState.settledAborted) return "aborted";
		return outcome.streamState.stopReason === "error" ? "failed" : "completed";
	}
	if (outcome.signal) return "failed";
	if (outcome.code !== null && outcome.code !== 0) return "failed";
	if (outcome.streamState.stopReason === "error") return "failed";
	return "completed";
}

function resolveSubagentErrorMessage(outcome: ProcessOutcome): string | undefined {
	if (outcome.spawnError) return outcome.spawnError.message;
	if (outcome.streamState.errorMessage) return outcome.streamState.errorMessage;
	const unexpectedSignal =
		outcome.signal &&
		!outcome.wasAborted &&
		!outcome.stoppedAtMaxTurns &&
		!outcome.terminatedAfterSettle;
	return unexpectedSignal ? `Terminated by signal ${outcome.signal}` : undefined;
}

function clearOptionalTimer(timer: ReturnType<typeof setTimeout> | undefined): undefined {
	if (timer) clearTimeout(timer);
	return undefined;
}

interface ChildProcessGuard {
	readonly markExited: () => void;
	readonly terminate: () => void;
	readonly armSettleGrace: (onExpire: () => void) => void;
	readonly clearSettleGrace: () => void;
	readonly armPipeCloseGrace: (onExpire: () => void) => void;
	readonly dispose: () => void;
}

function createChildProcessGuard(
	proc: ChildProcess,
	timings: {
		readonly killEscalationMs: number;
		readonly settleExitGraceMs: number;
		readonly pipeCloseGraceMs: number;
	},
): ChildProcessGuard {
	let exited = false;
	let killTimer: ReturnType<typeof setTimeout> | undefined;
	let settleTimer: ReturnType<typeof setTimeout> | undefined;
	let pipeCloseTimer: ReturnType<typeof setTimeout> | undefined;

	const isAlive = () => !exited && proc.exitCode === null && proc.signalCode === null;

	const terminate = () => {
		if (!isAlive() || !sendTerminationSignal(proc, "SIGTERM")) return;
		if (!killTimer) {
			killTimer = setTimeout(() => {
				killTimer = undefined;
				if (isAlive()) sendTerminationSignal(proc, "SIGKILL");
			}, timings.killEscalationMs);
			killTimer.unref?.();
		}
	};

	return {
		markExited() {
			exited = true;
			killTimer = clearOptionalTimer(killTimer);
			settleTimer = clearOptionalTimer(settleTimer);
		},
		terminate,
		armSettleGrace(onExpire) {
			if (settleTimer || exited) return;
			settleTimer = setTimeout(() => {
				settleTimer = undefined;
				if (!exited) onExpire();
			}, timings.settleExitGraceMs);
			settleTimer.unref?.();
		},
		clearSettleGrace() {
			settleTimer = clearOptionalTimer(settleTimer);
		},
		armPipeCloseGrace(onExpire) {
			if (pipeCloseTimer) return;
			pipeCloseTimer = setTimeout(() => {
				pipeCloseTimer = undefined;
				onExpire();
			}, timings.pipeCloseGraceMs);
			pipeCloseTimer.unref?.();
		},
		dispose() {
			killTimer = clearOptionalTimer(killTimer);
			settleTimer = clearOptionalTimer(settleTimer);
			pipeCloseTimer = clearOptionalTimer(pipeCloseTimer);
		},
	};
}

function spawnAndStreamSubagent(
	request: SubagentSpawnRequest,
	maxTurns: number,
	signal: AbortSignal | undefined,
	onProgress: (state: SubagentStreamState) => void,
): Promise<ProcessOutcome> {
	const launcher = getActiveLauncher();
	const trace = createSubagentTracer(request.env);
	const timings = {
		killEscalationMs: launcher.killEscalationMs ?? DEFAULT_KILL_ESCALATION_MS,
		settleExitGraceMs: launcher.settleExitGraceMs ?? DEFAULT_SETTLE_EXIT_GRACE_MS,
		pipeCloseGraceMs: launcher.pipeCloseGraceMs ?? DEFAULT_PIPE_CLOSE_GRACE_MS,
	};

	return new Promise<ProcessOutcome>((resolveOutcome) => {
		let streamState = createInitialStreamState(maxTurns);
		let stderr = "";
		let settled = false;
		let wasAborted = false;
		let stoppedAtMaxTurns = false;
		let terminatedAfterSettle = false;
		let guard: ChildProcessGuard | undefined;
		let proc: ChildProcess;

		const onAbort = () => {
			wasAborted = true;
			trace("abort");
			guard?.clearSettleGrace();
			guard?.terminate();
		};

		const finish = (code: number | null, termSignal: NodeJS.Signals | null, spawnError?: Error) => {
			if (settled) return;
			settled = true;
			trace("finish", `code=${code} signal=${termSignal ?? "none"} settled=${streamState.settled}`);
			guard?.dispose();
			signal?.removeEventListener("abort", onAbort);
			resolveOutcome({
				code,
				signal: termSignal,
				spawnError,
				wasAborted,
				stoppedAtMaxTurns,
				terminatedAfterSettle,
				stderr,
				streamState,
			});
		};

		const handleLine = (line: string) => {
			const trimmed = line.trim();
			if (!trimmed || stoppedAtMaxTurns || wasAborted) return;
			let parsed: unknown;
			try {
				parsed = JSON.parse(trimmed);
			} catch {
				return;
			}
			const tracedType = readTracedEventType(parsed);
			if (tracedType) trace("event", tracedType);
			const reduction = reduceSubagentJsonEvent(streamState, parsed);
			streamState = reduction.state;
			if (reduction.changed) onProgress(streamState);
			if (reduction.shouldStopForMaxTurns) {
				stoppedAtMaxTurns = true;
				trace("max-turns", `turns=${streamState.turns}`);
				guard?.clearSettleGrace();
				guard?.terminate();
				return;
			}
			if (streamState.settled) {
				guard?.armSettleGrace(() => {
					if (settled || !streamState.settled) return;
					terminatedAfterSettle = true;
					trace("settle-grace-expired", "terminating child process group");
					guard?.terminate();
				});
			} else {
				guard?.clearSettleGrace();
			}
		};

		const stdoutLines = createNdjsonLineSplitter(handleLine);

		trace("spawn", `cwd=${request.cwd} args=${request.args.join(" ")}`);
		try {
			proc = launcher.spawn(request);
		} catch (error) {
			finish(null, null, error instanceof Error ? error : new Error(String(error)));
			return;
		}
		guard = createChildProcessGuard(proc, timings);

		proc.stdout?.on("data", stdoutLines.push);
		proc.stderr?.on("data", (chunk: Buffer | string) => {
			stderr += chunk.toString();
		});
		proc.on("exit", (code, termSignal) => {
			trace("exit", `code=${code} signal=${termSignal ?? "none"}`);
			guard?.markExited();
			if (!settled) {
				guard?.armPipeCloseGrace(() => {
					if (settled) return;
					trace("pipe-close-grace-expired", "destroying stdio pipes");
					stdoutLines.flush();
					finish(code, termSignal);
					proc.stdout?.destroy();
					proc.stderr?.destroy();
				});
			}
		});
		proc.on("error", (error) => finish(null, null, error));
		proc.on("close", (code, termSignal) => {
			trace("close", `code=${code} signal=${termSignal ?? "none"}`);
			stdoutLines.flush();
			finish(code, termSignal);
		});

		if (signal) {
			if (signal.aborted) onAbort();
			else signal.addEventListener("abort", onAbort, { once: true });
		}
	});
}

/**
 * Запускает одиночный дочерний `Subagent` в изолированном процессе `pi --mode json -p --no-session`.
 */
export async function runSingleSubagent(
	input: RunSingleSubagentInput,
): Promise<RunSingleSubagentOutput> {
	const startedAt = Date.now();
	const maxTurns = input.profile?.maxTurns ?? DEFAULT_MAX_TURNS;

	if (input.signal?.aborted) {
		const initial = createInitialStreamState(maxTurns);
		const report = formatSubagentFinalReport({
			status: "aborted",
			finalOutput: "",
			maxTurns,
			persistOutput: (full) => writePrivateTempFile("pi-ui-subagent-out-", "output.md", full).filePath,
		});
		const details = buildRunDetails(input, initial, {
			status: "aborted",
			elapsedMs: 0,
			stoppedAtMaxTurns: false,
			totalOutputChars: report.totalOutputChars,
		});
		return { text: report.text, details, usage: initial.usage, isError: false };
	}

	let tempPromptDir: string | undefined;
	let tempPromptPath: string | undefined;

	try {
		if (input.profile?.systemPrompt?.trim()) {
			const safeRole = input.roleLabel.replace(/[^\w.-]+/gu, "_");
			const created = writePrivateTempFile(
				"pi-ui-subagent-prompt-",
				`prompt-${safeRole}.md`,
				input.profile.systemPrompt,
			);
			tempPromptDir = created.dir;
			tempPromptPath = created.filePath;
		}

		const args = buildSubagentCliArgs({
			task: input.task,
			profile: input.profile,
			capabilityExtensions: input.capabilityExtensions,
			modelSpec: input.modelSpec,
			thinking: input.thinking,
			planMode: input.planMode,
			appendSystemPromptPath: tempPromptPath,
		});

		/* Не мутируем и не фильтруем сторонние переменные окружения терминала (ADR-0011). */
		const nextDepth = readSubagentDepth(process.env) + 1;
		const childEnv: NodeJS.ProcessEnv = {
			...process.env,
			[SUBAGENT_DEPTH_ENV]: String(nextDepth),
		};

		const emitRunning = (state: SubagentStreamState) => {
			input.onUpdate?.(
				buildRunDetails(input, state, {
					status: "running",
					elapsedMs: Date.now() - startedAt,
					stoppedAtMaxTurns: false,
					totalOutputChars: state.finalOutput.length,
				}),
			);
		};

		emitRunning(createInitialStreamState(maxTurns));

		const outcome = await spawnAndStreamSubagent(
			{ args, cwd: input.cwd, env: childEnv },
			maxTurns,
			input.signal,
			emitRunning,
		);

		const status = resolveSettledStatus(outcome);
		const reportedExitCode = outcome.terminatedAfterSettle ? undefined : outcome.code;
		const errorMessage = resolveSubagentErrorMessage(outcome);

		const reportInput = {
			status,
			finalOutput: outcome.streamState.finalOutput,
			maxTurns,
			exitCode: reportedExitCode,
			errorMessage,
			stderr: outcome.stderr,
		} as const;
		const shouldSkipSpill =
			typeof input.skipOutputSpill === "function"
				? input.skipOutputSpill()
				: Boolean(input.skipOutputSpill);
		const rawText = buildRawSubagentReport(reportInput);
		const report: FormattedSubagentReport = shouldSkipSpill
			? { text: rawText, totalOutputChars: rawText.length }
			: spillSubagentReportToTempFile(rawText);

		const details = buildRunDetails(input, outcome.streamState, {
			status,
			elapsedMs: Date.now() - startedAt,
			exitCode: reportedExitCode,
			errorMessage,
			stderrExcerpt: outcome.stderr.trim() ? outcome.stderr.trim().slice(0, 600) : undefined,
			stoppedAtMaxTurns: outcome.stoppedAtMaxTurns,
			persistedOutputPath: report.persistedOutputPath,
			totalOutputChars: report.totalOutputChars,
		});

		return {
			text: report.text,
			details,
			usage: outcome.streamState.usage,
			isError: status === "failed",
		};
	} finally {
		if (tempPromptDir) {
			rmSync(tempPromptDir, { recursive: true, force: true });
		}
	}
}
