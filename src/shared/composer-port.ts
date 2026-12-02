import type { Component, Focusable, TUI } from "@earendil-works/pi-tui";
import { getGlobalSlot } from "./global-slot.ts";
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

const PRIMARY_HOOK_KEY = "__primary__";
const COMPOSER_HOOKS_REGISTRY_KEY = Symbol.for("conarti.pi-ui.composer-hooks-registry.v1");
const ACTIVE_COMPOSER_KEY = Symbol.for("conarti.pi-ui.active-composer.v2");

function getComposerHooksRegistry(): Map<string, ComposerHooks> {
	return getGlobalSlot(COMPOSER_HOOKS_REGISTRY_KEY, () => new Map<string, ComposerHooks>());
}

function getActiveComposerSlot(): { editor?: ComposerEditorPort } {
	return getGlobalSlot(ACTIVE_COMPOSER_KEY, () => ({}));
}

export function getActiveComposerEditor<
	TEditor extends ComposerEditorPort = ComposerEditorPort,
>(): TEditor | undefined {
	return getActiveComposerSlot().editor as TEditor | undefined;
}

export function setActiveComposerEditor(editor: ComposerEditorPort | undefined): void {
	getActiveComposerSlot().editor = editor;
}

export function registerComposerHooks<TEditor extends ComposerEditorPort = ComposerEditorPort>(
	hooks: ComposerHooks<TEditor> | undefined,
): void {
	const registry = getComposerHooksRegistry();
	if (hooks) {
		registry.set(PRIMARY_HOOK_KEY, hooks as ComposerHooks);
	} else {
		registry.delete(PRIMARY_HOOK_KEY);
	}
}

export function getComposerHooks<
	TEditor extends ComposerEditorPort = ComposerEditorPort,
>(): ComposerHooks<TEditor> | undefined {
	return getComposerHooksRegistry().get(PRIMARY_HOOK_KEY) as ComposerHooks<TEditor> | undefined;
}

export function registerFeatureComposerHooks<
	TEditor extends ComposerEditorPort = ComposerEditorPort,
>(featureId: string, hooks: ComposerHooks<TEditor> | undefined): void {
	const registry = getComposerHooksRegistry();
	if (hooks) {
		registry.set(featureId, hooks as ComposerHooks);
	} else {
		registry.delete(featureId);
	}
}

export function listAllComposerHooks(): ComposerHooks[] {
	const registry = getComposerHooksRegistry();
	const primary = registry.get(PRIMARY_HOOK_KEY);
	const ordered: ComposerHooks[] = primary ? [primary] : [];
	for (const [key, value] of registry.entries()) {
		if (key !== PRIMARY_HOOK_KEY) {
			ordered.push(value);
		}
	}
	return ordered;
}

function someComposerHook(predicate: (hook: ComposerHooks) => boolean | undefined): boolean {
	for (const hook of listAllComposerHooks()) {
		if (predicate(hook)) return true;
	}
	return false;
}

function forEachComposerHook(visitor: (hook: ComposerHooks) => void): void {
	for (const hook of listAllComposerHooks()) {
		visitor(hook);
	}
}

export function dispatchComposerInterceptInput(
	data: string,
	editor: ComposerEditorPort,
): boolean {
	return someComposerHook((hook) => hook.interceptInput?.(data, editor));
}

export function dispatchComposerEmptyDraftInput(
	data: string,
	editor: ComposerEditorPort,
): boolean {
	return someComposerHook((hook) => hook.interceptEmptyDraftInput?.(data, editor));
}

export function resolveComposerEmptyPlaceholder(editor: ComposerEditorPort): string | undefined {
	for (const hook of listAllComposerHooks()) {
		const candidate = hook.getEmptyPlaceholder?.(editor);
		if (candidate) {
			return candidate;
		}
	}
	return undefined;
}

export function dispatchComposerEmptyPlaceholderClick(editor: ComposerEditorPort): boolean {
	return someComposerHook((hook) => hook.onEmptyPlaceholderClick?.(editor));
}

export function hasComposerDraftAttachments(): boolean {
	return someComposerHook((hook) => hook.hasDraftAttachments?.());
}

export function dispatchComposerDraftChanged(text: string, editor: ComposerEditorPort): void {
	forEachComposerHook((hook) => hook.onDraftChanged?.(text, editor));
}

export function dispatchComposerPointerOrCursorChange(
	info: ComposerPointerInfo,
	editor: ComposerEditorPort,
): void {
	forEachComposerHook((hook) => hook.onPointerOrCursorChange?.(info, editor));
}
