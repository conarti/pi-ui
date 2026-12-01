import type { Component, Focusable, TUI } from "@earendil-works/pi-tui";
import { t } from "./i18n.ts";

export const COMPOSER_PLACEHOLDER = t("composer.placeholder");

export interface ComposerPointerInfo {
	readonly hovered: boolean;
	readonly mouseX?: number;
	readonly mouseY?: number;
	readonly screenX?: number;
	readonly screenY?: number;
	readonly width?: number;
}

export interface ComposerVisualSlice {
	readonly logicalLineIndex: number;
	readonly logicalLine: string;
	readonly startCol: number;
	readonly length: number;
	readonly cursorLine: number;
	readonly cursorCol: number;
}

/**
 * Узкий межмодульный интерфейс активного редактора Composer (ADR-0010),
 * позволяющий соседним фичам (`prompt-chips`, `prompt-suggestion`, `quotes`)
 * работать с черновиком без импорта реализации `src/features/chrome/composer.ts`.
 */
export interface ComposerEditorPort extends Component, Focusable {
	getTui(): TUI;
	getText(): string;
	setText(text: string): void;
	insertTextAtCursor(text: string): void;
	insertTextWithUndoSnapshot(text: string, preCapturedSnapshot?: unknown): void;
	insertChipTokenWithAutoSpaces(
		token: string,
		preCapturedSnapshot?: unknown,
		options?: { readonly trailingSpace?: boolean },
	): void;
	setTextWithUndoSnapshot(text: string, preCapturedSnapshot?: unknown): void;
	acceptTextWithUndoSnapshot(text: string): void;
	clearDraftWithUndo(): void;
	performUndo(): void;
	isSessionIdle(): boolean;
	isDraftCompletelyEmpty(): boolean;
	isShowingAutocomplete(): boolean;
	matchesKeybinding(data: string, action: string): boolean;
	handleInput(data: string): void;
	getRenderedBoxHeight(): number;
	clearPopoverHoverState(): void;
	addToHistory?(text: string): void;
	getTransientHint(): { readonly kind: string; readonly text: string } | undefined;
	triggerMidTurnAction(action: "steer" | "queue" | "send-now"): void;
	getCharBeforeCursor(): string;
	getCharAfterCursor(): string;
	getVisualSlice(visualLineIndex: number, totalWidth?: number): ComposerVisualSlice | undefined;
	findSpanColumnAtMouse<TSpan extends { readonly start: number; readonly end: number }>(
		mouseX: number,
		mouseY: number,
		totalWidth: number,
		findSpans: (logicalLine: string) => ReadonlyArray<TSpan>,
	): { readonly span: TSpan; readonly col: number; readonly rowOffset: number } | undefined;
	findSpanColumnAtCursor<TSpan extends { readonly start: number; readonly end: number }>(
		totalWidth: number,
		findSpans: (logicalLine: string) => ReadonlyArray<TSpan>,
	): { readonly span: TSpan; readonly col: number; readonly rowOffset: number } | undefined;
	syncDraftLinesWithCursor(
		syncFn: (
			lines: string[],
			cursorLine: number,
			cursorCol: number,
		) => { lines: string[]; cursorLine: number; cursorCol: number; changed: boolean },
	): string | undefined;
	dispose(): void;
}

export interface ComposerHooks<TEditor extends ComposerEditorPort = ComposerEditorPort> {
	interceptInput?(data: string, editor: TEditor): boolean;
	interceptEmptyDraftInput?(data: string, editor: TEditor): boolean;
	getEmptyPlaceholder?(editor: TEditor): string | undefined;
	onEmptyPlaceholderClick?(editor: TEditor): boolean;
	hasDraftAttachments?(): boolean;
	transformPaste?(pastedText: string, editor: TEditor): string | undefined;
	findAtomicTokenSpans?(
		text: string,
		editor: TEditor,
	): ReadonlyArray<{ start: number; end: number }>;
	decorateRenderedLine?(line: string, visualLineIndex: number, editor: TEditor): string;
	onDraftChanged?(text: string, editor: TEditor): void;
	onPointerOrCursorChange?(info: ComposerPointerInfo, editor: TEditor): void;
	captureUndoState?(editor: TEditor): unknown;
	restoreUndoState?(snapshot: unknown, editor: TEditor): void;
}

const COMPOSER_HOOKS_KEY = Symbol.for("conarti.pi-ui.composer-hooks.v1");
const COMPOSER_FEATURE_HOOKS_KEY = Symbol.for("conarti.pi-ui.composer-feature-hooks.v1");
const ACTIVE_COMPOSER_KEY = Symbol.for("conarti.pi-ui.active-composer.v1");

function getFeatureComposerHooksMap(): Map<string, ComposerHooks> {
	const g = globalThis as Record<symbol, Map<string, ComposerHooks> | undefined>;
	if (!g[COMPOSER_FEATURE_HOOKS_KEY]) {
		g[COMPOSER_FEATURE_HOOKS_KEY] = new Map();
	}
	return g[COMPOSER_FEATURE_HOOKS_KEY]!;
}

export function getActiveComposerEditor<
	TEditor extends ComposerEditorPort = ComposerEditorPort,
>(): TEditor | undefined {
	return (globalThis as Record<symbol, TEditor | undefined>)[ACTIVE_COMPOSER_KEY];
}

export function setActiveComposerEditor(editor: ComposerEditorPort | undefined): void {
	(globalThis as Record<symbol, ComposerEditorPort | undefined>)[ACTIVE_COMPOSER_KEY] = editor;
}

export function registerComposerHooks<TEditor extends ComposerEditorPort = ComposerEditorPort>(
	hooks: ComposerHooks<TEditor> | undefined,
): void {
	(globalThis as Record<symbol, ComposerHooks | undefined>)[COMPOSER_HOOKS_KEY] = hooks as
		| ComposerHooks
		| undefined;
}

export function getComposerHooks<
	TEditor extends ComposerEditorPort = ComposerEditorPort,
>(): ComposerHooks<TEditor> | undefined {
	return (globalThis as Record<symbol, ComposerHooks<TEditor> | undefined>)[COMPOSER_HOOKS_KEY];
}

export function registerFeatureComposerHooks<
	TEditor extends ComposerEditorPort = ComposerEditorPort,
>(featureId: string, hooks: ComposerHooks<TEditor> | undefined): void {
	const map = getFeatureComposerHooksMap();
	if (hooks) {
		map.set(featureId, hooks as ComposerHooks);
	} else {
		map.delete(featureId);
	}
}

export function listAllComposerHooks(): ComposerHooks[] {
	const primary = getComposerHooks();
	const extras = [...getFeatureComposerHooksMap().values()];
	return primary ? [primary, ...extras] : extras;
}
