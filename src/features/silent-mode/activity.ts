import {
	UserMessageComponent,
	type ExtensionAPI,
	type ExtensionContext,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import type { ScrollView, TUI } from "@earendil-works/pi-tui";
import { subscribePeriodicTicks } from "../../shared/animation-scheduler.ts";
import { EMPTY_RENDER_LINES, themeFgRgb } from "../../shared/ansi.ts";
import { getActiveHostRuntime, type HostRuntimeHandle } from "../../shared/host-runtime.ts";
import { hookMethod } from "../../shared/runtime-hooks.ts";
import {
	activityGlow,
	interpolateRgb,
	perPalette,
	type ThinkingLevel,
} from "../../shared/theme-contrast.ts";

const ACTIVITY_STATE = Symbol.for("pi-compact-tools.silent.activity.state");
const LEGACY_USER_RENDER = Symbol.for("pi-compact-tools.silent.activity.originalUserRender");
const LEGACY_TRANSCRIPT_RENDER = Symbol.for("pi-compact-tools.silent.activity.originalTranscriptRender");
const LEGACY_GAP_RENDER = Symbol.for("pi-compact-tools.silent.activity.originalGapRender");

const MOUNTED_CHILDREN = 7;
const WIDGETS_ABOVE_CHILD = 3;
const BREATH_FRAMES = 26;
const DOT_COUNT = 9;
const LABEL_COLUMN = 3;
const DOT = "━";
const AFTERGLOW = 0.6;
const AFTERGLOW_FRAMES = 8;
const SUBSTEPS = 8;
const TONE_LEVELS = 32;
const TONE_GAMMA = 0.75;

function lightPosition(time: number): number {
	const step = ((time % BREATH_FRAMES) + BREATH_FRAMES) % BREATH_FRAMES;
	const half = BREATH_FRAMES / 2;
	const run = step < half ? step / half : (BREATH_FRAMES - step) / half;
	return run * run * run * (run * (run * 6 - 15) + 10) * (DOT_COUNT - 1);
}

function cellAt(time: number): number {
	return Math.round(lightPosition(time));
}

function resolveSweepDirection(frame: number, head: number): 1 | -1 {
	for (let sample = 1; sample <= BREATH_FRAMES * SUBSTEPS; sample++) {
		const previous = cellAt(frame - sample / SUBSTEPS);
		if (previous !== head) return head > previous ? 1 : -1;
	}
	return 1;
}

function sampleCellAfterglow(frame: number, index: number): number {
	for (let sample = 0; sample <= AFTERGLOW_FRAMES * SUBSTEPS; sample++) {
		if (cellAt(frame - sample / SUBSTEPS) === index) {
			return Math.round(AFTERGLOW ** (sample / SUBSTEPS) * TONE_LEVELS) / TONE_LEVELS;
		}
	}
	return 0;
}

function computeFrame(frame: number): number[] {
	const head = cellAt(frame);
	const direction = resolveSweepDirection(frame, head);
	return Array.from({ length: DOT_COUNT }, (_, index) => {
		if ((index - head) * direction > 0) return 0;
		return sampleCellAfterglow(frame, index);
	});
}

const FRAMES: readonly (readonly number[])[] = Array.from({ length: BREATH_FRAMES }, (_, frame) =>
	computeFrame(frame),
);
const FRAME_CHANGED: readonly boolean[] = FRAMES.map((cells, frame) => {
	const previous = FRAMES[(frame + BREATH_FRAMES - 1) % BREATH_FRAMES]!;
	return cells.some((value, index) => value !== previous[index]);
});

function frameIndex(frame: number): number {
	return ((Math.floor(frame) % BREATH_FRAMES) + BREATH_FRAMES) % BREATH_FRAMES;
}

export function frameChanges(frame: number): boolean {
	return FRAME_CHANGED[frameIndex(frame)]!;
}

type PaintedBreath = readonly (readonly string[])[];

function paintedBreath(theme: Theme, level: ThinkingLevel): PaintedBreath {
	const byLevel = perPalette(theme, "activity-breath", () => new Map<ThinkingLevel, PaintedBreath>());
	let breath = byLevel.get(level);
	if (!breath) {
		const glow = activityGlow(theme, level);
		const paint = (intensity: number) =>
			glow
				? themeFgRgb(theme, interpolateRgb(glow.from, glow.to, intensity ** TONE_GAMMA), DOT)
				: theme.fg(intensity > 0.5 ? "text" : "dim", DOT);
		breath = FRAMES.map((cells) => cells.map(paint));
		byLevel.set(level, breath);
	}
	return breath;
}

export function renderActivityDots(
	frame: number,
	width: number,
	theme: Theme,
	level: ThinkingLevel = "medium",
	column = LABEL_COLUMN,
): string[] {
	if (width <= 0) return [];
	const indent = Math.max(0, Math.min(column, width - 1));
	const fitting = Math.min(DOT_COUNT, width - indent);
	return [" ".repeat(indent) + paintedBreath(theme, level)[frameIndex(frame)]!.slice(0, fitting).join("")];
}

export function attachActivityToUserMessage(lines: string[], activity: string): string[] {
	return [...lines, activity];
}

interface ActivityState {
	active: boolean;
	frame: number;
	level?: ThinkingLevel;
	theme?: Theme;
	tui?: TUI;
	target?: UserMessageComponent;
	candidate?: UserMessageComponent;
	selectionPending?: boolean;
}

function sharedActivityState(): ActivityState {
	const holder = globalThis as Record<symbol, ActivityState | undefined>;
	let state = holder[ACTIVITY_STATE];
	if (!state) {
		state = { active: false, frame: 0 };
		holder[ACTIVITY_STATE] = state;
	}
	return state;
}

export function bottomAlignTranscript(lines: string[], viewportHeight: number): string[] {
	const gap = Math.max(0, Math.floor(viewportHeight) - lines.length);
	return gap > 0 ? [...Array<string>(gap).fill(""), ...lines] : lines;
}

function patchTranscriptAlignment(tui: TUI, hostScroll?: ScrollView): void {
	const getPrimary = Reflect.get(tui, "getPrimaryScrollView");
	const resolvedScroll = hostScroll ?? (typeof getPrimary === "function" ? getPrimary.call(tui) : undefined);
	if (typeof resolvedScroll !== "object" || resolvedScroll === null) return;
	const document = Reflect.get(resolvedScroll, "child");
	if (typeof document !== "object" || document === null) return;
	hookMethod(
		document,
		"render",
		"activity.transcriptRender",
		(self, args, original) => {
			const lines: string[] = original.apply(self, args);
			if (!sharedActivityState().active) return lines;
			if (Reflect.get(tui, "mode") === "regular") return lines;
			const liveScroll = getActiveHostRuntime()?.scroll ?? resolvedScroll;
			const height = typeof liveScroll === "object" && liveScroll !== null
				? Reflect.get(liveScroll, "viewportHeight")
				: undefined;
			return typeof height === "number" ? bottomAlignTranscript(lines, height) : lines;
		},
		[LEGACY_TRANSCRIPT_RENDER],
	);
}

interface ContainerLike {
	children?: unknown[];
	render(width: number): readonly string[];
}

function isSpacer(node: unknown): boolean {
	return typeof node === "object" && node !== null && node.constructor?.name === "Spacer";
}

function patchEditorGap(tui: TUI): void {
	const children = Reflect.get(tui, "children");
	if (!Array.isArray(children) || children.length !== MOUNTED_CHILDREN) return;
	const gap = children[WIDGETS_ABOVE_CHILD] as ContainerLike | undefined;
	if (!gap || !Array.isArray(gap.children)) return;
	hookMethod(
		gap,
		"render",
		"activity.editorGap",
		(self: ContainerLike, args, original) => {
			if (!sharedActivityState().active) return original.apply(self, args);
			return (self.children ?? []).every(isSpacer) ? EMPTY_RENDER_LINES : original.apply(self, args);
		},
		[LEGACY_GAP_RENDER],
	);
}

function scheduleTargetCommit(state: ActivityState): void {
	if (state.selectionPending) return;
	state.selectionPending = true;
	queueMicrotask(() => {
		state.selectionPending = false;
		if (!state.active || state.target === state.candidate) return;
		state.target = state.candidate;
		state.tui?.requestRender();
	});
}

function patchUserMessage(): boolean {
	const prototype = UserMessageComponent?.prototype;
	if (!prototype) return false;
	return hookMethod(
		prototype,
		"render",
		"activity.userRender",
		(self: UserMessageComponent, args, original) => {
			const state = sharedActivityState();
			if (!state.active) return original.apply(self, args);
			const lines: string[] = original.apply(self, args);
			if (lines.length === 0) return lines;
			state.candidate = self;
			scheduleTargetCommit(state);
			if (state.target !== self || !state.theme) return lines;
			const width = args[0] as number;
			return attachActivityToUserMessage(
				lines,
				renderActivityDots(state.frame, width, state.theme, state.level)[0] ?? "",
			);
		},
		[LEGACY_USER_RENDER],
	);
}

/**
 * Рисует плавную световую полоску под последней пользовательской карточкой во время хода в `Silent Mode`.
 */
export class SilentActivityAnimator {
	private context: ExtensionContext | undefined;
	private host: HostRuntimeHandle | undefined;
	private running = false;
	private answering = false;
	private enabled = false;
	private mounted = false;
	private frame = 0;
	private stopTicking: (() => void) | undefined;

	constructor(private readonly pi: ExtensionAPI) {
		pi.on("agent_start", () => {
			this.running = true;
			this.answering = false;
			this.refresh();
		});
		pi.on("message_update", (event) => {
			const type = event.assistantMessageEvent?.type;
			if (type === "text_start" || type === "text_delta") this.setAnswering(true);
			else if (type === "thinking_start" || type === "toolcall_start") this.setAnswering(false);
		});
		pi.on("tool_execution_start", () => this.setAnswering(false));
		pi.on("turn_start", () => {
			this.running = true;
			this.answering = false;
			this.refresh();
		});
		pi.on("agent_end", () => {
			this.running = false;
			this.refresh();
		});
		pi.on("agent_settled", () => {
			this.running = false;
			this.refresh();
		});
	}

	bind(ctx: ExtensionContext, resume = false, host?: HostRuntimeHandle): void {
		this.hide();
		this.context = ctx;
		this.host = host ?? getActiveHostRuntime();
		this.running = ctx.isIdle?.() === false;
		if (!resume) this.answering = false;
	}

	setEnabled(enabled: boolean): void {
		this.enabled = enabled;
		this.refresh();
	}

	dispose(): void {
		try {
			this.hide();
		} finally {
			this.context = undefined;
			this.host = undefined;
			this.running = false;
			this.enabled = false;
		}
	}

	private readLevel(): ThinkingLevel {
		return typeof this.pi.getThinkingLevel === "function" ? this.pi.getThinkingLevel() : "medium";
	}

	private setAnswering(answering: boolean): void {
		if (this.answering === answering) return;
		this.answering = answering;
		this.refresh();
	}

	private refresh(): void {
		if (this.context && this.enabled && this.running && !this.answering) this.show();
		else this.hide();
	}

	private show(): void {
		if (!this.context || this.mounted || !patchUserMessage()) return;
		this.frame = 0;
		this.mounted = true;
		const resolvedHost = this.host ?? getActiveHostRuntime();
		Object.assign(sharedActivityState(), {
			active: true,
			frame: 0,
			level: this.readLevel(),
			theme: this.context.ui.theme,
			tui: resolvedHost?.tui,
			target: undefined,
			candidate: undefined,
		});
		if (resolvedHost) {
			patchTranscriptAlignment(resolvedHost.tui, resolvedHost.scroll);
			patchEditorGap(resolvedHost.tui);
		}
		this.stopTicking = subscribePeriodicTicks(
			() => {
				this.frame++;
				const state = sharedActivityState();
				const level = this.readLevel();
				const changed = frameChanges(this.frame) || level !== state.level;
				state.frame = this.frame;
				state.level = level;
				if (changed) state.tui?.requestRender();
			},
			undefined,
			() => {
				this.stopTicking = undefined;
			},
		);
	}

	private hide(): void {
		const state = sharedActivityState();
		state.active = false;
		state.tui = undefined;
		state.target = undefined;
		state.candidate = undefined;
		this.stopTicking?.();
		this.stopTicking = undefined;
		this.mounted = false;
	}
}
