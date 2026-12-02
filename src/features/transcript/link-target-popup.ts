import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
	type Component,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import {
	getActiveGlobalTheme,
	getThemeSurfacePalette,
	themeBgRgb,
	themeFgRgb,
} from "../../shared/ansi.ts";
import {
	createClickedHoverPopup,
	paintPopupFramedBodyRow,
	paintPopupHorizontalBorder,
} from "../../shared/clicked-hover-popup.ts";
import { getActiveHostRuntime, resolveActiveExternalOpener } from "../../shared/host-runtime.ts";
import { t } from "../../shared/i18n.ts";
import type { InspectableLinkTarget } from "../../shared/link-targets.ts";
import { claimHover, copyToClipboard } from "../../shared/runtime-hooks.ts";

interface PopupActionHit {
	readonly kind: "open" | "copy";
	readonly xStart: number;
	readonly xEnd: number;
}

class LinkTargetPopup implements Component {
	target: InspectableLinkTarget | undefined;
	scrollOffset = 0;
	private maxScroll = 0;
	private targetRows = 3;
	hoveredAction: "open" | "copy" | undefined;
	onOpen?: (target: InspectableLinkTarget) => void;
	onCopy?: (target: InspectableLinkTarget) => void;
	private actionRowY = -1;
	private actionHits: PopupActionHit[] = [];

	constructor(private readonly getTheme: () => Theme) {}

	invalidate(): void {}

	computeDimensions(termCols: number, termRows: number): { width: number; height: number } {
		const maxWidth = Math.max(12, Math.min(72, termCols - 4));
		const target = this.target?.displayTarget ?? "";
		const actions = `${t("transcript.action.open")}  ${t("transcript.action.copy")}`;
		const width = Math.min(maxWidth, Math.max(24, visibleWidth(target) + 4, visibleWidth(actions) + 4));
		this.targetRows = Math.max(1, Math.min(8, termRows - 6));
		const wrapped = wrapTextWithAnsi(target, width - 4);
		const scrollable = wrapped.length > this.targetRows;
		return { width, height: Math.min(wrapped.length, this.targetRows) + (scrollable ? 4 : 3) };
	}

	private findHitAction(x: number, y: number): "open" | "copy" | undefined {
		if (y !== this.actionRowY) return undefined;
		return this.actionHits.find((btn) => x >= btn.xStart && x < btn.xEnd)?.kind;
	}

	private handleMove(event: TuiMouseEvent): TuiMouseEventResult {
		const next = this.findHitAction(event.x, event.y);
		if (next) {
			claimHover(this, () => {
				if (this.hoveredAction !== undefined) {
					this.hoveredAction = undefined;
					getActiveHostRuntime()?.tui?.requestRender();
				}
			});
		}
		const changed = next !== this.hoveredAction;
		this.hoveredAction = next;
		return { handled: true, render: changed };
	}

	private handleClick(event: TuiMouseEvent, target: InspectableLinkTarget): TuiMouseEventResult {
		const hit = this.findHitAction(event.x, event.y);
		if (hit === "open") {
			this.onOpen?.(target);
			return { handled: true, render: true };
		}
		if (hit === "copy") {
			this.onCopy?.(target);
			return { handled: true, render: true };
		}
		return { handled: true, render: false };
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (!this.target) return undefined;
		if (event.type === "wheel") {
			const next = Math.max(0, Math.min(this.maxScroll, this.scrollOffset + (event.wheelDelta ?? 0)));
			const changed = next !== this.scrollOffset;
			this.scrollOffset = next;
			return { handled: true, render: changed };
		}
		if (event.type === "move") return this.handleMove(event);
		if (event.button !== "left") return undefined;
		if (event.type === "press") return { handled: true, render: false };
		if (event.type === "click") return this.handleClick(event, this.target);
		return undefined;
	}

	render(width: number): string[] {
		if (!this.target) return [];
		const theme = this.getTheme();
		const palette = getThemeSurfacePalette(theme);
		const textWidth = Math.max(1, width - 4);
		const accentFg = palette.isLight ? palette.accent : palette.accentBright;

		const wrapped = wrapTextWithAnsi(this.target.displayTarget, textWidth);
		this.maxScroll = Math.max(0, wrapped.length - this.targetRows);
		this.scrollOffset = Math.min(this.scrollOffset, this.maxScroll);
		const visibleRows = wrapped.slice(this.scrollOffset, this.scrollOffset + this.targetRows);
		if (this.maxScroll) visibleRows.push(theme.fg("muted", t("transcript.popup.scrollHint")));
		const out: string[] = [paintPopupHorizontalBorder(theme, width, "top")];

		for (const row of visibleRows) {
			const clipped = truncateToWidth(row, textWidth, "…");
			out.push(paintPopupFramedBodyRow(theme, width, theme.fg("text", clipped)));
		}

		const openLabel = t("transcript.action.open");
		const copyLabel = t("transcript.action.copy");
		const paintBtn = (label: string, hovered: boolean) =>
			hovered
				? themeBgRgb(theme, palette.badgeHoverBg, themeFgRgb(theme, accentFg, label))
				: themeFgRgb(theme, accentFg, label);

		const openW = visibleWidth(openLabel);
		const copyW = visibleWidth(copyLabel);
		const openX = 2;
		const copyX = openX + openW + 2;
		this.actionRowY = out.length;
		this.actionHits = [
			{ kind: "open", xStart: openX, xEnd: openX + openW },
			{ kind: "copy", xStart: copyX, xEnd: copyX + copyW },
		];

		const actionText = `${paintBtn(openLabel, this.hoveredAction === "open")}  ${paintBtn(copyLabel, this.hoveredAction === "copy")}`;
		out.push(paintPopupFramedBodyRow(theme, width, actionText));
		out.push(paintPopupHorizontalBorder(theme, width, "bottom"));
		return out;
	}
}

const LINK_POPUP_SLOT_KEY = Symbol.for("conarti.pi-ui.link-target-popup.v1");

export function openInspectableLinkTarget(target: InspectableLinkTarget): void {
	hideLinkTargetPopup();
	const opener = resolveActiveExternalOpener();
	if (target.kind === "url") {
		void opener.openUrl(target.url);
	} else {
		void opener.openPath(target.resolvedPath, { line: target.line, column: target.column });
	}
}

function createLinkPopupController() {
	return createClickedHoverPopup(
		"linkTarget.popup",
		(dismiss) => {
			const popup = new LinkTargetPopup(() =>
				getActiveGlobalTheme(getActiveHostRuntime()?.theme()),
			);
			popup.onOpen = (target) => {
				dismiss();
				openInspectableLinkTarget(target);
			};
			popup.onCopy = (target) => {
				copyToClipboard(target.copyText);
				dismiss();
			};
			return popup;
		},
		{ x: 2, y: 1 },
	);
}

function getLinkPopupController() {
	const g = globalThis as Record<symbol, ReturnType<typeof createLinkPopupController> | undefined>;
	return (g[LINK_POPUP_SLOT_KEY] ??= createLinkPopupController());
}

export function isLinkTargetPopupVisible(): boolean {
	return getLinkPopupController().isVisible();
}

export function hideLinkTargetPopup(): void {
	getLinkPopupController().hide();
}

export function toggleLinkTargetPopup(
	target: InspectableLinkTarget,
	screenX: number,
	screenY: number,
): void {
	const key = `${target.kind}:${target.copyText}`;
	getLinkPopupController().toggle(getActiveHostRuntime()?.tui, key, screenX, screenY, (popup) => {
		popup.target = target;
		popup.hoveredAction = undefined;
		popup.scrollOffset = 0;
	});
}
