import {
	FooterComponent,
	type ExtensionAPI,
	type ExtensionContext,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import {
	truncateToWidth,
	visibleWidth,
	type Component,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { fgRgb, isLightTheme, type HitBox, type RgbTuple } from "../../shared/ansi.ts";
import { computeOuterCanvasMargin } from "../../shared/fullscreen-layout.ts";
import { getGlobalSlot } from "../../shared/global-slot.ts";
import { loadPiUiUserConfig } from "../../shared/pi-ui-config.ts";
import { claimHover, hookMethod } from "../../shared/runtime-hooks.ts";
import { isSlotOwnedByPiUi } from "../../shared/slot-arbitration.ts";
import { setShortcutsBarSync } from "../../shared/ui-action-bridge.ts";
import { resolveShortcutsBarHints, type ShortcutHintItem } from "./chrome-projection.ts";

export interface ParkedAskUserController {
	isParked(): boolean;
	returnToQuestion(): void;
}

const PARKED_ASK_USER_KEY = Symbol.for("conarti.pi-ui.parked-ask-user.v1");
const SHORTCUTS_BAR_STATE_KEY = Symbol.for("conarti.pi-ui.shortcuts-bar-state.v1");

function getParkedAskUserSlot(): { controller?: ParkedAskUserController } {
	return getGlobalSlot<{ controller?: ParkedAskUserController }>(PARKED_ASK_USER_KEY, () => ({}));
}

export function setParkedAskUserController(controller: ParkedAskUserController | undefined): void {
	getParkedAskUserSlot().controller = controller;
}

export function getParkedAskUserController(): ParkedAskUserController | undefined {
	return getParkedAskUserSlot().controller;
}

interface ShortcutsBarSlotState {
	registered: boolean;
	pi?: ExtensionAPI;
	ctx?: ExtensionContext;
}

function getBarSlotState(): ShortcutsBarSlotState {
	return getGlobalSlot<ShortcutsBarSlotState>(SHORTCUTS_BAR_STATE_KEY, () => ({
		registered: false,
	}));
}

function styleHintLabel(params: {
	readonly text: string;
	readonly item: ShortcutHintItem;
	readonly hoveredId: string | null;
	readonly theme: Theme;
	readonly accentRgb: RgbTuple;
	readonly warnRgb: RgbTuple;
}): string {
	const { text, item, hoveredId, theme, accentRgb, warnRgb } = params;
	if (hoveredId === item.id || item.tone === "accent") {
		return fgRgb(accentRgb, text);
	}
	if (item.tone === "warning") {
		return fgRgb(warnRgb, text);
	}
	return theme.fg("dim", text);
}

class ShortcutsBarComponent implements Component {
	private hoveredId: string | null = null;
	private hits: HitBox[] = [];
	private readonly hoverOwner = {};

	constructor(
		private readonly pi: ExtensionAPI,
		private readonly ctx: ExtensionContext,
		private readonly getTheme: () => Theme,
		private readonly requestRender: () => void,
	) {}

	invalidate(): void {}

	render(width: number): string[] {
		this.hits = [];
		const config = loadPiUiUserConfig();
		/* When showShortcutsBar = false, occupy strictly 0 rows below Composer. */
		if (!config.showShortcutsBar || width < 8) {
			return [];
		}

		const theme = this.getTheme();
		const light = isLightTheme(theme);
		const outerPad = computeOuterCanvasMargin(width);
		const leftCol = outerPad + 2;
		const contentWidth = Math.max(4, width - outerPad * 2 - 4);
		const items = resolveShortcutsBarHints({
			pi: this.pi,
			ctx: this.ctx,
			parkedController: getParkedAskUserController(),
		});

		const accentRgb: RgbTuple = light ? [29, 78, 216] : [125, 207, 255];
		const warnRgb: RgbTuple = light ? [180, 83, 9] : [229, 192, 123];
		const sep = theme.fg("dim", "  ·  ");
		const sepW = 5;

		let curX = leftCol;
		let line = " ".repeat(leftCol);
		let used = 0;

		const pushItem = (item: ShortcutHintItem, text: string, widthCells: number): void => {
			line += styleHintLabel({
				text,
				item,
				hoveredId: this.hoveredId,
				theme,
				accentRgb,
				warnRgb,
			});
			this.hits.push({
				id: item.id,
				xStart: curX,
				xEnd: curX + widthCells,
				y: 0,
				onClick: item.onClick,
			});
			curX += widthCells;
			used += widthCells;
		};

		for (const item of items) {
			const needSep = used > 0 ? sepW : 0;
			const itemW = visibleWidth(item.label);
			if (used + needSep + itemW > contentWidth) {
				if (used === 0) {
					const clipped = truncateToWidth(item.label, contentWidth, "…");
					pushItem(item, clipped, visibleWidth(clipped));
				}
				break;
			}
			if (needSep > 0) {
				line += sep;
				curX += sepW;
				used += sepW;
			}
			pushItem(item, item.label, itemW);
		}

		const trailing = " ".repeat(Math.max(0, width - visibleWidth(line)));
		return [`${line}${trailing}`];
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		const hit = this.hits.find(
			(h) => h.y === event.y && event.x >= h.xStart && event.x < h.xEnd,
		);
		if (event.type === "move") {
			const nextId = hit?.id ?? null;
			if (nextId !== null) {
				claimHover(this.hoverOwner, () => {
					if (this.hoveredId !== null) {
						this.hoveredId = null;
						this.requestRender();
					}
				});
			}
			if (nextId !== this.hoveredId) {
				this.hoveredId = nextId;
				return { handled: true, render: true };
			}
			return hit ? { handled: true, render: false } : undefined;
		}
		if (event.type === "press" && event.button === "left" && hit) {
			return { handled: true, render: false };
		}
		if (event.type === "click" && event.button === "left" && hit) {
			hit.onClick();
			return { handled: true, render: true };
		}
		return undefined;
	}
}

export function mountShortcutsBar(pi: ExtensionAPI, ctx: ExtensionContext): void {
	if (ctx.mode !== "tui" || !ctx.hasUI) return;
	const state = getBarSlotState();
	state.pi = pi;
	state.ctx = ctx;
	/* When the factory is cleared, the host restores the native footer; hide only native, not third-party factories. */
	hookMethod(
		FooterComponent.prototype,
		"render",
		"shortcutsBar.hideNativeFooter",
		(self, args, original) => {
			const slot = getBarSlotState();
			return slot.ctx && !slot.registered && isSlotOwnedByPiUi("footer")
				? []
				: original.apply(self, args);
		},
	);
	syncShortcutsBar();
}

export function syncShortcutsBar(): void {
	const state = getBarSlotState();
	const { pi, ctx } = state;
	if (!pi || !ctx) return;
	const enabled = loadPiUiUserConfig().showShortcutsBar;
	if (state.registered === enabled) return;
	state.registered = enabled;
	ctx.ui.setFooter(
		!enabled
			? undefined
			: (tui) =>
					new ShortcutsBarComponent(
						pi,
						ctx,
						() => ctx.ui.theme,
						() => tui.requestRender(),
					),
	);
}

setShortcutsBarSync(syncShortcutsBar);

export function disposeShortcutsBar(): void {
	const state = getBarSlotState();
	state.registered = false;
	state.pi = undefined;
	state.ctx = undefined;
}
