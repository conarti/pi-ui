import {
	isKeyRelease,
	matchesKey,
	ScrollView,
	TuiAltScreen,
	type Component,
	type OverlayHandle,
	type OverlayOptions,
	type TUI,
} from "@earendil-works/pi-tui";
import { getGlobalSlot } from "./global-slot.ts";
import {
	findRenderedOverlayRect,
	pruneComponentFromRenderedOverlays,
	unwrapHostTui,
} from "./host-tui-tree.ts";
import {
	createFramedHoverPopupComponent,
	formatPopupScrollStatus,
	measureFramedHoverPopupSize,
	type FramedHoverPopupAction,
	type FramedHoverPopupComponent,
	type FramedHoverPopupRow,
	type FramedHoverPopupSpec,
} from "./hover-popup-card.ts";
import {
	hasMarkdownFormatting,
	renderPopupMarkdownLines,
} from "./hover-popup-markdown.ts";
import { hasBlockingModalOverlay } from "./modal-card.ts";
import { hookMethod } from "./runtime-hooks.ts";

export {
	createFramedHoverPopupComponent,
	formatPopupScrollStatus,
	hasMarkdownFormatting,
	measureFramedHoverPopupSize,
	renderPopupMarkdownLines,
	type FramedHoverPopupAction,
	type FramedHoverPopupComponent,
	type FramedHoverPopupRow,
	type FramedHoverPopupSpec,
};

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

export type HoverPopupEscapeMode = "consume" | "passthrough" | "ignore";

export interface HoverPopupShowOptions {
	readonly key?: string;
	readonly allowOverBlockingModal?: boolean;
	readonly remountOnShow?: boolean;
	readonly triggerBounds?: AnchoredTriggerBounds;
	readonly includeTriggerRowInBridge?: boolean;
	readonly dismissOnPrimaryScroll?: boolean;
	readonly dismissOnOutsidePointer?: boolean;
	readonly dismissOnWheel?: boolean;
	readonly escapeMode?: HoverPopupEscapeMode;
	readonly fromRender?: boolean;
}

interface HoverPopupControllerConfig {
	readonly id: string;
	readonly onDismiss?: () => void;
	readonly onBeforeHide?: () => void;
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

const TRANSIENT_HOVER_DISMISSERS_KEY = Symbol.for("conarti.pi-ui.transient-hover-dismissers.v1");
const HOVER_CONTROLLERS_KEY = Symbol.for("conarti.pi-ui.hover-popup-controllers.v1");

const getTransientHoverDismissers = (): Map<string, () => void> =>
	getGlobalSlot(TRANSIENT_HOVER_DISMISSERS_KEY, () => new Map());

const getRegisteredControllers = (): Map<string, ManagedHoverPopupController> =>
	getGlobalSlot(HOVER_CONTROLLERS_KEY, () => new Map());

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

const isPointInRect = (x: number, y: number, r: AnchoredPopupRect): boolean =>
	x >= r.col && x < r.col + r.width && y >= r.row && y < r.row + r.height;

function safeHideHandle(handle: OverlayHandle | undefined): void {
	if (!handle) return;
	try {
		handle.hide();
	} catch {
		/* Хост мог уже закрыть оверлей при смене режима */
	}
}

function resolveAnchoredRow(params: ClampAnchoredPopupParams, minRow: number): number {
	const aboveRow = params.rowAbove - params.height;
	if (params.preferBelow && params.rowBelow !== undefined) {
		if (params.rowBelow + params.height <= params.termRows) return params.rowBelow;
		if (aboveRow >= minRow) return aboveRow;
		return Math.max(minRow, Math.min(params.rowBelow, params.termRows - params.height));
	}
	if (
		aboveRow < minRow &&
		params.rowBelow !== undefined &&
		params.rowBelow + params.height <= params.termRows
	) {
		return params.rowBelow;
	}
	return aboveRow;
}

/**
 * Ограничивает прямоугольник якоренного `Hover Popup` границами терминала,
 * переворачивая его выше или ниже якоря при нехватке места.
 */
export function clampAnchoredPopupRect(params: ClampAnchoredPopupParams): AnchoredPopupRect {
	const minCol = params.minCol ?? 1;
	const minRow = params.minRow ?? 0;
	const maxCol = Math.max(minCol, params.termCols - params.width - (params.rightMargin ?? 1));
	const col = Math.max(minCol, Math.min(params.anchorCol, maxCol));
	const rawRow = resolveAnchoredRow(params, minRow);
	const row = Math.max(minRow, Math.min(rawRow, Math.max(minRow, params.termRows - params.height)));
	return { col, row, width: params.width, height: params.height };
}

/**
 * Проверяет попадание указателя внутрь `Hover Popup` или в вертикальный коридор
 * между триггером и попапом до первого входа курсора внутрь карточки.
 */
export function isPointInAnchoredHoverBridge(params: AnchoredHoverBridgeParams): boolean {
	const {
		screenX,
		screenY,
		popupRect,
		enteredPopup,
		triggerBounds,
		includeTriggerRow = false,
	} = params;
	if (isPointInRect(screenX, screenY, popupRect)) return true;
	if (enteredPopup || !triggerBounds) return false;
	const { col, row, width, height } = popupRect;
	const minBridgeX = Math.min(triggerBounds.xStart, col) - 1;
	const maxBridgeX = Math.max(triggerBounds.xEnd, col + width);
	if (screenX < minBridgeX || screenX > maxBridgeX) return false;
	const popupBottom = row + height - 1;
	if (includeTriggerRow) {
		const minY = Math.min(triggerBounds.y, row);
		const maxY = Math.max(triggerBounds.y, popupBottom);
		return screenY >= minY && screenY <= maxY;
	}
	if (popupBottom < triggerBounds.y) {
		return screenY > popupBottom && screenY < triggerBounds.y;
	}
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

/**
 * Единый обработчик клавиши `Escape` для всех транзиентных `Hover Popup` оверлеев.
 */
export function dismissTransientHoverPopupsOnEscape(data: string): { consume: true } | undefined {
	if (isKeyRelease(data) || (data !== "\x1b" && !matchesKey(data, "escape"))) {
		return undefined;
	}
	let dismissed = false;
	let consume = false;
	const tuisToRender = new Set<TUI>();
	for (const ctrl of [...getRegisteredControllers().values()]) {
		const s = ctrl.state;
		if (!s || !ctrl.isShowing) continue;
		const mode = s.opts.escapeMode ?? "consume";
		if (mode === "ignore" || hasBlockingModalOverlay(s.tui)) continue;
		tuisToRender.add(s.tui);
		ctrl.hideInternal({ requestRender: false }, true);
		dismissed = true;
		if (mode === "consume") consume = true;
	}
	if (dismissed) {
		for (const tui of tuisToRender) tui.requestRender();
	}
	return consume ? { consume: true } : undefined;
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
		this.unregisterTransient = registerTransientHoverDismisser(config.id, () => {
			this.hideInternal(undefined, true);
		});
	}

	get isShowing(): boolean {
		const s = this.state;
		if (!s || !this.handle) return false;
		return Boolean(s.opts.allowOverBlockingModal || !hasBlockingModalOverlay(s.tui));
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
		const nextRenderer = unwrapHostTui(tui);
		if (this.state && this.state.renderer !== nextRenderer) {
			this.hideInternal({ fromRender });
		}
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
		const overlayOpts = (this.overlayOptions ??= {
			nonCapturing: true,
			visible: () => this.isShowing,
		});
		Object.assign(overlayOpts, { width: rect.width, col: rect.col, row: rect.row });
		if (this.handle && remount) {
			safeHideHandle(this.handle);
			this.handle = undefined;
		}
		if (!this.handle) {
			this.handle = tui.showOverlay(component, overlayOpts);
		} else if (!fromRender) {
			tui.requestRender();
		}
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
		if (!s || !s.opts.dismissOnOutsidePointer || !ctrl.isShowing || s.renderer !== renderer) {
			continue;
		}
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
		if (
			snap.inside ||
			!s ||
			snap.ctrl.openedSeq !== snap.openedBefore ||
			s.component !== snap.component
		) {
			continue;
		}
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

function dismissControllersMatching(
	predicate: (ctrl: ManagedHoverPopupController) => boolean,
): boolean {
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
			hookMethod(
				ScrollView.prototype,
				methodName,
				`hoverPopup.primaryScrollDismiss.${methodName}`,
				(self, args, original) => {
					const sv = self instanceof ScrollView ? self : undefined;
					const prevTop = sv?.scrollTop;
					const result = original.apply(self, args);
					if (sv && sv.primary && sv.scrollTop !== prevTop) {
						dismissControllersMatching((c) => Boolean(c.state?.opts.dismissOnPrimaryScroll));
					}
					return result;
				},
			);
		}
	}
	if (!TuiAltScreen.prototype) return;

	hookMethod(
		TuiAltScreen.prototype,
		"parseWheelEvent",
		"hoverPopup.wheelDismiss",
		(self, args, original) => {
			const parsed = original.apply(self, args);
			const shouldDismiss = (ctrl: ManagedHoverPopupController) =>
				Boolean(ctrl.state?.opts.dismissOnWheel && ctrl.state.renderer === self);
			if (parsed && self instanceof TuiAltScreen && dismissControllersMatching(shouldDismiss)) {
				self.requestRender?.();
			}
			return parsed;
		},
	);

	hookMethod(
		TuiAltScreen.prototype,
		"handleMouseEvent",
		"hoverPopup.outsidePointerDismiss",
		(self, args, original) => {
			if (!(self instanceof TuiAltScreen) || !isRecord(args[0])) return original.apply(self, args);
			const { button, x, y, release } = args[0];
			if (typeof button !== "number" || typeof x !== "number" || typeof y !== "number") {
				return original.apply(self, args);
			}
			const isMove = !release && (button & 35) === 35;
			const isRelease = Boolean(release) && (button & 32) === 0;
			if (!isMove && !isRelease) return original.apply(self, args);
			const snapshots = collectOutsidePointerSnapshots(self, x, y);
			const result = original.apply(self, args);
			if (snapshots.length > 0) dismissStalePointerSnapshots(self, x, y, isMove, snapshots);
			return result;
		},
	);
}

/**
 * Создаёт единый контроллер жизненного цикла `nonCapturing` `Hover Popup` оверлея.
 */
export function createHoverPopupController(
	config: HoverPopupControllerConfig,
): ManagedHoverPopupController {
	return new ManagedHoverPopupController(config);
}

/**
 * Упрощённый контроллер для кликабельных транскрипт-попапов (`Skill Chip`, ссылки/пути).
 */
export function createClickedHoverPopup<
	T extends Component & {
		computeDimensions(termCols: number, termRows: number): { width: number; height: number };
	},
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
		toggle(
			tui: TUI | undefined,
			key: string,
			x: number,
			y: number,
			prepare: (component: T) => void,
		): void {
			if (
				!tui ||
				hasBlockingModalOverlay(tui) ||
				(controller.isShowing && controller.activeKey === key)
			) {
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
