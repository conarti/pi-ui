import {
	AssistantMessageComponent,
	BranchSummaryMessageComponent,
	CompactionSummaryMessageComponent,
	CustomMessageComponent,
	DynamicBorder,
	ToolExecutionComponent,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Markdown, MouseRegion, Spacer, Text } from "@earendil-works/pi-tui";
import { preserveViewportAnchor } from "../../shared/fullscreen-layout.ts";
import { getActiveHostRuntime, type HostRuntimeHandle } from "../../shared/host-runtime.ts";
import { findChatContainer, isHostComponentKind } from "../../shared/host-tui-tree.ts";
import { hookMethod } from "../../shared/runtime-hooks.ts";
import { isThinkingBlock } from "../transcript/index.ts";
import { SilentActivityAnimator } from "./activity.ts";

const STATUS_KEY = "compact-tools";
const COMMAND_ARGUMENTS = ["on", "off"] as const;
export const SILENT_SHORTCUT = "ctrl+'";

const STATE_KEY = Symbol.for("pi-compact-tools.silent.state");
const ORIGINAL_RENDER = Symbol.for("pi-compact-tools.silent.originalRender.v2");
const OVERRIDES_KEY = Symbol.for("pi-compact-tools.silent.overrides.v2");

export type SilentDisplayMode = "normal" | "silent";

interface SilentState {
	active: boolean;
	enabled: boolean;
	overridden: boolean;
}

interface Renderable {
	render(width: number): readonly string[];
}

type RenderFn = (width: number) => readonly string[];
export type RenderOverride = (target: object, width: number, render: RenderFn) => readonly string[];

export interface AssistantLike {
	hasToolCalls?: unknown;
	contentContainer?: { children?: unknown[] };
}

interface RenderOverrides {
	tool: RenderOverride;
	assistant: RenderOverride;
	notice: RenderOverride;
}

function sharedState(): SilentState {
	const holder = globalThis as Record<symbol, SilentState | undefined>;
	let state = holder[STATE_KEY];
	if (!state) {
		state = { active: false, enabled: false, overridden: false };
		holder[STATE_KEY] = state;
	}
	return state;
}

/**
 * Показывает, скрывает ли `Silent Mode` промежуточные шаги и строки вызовов прямо сейчас.
 */
export function isSilentModeActive(): boolean {
	const state = sharedState();
	return state.active && state.enabled;
}

export function isIntermediateAssistant(target: AssistantLike): boolean {
	return target.hasToolCalls === true;
}

function isThinkingNode(child: unknown): boolean {
	return isHostComponentKind(child, MouseRegion) || isThinkingBlock(child);
}

function filterAnswerChildren(children: readonly unknown[]): unknown[] {
	const kept: unknown[] = [];
	let afterThinking = false;
	for (const child of children) {
		if (isThinkingNode(child)) {
			afterThinking = true;
			continue;
		}
		if (afterThinking && isHostComponentKind(child, Spacer)) {
			afterThinking = false;
			continue;
		}
		afterThinking = false;
		if (isHostComponentKind(child, Text)) {
			if (isHostComponentKind(kept.at(-1), Spacer)) kept.pop();
			continue;
		}
		kept.push(child);
	}
	while (isHostComponentKind(kept.at(-1), Spacer)) kept.pop();
	return kept;
}

export function renderAnswerOnly(target: AssistantLike, width: number, render: RenderFn): readonly string[] {
	const container = target.contentContainer;
	const children = container?.children;
	if (!container || !Array.isArray(children)) return render(width);
	if (!children.some((child) => isThinkingNode(child) || isHostComponentKind(child, Text))) {
		return render(width);
	}
	const kept = filterAnswerChildren(children);
	if (kept.length === children.length) return render(width);
	if (kept.length === 0 || kept.every((child) => isHostComponentKind(child, Spacer))) return [];
	container.children = kept;
	try {
		return render(width);
	} finally {
		container.children = children;
	}
}

function isSummaryNode(child: unknown): boolean {
	return (
		(typeof CompactionSummaryMessageComponent === "function" &&
			isHostComponentKind(child, CompactionSummaryMessageComponent)) ||
		(typeof BranchSummaryMessageComponent === "function" &&
			isHostComponentKind(child, BranchSummaryMessageComponent))
	);
}

function isNoticeNode(child: unknown): boolean {
	return (
		isHostComponentKind(child, Text) ||
		isHostComponentKind(child, DynamicBorder) ||
		isHostComponentKind(child, Markdown) ||
		isSummaryNode(child)
	);
}

export function renderWithoutNotices(
	container: { children?: unknown[] },
	width: number,
	render: RenderFn,
): readonly string[] {
	const children = container.children;
	if (!Array.isArray(children) || !children.some(isNoticeNode)) return render(width);
	const kept: unknown[] = [];
	for (const child of children) {
		if (isNoticeNode(child)) {
			if (isHostComponentKind(kept.at(-1), Spacer)) kept.pop();
			continue;
		}
		kept.push(child);
	}
	if (kept.length === children.length) return render(width);
	container.children = kept;
	try {
		return render(width);
	} finally {
		container.children = children;
	}
}

function hookChatNotices(host: HostRuntimeHandle | undefined): void {
	const chat = host?.chatContainer ?? (host ? findChatContainer(host.tui, host.scroll) : undefined);
	if (!chat) return;
	hookMethod(chat, "render", "silent.chatNotices", (self, args, original) => {
		const state = sharedState();
		if (!state.active || !state.enabled) return original.apply(self, args);
		return renderWithoutNotices(self, args[0] as number, (width) => original.call(self, width));
	});
}

export function patchRender(
	prototype: Renderable | undefined,
	override: RenderOverride,
	engaged: () => boolean = () => true,
	hookName?: string,
): boolean {
	if (!prototype || typeof prototype.render !== "function") return false;
	const name = hookName ?? `silent.render.${prototype.constructor?.name || "node"}`;
	return hookMethod(
		prototype,
		"render",
		name,
		(self: object, args, original) => {
			const width = args[0] as number;
			if (!engaged()) return original.call(self, width);
			return override(self, width, (nextWidth) => original.call(self, nextWidth));
		},
		[ORIGINAL_RENDER],
	);
}

function sharedOverrides(): RenderOverrides | undefined {
	return (globalThis as Record<symbol, RenderOverrides | undefined>)[OVERRIDES_KEY];
}

function publishOverrides(): void {
	const state = sharedState();
	const silent = () => state.active && state.enabled;
	(globalThis as Record<symbol, RenderOverrides | undefined>)[OVERRIDES_KEY] = {
		tool: (_target, width, render) => (silent() ? [] : render(width)),
		assistant: (target, width, render) => {
			if (!silent()) return render(width);
			const assistant = target as AssistantLike;
			return isIntermediateAssistant(assistant) ? [] : renderAnswerOnly(assistant, width, render);
		},
		notice: (_target, width, render) => (silent() ? [] : render(width)),
	};
}

function delegate(key: keyof RenderOverrides): RenderOverride {
	return (target, width, render) => {
		const override = sharedOverrides()?.[key];
		return override ? override(target, width, render) : render(width);
	};
}

export function parseSilentArgument(args: string, current: boolean): boolean | undefined {
	const argument = args.trim().toLowerCase();
	if (argument === "") return !current;
	if (argument === "on") return true;
	if (argument === "off") return false;
	return undefined;
}

function installPatches(): boolean {
	publishOverrides();
	const tools = patchRender(ToolExecutionComponent?.prototype, delegate("tool"), isSilentModeActive, "silent.render.tool");
	const assistant = patchRender(
		AssistantMessageComponent?.prototype,
		delegate("assistant"),
		isSilentModeActive,
		"silent.render.assistant",
	);
	const notices = patchRender(
		CustomMessageComponent?.prototype,
		delegate("notice"),
		isSilentModeActive,
		"silent.render.notice",
	);
	return tools && assistant && notices;
}

export interface SilentBindOptions {
	readonly mode: SilentDisplayMode;
	readonly reload: boolean;
	readonly resume?: boolean;
	readonly host?: HostRuntimeHandle;
}

/**
 * Управляет режимом `Silent Mode` (`/silent`, `ctrl+'`), оставляя в транскрипте только
 * пользовательские запросы и финальные ответы ассистента.
 */
export class SilentModeController {
	private context: ExtensionContext | undefined;
	private host: HostRuntimeHandle | undefined;
	private readonly activity: SilentActivityAnimator;

	constructor(pi: ExtensionAPI, private readonly onVisible?: (ctx: ExtensionContext) => void) {
		this.activity = new SilentActivityAnimator(pi);
		pi.registerCommand("silent", {
			description: `(${SILENT_SHORTCUT}) Show only prompts and final answers`,
			getArgumentCompletions: (prefix) => {
				const typed = prefix.trim().toLowerCase();
				const items = COMMAND_ARGUMENTS
					.filter((value) => value.startsWith(typed) && value !== typed)
					.map((value) => ({ value, label: value }));
				return items.length > 0 ? items : null;
			},
			handler: async (args, ctx) => {
				const state = sharedState();
				const enabled = parseSilentArgument(args, state.enabled);
				if (enabled === undefined) {
					ctx.ui.notify("Usage: /silent [on|off]", "warning");
					return;
				}
				this.choose(enabled);
			},
		});
		pi.registerShortcut(SILENT_SHORTCUT, {
			description: "Toggle silent mode",
			handler: () => this.choose(!sharedState().enabled),
		});
	}

	private choose(enabled: boolean): void {
		sharedState().overridden = true;
		this.apply(enabled);
		if (!sharedState().enabled && this.context) this.onVisible?.(this.context);
	}

	isEnabled(): boolean {
		return sharedState().enabled;
	}

	bind(ctx: ExtensionContext, options: SilentBindOptions): void {
		this.context = ctx;
		const resolvedHost = options.host ?? getActiveHostRuntime();
		this.host = resolvedHost;
		this.activity.bind(ctx, options.resume === true, resolvedHost);
		hookChatNotices(resolvedHost);
		const state = sharedState();
		if (!options.reload) state.overridden = false;
		this.apply(state.overridden ? state.enabled : options.mode === "silent");
	}

	dispose(): void {
		const context = this.context;
		this.context = undefined;
		this.host = undefined;
		sharedState().active = false;
		try {
			this.activity.dispose();
		} finally {
			context?.ui.setStatus(STATUS_KEY, undefined);
		}
	}

	private apply(enabled: boolean): boolean {
		const state = sharedState();
		if (enabled && !installPatches()) {
			state.active = false;
			state.enabled = false;
			this.activity.setEnabled(false);
			this.context?.ui.notify("Silent mode is unavailable in this version of Pi", "warning");
			return false;
		}
		if (enabled !== state.enabled) preserveViewportAnchor();
		state.enabled = enabled;
		this.activity.setEnabled(enabled);
		state.active = this.context !== undefined;
		this.context?.ui.setStatus(STATUS_KEY, undefined);
		this.host?.requestRender();
		return true;
	}
}
