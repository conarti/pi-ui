import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	truncateToWidth,
	visibleWidth,
	type Component,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import {
	CLOSE_BUTTON_LABEL,
	EMPTY_RENDER_LINES,
	getThemeSurfacePalette,
	paintRawThemeSurfaceRow,
	paintThemeSurfaceRow,
	renderCloseButton,
	themeBgRgb,
	themeFgRgb,
	type HitBox,
	type RgbTuple,
	type ThemeSurfacePalette,
} from "./ansi.ts";
import {
	measurePopupLineNaturalWidth,
	paintPopupMarkdownCell,
} from "./hover-popup-markdown.ts";
import { claimHover } from "./runtime-hooks.ts";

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
	readonly thumbnailLines?: readonly string[];
	readonly rows: readonly FramedHoverPopupRow[];
	readonly maxVisibleContentRows?: number;
	readonly formatScrollStatus?: (scrollOffset: number, remainingBelow: number) => string;
	readonly actions?: readonly FramedHoverPopupAction[];
	readonly dismissOnBodyClick?: boolean;
	readonly interactive?: boolean;
}

export interface MeasureFramedHoverPopupOptions {
	readonly minWidth: number;
	readonly maxWidth: number;
	readonly minContentWidth?: number;
	readonly buildSpec: (textWidth: number) => FramedHoverPopupSpec | undefined;
}

export interface FramedHoverPopupComponent extends Component {
	render(width: number): string[];
	reset(): void;
}

export interface FramedHoverPopupOptions {
	readonly getTheme: () => Theme;
	readonly buildSpec: (textWidth: number) => FramedHoverPopupSpec | undefined;
	readonly onDismiss?: () => void;
	readonly onHoverChange?: (hovered: boolean) => void;
	readonly requestRender?: () => void;
}

interface FramedDrawContext {
	readonly theme: Theme;
	readonly palette: ThemeSurfacePalette;
	readonly borderRgb: RgbTuple;
	readonly titleRgb: RgbTuple;
	readonly safeWidth: number;
	readonly textWidth: number;
}

const CLOSE_HIT_ID = "__hover_popup_close__";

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
	return {
		rows: spec.rows.length > 0 ? spec.rows : [{ text: " " }],
		scrollOffset: 0,
		maxScroll: 0,
	};
}

function measureFramedSpecNaturalWidth(
	spec: FramedHoverPopupSpec,
	minContentWidth: number,
): number {
	const closeExtra = spec.showCloseButton ? visibleWidth(CLOSE_BUTTON_LABEL) + 2 : 0;
	const titleWidth = spec.title ? visibleWidth(spec.title) + 6 + closeExtra : closeExtra + 4;
	const metaWidth = spec.topRightMeta ? visibleWidth(spec.topRightMeta.trim()) + 6 : 0;
	const actions = spec.actions ?? [];
	const actionsWidth =
		actions.length > 0
			? actions.reduce((sum, item) => sum + visibleWidth(item.label), 0) +
				(actions.length - 1) * 2 +
				4
			: 0;
	const rowWidths = spec.rows.map(
		(row) => (row.markdown ? measurePopupLineNaturalWidth(row.text) : visibleWidth(row.text)) + 4,
	);
	return Math.max(titleWidth, metaWidth, actionsWidth, minContentWidth + 4, ...rowWidths);
}

/**
 * Computes consistent `(width, height)` dimensions for a framed `Hover Popup` card,
 * accounting for borders, the `[×]` button, thumbnails, scroll status row, and action bar.
 */
export function measureFramedHoverPopupSize(
	options: MeasureFramedHoverPopupOptions,
): { width: number; height: number } {
	const { minWidth, maxWidth, minContentWidth = 0, buildSpec } = options;
	const clampedMax = Math.max(minWidth, maxWidth);
	const maxTextWidth = Math.max(8, clampedMax - 4);
	const initialSpec = buildSpec(maxTextWidth);
	if (!initialSpec) {
		return { width: minWidth, height: 3 };
	}
	const naturalWidth = measureFramedSpecNaturalWidth(initialSpec, minContentWidth);
	const width = Math.max(minWidth, Math.min(clampedMax, naturalWidth));
	const textWidth = Math.max(8, width - 4);
	const finalSpec = textWidth === maxTextWidth ? initialSpec : (buildSpec(textWidth) ?? initialSpec);
	const bodyRows = sliceFramedBodyRows(finalSpec, 0).rows.length;
	const thumbRows = finalSpec.thumbnailLines?.length ?? 0;
	const actionRows = finalSpec.actions && finalSpec.actions.length > 0 ? 1 : 0;
	return { width, height: bodyRows + thumbRows + actionRows + 2 };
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
			/* overscroll = "contain": wheel inside the popup scrolls the card without leaking to the background */
			const next = Math.max(0, Math.min(this.maxScroll, this.scrollOffset + event.wheelDelta));
			const changed = next !== this.scrollOffset;
			this.scrollOffset = next;
			return { handled: true, render: changed };
		}
		const hit = this.hits.find(
			(item) => item.y === event.y && event.x >= item.xStart && event.x < item.xEnd,
		);
		if (event.type === "move") return this.handleMove(hit);
		if (event.button !== "left") return undefined;
		if (event.type === "press") {
			return hit || this.lastDismissOnBodyClick ? { handled: true, render: false } : undefined;
		}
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
			const closeStyled = spec.showCloseButton
				? ` ${renderCloseButton(theme, this.hoveredId === CLOSE_HIT_ID)} `
				: "";
			const closeW = visibleWidth(closeStyled);
			const titleText = spec.title
				? truncateToWidth(` ${spec.title} `, Math.max(1, innerSpan - 1 - closeW), "…")
				: "";
			const titleW = visibleWidth(titleText);
			const dashCount = Math.max(0, innerSpan - 1 - titleW - closeW);
			if (spec.showCloseButton) {
				const xStart = Math.max(0, 2 + titleW + dashCount + 1);
				this.hits.push({
					id: CLOSE_HIT_ID,
					xStart,
					xEnd: Math.min(safeWidth - 1, xStart + visibleWidth(CLOSE_BUTTON_LABEL)),
					y: 0,
					onClick: () => this.options.onDismiss?.(),
				});
			}
			const titleSegment = titleText ? themeFgRgb(theme, titleRgb, titleText) : "";
			return paint(
				`${edge("╭─")}${titleSegment}${edge("─".repeat(dashCount))}${closeStyled}${edge("╮")}`,
			);
		}

		const meta = spec.topRightMeta?.trim() ?? "";
		if (meta && innerSpan >= 6) {
			const clippedMeta = truncateToWidth(meta, Math.max(1, innerSpan - 3), "…");
			const metaW = visibleWidth(clippedMeta);
			if (metaW > 0 && metaW + 3 <= innerSpan) {
				const leftDashes = edge(`╭${"─".repeat(Math.max(1, innerSpan - metaW - 3))}`);
				const styledMeta = themeFgRgb(theme, palette.codeMetaFg, clippedMeta);
				return paint(`${leftDashes} ${styledMeta} ${edge("─╮")}`);
			}
		}
		return paint(edge(`╭${"─".repeat(innerSpan)}╮`));
	}

	private renderActions(
		frame: FramedDrawContext,
		actions: readonly FramedHoverPopupAction[],
		actionRowY: number,
	): string {
		const { theme, palette, titleRgb, textWidth } = frame;
		let curX = 2;
		const segments = actions.map((action) => {
			const aw = visibleWidth(action.label);
			const isHovered = this.hoveredId === action.id;
			this.hits.push({
				id: action.id,
				xStart: curX,
				xEnd: curX + aw,
				y: actionRowY,
				onClick: action.onClick,
			});
			curX += aw + 2;
			const baseRgb =
				action.tone === "danger"
					? palette.danger
					: action.tone === "accent" || isHovered
						? titleRgb
						: palette.codeMetaFg;
			if (action.hoverStyle === "badge") {
				const fg = themeFgRgb(theme, baseRgb, action.label);
				return isHovered ? themeBgRgb(theme, palette.badgeHoverBg, fg) : fg;
			}
			return themeFgRgb(theme, baseRgb, isHovered ? theme.bold(action.label) : action.label);
		});
		const joined = segments.join("  ");
		return `${joined}${" ".repeat(Math.max(0, textWidth - visibleWidth(joined)))}`;
	}

	render(width: number): string[] {
		this.hits = [];
		const safeWidth = Math.max(6, width);
		const textWidth = Math.max(1, safeWidth - 4);
		const spec = this.options.buildSpec(textWidth);
		if (!spec) return EMPTY_RENDER_LINES;
		this.lastDismissOnBodyClick = Boolean(spec.dismissOnBodyClick);
		this.lastInteractive = spec.interactive !== false;
		const theme = this.options.getTheme();
		const palette = getThemeSurfacePalette(theme);
		const borderRgb = palette.borderSubtle;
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
				const hasGraphics = thumbLine.includes("\x1b_G") || thumbLine.includes("\x1b]1337;File=");
				out.push(
					hasGraphics
						? paintRawThemeSurfaceRow(
								theme,
								`${border} ${thumbLine}${pad} ${border}`,
								palette.popupSurfaceBg,
							)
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
		const bottomEdge = themeFgRgb(theme, borderRgb, `╰${"─".repeat(Math.max(2, safeWidth - 2))}╯`);
		out.push(paintThemeSurfaceRow(theme, bottomEdge, safeWidth, palette.popupSurfaceBg));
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
 * Creates a declarative framed `Hover Popup` card component with a unified theme palette,
 * `[×]` close button, thumbnails, scrolling (`overscroll = "contain"`), Markdown, and action buttons.
 */
export function createFramedHoverPopupComponent(
	options: FramedHoverPopupOptions,
): FramedHoverPopupComponent {
	return new FramedHoverPopupCard(options);
}
