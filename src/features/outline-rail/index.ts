import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
	type Component,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { getThemeSurfacePalette, themeFgRgb } from "../../shared/ansi.ts";
import type {
	FullscreenViewportContext,
	MountedViewportSlots,
	OutlineRailBounds,
	OutlineRailFrame,
} from "../../shared/fullscreen-layout.ts";
import { getGlobalSlot } from "../../shared/global-slot.ts";
import { getActiveHostRuntime } from "../../shared/host-runtime.ts";
import {
	createFramedHoverPopupComponent,
	createHoverPopupController,
	type FramedHoverPopupComponent,
} from "../../shared/hover-popup.ts";
import { t } from "../../shared/i18n.ts";
import { hasBlockingModalOverlay } from "../../shared/modal-card.ts";
import { loadPiUiUserConfig, updatePiUiUserConfig } from "../../shared/pi-ui-config.ts";
import { claimHover } from "../../shared/runtime-hooks.ts";
import { sanitizeTurnText } from "../../shared/turn-skill-format.ts";
import type { IndexedTurn, TurnViewport, TurnVisibleRange } from "../../shared/turn-viewport.ts";
import { requestRender } from "../../shared/ui-action-bridge.ts";

export interface OutlineSettings {
	readonly enabled: boolean;
}

interface MutableOutlineSettings {
	enabled: boolean;
}

type RailHit = { readonly kind: "tick"; readonly turn: number } | { readonly kind: "up" } | { readonly kind: "down" };

const OUTLINE_SETTINGS_KEY = Symbol.for("conarti.pi-ui.outline-settings.v1");
const RAIL_WIDTH = 2;
const MIN_TERMINAL_WIDTH_FOR_RAIL = 24;
const MIN_TURNS_FOR_RAIL = 2;

function getMutableOutlineSettings(): MutableOutlineSettings {
	return getGlobalSlot<MutableOutlineSettings>(OUTLINE_SETTINGS_KEY, () => ({ enabled: true }));
}

export function getOutlineSettings(): Readonly<OutlineSettings> {
	return getMutableOutlineSettings();
}

export function updateOutlineSettings(patch: Partial<OutlineSettings>): Readonly<OutlineSettings> {
	const settings = getMutableOutlineSettings();
	if (patch.enabled !== undefined) {
		settings.enabled = patch.enabled;
	}
	getActiveHostRuntime()?.scroll?.invalidate?.();
	requestRender();
	return settings;
}

export function resetOutlineSettings(): Readonly<OutlineSettings> {
	return updateOutlineSettings({ enabled: true });
}

function hitKey(hit?: RailHit): string {
	if (!hit) return "";
	return hit.kind === "tick" ? `t${hit.turn}` : hit.kind;
}

function padRailCell(glyph: string): string {
	const width = visibleWidth(glyph);
	if (width >= RAIL_WIDTH) return truncateToWidth(glyph, RAIL_WIDTH, "");
	return " ".repeat(RAIL_WIDTH - width) + glyph;
}

function wrapPreviewLines(text: string, width: number, maxLines = 4): string[] {
	const src = sanitizeTurnText(text).replace(/\s+/g, " ").trim();
	if (!src) return [];
	const safeWidth = Math.max(1, width);
	const wrapped = wrapTextWithAnsi(src, safeWidth);
	if (wrapped.length <= maxLines) return wrapped;
	const clipped = wrapped.slice(0, maxLines);
	const lastIdx = clipped.length - 1;
	if (lastIdx >= 0) {
		const trimmed = clipped[lastIdx]!.replace(/\s+$/, "");
		clipped[lastIdx] =
			visibleWidth(trimmed) + 1 <= safeWidth
				? `${trimmed}…`
				: `${truncateToWidth(trimmed, Math.max(1, safeWidth - 1), "")}…`;
	}
	return clipped;
}

function computeOutlineBounds(params: {
	readonly height: number;
	readonly turnCount: number;
	readonly range: TurnVisibleRange | undefined;
	readonly minTop: number;
}): OutlineRailBounds | undefined {
	const { height, turnCount, range, minTop } = params;
	if (turnCount < MIN_TURNS_FOR_RAIL || !range) return undefined;
	const safeMinTop = Math.max(0, Math.floor(minTop));
	const maxTicks = height - safeMinTop - 2;
	if (maxTicks <= 0) return undefined;

	const active = range.endIndex;
	const activeFrom = range.startIndex;
	let start: number;
	if (turnCount <= maxTicks) {
		start = 0;
	} else {
		const tailStart = turnCount - maxTicks;
		start = range.atBottom
			? Math.min(active, tailStart)
			: Math.min(tailStart, Math.max(0, active - Math.floor(maxTicks / 2)));
	}

	const windowEnd = Math.min(turnCount, start + Math.min(turnCount, maxTicks));
	const totalRows = windowEnd - start + 2;
	const centeredTop = Math.floor((height - totalRows) / 2);
	const top = Math.max(safeMinTop, Math.min(height - totalRows, centeredTop));
	const ticksY = top + 1;

	return {
		upY: top,
		ticksY,
		downY: ticksY + (windowEnd - start),
		windowStart: start,
		windowEnd,
		activeFrom,
		active,
		upTarget: range.upTarget?.index,
		downTarget: range.downTarget?.index,
	};
}

function hitTestRail(bounds: OutlineRailBounds, height: number, x: number, y: number): RailHit | undefined {
	if (x < 0 || x >= RAIL_WIDTH || y < 0 || y >= height) return undefined;
	if (y === bounds.upY) return { kind: "up" };
	if (y === bounds.downY) return { kind: "down" };
	if (y >= bounds.ticksY) {
		const rel = y - bounds.ticksY;
		if (rel < bounds.windowEnd - bounds.windowStart) {
			return { kind: "tick", turn: bounds.windowStart + rel };
		}
	}
	return undefined;
}

function resolveRailHitTarget(bounds: OutlineRailBounds, hit?: RailHit): number | undefined {
	if (!hit) return undefined;
	if (hit.kind === "tick") return hit.turn;
	return hit.kind === "up" ? bounds.upTarget : bounds.downTarget;
}

function paintRailRow(params: {
	readonly lines: string[];
	readonly y: number;
	readonly glyph: string;
	readonly tone: "dim" | "muted" | "primary" | "hover";
	readonly theme: Theme;
	readonly accentBright: readonly [number, number, number];
}): void {
	const { lines, y, glyph, tone, theme, accentBright } = params;
	if (y < 0 || y >= lines.length) return;
	const padded = padRailCell(glyph);
	if (tone === "hover") {
		lines[y] = themeFgRgb(theme, accentBright, padded);
	} else if (tone === "primary") {
		lines[y] = theme.fg("text", padded);
	} else if (tone === "muted") {
		lines[y] = theme.fg("muted", padded);
	} else {
		lines[y] = theme.fg("dim", padded);
	}
}

class OutlinePreviewPopup implements Component {
	preview = "";
	time = "";
	private readonly card: FramedHoverPopupComponent;

	constructor(getTheme: () => Theme) {
		this.card = createFramedHoverPopupComponent({
			getTheme,
			buildSpec: (textWidth) => {
				const body = wrapPreviewLines(this.preview, textWidth);
				const lines = body.length > 0 ? body : [" "];
				return {
					topRightMeta: this.time.trim() || undefined,
					rows: lines.map((text) => ({ text, ellipsis: "" })),
					interactive: false,
				};
			},
		});
	}

	invalidate(): void {
		this.card.invalidate();
	}

	render(width: number): string[] {
		return this.card.render(width);
	}
}

class OutlineRailSlot implements Component {
	readonly basisWidth = RAIL_WIDTH;

	private readonly popup: OutlinePreviewPopup;
	private readonly popupController: ReturnType<typeof createHoverPopupController>;
	private lastBounds: OutlineRailBounds | undefined;
	private hovered: RailHit | undefined;
	private lastPointer: { readonly x: number; readonly y: number; readonly screenY: number } | undefined;
	private lastHoverTurnId: string | undefined;
	private lastRenderedHeight = -1;
	private syncScheduled = false;

	constructor(
		private readonly viewport: FullscreenViewportContext,
		private readonly turnViewport: TurnViewport,
	) {
		this.popup = new OutlinePreviewPopup(viewport.theme);
		this.popupController = createHoverPopupController({
			id: "outlineRail.preview",
			onDismiss: () => this.clearHover(true),
		});
	}

	invalidate(): void {}

	dispose(): void {
		this.popupController.dispose();
		this.lastBounds = undefined;
		this.hovered = undefined;
		this.lastPointer = undefined;
		this.lastHoverTurnId = undefined;
	}

	isVisible = (size: { width: number; height: number }): boolean => {
		if (!getOutlineSettings().enabled || size.width < MIN_TERMINAL_WIDTH_FOR_RAIL || size.height < 4) {
			return false;
		}
		return this.turnViewport.getTurnCount() >= MIN_TURNS_FOR_RAIL;
	};

	clearHover(fromRender = false): void {
		const hadState = Boolean(this.hovered || this.lastPointer || this.lastHoverTurnId);
		this.hovered = undefined;
		this.lastPointer = undefined;
		this.lastHoverTurnId = undefined;
		if (hadState) {
			this.hidePopup(fromRender);
		}
	}

	private hidePopup(fromRender = false): void {
		this.popupController.hide({ fromRender, requestRender: !fromRender });
	}

	private updatePopup(
		hit: RailHit | undefined,
		turn: IndexedTurn | undefined,
		screenY: number,
		fromRender = false,
	): void {
		if (!hit || !turn || !this.lastBounds || hasBlockingModalOverlay(this.viewport.tui)) {
			this.hidePopup(fromRender);
			return;
		}
		const termCols = this.viewport.tui.terminal?.columns ?? 80;
		const termRows = this.viewport.tui.terminal?.rows ?? 30;
		const viewportRows = this.viewport.scroll.viewportHeight || termRows;
		const maxCardW = Math.max(10, termCols - RAIL_WIDTH - 4);
		const maxText = Math.max(
			6,
			Math.min(40, maxCardW - 4, Math.floor((termCols - RAIL_WIDTH - 2) * 0.55)),
		);

		const previewSource = turn.previewText || turn.prompt;
		const bodyLines = wrapPreviewLines(previewSource, maxText);
		const cfg = loadPiUiUserConfig();
		const formattedTime = cfg.outlineTimestamps ? turn.formattedTime : "";
		const minTimeW = formattedTime ? visibleWidth(formattedTime) + 4 : 0;
		const contentW = Math.max(Math.min(10, maxText), minTimeW, ...bodyLines.map(visibleWidth));
		const cardW = Math.min(maxCardW, contentW + 4);
		const cardH = (bodyLines.length || 1) + 2;

		const maxRow = Math.max(0, Math.min(termRows - cardH, viewportRows - cardH));
		const railLeftCol = Math.max(0, termCols - RAIL_WIDTH);
		this.popup.time = formattedTime;
		this.popup.preview = previewSource;
		this.popupController.show(
			this.viewport.tui,
			this.popup,
			{
				col: Math.max(1, termCols - RAIL_WIDTH - cardW - 1),
				row: Math.max(0, Math.min(screenY - Math.floor(cardH / 2), maxRow)),
				width: cardW,
				height: cardH,
			},
			{
				key: turn.id,
				triggerBounds: { xStart: railLeftCol, xEnd: termCols, y: screenY },
				includeTriggerRowInBridge: true,
				dismissOnPrimaryScroll: true,
				dismissOnOutsidePointer: true,
				fromRender,
			},
		);
	}

	private resolveTurnForHit(
		bounds: OutlineRailBounds | undefined,
		hit: RailHit | undefined,
		turns: readonly IndexedTurn[],
	): IndexedTurn | undefined {
		if (!bounds || !hit) return undefined;
		const targetIdx = resolveRailHitTarget(bounds, hit);
		return targetIdx !== undefined ? turns[targetIdx] : undefined;
	}

	private syncHoverTarget(
		bounds: OutlineRailBounds,
		hit: RailHit | undefined,
		turns: readonly IndexedTurn[],
		screenY: number,
		fromRender: boolean,
	): boolean {
		const turn = this.resolveTurnForHit(bounds, hit, turns);
		const nextTurnId = turn?.id;
		if (hitKey(hit) === hitKey(this.hovered) && nextTurnId === this.lastHoverTurnId) {
			return false;
		}
		this.hovered = hit;
		this.lastHoverTurnId = nextTurnId;
		this.updatePopup(hit, turn, screenY, fromRender);
		return true;
	}

	private handleMouseMove(
		event: TuiMouseEvent,
		bounds: OutlineRailBounds | undefined,
		hit: RailHit | undefined,
	): TuiMouseEventResult | undefined {
		claimHover(this, () => {
			if (this.hovered || this.lastPointer) {
				this.clearHover();
				this.viewport.requestRender();
			}
		});
		this.lastPointer = { x: event.x, y: event.y, screenY: event.screenY };
		if (!bounds) return undefined;
		const changed = this.syncHoverTarget(
			bounds,
			hit,
			this.turnViewport.getTurns(),
			event.screenY,
			false,
		);
		return changed ? { handled: true, render: true } : undefined;
	}

	private handleMouseClick(
		bounds: OutlineRailBounds | undefined,
		hit: RailHit | undefined,
	): TuiMouseEventResult | undefined {
		const targetIdx = bounds ? resolveRailHitTarget(bounds, hit) : undefined;
		const turns = this.turnViewport.getTurns();
		if (targetIdx === undefined || !turns[targetIdx]) return undefined;
		const direction = hit?.kind === "up" ? "prev" : hit?.kind === "down" ? "next" : "jump";
		this.hidePopup();
		this.turnViewport.jumpToTurn(targetIdx, { direction });
		return { handled: true, render: true };
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type === "wheel" && event.wheelDelta) {
			this.viewport.scroll.scrollBy(event.wheelDelta);
			return { handled: true, render: true };
		}
		if (hasBlockingModalOverlay(this.viewport.tui)) {
			this.clearHover();
			return undefined;
		}

		const bounds = this.lastBounds;
		const hit = bounds
			? hitTestRail(bounds, Math.max(0, this.lastRenderedHeight), event.x, event.y)
			: undefined;

		if (event.type === "move") {
			return this.handleMouseMove(event, bounds, hit);
		}
		if (event.type === "press" && event.button === "left") {
			const targetIdx = bounds ? resolveRailHitTarget(bounds, hit) : undefined;
			return targetIdx !== undefined ? { handled: true, render: false } : undefined;
		}
		if (event.type === "click" && event.button === "left") {
			return this.handleMouseClick(bounds, hit);
		}
		return undefined;
	}

	private scheduleHeightSync(height: number, turnCount: number): void {
		if (height === 0 && turnCount >= MIN_TURNS_FOR_RAIL && !this.syncScheduled) {
			this.syncScheduled = true;
			queueMicrotask(() => {
				this.syncScheduled = false;
				if ((this.viewport.scroll.viewportHeight ?? 0) !== this.lastRenderedHeight) {
					this.viewport.requestRender();
				}
			});
		}
		this.lastRenderedHeight = height;
	}

	private paintRailLines(lines: string[], bounds: OutlineRailBounds): void {
		const theme = this.viewport.theme();
		const { accentBright } = getThemeSurfacePalette(theme);
		const upOn = bounds.upTarget !== undefined;
		const downOn = bounds.downTarget !== undefined;
		const arrowTone = (kind: "up" | "down", enabled: boolean) =>
			this.hovered?.kind === kind && enabled ? "hover" : enabled ? "muted" : "dim";

		paintRailRow({
			lines,
			y: bounds.upY,
			glyph: "▲",
			tone: arrowTone("up", upOn),
			theme,
			accentBright,
		});
		paintRailRow({
			lines,
			y: bounds.downY,
			glyph: "▼",
			tone: arrowTone("down", downOn),
			theme,
			accentBright,
		});

		const activeFrom = bounds.activeFrom ?? bounds.active;
		for (let i = 0; i < bounds.windowEnd - bounds.windowStart; i += 1) {
			const turn = bounds.windowStart + i;
			const isActive =
				bounds.active !== undefined &&
				activeFrom !== undefined &&
				turn >= activeFrom &&
				turn <= bounds.active;
			const isHovered = this.hovered?.kind === "tick" && this.hovered.turn === turn;
			paintRailRow({
				lines,
				y: bounds.ticksY + i,
				glyph: isHovered || isActive ? "━━" : "─",
				tone: isHovered ? "hover" : isActive ? "primary" : "dim",
				theme,
				accentBright,
			});
		}
	}

	renderRailFrame(width: number, explicitHeight?: number, minTop = 0): OutlineRailFrame {
		const safeWidth = Math.max(1, Math.min(width, RAIL_WIDTH));
		const height = Math.max(0, explicitHeight ?? this.viewport.scroll.viewportHeight ?? 0);
		const snapshot = this.turnViewport.getNavigationSnapshot({ viewportHeight: height });
		const turns = snapshot.turns;

		this.scheduleHeightSync(height, turns.length);

		if (!getOutlineSettings().enabled || turns.length < MIN_TURNS_FOR_RAIL || height < 3) {
			this.lastBounds = undefined;
			this.clearHover(true);
			return { lines: [] };
		}

		const lines = Array.from({ length: height }, () => " ".repeat(safeWidth));
		const bounds = computeOutlineBounds({
			height,
			turnCount: turns.length,
			range: snapshot.visibleTurnRange,
			minTop,
		});
		this.lastBounds = bounds;
		if (!bounds) {
			this.clearHover(true);
			return { lines };
		}

		if (this.lastPointer && !hasBlockingModalOverlay(this.viewport.tui)) {
			const syncedHit = hitTestRail(bounds, height, this.lastPointer.x, this.lastPointer.y);
			this.syncHoverTarget(bounds, syncedHit, turns, this.lastPointer.screenY, true);
		}

		this.paintRailLines(lines, bounds);
		return { lines, bounds };
	}

	render(width: number): string[] {
		return [...this.renderRailFrame(width).lines];
	}
}

export function createOutlineRailSlot(
	viewport: FullscreenViewportContext,
	turnViewport: TurnViewport,
): NonNullable<MountedViewportSlots["rightRail"]> {
	return new OutlineRailSlot(viewport, turnViewport);
}

function toggleOutlineVisibility(ctx: ExtensionContext): void {
	if (ctx.mode !== "tui") {
		ctx.ui.notify(t("outline.fullscreenOnly"), "warning");
		return;
	}
	const next = updateOutlineSettings({ enabled: !getOutlineSettings().enabled });
	ctx.ui.notify(
		t("outline.toggled", { state: next.enabled ? t("state.shown") : t("state.hidden") }),
		"info",
	);
}

export function registerOutlineRailFeature(pi: ExtensionAPI): void {
	pi.registerShortcut("ctrl+alt+o", {
		description: t("outline.shortcut"),
		handler: async (ctx) => toggleOutlineVisibility(ctx),
	});

	pi.registerCommand("outline", {
		description: t("outline.command"),
		handler: async (args, ctx) => {
			const parts = args.trim().toLowerCase().split(/\s+/u).filter(Boolean);
			if (parts[0] === "timestamps" || parts[0] === "time") {
				const sub = parts[1];
				const cur = loadPiUiUserConfig().outlineTimestamps;
				const next =
					sub === "on" || sub === "true"
						? true
						: sub === "off" || sub === "false"
							? false
							: !cur;
				updatePiUiUserConfig({ outlineTimestamps: next });
				requestRender();
				ctx.ui.notify(
					t("config.updated", {
						setting: "Outline Timestamps",
						value: next ? t("state.on") : t("state.off"),
					}),
					"info",
				);
				return;
			}
			toggleOutlineVisibility(ctx);
		},
	});
}
