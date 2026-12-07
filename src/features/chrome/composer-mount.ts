import type {
	AppKeybinding,
	ExtensionAPI,
	ExtensionContext,
	KeybindingsManager,
} from "@earendil-works/pi-coding-agent";
import type { EditorTheme, TUI } from "@earendil-works/pi-tui";
import { hasSessionAction, registerSessionActions } from "../../shared/ui-action-bridge.ts";
import { PI_UI_OWNER_ID, registerSlotOwnershipChangeListener } from "../slot-arbitration/index.ts";
import {
	getActiveComposerEditor,
	PiUiComposerEditor,
	setActiveComposerEditor,
	type PiUiComposerDeps,
} from "./composer.ts";
import * as ei from "./composer-editor-internals.ts";
import { installMidTurnQueueUi } from "./mid-turn-queue.ts";
import { bindComposerWorkingIndicator } from "./working-indicator.ts";

export function mountComposer(pi: ExtensionAPI, ctx: ExtensionContext): void {
	if (ctx.mode !== "tui" || !ctx.hasUI) return;
	installMidTurnQueueUi(() => ctx.ui.theme);
	bindComposerWorkingIndicator(ctx);

	let disposeComposerActions: (() => void) | undefined;
	const clearComposerActions = () => {
		disposeComposerActions?.();
		disposeComposerActions = undefined;
	};

	const previousFactory = ei.resolveUpstreamEditorFactory(pi, ctx);
	const factory: NonNullable<ei.EditorFactory> = (
		tui: TUI,
		editorTheme: EditorTheme,
		keybindings: KeybindingsManager,
	) => {
		clearComposerActions();
		const deps: PiUiComposerDeps = { pi, ctx, getTheme: () => ctx.ui.theme };
		const existing = previousFactory?.(tui, editorTheme, keybindings);
		const editor =
			existing instanceof PiUiComposerEditor
				? (existing.updateDeps(deps), existing)
				: new PiUiComposerEditor(tui, editorTheme, keybindings, deps);
		setActiveComposerEditor(editor);
		const disposeActions = registerSessionActions({
			...(hasSessionAction("requestRender") ? {} : { requestRender: () => tui.requestRender() }),
			runAppAction: (actionId: string): boolean => {
				const handler = editor.actionHandlers.get(actionId as AppKeybinding);
				if (typeof handler === "function") {
					handler();
					return true;
				}
				return false;
			},
		});
		disposeComposerActions = disposeActions;
		editor.bindSessionActions(disposeActions);
		return editor;
	};
	ei.tagComposerFactoryOrigin(factory, previousFactory);

	registerSlotOwnershipChangeListener("composer.editorSlot", (slotId, ownerId) => {
		if (slotId !== "editor") return;
		if (ownerId !== PI_UI_OWNER_ID) {
			clearComposerActions();
			getActiveComposerEditor()?.dispose();
			setActiveComposerEditor(undefined);
		}
	});
	ctx.ui.setEditorComponent(factory);
}
