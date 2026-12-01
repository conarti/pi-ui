import {
	CustomEditor,
	type AppKeybinding,
	type CustomEditorOptions,
	type ExtensionAPI,
	type ExtensionContext,
	type KeybindingsManager,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import {
	Editor,
	isKeyRelease,
	matchesKey,
	type EditorTheme,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import {
	fgRgb,
	isLightTheme,
	type HitBox,
	type RgbTuple,
} from "../../shared/ansi.ts";
import {
	COMPOSER_PLACEHOLDER,
	getActiveComposerEditor as getActiveComposerPort,
	getComposerHooks,
	listAllComposerHooks,
	registerComposerHooks,
	registerFeatureComposerHooks,
	setActiveComposerEditor as setActiveComposerPort,
	type ComposerEditorPort,
	type ComposerHooks,
	type ComposerPointerInfo,
	type ComposerVisualSlice,
} from "../../shared/composer-port.ts";
import { t } from "../../shared/i18n.ts";
import { matchesLayoutChord } from "../../shared/keyboard-layout.ts";
import { hasBlockingModalOverlay } from "../../shared/modal-card.ts";
import { loadPiUiUserConfig } from "../../shared/pi-ui-config.ts";
import { claimHover } from "../../shared/runtime-hooks.ts";
import { extractSkillInvocations } from "../../shared/skill-tags.ts";
import {
	isSlotOwnedByPiUi,
	PI_UI_OWNER_ID,
	registerSlotOwnershipChangeListener,
} from "../../shared/slot-arbitration.ts";
import {
	runAppAction,
	setAppActionRunner,
	setRequestRender,
} from "../../shared/ui-action-bridge.ts";
import { IMAGE_MARKER_RE } from "../prompt-chips/index.ts";
import {
	buildComposerVisualSlice,
	classifyComposerEnterChord,
	computeAtomicChipSpaceCollapseDelete,
	computeAtomicWordBackwardStep,
	computeAtomicWordForwardStep,
	computeChipAutoSpaceInsertion,
	computeComposerBoxGeometry,
	computeComposerMaxVisibleLines,
	hitTestComposerSpanAtCursor,
	hitTestComposerSpanAtMouse,
	mergeAtomicTokenSegments,
	reassemblePasteStartPrefix,
	resolveActiveTransientHint,
	resolveComposerEnterDecision,
	splitInPasteChunkAtEndMarker,
	type ComposerTransientHint,
	type ComposerTransientHintKind,
	type ComposerVisualLineEntry,
} from "./composer-draft-core.ts";
import {
	fitExactComposerWidth,
	renderComposerBottomBorder,
	renderComposerEmptyPlaceholderCell,
	renderComposerLayoutLineWithCursor,
	renderComposerTopBorder,
	resolveComposerFrameBorderRgb,
	type ComposerLayoutLine,
	type ComposerWorkingIndicatorProbe,
} from "./composer-frame.ts";
import {
	closeActiveComposerPopover,
	openComposerPopover,
} from "./composer-popovers.ts";
import {
	hasQueuedMidTurnMessages,
	installMidTurnQueueUi,
	sendNowDraftMidTurn,
	sendNowTopQueuedMidTurnItem,
} from "./mid-turn-queue.ts";
import {
	bindComposerWorkingIndicator,
	buildWaveIndicator,
} from "./working-indicator.ts";

export {
	buildWaveIndicator,
	COMPOSER_PLACEHOLDER,
	computeComposerMaxVisibleLines,
	getComposerHooks,
	registerComposerHooks,
	registerFeatureComposerHooks,
	type ComposerEditorPort,
	type ComposerHooks,
	type ComposerPointerInfo,
	type ComposerTransientHint,
	type ComposerTransientHintKind,
	type ComposerVisualSlice,
};

export function getActiveComposerEditor(): PiUiComposerEditor | undefined {
	return getActiveComposerPort<PiUiComposerEditor>();
}

export function setActiveComposerEditor(editor: PiUiComposerEditor | undefined): void {
	setActiveComposerPort(editor);
}

const COMPOSER_FACTORY_ORIGIN = Symbol.for("conarti.pi-ui.composer-factory-origin.v1");
const UPSTREAM_EDITOR_FACTORIES = new WeakMap<
	object,
	ReturnType<ExtensionContext["ui"]["getEditorComponent"]>
>();

export interface PiUiComposerDeps {
	readonly pi: ExtensionAPI;
	readonly ctx: ExtensionContext;
	readonly getTheme: () => Theme;
}

interface EditorInternals extends ComposerWorkingIndicatorProbe {
	state: {
		lines: string[];
		cursorLine: number;
		cursorCol: number;
	};
	scrollOffset: number;
	lastWidth?: number;
	lastAction: string | null;
	isInPaste?: boolean;
	pasteBuffer?: string;
	keybindings?: KeybindingsManager;
	undoStack?: { readonly length: number; clear?: () => void };
	setCursorCol(col: number): void;
	isEditorEmpty(): boolean;
	insertTextAtCursor(text: string): void;
	pushUndoSnapshot(): void;
	undo(): void;
	normalizeText?(text: string): string;
	renderedVisibleLineCount?: number;
	renderedAutocompleteHeight?: number;
	autocompleteState?: "regular" | "force" | null;
	autocompleteList?: { render(width: number): string[] };
	layoutText?(contentWidth: number): ComposerLayoutLine[];
	buildVisualLineMap?(width: number): ComposerVisualLineEntry[];
	segment?(text: string, mode: "grapheme" | "word"): Iterable<Intl.SegmentData>;
}

interface ComposerRedoEntry {
	readonly lines: string[];
	readonly cursorLine: number;
	readonly cursorCol: number;
	readonly chipSnapshot: unknown;
}

const baseEditorProto = Editor.prototype as unknown as {
	segment(text: string, mode: "grapheme" | "word"): Iterable<Intl.SegmentData>;
	moveWordBackwards(): void;
	moveWordForwards(): void;
	handleInput(data: string): void;
	handlePaste(pastedText: string): void;
	pushUndoSnapshot(): void;
	undo(): void;
};

export class PiUiComposerEditor extends CustomEditor implements ComposerEditorPort {
	private deps: PiUiComposerDeps;
	private editorHovered = false;
	private hoveredBadge: string | null = null;
	private topHits: HitBox[] = [];
	private bottomHits: HitBox[] = [];
	private manualScrollActive = false;
	private totalVisualLineCount = 1;
	private undoSnapshots: unknown[] = [];
	private redoStack: ComposerRedoEntry[] = [];
	private pendingUndoCapture: { hasValue: boolean; value: unknown } | undefined;
	private restoringUndo = false;
	private applyingRedo = false;
	private acceptedSuggestionUndoArmed = false;
	private transientHint: ComposerTransientHint | undefined;
	private transientHintTimer: ReturnType<typeof setTimeout> | undefined;
	private lastEmptyEscAt = 0;
	private lastQueuedAt = 0;
	private pendingPasteStartPrefix = "";

	constructor(
		tui: TUI,
		editorTheme: EditorTheme,
		keybindings: KeybindingsManager,
		deps: PiUiComposerDeps,
		options?: CustomEditorOptions,
	) {
		super(tui, editorTheme, keybindings, {
			...options,
			paddingX: 0,
			autocompleteMaxVisible: options?.autocompleteMaxVisible ?? 10,
			embedWorkingStatus: true,
		});
		this.deps = deps;
		this.installChipHooksOnInstance();
	}

	private internals(): EditorInternals {
		return this as unknown as EditorInternals;
	}

	private resolveBoxLayout(totalWidth: number): {
		readonly compact: boolean;
		readonly outerPad: number;
		readonly boxWidth: number;
		readonly leftOffset: number;
		readonly innerWidth: number;
		readonly visualLines: ComposerVisualLineEntry[];
	} {
		const internal = this.internals();
		const geo = computeComposerBoxGeometry(totalWidth);
		const wrapWidth =
			internal.lastWidth && internal.lastWidth > 0 ? internal.lastWidth : geo.fallbackWrapWidth;
		const visualLines =
			internal.buildVisualLineMap?.(wrapWidth) ??
			internal.state.lines.map((line, idx) => ({
				logicalLine: idx,
				startCol: 0,
				length: line.length,
			}));
		return {
			compact: geo.compact,
			outerPad: geo.outerPad,
			boxWidth: geo.boxWidth,
			leftOffset: geo.leftOffset,
			innerWidth: geo.innerWidth,
			visualLines,
		};
	}

	getTui(): TUI {
		return this.tui;
	}

	getTransientHint(): ComposerTransientHint | undefined {
		const check = resolveActiveTransientHint(this.transientHint, Date.now());
		if (check.expired) {
			this.clearTransientHint();
		}
		return check.active;
	}

	private showTransientHint(kind: ComposerTransientHintKind, durationMs: number): void {
		if (this.transientHintTimer) {
			clearTimeout(this.transientHintTimer);
			this.transientHintTimer = undefined;
		}
		const text =
			kind === "esc-clear"
				? t("composer.escAgainToClear")
				: t("composer.pressCtrlCToStop");
		this.transientHint = {
			kind,
			text,
			expiresAt: Date.now() + durationMs,
		};
		this.transientHintTimer = setTimeout(() => {
			this.transientHintTimer = undefined;
			this.transientHint = undefined;
			this.tui.requestRender();
		}, durationMs);
		this.transientHintTimer.unref?.();
		this.tui.requestRender();
	}

	clearTransientHint(): void {
		if (this.transientHintTimer) {
			clearTimeout(this.transientHintTimer);
			this.transientHintTimer = undefined;
		}
		this.transientHint = undefined;
	}

	dispose(): void {
		this.clearTransientHint();
	}

	clearDraftWithUndo(): void {
		const hooks = getComposerHooks();
		const preSnap = hooks?.captureUndoState?.(this);
		this.clearTransientHint();
		this.setTextWithUndoSnapshot("", preSnap);
		hooks?.onPointerOrCursorChange?.({ hovered: this.editorHovered }, this);
		this.tui.requestRender();
	}

	performUndo(): void {
		const hooks = getComposerHooks();
		this.clearTransientHint();
		this.internals().undo();
		if (this.internals().isEditorEmpty()) {
			this.acceptedSuggestionUndoArmed = false;
		}
		hooks?.onPointerOrCursorChange?.({ hovered: this.editorHovered }, this);
		this.tui.requestRender();
	}

	performRedo(): boolean {
		const entry = this.redoStack.pop();
		if (!entry) return false;
		const internal = this.internals();
		const hooks = getComposerHooks();
		this.clearTransientHint();
		const currentChipSnap = hooks?.captureUndoState?.(this);

		this.applyingRedo = true;
		this.restoringUndo = true;
		try {
			this.pendingUndoCapture = { hasValue: true, value: currentChipSnap };
			internal.pushUndoSnapshot();
			internal.state.lines = [...entry.lines];
			internal.state.cursorLine = Math.max(
				0,
				Math.min(internal.state.lines.length - 1, entry.cursorLine),
			);
			const targetLine = internal.state.lines[internal.state.cursorLine] ?? "";
			internal.setCursorCol(Math.max(0, Math.min(targetLine.length, entry.cursorCol)));
			if (hooks?.restoreUndoState && entry.chipSnapshot !== undefined) {
				hooks.restoreUndoState(entry.chipSnapshot, this);
			}
			const nextText = this.getText();
			hooks?.onDraftChanged?.(nextText, this);
			this.onChange?.(this.getText());
		} finally {
			this.pendingUndoCapture = undefined;
			this.restoringUndo = false;
			this.applyingRedo = false;
		}
		hooks?.onPointerOrCursorChange?.({ hovered: this.editorHovered }, this);
		this.tui.requestRender();
		return true;
	}

	isSessionIdle(): boolean {
		return this.deps.ctx.isIdle();
	}

	isDraftCompletelyEmpty(): boolean {
		if (!this.internals().isEditorEmpty()) return false;
		for (const hook of listAllComposerHooks()) {
			if (hook.hasDraftAttachments?.()) return false;
		}
		return true;
	}

	acceptTextWithUndoSnapshot(text: string): void {
		const hooks = getComposerHooks();
		const preSnap = hooks?.captureUndoState?.(this);
		this.setTextWithUndoSnapshot(text, preSnap);
		this.acceptedSuggestionUndoArmed = true;
		hooks?.onPointerOrCursorChange?.({ hovered: this.editorHovered }, this);
		this.tui.requestRender();
	}

	getRenderedBoxHeight(): number {
		const visibleRows = Math.max(1, this.internals().renderedVisibleLineCount ?? 1);
		return visibleRows + 2;
	}

	getCharBeforeCursor(): string {
		const { state } = this.internals();
		const currentLine = state.lines[state.cursorLine] ?? "";
		return state.cursorCol > 0 ? (currentLine[state.cursorCol - 1] ?? "") : "";
	}

	getCharAfterCursor(): string {
		const { state } = this.internals();
		const currentLine = state.lines[state.cursorLine] ?? "";
		return state.cursorCol < currentLine.length ? (currentLine[state.cursorCol] ?? "") : "";
	}

	scrollDraftBy(delta: number): boolean {
		const internal = this.internals();
		const visibleRows = Math.max(1, internal.renderedVisibleLineCount ?? 1);
		const maxScroll = Math.max(0, this.totalVisualLineCount - visibleRows);
		if (maxScroll <= 0) return false;
		const prevScroll = internal.scrollOffset ?? 0;
		const nextScroll = Math.max(0, Math.min(maxScroll, prevScroll + delta));
		this.manualScrollActive = true;
		if (nextScroll === prevScroll) return false;
		internal.scrollOffset = nextScroll;
		this.tui.requestRender();
		return true;
	}

	private sanitizeComposerDraftText(text: string): string {
		let cleaned = text;
		if (cleaned.includes("<skill")) {
			const extracted = extractSkillInvocations(cleaned, { cwd: this.deps.ctx.cwd });
			if (extracted.skills.length > 0) {
				cleaned = extracted.cleanCopyText;
			}
		}
		return cleaned;
	}

	override setText(text: string): void {
		this.manualScrollActive = false;
		super.setText(this.sanitizeComposerDraftText(text));
	}

	override addToHistory(text: string): void {
		let cleaned = this.sanitizeComposerDraftText(text);
		if (cleaned.includes("[Image #")) {
			cleaned = cleaned.replace(IMAGE_MARKER_RE, (_m, num: string) => `[🖼 Image #${num}]`);
		}
		super.addToHistory?.(cleaned);
	}

	getVisualSlice(visualLineIndex: number, totalWidth?: number): ComposerVisualSlice | undefined {
		const internal = this.internals();
		const width = totalWidth ?? this.tui?.terminal?.columns ?? 80;
		const { visualLines } = this.resolveBoxLayout(width);
		return buildComposerVisualSlice(
			internal.state.lines,
			internal.state.cursorLine,
			internal.state.cursorCol,
			visualLines,
			visualLineIndex,
		);
	}

	findSpanColumnAtMouse<TSpan extends { readonly start: number; readonly end: number }>(
		mouseX: number,
		mouseY: number,
		totalWidth: number,
		findSpans: (logicalLine: string) => ReadonlyArray<TSpan>,
	): { readonly span: TSpan; readonly col: number; readonly rowOffset: number } | undefined {
		const internal = this.internals();
		const { leftOffset, visualLines } = this.resolveBoxLayout(totalWidth);
		const visibleRows =
			internal.renderedVisibleLineCount ?? Math.max(1, internal.state.lines.length);
		return hitTestComposerSpanAtMouse({
			mouseX,
			mouseY,
			leftOffset,
			visibleRows,
			scrollOffset: internal.scrollOffset ?? 0,
			lines: internal.state.lines,
			visualLines,
			findSpans,
		});
	}

	findSpanColumnAtCursor<TSpan extends { readonly start: number; readonly end: number }>(
		totalWidth: number,
		findSpans: (logicalLine: string) => ReadonlyArray<TSpan>,
	): { readonly span: TSpan; readonly col: number; readonly rowOffset: number } | undefined {
		const internal = this.internals();
		const { leftOffset, visualLines } = this.resolveBoxLayout(totalWidth);
		const visibleRows = internal.renderedVisibleLineCount ?? Math.max(1, visualLines.length);
		return hitTestComposerSpanAtCursor({
			focused: this.focused,
			leftOffset,
			visibleRows,
			scrollOffset: internal.scrollOffset ?? 0,
			lines: internal.state.lines,
			cursorLine: internal.state.cursorLine,
			cursorCol: internal.state.cursorCol,
			visualLines,
			findSpans,
		});
	}

	syncDraftLinesWithCursor(
		syncFn: (
			lines: string[],
			cursorLine: number,
			cursorCol: number,
		) => { lines: string[]; cursorLine: number; cursorCol: number; changed: boolean },
	): string | undefined {
		const internal = this.internals();
		const synced = syncFn(
			internal.state.lines,
			internal.state.cursorLine,
			internal.state.cursorCol,
		);
		if (!synced.changed) return undefined;
		internal.state.lines = synced.lines;
		internal.setCursorCol(synced.cursorCol);
		return synced.lines.join("\n");
	}

	updateDeps(deps: PiUiComposerDeps): void {
		this.deps = deps;
	}

	matchesKeybinding(data: string, action: string): boolean {
		const kb = this.internals().keybindings;
		return Boolean(kb?.matches(data, action as never));
	}

	override getPaddingX(): number {
		return 0;
	}

	override setPaddingX(_padding: number): void {
		super.setPaddingX(0);
	}

	clearPopoverHoverState(): void {
		if (this.hoveredBadge?.startsWith("popover-")) {
			this.hoveredBadge = null;
		}
	}

	resolveFrameBorderRgb(): RgbTuple {
		return resolveComposerFrameBorderRgb(this.deps.getTheme());
	}

	private paintBorder(text: string): string {
		return fgRgb(this.resolveFrameBorderRgb(), text);
	}

	private installChipHooksOnInstance(): void {
		const self = this as unknown as Record<string, unknown>;

		self.segment = (text: string, mode: "grapheme" | "word"): Iterable<Intl.SegmentData> => {
			const base = baseEditorProto.segment.call(this, text, mode);
			const hooks = getComposerHooks();
			const spans = hooks?.findAtomicTokenSpans?.(text, this);
			if (!spans || spans.length === 0) {
				return base;
			}
			return mergeAtomicTokenSegments(base, spans, text);
		};

		self.moveWordBackwards = (): void => {
			const hooks = getComposerHooks();
			const internal = this.internals();
			const { state } = internal;
			const line = state.lines[state.cursorLine] ?? "";
			const spans = state.cursorCol > 0 ? hooks?.findAtomicTokenSpans?.(line, this) : undefined;
			if (!spans || spans.length === 0) {
				baseEditorProto.moveWordBackwards.call(this);
				return;
			}

			const step = computeAtomicWordBackwardStep(line, state.cursorCol, spans);
			if (step.kind === "jump-to-span") {
				internal.lastAction = null;
				internal.setCursorCol(step.targetCol);
				return;
			}

			const prevLineIdx = state.cursorLine;
			baseEditorProto.moveWordBackwards.call(this);
			if (state.cursorLine === prevLineIdx && state.cursorCol < step.minCol) {
				internal.setCursorCol(step.minCol);
			}
		};

		self.moveWordForwards = (): void => {
			const hooks = getComposerHooks();
			const internal = this.internals();
			const { state } = internal;
			const line = state.lines[state.cursorLine] ?? "";
			const spans =
				state.cursorCol < line.length ? hooks?.findAtomicTokenSpans?.(line, this) : undefined;
			if (!spans || spans.length === 0) {
				baseEditorProto.moveWordForwards.call(this);
				return;
			}

			const step = computeAtomicWordForwardStep(line, state.cursorCol, spans);
			if (step.kind === "jump-to-span") {
				internal.lastAction = null;
				internal.setCursorCol(step.targetCol);
				return;
			}

			const prevLineIdx = state.cursorLine;
			baseEditorProto.moveWordForwards.call(this);
			if (state.cursorLine === prevLineIdx && state.cursorCol > step.maxCol) {
				internal.setCursorCol(step.maxCol);
			}
		};

		self.handlePaste = (pastedText: string): void => {
			const hooks = getComposerHooks();
			const preCaptured = hooks?.captureUndoState ? hooks.captureUndoState(this) : undefined;
			const transformed = hooks?.transformPaste?.(pastedText, this);
			if (transformed !== undefined) {
				const spans = hooks?.findAtomicTokenSpans?.(transformed, this);
				if (
					spans &&
					spans.length > 0 &&
					spans[0]!.start === 0 &&
					spans.at(-1)!.end === transformed.length
				) {
					this.insertChipTokenWithAutoSpaces(transformed, preCaptured);
				} else {
					this.insertTextWithUndoSnapshot(transformed, preCaptured);
				}
				return;
			}
			baseEditorProto.handlePaste.call(this, pastedText);
		};

		self.pushUndoSnapshot = (): void => {
			if (!this.applyingRedo) {
				this.redoStack.length = 0;
			}
			const stackDepth = this.internals().undoStack?.length ?? 0;
			this.undoSnapshots.length = stackDepth;
			const hooks = getComposerHooks();
			const snap = this.pendingUndoCapture?.hasValue
				? this.pendingUndoCapture.value
				: hooks?.captureUndoState
					? hooks.captureUndoState(this)
					: undefined;
			this.pendingUndoCapture = undefined;
			this.undoSnapshots.push(snap);
			baseEditorProto.pushUndoSnapshot.call(this);
		};

		self.undo = (): void => {
			const internal = this.internals();
			const hooks = getComposerHooks();
			const beforeDepth = internal.undoStack?.length ?? 0;
			const preUndoEntry: ComposerRedoEntry = {
				lines: [...internal.state.lines],
				cursorLine: internal.state.cursorLine,
				cursorCol: internal.state.cursorCol,
				chipSnapshot: hooks?.captureUndoState?.(this),
			};
			this.restoringUndo = true;
			try {
				baseEditorProto.undo.call(this);
			} finally {
				this.restoringUndo = false;
			}
			const afterDepth = internal.undoStack?.length ?? 0;
			if (afterDepth < beforeDepth) {
				this.redoStack.push(preUndoEntry);
				this.undoSnapshots.length = Math.min(this.undoSnapshots.length, beforeDepth);
				const snap = this.undoSnapshots.pop();
				this.undoSnapshots.length = afterDepth;
				if (hooks?.restoreUndoState && snap !== undefined) {
					hooks.restoreUndoState(snap, this);
				}
				const beforeSyncText = this.getText();
				hooks?.onDraftChanged?.(beforeSyncText, this);
				const afterSyncText = this.getText();
				if (afterSyncText !== beforeSyncText) {
					hostOnChange?.(afterSyncText);
				}
			}
			if (this.internals().isEditorEmpty()) {
				this.acceptedSuggestionUndoArmed = false;
			}
		};

		const undoStack = this.internals().undoStack;
		if (undoStack && typeof undoStack.clear === "function") {
			const origClear = undoStack.clear.bind(undoStack);
			undoStack.clear = () => {
				this.undoSnapshots.length = 0;
				this.redoStack.length = 0;
				this.acceptedSuggestionUndoArmed = false;
				origClear();
			};
		}

		let hostOnSubmit = this.onSubmit;
		Object.defineProperty(this, "onSubmit", {
			configurable: true,
			enumerable: true,
			get: () => (text: string) => {
				const trimmed = text.trim();
				if (trimmed === "/model") {
					this.addToHistory?.(trimmed);
					this.setText("");
					openComposerPopover(this.deps.pi, this.deps.ctx, "model");
					return;
				}
				if (trimmed === "/thinking") {
					this.addToHistory?.(trimmed);
					this.setText("");
					openComposerPopover(this.deps.pi, this.deps.ctx, "thinking");
					return;
				}
				hostOnSubmit?.(text);
			},
			set: (fn: ((text: string) => void) | undefined) => {
				hostOnSubmit = fn;
			},
		});

		let hostOnChange = this.onChange;
		Object.defineProperty(this, "onChange", {
			configurable: true,
			enumerable: true,
			get: () => (text: string) => {
				if (!this.restoringUndo) {
					getComposerHooks()?.onDraftChanged?.(text, this);
				}
				const currentText = this.getText();
				if (currentText === "") {
					this.acceptedSuggestionUndoArmed = false;
				}
				hostOnChange?.(currentText);
			},
			set: (fn: ((text: string) => void) | undefined) => {
				hostOnChange = fn;
			},
		});
	}

	insertTextWithUndoSnapshot(text: string, preCapturedSnapshot?: unknown): void {
		if (!text) return;
		this.manualScrollActive = false;
		this.pendingUndoCapture = { hasValue: true, value: preCapturedSnapshot };
		try {
			this.internals().insertTextAtCursor(text);
		} finally {
			this.pendingUndoCapture = undefined;
		}
	}

	insertChipTokenWithAutoSpaces(
		token: string,
		preCapturedSnapshot?: unknown,
		options?: { readonly trailingSpace?: boolean },
	): void {
		const edit = computeChipAutoSpaceInsertion(
			token,
			this.getCharBeforeCursor(),
			this.getCharAfterCursor(),
			options,
		);
		if (!edit) return;
		this.insertTextWithUndoSnapshot(edit.textToInsert, preCapturedSnapshot);
		if (edit.stepCursorLeft) {
			const internal = this.internals();
			if (internal.state.cursorCol > 0) {
				internal.setCursorCol(internal.state.cursorCol - 1);
			}
		}
	}

	private tryDeleteAtomicChipWithSpaceCollapse(direction: "backward" | "forward"): boolean {
		const hooks = getComposerHooks();
		if (!hooks?.findAtomicTokenSpans) return false;
		const internal = this.internals();
		const { state } = internal;
		const line = state.lines[state.cursorLine] ?? "";
		const spans = hooks.findAtomicTokenSpans(line, this);
		const edit = computeAtomicChipSpaceCollapseDelete(
			state.lines,
			state.cursorLine,
			state.cursorCol,
			direction,
			spans,
		);
		if (!edit) return false;

		const preSnap = hooks.captureUndoState?.(this);
		this.pendingUndoCapture = { hasValue: true, value: preSnap };
		try {
			internal.pushUndoSnapshot();
			state.lines = edit.nextLines;
			internal.setCursorCol(edit.nextCursorCol);
			this.onChange?.(this.getText());
		} finally {
			this.pendingUndoCapture = undefined;
		}
		hooks.onPointerOrCursorChange?.({ hovered: this.editorHovered }, this);
		this.tui.requestRender();
		return true;
	}

	setTextWithUndoSnapshot(text: string, preCapturedSnapshot?: unknown): void {
		this.manualScrollActive = false;
		const internal = this.internals();
		const normalizedNext = internal.normalizeText?.(text) ?? text;
		const sameText = preCapturedSnapshot !== undefined && this.getText() === normalizedNext;
		this.pendingUndoCapture = { hasValue: true, value: preCapturedSnapshot };
		try {
			if (sameText) {
				internal.pushUndoSnapshot();
			}
			this.setText(text);
		} finally {
			this.pendingUndoCapture = undefined;
		}
	}

	triggerMidTurnAction(action: "queue" | "steer" | "send-now"): void {
		const expanded = (this.getExpandedText?.() ?? this.getText()).trim();
		if (action === "send-now") {
			if (expanded.length > 0) {
				void sendNowDraftMidTurn(expanded, this);
			} else if (hasQueuedMidTurnMessages()) {
				void sendNowTopQueuedMidTurnItem();
			}
			return;
		}
		if (expanded.length === 0) return;
		this.lastQueuedAt = Date.now();
		if (action === "queue") {
			runAppAction("app.message.followUp");
		} else {
			this.onSubmit?.(expanded);
		}
	}

	override handleInput(rawData: string): void {
		this.manualScrollActive = false;
		const internal = this.internals();
		const hooks = getComposerHooks();
		const reassembled = reassemblePasteStartPrefix(
			rawData,
			Boolean(internal.isInPaste),
			this.pendingPasteStartPrefix,
		);
		this.pendingPasteStartPrefix = reassembled.nextPendingPrefix;
		const data = reassembled.data;
		if (!internal.isInPaste && data.length === 0) {
			return;
		}

		if (internal.isInPaste) {
			if ((internal.pasteBuffer ?? "") === "" && data.startsWith("\x1b[201~")) {
				internal.isInPaste = false;
				internal.pasteBuffer = "";
				hooks?.interceptInput?.("\x1b[200~\x1b[201~", this);
				const remaining = data.slice(6);
				if (remaining.length > 0) {
					this.handleInput(remaining);
				}
				hooks?.onPointerOrCursorChange?.({ hovered: this.editorHovered }, this);
				return;
			}
			const split = splitInPasteChunkAtEndMarker(data);
			if (split) {
				baseEditorProto.handleInput.call(this, split.upToEnd);
				this.handleInput(split.tail);
				hooks?.onPointerOrCursorChange?.({ hovered: this.editorHovered }, this);
				return;
			}
			baseEditorProto.handleInput.call(this, data);
			hooks?.onPointerOrCursorChange?.({ hovered: this.editorHovered }, this);
			return;
		}

		if (
			!data.startsWith("\x1b[200~") &&
			!isKeyRelease(data) &&
			!hasBlockingModalOverlay(this.tui)
		) {
			if (matchesLayoutChord(data, "alt+m") && isSlotOwnedByPiUi("shortcut:alt+m")) {
				openComposerPopover(this.deps.pi, this.deps.ctx, "mode");
				return;
			}
		}
		if (!data.startsWith("\x1b[200~") && this.onExtensionShortcut?.(data)) {
			return;
		}
		if (
			!data.startsWith("\x1b[200~") &&
			!isKeyRelease(data) &&
			!hasBlockingModalOverlay(this.tui)
		) {
			if (matchesLayoutChord(data, "ctrl+shift+z") || matchesLayoutChord(data, "ctrl+y")) {
				this.performRedo();
				return;
			}
			if (matchesLayoutChord(data, "ctrl+z")) {
				this.performUndo();
				return;
			}
		}
		if (
			!data.startsWith("\x1b[200~") &&
			!isKeyRelease(data) &&
			!this.isShowingAutocomplete() &&
			!hasBlockingModalOverlay(this.tui)
		) {
			if ((data === "\x03" || matchesLayoutChord(data, "ctrl+c")) && !this.isSessionIdle()) {
				this.clearTransientHint();
				this.deps.ctx.abort();
				this.tui.requestRender();
				return;
			}

			if (this.isDraftCompletelyEmpty()) {
				for (const featureHook of listAllComposerHooks()) {
					if (featureHook.interceptEmptyDraftInput?.(data, this)) {
						this.clearTransientHint();
						this.lastEmptyEscAt = 0;
						hooks?.onPointerOrCursorChange?.({ hovered: this.editorHovered }, this);
						this.tui.requestRender();
						return;
					}
				}
			}

			if (data === "\x1b" || matchesKey(data, "escape")) {
				if (closeActiveComposerPopover()) {
					return;
				}
				if (!this.isSessionIdle()) {
					this.showTransientHint("ctrl-c-stop", 1500);
					return;
				}
				if (!this.isDraftCompletelyEmpty()) {
					const activeHint = this.getTransientHint();
					if (activeHint?.kind === "esc-clear") {
						this.clearDraftWithUndo();
						return;
					}
					this.showTransientHint("esc-clear", 800);
					return;
				}
				this.clearTransientHint();
				const now = Date.now();
				if (now - this.lastEmptyEscAt <= 800) {
					this.lastEmptyEscAt = 0;
					runAppAction("app.session.tree");
					return;
				}
				this.lastEmptyEscAt = now;
				this.onEscape?.();
				return;
			}

			this.clearTransientHint();
			this.lastEmptyEscAt = 0;
		}

		if (hooks?.interceptInput?.(data, this)) {
			return;
		}
		if (
			!data.includes("\x1b[200~") &&
			!isKeyRelease(data) &&
			!this.isShowingAutocomplete() &&
			!hasBlockingModalOverlay(this.tui)
		) {
			if (this.matchesKeybinding(data, "tui.editor.deleteCharBackward")) {
				if (this.tryDeleteAtomicChipWithSpaceCollapse("backward")) return;
			} else if (this.matchesKeybinding(data, "tui.editor.deleteCharForward")) {
				if (this.tryDeleteAtomicChipWithSpaceCollapse("forward")) return;
			}
		}
		if (data.includes("\x1b[200~")) {
			baseEditorProto.handleInput.call(this, data);
			hooks?.onPointerOrCursorChange?.({ hovered: this.editorHovered }, this);
			return;
		}

		const enterDecision = resolveComposerEnterDecision({
			chord: classifyComposerEnterChord(data),
			isShowingAutocomplete: this.isShowingAutocomplete(),
			hasBlockingModal: hasBlockingModalOverlay(this.tui),
			isSessionIdle: this.isSessionIdle(),
			expandedText: (this.getExpandedText?.() ?? this.getText()).trim(),
			hasQueuedMessages: hasQueuedMidTurnMessages(),
			msSinceLastQueue: Date.now() - this.lastQueuedAt,
			midTurnEnterBehavior: loadPiUiUserConfig().midTurnEnter,
		});

		switch (enterDecision.kind) {
			case "noop":
				return;
			case "send-now-draft":
				void sendNowDraftMidTurn(enterDecision.expanded, this);
				return;
			case "send-now-queued":
				void sendNowTopQueuedMidTurnItem();
				return;
			case "queue-followup":
				this.lastQueuedAt = Date.now();
				runAppAction("app.message.followUp");
				return;
			case "submit-steer":
				this.lastQueuedAt = Date.now();
				this.onSubmit?.(enterDecision.expanded);
				return;
			case "submit-idle":
				super.handleInput("\r");
				hooks?.onPointerOrCursorChange?.({ hovered: this.editorHovered }, this);
				return;
			case "insert-newline":
				baseEditorProto.handleInput.call(this, "\n");
				hooks?.onPointerOrCursorChange?.({ hovered: this.editorHovered }, this);
				return;
			case "passthrough":
				break;
		}

		const savedShortcut = this.onExtensionShortcut;
		this.onExtensionShortcut = undefined;
		try {
			super.handleInput(data);
		} finally {
			this.onExtensionShortcut = savedShortcut;
		}
		hooks?.onPointerOrCursorChange?.({ hovered: this.editorHovered }, this);
	}

	private abortActiveTurn(): void {
		const session = (this.deps.ctx as unknown as { session?: { abort?: () => Promise<void> } })
			.session;
		if (typeof session?.abort === "function") {
			void session.abort();
		} else {
			this.deps.ctx.abort();
		}
		this.tui.requestRender();
	}

	override render(width: number): string[] {
		if (width <= 0) return [];
		const bLine = (s: string) => this.paintBorder(s);
		if (width < 9) {
			const innerW = Math.max(1, width - 2);
			const base = super.render(Math.max(3, innerW));
			const visCount =
				this.internals().renderedVisibleLineCount ?? Math.max(1, base.length - 2);
			this.totalVisualLineCount = Math.max(this.totalVisualLineCount, visCount);
			const out: string[] = [`${bLine("╭")}${bLine("─".repeat(innerW))}${bLine("╮")}`];
			for (let i = 0; i < visCount; i += 1) {
				const raw = base[1 + i] ?? "";
				out.push(`${bLine("│")}${fitExactComposerWidth(raw, innerW)}${bLine("│")}`);
			}
			out.push(`${bLine("╰")}${bLine("─".repeat(innerW))}${bLine("╯")}`);
			for (let idx = visCount + 2; idx < base.length; idx += 1) {
				out.push(` ${fitExactComposerWidth(base[idx] ?? "", innerW)} `);
			}
			return out;
		}

		const geo = computeComposerBoxGeometry(width);
		const { outerPad, boxWidth, innerWidth } = geo;
		const outerMargin = " ".repeat(outerPad);
		const internal = this.internals();
		const maxVisibleLines = computeComposerMaxVisibleLines(this.tui?.terminal?.rows ?? 24);
		const layoutWidth = Math.max(1, innerWidth - 1);

		let visibleBodyRawLines: string[];
		let visibleRows: number;
		let hiddenBelow = 0;
		let autocompleteLines: string[] = [];

		if (typeof internal.layoutText === "function") {
			internal.lastWidth = layoutWidth;
			const layoutLines = internal.layoutText(layoutWidth);
			this.totalVisualLineCount = Math.max(1, layoutLines.length);
			let cursorLineIndex = layoutLines.findIndex((line) => line.hasCursor);
			if (cursorLineIndex === -1) cursorLineIndex = 0;

			if (!this.manualScrollActive) {
				if (cursorLineIndex < internal.scrollOffset) {
					internal.scrollOffset = cursorLineIndex;
				} else if (cursorLineIndex >= internal.scrollOffset + maxVisibleLines) {
					internal.scrollOffset = cursorLineIndex - maxVisibleLines + 1;
				}
			}
			const maxScrollOffset = Math.max(0, layoutLines.length - maxVisibleLines);
			internal.scrollOffset = Math.max(0, Math.min(internal.scrollOffset, maxScrollOffset));

			const slice = layoutLines.slice(
				internal.scrollOffset,
				internal.scrollOffset + maxVisibleLines,
			);
			visibleRows = Math.max(1, slice.length);
			internal.renderedVisibleLineCount = visibleRows;
			hiddenBelow = Math.max(0, layoutLines.length - (internal.scrollOffset + slice.length));
			visibleBodyRawLines = slice.map((ll) =>
				renderComposerLayoutLineWithCursor({
					layoutLine: ll,
					contentWidth: innerWidth,
					focused: this.focused,
					segmentGraphemes: internal.segment
						? (txt) => internal.segment!(txt, "grapheme")
						: undefined,
				}),
			);

			internal.renderedAutocompleteHeight = 0;
			if (internal.autocompleteState && internal.autocompleteList) {
				autocompleteLines = internal.autocompleteList.render(innerWidth);
				internal.renderedAutocompleteHeight = autocompleteLines.length;
			}
		} else {
			const baseLines = super.render(innerWidth);
			visibleRows = internal.renderedVisibleLineCount ?? Math.max(1, baseLines.length - 2);
			this.totalVisualLineCount = Math.max(visibleRows, internal.scrollOffset + visibleRows);
			visibleBodyRawLines = baseLines.slice(1, 1 + visibleRows);
			autocompleteLines = baseLines.slice(visibleRows + 2);
		}

		const theme = this.deps.getTheme();
		const light = isLightTheme(theme);
		const chevron = light ? fgRgb(37, 99, 235, "›") : fgRgb(125, 207, 255, "›");
		const hooks = getComposerHooks();
		const isEmpty = internal.isEditorEmpty();
		let activePlaceholder: string | undefined;
		if (this.isDraftCompletelyEmpty()) {
			for (const featureHook of listAllComposerHooks()) {
				const candidate = featureHook.getEmptyPlaceholder?.(this);
				if (candidate) {
					activePlaceholder = candidate;
					break;
				}
			}
		}

		const topRendered = renderComposerTopBorder({
			boxWidth,
			outerPad,
			pi: this.deps.pi,
			ctx: this.deps.ctx,
			theme,
			paintBorder: bLine,
			hoveredBadge: this.hoveredBadge,
			transientHint: this.getTransientHint(),
			statusProbe: internal,
			scrollOffset: internal.scrollOffset,
			visibleRows,
			onAbortActiveTurn: () => this.abortActiveTurn(),
			onScrollUp: (step) => {
				this.scrollDraftBy(step);
			},
		});
		this.topHits = topRendered.hits;

		const out: string[] = [topRendered.line];
		for (let i = 0; i < visibleRows; i += 1) {
			const visualIdx = internal.scrollOffset + i;
			const leftPrefix =
				visualIdx === 0
					? `${outerMargin}${bLine("│")} ${chevron} `
					: `${outerMargin}${bLine("│")}   `;
			const rightSuffix = ` ${bLine("│")}${outerMargin}`;

			let cell: string;
			if (isEmpty && i === 0) {
				cell = renderComposerEmptyPlaceholderCell({
					innerWidth,
					theme,
					focused: this.focused,
					placeholderText: activePlaceholder ?? COMPOSER_PLACEHOLDER,
				});
			} else {
				const rawInner = visibleBodyRawLines[i] ?? "";
				const decorated = hooks?.decorateRenderedLine
					? hooks.decorateRenderedLine(rawInner, visualIdx, this)
					: rawInner;
				cell = fitExactComposerWidth(decorated, innerWidth);
			}

			out.push(`${leftPrefix}${cell}${rightSuffix}`);
		}

		const bottomRendered = renderComposerBottomBorder({
			boxWidth,
			outerPad,
			hiddenBelow,
			bottomRowY: visibleRows + 1,
			visibleRows,
			pi: this.deps.pi,
			ctx: this.deps.ctx,
			theme,
			paintBorder: bLine,
			hoveredBadge: this.hoveredBadge,
			onScrollDown: (step) => {
				this.scrollDraftBy(step);
			},
		});
		this.bottomHits = bottomRendered.hits;
		out.push(bottomRendered.line);

		const acLeftPad = " ".repeat(outerPad + 4);
		const acRightPad = " ".repeat(outerPad + 2);
		for (const acLine of autocompleteLines) {
			out.push(`${acLeftPad}${fitExactComposerWidth(acLine, innerWidth)}${acRightPad}`);
		}

		return out;
	}

	override handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		const hooks = getComposerHooks();
		const totalWidth = event.width ?? 80;
		const boxEvent = event;
		const { compact, leftOffset, innerWidth, visualLines } = this.resolveBoxLayout(totalWidth);
		const internal = this.internals();
		const visibleRows = internal.renderedVisibleLineCount ?? 1;
		const bottomBorderRow = visibleRows + 1;
		const autocompleteStartRow = visibleRows + 2;
		const inBox = boxEvent.y >= 0 && boxEvent.y < autocompleteStartRow;
		let hoverStateChanged = false;

		if (boxEvent.type === "wheel" && boxEvent.wheelDelta && inBox) {
			if (visualLines.length > visibleRows) {
				const maxScroll = Math.max(0, visualLines.length - visibleRows);
				const prevScroll = internal.scrollOffset ?? 0;
				const nextScroll = Math.max(0, Math.min(maxScroll, prevScroll + boxEvent.wheelDelta));
				const changed = nextScroll !== prevScroll;
				this.manualScrollActive = true;
				if (changed) {
					internal.scrollOffset = nextScroll;
				}
				return { handled: true, render: changed };
			}
		}

		const findBorderHit = (x: number, y: number): HitBox | undefined => {
			if (y === 0) return this.topHits.find((h) => x >= h.xStart && x < h.xEnd);
			if (y === bottomBorderRow)
				return this.bottomHits.find((h) => x >= h.xStart && x < h.xEnd);
			return undefined;
		};

		if (boxEvent.type === "move") {
			if (inBox) {
				claimHover(this, () => {
					if (this.editorHovered || this.hoveredBadge) {
						this.editorHovered = false;
						this.hoveredBadge = null;
						hooks?.onPointerOrCursorChange?.({ hovered: false }, this);
						this.tui.requestRender();
					}
				});
				hooks?.onPointerOrCursorChange?.(
					{
						hovered: true,
						mouseX: boxEvent.x,
						mouseY: boxEvent.y,
						screenX: boxEvent.screenX,
						screenY: boxEvent.screenY,
						width: totalWidth,
					},
					this,
				);
				const nextBadge = findBorderHit(boxEvent.x, boxEvent.y)?.id ?? null;
				if (!this.editorHovered || nextBadge !== this.hoveredBadge) {
					this.editorHovered = true;
					this.hoveredBadge = nextBadge;
					hoverStateChanged = true;
				}
			} else if (this.editorHovered || this.hoveredBadge) {
				this.editorHovered = false;
				this.hoveredBadge = null;
				hooks?.onPointerOrCursorChange?.({ hovered: false }, this);
				hoverStateChanged = true;
			}
			if (inBox) {
				return hoverStateChanged ? { handled: true, render: true } : undefined;
			}
		}

		if (
			boxEvent.type === "press" &&
			boxEvent.button === "left" &&
			(boxEvent.y === 0 || boxEvent.y === bottomBorderRow)
		) {
			const hit = findBorderHit(boxEvent.x, boxEvent.y);
			if (hit) {
				return { handled: true, focus: true, render: false };
			}
		}

		if (
			boxEvent.type === "click" &&
			boxEvent.button === "left" &&
			(boxEvent.y === 0 || boxEvent.y === bottomBorderRow)
		) {
			const hit = findBorderHit(boxEvent.x, boxEvent.y);
			if (hit) {
				hit.onClick();
				return { handled: true, focus: true, render: true };
			}
			return { handled: true, focus: true };
		}

		if (boxEvent.type === "click" && boxEvent.y >= 1 && boxEvent.y <= visibleRows) {
			this.manualScrollActive = false;
			if (boxEvent.button === "left" && boxEvent.y === 1 && this.isDraftCompletelyEmpty()) {
				for (const featureHook of listAllComposerHooks()) {
					if (featureHook.onEmptyPlaceholderClick?.(this)) {
						return { handled: true, focus: true, render: true };
					}
				}
			}
		}

		if (
			boxEvent.y >= autocompleteStartRow &&
			boxEvent.type !== "wheel" &&
			(boxEvent.x < leftOffset || boxEvent.x >= leftOffset + innerWidth)
		) {
			if (boxEvent.type === "click") {
				return { handled: true, focus: true, ...(hoverStateChanged ? { render: true } : {}) };
			}
			return hoverStateChanged ? { handled: true, render: true } : undefined;
		}

		const translatedWidth = compact ? Math.max(3, innerWidth) : innerWidth;
		const translatedX = Math.max(0, Math.min(innerWidth, boxEvent.x - leftOffset));
		const superResult = super.handleMouse({
			...boxEvent,
			x: translatedX,
			width: translatedWidth,
		});
		if (boxEvent.type === "click") {
			hooks?.onPointerOrCursorChange?.(
				{
					hovered: this.editorHovered,
					mouseX: boxEvent.x,
					mouseY: boxEvent.y,
					screenX: boxEvent.screenX,
					screenY: boxEvent.screenY,
					width: totalWidth,
				},
				this,
			);
		}
		if (hoverStateChanged) {
			return { ...(superResult ?? { handled: true }), handled: true, render: true };
		}
		return superResult;
	}
}

export function mountComposer(pi: ExtensionAPI, ctx: ExtensionContext): void {
	if (ctx.mode !== "tui" || !ctx.hasUI) return;

	installMidTurnQueueUi(() => ctx.ui.theme);
	bindComposerWorkingIndicator(ctx);

	const apiKey = pi as unknown as object;
	let previousFactory: ReturnType<ExtensionContext["ui"]["getEditorComponent"]>;
	if (UPSTREAM_EDITOR_FACTORIES.has(apiKey)) {
		previousFactory = UPSTREAM_EDITOR_FACTORIES.get(apiKey);
	} else {
		const currentFactory = ctx.ui.getEditorComponent() as
			| (NonNullable<ReturnType<ExtensionContext["ui"]["getEditorComponent"]>> & {
					[COMPOSER_FACTORY_ORIGIN]?: ReturnType<ExtensionContext["ui"]["getEditorComponent"]>;
			  })
			| undefined;
		previousFactory =
			currentFactory && COMPOSER_FACTORY_ORIGIN in currentFactory
				? currentFactory[COMPOSER_FACTORY_ORIGIN]
				: currentFactory;
		UPSTREAM_EDITOR_FACTORIES.set(apiKey, previousFactory);
	}

	const factory = ((tui: TUI, editorTheme: EditorTheme, keybindings: KeybindingsManager) => {
		const deps: PiUiComposerDeps = {
			pi,
			ctx,
			getTheme: () => ctx.ui.theme,
		};

		const existing = previousFactory?.(tui, editorTheme, keybindings);
		const editor =
			existing instanceof PiUiComposerEditor
				? (existing.updateDeps(deps), existing)
				: new PiUiComposerEditor(tui, editorTheme, keybindings, deps);
		setActiveComposerEditor(editor);

		setRequestRender(() => tui.requestRender());
		setAppActionRunner((actionId: string): boolean => {
			const handler = editor.actionHandlers.get(actionId as AppKeybinding);
			if (typeof handler === "function") {
				handler();
				return true;
			}
			return false;
		});

		return editor;
	}) as NonNullable<ReturnType<ExtensionContext["ui"]["getEditorComponent"]>> & {
		[COMPOSER_FACTORY_ORIGIN]?: unknown;
	};
	factory[COMPOSER_FACTORY_ORIGIN] = previousFactory;

	registerSlotOwnershipChangeListener("composer.editorSlot", (slotId, ownerId) => {
		if (slotId !== "editor") return;
		if (ownerId !== PI_UI_OWNER_ID) {
			getActiveComposerEditor()?.dispose();
			setActiveComposerEditor(undefined);
		}
	});

	ctx.ui.setEditorComponent(factory);
}
