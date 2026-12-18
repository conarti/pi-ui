import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { stopAllAnimations } from "../../shared/animation-scheduler.ts";
import { clearHoverExcept } from "../../shared/runtime-hooks.ts";
import { readSessionEntriesSnapshot } from "../../shared/turn-session.ts";
import { hideLinkTargetPopup } from "./link-target-popup.ts";
import { clearMarkdownCopyTimers, installMarkdownCardsAndHeadings } from "./markdown-cards.ts";
import { registerInlineSkillExpansion } from "./skill-expansion.ts";
import { hideSkillPreviewPopup, toggleSkillPreviewPopup } from "./skill-popup.ts";
import { registerSkillTool } from "./skill-tool.ts";
import {
	clearRecordedThinkingTimings,
	getMeasuredThinkingDurations,
	installAssistantTranscriptBlocks,
	isThinkingBlock,
	noteThinkingTurnStart,
	observeAssistantThinkingMessage,
	resetGlobalThinkingExpandState,
	restoreThinkingDurations,
	stopThinkingWave,
	THINKING_DURATION_ENTRY,
} from "./thinking-block.ts";
import {
	clearUserPromptCopyTimers,
	installUserPromptCards,
	renderUserPromptCardLines,
	type PromptPillHitTarget,
} from "./user-prompt.ts";

export {
	isThinkingBlock,
	renderUserPromptCardLines,
	toggleSkillPreviewPopup,
	type PromptPillHitTarget,
};

export function registerTranscriptFeature(pi: ExtensionAPI): void {
	installMarkdownCardsAndHeadings();
	installUserPromptCards();
	installAssistantTranscriptBlocks();
	registerInlineSkillExpansion(pi);
	registerSkillTool(pi);

	pi.on("session_start", async (event, ctx) => {
		hideSkillPreviewPopup();
		hideLinkTargetPopup();
		if (event.reason !== "reload") {
			clearRecordedThinkingTimings();
			resetGlobalThinkingExpandState();
		}
		if (ctx.mode === "tui" && ctx.hasUI) {
			restoreThinkingDurations(readSessionEntriesSnapshot(ctx.sessionManager));
		}
	});

	pi.on("agent_start", async () => {
		noteThinkingTurnStart();
	});

	pi.on("turn_start", async () => {
		noteThinkingTurnStart();
	});

	pi.on("message_start", async (event) => {
		observeAssistantThinkingMessage(event.message, true);
	});

	pi.on("message_update", async (event) => {
		observeAssistantThinkingMessage(event.message, true, event.assistantMessageEvent);
	});

	pi.on("message_end", async (event) => {
		observeAssistantThinkingMessage(event.message, false);
	});

	pi.on("turn_end", (event, ctx) => {
		if (ctx.mode !== "tui" || event.message.role !== "assistant") return;
		const durations = getMeasuredThinkingDurations(event.message);
		if (durations) pi.appendEntry(THINKING_DURATION_ENTRY, durations);
	});

	pi.on("agent_end", async () => {
		stopThinkingWave();
		stopAllAnimations();
	});

	pi.on("agent_settled", async () => {
		stopThinkingWave();
		stopAllAnimations();
	});

	pi.on("session_shutdown", async () => {
		hideSkillPreviewPopup();
		hideLinkTargetPopup();
		stopThinkingWave();
		stopAllAnimations();
		clearRecordedThinkingTimings();
		resetGlobalThinkingExpandState();
		clearUserPromptCopyTimers();
		clearMarkdownCopyTimers();
		clearHoverExcept(undefined);
	});
}
