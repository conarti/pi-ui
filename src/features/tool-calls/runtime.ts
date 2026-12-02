import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { BREATHING_TICK_MS, subscribePeriodicTicks } from "../../shared/animation-scheduler.ts";
import { isSilentModeActive } from "../silent-mode/index.ts";
import { DEFAULT_CONFIG } from "./config.ts";
import { evictSettledOrOldest } from "./core.ts";
import { pathOf } from "./invocation.ts";
import {
	SUPPORTED_TOOL_SET,
	type CompactToolName,
	type CompactToolsConfig,
	type RenderContext,
	type RowState,
	type ToolArgs,
} from "./types.ts";

const MAX_TRACKED_ROWS = 2_000;
const MAX_WRITE_SNAPSHOT_BYTES = 512 * 1024;
const INDICATOR_INTERVAL_MS = BREATHING_TICK_MS;
const UNDRAWN_ROW_MS = 1_500;
const EXECUTION_TIMINGS_KEY = Symbol.for("pi.compact-tools.execution-timings");
const WRITE_BASELINES_KEY = Symbol.for("conarti.pi-ui.write-baselines.v1");

export interface ExecutionTiming {
	startedAt: number;
	endedAt?: number;
	durationMs?: number;
}

export function validDurationMs(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

interface IndicatorSlot {
	invalidate: () => void;
	drawnAt: number;
}

function resolveWriteTargetPath(rawPath: string, cwd: string): string {
	const cleaned = rawPath
		.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/gu, " ")
		.replace(/^@/u, "");
	if (cleaned === "~") return homedir();
	if (cleaned.startsWith("~/") || cleaned.startsWith("~\\")) {
		return resolve(homedir(), cleaned.slice(2));
	}
	return resolve(cwd, cleaned);
}

function readUtf8Baseline(absPath: string): string | null {
	try {
		const stat = statSync(absPath);
		if (!stat.isFile() || stat.size > MAX_WRITE_SNAPSHOT_BYTES) return null;
		const buf = readFileSync(absPath);
		return buf.includes(0) ? null : buf.toString("utf8");
	} catch {
		return null;
	}
}

export class ToolRuntime {
	private configValue = DEFAULT_CONFIG;
	private configRevision: object = {};
	private readonly executionTimings: Map<string, ExecutionTiming>;
	private readonly writeBaselines: Map<string, string | null>;
	private readonly indicators = new Map<string, IndicatorSlot>();
	private readonly currentCalls = new Set<string>();
	private readonly groupedExplorations = new Set<string>();
	private indicatorFrame = 0;
	private stopIndicatorTicks: (() => void) | undefined;
	private requestRender: (() => void) | undefined;
	private busy: boolean | undefined;

	constructor(private readonly clock: () => number = () => performance.now()) {
		const holder = globalThis as Record<symbol, unknown>;
		let timings = holder[EXECUTION_TIMINGS_KEY] as Map<string, ExecutionTiming> | undefined;
		if (!timings) {
			timings = new Map();
			holder[EXECUTION_TIMINGS_KEY] = timings;
		}
		this.executionTimings = timings;

		let baselines = holder[WRITE_BASELINES_KEY] as Map<string, string | null> | undefined;
		if (!baselines) {
			baselines = new Map();
			holder[WRITE_BASELINES_KEY] = baselines;
		}
		this.writeBaselines = baselines;
	}

	get config(): CompactToolsConfig {
		return this.configValue;
	}

	get frame(): number {
		return this.indicatorFrame;
	}

	timing(toolCallId: string): Readonly<ExecutionTiming> | undefined {
		return this.executionTimings.get(toolCallId);
	}

	configure(config: CompactToolsConfig): void {
		this.configValue = config;
		this.configRevision = {};
	}

	clearTimings(): void {
		this.executionTimings.clear();
		this.writeBaselines.clear();
		this.groupedExplorations.clear();
	}

	clearGroupedExplorations(): void {
		this.groupedExplorations.clear();
	}

	markGroupedExplorationOpen(toolCallId: string): void {
		this.groupedExplorations.add(toolCallId);
	}

	isGroupedExplorationOpen(toolCallId: string): boolean {
		return this.groupedExplorations.has(toolCallId);
	}

	captureWriteBaseline(toolCallId: string, args: unknown, cwd?: string): void {
		if (!toolCallId || this.writeBaselines.has(toolCallId)) return;
		const rec = typeof args === "object" && args !== null ? (args as ToolArgs) : {};
		const rawPath = pathOf(rec).trim();
		if (!rawPath) return;
		const absPath = resolveWriteTargetPath(rawPath, cwd ?? process.cwd());
		this.writeBaselines.set(toolCallId, readUtf8Baseline(absPath));
		if (this.writeBaselines.size > MAX_TRACKED_ROWS) {
			const oldest = this.writeBaselines.keys().next().value;
			if (oldest !== undefined) this.writeBaselines.delete(oldest);
		}
	}

	writeBaseline(toolCallId: string): string | undefined {
		const value = this.writeBaselines.get(toolCallId);
		return typeof value === "string" ? value : undefined;
	}

	reset(clearTimings: boolean): void {
		this.stopIndicators();
		if (clearTimings) this.clearTimings();
	}

	bindRenderer(requestRender: (() => void) | undefined): void {
		this.requestRender = requestRender;
	}

	repaint(): void {
		if (!isSilentModeActive()) this.requestRender?.();
	}

	setBusy(busy: boolean): void {
		if (busy && this.busy !== true) this.currentCalls.clear();
		this.busy = busy;
		if (busy) return;
		const animating = this.indicators.size > 0;
		this.stopIndicators();
		if (animating) this.requestRender?.();
	}

	noteCall(toolCallId: string): void {
		this.currentCalls.add(toolCallId);
	}

	canRun(toolCallId: string): boolean {
		return this.busy === undefined || (this.busy && this.currentCalls.has(toolCallId));
	}

	syncIndicator(toolCallId: string, running: boolean, invalidate: () => void): number {
		if (!running) {
			this.removeIndicator(toolCallId);
			return 0;
		}
		const indicator = this.indicators.get(toolCallId);
		if (indicator) {
			indicator.invalidate = invalidate;
			indicator.drawnAt = this.clock();
		} else {
			this.indicators.set(toolCallId, { invalidate, drawnAt: this.clock() });
		}
		this.stopIndicatorTicks ??= subscribePeriodicTicks(
			() => this.tick(),
			INDICATOR_INTERVAL_MS,
			() => {
				this.stopIndicatorTicks = undefined;
			},
		);
		return this.indicatorFrame;
	}

	keepAnimating(toolCallId: string): void {
		const indicator = this.indicators.get(toolCallId);
		if (indicator) indicator.drawnAt = this.clock();
	}

	syncExpansion(state: RowState, hostExpanded: boolean, name: string): boolean {
		const initialized = this.initializeExpansion(state, name, hostExpanded);
		if (!initialized && state.lastHostExpanded !== hostExpanded) {
			state.lastHostExpanded = hostExpanded;
			state.expanded = hostExpanded;
			state.preview = !hostExpanded && !this.autoCompact(name);
		}
		return state.expanded ?? false;
	}

	setResultAvailable(state: RowState, name: string, available: boolean): void {
		this.initializeExpansion(state, name);
		state.hasResult = available;
	}

	syncRow(ctx: RenderContext, finished = false): RowState {
		const state = ctx.state;
		this.restoreTiming(state, ctx.toolCallId);
		if (validDurationMs(ctx.durationMs)) state.durationMs = ctx.durationMs;
		const started = this.canRun(ctx.toolCallId) && ctx.executionStarted;
		if (started && state.startedAt === undefined) state.startedAt = Date.now();
		if (finished) {
			state.finished = true;
			if (state.startedAt !== undefined && state.endedAt === undefined) {
				state.endedAt = Date.now();
			}
			this.removeIndicator(ctx.toolCallId);
		}
		this.persistTiming(state, ctx.toolCallId);
		return state;
	}

	noteExecutionStart(toolCallId: string): void {
		if (!this.executionTimings.has(toolCallId)) {
			this.executionTimings.set(toolCallId, { startedAt: Date.now() });
		}
		this.trimTimings();
	}

	noteExecutionEnd(toolCallId: string, durationMs?: number): void {
		const timing = this.executionTimings.get(toolCallId) ?? { startedAt: Date.now() };
		timing.endedAt ??= Date.now();
		if (validDurationMs(durationMs)) timing.durationMs = durationMs;
		this.executionTimings.set(toolCallId, timing);
		this.trimTimings();
	}

	private tick(): void {
		this.indicatorFrame++;
		const requestRender = this.requestRender;
		if (requestRender) {
			const oldest = this.clock() - UNDRAWN_ROW_MS;
			for (const [toolCallId, indicator] of this.indicators) {
				if (indicator.drawnAt < oldest) this.removeIndicator(toolCallId);
			}
			if (this.indicators.size === 0) return;
		}
		if (isSilentModeActive()) return;
		if (requestRender) {
			requestRender();
			return;
		}
		for (const { invalidate } of this.indicators.values()) invalidate();
	}

	private removeIndicator(toolCallId: string): void {
		this.indicators.delete(toolCallId);
		if (this.indicators.size > 0) return;
		this.stopIndicatorTicks?.();
		this.stopIndicatorTicks = undefined;
		this.indicatorFrame = 0;
	}

	private stopIndicators(): void {
		this.stopIndicatorTicks?.();
		this.stopIndicatorTicks = undefined;
		this.indicators.clear();
		this.indicatorFrame = 0;
	}

	private autoCompact(name: string): boolean {
		return SUPPORTED_TOOL_SET.has(name)
			? this.configValue.auto_compact[name as CompactToolName]
			: (this.configValue.auto_compact[name] ?? this.configValue.custom_tools.auto_compact);
	}

	private initializeExpansion(state: RowState, name: string, hostExpanded = false): boolean {
		if (state.configRevision === this.configRevision) return false;
		state.configRevision = this.configRevision;
		state.lastHostExpanded = hostExpanded;
		state.expanded = hostExpanded;
		state.preview = !hostExpanded && !this.autoCompact(name);
		return true;
	}

	private restoreTiming(state: RowState, toolCallId: string): void {
		const timing = this.executionTimings.get(toolCallId);
		if (!timing) return;
		state.startedAt = timing.startedAt;
		state.endedAt = timing.endedAt;
		if (validDurationMs(timing.durationMs)) state.durationMs = timing.durationMs;
	}

	private persistTiming(state: RowState, toolCallId: string): void {
		if (state.startedAt === undefined) return;
		const timing = this.executionTimings.get(toolCallId) ?? { startedAt: state.startedAt };
		timing.startedAt = state.startedAt;
		if (state.endedAt !== undefined) timing.endedAt = state.endedAt;
		if (validDurationMs(state.durationMs)) timing.durationMs = state.durationMs;
		this.executionTimings.set(toolCallId, timing);
		this.trimTimings();
	}

	private trimTimings(): void {
		evictSettledOrOldest(
			this.executionTimings,
			MAX_TRACKED_ROWS,
			(timing) => timing.endedAt !== undefined,
		);
	}
}
