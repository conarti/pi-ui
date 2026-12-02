import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import {
	buildSubagentCliArgs,
	createInitialStreamState,
	DEFAULT_MAX_TURNS,
	formatSubagentFinalReport,
	readSubagentDepth,
	reduceSubagentJsonEvent,
	SUBAGENT_DEPTH_ENV,
	type SubagentProfile,
	type SubagentRunDetails,
	type SubagentRunStatus,
	type SubagentStreamState,
	type SubagentThinkingLevel,
	type SubagentUsage,
} from "./core.ts";

export interface SubagentSpawnRequest {
	readonly args: readonly string[];
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
}

export interface SubagentProcessLauncher {
	spawn(request: SubagentSpawnRequest): ChildProcess;
	readonly killEscalationMs?: number;
}

const DEFAULT_KILL_ESCALATION_MS = 2_000;
const PROCESS_LAUNCHER_KEY = Symbol.for("conarti.pi-ui.subagent-process-launcher.v1");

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
		return spawn(invocation.command, invocation.args, {
			cwd: request.cwd,
			env: request.env,
			shell: false,
			stdio: ["ignore", "pipe", "pipe"],
		});
	},
	killEscalationMs: DEFAULT_KILL_ESCALATION_MS,
};

function getActiveLauncher(): SubagentProcessLauncher {
	return (
		(globalThis as Record<symbol, SubagentProcessLauncher | undefined>)[PROCESS_LAUNCHER_KEY] ??
		defaultProcessLauncher
	);
}

function writePrivateTempFile(prefix: string, fileName: string, content: string): { dir: string; filePath: string } {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	const filePath = join(dir, fileName);
	writeFileSync(filePath, content, { encoding: "utf8", mode: 0o600 });
	chmodSync(filePath, 0o600);
	return { dir, filePath };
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
	readonly onUpdate?: (details: SubagentRunDetails) => void;
}

export interface RunSingleSubagentOutput {
	readonly text: string;
	readonly details: SubagentRunDetails;
	readonly usage: SubagentUsage;
	readonly isError: boolean;
}

interface ProcessOutcome {
	readonly code: number | null;
	readonly signal: NodeJS.Signals | null;
	readonly spawnError?: Error;
	readonly wasAborted: boolean;
	readonly stoppedAtMaxTurns: boolean;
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
	if (outcome.signal) return "failed";
	if (outcome.code !== null && outcome.code !== 0) return "failed";
	if (outcome.streamState.stopReason === "error") return "failed";
	return "completed";
}

function spawnAndStreamSubagent(
	request: SubagentSpawnRequest,
	maxTurns: number,
	signal: AbortSignal | undefined,
	onProgress: (state: SubagentStreamState) => void,
): Promise<ProcessOutcome> {
	const launcher = getActiveLauncher();
	const killEscalationMs = launcher.killEscalationMs ?? DEFAULT_KILL_ESCALATION_MS;

	return new Promise<ProcessOutcome>((resolveOutcome) => {
		let streamState = createInitialStreamState(maxTurns);
		let stderr = "";
		let lineBuffer = "";
		let settled = false;
		let exited = false;
		let wasAborted = false;
		let stoppedAtMaxTurns = false;
		let killTimer: ReturnType<typeof setTimeout> | undefined;
		let proc: ChildProcess | undefined;

		const clearKillTimer = () => {
			if (killTimer) {
				clearTimeout(killTimer);
				killTimer = undefined;
			}
		};

		const terminateChild = () => {
			if (!proc || exited || proc.exitCode !== null || proc.signalCode !== null) return;
			try {
				proc.kill("SIGTERM");
			} catch {
				return;
			}
			if (!killTimer) {
				killTimer = setTimeout(() => {
					if (proc && !exited && proc.exitCode === null && proc.signalCode === null) {
						try {
							proc.kill("SIGKILL");
						} catch {
							/* Процесс уже завершился к моменту эскалации SIGKILL */
						}
					}
				}, killEscalationMs);
				killTimer.unref?.();
			}
		};

		const onAbort = () => {
			wasAborted = true;
			terminateChild();
		};

		const finish = (code: number | null, termSignal: NodeJS.Signals | null, spawnError?: Error) => {
			if (settled) return;
			settled = true;
			clearKillTimer();
			signal?.removeEventListener("abort", onAbort);
			resolveOutcome({
				code,
				signal: termSignal,
				spawnError,
				wasAborted,
				stoppedAtMaxTurns,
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
			const reduction = reduceSubagentJsonEvent(streamState, parsed);
			streamState = reduction.state;
			if (reduction.changed) {
				onProgress(streamState);
			}
			if (reduction.shouldStopForMaxTurns) {
				stoppedAtMaxTurns = true;
				terminateChild();
			}
		};

		try {
			proc = launcher.spawn(request);
		} catch (error) {
			finish(null, null, error instanceof Error ? error : new Error(String(error)));
			return;
		}

		proc.stdout?.on("data", (chunk: Buffer | string) => {
			const parts = chunk.toString().split("\n");
			parts[0] = lineBuffer + (parts[0] ?? "");
			lineBuffer = parts.pop() ?? "";
			for (const part of parts) handleLine(part);
		});

		proc.stderr?.on("data", (chunk: Buffer | string) => {
			stderr += chunk.toString();
		});

		proc.on("exit", () => {
			exited = true;
			clearKillTimer();
		});

		proc.on("error", (error) => {
			finish(null, null, error);
		});

		proc.on("close", (code, termSignal) => {
			if (lineBuffer.trim()) handleLine(lineBuffer);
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
		const errorMessage =
			outcome.spawnError?.message ??
			outcome.streamState.errorMessage ??
			(outcome.signal && !outcome.wasAborted && !outcome.stoppedAtMaxTurns
				? `Terminated by signal ${outcome.signal}`
				: undefined);

		const report = formatSubagentFinalReport({
			status,
			finalOutput: outcome.streamState.finalOutput,
			maxTurns,
			exitCode: outcome.code,
			errorMessage,
			stderr: outcome.stderr,
			persistOutput: (full) => writePrivateTempFile("pi-ui-subagent-out-", "output.md", full).filePath,
		});

		const details = buildRunDetails(input, outcome.streamState, {
			status,
			elapsedMs: Date.now() - startedAt,
			exitCode: outcome.code,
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
