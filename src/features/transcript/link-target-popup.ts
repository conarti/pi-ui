import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { getActiveGlobalTheme } from "../../shared/ansi.ts";
import { getGlobalSlot } from "../../shared/global-slot.ts";
import { copyToClipboard, resolveActiveExternalOpener } from "../../shared/host-os-adapters.ts";
import { getActiveHostRuntime } from "../../shared/host-runtime.ts";
import {
	createClickedHoverPopup,
	createFramedHoverPopupComponent,
	measureFramedHoverPopupSize,
	type FramedHoverPopupSpec,
} from "../../shared/hover-popup.ts";
import { t } from "../../shared/i18n.ts";
import type { InspectableLinkTarget } from "../../shared/link-targets.ts";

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

function createLinkPopupComponent(dismiss: () => void) {
	let currentTarget: InspectableLinkTarget | undefined;
	let targetRows = 3;

	const buildSpec = (textWidth: number): FramedHoverPopupSpec | undefined => {
		const target = currentTarget;
		if (!target) return undefined;
		return {
			rows: wrapTextWithAnsi(target.displayTarget, textWidth).map((text) => ({ text })),
			maxVisibleContentRows: targetRows,
			formatScrollStatus: () => t("transcript.popup.scrollHint"),
			actions: [
				{
					id: "open",
					label: t("transcript.action.open"),
					tone: "accent",
					hoverStyle: "badge",
					onClick: () => {
						dismiss();
						openInspectableLinkTarget(target);
					},
				},
				{
					id: "copy",
					label: t("transcript.action.copy"),
					tone: "accent",
					hoverStyle: "badge",
					onClick: () => {
						copyToClipboard(target.copyText);
						dismiss();
					},
				},
			],
		};
	};

	const card = createFramedHoverPopupComponent({
		getTheme: () => getActiveGlobalTheme(getActiveHostRuntime()?.theme()),
		onDismiss: dismiss,
		requestRender: () => getActiveHostRuntime()?.tui?.requestRender(),
		buildSpec,
	});

	return Object.assign(card, {
		setTarget(target: InspectableLinkTarget) {
			currentTarget = target;
			card.reset();
		},
		computeDimensions(termCols: number, termRows: number): { width: number; height: number } {
			targetRows = Math.max(1, Math.min(8, termRows - 6));
			return measureFramedHoverPopupSize({
				minWidth: 24,
				maxWidth: Math.max(12, Math.min(72, termCols - 4)),
				buildSpec,
			});
		},
	});
}

function resolveLinkPopupController() {
	return getGlobalSlot(LINK_POPUP_SLOT_KEY, () =>
		createClickedHoverPopup("linkTarget.popup", createLinkPopupComponent, { x: 2, y: 1 }),
	);
}

export function hideLinkTargetPopup(): void {
	resolveLinkPopupController().hide();
}

export function toggleLinkTargetPopup(
	target: InspectableLinkTarget,
	screenX: number,
	screenY: number,
): void {
	const runtime = getActiveHostRuntime();
	resolveLinkPopupController().toggle(
		runtime?.tui,
		`${target.kind}:${target.copyText}`,
		screenX,
		screenY,
		(popup) => popup.setTarget(target),
	);
}
