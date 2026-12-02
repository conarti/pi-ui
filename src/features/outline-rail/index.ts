import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, matchesKey, visibleWidth } from "@earendil-works/pi-tui";
import type { FullscreenShellContext } from "../../shared/fullscreen-layout.ts";
import { getGlobalSlot } from "../../shared/global-slot.ts";
import { getActiveHostRuntime } from "../../shared/host-runtime.ts";
import { createHoverPopupController } from "../../shared/hover-popup.ts";
import { t } from "../../shared/i18n.ts";
import { hasBlockingModalOverlay } from "../../shared/modal-card.ts";
import { loadPiUiUserConfig, updatePiUiUserConfig } from "../../shared/pi-ui-config.ts";
import type { IndexedTurn, TranscriptTurnIndex } from "../../shared/turn-index.ts";
import {
	OutlinePreviewPopup,
	OutlineRailComponent,
	RAIL_WIDTH,
	wrapPreviewLines,
	type RailHit,
} from "./rail-view.ts";

interface OutlineSettings {
	enabled: boolean;
}

const OUTLINE_SETTINGS_KEY = Symbol.for("conarti.pi-ui.outline-settings.v1");

export function getOutlineSettings(): OutlineSettings {
	return getGlobalSlot(OUTLINE_SETTINGS_KEY, () => ({ enabled: true }));
}

export function createOutlineRailSlot(
	ctx: ExtensionContext,
	shell: FullscreenShellContext,
	turnIndex: TranscriptTurnIndex,
): OutlineRailComponent & { dispose(): void } {
	const settings = getOutlineSettings();
	const popup = new OutlinePreviewPopup(shell.theme);
	let railRef: OutlineRailComponent | undefined;

	const popupController = createHoverPopupController({
		id: "outlineRail.preview",
		onDismiss: () => railRef?.clearHover(true),
	});

	const hidePopup = (fromRender = false) => {
		popupController.hide({ fromRender, requestRender: !fromRender });
	};

	const updatePopup = (
		hit: RailHit | undefined,
		turn: IndexedTurn | undefined,
		screenY: number,
		fromRender = false,
	) => {
		const geo = rail.geometry;
		if (!hit || !turn || !geo || hasBlockingModalOverlay(shell.tui)) {
			hidePopup(fromRender);
			return;
		}
		const termCols = shell.tui.terminal?.columns ?? 80;
		const termRows = shell.tui.terminal?.rows ?? 30;
		const viewportRows = shell.scroll.viewportHeight || termRows;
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
		popup.time = formattedTime;
		popup.preview = previewSource;
		popupController.show(
			shell.tui,
			popup,
			{
				col: Math.max(1, termCols - RAIL_WIDTH - cardW - 1),
				row: Math.max(0, Math.min(screenY - Math.floor(cardH / 2), maxRow)),
				width: cardW,
				height: cardH,
			},
			{
				key: turn.id,
				dismissOnPrimaryScroll: true,
				fromRender,
			},
		);
	};

	const rail = new OutlineRailComponent(
		shell.tui,
		shell.scroll,
		shell.theme,
		turnIndex,
		() => settings.enabled,
		updatePopup,
		(_turn, turnIdx, direction) => {
			hidePopup();
			turnIndex.jumpToTurn(turnIdx, { direction });
		},
	);
	railRef = rail;

	const unsubscribeEscape = ctx.ui.onTerminalInput((data) => {
		if (!popupController.isShowing) return;
		const blocked = hasBlockingModalOverlay(shell.tui);
		if (!blocked && (isKeyRelease(data) || !matchesKey(data, "escape"))) return;
		rail.clearHover(true);
		shell.requestRender();
		return blocked ? undefined : { consume: true };
	});

	return Object.assign(rail, {
		dispose() {
			unsubscribeEscape();
			popupController.dispose();
		},
	});
}

export function registerOutlineCommands(pi: ExtensionAPI, requestRender: () => void): void {
	const toggle = (ctx: ExtensionContext) => {
		if (ctx.mode !== "tui") {
			ctx.ui.notify(t("outline.fullscreenOnly"), "warning");
			return;
		}
		const settings = getOutlineSettings();
		settings.enabled = !settings.enabled;
		getActiveHostRuntime()?.scroll?.invalidate?.();
		requestRender();
		ctx.ui.notify(
			t("outline.toggled", { state: settings.enabled ? t("state.shown") : t("state.hidden") }),
			"info",
		);
	};

	pi.registerShortcut("ctrl+alt+o", {
		description: t("outline.shortcut"),
		handler: async (ctx) => toggle(ctx),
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
			toggle(ctx);
		},
	});
}
