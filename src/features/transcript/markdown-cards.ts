import {
	Markdown,
	stripTerminalSequences,
	type MarkdownTheme,
	type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import {
	getActiveGlobalTheme,
	getThemeSurfacePalette,
	themeFgRgb,
} from "../../shared/ansi.ts";
import { copyToClipboard } from "../../shared/host-os-adapters.ts";
import { getActiveHostRuntime } from "../../shared/host-runtime.ts";
import { t } from "../../shared/i18n.ts";
import type { InspectableLinkTarget } from "../../shared/link-targets.ts";
import {
	stripBlockquoteMarkers,
} from "../../shared/markdown-serializers.ts";
import {
	claimHover,
	createCopyFeedbackTimerRegistry,
	hookMethod,
} from "../../shared/runtime-hooks.ts";
import { requestRender } from "../../shared/ui-action-bridge.ts";
import { openInspectableLinkTarget, toggleLinkTargetPopup } from "./link-target-popup.ts";
import {
	buildInlineActionBarRow,
	classifyBlockActionMeta,
	materializeMarkdownRenderZones,
	renderCodeCardTokenLines,
	resolveMarkdownMouseOutcome,
	spliceActionRowBeforeTrailingBlank,
	tableCopyButtons,
	toMarkdownTableToken,
	type BlockActionMeta,
	type CachedBlockSnapshot,
	type ResolvedActionZone,
} from "./markdown-actions.ts";
import {
	extractBlockLinesLinkHits,
	renderInlineTokensWithLinkTags,
	type BlockLinkHitMeta,
	type ResolvedLinkHit,
} from "./markdown-links.ts";

interface MarkdownRenderCache {
	readonly key: readonly unknown[];
	readonly baseLines: string[];
	readonly width: number;
	readonly blockSnapshots: readonly CachedBlockSnapshot[];
	readonly zones: ResolvedActionZone[];
	readonly linkHits: ResolvedLinkHit[];
	readonly outLines: string[];
}

interface MarkdownInstanceState {
	assistantMarkdown: boolean;
	streaming: boolean;
	hoveredAction: string | null;
	copiedAction: string | null;
	pendingLinks?: InspectableLinkTarget[];
	actionZones: ResolvedActionZone[];
	linkHits: ResolvedLinkHit[];
	renderCache?: MarkdownRenderCache;
	__conartiCopyTimer?: unknown;
}

interface MarkdownBlockState {
	blockAction?: BlockActionMeta;
	linkHits?: readonly BlockLinkHitMeta[];
}

const MARKDOWN_STATE = new WeakMap<object, MarkdownInstanceState>();
const BLOCK_STATE = new WeakMap<object, MarkdownBlockState>();

function getMarkdownState(target: object): MarkdownInstanceState {
	let state = MARKDOWN_STATE.get(target);
	if (!state) {
		state = {
			assistantMarkdown: false,
			streaming: false,
			hoveredAction: null,
			copiedAction: null,
			actionZones: [],
			linkHits: [],
		};
		MARKDOWN_STATE.set(target, state);
	}
	return state;
}

function getBlockState(block: object): MarkdownBlockState {
	let state = BLOCK_STATE.get(block);
	if (!state) {
		state = {};
		BLOCK_STATE.set(block, state);
	}
	return state;
}

const markdownCopyTimers = createCopyFeedbackTimerRegistry<MarkdownInstanceState>(
	"conarti.pi-ui.markdown-copy-timers.v1",
	(state) => {
		state.copiedAction = null;
	},
);

export function clearMarkdownCopyTimers(): void {
	markdownCopyTimers.clearAll();
}

export function syncAssistantMarkdownState(markdown: Markdown, isStreaming: boolean): void {
	const state = getMarkdownState(markdown);
	if (!state.assistantMarkdown || state.streaming !== isStreaming) {
		state.assistantMarkdown = true;
		state.streaming = isStreaming;
		markdown.invalidate();
	}
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function hasDefaultBgColor(self: Markdown): boolean {
	const defaultStyle = Reflect.get(self, "defaultTextStyle");
	return isObjectRecord(defaultStyle) && Boolean(defaultStyle.bgColor);
}

function isEligibleAssistantMarkdown(self: Markdown, state: MarkdownInstanceState): boolean {
	return state.assistantMarkdown && !hasDefaultBgColor(self);
}

function isMarkdownTheme(value: unknown): value is MarkdownTheme {
	return isObjectRecord(value) && typeof value.codeBlock === "function";
}

function readMarkdownTheme(self: Markdown): MarkdownTheme | undefined {
	const theme: unknown = Reflect.get(self, "theme");
	return isMarkdownTheme(theme) ? theme : undefined;
}

function highlightCodeForMarkdown(self: Markdown, rawCode: string, lang: string): string[] {
	const mdTheme = readMarkdownTheme(self);
	if (!mdTheme) return rawCode.split("\n");
	if (typeof mdTheme.highlightCode === "function") {
		const cacheKey = `${lang}\0${rawCode}`;
		const cacheMap = Reflect.get(self, "blockHighlightedCode");
		if (cacheMap instanceof Map) {
			const cached = cacheMap.get(cacheKey) as string[] | undefined;
			if (cached) return cached;
			const highlighted = mdTheme.highlightCode(rawCode, lang || undefined);
			cacheMap.set(cacheKey, highlighted);
			return highlighted;
		}
		return mdTheme.highlightCode(rawCode, lang || undefined);
	}
	return rawCode.split("\n").map((line) => mdTheme.codeBlock(line));
}

function renderHeadingTokenLines(
	self: Markdown,
	token: Record<string, unknown>,
	nextTokenType: string | undefined,
): string[] | undefined {
	const renderInline = Reflect.get(self, "renderInlineTokens");
	const getPrefix = Reflect.get(self, "getStylePrefix");
	const mdTheme = readMarkdownTheme(self);
	if (typeof renderInline !== "function" || typeof getPrefix !== "function" || !mdTheme) {
		return undefined;
	}

	const depth = typeof token.depth === "number" ? token.depth : 1;
	const activeTheme = getActiveGlobalTheme();
	const palette = getThemeSurfacePalette(activeTheme);
	let headingStyleFn: (text: string) => string;

	if (depth === 1) {
		headingStyleFn = (text) => mdTheme.heading(mdTheme.bold(mdTheme.underline(text)));
	} else if (depth === 2) {
		headingStyleFn = (text) => mdTheme.heading(mdTheme.bold(text));
	} else if (depth === 3) {
		headingStyleFn = (text) => themeFgRgb(activeTheme, palette.accent, mdTheme.bold(text));
	} else {
		headingStyleFn = (text) => themeFgRgb(activeTheme, palette.headingSubtle, mdTheme.bold(text));
	}

	const headingStyleContext = {
		applyText: headingStyleFn,
		stylePrefix: Reflect.apply(getPrefix, self, [headingStyleFn]),
	};
	const inlineTokens = Array.isArray(token.tokens) ? token.tokens : [];
	const headingText = String(
		Reflect.apply(renderInline, self, [inlineTokens, headingStyleContext]) ?? "",
	);
	const out: string[] = [headingText];
	if (nextTokenType && nextTokenType !== "space") out.push("");
	return out;
}

function renderTableOrQuoteTokenWithActions(
	token: Record<string, unknown>,
	width: number,
	computeBaseLines: () => string[],
): string[] | undefined {
	if (token.type === "table" && Array.isArray(token.header) && Array.isArray(token.rows) && width >= 24) {
		const tableLines = [...computeBaseLines()];
		const activeTheme = getActiveGlobalTheme();
		const { row } = buildInlineActionBarRow({
			activeTheme,
			palette: getThemeSurfacePalette(activeTheme),
			zoneId: "table",
			buttons: tableCopyButtons(toMarkdownTableToken(token)),
			padX: 0,
			hoveredAction: null,
			copiedAction: null,
		});
		spliceActionRowBeforeTrailingBlank(tableLines, row);
		return tableLines;
	}

	if (token.type === "blockquote" && width >= 16) {
		const strippedMd = stripBlockquoteMarkers(String(token.raw ?? ""));
		const quoteLines = [...computeBaseLines()];
		if (strippedMd.length > 0) {
			const activeTheme = getActiveGlobalTheme();
			const { row } = buildInlineActionBarRow({
				activeTheme,
				palette: getThemeSurfacePalette(activeTheme),
				zoneId: "quote",
				buttons: [{ key: "copy", label: t("transcript.action.copy"), payload: strippedMd }],
				padX: 0,
				hoveredAction: null,
				copiedAction: null,
			});
			spliceActionRowBeforeTrailingBlank(quoteLines, row);
		}
		return quoteLines;
	}
	return undefined;
}

function renderCodeCardFromMarkdownToken(
	self: Markdown,
	token: Record<string, unknown>,
	width: number,
	nextTokenType: string | undefined,
	showFooter: boolean,
): string[] {
	const lang = String(token.lang || "").trim();
	const rawCode = String(token.text ?? "");
	return renderCodeCardTokenLines({
		activeTheme: getActiveGlobalTheme(),
		highlightedLines: highlightCodeForMarkdown(self, rawCode, lang),
		lang,
		rawCode,
		width,
		nextTokenType,
		showFooter,
		markCodeRows: Boolean(getActiveHostRuntime()?.isFullscreen),
	});
}

function renderMarkdownTokenHook(
	self: Markdown,
	args: unknown[],
	original: (...fnArgs: unknown[]) => unknown,
): unknown {
	const token = args[0];
	if (!isObjectRecord(token)) return original.apply(self, args);
	const width = typeof args[1] === "number" ? args[1] : 0;
	const nextTokenType = typeof args[2] === "string" ? args[2] : undefined;

	if (token.type === "heading") {
		const headingLines = renderHeadingTokenLines(self, token, nextTokenType);
		if (headingLines) return headingLines;
	}

	const state = getMarkdownState(self);
	const canDecorateTopLevel =
		args[3] === undefined && !state.streaming && isEligibleAssistantMarkdown(self, state);

	if (token.type === "code" && !hasDefaultBgColor(self) && width >= 16) {
		return renderCodeCardFromMarkdownToken(self, token, width, nextTokenType, canDecorateTopLevel);
	}

	if (canDecorateTopLevel) {
		const decorated = renderTableOrQuoteTokenWithActions(
			token,
			width,
			() => original.apply(self, args) as string[],
		);
		if (decorated) return decorated;
	}

	return original.apply(self, args);
}

function renderMarkdownBlockHook(
	self: Markdown,
	args: unknown[],
	original: (...fnArgs: unknown[]) => unknown,
): unknown {
	const block = args[0];
	const token = args[1];
	const contentWidth = typeof args[4] === "number" ? args[4] : 12;
	const state = getMarkdownState(self);
	const pendingLinks: InspectableLinkTarget[] = [];
	state.pendingLinks = pendingLinks;

	let res: unknown;
	try {
		res = original.apply(self, args);
	} finally {
		state.pendingLinks = undefined;
	}

	if (!isObjectRecord(block)) return res;
	const blockState = getBlockState(block);
	const lines = block.lines;
	if (state.streaming || !isEligibleAssistantMarkdown(self, state) || !Array.isArray(lines)) {
		blockState.blockAction = undefined;
		blockState.linkHits = undefined;
		return res;
	}

	const strLines = lines as string[];
	const hasTrailingBlank =
		strLines.length > 0 && stripTerminalSequences(strLines[strLines.length - 1]!).trim() === "";
	const lastContentOffset = hasTrailingBlank ? strLines.length - 2 : strLines.length - 1;
	const actionMeta = classifyBlockActionMeta(token, lastContentOffset, Math.max(12, contentWidth));
	blockState.blockAction = actionMeta;

	const actionRowToSkip =
		actionMeta && actionMeta.kind !== "code-inline-hover" ? actionMeta.actionOffset : -1;
	const scanFilePaths = !isObjectRecord(token) || token.type !== "code";
	blockState.linkHits = extractBlockLinesLinkHits({
		lines: strLines,
		actionRowToSkip,
		pendingLinks,
		cwd: getActiveHostRuntime()?.ctx?.cwd ?? process.cwd(),
		scanFilePaths,
	});
	return res;
}

function derefWeakField(target: Markdown, field: string): unknown {
	const ref: unknown = Reflect.get(target, field);
	const deref = isObjectRecord(ref) ? Reflect.get(ref, "deref") : undefined;
	return typeof deref === "function" ? Reflect.apply(deref, ref, []) : undefined;
}

function buildSnapshotsFromLiveBlocks(
	tokens: readonly unknown[],
	blockMap: Map<unknown, unknown>,
	initialRowCursor: number,
): CachedBlockSnapshot[] {
	const snapshots: CachedBlockSnapshot[] = [];
	let rowCursor = initialRowCursor;
	for (let i = 0; i < tokens.length; i += 1) {
		const tok = tokens[i];
		const rawKey = isObjectRecord(tok) ? tok.raw : undefined;
		const blk = blockMap.get(rawKey);
		if (!isObjectRecord(blk) || !Array.isArray(blk.lines)) continue;
		const blkState = BLOCK_STATE.get(blk);
		if (blkState?.linkHits || blkState?.blockAction) {
			snapshots.push({
				tokenIndex: i,
				rowCursor,
				linkHits: blkState.linkHits,
				meta: blkState.blockAction,
			});
		}
		rowCursor += blk.lines.length;
	}
	return snapshots;
}

function collectBlockSnapshots(
	self: Markdown,
	baseLines: string[],
	width: number,
	prevCache: MarkdownRenderCache | undefined,
): CachedBlockSnapshot[] {
	const tokenBundle = derefWeakField(self, "cachedTokens");
	const blockMap = derefWeakField(self, "blocks");
	const tokens = isObjectRecord(tokenBundle) && Array.isArray(tokenBundle.tokens) ? tokenBundle.tokens : undefined;

	if (tokens && blockMap instanceof Map) {
		const padY: unknown = Reflect.get(self, "paddingY");
		return buildSnapshotsFromLiveBlocks(tokens, blockMap, typeof padY === "number" ? padY : 0);
	}

	if (prevCache && prevCache.baseLines === baseLines && prevCache.width === width) {
		/* Сохраняем зоны кнопок и ссылок, даже если WeakRef cachedTokens уже собран GC */
		return [...prevCache.blockSnapshots];
	}
	return [];
}

function isSameTuple(a: readonly unknown[], b: readonly unknown[]): boolean {
	return a.length === b.length && a.every((val, idx) => val === b[idx]);
}

function renderMarkdownHook(
	self: Markdown,
	args: unknown[],
	original: (...fnArgs: unknown[]) => unknown,
): string[] {
	const width = typeof args[0] === "number" ? args[0] : 0;
	const baseLines = original.apply(self, args) as string[];
	const state = getMarkdownState(self);

	if (
		state.streaming ||
		!isEligibleAssistantMarkdown(self, state) ||
		baseLines.length === 0 ||
		width < 16
	) {
		state.actionZones = [];
		state.linkHits = [];
		state.renderCache = undefined;
		return baseLines;
	}

	const activeTheme = getActiveGlobalTheme();
	const isFullscreen = Boolean(getActiveHostRuntime()?.isFullscreen);
	const cacheKey = [
		baseLines,
		width,
		activeTheme,
		state.hoveredAction,
		state.copiedAction,
		isFullscreen,
	] as const;
	const prevCache = state.renderCache;
	if (prevCache && isSameTuple(prevCache.key, cacheKey)) {
		state.actionZones = prevCache.zones;
		state.linkHits = prevCache.linkHits;
		return prevCache.outLines;
	}

	const padXRaw = Reflect.get(self, "paddingX");
	const padX = typeof padXRaw === "number" ? padXRaw : 0;
	const blockSnapshots = collectBlockSnapshots(self, baseLines, width, prevCache);
	const { zones, linkHits, outLines } = materializeMarkdownRenderZones({
		baseLines,
		blockSnapshots,
		activeTheme,
		width,
		padX,
		hoveredAction: state.hoveredAction,
		copiedAction: state.copiedAction,
		isFullscreen,
	});

	state.actionZones = zones;
	state.linkHits = linkHits;
	state.renderCache = {
		key: cacheKey,
		baseLines,
		width,
		blockSnapshots,
		zones,
		linkHits,
		outLines,
	};
	return outLines;
}

function handleMarkdownMouseHook(self: Markdown, event: TuiMouseEvent): unknown {
	const state = getMarkdownState(self);
	if (state.streaming || !isEligibleAssistantMarkdown(self, state)) {
		return undefined;
	}

	const outcome = resolveMarkdownMouseOutcome({
		event,
		zones: state.actionZones,
		linkHits: state.linkHits,
		hoveredAction: state.hoveredAction,
		copiedAction: state.copiedAction,
	});

	switch (outcome.kind) {
		case "none":
			return undefined;
		case "hover":
			if (outcome.nextAction) {
				claimHover(self, () => {
					if (state.hoveredAction) {
						state.hoveredAction = null;
						requestRender();
					}
				});
			}
			if (outcome.nextAction !== state.hoveredAction) {
				state.hoveredAction = outcome.nextAction;
				return { handled: true, render: true };
			}
			return undefined;
		case "capture-press":
			return { handled: true, render: false };
		case "copy": {
			copyToClipboard(outcome.button.payload);
			const actionId = outcome.button.id;
			state.copiedAction = actionId;
			requestRender();
			markdownCopyTimers.arm(state, (target) => {
				if (target.copiedAction === actionId) {
					target.copiedAction = null;
					requestRender();
				}
			});
			return { handled: true, render: true };
		}
		case "open-link":
			openInspectableLinkTarget(outcome.target);
			return { handled: true, render: true };
		case "toggle-link-popup":
			toggleLinkTargetPopup(outcome.target, outcome.screenX, outcome.screenY);
			return { handled: true, render: true };
	}
}

export function installMarkdownCardsAndHeadings(): void {
	const proto = Markdown.prototype;

	hookMethod(
		proto,
		"renderInlineTokens",
		"transcript.renderInlineLinkTags",
		(self: unknown, args: unknown[], original: (...fnArgs: unknown[]) => unknown) => {
			if (!(self instanceof Markdown)) return original.apply(self, args);
			const tokens = args[0];
			const styleContext = args[1];
			const state = getMarkdownState(self);
			if (
				!Array.isArray(tokens) ||
				!state.pendingLinks ||
				!isEligibleAssistantMarkdown(self, state)
			) {
				return original.apply(self, args);
			}
			return renderInlineTokensWithLinkTags({
				tokens,
				styleContext,
				cwd: getActiveHostRuntime()?.ctx?.cwd ?? process.cwd(),
				pendingLinks: state.pendingLinks,
				renderTokenSlice: (slice, ctx) => String(original.apply(self, [slice, ctx]) ?? ""),
			});
		},
	);

	hookMethod(
		proto,
		"renderToken",
		"transcript.renderToken",
		(self: unknown, args: unknown[], original: (...fnArgs: unknown[]) => unknown) => {
			if (!(self instanceof Markdown)) return original.apply(self, args);
			return renderMarkdownTokenHook(self, args, original);
		},
		["pi.grok-ui.hook.chat.renderToken"],
	);

	hookMethod(
		proto,
		"renderBlock",
		"transcript.renderBlock",
		(self: unknown, args: unknown[], original: (...fnArgs: unknown[]) => unknown) => {
			if (!(self instanceof Markdown)) return original.apply(self, args);
			return renderMarkdownBlockHook(self, args, original);
		},
		["pi.grok-ui.hook.chat.renderBlock"],
	);

	hookMethod(
		proto,
		"render",
		"transcript.markdownRender",
		(self: unknown, args: unknown[], original: (...fnArgs: unknown[]) => unknown) => {
			if (!(self instanceof Markdown)) return original.apply(self, args);
			return renderMarkdownHook(self, args, original);
		},
		["pi.grok-ui.hook.chat.markdownRender"],
	);

	hookMethod(
		proto,
		"handleMouse",
		"transcript.markdownMouse",
		(self: unknown, args: unknown[]) => {
			if (!(self instanceof Markdown)) return undefined;
			return handleMarkdownMouseHook(self, args[0] as TuiMouseEvent);
		},
		["pi.grok-ui.hook.chat.markdownMouse"],
	);
}
