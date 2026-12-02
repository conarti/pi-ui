import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { subscribePeriodicTicks } from "../../shared/animation-scheduler.ts";
import { themeFgRgb } from "../../shared/ansi.ts";
import {
	interpolateRgb,
	paletteOf,
	progressGlow,
	type ColorRamp,
	type ThinkingLevel,
} from "../../shared/theme-contrast.ts";
import {
	humanizeToolName,
	restoreDefaultWorkingIndicator,
	setComposerWorkingSuppressed,
} from "../chrome/index.ts";

const TOOL_PROGRESS_MESSAGES: Readonly<Record<string, string>> = {
	read: "Reading file…",
	write: "Writing file…",
	edit: "Editing file…",
	bash: "Running command…",
	powershell: "Running command…",
	grep: "Searching text…",
	find: "Finding files…",
	ls: "Listing files…",
};

export function formatToolProgress(
	toolName: string,
	args: Readonly<Record<string, unknown>>,
): string {
	const builtInMessage = TOOL_PROGRESS_MESSAGES[toolName];
	if (builtInMessage) return builtInMessage;
	const displayName = truncateToWidth(humanizeToolName(toolName, args), 40, "…");
	return displayName ? `Using ${displayName}…` : "Running tool…";
}

function glowRadius(length: number): number {
	return Math.max(2, Math.min(8, Math.ceil(length / 4)));
}

function paintGlowFrame(
	message: string,
	frame: number,
	theme: Theme,
	glow: ColorRamp | undefined,
): string {
	const characters = [...message];
	if (characters.length === 0) return "";
	const radius = glowRadius(characters.length);
	const center = (frame % (characters.length + radius * 2)) - radius;
	if (!glow) {
		return characters
			.map((character, index) => theme.fg(Math.abs(index - center) < radius ? "text" : "muted", character))
			.join("");
	}
	return characters
		.map((character, index) => {
			const distance = Math.abs(index - center);
			const strength = Math.max(0, 1 - distance / radius);
			return themeFgRgb(theme, interpolateRgb(glow.from, glow.to, strength), character);
		})
		.join("");
}

function createGlowFrames(message: string, theme: Theme, level: ThinkingLevel): string[] {
	const length = [...message].length;
	if (length === 0) return [""];
	const glow = progressGlow(theme, level);
	return Array.from({ length: length + glowRadius(length) * 2 }, (_, frame) =>
		paintGlowFrame(message, frame, theme, glow),
	);
}

/**
 * Управляет фазовой строкой рабочего состояния при `compact-tools.json` `working: true`.
 */
export class WorkingProgressController {
	private context: ExtensionContext | undefined;
	private readonly activeTools = new Map<string, string>();
	private message: string | undefined;
	private frames: string[] = [];
	private paintedFor: object | undefined;
	private frame = 0;
	private stopTicking: (() => void) | undefined;
	private level: ThinkingLevel = "medium";

	constructor(private readonly pi: ExtensionAPI) {
		pi.on("agent_start", () => {
			this.setMessage("Thinking…");
		});
		pi.on("message_update", (event) => {
			const type = event.assistantMessageEvent?.type;
			if (type === "thinking_start" || type === "thinking_delta") this.setMessage("Thinking…");
			else if (type === "text_start" || type === "text_delta") this.setMessage("Responding…");
			else if (type === "toolcall_start" || type === "toolcall_delta") {
				this.setMessage("Preparing tools…");
			}
		});
		pi.on("tool_execution_start", (event) => {
			if (typeof event.toolName !== "string") return;
			const rawArgs = typeof event.args === "object" && event.args !== null
				? (event.args as Record<string, unknown>)
				: {};
			const message = formatToolProgress(event.toolName, rawArgs);
			this.activeTools.set(event.toolCallId, message);
			this.setMessage(message);
		});
		pi.on("tool_execution_end", (event) => {
			this.activeTools.delete(event.toolCallId);
			const remaining = [...this.activeTools.values()].at(-1);
			this.setMessage(remaining ?? "Processing results…");
		});
		pi.on("turn_start", () => {
			if (this.context && this.message && !this.stopTicking) {
				this.startTicking();
			}
		});
		pi.on("agent_end", () => {
			this.stopAnimation();
		});
		pi.on("agent_settled", () => {
			this.activeTools.clear();
			this.clearMessage();
		});
		pi.on("thinking_level_select", (event) => {
			if (!this.context || event.level === this.level) return;
			this.level = event.level;
			this.frames = [];
			this.renderMessage();
		});
	}

	private readLevel(): void {
		if (typeof this.pi.getThinkingLevel === "function") this.level = this.pi.getThinkingLevel();
	}

	bind(ctx: ExtensionContext, resume = false): void {
		this.stopAnimation();
		this.context = ctx;
		this.readLevel();
		const message = resume && ctx.isIdle?.() === false ? (this.message ?? "Thinking…") : undefined;
		if (!message) this.activeTools.clear();
		this.message = undefined;
		this.frames = [];
		this.frame = 0;
		setComposerWorkingSuppressed(true, ctx);
		ctx.ui.setWorkingVisible(true);
		ctx.ui.setWorkingIndicator({ frames: [] });
		if (message) this.setMessage(message);
	}

	dispose(preservePhase = false): void {
		const context = this.context;
		this.context = undefined;
		this.stopAnimation();
		if (!preservePhase) this.activeTools.clear();
		if (!preservePhase) this.message = undefined;
		this.frames = [];
		try {
			context?.ui.setWorkingMessage();
		} finally {
			restoreDefaultWorkingIndicator(context);
		}
	}

	private setMessage(message: string): void {
		if (!this.context) {
			this.message = message;
			return;
		}
		if (this.message === message && this.stopTicking) return;
		this.message = message;
		this.frames = [];
		this.frame = 0;
		this.renderMessage();
		this.startTicking();
	}

	private startTicking(): void {
		if (this.stopTicking) return;
		this.stopTicking = subscribePeriodicTicks(
			() => {
				this.frame++;
				this.renderMessage();
			},
			undefined,
			() => {
				this.stopTicking = undefined;
			},
		);
	}

	private renderMessage(): void {
		if (!this.message || !this.context) return;
		const theme = this.context.ui.theme;
		const palette = paletteOf(theme);
		if (this.frames.length === 0 || this.paintedFor !== palette) {
			this.frames = createGlowFrames(this.message, theme, this.level);
			this.paintedFor = palette;
		}
		this.context.ui.setWorkingMessage(this.frames[this.frame % this.frames.length]);
	}

	private clearMessage(): void {
		this.stopAnimation();
		this.message = undefined;
		this.frames = [];
		this.frame = 0;
		this.context?.ui.setWorkingMessage();
	}

	private stopAnimation(): void {
		this.stopTicking?.();
		this.stopTicking = undefined;
	}
}
