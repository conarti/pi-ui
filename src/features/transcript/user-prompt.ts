import {
	InteractiveMode,
	SkillInvocationMessageComponent,
	UserMessageComponent,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import { type TuiMouseEvent } from "@earendil-works/pi-tui";
import { getActiveGlobalTheme } from "../../shared/ansi.ts";
import { copyToClipboard } from "../../shared/host-os-adapters.ts";
import { getPiUiConfigVersion, loadPiUiUserConfig } from "../../shared/pi-ui-config.ts";
import {
	claimHover,
	createCopyFeedbackTimerRegistry,
	hookMethod,
} from "../../shared/runtime-hooks.ts";
import {
	readOptionalTimestamp,
	readSkillBlock,
	resolveTurnForComponent,
	type TurnCardComponent,
} from "../../shared/turn-session.ts";
import {
	formatSkillCopyToken,
	getActiveSkillCatalog,
} from "../../shared/skill-tokens.ts";
import {
	extractSkillInvocations,
	formatTurnTime,
	sanitizeTurnText,
	serializeSkillBlockTag,
} from "../../shared/turn-skill-format.ts";
import { requestRender } from "../../shared/ui-action-bridge.ts";
import { getActivePromptChipRegistry } from "../prompt-chips/index.ts";
import {
	renderUserPromptCardLines,
	type PromptCardHitBox,
	type PromptPillHitTarget,
} from "./prompt-card-layout.ts";
import { installHostSelectorPromptSanitizers } from "./selector-sanitizers.ts";

export {
	renderUserPromptCardLines,
	type PromptPillHitTarget,
};

const OSC133_ZONE_START = "\x1b]133;A\x07";
const OSC133_ZONE_END = "\x1b]133;B\x07";
const OSC133_ZONE_FINAL = "\x1b]133;C\x07";
const EMPTY_CARD_LINES: string[] = [];

interface PromptCardRenderCache {
	readonly key: readonly unknown[];
	readonly lines: string[];
	readonly copyHit: PromptCardHitBox | undefined;
	readonly pillHits: readonly PromptPillHitTarget[];
}

interface PromptCardInstanceState {
	hovered: boolean;
	copied: boolean;
	copyHit?: PromptCardHitBox;
	pillHits: readonly PromptPillHitTarget[];
	renderCache?: PromptCardRenderCache;
	__conartiCopyTimer?: unknown;
}

const PROMPT_CARD_STATE = new WeakMap<object, PromptCardInstanceState>();

function getPromptCardState(target: object): PromptCardInstanceState {
	let state = PROMPT_CARD_STATE.get(target);
	if (!state) {
		state = { hovered: false, copied: false, pillHits: [] };
		PROMPT_CARD_STATE.set(target, state);
	}
	return state;
}

const userPromptCopyTimers = createCopyFeedbackTimerRegistry<PromptCardInstanceState>(
	"conarti.pi-ui.user-prompt-copy-timers.v1",
	(state) => {
		state.copied = false;
	},
);

export function clearUserPromptCopyTimers(): void {
	userPromptCopyTimers.clearAll();
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function matchesPromptCacheKey(
	cached: readonly unknown[] | undefined,
	next: readonly unknown[],
): boolean {
	if (!cached || cached.length !== next.length) return false;
	for (let i = 0; i < next.length; i += 1) {
		if (cached[i] !== next[i]) return false;
	}
	return true;
}

function resolvePromptCardMetadata(
	self: TurnCardComponent,
	canonicalTurn: ReturnType<typeof resolveTurnForComponent>,
): {
	readonly effectiveTs: number | string | undefined;
	readonly messageId: string | undefined;
	readonly formattedTime: string;
} {
	if (canonicalTurn) {
		return {
			effectiveTs: canonicalTurn.timestamp,
			messageId: canonicalTurn.id,
			formattedTime: canonicalTurn.formattedTime,
		};
	}
	const effectiveTs = readOptionalTimestamp(Reflect.get(self, "timestamp"));
	const rawMessageId = Reflect.get(self, "messageId");
	const messageId = rawMessageId !== undefined ? String(rawMessageId) : undefined;
	const formattedTime = formatTurnTime(effectiveTs, { mode: loadPiUiUserConfig().timestamps });
	return { effectiveTs, messageId, formattedTime };
}

function renderCachedTranscriptPromptCard(params: {
	readonly self: TurnCardComponent;
	readonly width: number;
	readonly fallbackRawPromptText: string;
	readonly includeRegistryVersion: boolean;
}): string[] {
	const { self, width, fallbackRawPromptText, includeRegistryVersion } = params;
	const canonicalTurn = resolveTurnForComponent(self);
	const rawPromptText = canonicalTurn?.prompt ?? fallbackRawPromptText;
	if (!rawPromptText || width < 12) return EMPTY_CARD_LINES;

	const state = getPromptCardState(self);
	const theme = getActiveGlobalTheme(Reflect.get(self, "theme") as Theme | undefined);
	const configVersion = getPiUiConfigVersion();
	const registryVersion = includeRegistryVersion ? getActivePromptChipRegistry().version : 0;
	const { effectiveTs, messageId, formattedTime } = resolvePromptCardMetadata(self, canonicalTurn);

	const cacheKey = [
		width,
		rawPromptText,
		theme,
		state.hovered,
		state.copied,
		configVersion,
		registryVersion,
		effectiveTs,
		messageId,
		formattedTime,
		canonicalTurn?.userBodyText,
		canonicalTurn?.reconstructedPrompt,
	] as const;

	if (state.renderCache && matchesPromptCacheKey(state.renderCache.key, cacheKey)) {
		state.copyHit = state.renderCache.copyHit;
		state.pillHits = state.renderCache.pillHits;
		return state.renderCache.lines;
	}

	const rendered = renderUserPromptCardLines(rawPromptText, width, theme, {
		formattedTime,
		hovered: state.hovered,
		copied: state.copied,
		showCopyBadge: true,
		surface: "transcript",
		messageId,
		timestamp: effectiveTs,
		skills: canonicalTurn?.skills,
		userBodyText: canonicalTurn?.userBodyText,
	});

	state.copyHit = rendered.copyHit;
	state.pillHits = rendered.pillHits;
	const out = rendered.lines;
	if (out.length > 0) {
		out[0] = OSC133_ZONE_START + out[0];
		out[out.length - 1] = OSC133_ZONE_END + OSC133_ZONE_FINAL + out[out.length - 1];
	}

	state.renderCache = {
		key: cacheKey,
		lines: out,
		copyHit: rendered.copyHit,
		pillHits: rendered.pillHits,
	};
	return out;
}

function handleTranscriptPromptCardMouse(
	self: object,
	event: TuiMouseEvent,
	resolveCopyPayload: () => string,
): unknown {
	const state = getPromptCardState(self);
	const matchedPill = state.pillHits.find(
		(hit) => event.y === hit.y && event.x >= hit.xStart && event.x < hit.xEnd,
	);

	if (event.type === "move") {
		matchedPill?.onHover?.(event.screenX, event.screenY);
		claimHover(self, () => {
			if (state.hovered) {
				state.hovered = false;
				requestRender();
			}
		});
		if (!state.hovered) {
			state.hovered = true;
			return { handled: true, render: true };
		}
		return undefined;
	}

	if (event.button !== "left") return undefined;
	const copyHit = state.copyHit;
	const matchedCopy = Boolean(
		copyHit && event.y === copyHit.y && event.x >= copyHit.xStart && event.x <= copyHit.xEnd,
	);

	if (event.type === "press" && (matchedCopy || matchedPill)) {
		return { handled: true, render: false };
	}
	if (event.type === "click") {
		if (matchedCopy) {
			copyToClipboard(resolveCopyPayload());
			state.copied = true;
			requestRender();
			userPromptCopyTimers.arm(state, (target) => {
				target.copied = false;
				requestRender();
			});
			return { handled: true, render: true };
		}
		if (matchedPill) {
			matchedPill.onClick?.(event.screenX, event.screenY);
			return { handled: true, render: true };
		}
	}
	return undefined;
}

function countUserMessageImages(msg: unknown): number {
	if (!isObjectRecord(msg) || msg.role !== "user" || !Array.isArray(msg.content)) return 0;
	let count = 0;
	for (const block of msg.content) {
		if (isObjectRecord(block) && block.type === "image") count += 1;
	}
	return count;
}

function installPromptCardInvalidateHook(proto: object, hookName: string): void {
	hookMethod(
		proto,
		"invalidate",
		hookName,
		(self: unknown, args: unknown[], original: (...fnArgs: unknown[]) => unknown) => {
			if (isObjectRecord(self)) {
				const state = PROMPT_CARD_STATE.get(self);
				if (state) state.renderCache = undefined;
			}
			return original.apply(self, args);
		},
	);
}

function installSkillInvocationCardHooks(): void {
	const skillProto = SkillInvocationMessageComponent.prototype;
	if (!skillProto) return;

	installPromptCardInvalidateHook(skillProto, "transcript.skillInvocationInvalidate");

	hookMethod(
		skillProto,
		"render",
		"transcript.skillInvocationRender",
		(self: unknown, args: unknown[], original: (...fnArgs: unknown[]) => unknown) => {
			if (!(self instanceof SkillInvocationMessageComponent)) return original.apply(self, args);
			const sb = readSkillBlock(self);
			if (!sb?.name) return original.apply(self, args);
			/* When followed by a UserMessageComponent, the paired user prompt card renders the Skill Chip */
			if (sb.userMessage) return EMPTY_CARD_LINES;
			const width = typeof args[0] === "number" ? args[0] : 0;
			return renderCachedTranscriptPromptCard({
				self,
				width,
				fallbackRawPromptText: serializeSkillBlockTag(sb),
				includeRegistryVersion: false,
			});
		},
	);

	hookMethod(
		skillProto,
		"handleMouse",
		"transcript.skillInvocationMouse",
		(self: unknown, args: unknown[]) => {
			if (!(self instanceof SkillInvocationMessageComponent)) return undefined;
			const sb = readSkillBlock(self);
			if (!sb?.name || sb.userMessage) return undefined;
			const skillName = String(sb.name).trim();
			return handleTranscriptPromptCardMouse(self, args[0] as TuiMouseEvent, () =>
				formatSkillCopyToken(skillName, {
					atPositionZero: true,
					collidingCommandNames: getActiveSkillCatalog().collidingCommandNames,
				}),
			);
		},
	);
}

export function installUserPromptCards(): void {
	const proto = UserMessageComponent.prototype;
	const interactiveProto = InteractiveMode.prototype;

	/* Inject image chip placeholders for image-only user messages so InteractiveMode mounts the card */
	if (interactiveProto) {
		hookMethod(
			interactiveProto,
			"getUserMessageText",
			"transcript.userMessageTextFallback",
			(self: unknown, args: unknown[], original: (...fnArgs: unknown[]) => unknown) => {
				const text = String(original.apply(self, args) ?? "");
				if (text.trim().length > 0) return text;
				const imageCount = countUserMessageImages(args[0]);
				if (imageCount <= 0) return text;
				return Array.from({ length: imageCount }, (_, idx) => `[🖼 Image #${idx + 1}]`).join(" ");
			},
		);
	}

	hookMethod(
		proto,
		"rebuild",
		"transcript.userPromptRebuild",
		(self: unknown, args: unknown[], original: (...fnArgs: unknown[]) => unknown) => {
			if (self instanceof UserMessageComponent) {
				const state = getPromptCardState(self);
				state.renderCache = undefined;
			}
			return original.apply(self, args);
		},
	);

	installPromptCardInvalidateHook(proto, "transcript.userPromptInvalidate");

	hookMethod(
		proto,
		"render",
		"transcript.userPromptRender",
		(self: unknown, args: unknown[]) => {
			if (!(self instanceof UserMessageComponent)) return EMPTY_CARD_LINES;
			const width = typeof args[0] === "number" ? args[0] : 0;
			const fallbackRaw = String(Reflect.get(self, "text") ?? "").trim();
			return renderCachedTranscriptPromptCard({
				self,
				width,
				fallbackRawPromptText: fallbackRaw,
				includeRegistryVersion: true,
			});
		},
		["pi.grok-ui.hook.chat.userPromptRender"],
	);

	hookMethod(
		proto,
		"handleMouse",
		"transcript.userPromptMouse",
		(self: unknown, args: unknown[]) => {
			if (!(self instanceof UserMessageComponent)) return undefined;
			return handleTranscriptPromptCardMouse(self, args[0] as TuiMouseEvent, () => {
				const canonicalTurn = resolveTurnForComponent(self);
				const rawSource =
					canonicalTurn?.prompt ?? sanitizeTurnText(String(Reflect.get(self, "text") ?? "")).trim();
				return extractSkillInvocations(rawSource).cleanCopyText;
			});
		},
		["pi.grok-ui.hook.chat.userPromptMouse"],
	);

	installSkillInvocationCardHooks();
	installHostSelectorPromptSanitizers();
}
