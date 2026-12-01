export {
	buildWaveIndicator,
	COMPOSER_PLACEHOLDER,
	computeComposerMaxVisibleLines,
	getActiveComposerEditor,
	getComposerHooks,
	mountComposer,
	PiUiComposerEditor,
	registerComposerHooks,
	registerFeatureComposerHooks,
	setActiveComposerEditor,
	type ComposerEditorPort,
	type ComposerHooks,
	type ComposerPointerInfo,
	type ComposerTransientHint,
	type ComposerTransientHintKind,
	type ComposerVisualSlice,
	type PiUiComposerDeps,
} from "./composer.ts";
export {
	closeActiveComposerPopover,
	getActiveComposerPopoverKind,
	openComposerPopover,
	type ComposerPopoverKind,
} from "./composer-popovers.ts";
export {
	createPinnedSessionHeaderSlot,
	mountSessionHeader,
} from "./header.ts";
export {
	installExtensionWidgetMargins,
	resetMidTurnQueueUi,
} from "./mid-turn-queue.ts";
export {
	disposeShortcutsBar,
	mountShortcutsBar,
	setParkedAskUserController,
	syncShortcutsBar,
} from "./shortcuts-bar.ts";
export {
	registerComposerWorkingAnimation,
	restoreDefaultWorkingIndicator,
	setComposerWorkingSuppressed,
} from "./working-indicator.ts";
