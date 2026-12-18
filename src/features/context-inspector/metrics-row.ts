import {
	InteractiveMode,
	type EntryRenderer,
	type ExtensionAPI,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import {
	Container,
	truncateToWidth,
	visibleWidth,
	type Component,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import {
	fgRgb,
	getActiveGlobalTheme,
	getThemeSurfacePalette,
	isLightTheme,
	themeFgRgb,
} from "../../shared/ansi.ts";
import {
	computeOuterCanvasMargin,
	markSelfMarginedComponent,
} from "../../shared/host-margins.ts";
import { getContainerChildLines } from "../../shared/host-tui-tree.ts";
import { isActiveHostFullscreen } from "../../shared/host-runtime.ts";
import { t } from "../../shared/i18n.ts";
import {
	getPiUiConfigVersion,
	getPiUiRenderPassId,
	loadPiUiUserConfig,
} from "../../shared/pi-ui-config.ts";
import { claimHover, hookMethod } from "../../shared/runtime-hooks.ts";
import { markSelectionChrome } from "../../shared/selection-copy.ts";
import { isSilentModeActive } from "../../shared/silent-state.ts";
import { requestRender } from "../../shared/ui-action-bridge.ts";
import { markOwnedEntryRenderer } from "../slot-arbitration/index.ts";
import {
	computeStepMetrics,
	formatCompletionTimestamp,
	formatMetricsDuration,
	formatMetricsRate,
	isDisplayableToolStepMetrics,
	isValidMs,
	LEGACY_STAMP_ENTRY_TYPE,
	METRICS_ENTRY_TYPE,
	normalizeLegacyPiStamp,
	normalizeResponseMetricsEntry,
	resolveStepTtft,
	resolveTurnTtft,
	type ComputedStepMetrics,
	type ResponseMetricsData,
	type TurnTtft,
} from "./telemetry.ts";

const EMPTY_LINES: string[] = [];

export type IntermediateMetricsNodeKind = "displayable" | "suppressed";

interface MetricsFrameContext {
	readonly passId: number;
	readonly theme: Theme;
	readonly light: boolean;
	readonly isFullscreen: boolean;
	readonly silent: boolean;
	readonly configVersion: number;
}

let cachedMetricsFrameContext: MetricsFrameContext | undefined;

function resolveMetricsFrameContext(fallbackTheme: Theme): Omit<MetricsFrameContext, "passId"> {
	const passId = getPiUiRenderPassId();
	const activeTheme = getActiveGlobalTheme(fallbackTheme);
	if (
		passId > 0 &&
		cachedMetricsFrameContext &&
		cachedMetricsFrameContext.passId === passId &&
		cachedMetricsFrameContext.theme === activeTheme
	) {
		return cachedMetricsFrameContext;
	}
	const next: MetricsFrameContext = {
		passId,
		theme: activeTheme,
		light: isLightTheme(activeTheme),
		isFullscreen: isActiveHostFullscreen(),
		silent: isSilentModeActive(),
		configVersion: getPiUiConfigVersion(),
	};
	if (passId > 0) {
		cachedMetricsFrameContext = next;
	}
	return next;
}
interface MetricsRowRenderCache {
	readonly width: number;
	readonly theme: Theme;
	readonly light: boolean;
	readonly hovered: boolean;
	readonly isFullscreen: boolean;
	readonly silent: boolean;
	readonly configVersion: number;
	readonly lines: string[];
	readonly leftHitStart: number;
	readonly leftHitEnd: number;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function hasRawToolUseStopReason(raw: unknown): boolean {
	if (!isObjectRecord(raw)) return false;
	if (raw.stopReason === "toolUse") return true;
	return isObjectRecord(raw.metadata) && raw.metadata.stopReason === "toolUse";
}

function extractNormalizedMetricsData(entry: Record<string, unknown>): ResponseMetricsData | undefined {
	if (entry.customType === METRICS_ENTRY_TYPE) {
		return normalizeResponseMetricsEntry(entry.data);
	}
	if (entry.customType === LEGACY_STAMP_ENTRY_TYPE) {
		const normalized = normalizeLegacyPiStamp(entry.data);
		return normalized && !("userTimestamp" in normalized) ? normalized : undefined;
	}
	return undefined;
}

/**
 * Classifies a transcript node as an intermediate (`toolUse`) Response Metrics row:
 * `"displayable"` — the step has a computable rate and may surface under a folded tool group;
 * `"suppressed"` — a toolUse step with no rate, kept inside the group;
 * `undefined` — a final Turn reply or a node of another type.
 */
interface CachedMetricsClassification {
	readonly entry: unknown;
	readonly data: unknown;
	readonly kind: IntermediateMetricsNodeKind | undefined;
}

const intermediateMetricsCache = new WeakMap<object, CachedMetricsClassification>();

function computeIntermediateMetricsKind(
	entry: Record<string, unknown>,
): IntermediateMetricsNodeKind | undefined {
	if (entry.type !== "custom") return undefined;
	if (entry.customType !== METRICS_ENTRY_TYPE && entry.customType !== LEGACY_STAMP_ENTRY_TYPE) {
		return undefined;
	}
	const normalized = extractNormalizedMetricsData(entry);
	if (!normalized) {
		return hasRawToolUseStopReason(entry.data) ? "suppressed" : undefined;
	}
	if (normalized.stopReason !== "toolUse") {
		return undefined;
	}
	return isDisplayableToolStepMetrics(normalized) ? "displayable" : "suppressed";
}

export function classifyIntermediateMetricsNode(
	node: unknown,
): IntermediateMetricsNodeKind | undefined {
	if (!isObjectRecord(node) || !isObjectRecord(node.entry)) return undefined;
	const entry = node.entry;
	const cached = intermediateMetricsCache.get(node);
	if (cached && cached.entry === entry && cached.data === entry.data) {
		return cached.kind;
	}
	const kind = computeIntermediateMetricsKind(entry);
	intermediateMetricsCache.set(node, { entry, data: entry.data, kind });
	return kind;
}

interface CachedMetricsEntryRender {
	readonly width: number;
	readonly inner: ResponseMetricsRowComponent;
	readonly innerLines: readonly string[];
	readonly outLines: string[];
}

const metricsEntryRenderCache = new WeakMap<object, CachedMetricsEntryRender>();

function hookCustomEntryPrototypeCollapse(proto: object): void {
	hookMethod(
		proto,
		"render",
		"contextInspector.collapseEmptyMetricsRow",
		(comp, renderArgs, origRender) => {
			const target = comp as Container & { readonly customComponent?: unknown };
			const inner = target.customComponent;
			if (inner instanceof ResponseMetricsRowComponent) {
				const width = typeof renderArgs[0] === "number" ? renderArgs[0] : 0;
				const innerLines = inner.render(width);
				if (innerLines.length === 0) {
					return EMPTY_LINES;
				}
				const cached = metricsEntryRenderCache.get(target);
				if (
					cached &&
					cached.width === width &&
					cached.inner === inner &&
					cached.innerLines === innerLines &&
					getContainerChildLines(target)?.width === width
				) {
					return cached.outLines;
				}
				const outLines = origRender.apply(comp, renderArgs) as string[];
				metricsEntryRenderCache.set(target, { width, inner, innerLines, outLines });
				return outLines;
			}
			return origRender.apply(comp, renderArgs);
		},
	);
}

/**
 * Скрывает ведущий `Spacer(1)` у `CustomEntryComponent`, когда вложенная строка
 * `ResponseMetricsRowComponent` возвращает пустой массив (например при `responseMetrics: false`),
 * сохраняя узел в `chatContainer` для мгновенного реактивного восстановления по версии конфига.
 */
function installEmptyMetricsCustomEntryCollapse(): void {
	const modeProto = (InteractiveMode as { prototype?: object } | undefined)?.prototype;
	if (!modeProto) return;

	hookMethod(
		modeProto,
		"addCustomEntryToChat",
		"contextInspector.attachEmptyMetricsCollapse",
		(self, args, original) => {
			const result = original.apply(self, args);
			const entry = args[0] as { readonly customType?: unknown } | undefined;
			if (entry?.customType !== METRICS_ENTRY_TYPE && entry?.customType !== LEGACY_STAMP_ENTRY_TYPE) {
				return result;
			}
			const chatContainer = (self as { readonly chatContainer?: { readonly children?: readonly unknown[] } })
				.chatContainer;
			const children = chatContainer?.children;
			if (!Array.isArray(children)) return result;
			for (let i = children.length - 1; i >= 0; i -= 1) {
				const child = children[i];
				if (!isObjectRecord(child) || child.entry !== entry) continue;
				const proto = Object.getPrototypeOf(child) as object | null;
				if (proto) {
					hookCustomEntryPrototypeCollapse(proto);
				}
				break;
			}
			return result;
		},
	);
}

function styleMetricsLeftSegment(opts: {
	clippedLeft: string;
	leadPlain: string;
	availableLeftWidth: number;
	hovered: boolean;
	light: boolean;
}): string {
	if (!opts.hovered) {
		return opts.light
			? fgRgb(120, 134, 156, opts.clippedLeft)
			: fgRgb(104, 118, 142, opts.clippedLeft);
	}
	const leadClipped = truncateToWidth(opts.leadPlain, opts.availableLeftWidth, "…");
	const leadW = visibleWidth(leadClipped);
	const hoverAccent = opts.light
		? fgRgb(37, 99, 235, leadClipped)
		: fgRgb(192, 202, 245, leadClipped);
	if (opts.clippedLeft.length > leadClipped.length && opts.availableLeftWidth > leadW) {
		const suffixPlain = opts.clippedLeft.slice(leadClipped.length);
		const suffixStyled = opts.light
			? fgRgb(100, 116, 139, suffixPlain)
			: fgRgb(126, 142, 168, suffixPlain);
		return `${hoverAccent}${suffixStyled}`;
	}
	return hoverAccent;
}

function buildMetricsLeftParts(
	data: ResponseMetricsData,
	computed: ComputedStepMetrics,
	isToolStep: boolean,
	fallbackTurnTtft: () => TurnTtft | undefined,
): { parts: string[]; primaryText: string } {
	const parts: string[] = [];
	let primaryText = "";

	if (!isToolStep) {
		const elapsedMs = isValidMs(data.timeSinceUserMs) ? data.timeSinceUserMs : computed.totalMs;
		primaryText = t("metrics.workedFor", { duration: formatMetricsDuration(elapsedMs) });
		parts.push(primaryText);
	}

	const stepTtft = resolveStepTtft(computed, isToolStep ? undefined : fallbackTurnTtft);
	if (stepTtft !== undefined) {
		/* A star marks time-to-first-provider-event. It follows the source of the number:
		 * the step when it recorded first content, otherwise the turn fallback. */
		const duration = formatMetricsDuration(stepTtft.ttftMs);
		parts.push(
			stepTtft.streamed
				? t("metrics.ttftPart", { duration })
				: t("metrics.ttftUnmeasuredPart", { duration }),
		);
	}

	const rate = computed.effectiveTps;
	if (rate !== undefined) {
		parts.push(t("metrics.ratePart", { rate: formatMetricsRate(rate) }));
	}

	return { parts, primaryText };
}

class ResponseMetricsRowComponent implements Component {
	private hovered = false;
	private leftHitStart = -1;
	private leftHitEnd = -1;
	private themeRef: Theme;
	private turnTtftResolved = false;
	private cachedTurnTtft: TurnTtft | undefined;
	private renderCache?: MetricsRowRenderCache;

	constructor(
		private readonly entryId: string,
		private readonly data: ResponseMetricsData,
		themeRef: Theme,
		private readonly onOpenSessionUsage: () => void,
		private readonly getActiveBranch: () => readonly unknown[] | undefined,
	) {
		this.themeRef = themeRef;
		markSelfMarginedComponent(this);
	}

	setTheme(theme: Theme): void {
		if (this.themeRef !== theme) {
			this.themeRef = theme;
			this.renderCache = undefined;
		}
	}

	invalidate(): void {
		this.renderCache = undefined;
		this.turnTtftResolved = false;
		this.cachedTurnTtft = undefined;
	}

	private resolveCachedTurnTtft = (): TurnTtft | undefined => {
		if (!this.turnTtftResolved) {
			const branch = this.getActiveBranch();
			if (!branch) return undefined;
			this.cachedTurnTtft = resolveTurnTtft(branch, this.entryId);
			this.turnTtftResolved = true;
		}
		return this.cachedTurnTtft;
	};

	private matchesRenderCache(key: {
		readonly width: number;
		readonly theme: Theme;
		readonly light: boolean;
		readonly isFullscreen: boolean;
		readonly silent: boolean;
		readonly configVersion: number;
	}): MetricsRowRenderCache | undefined {
		const prev = this.renderCache;
		if (
			prev &&
			prev.width === key.width &&
			prev.theme === key.theme &&
			prev.light === key.light &&
			prev.hovered === this.hovered &&
			prev.isFullscreen === key.isFullscreen &&
			prev.silent === key.silent &&
			prev.configVersion === key.configVersion
		) {
			return prev;
		}
		return undefined;
	}

	render(width: number): string[] {
		const {
			theme: activeTheme,
			light,
			isFullscreen,
			silent,
			configVersion,
		} = resolveMetricsFrameContext(this.themeRef);

		const hit = this.matchesRenderCache({
			width,
			theme: activeTheme,
			light,
			isFullscreen,
			silent,
			configVersion,
		});
		if (hit) {
			this.leftHitStart = hit.leftHitStart;
			this.leftHitEnd = hit.leftHitEnd;
			return hit.lines;
		}

		this.leftHitStart = -1;
		this.leftHitEnd = -1;

		const commitLines = (lines: string[]): string[] => {
			this.renderCache = {
				width,
				theme: activeTheme,
				light,
				hovered: this.hovered,
				isFullscreen,
				silent,
				configVersion,
				lines,
				leftHitStart: this.leftHitStart,
				leftHitEnd: this.leftHitEnd,
			};
			return lines;
		};

		if (width < 12) return commitLines(EMPTY_LINES);

		const config = loadPiUiUserConfig();
		const isToolStep = this.data.stopReason === "toolUse";
		if (
			isToolStep &&
			(silent || !config.responseMetrics || !isDisplayableToolStepMetrics(this.data))
		) {
			return commitLines(EMPTY_LINES);
		}

		const formattedTime = isToolStep
			? ""
			: formatCompletionTimestamp(this.data.completedAt, config.timestamps);
		const computed = config.responseMetrics ? computeStepMetrics(this.data) : undefined;
		if (!computed && !formattedTime) {
			return commitLines(EMPTY_LINES);
		}

		return commitLines(
			this.formatRowLines({
				width,
				activeTheme,
				light,
				isFullscreen,
				computed,
				timeText: formattedTime,
			}),
		);
	}

	private formatRowLines(opts: {
		width: number;
		activeTheme: Theme;
		light: boolean;
		isFullscreen: boolean;
		computed: ComputedStepMetrics | undefined;
		timeText: string;
	}): string[] {
		const { width, activeTheme, light, isFullscreen, computed, timeText } = opts;
		const outerPad = computeOuterCanvasMargin(width);
		const leftStart = outerPad + (outerPad > 0 ? 2 : 0);
		const rightPad = leftStart;
		const palette = getThemeSurfacePalette(activeTheme);
		const timeWidth = visibleWidth(timeText);
		const timeStyled = timeText ? themeFgRgb(activeTheme, palette.codeMetaFg, timeText) : "";
		const availableLeftWidth = Math.max(
			0,
			width - leftStart - rightPad - (timeWidth > 0 ? timeWidth + 2 : 0),
		);

		let leftStyled = "";
		let leftRenderedWidth = 0;

		if (computed && availableLeftWidth > 0) {
			const isToolStep = this.data.stopReason === "toolUse";
			const { parts, primaryText } = buildMetricsLeftParts(
				this.data,
				computed,
				isToolStep,
				this.resolveCachedTurnTtft,
			);
			if (parts.length === 0 && !timeText) {
				return EMPTY_LINES;
			}
			const clippedLeft = truncateToWidth(parts.join(" · "), availableLeftWidth, "…");
			leftRenderedWidth = visibleWidth(clippedLeft);
			if (leftRenderedWidth > 0) {
				leftStyled = styleMetricsLeftSegment({
					clippedLeft,
					leadPlain: primaryText || parts[0] || clippedLeft,
					availableLeftWidth,
					hovered: this.hovered,
					light,
				});
				this.leftHitStart = leftStart;
				this.leftHitEnd = leftStart + leftRenderedWidth - 1;
			}
		}

		const gapWidth = Math.max(0, width - leftStart - leftRenderedWidth - timeWidth - rightPad);
		const row = `${" ".repeat(leftStart)}${leftStyled}${" ".repeat(gapWidth)}${timeStyled}${" ".repeat(rightPad)}`;
		const padded = `${row}${" ".repeat(Math.max(0, width - visibleWidth(row)))}`;
		return [isFullscreen ? markSelectionChrome(padded) : padded];
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (!loadPiUiUserConfig().responseMetrics) return undefined;
		if (
			this.data.stopReason === "toolUse" &&
			(isSilentModeActive() || !isDisplayableToolStepMetrics(this.data))
		) {
			return undefined;
		}
		const inHitRange =
			event.y === 0 &&
			this.leftHitStart >= 0 &&
			event.x >= this.leftHitStart &&
			event.x <= this.leftHitEnd;

		if (event.type === "move") {
			if (inHitRange) {
				claimHover(this, () => {
					if (this.hovered) {
						this.hovered = false;
						requestRender();
					}
				});
			}
			if (inHitRange !== this.hovered) {
				this.hovered = inHitRange;
				return { handled: true, render: true };
			}
			return inHitRange ? { handled: true, render: false } : undefined;
		}

		if (event.button === "left" && inHitRange) {
			if (event.type === "press") return { handled: true, render: false };
			if (event.type === "click") {
				this.onOpenSessionUsage();
				return { handled: true, render: true };
			}
		}
		return undefined;
	}
}

export function registerResponseMetricsRenderers(
	pi: ExtensionAPI,
	options: {
		readonly onOpenSessionUsage: () => void;
		readonly getActiveBranch: () => readonly unknown[] | undefined;
	},
): void {
	installEmptyMetricsCustomEntryCollapse();
	const metricsRowCache = new WeakMap<object, ResponseMetricsRowComponent>();

	const mountOrReuseRow = (
		entry: { readonly id: string },
		data: ResponseMetricsData,
		theme: Theme,
	): ResponseMetricsRowComponent | undefined => {
		if (data.stopReason === "toolUse" && !isDisplayableToolStepMetrics(data)) {
			return undefined;
		}
		const existing = metricsRowCache.get(entry);
		if (existing) {
			existing.setTheme(theme);
			return existing;
		}
		const created = new ResponseMetricsRowComponent(
			entry.id,
			data,
			theme,
			options.onOpenSessionUsage,
			options.getActiveBranch,
		);
		metricsRowCache.set(entry, created);
		return created;
	};

	const metricsRenderer: EntryRenderer<ResponseMetricsData> = markOwnedEntryRenderer(
		(entry, _options, theme) => {
			const data = normalizeResponseMetricsEntry(entry.data);
			return data ? mountOrReuseRow(entry, data, theme) : undefined;
		},
	);

	const legacyStampRenderer: EntryRenderer<unknown> = markOwnedEntryRenderer(
		(entry, _options, theme) => {
			const normalized = normalizeLegacyPiStamp(entry.data);
			if (!normalized || "userTimestamp" in normalized) {
				return undefined;
			}
			return mountOrReuseRow(entry, normalized, theme);
		},
	);

	pi.registerEntryRenderer(METRICS_ENTRY_TYPE, metricsRenderer);
	pi.registerEntryRenderer(LEGACY_STAMP_ENTRY_TYPE, legacyStampRenderer);
}
