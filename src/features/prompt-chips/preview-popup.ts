import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	getCapabilities,
	Image,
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
	clampAnchoredPopupRect,
	isPointInAnchoredHoverBridge,
	renderPopupFramedBottomRow,
	renderPopupFramedTopRow,
	syncNonCapturingOverlayOptions,
	type AnchoredPopupRect,
	type AnchoredTriggerBounds,
} from "../../shared/anchored-popup.ts";
import {
	fgRgb,
	getThemeSurfacePalette,
	isLightTheme,
	paintRawThemeSurfaceRow,
	paintThemeSurfaceRow,
	type HitBox,
	type RgbTuple,
} from "../../shared/ansi.ts";
import { registerTransientHoverDismisser, unwrapHostTui } from "../../shared/host-runtime.ts";
import { t } from "../../shared/i18n.ts";
import { hasBlockingModalOverlay } from "../../shared/modal-card.ts";
import { measurePopupLineNaturalWidth, paintPopupMarkdownCell } from "../../shared/popup-markdown.ts";
import { claimHover } from "../../shared/runtime-hooks.ts";
import {
	buildChipPreviewSpec,
	MAX_PREVIEW_BODY_ROWS,
	MAX_PREVIEW_WIDTH,
	THUMB_MAX_HEIGHT_CELLS,
	THUMB_MAX_WIDTH_CELLS,
	type PreviewContentLine,
	type PreviewContentSpec,
	type PreviewImageSource,
	type PreviewPopupActions,
} from "./preview-spec.ts";
import type { SerializedPromptChip } from "./registry.ts";

export type { PreviewImageSource, PreviewPopupActions };

export type PreviewTriggerSource = "composer-hover" | "composer-caret" | "sent-pill";

interface PreviewActionItem {
	readonly id: string;
	readonly label: string;
	readonly danger?: boolean;
	readonly onClick: () => void;
}

interface PreviewPopupColors {
	readonly borderRgb: RgbTuple;
	readonly titleRgb: RgbTuple;
	readonly textRgb: RgbTuple;
	readonly mutedRgb: RgbTuple;
	readonly dangerRgb: RgbTuple;
	readonly popupBg: RgbTuple;
}

interface PreviewAnchor {
	readonly col: number;
	readonly rowAbove: number;
	readonly rowBelow?: number;
	readonly key?: string;
	readonly triggerBounds?: AnchoredTriggerBounds;
}

function resolvePreviewPopupColors(theme: Theme): PreviewPopupColors {
	const light = isLightTheme(theme);
	const palette = getThemeSurfacePalette(theme);
	return {
		borderRgb: light ? [148, 163, 184] : [72, 88, 112],
		titleRgb: light ? [29, 78, 216] : [125, 207, 255],
		textRgb: light ? [15, 23, 42] : [220, 232, 248],
		mutedRgb: light ? [100, 116, 139] : [136, 152, 176],
		dangerRgb: light ? [185, 28, 28] : [248, 113, 113],
		popupBg: palette.popupSurfaceBg,
	};
}

function computeAllowedThumbHeight(
	chip: SerializedPromptChip,
	anchor: PreviewAnchor,
	termRows: number,
): number {
	if (chip.kind !== "image") {
		return 0;
	}
	/* Ограничиваем высоту миниатюры доступным пространством над/под якорем, чтобы попап не перекрывал строку самого чипа */
	const availAbove = Math.max(0, anchor.rowAbove);
	const availBelow = anchor.rowBelow !== undefined ? Math.max(0, termRows - anchor.rowBelow) : 0;
	const bestSpace = Math.max(availAbove, availBelow);
	const nonThumbEstimate = chip.filePath ? 6 : 5;
	return Math.max(0, Math.min(THUMB_MAX_HEIGHT_CELLS, bestSpace - nonThumbEstimate));
}

function hasImageGraphicsSequence(line: string): boolean {
	return line.includes("\x1b_G") || line.includes("\x1b]1337;File=");
}

class PromptChipPreviewPopup implements Component {
	private currentChip: SerializedPromptChip | undefined;
	private currentSource: PreviewTriggerSource | undefined;
	private currentActions: PreviewPopupActions = {};
	private cachedThumbKey: string | undefined;
	private cachedThumbLines: readonly string[] | undefined;
	private maxThumbHeightCells = THUMB_MAX_HEIGHT_CELLS;
	private hits: HitBox[] = [];
	private hoveredId: string | null = null;
	private copiedFlash = false;
	private lastWrapWidth = 60;
	private readonly hoverOwner = {};
	scrollOffset = 0;
	onDismiss?: () => void;
	onHoverChange?: (hovered: boolean) => void;

	constructor(private readonly getTheme: () => Theme) {}

	get chip(): SerializedPromptChip | undefined {
		return this.currentChip;
	}

	set chip(next: SerializedPromptChip | undefined) {
		if (this.currentChip?.id !== next?.id || this.currentChip?.token !== next?.token) {
			this.scrollOffset = 0;
			this.copiedFlash = false;
			this.hoveredId = null;
			this.cachedThumbKey = undefined;
			this.cachedThumbLines = undefined;
		}
		this.currentChip = next;
	}

	setContext(
		source: PreviewTriggerSource,
		actions: PreviewPopupActions,
		maxThumbHeightCells = THUMB_MAX_HEIGHT_CELLS,
	): void {
		this.currentSource = source;
		this.currentActions = actions;
		const clamped = Math.max(0, Math.min(THUMB_MAX_HEIGHT_CELLS, Math.floor(maxThumbHeightCells)));
		if (clamped !== this.maxThumbHeightCells) {
			this.maxThumbHeightCells = clamped;
			this.cachedThumbKey = undefined;
			this.cachedThumbLines = undefined;
		}
	}

	invalidate(): void {
		this.cachedThumbKey = undefined;
		this.cachedThumbLines = undefined;
	}

	private resolveThumbnailLines(textWidth: number): readonly string[] {
		if (!this.currentChip || this.currentChip.kind !== "image" || this.maxThumbHeightCells <= 0) {
			return [];
		}
		const caps = getCapabilities();
		if (!caps.images) return [];
		const imageSrc = this.currentActions.resolveImageData?.(this.currentChip);
		if (!imageSrc?.base64Data) return [];

		const maxW = Math.max(4, Math.min(THUMB_MAX_WIDTH_CELLS, textWidth));
		const maxH = this.maxThumbHeightCells;
		const key = `${this.currentChip.id}:${caps.images}:${maxW}:${maxH}:${imageSrc.base64Data.length}`;
		if (this.cachedThumbKey === key && this.cachedThumbLines) {
			return this.cachedThumbLines;
		}
		const theme = this.getTheme();
		const dims =
			imageSrc.widthPx && imageSrc.heightPx
				? { widthPx: imageSrc.widthPx, heightPx: imageSrc.heightPx }
				: undefined;
		const img = new Image(
			imageSrc.base64Data,
			imageSrc.mimeType,
			{ fallbackColor: (s) => theme.fg("muted", s) },
			{
				maxWidthCells: maxW,
				maxHeightCells: maxH,
				filename: this.currentChip.fileName,
			},
			dims,
		);
		const lines = img.render(maxW + 2);
		const hasGraphics = lines.some(hasImageGraphicsSequence);
		this.cachedThumbKey = key;
		this.cachedThumbLines = hasGraphics ? lines : [];
		return this.cachedThumbLines;
	}

	private resolveActionItems(): PreviewActionItem[] {
		if (!this.currentChip) return [];
		const chip = this.currentChip;
		const inComposer =
			this.currentSource === "composer-hover" || this.currentSource === "composer-caret";
		const out: PreviewActionItem[] = [];

		if (chip.kind === "quote" && inComposer && this.currentActions.onEdit) {
			out.push({
				id: "edit",
				label: `[${t("chips.popup.edit")}]`,
				onClick: () => this.currentActions.onEdit?.(chip),
			});
		}

		if ((chip.kind === "quote" || chip.kind === "paste") && this.currentActions.onCopy) {
			const fullText = this.currentActions.resolveFullText?.(chip) ?? chip.previewText ?? "";
			out.push({
				id: "copy",
				label: this.copiedFlash ? `✓ ${t("chips.popup.copied")}` : `[${t("chips.popup.copy")}]`,
				onClick: () => {
					this.copiedFlash = true;
					this.currentActions.onCopy?.(chip, fullText);
				},
			});
		}

		if (inComposer && this.currentActions.onRemove) {
			out.push({
				id: "remove",
				label: `[${t("chips.popup.remove")}]`,
				danger: true,
				onClick: () => this.currentActions.onRemove?.(chip),
			});
		}

		return out;
	}

	private handleWheelEvent(wheelDelta: number): TuiMouseEventResult {
		if (!this.currentChip) {
			return { handled: true, render: false };
		}
		const fullText = this.currentActions.resolveFullText?.(this.currentChip);
		const spec = buildChipPreviewSpec(this.currentChip, {
			wrapWidth: this.lastWrapWidth,
			fullText,
			theme: this.getTheme(),
		});
		if (!spec.scrollable) {
			return { handled: true, render: false };
		}
		const maxScroll = Math.max(0, spec.allLines.length - MAX_PREVIEW_BODY_ROWS);
		const next = Math.max(0, Math.min(maxScroll, this.scrollOffset + wheelDelta));
		const changed = next !== this.scrollOffset;
		this.scrollOffset = next;
		return { handled: true, render: changed };
	}

	private handleMoveEvent(hit: HitBox | undefined): TuiMouseEventResult {
		this.onHoverChange?.(true);
		claimHover(this.hoverOwner, () => {
			this.hoveredId = null;
			this.onHoverChange?.(false);
		});
		const nextHover = hit?.id ?? null;
		if (nextHover !== this.hoveredId) {
			this.hoveredId = nextHover;
			return { handled: true, render: true };
		}
		return { handled: true, render: false };
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type === "wheel" && event.wheelDelta && this.currentChip) {
			return this.handleWheelEvent(event.wheelDelta);
		}
		const hit = this.hits.find(
			(item) => item.y === event.y && event.x >= item.xStart && event.x < item.xEnd,
		);
		if (event.type === "move") return this.handleMoveEvent(hit);
		if (event.button !== "left") return undefined;
		if (event.type === "press") return hit ? { handled: true, render: false } : undefined;
		if (event.type !== "click") return undefined;
		if (hit) hit.onClick();
		else this.onDismiss?.();
		return { handled: true, render: true };
	}

	computeDimensions(termCols: number): { width: number; height: number } {
		if (!this.currentChip) return { width: 24, height: 3 };
		const theme = this.getTheme();
		const fullText = this.currentActions.resolveFullText?.(this.currentChip);
		const maxAllowed = Math.max(24, Math.min(MAX_PREVIEW_WIDTH, termCols - 6));
		const maxTextW = Math.max(8, maxAllowed - 4);
		const measuredSpec = buildChipPreviewSpec(this.currentChip, {
			wrapWidth: maxTextW,
			fullText,
			theme,
		});
		const actions = this.resolveActionItems();
		const actionsWidth =
			actions.length > 0
				? actions.reduce((sum, a) => sum + visibleWidth(a.label), 0) + (actions.length - 1) * 2
				: 0;
		const thumbMinWidth =
			this.currentChip.kind === "image" && getCapabilities().images
				? Math.min(THUMB_MAX_WIDTH_CELLS, maxAllowed - 4) + 2
				: 0;

		const naturalInner = Math.max(
			visibleWidth(measuredSpec.title) + 4,
			actionsWidth + 2,
			thumbMinWidth,
			...measuredSpec.allLines.map(
				(l) => (l.markdown ? measurePopupLineNaturalWidth(l.text) : visibleWidth(l.text)) + 2,
			),
		);
		const width = Math.max(24, Math.min(maxAllowed, naturalInner + 2));
		const textWidth = Math.max(8, width - 4);
		this.lastWrapWidth = textWidth;

		const wrappedSpec =
			textWidth === maxTextW
				? measuredSpec
				: buildChipPreviewSpec(this.currentChip, {
						wrapWidth: textWidth,
						fullText,
						theme,
					});
		const thumbLines = this.resolveThumbnailLines(textWidth);
		const bodyRows = wrappedSpec.scrollable
			? MAX_PREVIEW_BODY_ROWS + 1
			: wrappedSpec.lines.length;
		const actionRows = actions.length > 0 ? 1 : 0;
		const height = bodyRows + thumbLines.length + actionRows + 2;
		return { width, height };
	}

	private buildVisibleBodyRows(spec: PreviewContentSpec): PreviewContentLine[] {
		if (!spec.scrollable) {
			return spec.lines;
		}
		const maxScroll = Math.max(0, spec.allLines.length - MAX_PREVIEW_BODY_ROWS);
		this.scrollOffset = Math.max(0, Math.min(this.scrollOffset, maxScroll));
		const windowRows = spec.allLines.slice(
			this.scrollOffset,
			this.scrollOffset + MAX_PREVIEW_BODY_ROWS,
		);
		const remainingBelow = Math.max(
			0,
			spec.allLines.length - (this.scrollOffset + windowRows.length),
		);
		const statusParts: string[] = [];
		if (this.scrollOffset > 0) statusParts.push(`↑ ${this.scrollOffset}`);
		if (remainingBelow > 0) {
			statusParts.push(
				t(remainingBelow === 1 ? "chips.popup.moreLine" : "chips.popup.moreLines", {
					count: remainingBelow,
				}),
			);
		}
		return [
			...windowRows,
			{
				text: statusParts.length > 0 ? statusParts.join(" · ") : t("chips.popup.endOfPreview"),
				muted: true,
			},
		];
	}

	private renderThumbnailRows(params: {
		readonly theme: Theme;
		readonly thumbLines: readonly string[];
		readonly safeWidth: number;
		readonly textWidth: number;
		readonly colors: PreviewPopupColors;
	}): string[] {
		const { theme, thumbLines, safeWidth, textWidth, colors } = params;
		const border = fgRgb(colors.borderRgb, "│");
		const pad = " ".repeat(textWidth);
		const out: string[] = [];
		/* Миниатюра Kitty/iTerm2 вставляется без truncateToWidth, но с тем же фоном popupBg на всех строках */
		for (const thumbLine of thumbLines) {
			if (hasImageGraphicsSequence(thumbLine)) {
				out.push(
					paintRawThemeSurfaceRow(theme, `${border} ${thumbLine}${pad} ${border}`, colors.popupBg),
				);
			} else {
				out.push(
					paintThemeSurfaceRow(theme, `${border} ${pad} ${border}`, safeWidth, colors.popupBg),
				);
			}
		}
		return out;
	}

	private renderBodyRows(params: {
		readonly theme: Theme;
		readonly rows: readonly PreviewContentLine[];
		readonly safeWidth: number;
		readonly textWidth: number;
		readonly colors: PreviewPopupColors;
	}): string[] {
		const { theme, rows, safeWidth, textWidth, colors } = params;
		const border = fgRgb(colors.borderRgb, "│");
		const ellipsis = this.currentChip?.kind === "image" ? "…" : "";
		const out: string[] = [];
		for (const row of rows) {
			const clipped = truncateToWidth(row.text, textWidth, ellipsis);
			const pad = " ".repeat(Math.max(0, textWidth - visibleWidth(clipped)));
			const content = `${clipped}${pad}`;
			const colored = row.muted
				? fgRgb(colors.mutedRgb, content)
				: row.markdown
					? paintPopupMarkdownCell(content, colors.textRgb, theme)
					: fgRgb(colors.textRgb, content);
			out.push(
				paintThemeSurfaceRow(theme, `${border} ${colored} ${border}`, safeWidth, colors.popupBg),
			);
		}
		return out;
	}

	private renderActionRow(params: {
		readonly theme: Theme;
		readonly actions: readonly PreviewActionItem[];
		readonly actionRowY: number;
		readonly safeWidth: number;
		readonly textWidth: number;
		readonly colors: PreviewPopupColors;
	}): string {
		const { theme, actions, actionRowY, safeWidth, textWidth, colors } = params;
		const border = fgRgb(colors.borderRgb, "│");
		let curX = 2;
		const segments: string[] = [];
		for (const action of actions) {
			const aw = visibleWidth(action.label);
			const isHov = this.hoveredId === action.id;
			const color = action.danger
				? colors.dangerRgb
				: isHov
					? colors.titleRgb
					: colors.mutedRgb;
			const label = isHov ? theme.bold(action.label) : action.label;
			this.hits.push({
				id: action.id,
				xStart: curX,
				xEnd: curX + aw,
				y: actionRowY,
				onClick: action.onClick,
			});
			segments.push(fgRgb(color, label));
			curX += aw + 2;
		}
		const actionStr = segments.join("  ");
		const pad = " ".repeat(Math.max(0, textWidth - visibleWidth(actionStr)));
		return paintThemeSurfaceRow(
			theme,
			`${border} ${actionStr}${pad} ${border}`,
			safeWidth,
			colors.popupBg,
		);
	}

	render(width: number): string[] {
		this.hits = [];
		if (!this.currentChip) return [];
		const theme = this.getTheme();
		const colors = resolvePreviewPopupColors(theme);
		const safeWidth = Math.max(12, width);
		const textWidth = Math.max(4, safeWidth - 4);
		this.lastWrapWidth = textWidth;

		const fullText = this.currentActions.resolveFullText?.(this.currentChip);
		const spec = buildChipPreviewSpec(this.currentChip, {
			wrapWidth: textWidth,
			fullText,
			theme,
		});
		const thumbLines = this.resolveThumbnailLines(textWidth);
		const renderRows = this.buildVisibleBodyRows(spec);

		const out: string[] = [
			renderPopupFramedTopRow({
				theme,
				width: safeWidth,
				title: spec.title,
				borderRgb: colors.borderRgb,
				titleRgb: colors.titleRgb,
				popupBg: colors.popupBg,
			}),
			...this.renderThumbnailRows({ theme, thumbLines, safeWidth, textWidth, colors }),
			...this.renderBodyRows({ theme, rows: renderRows, safeWidth, textWidth, colors }),
		];

		const actions = this.resolveActionItems();
		if (actions.length > 0) {
			out.push(
				this.renderActionRow({
					theme,
					actions,
					actionRowY: out.length,
					safeWidth,
					textWidth,
					colors,
				}),
			);
		}

		out.push(
			renderPopupFramedBottomRow({
				theme,
				width: safeWidth,
				borderRgb: colors.borderRgb,
				popupBg: colors.popupBg,
			}),
		);
		return out;
	}
}

export class PromptChipOverlayController {
	private popup: PromptChipPreviewPopup | undefined;
	private handle: OverlayHandle | undefined;
	private options: OverlayOptions | undefined;
	private visible = false;
	private popupHovered = false;
	private enteredPopup = false;
	private popupRect: AnchoredPopupRect | undefined;
	private triggerBounds: AnchoredTriggerBounds | undefined;
	private activeSource: PreviewTriggerSource | undefined;
	private activeChipKey: string | undefined;
	private activeTui: TUI | undefined;
	private activeRenderer: object | undefined;

	constructor(private readonly getTheme: () => Theme) {
		registerTransientHoverDismisser("promptChips.preview", () => this.hide());
	}

	get isShowing(): boolean {
		return this.visible && Boolean(this.handle);
	}

	get sentPopup(): Component | undefined {
		return this.isShowing && this.activeSource === "sent-pill" ? this.popup : undefined;
	}

	get isPopupHovered(): boolean {
		return this.popupHovered;
	}

	isPointerInHoverBridge(screenX: number, screenY: number): boolean {
		if (!this.isShowing || !this.popupRect) return false;
		return isPointInAnchoredHoverBridge({
			screenX,
			screenY,
			popupRect: this.popupRect,
			enteredPopup: this.enteredPopup,
			triggerBounds: this.triggerBounds,
		});
	}

	get source(): PreviewTriggerSource | undefined {
		return this.activeSource;
	}

	get chipKey(): string | undefined {
		return this.activeChipKey;
	}

	private ensurePopup(onPopupLeave?: () => void): PromptChipPreviewPopup {
		if (!this.popup) {
			this.popup = new PromptChipPreviewPopup(this.getTheme);
			this.popup.onDismiss = () => this.hide(["sent-pill"]);
		}
		this.popup.onHoverChange = (hovered) => {
			this.popupHovered = hovered;
			if (hovered) {
				this.enteredPopup = true;
			} else {
				onPopupLeave?.();
			}
		};
		return this.popup;
	}

	private mountOrUpdateOverlay(
		tui: TUI,
		popup: PromptChipPreviewPopup,
		rect: AnchoredPopupRect,
	): void {
		this.options = syncNonCapturingOverlayOptions(this.options, rect, () =>
			this.visible && Boolean(this.activeTui) && !hasBlockingModalOverlay(this.activeTui!),
		);
		if (!this.handle) {
			this.handle = tui.showOverlay(popup, this.options);
		} else {
			tui.requestRender();
		}
	}

	show(
		tui: TUI | undefined,
		chip: SerializedPromptChip,
		source: PreviewTriggerSource,
		anchor: PreviewAnchor,
		...tail: [actions?: PreviewPopupActions, onPopupLeave?: () => void]
	): void {
		if (!tui || hasBlockingModalOverlay(tui)) {
			this.hide();
			return;
		}
		const [actions, onPopupLeave] = tail;
		const nextRenderer = unwrapHostTui(tui);
		if (this.activeRenderer && this.activeRenderer !== nextRenderer) {
			this.hide();
		}
		this.activeTui = tui;
		this.activeRenderer = nextRenderer;

		const popup = this.ensurePopup(onPopupLeave);
		const termCols = Math.max(24, tui.terminal?.columns ?? 80);
		const termRows = Math.max(8, tui.terminal?.rows ?? 30);
		const allowedThumbHeight = computeAllowedThumbHeight(chip, anchor, termRows);

		const chipKey = anchor.key ?? `${source}:${chip.id}:${chip.token}`;
		if (this.activeChipKey !== chipKey) {
			popup.chip = undefined;
			this.enteredPopup = false;
		}
		popup.chip = chip;
		popup.setContext(source, actions ?? {}, allowedThumbHeight);

		const { width, height } = popup.computeDimensions(termCols);
		const rect = clampAnchoredPopupRect({
			anchorCol: anchor.col,
			rowAbove: anchor.rowAbove,
			rowBelow: anchor.rowBelow,
			width,
			height,
			termCols,
			termRows,
		});

		this.visible = true;
		this.activeSource = source;
		this.activeChipKey = chipKey;
		this.popupRect = rect;
		this.triggerBounds = anchor.triggerBounds;
		this.mountOrUpdateOverlay(tui, popup, rect);
	}

	hide(onlySources?: readonly PreviewTriggerSource[]): void {
		if (onlySources && this.activeSource && !onlySources.includes(this.activeSource)) {
			return;
		}
		if (!this.visible && !this.handle) {
			return;
		}
		this.visible = false;
		this.popupHovered = false;
		this.enteredPopup = false;
		this.popupRect = undefined;
		this.triggerBounds = undefined;
		this.activeSource = undefined;
		this.activeChipKey = undefined;
		this.activeTui = undefined;
		this.activeRenderer = undefined;
		const currentHandle = this.handle;
		this.handle = undefined;
		if (currentHandle) {
			try {
				currentHandle.hide();
			} catch {
				/* Уже скрыто хостом */
			}
		}
	}
}
