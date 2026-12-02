import { getMarkdownTheme, type Theme } from "@earendil-works/pi-coding-agent";
import {
	Markdown,
	ScrollView,
	stripTerminalSequences,
	truncateToWidth,
	TuiAltScreen,
	visibleWidth,
	type Component,
	type MarkdownTheme,
	type OverlayHandle,
	type OverlayOptions,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import {
	CLOSE_BUTTON_LABEL,
	getThemeSurfacePalette,
	isLightTheme,
	paintRawThemeSurfaceRow,
	paintThemeSurfaceRow,
	renderCloseButton,
	themeBgRgb,
	themeFgRgb,
	type HitBox,
	type RgbTuple,
	type ThemeSurfacePalette,
} from "./ansi.ts";
import { getGlobalSlot } from "./global-slot.ts";
import { hasBlockingModalOverlay } from "./modal-card.ts";
import { claimHover, hookMethod } from "./runtime-hooks.ts";

export interface AnchoredPopupRect {
	readonly col: number;
	readonly row: number;
	readonly width: number;
	readonly height: number;
}

export interface AnchoredTriggerBounds {
	readonly xStart: number;
	readonly xEnd: number;
	readonly y: number;
}

export interface ClampAnchoredPopupParams {
	readonly anchorCol: number;
	readonly rowAbove: number;
	readonly rowBelow?: number;
	readonly width: number;
	readonly height: number;
	readonly termCols: number;
	readonly termRows: number;
	readonly preferBelow?: boolean;
	readonly minCol?: number;
	readonly rightMargin?: number;
	readonly minRow?: number;
}

export interface AnchoredHoverBridgeParams {
	readonly screenX: number;
	readonly screenY: number;
	readonly popupRect: AnchoredPopupRect;
	readonly enteredPopup: boolean;
	readonly triggerBounds?: AnchoredTriggerBounds;
	readonly includeTriggerRow?: boolean;
}

export interface HoverPopupShowOptions {
	readonly key?: string;
	readonly allowOverBlockingModal?: boolean;
	readonly remountOnShow?: boolean;
	readonly triggerBounds?: AnchoredTriggerBounds;
	readonly includeTriggerRowInBridge?: boolean;
	readonly dismissOnPrimaryScroll?: boolean;
	readonly dismissOnOutsidePointer?: boolean;
	readonly dismissOnWheel?: boolean;
	readonly fromRender?: boolean;
}

export interface PopupMarkdownOptions {
	readonly quoteRail?: boolean;
	readonly stripYamlFrontmatter?: boolean;
}

export interface FramedHoverPopupRow {
	readonly text: string;
	readonly muted?: boolean;
	readonly markdown?: boolean;
	readonly ellipsis?: string;
}

export interface FramedHoverPopupAction {
	readonly id: string;
	readonly label: string;
	readonly tone?: "default" | "accent" | "danger";
	readonly hoverStyle?: "bold" | "badge";
	readonly onClick: () => void;
}

export interface FramedHoverPopupSpec {
	readonly title?: string;
	readonly topRightMeta?: string;
	readonly showCloseButton?: boolean;
	readonly borderTone?: "subtle" | "accent";
	readonly thumbnailLines?: readonly string[];
	readonly rows: readonly FramedHoverPopupRow[];
	readonly maxVisibleContentRows?: number;
	readonly formatScrollStatus?: (scrollOffset: number, remainingBelow: number) => string;
	readonly actions?: readonly FramedHoverPopupAction[];
	readonly dismissOnBodyClick?: boolean;
	readonly interactive?: boolean;
}

export interface FramedHoverPopupComponent extends Component {
	render(width: number): string[];
	reset(): void;
}

interface HoverPopupControllerConfig {
	readonly id: string;
	readonly onDismiss?: () => void;
	readonly onBeforeHide?: () => void;
}

interface FramedHoverPopupOptions {
	readonly getTheme: () => Theme;
	readonly buildSpec: (textWidth: number) => FramedHoverPopupSpec | undefined;
	readonly onDismiss?: () => void;
	readonly onHoverChange?: (hovered: boolean) => void;
	readonly requestRender?: () => void;
}

interface ActiveOverlayState {
	readonly tui: TUI;
	readonly renderer: object;
	readonly component: Component;
	readonly rect: AnchoredPopupRect;
	readonly opts: HoverPopupShowOptions;
	triggerBounds?: AnchoredTriggerBounds;
	enteredPopup: boolean;
}

interface FramedDrawContext {
	readonly theme: Theme;
	readonly palette: ThemeSurfacePalette;
	readonly borderRgb: RgbTuple;
	readonly titleRgb: RgbTuple;
	readonly safeWidth: number;
	readonly textWidth: number;
}

const TRANSIENT_HOVER_DISMISSERS_KEY = Symbol.for("conarti.pi-ui.transient-hover-dismissers.v1");
const HOVER_CONTROLLERS_KEY = Symbol.for("conarti.pi-ui.hover-popup-controllers.v1");
const CLOSE_HIT_ID = "__hover_popup_close__";
const LEADING_YAML_FRONTMATTER_RE = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n+|$)/;
const TABLE_DELIMITER_LINE_RE =
	/^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)+\|?[ \t]*$/m;
const BLOCK_MD_SYNTAX_RE =
	/(?:^|\n)[ \t]{0,3}(?:#{1,6}\s+|(?:```|~~~)|[-*+]\s+\S|\d+\.\s+\S|>\s*\S|(?:---+|_{3,}|\*{3,})[ \t]*(?:\n|$))/;
const INLINE_MD_SYNTAX_RE =
	/`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|~~[^~\n]+~~|\[[^\]\n]+\]\([^)\n]+\)|(?:^|[\s(])\*[^\s*][^*\n]*\*(?=[\s).,!?:;]|$)/;

const markdownCache: Array<{ readonly key: string; readonly lines: readonly string[] }> = [];
const MAX_MARKDOWN_CACHE_ENTRIES = 8;

const getTransientHoverDismissers = (): Map<string, () => void> =>
	getGlobalSlot(TRANSIENT_HOVER_DISMISSERS_KEY, () => new Map());

const getRegisteredControllers = (): Map<string, ManagedHoverPopupController> =>
	getGlobalSlot(HOVER_CONTROLLERS_KEY, () => new Map());

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

const isPointInRect = (x: number, y: number, r: AnchoredPopupRect): boolean =>
	x >= r.col && x < r.col + r.width && y >= r.row && y < r.row + r.height;

/**
 * Разворачивает Proxy-ссылку `InteractiveMode` до фактического рендерера без импорта `host-runtime.ts`.
 */
function unwrapRenderer(tui: TUI): object {
	const valueOfFn = Reflect.get(tui, "valueOf");
	if (typeof valueOfFn === "function") {
		const unwrapped: unknown = Reflect.apply(valueOfFn, tui, []);
		if (isRecord(unwrapped)) return unwrapped;
	}
	return tui;
}

function entryComponentOf(item: unknown): unknown {
	const entry: unknown = isRecord(item) ? Reflect.get(item, "entry") : undefined;
	return isRecord(entry) ? Reflect.get(entry, "component") : undefined;
}

function pruneComponentFromRenderedOverlays(renderer: object | undefined, component: Component | undefined): void {
	const layouts: unknown = renderer && component ? Reflect.get(renderer, "renderedOverlayLayouts") : undefined;
	if (!renderer || !Array.isArray(layouts)) return;
	Reflect.set(renderer, "renderedOverlayLayouts", layouts.filter((item) => entryComponentOf(item) !== component));
}

function findRenderedOverlayRect(renderer: object, component: Component): AnchoredPopupRect | undefined {
	const layouts: unknown = Reflect.get(renderer, "renderedOverlayLayouts");
	if (!Array.isArray(layouts)) return undefined;
	for (const item of layouts) {
		if (!isRecord(item) || entryComponentOf(item) !== component) continue;
		const { col, row, width, height } = item;
		if (typeof col === "number" && typeof row === "number" && typeof width === "number" && typeof height === "number") {
			return { col, row, width, height };
		}
	}
	return undefined;
}

function safeHideHandle(handle: OverlayHandle | undefined): void {
	if (!handle) return;
	try {
		handle.hide();
	} catch {
		/* Хост мог уже закрыть оверлей при смене режима */
	}
}

/**
 * Ограничивает прямоугольник якоренного `Hover Popup` границами терминала,
 * переворачивая его выше или ниже якоря при нехватке места.
 */
export function clampAnchoredPopupRect(p: ClampAnchoredPopupParams): AnchoredPopupRect {
	const minCol = p.minCol ?? 1;
	const minRow = p.minRow ?? 0;
	const col = Math.max(minCol, Math.min(p.anchorCol, Math.max(minCol, p.termCols - p.width - (p.rightMargin ?? 1))));
	const aboveRow = p.rowAbove - p.height;
	let row = aboveRow;
	if (p.preferBelow && p.rowBelow !== undefined) {
		row =
			p.rowBelow + p.height <= p.termRows
				? p.rowBelow
				: aboveRow >= minRow
					? aboveRow
					: Math.max(minRow, Math.min(p.rowBelow, p.termRows - p.height));
	} else if (row < minRow && p.rowBelow !== undefined && p.rowBelow + p.height <= p.termRows) {
		row = p.rowBelow;
	}
	return { col, row: Math.max(minRow, Math.min(row, Math.max(minRow, p.termRows - p.height))), width: p.width, height: p.height };
}

/**
 * Проверяет попадание указателя внутрь `Hover Popup` или в вертикальный коридор
 * между триггером и попапом до первого входа курсора внутрь карточки.
 */
export function isPointInAnchoredHoverBridge(params: AnchoredHoverBridgeParams): boolean {
	const { screenX, screenY, popupRect, enteredPopup, triggerBounds, includeTriggerRow = false } = params;
	if (isPointInRect(screenX, screenY, popupRect)) return true;
	if (enteredPopup || !triggerBounds) return false;
	const { col, row, width, height } = popupRect;
	if (screenX < Math.min(triggerBounds.xStart, col) - 1 || screenX > Math.max(triggerBounds.xEnd, col + width)) {
		return false;
	}
	const popupBottom = row + height - 1;
	if (includeTriggerRow) {
		return screenY >= Math.min(triggerBounds.y, row) && screenY <= Math.max(triggerBounds.y, popupBottom);
	}
	if (popupBottom < triggerBounds.y) return screenY > popupBottom && screenY < triggerBounds.y;
	return row > triggerBounds.y && screenY > triggerBounds.y && screenY < row;
}

/**
 * Регистрирует колбэк закрытия транзиентного неблокирующего `Hover Popup`,
 * чтобы переключение режима TUI (`fullscreen` <-> `regular`) и внешний скролл не оставляли висящих попапов.
 */
export function registerTransientHoverDismisser(id: string, dismiss: () => void): () => void {
	const map = getTransientHoverDismissers();
	map.set(id, dismiss);
	return () => {
		if (map.get(id) === dismiss) map.delete(id);
	};
}

export function dismissTransientHoverPopups(): void {
	for (const dismiss of [...getTransientHoverDismissers().values()]) {
		try {
			dismiss();
		} catch {
			/* Ошибки закрытия одиночного попапа не должны прерывать очистку остальных */
		}
	}
}

class ManagedHoverPopupController {
	state: ActiveOverlayState | undefined;
	openedSeq = 0;
	private handle: OverlayHandle | undefined;
	private overlayOptions: OverlayOptions | undefined;
	private hiding = false;
	private readonly unregisterTransient: () => void;

	constructor(private readonly config: HoverPopupControllerConfig) {
		installGlobalHoverPopupDismissHooks();
		getRegisteredControllers().set(config.id, this);
		this.unregisterTransient = registerTransientHoverDismisser(config.id, () => this.hideInternal(undefined, true));
	}

	get isShowing(): boolean {
		const s = this.state;
		return Boolean(s && this.handle && (s.opts.allowOverBlockingModal || !hasBlockingModalOverlay(s.tui)));
	}

	get activeKey(): string | undefined {
		return this.state?.opts.key;
	}

	get activeTui(): TUI | undefined {
		return this.state?.tui;
	}

	hideInternal(
		opts?: { readonly fromRender?: boolean; readonly requestRender?: boolean },
		notifyDismiss = false,
	): void {
		if (this.hiding) return;
		if (!this.state && !this.handle) {
			if (notifyDismiss) this.config.onDismiss?.();
			return;
		}
		this.hiding = true;
		const prevState = this.state;
		const prevHandle = this.handle;
		try {
			this.config.onBeforeHide?.();
		} finally {
			this.state = undefined;
			this.handle = undefined;
		}
		safeHideHandle(prevHandle);
		/* Синхронно очищаем renderedOverlayLayouts, чтобы следующий клик не попал в скрытый попап */
		pruneComponentFromRenderedOverlays(prevState?.renderer, prevState?.component);
		this.hiding = false;
		if (notifyDismiss) this.config.onDismiss?.();
		if (opts?.requestRender && !opts.fromRender) prevState?.tui.requestRender();
	}

	show(
		tui: TUI | undefined,
		component: Component,
		rect: AnchoredPopupRect,
		opts: HoverPopupShowOptions = {},
	): boolean {
		const fromRender = Boolean(opts.fromRender);
		if (!tui || (!opts.allowOverBlockingModal && hasBlockingModalOverlay(tui))) {
			this.hideInternal({ fromRender });
			return false;
		}
		const nextRenderer = unwrapRenderer(tui);
		if (this.state && this.state.renderer !== nextRenderer) this.hideInternal({ fromRender });
		const prev = this.state;
		const remount = Boolean(opts.remountOnShow || (prev && prev.component !== component));
		this.state = {
			tui,
			renderer: nextRenderer,
			component,
			rect,
			opts,
			triggerBounds: opts.triggerBounds,
			enteredPopup: Boolean(prev && prev.opts.key === opts.key && prev.enteredPopup),
		};
		this.openedSeq += 1;
		const overlayOpts = (this.overlayOptions ??= { nonCapturing: true, visible: () => this.isShowing });
		Object.assign(overlayOpts, { width: rect.width, col: rect.col, row: rect.row });
		if (this.handle && remount) {
			safeHideHandle(this.handle);
			this.handle = undefined;
		}
		if (!this.handle) this.handle = tui.showOverlay(component, overlayOpts);
		else if (!fromRender) tui.requestRender();
		return true;
	}

	hide(opts?: { readonly fromRender?: boolean; readonly requestRender?: boolean }): void {
		this.hideInternal(opts, false);
	}

	markTrigger(nextBounds?: AnchoredTriggerBounds): void {
		this.openedSeq += 1;
		if (!this.state) return;
		if (nextBounds) this.state.triggerBounds = nextBounds;
		this.state.enteredPopup = false;
	}

	markEnteredPopup(entered: boolean): void {
		if (this.state) this.state.enteredPopup = entered;
	}

	containsScreenPoint(screenX: number, screenY: number): boolean {
		const bounds = this.isShowing ? (this.handle?.getBounds?.() ?? this.state?.rect) : undefined;
		return Boolean(bounds && isPointInRect(screenX, screenY, bounds));
	}

	isPointerInHoverBridge(screenX: number, screenY: number): boolean {
		const s = this.isShowing ? this.state : undefined;
		if (!s) return false;
		return isPointInAnchoredHoverBridge({
			screenX,
			screenY,
			popupRect: s.rect,
			enteredPopup: s.enteredPopup,
			triggerBounds: s.triggerBounds,
			includeTriggerRow: Boolean(s.opts.includeTriggerRowInBridge),
		});
	}

	dispose(): void {
		this.unregisterTransient();
		const registry = getRegisteredControllers();
		if (registry.get(this.config.id) === this) registry.delete(this.config.id);
		this.hideInternal();
	}
}

function collectOutsidePointerSnapshots(renderer: object, x: number, y: number) {
	const snapshots = [];
	for (const ctrl of getRegisteredControllers().values()) {
		const s = ctrl.state;
		if (!s || !s.opts.dismissOnOutsidePointer || !ctrl.isShowing || s.renderer !== renderer) continue;
		const rect = findRenderedOverlayRect(renderer, s.component) ?? s.rect;
		const inside = isPointInRect(x, y, rect);
		if (inside) s.enteredPopup = true;
		snapshots.push({ ctrl, component: s.component, rect, inside, openedBefore: ctrl.openedSeq });
	}
	return snapshots;
}

function dismissStalePointerSnapshots(
	self: TuiAltScreen,
	x: number,
	y: number,
	isMove: boolean,
	snapshots: ReturnType<typeof collectOutsidePointerSnapshots>,
): void {
	let dismissedAny = false;
	for (const snap of snapshots) {
		const s = snap.ctrl.state;
		if (snap.inside || !s || snap.ctrl.openedSeq !== snap.openedBefore || s.component !== snap.component) continue;
		const inCorridor =
			isMove &&
			isPointInAnchoredHoverBridge({
				screenX: x,
				screenY: y,
				popupRect: snap.rect,
				enteredPopup: s.enteredPopup,
				triggerBounds: s.triggerBounds,
				includeTriggerRow: Boolean(s.opts.includeTriggerRowInBridge),
			});
		if (!inCorridor) {
			snap.ctrl.hideInternal(undefined, true);
			dismissedAny = true;
		}
	}
	if (dismissedAny) self.requestRender?.();
}

function dismissControllersMatching(predicate: (ctrl: ManagedHoverPopupController) => boolean): boolean {
	let dismissed = false;
	for (const ctrl of [...getRegisteredControllers().values()]) {
		if (!ctrl.isShowing || !predicate(ctrl)) continue;
		const targetTui = ctrl.activeTui;
		ctrl.hideInternal(undefined, true);
		targetTui?.requestRender();
		dismissed = true;
	}
	return dismissed;
}

function installGlobalHoverPopupDismissHooks(): void {
	if (ScrollView.prototype) {
		for (const methodName of ["scrollTo", "scrollBy", "scrollToStart", "scrollToEnd"] as const) {
			hookMethod(ScrollView.prototype, methodName, `hoverPopup.primaryScrollDismiss.${methodName}`, (self, args, original) => {
				const sv = self instanceof ScrollView ? self : undefined;
				const prevTop = sv?.scrollTop;
				const result = original.apply(self, args);
				if (sv && sv.primary && sv.scrollTop !== prevTop) {
					dismissControllersMatching((c) => Boolean(c.state?.opts.dismissOnPrimaryScroll));
				}
				return result;
			});
		}
	}
	if (!TuiAltScreen.prototype) return;

	hookMethod(TuiAltScreen.prototype, "parseWheelEvent", "hoverPopup.wheelDismiss", (self, args, original) => {
		const parsed = original.apply(self, args);
		if (parsed && self instanceof TuiAltScreen && dismissControllersMatching((c) => Boolean(c.state?.opts.dismissOnWheel && c.state.renderer === self))) {
			self.requestRender?.();
		}
		return parsed;
	});

	hookMethod(TuiAltScreen.prototype, "handleMouseEvent", "hoverPopup.outsidePointerDismiss", (self, args, original) => {
		if (!(self instanceof TuiAltScreen) || !isRecord(args[0])) return original.apply(self, args);
		const { button, x, y, release } = args[0];
		if (typeof button !== "number" || typeof x !== "number" || typeof y !== "number") return original.apply(self, args);
		const isMove = !release && (button & 35) === 35;
		const isRelease = Boolean(release) && (button & 32) === 0;
		if (!isMove && !isRelease) return original.apply(self, args);
		const snapshots = collectOutsidePointerSnapshots(self, x, y);
		const result = original.apply(self, args);
		if (snapshots.length > 0) dismissStalePointerSnapshots(self, x, y, isMove, snapshots);
		return result;
	});
}

/**
 * Создаёт единый контроллер жизненного цикла `nonCapturing` `Hover Popup` оверлея.
 */
export function createHoverPopupController(config: HoverPopupControllerConfig): ManagedHoverPopupController {
	return new ManagedHoverPopupController(config);
}

/**
 * Упрощённый контроллер для кликабельных транскрипт-попапов (`Skill Chip`, ссылки/пути).
 */
export function createClickedHoverPopup<
	T extends Component & { computeDimensions(termCols: number, termRows: number): { width: number; height: number } },
>(
	id: string,
	createPopup: (dismiss: () => void) => T,
	anchorOffset: { readonly x: number; readonly y: number },
) {
	let popup: T | undefined;
	const controller = createHoverPopupController({ id });
	const dismiss = () => controller.hide({ requestRender: true });
	return {
		isVisible: () => controller.isShowing,
		hide: () => controller.hide(),
		toggle(tui: TUI | undefined, key: string, x: number, y: number, prepare: (component: T) => void): void {
			if (!tui || hasBlockingModalOverlay(tui) || (controller.isShowing && controller.activeKey === key)) {
				dismiss();
				return;
			}
			popup ??= createPopup(dismiss);
			prepare(popup);
			const cols = Math.max(24, tui.terminal?.columns ?? 80);
			const rows = Math.max(8, tui.terminal?.rows ?? 30);
			const { width, height } = popup.computeDimensions(cols, rows);
			const rect = clampAnchoredPopupRect({
				anchorCol: x - anchorOffset.x,
				rowAbove: y,
				rowBelow: y + anchorOffset.y,
				width,
				height,
				termCols: cols,
				termRows: rows,
				preferBelow: true,
				minCol: 2,
				rightMargin: 2,
				minRow: 1,
			});
			controller.show(tui, popup, rect, {
				key,
				triggerBounds: { xStart: x - 4, xEnd: x + 12, y },
				includeTriggerRowInBridge: true,
				dismissOnPrimaryScroll: true,
				dismissOnOutsidePointer: true,
			});
		},
	};
}

/**
 * Определяет, содержит ли текст разметку Markdown (таблицы GFM, заголовки, списки, цитаты, код, ссылки).
 */
export function hasMarkdownFormatting(text: string): boolean {
	if (!text) return false;
	const norm = text.replace(/\r\n?/g, "\n");
	return TABLE_DELIMITER_LINE_RE.test(norm) || BLOCK_MD_SYNTAX_RE.test(norm) || INLINE_MD_SYNTAX_RE.test(norm);
}

/**
 * Измеряет естественную видимую ширину строки после `Markdown.render()`, отбрасывая хвостовые пробелы.
 */
export function measurePopupLineNaturalWidth(line: string): number {
	return visibleWidth(stripTerminalSequences(line).replace(/ +$/u, ""));
}

function buildBoundMarkdownTheme(theme: Theme): MarkdownTheme {
	const fg = (token: Parameters<Theme["fg"]>[0]) => (s: string) => theme.fg(token, s);
	return {
		heading: fg("mdHeading"),
		link: fg("mdLink"),
		linkUrl: fg("mdLinkUrl"),
		code: fg("mdCode"),
		codeBlock: fg("mdCodeBlock"),
		codeBlockBorder: fg("mdCodeBlockBorder"),
		quote: fg("mdQuote"),
		quoteBorder: fg("mdQuoteBorder"),
		hr: fg("mdHr"),
		listBullet: fg("mdListBullet"),
		bold: (s) => theme.bold(s),
		italic: (s) => theme.italic(s),
		underline: (s) => theme.underline(s),
		strikethrough: (s) => theme.strikethrough(s),
		highlightCode: getMarkdownTheme().highlightCode,
	};
}

function formatRenderedMarkdownLines(raw: readonly string[], theme: Theme, quoteRail: boolean): string[] {
	const railBlank = quoteRail ? theme.fg("mdQuoteBorder", "│") : " ";
	if (raw.length === 0) return [railBlank];
	let endIdx = raw.length;
	while (endIdx > 1 && stripTerminalSequences(raw[endIdx - 1] ?? "").trim() === "") endIdx -= 1;
	const railPrefix = quoteRail ? `${railBlank} ` : "";
	return raw.slice(0, endIdx).map((line) =>
		stripTerminalSequences(line).trim().length === 0 ? railBlank : quoteRail ? `${railPrefix}${line}` : line,
	);
}

/**
 * Рендерит Markdown для карточек `Hover Popup` (`Prompt Chip`, `Skill Chip`) с кешированием.
 */
export function renderPopupMarkdownLines(
	sourceText: string,
	width: number,
	theme: Theme,
	options?: PopupMarkdownOptions,
): string[] {
	const safeWidth = Math.max(8, Math.floor(width));
	const quoteRail = Boolean(options?.quoteRail);
	const innerWidth = quoteRail ? Math.max(4, safeWidth - 2) : safeWidth;
	const stripped = options?.stripYamlFrontmatter
		? sourceText.replace(LEADING_YAML_FRONTMATTER_RE, "")
		: sourceText;
	const normalized = stripped.replace(/\r\n?/g, "\n").replace(/\t/g, "  ");
	if (normalized.trim().length === 0) return [quoteRail ? theme.fg("mdQuoteBorder", "│") : " "];

	const cacheKey = `${isLightTheme(theme) ? "L" : "D"}:${quoteRail ? 1 : 0}:${innerWidth}:${theme.fg("mdHeading", "H")}${theme.fg("text", "T")}:${normalized}`;
	const hit = markdownCache.find((entry) => entry.key === cacheKey);
	if (hit) return [...hit.lines];

	const md = new Markdown(normalized, 0, 0, buildBoundMarkdownTheme(theme), { color: (s) => theme.fg("text", s) });
	const out = formatRenderedMarkdownLines(md.render(innerWidth), theme, quoteRail);
	if (markdownCache.length >= MAX_MARKDOWN_CACHE_ENTRIES) markdownCache.shift();
	markdownCache.push({ key: cacheKey, lines: out });
	return [...out];
}

function paintPopupMarkdownCell(content: string, baseFgRgb: RgbTuple, theme: Theme): string {
	const fgPrefix = themeFgRgb(theme, baseFgRgb, "").replace(/\x1b\[39m$/, "");
	return `${fgPrefix}${content.replace(/\x1b\[0m/g, `\x1b[0m${fgPrefix}`).replace(/\x1b\[39m/g, fgPrefix)}\x1b[39m`;
}

function sliceFramedBodyRows(spec: FramedHoverPopupSpec, currentOffset: number) {
	const limit = spec.maxVisibleContentRows;
	if (limit !== undefined && spec.rows.length > limit) {
		const maxScroll = Math.max(0, spec.rows.length - limit);
		const scrollOffset = Math.max(0, Math.min(currentOffset, maxScroll));
		const slice = spec.rows.slice(scrollOffset, scrollOffset + limit);
		const remaining = Math.max(0, spec.rows.length - (scrollOffset + slice.length));
		return {
			rows: spec.formatScrollStatus
				? [...slice, { text: spec.formatScrollStatus(scrollOffset, remaining), muted: true }]
				: [...slice],
			scrollOffset,
			maxScroll,
		};
	}
	return { rows: spec.rows.length > 0 ? spec.rows : [{ text: " " }], scrollOffset: 0, maxScroll: 0 };
}

class FramedHoverPopupCard implements FramedHoverPopupComponent {
	private scrollOffset = 0;
	private maxScroll = 0;
	private hoveredId: string | null = null;
	private hits: HitBox[] = [];
	private lastDismissOnBodyClick = false;
	private lastInteractive = true;
	private readonly hoverOwner = {};

	constructor(private readonly options: FramedHoverPopupOptions) {}

	reset(): void {
		this.scrollOffset = 0;
		this.maxScroll = 0;
		this.hoveredId = null;
	}

	invalidate(): void {}

	private handleMove(hit: HitBox | undefined): TuiMouseEventResult {
		this.options.onHoverChange?.(true);
		claimHover(this.hoverOwner, () => {
			const hadHover = this.hoveredId !== null;
			this.hoveredId = null;
			this.options.onHoverChange?.(false);
			if (hadHover) this.options.requestRender?.();
		});
		const nextHover = hit?.id ?? null;
		const changed = nextHover !== this.hoveredId;
		this.hoveredId = nextHover;
		return { handled: true, render: changed };
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (!this.lastInteractive) return undefined;
		if (event.type === "wheel" && event.wheelDelta) {
			/* overscroll = "contain": колесо внутри попапа прокручивает карточку, не утекая в фон */
			const next = Math.max(0, Math.min(this.maxScroll, this.scrollOffset + event.wheelDelta));
			const changed = next !== this.scrollOffset;
			this.scrollOffset = next;
			return { handled: true, render: changed };
		}
		const hit = this.hits.find((item) => item.y === event.y && event.x >= item.xStart && event.x < item.xEnd);
		if (event.type === "move") return this.handleMove(hit);
		if (event.button !== "left") return undefined;
		if (event.type === "press") return hit || !this.lastDismissOnBodyClick ? { handled: true, render: false } : undefined;
		if (event.type !== "click") return undefined;
		if (hit) {
			hit.onClick();
			return { handled: true, render: true };
		}
		if (this.lastDismissOnBodyClick) {
			this.options.onDismiss?.();
			return { handled: true, render: true };
		}
		return { handled: true, render: false };
	}

	private renderTopBorder(frame: FramedDrawContext, spec: FramedHoverPopupSpec): string {
		const { theme, palette, borderRgb, titleRgb, safeWidth } = frame;
		const innerSpan = Math.max(2, safeWidth - 2);
		const edge = (s: string) => themeFgRgb(theme, borderRgb, s);
		const paint = (s: string) => paintThemeSurfaceRow(theme, s, safeWidth, palette.popupSurfaceBg);
		if (spec.title || spec.showCloseButton) {
			const closeStyled = spec.showCloseButton ? ` ${renderCloseButton(theme, this.hoveredId === CLOSE_HIT_ID)} ` : "";
			const closeW = visibleWidth(closeStyled);
			const titleText = spec.title ? truncateToWidth(` ${spec.title} `, Math.max(1, innerSpan - 1 - closeW), "…") : "";
			const titleW = visibleWidth(titleText);
			const dashCount = Math.max(0, innerSpan - 1 - titleW - closeW);
			if (spec.showCloseButton) {
				const xStart = Math.max(0, 2 + titleW + dashCount + 1);
				this.hits.push({ id: CLOSE_HIT_ID, xStart, xEnd: Math.min(safeWidth - 1, xStart + visibleWidth(CLOSE_BUTTON_LABEL)), y: 0, onClick: () => this.options.onDismiss?.() });
			}
			return paint(`${edge("╭─")}${titleText ? themeFgRgb(theme, titleRgb, titleText) : ""}${edge("─".repeat(dashCount))}${closeStyled}${edge("╮")}`);
		}
		const meta = spec.topRightMeta?.trim() ?? "";
		if (meta && innerSpan >= 6) {
			const clippedMeta = truncateToWidth(meta, Math.max(1, innerSpan - 3), "…");
			const metaW = visibleWidth(clippedMeta);
			if (metaW > 0 && metaW + 3 <= innerSpan) {
				return paint(`${edge(`╭${"─".repeat(Math.max(1, innerSpan - metaW - 3))}`)} ${themeFgRgb(theme, palette.codeMetaFg, clippedMeta)} ${edge("─╮")}`);
			}
		}
		return paint(edge(`╭${"─".repeat(innerSpan)}╮`));
	}

	private renderActions(frame: FramedDrawContext, actions: readonly FramedHoverPopupAction[], actionRowY: number): string {
		const { theme, palette, titleRgb, textWidth } = frame;
		let curX = 2;
		const segments = actions.map((action) => {
			const aw = visibleWidth(action.label);
			const isHovered = this.hoveredId === action.id;
			this.hits.push({ id: action.id, xStart: curX, xEnd: curX + aw, y: actionRowY, onClick: action.onClick });
			curX += aw + 2;
			const baseRgb =
				action.tone === "danger"
					? palette.danger
					: action.tone === "accent" || isHovered
						? titleRgb
						: palette.codeMetaFg;
			return action.hoverStyle === "badge"
				? isHovered
					? themeBgRgb(theme, palette.badgeHoverBg, themeFgRgb(theme, baseRgb, action.label))
					: themeFgRgb(theme, baseRgb, action.label)
				: themeFgRgb(theme, baseRgb, isHovered ? theme.bold(action.label) : action.label);
		});
		const joined = segments.join("  ");
		return `${joined}${" ".repeat(Math.max(0, textWidth - visibleWidth(joined)))}`;
	}

	render(width: number): string[] {
		this.hits = [];
		const safeWidth = Math.max(6, width);
		const textWidth = Math.max(1, safeWidth - 4);
		const spec = this.options.buildSpec(textWidth);
		if (!spec) return [];
		this.lastDismissOnBodyClick = Boolean(spec.dismissOnBodyClick);
		this.lastInteractive = spec.interactive !== false;
		const theme = this.options.getTheme();
		const palette = getThemeSurfacePalette(theme);
		const borderRgb = spec.borderTone === "accent" ? palette.border : palette.borderSubtle;
		const frame: FramedDrawContext = {
			theme,
			palette,
			borderRgb,
			titleRgb: palette.isLight ? palette.accent : palette.accentBright,
			safeWidth,
			textWidth,
		};
		const border = themeFgRgb(theme, borderRgb, "│");
		const paintLine = (inner: string) =>
			paintThemeSurfaceRow(theme, `${border} ${inner} ${border}`, safeWidth, palette.popupSurfaceBg);
		const sliced = sliceFramedBodyRows(spec, this.scrollOffset);
		this.scrollOffset = sliced.scrollOffset;
		this.maxScroll = sliced.maxScroll;
		const out: string[] = [this.renderTopBorder(frame, spec)];

		if (spec.thumbnailLines && spec.thumbnailLines.length > 0) {
			const pad = " ".repeat(textWidth);
			for (const thumbLine of spec.thumbnailLines) {
				out.push(
					thumbLine.includes("\x1b_G") || thumbLine.includes("\x1b]1337;File=")
						? paintRawThemeSurfaceRow(theme, `${border} ${thumbLine}${pad} ${border}`, palette.popupSurfaceBg)
						: paintLine(pad),
				);
			}
		}
		for (const row of sliced.rows) {
			const clipped = truncateToWidth(row.text, textWidth, row.ellipsis ?? "…");
			const content = `${clipped}${" ".repeat(Math.max(0, textWidth - visibleWidth(clipped)))}`;
			const styled = row.muted
				? themeFgRgb(theme, palette.codeMetaFg, content)
				: row.markdown
					? paintPopupMarkdownCell(content, palette.inputText, theme)
					: themeFgRgb(theme, palette.inputText, content);
			out.push(paintLine(styled));
		}
		if (spec.actions && spec.actions.length > 0) {
			out.push(paintLine(this.renderActions(frame, spec.actions, out.length)));
		}
		out.push(paintThemeSurfaceRow(theme, themeFgRgb(theme, borderRgb, `╰${"─".repeat(Math.max(2, safeWidth - 2))}╯`), safeWidth, palette.popupSurfaceBg));
		return out;
	}
}

export function formatPopupScrollStatus(
	scrollOffset: number,
	remainingBelow: number,
	labels: {
		readonly formatMore: (count: number) => string;
		readonly suffix?: string;
		readonly endLabel?: string;
	},
): string {
	const parts: string[] = [];
	if (scrollOffset > 0) parts.push(`↑ ${scrollOffset}`);
	if (remainingBelow > 0) parts.push(labels.formatMore(remainingBelow));
	if (labels.suffix) parts.push(labels.suffix);
	return parts.length > 0 ? parts.join(" · ") : (labels.endLabel ?? "");
}

/**
 * Создаёт декларативный компонент рамочной карточки `Hover Popup` с единой палитрой темы,
 * кнопкой закрытия `[×]`, миниатюрами, прокруткой (`overscroll = "contain"`), Markdown и кнопками действий.
 */
export function createFramedHoverPopupComponent(
	options: FramedHoverPopupOptions,
): FramedHoverPopupComponent {
	return new FramedHoverPopupCard(options);
}
