import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	truncateToWidth,
	visibleWidth,
	type Component,
	type OverlayHandle,
	type OverlayOptions,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import {
	blueBgRgb,
	fgRgb,
	getThemeSurfacePalette,
	isLightTheme,
	paintThemeSurfaceRow,
	themeFgRgb,
	type RgbTuple,
} from "../../shared/ansi.ts";
import { unwrapHostTui } from "../../shared/host-runtime.ts";
import { hasBlockingModalOverlay } from "../../shared/modal-card.ts";
import { claimHover } from "../../shared/runtime-hooks.ts";
import {
	computeSelectionPopupWidth,
	computeSelectionQuotePopupAnchor,
	getSelectionPopupLabels,
	QUOTE_SELECTION_POPUP_HEIGHT,
	type ActionZone,
	type SelectionPopupAction,
	type SelectionPopupAnchorContext,
} from "./selection-core.ts";

export { computeSelectionPopupWidth, type SelectionPopupAnchorContext };

function pruneComponentFromRenderedOverlays(renderer: object | undefined, popupRef: Component): void {
	if (!renderer) return;
	const layouts = Reflect.get(renderer, "renderedOverlayLayouts");
	if (!Array.isArray(layouts)) return;
	const filtered = layouts.filter((entry: unknown) => {
		if (!entry || typeof entry !== "object") return true;
		const inner = Reflect.get(entry, "entry");
		const comp = inner && typeof inner === "object" ? Reflect.get(inner, "component") : undefined;
		return comp !== popupRef;
	});
	Reflect.set(renderer, "renderedOverlayLayouts", filtered);
}

export class QuoteSelectionPopup implements Component {
	selectedTextSnapshot = "";
	copyOnSelectMode = false;
	copyOnlyMode = false;
	hoveredAction: SelectionPopupAction | null = null;
	private pressedAction: SelectionPopupAction | null = null;
	private triggeredInGesture = false;
	private zones: readonly ActionZone[] = [];
	onCopy?: (selectedText: string) => void;
	onActivate?: (selectedText: string) => void;
	onDismiss?: () => void;

	constructor(
		private readonly getTheme: () => Theme,
		private readonly requestRender: () => void,
	) {}

	invalidate(): void {}

	resetGesture(): void {
		this.hoveredAction = null;
		this.pressedAction = null;
		this.triggeredInGesture = false;
	}

	private hitAction(x: number, y: number): SelectionPopupAction | null {
		if (y !== 0) return null;
		for (const zone of this.zones) {
			if (x >= zone.xStart && x < zone.xEnd) return zone.action;
		}
		return null;
	}

	private triggerAction(action: SelectionPopupAction): void {
		if (action === "copy") {
			this.onCopy?.(this.selectedTextSnapshot);
		} else {
			this.onActivate?.(this.selectedTextSnapshot);
		}
	}

	private handleMove(event: TuiMouseEvent): TuiMouseEventResult {
		const nextAction = this.hitAction(event.x, event.y);
		claimHover(this, () => {
			if (this.hoveredAction !== null) {
				this.hoveredAction = null;
				this.requestRender();
			}
		});
		const changed = nextAction !== this.hoveredAction;
		this.hoveredAction = nextAction;
		return { handled: true, render: changed };
	}

	private handleRelease(event: TuiMouseEvent): TuiMouseEventResult {
		const inBounds =
			event.x >= 0 && event.x < event.width && event.y >= 0 && event.y < event.height;
		const wasPressed = this.pressedAction;
		this.pressedAction = null;
		if (wasPressed && inBounds && !this.triggeredInGesture) {
			this.triggeredInGesture = true;
			this.triggerAction(this.hitAction(event.x, event.y) ?? wasPressed);
			return { handled: true, render: true };
		}
		if (wasPressed && !inBounds) {
			this.onDismiss?.();
			return { handled: true, render: true };
		}
		return { handled: true, render: false };
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type === "move") return this.handleMove(event);
		if (event.button !== "left") return undefined;

		if (event.type === "press") {
			const hit = this.hitAction(event.x, event.y);
			this.pressedAction =
				hit ?? (this.copyOnlyMode ? "copy" : this.copyOnSelectMode ? "quote" : null);
			this.triggeredInGesture = false;
			return { handled: true, render: false };
		}
		if (event.type === "release") return this.handleRelease(event);
		if (event.type === "click") {
			const hit = this.hitAction(event.x, event.y) ?? this.pressedAction;
			this.pressedAction = null;
			if (hit && !this.triggeredInGesture) {
				this.triggeredInGesture = true;
				this.triggerAction(hit);
			}
			return { handled: true, render: true };
		}
		return undefined;
	}

	private paintButton(
		theme: Theme,
		palette: ReturnType<typeof getThemeSurfacePalette>,
		light: boolean,
		label: string,
		hovered: boolean,
	): string {
		if (hovered) {
			return blueBgRgb(
				theme,
				palette.selectedRowBg,
				themeFgRgb(theme, light ? palette.accent : palette.accentBright, label),
			);
		}
		return themeFgRgb(theme, light ? [15, 23, 42] : [226, 236, 248], label);
	}

	private renderCopyOnlyRow(
		theme: Theme,
		palette: ReturnType<typeof getThemeSurfacePalette>,
		light: boolean,
		safeWidth: number,
	): string[] {
		const { copyLabel, copiedWord } = getSelectionPopupLabels();
		const bg: RgbTuple = palette.popupSurfaceBg;
		if (this.copyOnSelectMode) {
			this.zones = [];
			const copiedOnly = ` ${themeFgRgb(theme, palette.success, copiedWord)} `;
			return [paintThemeSurfaceRow(theme, copiedOnly, safeWidth, bg)];
		}
		const copyW = visibleWidth(copyLabel);
		this.zones = [{ action: "copy", xStart: 1, xEnd: Math.min(safeWidth, 1 + copyW) }];
		const styled = this.paintButton(theme, palette, light, copyLabel, this.hoveredAction === "copy");
		return [paintThemeSurfaceRow(theme, ` ${styled} `, safeWidth, bg)];
	}

	private renderAutoCopiedQuoteRow(
		theme: Theme,
		palette: ReturnType<typeof getThemeSurfacePalette>,
		light: boolean,
		safeWidth: number,
	): string[] {
		const bg: RgbTuple = palette.popupSurfaceBg;
		const { quoteLabel, copiedWord, copiedPrefix } = getSelectionPopupLabels();
		const plain = ` ${copiedPrefix}${quoteLabel} `;
		if (safeWidth < visibleWidth(plain)) {
			this.zones = [{ action: "quote", xStart: 0, xEnd: safeWidth }];
			const clipped = truncateToWidth(plain.trim(), safeWidth, "…");
			const textFg: RgbTuple = light ? [15, 23, 42] : [226, 236, 248];
			return [paintThemeSurfaceRow(theme, fgRgb(textFg, clipped), safeWidth, bg)];
		}
		const prefixW = visibleWidth(copiedPrefix);
		const quoteW = visibleWidth(quoteLabel);
		this.zones = [{ action: "quote", xStart: 1 + prefixW, xEnd: 1 + prefixW + quoteW }];
		const styledCopied = `${themeFgRgb(theme, palette.success, copiedWord)}${theme.fg("dim", " · ")}`;
		const styledQuote = this.paintButton(
			theme,
			palette,
			light,
			quoteLabel,
			this.hoveredAction === "quote",
		);
		return [paintThemeSurfaceRow(theme, ` ${styledCopied}${styledQuote} `, safeWidth, bg)];
	}

	render(width: number): string[] {
		const theme = this.getTheme();
		const light = isLightTheme(theme);
		const palette = getThemeSurfacePalette(theme);
		const targetWidth = computeSelectionPopupWidth(this.copyOnSelectMode, this.copyOnlyMode);
		const safeWidth = Math.max(4, Math.min(targetWidth, width));
		const { copyLabel, quoteLabel } = getSelectionPopupLabels();

		if (this.copyOnlyMode) {
			return this.renderCopyOnlyRow(theme, palette, light, safeWidth);
		}
		if (this.copyOnSelectMode) {
			return this.renderAutoCopiedQuoteRow(theme, palette, light, safeWidth);
		}

		const bg: RgbTuple = palette.popupSurfaceBg;
		const plain = ` ${copyLabel}  ${quoteLabel} `;
		if (safeWidth < visibleWidth(plain)) {
			const clipped = truncateToWidth(plain.trim(), safeWidth, "…");
			const copyW = Math.min(safeWidth, visibleWidth(copyLabel));
			this.zones = [
				{ action: "copy", xStart: 0, xEnd: copyW },
				{ action: "quote", xStart: copyW, xEnd: safeWidth },
			];
			const textFg: RgbTuple = light ? [15, 23, 42] : [226, 236, 248];
			return [paintThemeSurfaceRow(theme, fgRgb(textFg, clipped), safeWidth, bg)];
		}

		const copyW = visibleWidth(copyLabel);
		const quoteW = visibleWidth(quoteLabel);
		const copyStart = 1;
		const quoteStart = copyStart + copyW + 2;
		this.zones = [
			{ action: "copy", xStart: copyStart, xEnd: copyStart + copyW },
			{ action: "quote", xStart: quoteStart, xEnd: quoteStart + quoteW },
		];
		const styledCopy = this.paintButton(theme, palette, light, copyLabel, this.hoveredAction === "copy");
		const styledQuote = this.paintButton(
			theme,
			palette,
			light,
			quoteLabel,
			this.hoveredAction === "quote",
		);
		return [paintThemeSurfaceRow(theme, ` ${styledCopy}  ${styledQuote} `, safeWidth, bg)];
	}
}

export class SelectionQuoteOverlayController {
	private popup: QuoteSelectionPopup | undefined;
	private handle: OverlayHandle | undefined;
	private options: OverlayOptions | undefined;
	private activeTui: TUI | undefined;
	private activeRenderer: object | undefined;
	private visible = false;
	private currentBounds: { col: number; row: number; width: number; height: number } | undefined;

	constructor(
		private readonly getTheme: () => Theme,
		private readonly onQuoteConfirmed: (selectedText: string, tui: TUI) => void,
		private readonly onCopyConfirmed?: (selectedText: string, tui: TUI) => void,
	) {}

	get isShowing(): boolean {
		return (
			this.visible &&
			Boolean(this.handle) &&
			Boolean(this.activeTui) &&
			(!hasBlockingModalOverlay(this.activeTui!) || Boolean(this.popup?.copyOnlyMode))
		);
	}

	get isCopyOnly(): boolean {
		return Boolean(this.popup?.copyOnlyMode);
	}

	get snapshottedText(): string {
		return this.isShowing ? (this.popup?.selectedTextSnapshot ?? "") : "";
	}

	containsScreenPoint(screenX: number, screenY: number): boolean {
		if (!this.isShowing) return false;
		const bounds = this.handle?.getBounds?.() ?? this.currentBounds;
		if (!bounds) return false;
		return (
			screenX >= bounds.col &&
			screenX < bounds.col + bounds.width &&
			screenY >= bounds.row &&
			screenY < bounds.row + bounds.height
		);
	}

	private ensurePopupInstance(): QuoteSelectionPopup {
		if (this.popup) return this.popup;
		const created = new QuoteSelectionPopup(this.getTheme, () => this.activeTui?.requestRender());
		created.onCopy = (text) => {
			const targetTui = this.activeTui;
			this.hide();
			if (targetTui && text) this.onCopyConfirmed?.(text, targetTui);
		};
		created.onActivate = (text) => {
			const targetTui = this.activeTui;
			this.hide();
			if (targetTui && text) this.onQuoteConfirmed(text, targetTui);
		};
		created.onDismiss = () => this.hide();
		this.popup = created;
		return created;
	}

	private remountPopupOverlay(
		tui: TUI,
		popup: QuoteSelectionPopup,
		bounds: { col: number; row: number; width: number },
	): void {
		if (!this.options) {
			this.options = {
				nonCapturing: true,
				width: bounds.width,
				col: bounds.col,
				row: bounds.row,
				visible: () =>
					this.visible &&
					Boolean(this.activeTui) &&
					(!hasBlockingModalOverlay(this.activeTui!) || Boolean(this.popup?.copyOnlyMode)),
			};
		} else {
			this.options.width = bounds.width;
			this.options.col = bounds.col;
			this.options.row = bounds.row;
		}

		/* Перемонтируем оверлей на вершину стека, чтобы [Copy] рендерился поверх недавно открытых модалок */
		if (this.handle) {
			try {
				this.handle.hide();
			} catch {
				/* Уже скрыто хостом */
			}
			this.handle = undefined;
		}
		this.handle = tui.showOverlay(popup, this.options);
	}

	private canShowPopup(
		tui: TUI | undefined,
		selectedText: string,
		copyOnly: boolean,
		copyOnSelectMode: boolean,
	): tui is TUI {
		if (!tui || !selectedText.trim()) return false;
		if (hasBlockingModalOverlay(tui) && !copyOnly) return false;
		return !(copyOnly && copyOnSelectMode);
	}

	show(
		tui: TUI | undefined,
		selectedText: string,
		anchorCtx: SelectionPopupAnchorContext,
	): void {
		const copyOnly = Boolean(anchorCtx.copyOnly);
		const copyOnSelectMode = Boolean(anchorCtx.copyOnSelect);
		if (!this.canShowPopup(tui, selectedText, copyOnly, copyOnSelectMode)) {
			this.hide();
			return;
		}

		const resolvedRenderer = unwrapHostTui(tui);
		if (this.activeRenderer && this.activeRenderer !== resolvedRenderer) {
			this.hide();
		}
		const popup = this.ensurePopupInstance();
		this.activeTui = tui;
		this.activeRenderer = resolvedRenderer;
		popup.resetGesture();
		popup.copyOnSelectMode = copyOnSelectMode;
		popup.copyOnlyMode = copyOnly;
		popup.selectedTextSnapshot = selectedText;

		const termCols = Math.max(8, tui.terminal?.columns ?? 80);
		const width = Math.min(computeSelectionPopupWidth(copyOnSelectMode, copyOnly), termCols);
		const height = QUOTE_SELECTION_POPUP_HEIGHT;
		const { col, row } = computeSelectionQuotePopupAnchor({
			popupWidth: width,
			popupHeight: height,
			focusCol: anchorCtx.focusCol,
			focusRow: anchorCtx.focusRow,
			anchorCol: anchorCtx.anchorCol,
			anchorRow: anchorCtx.anchorRow,
			viewportTop: anchorCtx.viewportTop,
			viewportBottom: anchorCtx.viewportBottom,
			stickyBottom: anchorCtx.stickyBottom,
			termCols,
			rightReservedCols: anchorCtx.rightReservedCols,
		});

		this.visible = true;
		this.currentBounds = { col, row, width, height };
		this.remountPopupOverlay(tui, popup, { col, row, width });
	}

	hide(): void {
		if (!this.visible && !this.handle) return;
		this.visible = false;
		this.currentBounds = undefined;
		const targetRenderer =
			this.activeRenderer ?? (this.activeTui ? unwrapHostTui(this.activeTui) : undefined);
		this.activeRenderer = undefined;
		if (this.popup) {
			this.popup.resetGesture();
			this.popup.selectedTextSnapshot = "";
		}
		const currentHandle = this.handle;
		this.handle = undefined;
		if (currentHandle) {
			try {
				currentHandle.hide();
			} catch {
				/* Уже скрыто хостом */
			}
		}
		/* Синхронно очищаем renderedOverlayLayouts, чтобы первый же клик или тройной клик не попадал в скрытый попап */
		if (this.popup) {
			pruneComponentFromRenderedOverlays(targetRenderer, this.popup);
		}
	}
}
