import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { t } from "../../shared/i18n.ts";
import { loadPiUiUserConfig } from "../../shared/pi-ui-config.ts";
import {
	COMMAND_PALETTE_CHORD,
	deriveExtensionOwnerId,
	markPiUiCommandHandler,
	normalizeSlotOwnerId,
	PI_UI_OWNER_ID,
} from "./capabilities.ts";
import {
	applySlotOwners,
	clearAllSlotOwners,
	dispatchLocalShortcut,
	getContendedSlots,
	installSlotArbitration,
	isSlotOwnedByPiUi,
	registerSlotOwnershipChangeListener,
	showSlotArbitrationModal,
} from "./engine.ts";
import { installRunnerAdapterHooks } from "./runner-adapter.ts";
import {
	installExternalSuggestionApiGuard,
	installQuoteBlocksApiGuard,
	isSupersededExtension,
	isSupersededExternalSuggestionExtension,
	isSupersededWidget,
	markOwnedEntryRenderer,
	scrubExternalQuoteBlocksUi,
	withConartiInternalRegistration,
	type ExternalSuggestionSupersederHandle,
} from "./superseded-extensions.ts";

export {
	COMMAND_PALETTE_CHORD,
	deriveExtensionOwnerId,
	dispatchLocalShortcut,
	isSlotOwnedByPiUi,
	isSupersededExtension,
	isSupersededExternalSuggestionExtension,
	isSupersededWidget,
	markOwnedEntryRenderer,
	normalizeSlotOwnerId,
	PI_UI_OWNER_ID,
	registerSlotOwnershipChangeListener,
	scrubExternalQuoteBlocksUi,
	showSlotArbitrationModal,
	withConartiInternalRegistration,
	type ExternalSuggestionSupersederHandle,
};

function notifySavedSlotOwners(ctx: ExtensionContext): void {
	const pairs = Object.entries(loadPiUiUserConfig().slotOwners);
	ctx.ui.notify(
		pairs.length === 0
			? t("slots.empty")
			: t("slots.status", {
					entries: pairs.map(([slot, owner]) => `${slot}=${owner}`).join(", "),
				}),
		"info",
	);
}

async function handleSlotsCommand(args: string, ctx: ExtensionContext): Promise<void> {
	const trimmed = args.trim();
	const parts = trimmed ? trimmed.split(/\s+/) : [];
	const sub = parts[0]?.toLowerCase() ?? "";

	if (sub === "") {
		if (ctx.mode === "tui" && ctx.hasUI) {
			await showSlotArbitrationModal(ctx, undefined, "manage");
			return;
		}
		notifySavedSlotOwners(ctx);
		return;
	}

	if (sub === "status") {
		notifySavedSlotOwners(ctx);
		return;
	}

	if (sub === "clear" || sub === "reset") {
		clearAllSlotOwners();
		ctx.ui.notify(t("slots.cleared"), "info");
		return;
	}

	if (parts.length === 2) {
		const [slot, owner] = parts as [string, string];
		applySlotOwners({ [slot]: owner });
		ctx.ui.notify(t("slots.updated", { slot, owner }), "info");
		return;
	}

	ctx.ui.notify(t("slots.usage"), "warning");
}

function completeSlotsCommand(prefix: string): Array<{ value: string; label: string }> | null {
	const typed = prefix.trimStart().toLowerCase();
	const choices = ["status", "clear", ...getContendedSlots().map((slot) => slot.slotId)];
	const items = choices
		.filter((choice) => choice.toLowerCase().startsWith(typed) && choice !== typed.trimEnd())
		.map((choice) => ({ value: choice, label: choice }));
	return items.length > 0 ? items : null;
}

export function installExternalSuggestionSuperseder(
	pi: ExtensionAPI,
	onApiSuperseded?: () => void,
): ExternalSuggestionSupersederHandle {
	installRunnerAdapterHooks();
	return installExternalSuggestionApiGuard(pi, onApiSuperseded);
}

export function installQuoteBlocksSuperseder(pi: ExtensionAPI): void {
	installRunnerAdapterHooks();
	installQuoteBlocksApiGuard(pi);
}

export function registerSlotArbitrationFeature(pi: ExtensionAPI): void {
	installSlotArbitration();

	pi.registerCommand("slots", {
		description: t("slots.command"),
		getArgumentCompletions: completeSlotsCommand,
		handler: markPiUiCommandHandler(handleSlotsCommand),
	});
}
