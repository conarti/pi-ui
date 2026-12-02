import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	getCapabilities,
	Image,
	visibleWidth,
	type Component,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { CLOSE_BUTTON_LABEL } from "../../shared/ansi.ts";
import {
	clampAnchoredPopupRect,
	createFramedHoverPopupComponent,
	createHoverPopupController,
	formatPopupScrollStatus,
	measurePopupLineNaturalWidth,
	type AnchoredTriggerBounds,
	type FramedHoverPopupAction,
	type FramedHoverPopupComponent,
	type FramedHoverPopupSpec,
} from "../../shared/hover-popup.ts";
import { t } from "../../shared/i18n.ts";
import { hasBlockingModalOverlay } from "../../shared/modal-card.ts";
import {
	buildChipPreviewSpec,
	MAX_PREVIEW_BODY_ROWS,
	MAX_PREVIEW_WIDTH,
	THUMB_MAX_HEIGHT_CELLS,
	THUMB_MAX_WIDTH_CELLS,
	type PreviewImageSource,
	type PreviewPopupActions,
} from "./preview-spec.ts";
import type { SerializedPromptChip } from "./registry.ts";

export type { PreviewImageSource, PreviewPopupActions };

export type PreviewTriggerSource = "composer-hover" | "composer-caret" | "sent-pill";

interface PreviewAnchor {
	readonly col: number;
	readonly rowAbove: number;
	readonly rowBelow?: number;
	readonly key?: string;
	readonly triggerBounds?: AnchoredTriggerBounds;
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
	private copiedFlash = false;
	private readonly card: FramedHoverPopupComponent;
	onDismiss?: () => void;
	onHoverChange?: (hovered: boolean) => void;

	constructor(private readonly getTheme: () => Theme) {
		this.card = createFramedHoverPopupComponent({
			getTheme: this.getTheme,
			buildSpec: (textWidth) => this.buildFramedSpec(textWidth),
			onDismiss: () => this.onDismiss?.(),
			onHoverChange: (hovered) => this.onHoverChange?.(hovered),
		});
	}

	get chip(): SerializedPromptChip | undefined {
		return this.currentChip;
	}

	set chip(next: SerializedPromptChip | undefined) {
		if (this.currentChip?.id !== next?.id || this.currentChip?.token !== next?.token) {
			this.card.reset();
			this.copiedFlash = false;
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
		this.card.invalidate();
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		return this.card.handleMouse?.(event);
	}

	render(width: number): string[] {
		return this.card.render(width);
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

	private resolveActionItems(): FramedHoverPopupAction[] {
		if (!this.currentChip) return [];
		const chip = this.currentChip;
		const inComposer =
			this.currentSource === "composer-hover" || this.currentSource === "composer-caret";
		const out: FramedHoverPopupAction[] = [];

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
				tone: "danger",
				onClick: () => this.currentActions.onRemove?.(chip),
			});
		}

		return out;
	}

	private buildFramedSpec(textWidth: number): FramedHoverPopupSpec | undefined {
		if (!this.currentChip) return undefined;
		const theme = this.getTheme();
		const fullText = this.currentActions.resolveFullText?.(this.currentChip);
		const spec = buildChipPreviewSpec(this.currentChip, {
			wrapWidth: textWidth,
			fullText,
			theme,
		});
		const ellipsis = this.currentChip.kind === "image" ? "…" : "";
		return {
			title: spec.title,
			showCloseButton: this.currentSource === "sent-pill",
			thumbnailLines: this.resolveThumbnailLines(textWidth),
			rows: spec.allLines.map((row) => ({ ...row, ellipsis })),
			maxVisibleContentRows: MAX_PREVIEW_BODY_ROWS,
			formatScrollStatus: (offset, remaining) =>
				formatPopupScrollStatus(offset, remaining, {
					formatMore: (count) =>
						t(count === 1 ? "chips.popup.moreLine" : "chips.popup.moreLines", { count }),
					endLabel: t("chips.popup.endOfPreview"),
				}),
			actions: this.resolveActionItems(),
			dismissOnBodyClick: true,
		};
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
		const closeExtra = this.currentSource === "sent-pill" ? visibleWidth(CLOSE_BUTTON_LABEL) + 2 : 0;

		const naturalInner = Math.max(
			visibleWidth(measuredSpec.title) + 4 + closeExtra,
			actionsWidth + 2,
			thumbMinWidth,
			...measuredSpec.allLines.map(
				(l) => (l.markdown ? measurePopupLineNaturalWidth(l.text) : visibleWidth(l.text)) + 2,
			),
		);
		const width = Math.max(24, Math.min(maxAllowed, naturalInner + 2));
		const textWidth = Math.max(8, width - 4);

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
		return { width, height: bodyRows + thumbLines.length + actionRows + 2 };
	}
}

export class PromptChipOverlayController {
	private popup: PromptChipPreviewPopup | undefined;
	private popupHovered = false;
	private activeSource: PreviewTriggerSource | undefined;
	private readonly overlay = createHoverPopupController({
		id: "promptChips.preview",
		onBeforeHide: () => {
			this.popupHovered = false;
			this.activeSource = undefined;
		},
	});

	constructor(private readonly getTheme: () => Theme) {}

	get isShowing(): boolean {
		return this.overlay.isShowing;
	}

	get isPopupHovered(): boolean {
		return this.popupHovered;
	}

	isPointerInHoverBridge(screenX: number, screenY: number): boolean {
		return this.overlay.isPointerInHoverBridge(screenX, screenY);
	}

	get source(): PreviewTriggerSource | undefined {
		return this.activeSource;
	}

	get chipKey(): string | undefined {
		return this.overlay.activeKey;
	}

	markSentTrigger(screenX: number, screenY: number, tokenWidth: number): void {
		this.overlay.markTrigger({
			xStart: screenX - 4,
			xEnd: Math.max(screenX + 12, screenX + tokenWidth),
			y: screenY,
		});
	}

	private ensurePopup(onPopupLeave?: () => void): PromptChipPreviewPopup {
		if (!this.popup) {
			this.popup = new PromptChipPreviewPopup(this.getTheme);
			this.popup.onDismiss = () => this.hide(["sent-pill"]);
		}
		this.popup.onHoverChange = (hovered) => {
			this.popupHovered = hovered;
			if (hovered) {
				this.overlay.markEnteredPopup(true);
			} else {
				onPopupLeave?.();
			}
		};
		return this.popup;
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
		const popup = this.ensurePopup(onPopupLeave);
		const termCols = Math.max(24, tui.terminal?.columns ?? 80);
		const termRows = Math.max(8, tui.terminal?.rows ?? 30);
		const allowedThumbHeight = computeAllowedThumbHeight(chip, anchor, termRows);

		const chipKey = anchor.key ?? `${source}:${chip.id}:${chip.token}`;
		if (this.overlay.activeKey !== chipKey) {
			popup.chip = undefined;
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

		const isSent = source === "sent-pill";
		const triggerBounds =
			isSent && anchor.triggerBounds
				? {
						xStart: Math.min(anchor.triggerBounds.xStart - 4, anchor.col),
						xEnd: Math.max(anchor.triggerBounds.xEnd, anchor.triggerBounds.xStart + 12),
						y: anchor.triggerBounds.y,
					}
				: anchor.triggerBounds;

		this.activeSource = source;
		const shown = this.overlay.show(tui, popup, rect, {
			key: chipKey,
			triggerBounds,
			includeTriggerRowInBridge: isSent,
			dismissOnPrimaryScroll: isSent,
			dismissOnOutsidePointer: isSent,
		});
		if (!shown) {
			this.activeSource = undefined;
		}
	}

	hide(onlySources?: readonly PreviewTriggerSource[]): void {
		if (onlySources && this.activeSource && !onlySources.includes(this.activeSource)) {
			return;
		}
		this.overlay.hide({ requestRender: true });
	}
}
