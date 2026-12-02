import { AssistantMessageComponent, type Theme } from "@earendil-works/pi-coding-agent";
import {
	Container,
	Markdown,
	Spacer,
	stripTerminalSequences,
	Text,
	truncateToWidth,
	visibleWidth,
	type Component,
	type MarkdownTheme,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import {
	activateAnimationSurface,
	deactivateAnimationSurface,
	paintBreathingWaveGlyph,
	paintGlimmerSweepText,
	paintPolarisStar,
	POLARIS_STAR,
} from "../../shared/animation-scheduler.ts";
import { fgRgb, getActiveGlobalTheme, isLightTheme } from "../../shared/ansi.ts";
import { computeOuterCanvasMargin } from "../../shared/fullscreen-layout.ts";
import { getActiveHostRuntime } from "../../shared/host-runtime.ts";
import { t } from "../../shared/i18n.ts";
import { claimHover, hookMethod } from "../../shared/runtime-hooks.ts";
import { markSelectionChrome } from "../../shared/selection-copy.ts";
import { requestRender } from "../../shared/ui-action-bridge.ts";
import { syncAssistantMarkdownState } from "./markdown-cards.ts";
import {
	advancePausedThinkingScroll,
	clearRecordedThinkingTimings,
	computeThinkingWindow,
	extractAssistantThinkingRuns,
	formatThinkingDuration,
	formatThinkingProseLines,
	formatThoughtLabel,
	getGlobalThinkingExpandState,
	getMeasuredThinkingDurations,
	noteThinkingTurnStart,
	observeAssistantThinkingMessage,
	reduceThinkingWheelScroll,
	registerThinkingDisplayProvider,
	resetGlobalThinkingExpandState,
	resolveComponentThinkingTiming,
	resolveThinkingDisplayText,
	restoreThinkingDurations,
	shouldRenderThinkingRun,
	STREAMING_THINKING_PAGE_LINES,
	STREAMING_THINKING_PAGE_STEP,
	THINKING_DURATION_ENTRY,
	type ParsedThinkingRun,
	type ThinkingInteractionSlot,
	type ThinkingRunTiming,
} from "./thinking-core.ts";

export {
	clearRecordedThinkingTimings,
	computeThinkingWindow,
	formatThinkingDuration,
	formatThinkingProseLines,
	formatThoughtLabel,
	getMeasuredThinkingDurations,
	noteThinkingTurnStart,
	observeAssistantThinkingMessage,
	reduceThinkingWheelScroll,
	registerThinkingDisplayProvider,
	resetGlobalThinkingExpandState,
	resolveThinkingDisplayText,
	restoreThinkingDurations,
	STREAMING_THINKING_PAGE_LINES,
	STREAMING_THINKING_PAGE_STEP,
	THINKING_DURATION_ENTRY,
};

const MAX_THOUGHTS_WIDTH = 120;
const THINKING_BLOCK_MARKER = Symbol.for("conarti.pi-ui.thinking-block");
const THINKING_WAVE_SURFACE_KEY = "transcript.thinking-wave";
const EMPTY_THINKING_LINES: string[] = [];

export function stopThinkingWave(): void {
	deactivateAnimationSurface(THINKING_WAVE_SURFACE_KEY);
}

export function isThinkingBlock(value: unknown): boolean {
	if (value instanceof ThinkingBlock) return true;
	if (typeof value !== "object" || value === null) return false;
	return (
		(value as Record<PropertyKey, unknown>)[THINKING_BLOCK_MARKER] === true ||
		value.constructor?.name === "ThinkingBlock"
	);
}

export interface ThinkingBlockProps {
	readonly thinkingText: string;
	readonly isStreamingNow: boolean;
	readonly isExpanded: boolean;
	readonly onToggle: () => void;
	readonly themeRef: Theme;
	readonly durationMs?: number;
	readonly hoverSlot?: ThinkingInteractionSlot;
	readonly startedAt?: number;
	readonly blockKey?: string;
}

interface ThinkingRenderFrame {
	readonly width: number;
	readonly activeTheme: Theme;
	readonly light: boolean;
	readonly isHovered: boolean;
	readonly isFullscreen: boolean;
	readonly margin: string;
	readonly maxRowWidth: number;
	readonly textAvail: number;
}

function padLineToWidth(line: string, width: number): string {
	return line + " ".repeat(Math.max(0, width - visibleWidth(line)));
}

function formatHeaderMuted(light: boolean, text: string): string {
	return light ? fgRgb(100, 116, 139, text) : fgRgb(130, 144, 166, text);
}

function formatDimHint(light: boolean, text: string): string {
	return light ? fgRgb(148, 163, 184, text) : fgRgb(92, 106, 128, text);
}

function formatStaticPolarisStar(light: boolean, isHovered: boolean): string {
	if (isHovered) {
		return light ? fgRgb(37, 99, 235, POLARIS_STAR) : fgRgb(97, 175, 239, POLARIS_STAR);
	}
	return light ? fgRgb(148, 163, 184, POLARIS_STAR) : fgRgb(78, 92, 114, POLARIS_STAR);
}

export class ThinkingBlock implements Component {
	readonly [THINKING_BLOCK_MARKER] = true;
	private readonly props: ThinkingBlockProps;
	private readonly hoverSlot: ThinkingInteractionSlot;
	private lastTotalStreamLines = 0;
	private completedRenderCache?: {
		width: number;
		theme: Theme;
		light: boolean;
		expanded: boolean;
		hovered: boolean;
		isFullscreen: boolean;
		lines: string[];
	};
	private streamProseCache?: {
		text: string;
		width: number;
		light: boolean;
		proseLines: string[];
		nonEmptyProse: string[];
	};

	constructor(props: ThinkingBlockProps) {
		this.props = props;
		this.hoverSlot = props.hoverSlot ?? { hovered: false, scrollFromBottom: 0, lastLineCount: 0 };
	}

	invalidate(): void {
		this.completedRenderCache = undefined;
		this.streamProseCache = undefined;
	}

	private renderCompleted(frame: ThinkingRenderFrame): string[] {
		const cached = this.completedRenderCache;
		if (
			cached &&
			cached.width === frame.width &&
			cached.theme === frame.activeTheme &&
			cached.light === frame.light &&
			cached.expanded === this.props.isExpanded &&
			cached.hovered === frame.isHovered &&
			cached.isFullscreen === frame.isFullscreen
		) {
			return cached.lines;
		}

		const commitCompleted = (lines: string[]): string[] => {
			this.completedRenderCache = {
				width: frame.width,
				theme: frame.activeTheme,
				light: frame.light,
				expanded: this.props.isExpanded,
				hovered: frame.isHovered,
				isFullscreen: frame.isFullscreen,
				lines,
			};
			return lines;
		};

		const label = formatThoughtLabel(this.props.durationMs);
		const starColor = formatStaticPolarisStar(frame.light, frame.isHovered);

		/* Свёрнутый завершённый блок не тратит CPU на обёртку прозы мыслей */
		if (!this.props.isExpanded) {
			const line = truncateToWidth(
				`${frame.margin}${starColor} ${formatHeaderMuted(frame.light, `› ${label}`)}`,
				frame.maxRowWidth,
				"…",
			);
			const row = padLineToWidth(line, frame.width);
			return commitCompleted([frame.isFullscreen ? markSelectionChrome(row) : row]);
		}

		const displayText = resolveThinkingDisplayText(
			this.props.thinkingText,
			this.props.blockKey ?? "0",
			false,
		);
		const proseLines = formatThinkingProseLines(displayText, frame.textAvail, frame.light);
		const openSpine = frame.light ? fgRgb(148, 163, 184, "│") : fgRgb(76, 92, 118, "│");
		const hdr = truncateToWidth(
			`${frame.margin}${starColor} ${formatHeaderMuted(frame.light, `⌄ ${label}`)}`,
			frame.maxRowWidth,
			"…",
		);
		const out: string[] = [padLineToWidth(hdr, frame.width)];

		for (const rowText of proseLines) {
			const bodyLine = rowText
				? `${frame.margin}${openSpine} ${rowText}`
				: `${frame.margin}${openSpine}`;
			out.push(padLineToWidth(truncateToWidth(bodyLine, frame.maxRowWidth, "…"), frame.width));
		}
		return commitCompleted(out);
	}

	private getStreamingProse(
		textAvail: number,
		light: boolean,
	): { readonly proseLines: string[]; readonly nonEmptyProse: string[] } {
		const displayText = resolveThinkingDisplayText(
			this.props.thinkingText,
			this.props.blockKey ?? "0",
			true,
		);
		const cached = this.streamProseCache;
		if (cached && cached.text === displayText && cached.width === textAvail && cached.light === light) {
			return cached;
		}
		const proseLines = formatThinkingProseLines(displayText, textAvail, light);
		const nonEmptyProse = proseLines.filter((l) => stripTerminalSequences(l).trim().length > 0);
		const next = { text: displayText, width: textAvail, light, proseLines, nonEmptyProse };
		this.streamProseCache = next;
		return next;
	}

	private formatStreamingHeaderTitle(frame: ThinkingRenderFrame, title: string): string {
		if (frame.isHovered) {
			return formatHeaderMuted(frame.light, title);
		}
		return paintGlimmerSweepText(title, {
			light: frame.light,
			theme: frame.activeTheme,
			charsPerSecond: 16,
			leadPad: 5,
			trailPad: 11,
		});
	}

	private renderStreaming(frame: ThinkingRenderFrame): string[] {
		const { proseLines, nonEmptyProse } = this.getStreamingProse(frame.textAvail, frame.light);
		const leadGlyph = paintPolarisStar({ light: frame.light, theme: frame.activeTheme, row: 0 });
		const liveElapsedMs =
			this.props.startedAt !== undefined ? Math.max(0, Date.now() - this.props.startedAt) : 0;
		const liveDuration = formatThinkingDuration(liveElapsedMs);
		const timerSuffix = liveDuration ? formatDimHint(frame.light, ` · ${liveDuration}`) : "";

		if (this.props.isExpanded) {
			this.lastTotalStreamLines = nonEmptyProse.length;
			const hdrLabel = this.formatStreamingHeaderTitle(frame, `⌄ ${t("thinking.streaming")}`);
			const hdrRow = truncateToWidth(
				`${frame.margin}${leadGlyph} ${hdrLabel}${timerSuffix}`,
				frame.maxRowWidth,
				"…",
			);
			const out: string[] = [padLineToWidth(hdrRow, frame.width)];

			for (let i = 0; i < proseLines.length; i += 1) {
				const rowText = proseLines[i]!;
				const spine = paintBreathingWaveGlyph(i + 1, "│", { light: frame.light });
				const bodyLine = rowText ? `${frame.margin}${spine} ${rowText}` : `${frame.margin}${spine}`;
				out.push(padLineToWidth(truncateToWidth(bodyLine, frame.maxRowWidth, "…"), frame.width));
			}
			return out;
		}

		/* Удерживаем прокрученные строки на месте при приходе новых строк во время паузы */
		advancePausedThinkingScroll(this.hoverSlot, nonEmptyProse.length);
		this.lastTotalStreamLines = nonEmptyProse.length;

		const win = computeThinkingWindow(
			nonEmptyProse.length,
			this.hoverSlot.scrollFromBottom,
			STREAMING_THINKING_PAGE_LINES,
			STREAMING_THINKING_PAGE_STEP,
		);
		this.hoverSlot.scrollFromBottom = win.scrollFromBottom;
		const visibleSlice = nonEmptyProse.slice(win.startIndex, win.endIndex);

		const cueSuffix = win.isPaused
			? formatDimHint(frame.light, ` · ⏸ -${win.scrollFromBottom} lines ›`)
			: win.hiddenAbove > 0
				? formatDimHint(frame.light, ` · +${win.hiddenAbove} lines ›`)
				: nonEmptyProse.length > 0
					? formatDimHint(frame.light, " ›")
					: "";
		const hdrLabel = this.formatStreamingHeaderTitle(frame, t("thinking.streaming"));
		const hdrRow = truncateToWidth(
			`${frame.margin}${leadGlyph} ${hdrLabel}${timerSuffix}${cueSuffix}`,
			frame.maxRowWidth,
			"…",
		);
		const out: string[] = [padLineToWidth(hdrRow, frame.width)];

		const bodyHeight = Math.min(nonEmptyProse.length, STREAMING_THINKING_PAGE_LINES);
		for (let i = 0; i < bodyHeight; i += 1) {
			const spine = paintBreathingWaveGlyph(i + 1, "▎", { light: frame.light });
			const row = truncateToWidth(
				`${frame.margin}${spine} ${visibleSlice[i] ?? ""}`,
				frame.maxRowWidth,
				"…",
			);
			out.push(padLineToWidth(row, frame.width));
		}
		return out;
	}

	render(width: number): string[] {
		if (width <= 0) return EMPTY_THINKING_LINES;
		const activeTheme = getActiveGlobalTheme(this.props.themeRef);
		const light = isLightTheme(activeTheme);
		const outerPad = computeOuterCanvasMargin(width);
		const margin = " ".repeat(outerPad + 2);
		const maxRowWidth = Math.max(8, width - outerPad);
		const contentWidth = Math.max(8, width - outerPad * 2 - 4);
		const textAvail = Math.max(8, Math.min(MAX_THOUGHTS_WIDTH, contentWidth - 2));

		const frame: ThinkingRenderFrame = {
			width,
			activeTheme,
			light,
			isHovered: this.hoverSlot.hovered,
			isFullscreen: Boolean(getActiveHostRuntime()?.isFullscreen),
			margin,
			maxRowWidth,
			textAvail,
		};
		return this.props.isStreamingNow ? this.renderStreaming(frame) : this.renderCompleted(frame);
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		const onHeaderRow = event.y === 0;
		if (event.type === "move") {
			claimHover(this.hoverSlot, () => {
				if (this.hoverSlot.hovered) {
					this.hoverSlot.hovered = false;
					requestRender();
				}
			});
			if (this.hoverSlot.hovered !== onHeaderRow) {
				this.hoverSlot.hovered = onHeaderRow;
				return { handled: true, render: true };
			}
			return undefined;
		}

		/* Локальная прокрутка 6-строчного стримящегося окна с overscroll = "contain" */
		if (
			event.type === "wheel" &&
			this.props.isStreamingNow &&
			!this.props.isExpanded &&
			this.lastTotalStreamLines > STREAMING_THINKING_PAGE_LINES
		) {
			const delta = event.wheelDelta ?? 0;
			if (delta === 0) return { handled: true, render: false };
			const prev = this.hoverSlot.scrollFromBottom;
			const next = reduceThinkingWheelScroll(
				{ totalLines: this.lastTotalStreamLines, scrollFromBottom: prev },
				delta,
				STREAMING_THINKING_PAGE_LINES,
			);
			this.hoverSlot.scrollFromBottom = next;
			return { handled: true, render: next !== prev };
		}

		/* Строго строка заголовка (y === 0) разворачивает/сворачивает блок; клики по телу не мешают выделению текста */
		if (onHeaderRow && event.button === "left") {
			if (event.type === "press") return { handled: true, render: false };
			if (event.type === "click") {
				this.props.onToggle();
				return { handled: true, render: true };
			}
		}
		return undefined;
	}
}

interface AssistantComponentState {
	lastHostHide?: boolean;
	fallbackTimings: Map<number, ThinkingRunTiming>;
	hoverSlots: Map<number, ThinkingInteractionSlot>;
}

const ASSISTANT_STATE = new WeakMap<object, AssistantComponentState>();

function getAssistantState(self: AssistantMessageComponent): AssistantComponentState {
	let state = ASSISTANT_STATE.get(self);
	if (!state) {
		state = { fallbackTimings: new Map(), hoverSlots: new Map() };
		ASSISTANT_STATE.set(self, state);
	}
	return state;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

type MarkdownTransformerFn = (md: string, ctx: Record<string, unknown>) => unknown;

function buildAssistantTextMarkdown(
	self: AssistantMessageComponent,
	text: string,
	chatPad: number,
): Markdown {
	const mdTheme = Reflect.get(self, "markdownTheme") as MarkdownTheme;
	const rawTransformers: unknown = Reflect.get(self, "markdownTransformers");
	const transformers: readonly MarkdownTransformerFn[] = Array.isArray(rawTransformers)
		? (rawTransformers as readonly MarkdownTransformerFn[])
		: [];

	return new Markdown(text, chatPad, 0, mdTheme, undefined, {
		transform: (markdown: string, availableWidth: number) => {
			let outMd = markdown;
			const txCtx = {
				messageType: "assistant",
				isStreaming: Boolean(Reflect.get(self, "isStreaming")),
				availableWidth,
				messageId: Reflect.get(self, "messageId"),
				timestamp: Reflect.get(self, "timestamp"),
			};
			for (const fn of transformers) {
				try {
					const next = fn(outMd, txCtx);
					if (typeof next === "string") outMd = next;
				} catch {
					/* Изолируем ошибки сторонних Markdown-трансформеров от падения рендера карточки */
				}
			}
			return outMd;
		},
	});
}

function reuseOrCreateAssistantMarkdown(
	self: AssistantMessageComponent,
	previousSlots: ReadonlyArray<{ kind: string; markdown: Markdown }>,
	currentSlots: Array<{ kind: string; markdown: Markdown }>,
	text: string,
	isStreaming: boolean,
): Markdown {
	const slot = previousSlots[currentSlots.length];
	const markdown =
		slot?.kind === "text" ? slot.markdown : buildAssistantTextMarkdown(self, text, 4);
	syncAssistantMarkdownState(markdown, isStreaming);
	markdown.setText(text);
	currentSlots.push({ kind: "text", markdown });
	return markdown;
}

function buildThinkingRunComponent(params: {
	readonly self: AssistantMessageComponent;
	readonly state: AssistantComponentState;
	readonly run: ParsedThinkingRun;
	readonly messageTs: number | undefined;
	readonly isStreaming: boolean;
	readonly themeRef: Theme;
}): { readonly block?: ThinkingBlock; readonly activelyThinkingNow: boolean } {
	const { self, state, run, messageTs, isStreaming, themeRef } = params;
	const resolved = resolveComponentThinkingTiming({
		run,
		messageTs,
		isStreaming,
		fallbackTimings: state.fallbackTimings,
	});

	if (resolved.activelyThinkingNow && run.allRedacted && !run.hasVisibleParts) {
		return { activelyThinkingNow: false };
	}

	const overrides = Reflect.get(self, "thinkingVisibilityOverrides") as
		| Map<number, boolean>
		| undefined;
	const override = overrides?.get(run.runIndex);
	const isExpanded =
		override !== undefined ? !override : getGlobalThinkingExpandState().expandAll;
	const hideThinkingBlock = Boolean(Reflect.get(self, "hideThinkingBlock"));
	const hiddenLabel = String(Reflect.get(self, "hiddenThinkingLabel") ?? "Thinking...");

	if (
		!shouldRenderThinkingRun({
			run,
			activelyThinkingNow: resolved.activelyThinkingNow,
			isExpanded,
			hideThinkingBlock,
			hasOverride: override !== undefined,
			hiddenLabel,
		})
	) {
		return { activelyThinkingNow: false };
	}

	let hoverSlot = state.hoverSlots.get(run.runIndex);
	if (!hoverSlot) {
		hoverSlot = { hovered: false, scrollFromBottom: 0, lastLineCount: 0 };
		state.hoverSlots.set(run.runIndex, hoverSlot);
	}

	const block = new ThinkingBlock({
		thinkingText: run.joinedText,
		isStreamingNow: resolved.activelyThinkingNow,
		isExpanded,
		onToggle: () => {
			overrides?.set(run.runIndex, isExpanded);
			const lastMsg = Reflect.get(self, "lastMessage");
			if (lastMsg) {
				self.updateContent(
					lastMsg as Parameters<AssistantMessageComponent["updateContent"]>[0],
					Boolean(Reflect.get(self, "isStreaming")),
				);
			}
		},
		themeRef,
		durationMs: resolved.durationMs,
		hoverSlot,
		startedAt: resolved.timing?.startedAt,
		blockKey: resolved.runKey,
	});
	return { block, activelyThinkingNow: resolved.activelyThinkingNow };
}

function appendAssistantStopNotice(
	contentContainer: Container,
	message: Record<string, unknown> | undefined,
	hasToolCalls: boolean,
	themeRef: Theme,
): void {
	const chatPad = 4;
	const stopReason = message?.stopReason;
	if (stopReason === "length") {
		contentContainer.addChild(new Spacer(1));
		contentContainer.addChild(new Text(themeRef.fg("error", t("transcript.truncated")), chatPad, 0));
		return;
	}
	if (hasToolCalls) return;

	if (stopReason === "aborted") {
		const rawErr = typeof message?.errorMessage === "string" ? message.errorMessage : "";
		const abortMsg = rawErr && rawErr !== "Request was aborted" ? rawErr : t("transcript.stopped");
		contentContainer.addChild(new Spacer(1));
		contentContainer.addChild(new Text(themeRef.fg("muted", `⏹ ${abortMsg}`), chatPad, 0));
	} else if (stopReason === "error") {
		const rawErr = typeof message?.errorMessage === "string" ? message.errorMessage : "";
		const errMsg = rawErr || "Unknown error";
		contentContainer.addChild(new Spacer(1));
		contentContainer.addChild(
			new Text(themeRef.fg("error", t("transcript.error", { message: errMsg })), chatPad, 0),
		);
	}
}

function populateAssistantContentChildren(params: {
	readonly self: AssistantMessageComponent;
	readonly state: AssistantComponentState;
	readonly contentContainer: Container;
	readonly previousSlots: ReadonlyArray<{ kind: string; markdown: Markdown }>;
	readonly currentSlots: Array<{ kind: string; markdown: Markdown }>;
	readonly contents: readonly unknown[];
	readonly messageTs: number | undefined;
	readonly isStreaming: boolean;
	readonly themeRef: Theme;
}): boolean {
	const {
		self,
		state,
		contentContainer,
		previousSlots,
		currentSlots,
		contents,
		messageTs,
		isStreaming,
		themeRef,
	} = params;
	const runsByStartIdx = new Map<number, ParsedThinkingRun>();
	for (const run of extractAssistantThinkingRuns(contents)) {
		runsByStartIdx.set(run.startIdx, run);
	}

	let needsSpacer = true;
	const addVisibleChild = (child: Component) => {
		if (needsSpacer) {
			contentContainer.addChild(new Spacer(1));
			needsSpacer = false;
		}
		contentContainer.addChild(child);
	};

	let hasActiveThinkingRun = false;
	for (let i = 0; i < contents.length; i += 1) {
		const part = contents[i];
		if (isObjectRecord(part) && part.type === "text" && String(part.text ?? "").trim()) {
			const text = String(part.text).trim();
			addVisibleChild(
				reuseOrCreateAssistantMarkdown(self, previousSlots, currentSlots, text, isStreaming),
			);
			needsSpacer = true;
			continue;
		}

		const thinkingRun = runsByStartIdx.get(i);
		if (thinkingRun) {
			i = thinkingRun.endIdx - 1;
			const built = buildThinkingRunComponent({
				self,
				state,
				run: thinkingRun,
				messageTs,
				isStreaming,
				themeRef,
			});
			if (built.activelyThinkingNow) hasActiveThinkingRun = true;
			if (built.block) {
				addVisibleChild(built.block);
				needsSpacer = true;
			}
		}
	}
	return hasActiveThinkingRun;
}

function updateAssistantContentHook(
	self: AssistantMessageComponent,
	messageArg: unknown,
	isStreamingArg: unknown,
): void {
	const isStreaming =
		typeof isStreamingArg === "boolean"
			? isStreamingArg
			: Boolean(Reflect.get(self, "isStreaming"));
	Reflect.set(self, "lastMessage", messageArg);
	Reflect.set(self, "isStreaming", isStreaming);

	const state = getAssistantState(self);
	const globalExpand = getGlobalThinkingExpandState();
	const hostHideNow = Boolean(Reflect.get(self, "hideThinkingBlock"));
	globalExpand.lastHostHide ??= hostHideNow;
	state.lastHostHide ??= hostHideNow;

	const contentContainer = Reflect.get(self, "contentContainer") as Container;
	contentContainer.clear();

	const prevRaw: unknown = Reflect.get(self, "markdownSlots");
	const previousSlots = Array.isArray(prevRaw)
		? (prevRaw as Array<{ kind: string; markdown: Markdown }>)
		: [];
	const currentSlots: Array<{ kind: string; markdown: Markdown }> = [];
	Reflect.set(self, "markdownSlots", currentSlots);

	const msgRecord = isObjectRecord(messageArg) ? messageArg : undefined;
	const contents: readonly unknown[] = Array.isArray(msgRecord?.content) ? msgRecord.content : [];
	const messageTs = typeof msgRecord?.timestamp === "number" ? msgRecord.timestamp : undefined;
	const themeRef = getActiveGlobalTheme(Reflect.get(self, "theme") as Theme | undefined);

	const hasActiveThinkingRun = populateAssistantContentChildren({
		self,
		state,
		contentContainer,
		previousSlots,
		currentSlots,
		contents,
		messageTs,
		isStreaming,
		themeRef,
	});

	if (hasActiveThinkingRun) {
		activateAnimationSurface(self, () => requestRender());
	} else {
		deactivateAnimationSurface(self);
	}

	const hasToolCalls = contents.some((c) => isObjectRecord(c) && c.type === "toolCall");
	Reflect.set(self, "hasToolCalls", hasToolCalls);
	appendAssistantStopNotice(contentContainer, msgRecord, hasToolCalls, themeRef);
}

export function installAssistantTranscriptBlocks(): void {
	const proto = AssistantMessageComponent.prototype;

	hookMethod(
		proto,
		"setHideThinkingBlock",
		"transcript.thinkingGlobalToggle",
		(self: unknown, args: unknown[]) => {
			if (!(self instanceof AssistantMessageComponent)) return;
			const nextHide = Boolean(args[0]);
			const slot = getGlobalThinkingExpandState();
			const state = getAssistantState(self);
			const prevGlobalHide = slot.lastHostHide;
			if (prevGlobalHide !== nextHide) {
				slot.lastHostHide = nextHide;
				slot.expandAll = !slot.expandAll;
			}
			const isExactTransition =
				state.lastHostHide !== undefined
					? state.lastHostHide !== nextHide
					: prevGlobalHide !== nextHide;
			state.lastHostHide = nextHide;
			Reflect.set(self, "hideThinkingBlock", nextHide);
			if (isExactTransition) {
				const overrides = Reflect.get(self, "thinkingVisibilityOverrides") as
					| Map<number, boolean>
					| undefined;
				overrides?.clear();
			}
			const lastMsg = Reflect.get(self, "lastMessage");
			if (lastMsg) {
				self.updateContent(
					lastMsg as Parameters<AssistantMessageComponent["updateContent"]>[0],
					Boolean(Reflect.get(self, "isStreaming")),
				);
			}
		},
	);

	hookMethod(
		proto,
		"updateContent",
		"transcript.assistantUpdate",
		(self: unknown, args: unknown[]) => {
			if (!(self instanceof AssistantMessageComponent)) return;
			updateAssistantContentHook(self, args[0], args[1]);
		},
		["pi.grok-ui.hook.chat.assistantUpdate"],
	);
}
