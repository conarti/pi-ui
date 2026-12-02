import {
	InteractiveMode,
	SkillInvocationMessageComponent,
	UserMessageComponent,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import { type TuiMouseEvent } from "@earendil-works/pi-tui";
import { getActiveGlobalTheme } from "../../shared/ansi.ts";
import { copyToClipboard } from "../../shared/host-os-adapters.ts";
import { getActiveHostRuntime } from "../../shared/host-runtime.ts";
import { getPiUiConfigVersion, loadPiUiUserConfig } from "../../shared/pi-ui-config.ts";
import {
	claimHover,
	createCopyFeedbackTimerRegistry,
	hookMethod,
} from "../../shared/runtime-hooks.ts";
import {
	extractSkillInvocations,
	findActiveIndexedTurnForComponent,
	findPrecedingSkillBlockTag,
	formatTurnTime,
	sanitizeTurnText,
	serializeSkillBlockTag,
} from "../../shared/turn-index.ts";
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
const PENDING_USER_TS_KEY = Symbol.for("conarti.pi-ui.pending-user-ts.v1");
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
	fallbackTsCache?: {
		readonly resolved: boolean;
		readonly leafId: string | null | undefined;
		readonly value: number | string | undefined;
	};
	precedingSkillCache?: {
		readonly firstChild: unknown;
		readonly value: string | undefined;
	};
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

export function recordPendingUserMessageTimestamp(timestamp: number | string | undefined): void {
	if (timestamp === undefined) return;
	const g = globalThis as Record<symbol, { value?: number | string } | undefined>;
	g[PENDING_USER_TS_KEY] = { value: timestamp };
}

export function clearPendingUserMessageTimestamps(): void {
	const g = globalThis as Record<symbol, { value?: number | string } | undefined>;
	g[PENDING_USER_TS_KEY] = undefined;
}

export function clearUserPromptCopyTimers(): void {
	userPromptCopyTimers.clearAll();
}

function consumePendingUserMessageTimestamp(): number | string | undefined {
	const g = globalThis as Record<symbol, { value?: number | string } | undefined>;
	const current = g[PENDING_USER_TS_KEY]?.value;
	g[PENDING_USER_TS_KEY] = undefined;
	return current;
}

interface HostSkillBlock {
	readonly name?: string;
	readonly location?: string;
	readonly content?: string;
	readonly userMessage?: string;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function readSkillBlock(component: unknown): HostSkillBlock | undefined {
	if (!isObjectRecord(component)) return undefined;
	const sb: unknown = Reflect.get(component, "skillBlock");
	return isObjectRecord(sb) ? (sb as HostSkillBlock) : undefined;
}

function readOptionalTimestamp(value: unknown): number | string | undefined {
	return typeof value === "number" || typeof value === "string" ? value : undefined;
}

function extractEntryTimestamp(entry: unknown): number | string | undefined {
	if (!isObjectRecord(entry)) return undefined;
	const msgTs = isObjectRecord(entry.message) ? readOptionalTimestamp(entry.message.timestamp) : undefined;
	return msgTs ?? readOptionalTimestamp(entry.timestamp);
}

function collectMountedUserPromptCards(
	root: unknown,
): Array<UserMessageComponent | SkillInvocationMessageComponent> {
	const mountedCards: Array<UserMessageComponent | SkillInvocationMessageComponent> = [];
	const collect = (node: unknown): void => {
		if (!isObjectRecord(node)) return;
		if (node instanceof UserMessageComponent) {
			mountedCards.push(node);
			return;
		}
		if (node instanceof SkillInvocationMessageComponent) {
			const sb = readSkillBlock(node);
			if (sb?.name && !sb.userMessage) mountedCards.push(node);
			return;
		}
		if (Array.isArray(node.children)) {
			for (const child of node.children) collect(child);
		}
	};
	collect(root);
	return mountedCards;
}

function isBranchUserMessageEntry(entry: unknown): boolean {
	return (
		isObjectRecord(entry) &&
		entry.type === "message" &&
		isObjectRecord(entry.message) &&
		entry.message.role === "user"
	);
}

function findEntryTimestampById(
	userEntries: readonly unknown[],
	messageId: unknown,
): number | string | undefined {
	if (messageId === undefined) return undefined;
	const byId = userEntries.find(
		(entry) => isObjectRecord(entry) && String(entry.id) === String(messageId),
	);
	return extractEntryTimestamp(byId);
}

function resolveTimestampByMountedIndex(
	self: UserMessageComponent | SkillInvocationMessageComponent,
	userEntries: readonly unknown[],
	chatRoot: unknown,
): { readonly found: boolean; readonly value: number | string | undefined } {
	const mountedCards = collectMountedUserPromptCards(chatRoot);
	const cardIdx = mountedCards.indexOf(self);
	if (cardIdx === -1) return { found: false, value: undefined };
	const entryIdx = cardIdx + Math.max(0, userEntries.length - mountedCards.length);
	const matched = entryIdx >= 0 && entryIdx < userEntries.length ? userEntries[entryIdx] : undefined;
	return { found: true, value: extractEntryTimestamp(matched) };
}

function readCurrentLeafId(runtime: ReturnType<typeof getActiveHostRuntime>): string | null | undefined {
	const sm = runtime?.ctx?.sessionManager;
	return typeof sm?.getLeafId === "function" ? sm.getLeafId() : undefined;
}

function readSessionBranchInfo(
	runtime: ReturnType<typeof getActiveHostRuntime>,
): { readonly leafId: string | null | undefined; readonly userEntries: readonly unknown[] } | undefined {
	const branch = runtime?.ctx?.sessionManager?.getBranch?.();
	if (!Array.isArray(branch)) return undefined;
	const userEntries = branch.filter(isBranchUserMessageEntry);
	return userEntries.length > 0 ? { leafId: readCurrentLeafId(runtime), userEntries } : undefined;
}

function resolveFallbackTimestampFromBranch(
	self: UserMessageComponent | SkillInvocationMessageComponent,
	state: PromptCardInstanceState,
): number | string | undefined {
	const runtime = getActiveHostRuntime();
	const cached = state.fallbackTsCache;
	if (cached?.resolved && (cached.value !== undefined || cached.leafId === readCurrentLeafId(runtime))) {
		return cached.value;
	}

	const info = readSessionBranchInfo(runtime);
	if (!info) return undefined;

	const byIdTs = findEntryTimestampById(info.userEntries, Reflect.get(self, "messageId"));
	if (byIdTs !== undefined) {
		state.fallbackTsCache = { resolved: true, leafId: info.leafId, value: byIdTs };
		return byIdTs;
	}

	const chatRoot = runtime?.scroll?.children[0] ?? runtime?.chatContainer;
	if (!chatRoot) return undefined;
	const byIndex = resolveTimestampByMountedIndex(self, info.userEntries, chatRoot);
	if (!byIndex.found) return undefined;
	state.fallbackTsCache = { resolved: true, leafId: info.leafId, value: byIndex.value };
	return byIndex.value;
}

function resolvePrecedingSkillTagForUserComponent(
	self: UserMessageComponent,
	state: PromptCardInstanceState,
): string | undefined {
	const runtime = getActiveHostRuntime();
	const chatRoot = runtime?.chatContainer ?? runtime?.scroll?.children[0];
	const children: unknown = isObjectRecord(chatRoot) ? Reflect.get(chatRoot, "children") : undefined;
	if (!Array.isArray(children) || children.length === 0) return undefined;

	const firstChild = children[0];
	const cached = state.precedingSkillCache;
	if (cached && cached.firstChild === firstChild) {
		return cached.value;
	}

	const idx = children.indexOf(self);
	if (idx < 0) return undefined;
	const resolved = idx === 0 ? undefined : findPrecedingSkillBlockTag(children, idx);
	state.precedingSkillCache = { firstChild, value: resolved };
	return resolved;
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

function resolveTranscriptCardTurnData(
	self: UserMessageComponent | SkillInvocationMessageComponent,
	state: PromptCardInstanceState,
	rawPromptText: string,
) {
	const indexedTurn = findActiveIndexedTurnForComponent(self);
	const canonicalTurn =
		indexedTurn && indexedTurn.prompt === sanitizeTurnText(rawPromptText).trim()
			? indexedTurn
			: undefined;
	const ownTs = readOptionalTimestamp(Reflect.get(self, "timestamp"));
	const effectiveTs =
		canonicalTurn?.timestamp ?? ownTs ?? resolveFallbackTimestampFromBranch(self, state);
	const rawMessageId = Reflect.get(self, "messageId");
	const messageId =
		canonicalTurn?.id ?? (rawMessageId !== undefined ? String(rawMessageId) : undefined);
	const formattedTime = canonicalTurn
		? canonicalTurn.formattedTime
		: formatTurnTime(effectiveTs, { mode: loadPiUiUserConfig().timestamps });
	return { canonicalTurn, effectiveTs, formattedTime, messageId };
}

function renderCachedTranscriptPromptCard(params: {
	readonly self: UserMessageComponent | SkillInvocationMessageComponent;
	readonly width: number;
	readonly rawPromptText: string;
	readonly includeRegistryVersion: boolean;
}): string[] {
	const { self, width, rawPromptText, includeRegistryVersion } = params;
	if (!rawPromptText || width < 12) return EMPTY_CARD_LINES;

	const state = getPromptCardState(self);
	const theme = getActiveGlobalTheme(Reflect.get(self, "theme") as Theme | undefined);
	const configVersion = getPiUiConfigVersion();
	const registryVersion = includeRegistryVersion ? getActivePromptChipRegistry().version : 0;
	const { canonicalTurn, effectiveTs, formattedTime, messageId } = resolveTranscriptCardTurnData(
		self,
		state,
		rawPromptText,
	);
	const cacheKey = [
		width,
		rawPromptText,
		theme,
		state.hovered,
		state.copied,
		configVersion,
		registryVersion,
		canonicalTurn,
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
		reconstructedPrompt: canonicalTurn?.reconstructedPrompt,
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
			/* Когда следом идёт UserMessageComponent, карточка пользователя сама рисует пилюлю навыка */
			if (sb.userMessage) return EMPTY_CARD_LINES;
			const width = typeof args[0] === "number" ? args[0] : 0;
			return renderCachedTranscriptPromptCard({
				self,
				width,
				rawPromptText: serializeSkillBlockTag(sb),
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
			return handleTranscriptPromptCardMouse(
				self,
				args[0] as TuiMouseEvent,
				() => `/skill:${skillName}`,
			);
		},
	);
}

export function installUserPromptCards(): void {
	const proto = UserMessageComponent.prototype;
	const interactiveProto = InteractiveMode.prototype;

	/* Подставляем метку чипа изображения для реплик без текстовых блоков, чтобы InteractiveMode монтировал карточку в транскрипт */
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
				state.precedingSkillCache = undefined;
				if (Reflect.get(self, "timestamp") === undefined) {
					const pendingTs = consumePendingUserMessageTimestamp();
					if (pendingTs !== undefined) Reflect.set(self, "timestamp", pendingTs);
				}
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
			const state = getPromptCardState(self);
			const rawText = String(Reflect.get(self, "text") ?? "").trim();
			const precedingSkill = resolvePrecedingSkillTagForUserComponent(self, state);
			const combinedRaw = precedingSkill
				? rawText
					? `${precedingSkill}\n\n${rawText}`
					: precedingSkill
				: rawText;
			return renderCachedTranscriptPromptCard({
				self,
				width,
				rawPromptText: combinedRaw,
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
				const state = getPromptCardState(self);
				const baseRaw = sanitizeTurnText(String(Reflect.get(self, "text") ?? "")).trim();
				const precedingSkill = resolvePrecedingSkillTagForUserComponent(self, state);
				const combinedRaw = precedingSkill
					? baseRaw
						? `${precedingSkill}\n\n${baseRaw}`
						: precedingSkill
					: baseRaw;
				return extractSkillInvocations(combinedRaw).cleanCopyText;
			});
		},
		["pi.grok-ui.hook.chat.userPromptMouse"],
	);

	installSkillInvocationCardHooks();
	installHostSelectorPromptSanitizers();
}
