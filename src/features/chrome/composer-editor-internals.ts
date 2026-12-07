import type { ExtensionContext, KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import { Editor, type Component, type TUI } from "@earendil-works/pi-tui";
import {
	dispatchComposerDraftChanged,
	dispatchComposerInterceptInput,
	getComposerHooks,
	type ComposerEditorPort,
	type ComposerPointerInfo,
} from "../../shared/composer-port.ts";
import { resolveComponentScreenY } from "../../shared/host-tui-tree.ts";
import {
	computeAtomicChipSpaceCollapseDelete,
	computeAtomicWordBackwardStep,
	computeAtomicWordForwardStep,
	mergeAtomicTokenSegments,
	type AtomicTokenSpan,
} from "./composer-atomic-nav.ts";
import {
	findCrystallizedComposerSkillSpans,
	mergeSortedAtomicTokenSpans,
	resolveComposerSkillTokenName,
	styleComposerSkillToken,
	type EditingSkillTokenRange,
} from "./composer-skill-chips.ts";
import {
	buildComposerVisualSlice,
	decorateComposerVisualSliceWithAtomicTokens,
	resolveComposerAtomicTokenHits,
	splitInPasteChunkAtEndMarker,
	type ChromeComposerAccess,
	type ComposerPointerSnapshot,
	type ComposerVisualLineEntry,
} from "./composer-draft-core.ts";
import {
	fitExactComposerWidth,
	renderComposerLayoutLineWithCursor,
	type ComposerLayoutLine,
	type ComposerWorkingIndicatorProbe,
} from "./composer-frame.ts";

export interface EditorDraftState {
	lines: string[];
	cursorLine: number;
	cursorCol: number;
}

export interface EditorUndoStackLike {
	readonly length: number;
	clear?: () => void;
}

export interface ComposerRedoEntry {
	readonly lines: string[];
	readonly cursorLine: number;
	readonly cursorCol: number;
	readonly chipSnapshot: unknown;
}

export interface ComposerUndoBridge {
	readonly undoSnapshots: unknown[];
	readonly redoStack: ComposerRedoEntry[];
	getPendingUndoCapture(): { hasValue: boolean; value: unknown } | undefined;
	clearPendingUndoCapture(): void;
	isApplyingRedo(): boolean;
	isRestoringUndo(): boolean;
	setRestoringUndo(value: boolean): void;
	resetAcceptedSuggestionUndo(): void;
	onModelCommand(): void;
	onThinkingCommand(): void;
	onMidTurnSubmitFallback?(trimmedText: string): boolean;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function isEditorDraftState(value: unknown): value is EditorDraftState {
	return (
		isObjectRecord(value) &&
		Array.isArray(value.lines) &&
		typeof value.cursorLine === "number" &&
		typeof value.cursorCol === "number"
	);
}

function isUndoStackLike(value: unknown): value is EditorUndoStackLike {
	return isObjectRecord(value) && typeof value.length === "number";
}

function isKeybindingsLike(value: unknown): value is KeybindingsManager {
	return isObjectRecord(value) && typeof value.matches === "function";
}

function isAutocompleteListLike(value: unknown): value is { render(width: number): string[] } {
	return isObjectRecord(value) && typeof value.render === "function";
}

function readPrototypeMethod(name: string): ((...args: unknown[]) => unknown) | undefined {
	const raw: unknown = Reflect.get(Editor.prototype, name);
	return typeof raw === "function" ? (raw as (...args: unknown[]) => unknown) : undefined;
}

export function callBaseEditorSegment(
	editor: object,
	text: string,
	mode: "grapheme" | "word",
): Iterable<Intl.SegmentData> {
	const fn = readPrototypeMethod("segment");
	if (!fn) return [];
	return fn.call(editor, text, mode) as Iterable<Intl.SegmentData>;
}

export function callBaseEditorMoveWordBackwards(editor: object): void {
	readPrototypeMethod("moveWordBackwards")?.call(editor);
}

export function callBaseEditorMoveWordForwards(editor: object): void {
	readPrototypeMethod("moveWordForwards")?.call(editor);
}

export function callBaseEditorHandleInput(editor: object, data: string): void {
	readPrototypeMethod("handleInput")?.call(editor, data);
}

export function callBaseEditorHandlePaste(editor: object, pastedText: string): void {
	readPrototypeMethod("handlePaste")?.call(editor, pastedText);
}

export function callBaseEditorPushUndoSnapshot(editor: object): void {
	readPrototypeMethod("pushUndoSnapshot")?.call(editor);
}

export function callBaseEditorUndo(editor: object): void {
	readPrototypeMethod("undo")?.call(editor);
}

export function getEditorState(editor: object): EditorDraftState {
	const raw: unknown = Reflect.get(editor, "state");
	return isEditorDraftState(raw) ? raw : { lines: [""], cursorLine: 0, cursorCol: 0 };
}

export function getEditorScrollOffset(editor: object): number {
	const raw: unknown = Reflect.get(editor, "scrollOffset");
	return typeof raw === "number" ? raw : 0;
}

export function setEditorScrollOffset(editor: object, value: number): void {
	Reflect.set(editor, "scrollOffset", value);
}

export function getEditorLastWidth(editor: object): number | undefined {
	const raw: unknown = Reflect.get(editor, "lastWidth");
	return typeof raw === "number" ? raw : undefined;
}

export function setEditorLastWidth(editor: object, value: number): void {
	Reflect.set(editor, "lastWidth", value);
}

export function setEditorLastAction(editor: object, value: string | null): void {
	Reflect.set(editor, "lastAction", value);
}

export function isEditorInPaste(editor: object): boolean {
	return Boolean(Reflect.get(editor, "isInPaste"));
}

export function setEditorInPaste(editor: object, value: boolean): void {
	Reflect.set(editor, "isInPaste", value);
}

export function getEditorPasteBuffer(editor: object): string {
	const raw: unknown = Reflect.get(editor, "pasteBuffer");
	return typeof raw === "string" ? raw : "";
}

export function setEditorPasteBuffer(editor: object, value: string): void {
	Reflect.set(editor, "pasteBuffer", value);
}

export function getEditorKeybindings(editor: object): KeybindingsManager | undefined {
	const raw: unknown = Reflect.get(editor, "keybindings");
	return isKeybindingsLike(raw) ? raw : undefined;
}

export function getEditorUndoStack(editor: object): EditorUndoStackLike | undefined {
	const raw: unknown = Reflect.get(editor, "undoStack");
	return isUndoStackLike(raw) ? raw : undefined;
}

export function getEditorRenderedVisibleLineCount(editor: object): number | undefined {
	const raw: unknown = Reflect.get(editor, "renderedVisibleLineCount");
	return typeof raw === "number" ? raw : undefined;
}

export function setEditorRenderedVisibleLineCount(editor: object, value: number): void {
	Reflect.set(editor, "renderedVisibleLineCount", value);
}

export function setEditorRenderedAutocompleteHeight(editor: object, value: number): void {
	Reflect.set(editor, "renderedAutocompleteHeight", value);
}

export function callEditorSetCursorCol(editor: object, col: number): void {
	const fn: unknown = Reflect.get(editor, "setCursorCol");
	if (typeof fn === "function") {
		fn.call(editor, col);
	}
}

export function callEditorIsEmpty(editor: object): boolean {
	const fn: unknown = Reflect.get(editor, "isEditorEmpty");
	return typeof fn === "function" ? Boolean(fn.call(editor)) : false;
}

export function callEditorInsertTextAtCursor(editor: object, text: string): void {
	const fn: unknown = Reflect.get(editor, "insertTextAtCursor");
	if (typeof fn === "function") {
		fn.call(editor, text);
	}
}

export function callEditorPushUndoSnapshot(editor: object): void {
	const fn: unknown = Reflect.get(editor, "pushUndoSnapshot");
	if (typeof fn === "function") {
		fn.call(editor);
	}
}

export function callEditorUndo(editor: object): void {
	const fn: unknown = Reflect.get(editor, "undo");
	if (typeof fn === "function") {
		fn.call(editor);
	}
}

export function callEditorNormalizeText(editor: object, text: string): string {
	const fn: unknown = Reflect.get(editor, "normalizeText");
	if (typeof fn === "function") {
		const res: unknown = fn.call(editor, text);
		if (typeof res === "string") return res;
	}
	return text;
}

export function callEditorLayoutText(
	editor: object,
	contentWidth: number,
): ComposerLayoutLine[] | undefined {
	const fn: unknown = Reflect.get(editor, "layoutText");
	if (typeof fn !== "function") return undefined;
	const res: unknown = fn.call(editor, contentWidth);
	return Array.isArray(res) ? (res as ComposerLayoutLine[]) : undefined;
}

export function callEditorBuildVisualLineMap(
	editor: object,
	width: number,
): ComposerVisualLineEntry[] | undefined {
	const fn: unknown = Reflect.get(editor, "buildVisualLineMap");
	if (typeof fn !== "function") return undefined;
	const res: unknown = fn.call(editor, width);
	return Array.isArray(res) ? (res as ComposerVisualLineEntry[]) : undefined;
}

export function getEditorSegmentFn(
	editor: object,
): ((text: string) => Iterable<Intl.SegmentData>) | undefined {
	const fn: unknown = Reflect.get(editor, "segment");
	if (typeof fn !== "function") return undefined;
	return (text: string) => fn.call(editor, text, "grapheme") as Iterable<Intl.SegmentData>;
}

export function renderEditorAutocompleteLines(editor: object, width: number): string[] {
	const state: unknown = Reflect.get(editor, "autocompleteState");
	const list: unknown = Reflect.get(editor, "autocompleteList");
	if (!state || !isAutocompleteListLike(list)) return [];
	return list.render(width);
}

export function getEditorWorkingIndicatorProbe(editor: object): ComposerWorkingIndicatorProbe {
	const embed: unknown = Reflect.get(editor, "embedWorkingStatus");
	const indicator: unknown = Reflect.get(editor, "workingStatusIndicator");
	return {
		embedWorkingStatus: typeof embed === "boolean" ? embed : undefined,
		workingStatusIndicator: isObjectRecord(indicator)
			? (indicator as ComposerWorkingIndicatorProbe["workingStatusIndicator"])
			: undefined,
	};
}

function readEditorEditingSkillToken(editor: object): EditingSkillTokenRange | undefined {
	const getter = Reflect.get(editor, "getEditingSkillToken");
	if (typeof getter !== "function") return undefined;
	return Reflect.apply(getter, editor, []) as EditingSkillTokenRange | undefined;
}

export function findCombinedAtomicTokenSpans(
	editor: ComposerEditorPort,
	line: string,
	lineIndex?: number,
): readonly AtomicTokenSpan[] {
	const promptSpans = getComposerHooks()?.findAtomicTokenSpans?.(line, editor);
	const resolvedLineIndex =
		lineIndex !== undefined
			? lineIndex
			: (() => {
					const state = getEditorState(editor);
					return state.lines[state.cursorLine] === line ? state.cursorLine : undefined;
				})();
	const skillSpans = findCrystallizedComposerSkillSpans(
		line,
		resolvedLineIndex,
		readEditorEditingSkillToken(editor),
	);
	return mergeSortedAtomicTokenSpans(promptSpans, skillSpans);
}

function createAtomicWordMoveHandler(
	editor: ComposerEditorPort,
	direction: "backward" | "forward",
): () => void {
	const callBase =
		direction === "backward" ? callBaseEditorMoveWordBackwards : callBaseEditorMoveWordForwards;
	return (): void => {
		const state = getEditorState(editor);
		const line = state.lines[state.cursorLine] ?? "";
		const canScan = direction === "backward" ? state.cursorCol > 0 : state.cursorCol < line.length;
		const spans = canScan ? findCombinedAtomicTokenSpans(editor, line, state.cursorLine) : undefined;
		if (!spans || spans.length === 0) {
			callBase(editor);
			return;
		}
		const step =
			direction === "backward"
				? computeAtomicWordBackwardStep(line, state.cursorCol, spans)
				: computeAtomicWordForwardStep(line, state.cursorCol, spans);
		if (step.kind === "jump-to-span") {
			setEditorLastAction(editor, null);
			callEditorSetCursorCol(editor, step.targetCol);
			return;
		}
		const prevLineIdx = state.cursorLine;
		callBase(editor);
		if (state.cursorLine !== prevLineIdx) return;
		if ("minCol" in step && state.cursorCol < step.minCol) {
			callEditorSetCursorCol(editor, step.minCol);
		} else if ("maxCol" in step && state.cursorCol > step.maxCol) {
			callEditorSetCursorCol(editor, step.maxCol);
		}
	};
}

function installWordNavHooks(editor: ComposerEditorPort): void {
	Reflect.set(
		editor,
		"segment",
		(text: string, mode: "grapheme" | "word"): Iterable<Intl.SegmentData> => {
			const base = callBaseEditorSegment(editor, text, mode);
			const spans = findCombinedAtomicTokenSpans(editor, text);
			if (spans.length === 0) return base;
			return mergeAtomicTokenSegments(base, spans, text);
		},
	);

	Reflect.set(editor, "moveWordBackwards", createAtomicWordMoveHandler(editor, "backward"));
	Reflect.set(editor, "moveWordForwards", createAtomicWordMoveHandler(editor, "forward"));
}

function installPasteAndUndoHooks(
	editor: ChromeComposerAccess,
	bridge: ComposerUndoBridge,
	getHostOnChange: () => ((text: string) => void) | undefined,
): void {
	Reflect.set(editor, "handlePaste", (pastedText: string): void => {
		const hooks = getComposerHooks();
		const preCaptured = hooks?.captureUndoState ? hooks.captureUndoState(editor) : undefined;
		const transformed = hooks?.transformPaste?.(pastedText, editor);
		if (transformed !== undefined) {
			const spans = hooks?.findAtomicTokenSpans?.(transformed, editor);
			const isSingleChip =
				Boolean(spans && spans.length > 0) &&
				spans![0]!.start === 0 &&
				spans!.at(-1)!.end === transformed.length;
			if (isSingleChip) {
				editor.insertChipTokenWithAutoSpaces(transformed, preCaptured);
			} else {
				editor.insertTextWithUndoSnapshot(transformed, preCaptured);
			}
			return;
		}
		callBaseEditorHandlePaste(editor, pastedText);
	});

	Reflect.set(editor, "pushUndoSnapshot", (): void => {
		if (!bridge.isApplyingRedo()) {
			bridge.redoStack.length = 0;
		}
		const stackDepth = getEditorUndoStack(editor)?.length ?? 0;
		bridge.undoSnapshots.length = stackDepth;
		const pending = bridge.getPendingUndoCapture();
		const hooks = getComposerHooks();
		const snap = pending?.hasValue
			? pending.value
			: hooks?.captureUndoState
				? hooks.captureUndoState(editor)
				: undefined;
		bridge.clearPendingUndoCapture();
		bridge.undoSnapshots.push(snap);
		callBaseEditorPushUndoSnapshot(editor);
	});

	Reflect.set(editor, "undo", (): void => {
		const hooks = getComposerHooks();
		const state = getEditorState(editor);
		const beforeDepth = getEditorUndoStack(editor)?.length ?? 0;
		const preUndoEntry: ComposerRedoEntry = {
			lines: [...state.lines],
			cursorLine: state.cursorLine,
			cursorCol: state.cursorCol,
			chipSnapshot: hooks?.captureUndoState?.(editor),
		};
		bridge.setRestoringUndo(true);
		try {
			callBaseEditorUndo(editor);
		} finally {
			bridge.setRestoringUndo(false);
		}
		const afterDepth = getEditorUndoStack(editor)?.length ?? 0;
		if (afterDepth < beforeDepth) {
			bridge.redoStack.push(preUndoEntry);
			bridge.undoSnapshots.length = Math.min(bridge.undoSnapshots.length, beforeDepth);
			const snap = bridge.undoSnapshots.pop();
			bridge.undoSnapshots.length = afterDepth;
			if (hooks?.restoreUndoState && snap !== undefined) {
				hooks.restoreUndoState(snap, editor);
			}
			const beforeSyncText = editor.getText();
			dispatchComposerDraftChanged(beforeSyncText, editor);
			const afterSyncText = editor.getText();
			if (afterSyncText !== beforeSyncText) {
				getHostOnChange()?.(afterSyncText);
			}
		}
		if (callEditorIsEmpty(editor)) {
			bridge.resetAcceptedSuggestionUndo();
		}
	});
}

export function installComposerChipHooks(
	editor: ChromeComposerAccess,
	bridge: ComposerUndoBridge,
): void {
	let hostOnSubmit = Reflect.get(editor, "onSubmit") as ((text: string) => void) | undefined;
	let hostOnChange = Reflect.get(editor, "onChange") as ((text: string) => void) | undefined;

	installWordNavHooks(editor);
	installPasteAndUndoHooks(editor, bridge, () => hostOnChange);

	const undoStack = getEditorUndoStack(editor);
	if (undoStack && typeof undoStack.clear === "function") {
		const origClear = undoStack.clear.bind(undoStack);
		undoStack.clear = () => {
			bridge.undoSnapshots.length = 0;
			bridge.redoStack.length = 0;
			bridge.resetAcceptedSuggestionUndo();
			origClear();
		};
	}

	Object.defineProperty(editor, "onSubmit", {
		configurable: true,
		enumerable: true,
		get: () => (text: string) => {
			const trimmed = text.trim();
			if (trimmed === "/model") {
				editor.addToHistory?.(trimmed);
				editor.setText("");
				bridge.onModelCommand();
				return;
			}
			if (trimmed === "/thinking") {
				editor.addToHistory?.(trimmed);
				editor.setText("");
				bridge.onThinkingCommand();
				return;
			}
			if (trimmed.length > 0 && bridge.onMidTurnSubmitFallback?.(trimmed)) {
				return;
			}
			hostOnSubmit?.(text);
		},
		set: (fn: ((text: string) => void) | undefined) => {
			hostOnSubmit = fn;
		},
	});

	Object.defineProperty(editor, "onChange", {
		configurable: true,
		enumerable: true,
		get: () => (text: string) => {
			if (!bridge.isRestoringUndo()) {
				dispatchComposerDraftChanged(text, editor);
			}
			const currentText = editor.getText();
			if (currentText === "") {
				bridge.resetAcceptedSuggestionUndo();
			}
			hostOnChange?.(currentText);
		},
		set: (fn: ((text: string) => void) | undefined) => {
			hostOnChange = fn;
		},
	});
}

export interface ComposerBodyRenderPlan {
	readonly visibleBodyRawLines: string[];
	readonly visibleRows: number;
	readonly hiddenBelow: number;
	readonly autocompleteLines: string[];
	readonly totalVisualLineCount: number;
}

export function buildComposerBodyRenderPlan(params: {
	readonly editor: object;
	readonly innerWidth: number;
	readonly maxVisibleLines: number;
	readonly manualScrollActive: boolean;
	readonly focused: boolean;
	readonly renderBase: (width: number) => string[];
}): ComposerBodyRenderPlan {
	const { editor, innerWidth, maxVisibleLines, manualScrollActive, focused, renderBase } = params;
	const layoutWidth = Math.max(1, innerWidth - 1);
	const layoutLines = callEditorLayoutText(editor, layoutWidth);
	if (!layoutLines) {
		const baseLines = renderBase(innerWidth);
		const visibleRows =
			getEditorRenderedVisibleLineCount(editor) ?? Math.max(1, baseLines.length - 2);
		return {
			visibleBodyRawLines: baseLines.slice(1, 1 + visibleRows),
			visibleRows,
			hiddenBelow: 0,
			autocompleteLines: baseLines.slice(visibleRows + 2),
			totalVisualLineCount: Math.max(visibleRows, getEditorScrollOffset(editor) + visibleRows),
		};
	}

	setEditorLastWidth(editor, layoutWidth);
	const totalVisualLineCount = Math.max(1, layoutLines.length);
	const rawCursorIdx = layoutLines.findIndex((line) => line.hasCursor);
	const cursorLineIndex = rawCursorIdx === -1 ? 0 : rawCursorIdx;
	let scrollOffset = getEditorScrollOffset(editor);
	if (!manualScrollActive) {
		if (cursorLineIndex < scrollOffset) scrollOffset = cursorLineIndex;
		else if (cursorLineIndex >= scrollOffset + maxVisibleLines) {
			scrollOffset = cursorLineIndex - maxVisibleLines + 1;
		}
	}
	scrollOffset = Math.max(
		0,
		Math.min(scrollOffset, Math.max(0, layoutLines.length - maxVisibleLines)),
	);
	setEditorScrollOffset(editor, scrollOffset);

	const slice = layoutLines.slice(scrollOffset, scrollOffset + maxVisibleLines);
	const visibleRows = Math.max(1, slice.length);
	setEditorRenderedVisibleLineCount(editor, visibleRows);
	const segmentGraphemes = getEditorSegmentFn(editor);
	const visibleBodyRawLines = slice.map((layoutLine) =>
		renderComposerLayoutLineWithCursor({
			layoutLine,
			contentWidth: innerWidth,
			focused,
			segmentGraphemes,
		}),
	);
	const autocompleteLines = renderEditorAutocompleteLines(editor, innerWidth);
	setEditorRenderedAutocompleteHeight(editor, autocompleteLines.length);
	return {
		visibleBodyRawLines,
		visibleRows,
		hiddenBelow: Math.max(0, layoutLines.length - (scrollOffset + slice.length)),
		autocompleteLines,
		totalVisualLineCount,
	};
}

export function renderComposerCompactBox(params: {
	readonly editor: object;
	readonly width: number;
	readonly paintBorder: (s: string) => string;
	readonly renderBase: (width: number) => string[];
}): { readonly lines: string[]; readonly visCount: number } {
	const { editor, width, paintBorder: bLine, renderBase } = params;
	const innerW = Math.max(1, width - 2);
	const base = renderBase(Math.max(3, innerW));
	const visCount = getEditorRenderedVisibleLineCount(editor) ?? Math.max(1, base.length - 2);
	const lines: string[] = [`${bLine("╭")}${bLine("─".repeat(innerW))}${bLine("╮")}`];
	for (let i = 0; i < visCount; i += 1) {
		lines.push(`${bLine("│")}${fitExactComposerWidth(base[1 + i] ?? "", innerW)}${bLine("│")}`);
	}
	lines.push(`${bLine("╰")}${bLine("─".repeat(innerW))}${bLine("╯")}`);
	for (let idx = visCount + 2; idx < base.length; idx += 1) {
		lines.push(` ${fitExactComposerWidth(base[idx] ?? "", innerW)} `);
	}
	return { lines, visCount };
}

export function tryDeleteAtomicChipWithSpaceCollapse(params: {
	readonly editor: ComposerEditorPort;
	readonly direction: "backward" | "forward";
	readonly setPendingUndo: (val: { hasValue: boolean; value: unknown } | undefined) => void;
	readonly notifyChange: (text: string) => void;
}): boolean {
	const { editor, direction, setPendingUndo, notifyChange } = params;
	const hooks = getComposerHooks();
	const state = getEditorState(editor);
	const line = state.lines[state.cursorLine] ?? "";
	const spans = findCombinedAtomicTokenSpans(editor, line, state.cursorLine);
	if (spans.length === 0) return false;
	const edit = computeAtomicChipSpaceCollapseDelete(
		state.lines,
		state.cursorLine,
		state.cursorCol,
		direction,
		spans,
	);
	if (!edit) return false;

	setPendingUndo({ hasValue: true, value: hooks?.captureUndoState?.(editor) });
	try {
		callEditorPushUndoSnapshot(editor);
		state.lines = edit.nextLines;
		callEditorSetCursorCol(editor, edit.nextCursorCol);
		notifyChange(editor.getText());
	} finally {
		setPendingUndo(undefined);
	}
	return true;
}

export type EditorFactory = ReturnType<ExtensionContext["ui"]["getEditorComponent"]>;

const COMPOSER_FACTORY_ORIGIN = Symbol.for("conarti.pi-ui.composer-factory-origin.v1");
const UPSTREAM_EDITOR_FACTORIES = new WeakMap<object, EditorFactory>();

export function resolveUpstreamEditorFactory(
	pi: object,
	ctx: ExtensionContext,
): EditorFactory {
	if (UPSTREAM_EDITOR_FACTORIES.has(pi)) return UPSTREAM_EDITOR_FACTORIES.get(pi);
	const currentFactory = ctx.ui.getEditorComponent();
	const origin: unknown =
		typeof currentFactory === "function"
			? Reflect.get(currentFactory, COMPOSER_FACTORY_ORIGIN)
			: undefined;
	const previousFactory =
		typeof origin === "function" ? (origin as EditorFactory) : currentFactory;
	UPSTREAM_EDITOR_FACTORIES.set(pi, previousFactory);
	return previousFactory;
}

export function tagComposerFactoryOrigin(
	factory: NonNullable<EditorFactory>,
	previousFactory: EditorFactory,
): void {
	Reflect.set(factory, COMPOSER_FACTORY_ORIGIN, previousFactory);
}

export function performComposerRedo(params: {
	readonly editor: ComposerEditorPort;
	readonly entry: ComposerRedoEntry;
	readonly setPendingUndo: (val: { hasValue: boolean; value: unknown } | undefined) => void;
	readonly setFlags: (applyingRedo: boolean, restoringUndo: boolean) => void;
	readonly notifyChange: (text: string) => void;
}): void {
	const { editor, entry, setPendingUndo, setFlags, notifyChange } = params;
	const hooks = getComposerHooks();
	const state = getEditorState(editor);
	setFlags(true, true);
	try {
		setPendingUndo({ hasValue: true, value: hooks?.captureUndoState?.(editor) });
		callEditorPushUndoSnapshot(editor);
		state.lines = [...entry.lines];
		state.cursorLine = Math.max(0, Math.min(state.lines.length - 1, entry.cursorLine));
		const targetLine = state.lines[state.cursorLine] ?? "";
		callEditorSetCursorCol(editor, Math.max(0, Math.min(targetLine.length, entry.cursorCol)));
		if (hooks?.restoreUndoState && entry.chipSnapshot !== undefined) {
			hooks.restoreUndoState(entry.chipSnapshot, editor);
		}
		dispatchComposerDraftChanged(editor.getText(), editor);
		notifyChange(editor.getText());
	} finally {
		setPendingUndo(undefined);
		setFlags(false, false);
	}
}

function resolveComposerTopRow(
	tui: TUI | undefined,
	editor: Component,
	renderedBoxHeight: number,
	pointer?: ComposerPointerSnapshot,
): number {
	const fromLayout = resolveComponentScreenY(tui, editor);
	if (fromLayout !== undefined) return fromLayout;
	if (pointer?.screenY !== undefined) {
		return Math.max(0, pointer.screenY - pointer.y);
	}
	const termRows = tui?.terminal?.rows ?? 30;
	return Math.max(0, termRows - renderedBoxHeight - 1);
}

export function decorateComposerBodyLine(params: {
	readonly editor: ComposerEditorPort;
	readonly rawLine: string;
	readonly visualIdx: number;
	readonly visualLines: readonly ComposerVisualLineEntry[];
	readonly theme: Theme;
}): string {
	const hooks = getComposerHooks();
	const state = getEditorState(params.editor);
	const slice = buildComposerVisualSlice(
		state.lines,
		state.cursorLine,
		state.cursorCol,
		params.visualLines,
		params.visualIdx,
	);
	if (!slice) return params.rawLine;
	const styleAtomicToken = hooks?.styleAtomicToken;
	return decorateComposerVisualSliceWithAtomicTokens({
		rawInner: params.rawLine,
		slice,
		findSpans: (logicalLine) =>
			findCombinedAtomicTokenSpans(params.editor, logicalLine, slice.logicalLineIndex),
		styleToken: ({ text, token, active }) => {
			if (resolveComposerSkillTokenName(token)) {
				return styleComposerSkillToken({ text, token, theme: params.theme, active });
			}
			return styleAtomicToken ? styleAtomicToken({ text, token, active, theme: params.theme }) : text;
		},
	});
}

export function resolveComposerPointerInfo(params: {
	readonly editor: ComposerEditorPort;
	readonly tui: TUI;
	readonly focused: boolean;
	readonly hovered: boolean;
	readonly pointer?: ComposerPointerSnapshot;
	readonly renderedBoxHeight: number;
	readonly leftOffset: number;
	readonly visualLines: readonly ComposerVisualLineEntry[];
}): ComposerPointerInfo {
	const hooks = getComposerHooks();
	const state = getEditorState(params.editor);
	const visibleRows =
		getEditorRenderedVisibleLineCount(params.editor) ??
		Math.max(1, params.visualLines.length || state.lines.length);
	const findSpans = hooks?.findAtomicTokenSpans
		? (logicalLine: string) => hooks.findAtomicTokenSpans!(logicalLine, params.editor)
		: undefined;
	return resolveComposerAtomicTokenHits({
		hovered: params.hovered,
		pointer: params.pointer,
		topRow: resolveComposerTopRow(
			params.tui,
			params.editor,
			params.renderedBoxHeight,
			params.pointer,
		),
		focused: params.focused,
		leftOffset: params.leftOffset,
		visibleRows,
		scrollOffset: getEditorScrollOffset(params.editor),
		lines: state.lines,
		cursorLine: state.cursorLine,
		cursorCol: state.cursorCol,
		visualLines: params.visualLines,
		findSpans,
	});
}

export function handleComposerInPasteInput(
	editor: ComposerEditorPort,
	data: string,
	onPointerOrCursorChange: () => void,
): void {
	if (getEditorPasteBuffer(editor) === "" && data.startsWith("\x1b[201~")) {
		setEditorInPaste(editor, false);
		setEditorPasteBuffer(editor, "");
		dispatchComposerInterceptInput("\x1b[200~\x1b[201~", editor);
		const remaining = data.slice(6);
		if (remaining.length > 0) editor.handleInput(remaining);
		onPointerOrCursorChange();
		return;
	}
	const split = splitInPasteChunkAtEndMarker(data);
	if (split) {
		callBaseEditorHandleInput(editor, split.upToEnd);
		editor.handleInput(split.tail);
	} else {
		callBaseEditorHandleInput(editor, data);
	}
	onPointerOrCursorChange();
}

export function abortComposerActiveTurn(ctx: ExtensionContext): void {
	const session: unknown = Reflect.get(ctx, "session");
	const abortFn: unknown =
		typeof session === "object" && session !== null ? Reflect.get(session, "abort") : undefined;
	if (typeof abortFn === "function") void abortFn.call(session);
	else ctx.abort();
}
