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
	isKeyRelease,
	matchesKey,
	type AutocompleteProvider,
	type EditorTheme,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { fgRgb, isLightTheme, type HitBox, type RgbTuple } from "../../shared/ansi.ts";
import * as port from "../../shared/composer-port.ts";
import { t } from "../../shared/i18n.ts";
import { matchesLayoutChord } from "../../shared/keyboard-layout.ts";
import { hasBlockingModalOverlay } from "../../shared/modal-card.ts";
import { claimHover } from "../../shared/runtime-hooks.ts";
import {
	isSlotOwnedByPiUi,
} from "../slot-arbitration/index.ts";
import { runAppAction } from "../../shared/ui-action-bridge.ts";
import { sanitizePromptDraftOrHistoryText } from "../prompt-chips/index.ts";
import { computeChipAutoSpaceInsertion } from "./composer-atomic-nav.ts";
import * as core from "./composer-draft-core.ts";
import * as ei from "./composer-editor-internals.ts";
import {
	computeNextEditingSkillToken,
	confirmSkillAwareComposerAutocomplete,
	createSkillAwareAutocompleteProvider,
	isTypingOrBackspaceForSkillToken,
	tryHandleComposerSkillChipClick,
	type EditingSkillTokenRange,
} from "./composer-skill-chips.ts";
import {
	fitExactComposerWidth,
	renderComposerBottomBorder,
	renderComposerEmptyPlaceholderCell,
	renderComposerTopBorder,
	resolveComposerFrameBorderRgb,
} from "./chrome-projection.ts";
import { closeActiveComposerPopover, openComposerPopover } from "./composer-popovers.ts";
import {
	hasQueuedMidTurnMessages,
	resolveComposerMidTurnInput,
	sendNowDraftMidTurn,
	sendNowTopQueuedMidTurnItem,
	tryRouteMidTurnSubmitToFollowUp,
} from "./mid-turn-queue.ts";

export {
	COMPOSER_PLACEHOLDER,
	registerComposerHooks,
} from "../../shared/composer-port.ts";
export { computeComposerMaxVisibleLines } from "./composer-draft-core.ts";

export function getActiveComposerEditor(): PiUiComposerEditor | undefined {
	return port.getActiveComposerEditor<PiUiComposerEditor>();
}

export function setActiveComposerEditor(editor: PiUiComposerEditor | undefined): void {
	port.setActiveComposerEditor(editor);
}

export interface PiUiComposerDeps {
	readonly pi: ExtensionAPI;
	readonly ctx: ExtensionContext;
	readonly getTheme: () => Theme;
}

export class PiUiComposerEditor extends CustomEditor implements core.ChromeComposerAccess {
	private deps: PiUiComposerDeps;
	private editorHovered = false;
	private lastPointer: core.ComposerPointerSnapshot | undefined;
	private hoveredBadge: string | null = null;
	private topHits: HitBox[] = [];
	private bottomHits: HitBox[] = [];
	private manualScrollActive = false;
	private totalVisualLineCount = 1;
	private undoSnapshots: unknown[] = [];
	private redoStack: ei.ComposerRedoEntry[] = [];
	private pendingUndoCapture: { hasValue: boolean; value: unknown } | undefined;
	private restoringUndo = false;
	private applyingRedo = false;
	private acceptedSuggestionUndoArmed = false;
	private transientHint: core.ComposerTransientHint | undefined;
	private transientHintTimer: ReturnType<typeof setTimeout> | undefined;
	private lastEmptyEscAt = 0;
	private lastQueuedAt = 0;
	private explicitSteerInFlight = false;
	private pendingPasteStartPrefix = "";
	private editingSkillToken: EditingSkillTokenRange | undefined;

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
		ei.installComposerChipHooks(this, {
			undoSnapshots: this.undoSnapshots,
			redoStack: this.redoStack,
			getPendingUndoCapture: () => this.pendingUndoCapture,
			clearPendingUndoCapture: () => { this.pendingUndoCapture = undefined; },
			isApplyingRedo: () => this.applyingRedo,
			isRestoringUndo: () => this.restoringUndo,
			setRestoringUndo: (value) => { this.restoringUndo = value; },
			resetAcceptedSuggestionUndo: () => { this.acceptedSuggestionUndoArmed = false; },
			onModelCommand: () => openComposerPopover(this.deps.pi, this.deps.ctx, "model"),
			onThinkingCommand: () => openComposerPopover(this.deps.pi, this.deps.ctx, "thinking"),
			onMidTurnSubmitFallback: (trimmedText) =>
				tryRouteMidTurnSubmitToFollowUp({
					trimmedText, explicitSteer: this.explicitSteerInFlight, isSessionIdle: this.isSessionIdle(),
					addToHistory: (entry) => this.addToHistory(entry), onQueued: () => { this.lastQueuedAt = Date.now(); },
				}),
		});
	}

	private resolveBoxLayout(totalWidth: number) {
		const geo = core.computeComposerBoxGeometry(totalWidth);
		const lastWidth = ei.getEditorLastWidth(this);
		const wrapWidth = lastWidth && lastWidth > 0 ? lastWidth : geo.fallbackWrapWidth;
		const visualLines: core.ComposerVisualLineEntry[] =
			ei.callEditorBuildVisualLineMap(this, wrapWidth) ??
			ei.getEditorState(this).lines.map((line, idx) => ({ logicalLine: idx, startCol: 0, length: line.length }));
		return { ...geo, visualLines };
	}

	getTui(): TUI { return this.tui; }

	getTransientHint(): core.ComposerTransientHint | undefined {
		const check = core.resolveActiveTransientHint(this.transientHint, Date.now());
		if (check.expired) this.clearTransientHint();
		return check.active;
	}

	private showTransientHint(kind: core.ComposerTransientHintKind, durationMs: number): void {
		this.clearTransientHint();
		const text = kind === "esc-clear" ? t("composer.escAgainToClear") : t("composer.pressCtrlCToStop");
		this.transientHint = { kind, text, expiresAt: Date.now() + durationMs };
		this.transientHintTimer = setTimeout(() => {
			this.transientHintTimer = undefined;
			this.transientHint = undefined;
			this.tui.requestRender();
		}, durationMs);
		this.transientHintTimer.unref?.();
		this.tui.requestRender();
	}

	clearTransientHint(): void {
		if (this.transientHintTimer) { clearTimeout(this.transientHintTimer); this.transientHintTimer = undefined; }
		this.transientHint = undefined;
	}

	private disposeSessionActions: (() => void) | undefined;

	bindSessionActions(dispose: () => void): void {
		this.disposeSessionActions?.();
		this.disposeSessionActions = dispose;
	}

	dispose(): void {
		this.clearTransientHint();
		this.disposeSessionActions?.();
		this.disposeSessionActions = undefined;
	}

	private emitPointerOrCursorChange(
		mode: "preserve-pointer" | "clear-pointer" | "clear-hover" | core.ComposerPointerSnapshot,
	): void {
		if (mode === "clear-hover") {
			this.editorHovered = false;
			this.lastPointer = undefined;
		} else if (mode === "clear-pointer") {
			this.lastPointer = undefined;
		} else if (mode !== "preserve-pointer") {
			this.lastPointer = mode;
		}
		const pointer = this.editorHovered ? this.lastPointer : undefined;
		const totalWidth = pointer?.width ?? this.tui?.terminal?.columns ?? 80;
		const { leftOffset, visualLines } = this.resolveBoxLayout(totalWidth);
		const info = ei.resolveComposerPointerInfo({
			editor: this,
			tui: this.tui,
			focused: this.focused,
			hovered: this.editorHovered,
			pointer,
			renderedBoxHeight: this.getRenderedBoxHeight(),
			leftOffset,
			visualLines,
		});
		port.dispatchComposerPointerOrCursorChange(info, this);
	}

	syncPointerState(options?: { readonly clearHover?: boolean }): void {
		this.emitPointerOrCursorChange(options?.clearHover ? "clear-hover" : "preserve-pointer");
	}

	clearDraftWithUndo(): void {
		const preSnap = port.getComposerHooks()?.captureUndoState?.(this);
		this.clearTransientHint();
		this.setTextWithUndoSnapshot("", preSnap);
		this.emitPointerOrCursorChange("clear-pointer");
		this.tui.requestRender();
	}

	performUndo(): void {
		this.clearTransientHint();
		ei.callEditorUndo(this);
		if (ei.callEditorIsEmpty(this)) this.acceptedSuggestionUndoArmed = false;
		this.emitPointerOrCursorChange("clear-pointer");
		this.tui.requestRender();
	}

	performRedo(): boolean {
		const entry = this.redoStack.pop();
		if (!entry) return false;
		this.clearTransientHint();
		ei.performComposerRedo({
			editor: this,
			entry,
			setPendingUndo: (val) => { this.pendingUndoCapture = val; },
			setFlags: (applying, restoring) => { this.applyingRedo = applying; this.restoringUndo = restoring; },
			notifyChange: (text) => this.onChange?.(text),
		});
		this.emitPointerOrCursorChange("clear-pointer");
		this.tui.requestRender();
		return true;
	}

	isSessionIdle(): boolean { return this.deps.ctx.isIdle(); }
	isDraftCompletelyEmpty(): boolean { return ei.callEditorIsEmpty(this) && !port.hasComposerDraftAttachments(); }
	getRenderedBoxHeight(): number { return Math.max(1, ei.getEditorRenderedVisibleLineCount(this) ?? 1) + 2; }
	updateDeps(deps: PiUiComposerDeps): void { this.deps = deps; }
	matchesKeybinding(data: string, action: string): boolean { return Boolean(ei.getEditorKeybindings(this)?.matches(data, action as AppKeybinding)); }
	override getPaddingX(): number { return 0; }
	override setPaddingX(_padding: number): void { super.setPaddingX(0); }
	clearPopoverHoverState(): void { if (this.hoveredBadge?.startsWith("popover-")) this.hoveredBadge = null; }
	resolveFrameBorderRgb(): RgbTuple { return resolveComposerFrameBorderRgb(this.deps.getTheme()); }
	private paintBorder(text: string): string { return fgRgb(this.resolveFrameBorderRgb(), text); }

	acceptTextWithUndoSnapshot(text: string): void {
		this.setTextWithUndoSnapshot(text, port.getComposerHooks()?.captureUndoState?.(this));
		this.acceptedSuggestionUndoArmed = true;
		this.emitPointerOrCursorChange("clear-pointer");
		this.tui.requestRender();
	}

	getCharBeforeCursor(): string {
		const state = ei.getEditorState(this);
		const currentLine = state.lines[state.cursorLine] ?? "";
		return state.cursorCol > 0 ? (currentLine[state.cursorCol - 1] ?? "") : "";
	}

	getCharAfterCursor(): string {
		const state = ei.getEditorState(this);
		const currentLine = state.lines[state.cursorLine] ?? "";
		return state.cursorCol < currentLine.length ? (currentLine[state.cursorCol] ?? "") : "";
	}

	scrollDraftBy(delta: number): boolean {
		const visibleRows = Math.max(1, ei.getEditorRenderedVisibleLineCount(this) ?? 1);
		const { nextScroll, changed } = core.computeComposerWheelScroll(
			ei.getEditorScrollOffset(this),
			delta,
			visibleRows,
			this.totalVisualLineCount,
		);
		this.manualScrollActive = true;
		if (!changed) return false;
		ei.setEditorScrollOffset(this, nextScroll);
		this.tui.requestRender();
		return true;
	}

	override setText(text: string): void {
		this.manualScrollActive = false;
		this.editingSkillToken = undefined;
		super.setText(sanitizePromptDraftOrHistoryText(text, { cwd: this.deps.ctx.cwd }));
	}

	override addToHistory(text: string): void {
		super.addToHistory?.(
			sanitizePromptDraftOrHistoryText(text, { cwd: this.deps.ctx.cwd, rewriteImageMarkers: true }),
		);
	}

	syncDraftLinesWithCursor(
		syncFn: (
			lines: string[],
			cursorLine: number,
			cursorCol: number,
		) => { lines: string[]; cursorLine: number; cursorCol: number; changed: boolean },
	): string | undefined {
		const state = ei.getEditorState(this);
		const synced = syncFn(state.lines, state.cursorLine, state.cursorCol);
		if (!synced.changed) return undefined;
		state.lines = synced.lines;
		ei.callEditorSetCursorCol(this, synced.cursorCol);
		return synced.lines.join("\n");
	}

	insertTextWithUndoSnapshot(text: string, preCapturedSnapshot?: unknown): void {
		if (!text) return;
		this.manualScrollActive = false;
		this.pendingUndoCapture = { hasValue: true, value: preCapturedSnapshot };
		try {
			ei.callEditorInsertTextAtCursor(this, text);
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
			const state = ei.getEditorState(this);
			if (state.cursorCol > 0) ei.callEditorSetCursorCol(this, state.cursorCol - 1);
		}
	}

	setTextWithUndoSnapshot(text: string, preCapturedSnapshot?: unknown): void {
		this.manualScrollActive = false;
		const sameText =
			preCapturedSnapshot !== undefined &&
			this.getText() === ei.callEditorNormalizeText(this, text);
		this.pendingUndoCapture = { hasValue: true, value: preCapturedSnapshot };
		try {
			if (sameText) ei.callEditorPushUndoSnapshot(this);
			this.setText(text);
		} finally {
			this.pendingUndoCapture = undefined;
		}
	}

	private submitExplicitSteer(text: string): void {
		this.explicitSteerInFlight = true;
		try { this.onSubmit?.(text); } finally { this.explicitSteerInFlight = false; }
	}

	triggerMidTurnAction(action: "queue" | "steer" | "send-now"): void {
		const expanded = (this.getExpandedText?.() ?? this.getText()).trim();
		if (action === "send-now") {
			if (expanded.length > 0) void sendNowDraftMidTurn(expanded, this);
			else if (hasQueuedMidTurnMessages()) void sendNowTopQueuedMidTurnItem();
			return;
		}
		if (expanded.length === 0) return;
		this.lastQueuedAt = Date.now();
		if (action === "queue") runAppAction("app.message.followUp");
		else this.submitExplicitSteer(expanded);
	}

	private handleEscapeKey(): void {
		if (closeActiveComposerPopover()) return;
		if (!this.isSessionIdle()) {
			this.showTransientHint("ctrl-c-stop", 1500);
			return;
		}
		if (!this.isDraftCompletelyEmpty()) {
			if (this.getTransientHint()?.kind === "esc-clear") {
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
	}

	private handleDraftControlKeys(data: string): boolean {
		if ((data === "\x03" || matchesLayoutChord(data, "ctrl+c")) && !this.isSessionIdle()) {
			this.clearTransientHint();
			this.deps.ctx.abort();
			this.tui.requestRender();
			return true;
		}
		if (this.isDraftCompletelyEmpty() && port.dispatchComposerEmptyDraftInput(data, this)) {
			this.clearTransientHint();
			this.lastEmptyEscAt = 0;
			this.emitPointerOrCursorChange("clear-pointer");
			this.tui.requestRender();
			return true;
		}
		if (data === "\x1b" || matchesKey(data, "escape")) {
			this.handleEscapeKey();
			return true;
		}
		this.clearTransientHint();
		this.lastEmptyEscAt = 0;
		return false;
	}

	private handleComposerShortcuts(data: string): boolean {
		if (data.startsWith("\x1b[200~")) return false;
		const blocked = isKeyRelease(data) || hasBlockingModalOverlay(this.tui);
		if (!blocked && matchesLayoutChord(data, "alt+m") && isSlotOwnedByPiUi("shortcut:alt+m")) {
			openComposerPopover(this.deps.pi, this.deps.ctx, "mode");
			return true;
		}
		if (this.onExtensionShortcut?.(data)) return true;
		if (blocked) return false;
		if (matchesLayoutChord(data, "ctrl+shift+z") || matchesLayoutChord(data, "ctrl+y")) {
			this.performRedo();
			return true;
		}
		if (matchesLayoutChord(data, "ctrl+z")) {
			this.performUndo();
			return true;
		}
		return this.isShowingAutocomplete() ? false : this.handleDraftControlKeys(data);
	}

	private tryHandleChipDelete(data: string): boolean {
		if (
			data.includes("\x1b[200~") ||
			isKeyRelease(data) ||
			this.isShowingAutocomplete() ||
			hasBlockingModalOverlay(this.tui)
		) {
			return false;
		}
		const direction = this.matchesKeybinding(data, "tui.editor.deleteCharBackward")
			? "backward"
			: this.matchesKeybinding(data, "tui.editor.deleteCharForward")
				? "forward"
				: undefined;
		if (!direction) return false;
		const deleted = ei.tryDeleteAtomicChipWithSpaceCollapse({
			editor: this,
			direction,
			setPendingUndo: (val) => {
				this.pendingUndoCapture = val;
			},
			notifyChange: (text) => this.onChange?.(text),
		});
		if (!deleted) return false;
		this.emitPointerOrCursorChange("clear-pointer");
		this.tui.requestRender();
		return true;
	}

	private applyEnterDecision(decision: core.ComposerMidTurnDecision): boolean {
		switch (decision.kind) {
			case "noop": return true;
			case "send-now-draft": void sendNowDraftMidTurn(decision.expanded, this); return true;
			case "send-now-queued": void sendNowTopQueuedMidTurnItem(); return true;
			case "queue-followup": this.lastQueuedAt = Date.now(); runAppAction("app.message.followUp"); return true;
			case "submit-steer": this.lastQueuedAt = Date.now(); this.submitExplicitSteer(decision.expanded); return true;
			case "submit-idle": super.handleInput("\r"); this.emitPointerOrCursorChange("clear-pointer"); return true;
			case "insert-newline": ei.callBaseEditorHandleInput(this, "\n"); this.emitPointerOrCursorChange("clear-pointer"); return true;
			case "passthrough": return false;
		}
	}

	getEditingSkillToken(): EditingSkillTokenRange | undefined {
		return this.editingSkillToken;
	}

	override setAutocompleteProvider(provider: AutocompleteProvider): void {
		super.setAutocompleteProvider(createSkillAwareAutocompleteProvider(provider));
	}

	override handleInput(rawData: string): void {
		this.manualScrollActive = false;
		const inPaste = ei.isEditorInPaste(this);
		const reassembled = core.reassemblePasteStartPrefix(rawData, inPaste, this.pendingPasteStartPrefix);
		this.pendingPasteStartPrefix = reassembled.nextPendingPrefix;
		const data = reassembled.data;
		if (!inPaste && data.length === 0) return;

		if (inPaste) {
			this.editingSkillToken = undefined;
			ei.handleComposerInPasteInput(this, data, () => this.emitPointerOrCursorChange("clear-pointer"));
			return;
		}
		if (this.handleComposerShortcuts(data) || port.dispatchComposerInterceptInput(data, this)) return;
		if (this.tryHandleChipDelete(data)) { this.editingSkillToken = undefined; return; }
		if (data.includes("\x1b[200~")) {
			this.editingSkillToken = undefined;
			ei.callBaseEditorHandleInput(this, data);
			this.emitPointerOrCursorChange("clear-pointer");
			return;
		}

		if (
			this.isShowingAutocomplete() &&
			this.matchesKeybinding(data, "tui.select.confirm") &&
			confirmSkillAwareComposerAutocomplete({
				editor: this,
				clearEditingSkillToken: () => { this.editingSkillToken = undefined; },
				notifyChange: () => this.onChange?.(this.getText()),
				confirmBase: () => "none",
			}) === "applied"
		) {
			this.emitPointerOrCursorChange("clear-pointer");
			return;
		}

		const midTurn = resolveComposerMidTurnInput({
			host: this, data, hasBlockingModal: hasBlockingModalOverlay(this.tui),
			confirmAutocomplete: () => confirmSkillAwareComposerAutocomplete({
				editor: this,
				clearEditingSkillToken: () => { this.editingSkillToken = undefined; },
				notifyChange: () => this.onChange?.(this.getText()),
				confirmBase: () => this.confirmAutocomplete(),
			}),
			lastQueuedAt: this.lastQueuedAt,
		});
		if (midTurn.kind === "autocomplete-applied") { this.emitPointerOrCursorChange("clear-pointer"); return; }
		if (this.applyEnterDecision(midTurn.decision)) return;

		const wasShowingAutocomplete = this.isShowingAutocomplete();
		const isTab = this.matchesKeybinding(data, "tui.input.tab");
		const wasTyping = isTypingOrBackspaceForSkillToken(
			data,
			this.matchesKeybinding(data, "tui.editor.deleteCharBackward"),
		);
		const savedShortcut = this.onExtensionShortcut;
		this.onExtensionShortcut = undefined;
		try {
			super.handleInput(data);
		} finally {
			this.onExtensionShortcut = savedShortcut;
		}
		const state = ei.getEditorState(this);
		this.editingSkillToken =
			wasShowingAutocomplete && isTab && !this.isShowingAutocomplete()
				? undefined
				: computeNextEditingSkillToken({
						editor: this, lines: state.lines, cursorLine: state.cursorLine, cursorCol: state.cursorCol,
						current: this.editingSkillToken, wasTypingInput: wasTyping, isShowingAutocomplete: this.isShowingAutocomplete(),
					});
		this.emitPointerOrCursorChange("clear-pointer");
	}

	private abortActiveTurn(): void {
		ei.abortComposerActiveTurn(this.deps.ctx);
		this.tui.requestRender();
	}

	private renderBodyCell(params: {
		readonly rowIdx: number;
		readonly visualIdx: number;
		readonly rawLine: string;
		readonly visualLines: readonly core.ComposerVisualLineEntry[];
		readonly innerWidth: number;
		readonly isEmpty: boolean;
		readonly activePlaceholder: string | undefined;
		readonly theme: Theme;
	}): string {
		if (params.isEmpty && params.rowIdx === 0) {
			return renderComposerEmptyPlaceholderCell({
				innerWidth: params.innerWidth,
				theme: params.theme,
				focused: this.focused,
				placeholderText: params.activePlaceholder ?? port.COMPOSER_PLACEHOLDER,
			});
		}
		const decorated = ei.decorateComposerBodyLine({
			editor: this,
			rawLine: params.rawLine,
			visualIdx: params.visualIdx,
			visualLines: params.visualLines,
			theme: params.theme,
		});
		return fitExactComposerWidth(decorated, params.innerWidth);
	}

	override render(width: number): string[] {
		if (width <= 0) return [];
		const bLine = (s: string) => this.paintBorder(s);
		if (width < 9) {
			const compact = ei.renderComposerCompactBox({
				editor: this,
				width,
				paintBorder: bLine,
				renderBase: (w) => super.render(w),
			});
			this.totalVisualLineCount = Math.max(this.totalVisualLineCount, compact.visCount);
			return compact.lines;
		}

		const { outerPad, boxWidth, innerWidth } = core.computeComposerBoxGeometry(width);
		const outerMargin = " ".repeat(outerPad);
		const plan = ei.buildComposerBodyRenderPlan({
			editor: this,
			innerWidth,
			maxVisibleLines: core.computeComposerMaxVisibleLines(this.tui?.terminal?.rows ?? 24),
			manualScrollActive: this.manualScrollActive,
			focused: this.focused,
			renderBase: (w) => super.render(w),
		});
		this.totalVisualLineCount = plan.totalVisualLineCount;
		const theme = this.deps.getTheme();
		const chevron = isLightTheme(theme) ? fgRgb(37, 99, 235, "›") : fgRgb(125, 207, 255, "›");
		const isEmpty = ei.callEditorIsEmpty(this);
		const activePlaceholder = this.isDraftCompletelyEmpty()
			? port.resolveComposerEmptyPlaceholder(this)
			: undefined;
		const scrollOffset = ei.getEditorScrollOffset(this);

		const topRendered = renderComposerTopBorder({
			boxWidth,
			outerPad,
			pi: this.deps.pi,
			ctx: this.deps.ctx,
			theme,
			paintBorder: bLine,
			hoveredBadge: this.hoveredBadge,
			transientHint: this.getTransientHint(),
			statusProbe: ei.getEditorWorkingIndicatorProbe(this),
			scrollOffset,
			visibleRows: plan.visibleRows,
			onAbortActiveTurn: () => this.abortActiveTurn(),
			onScrollUp: (step) => this.scrollDraftBy(step),
		});
		this.topHits = topRendered.hits;

		const out: string[] = [topRendered.line];
		const { visualLines } = this.resolveBoxLayout(width);
		for (let i = 0; i < plan.visibleRows; i += 1) {
			const visualIdx = scrollOffset + i;
			const leftPrefix =
				visualIdx === 0
					? `${outerMargin}${bLine("│")} ${chevron} `
					: `${outerMargin}${bLine("│")}   `;
			const cell = this.renderBodyCell({
				rowIdx: i,
				visualIdx,
				rawLine: plan.visibleBodyRawLines[i] ?? "",
				visualLines,
				innerWidth,
				isEmpty,
				activePlaceholder,
				theme,
			});
			out.push(`${leftPrefix}${cell} ${bLine("│")}${outerMargin}`);
		}

		const bottomRendered = renderComposerBottomBorder({
			boxWidth,
			outerPad,
			hiddenBelow: plan.hiddenBelow,
			bottomRowY: plan.visibleRows + 1,
			visibleRows: plan.visibleRows,
			pi: this.deps.pi,
			ctx: this.deps.ctx,
			theme,
			paintBorder: bLine,
			hoveredBadge: this.hoveredBadge,
			onScrollDown: (step) => this.scrollDraftBy(step),
		});
		this.bottomHits = bottomRendered.hits;
		out.push(bottomRendered.line);

		const acLeftPad = " ".repeat(outerPad + 4);
		const acRightPad = " ".repeat(outerPad + 2);
		for (const acLine of plan.autocompleteLines) {
			out.push(`${acLeftPad}${fitExactComposerWidth(acLine, innerWidth)}${acRightPad}`);
		}
		return out;
	}

	private handleMouseMove(
		event: TuiMouseEvent,
		inBox: boolean,
		bottomBorderRow: number,
		totalWidth: number,
	): boolean {
		if (!inBox) {
			if (!this.editorHovered && !this.hoveredBadge) return false;
			this.hoveredBadge = null;
			this.emitPointerOrCursorChange("clear-hover");
			return true;
		}
		claimHover(this, () => {
			if (!this.editorHovered && !this.hoveredBadge) return;
			this.hoveredBadge = null;
			this.emitPointerOrCursorChange("clear-hover");
			this.tui.requestRender();
		});
		const nextBadge = core.findComposerBorderHit(event.x, event.y, bottomBorderRow, this.topHits, this.bottomHits)?.id ?? null;
		const changed = !this.editorHovered || nextBadge !== this.hoveredBadge;
		this.editorHovered = true;
		this.hoveredBadge = nextBadge;
		this.emitPointerOrCursorChange({
			x: event.x,
			y: event.y,
			screenX: event.screenX,
			screenY: event.screenY,
			width: totalWidth,
		});
		return changed;
	}

	private handleMouseWheel(
		event: TuiMouseEvent,
		inBox: boolean,
		visibleRows: number,
		visualLineCount: number,
	): TuiMouseEventResult | undefined {
		if (event.type !== "wheel" || !event.wheelDelta || !inBox || visualLineCount <= visibleRows) {
			return undefined;
		}
		const { nextScroll, changed } = core.computeComposerWheelScroll(
			ei.getEditorScrollOffset(this),
			event.wheelDelta,
			visibleRows,
			visualLineCount,
		);
		this.manualScrollActive = true;
		if (changed) ei.setEditorScrollOffset(this, nextScroll);
		return { handled: true, render: changed };
	}

	override handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		const totalWidth = event.width ?? 80;
		const { compact, leftOffset, innerWidth, visualLines } = this.resolveBoxLayout(totalWidth);
		const visibleRows = ei.getEditorRenderedVisibleLineCount(this) ?? 1;
		const bottomBorderRow = visibleRows + 1;
		const inBox = event.y >= 0 && event.y < visibleRows + 2;

		const wheelResult = this.handleMouseWheel(event, inBox, visibleRows, visualLines.length);
		if (wheelResult) return wheelResult;

		let hoverStateChanged = false;
		if (event.type === "move") {
			hoverStateChanged = this.handleMouseMove(event, inBox, bottomBorderRow, totalWidth);
			if (inBox) return hoverStateChanged ? { handled: true, render: true } : undefined;
		}

		const borderResult = core.resolveComposerBorderMouseAction({
			event, bottomBorderRow, topHits: this.topHits, bottomHits: this.bottomHits,
		});
		if (borderResult) return borderResult;

		const skillChipClick = tryHandleComposerSkillChipClick({
			editor: this, event, leftOffset, visibleRows, scrollOffset: ei.getEditorScrollOffset(this),
			lines: ei.getEditorState(this).lines, visualLines,
			editingToken: this.editingSkillToken, cwd: this.deps.ctx.cwd,
			onRemoveSpan: (nextLines, lineIdx, nextCol, undoSnap) => {
				this.editingSkillToken = undefined;
				this.setTextWithUndoSnapshot(nextLines.join("\n"), undoSnap);
				const st = ei.getEditorState(this);
				st.cursorLine = Math.max(0, Math.min(st.lines.length - 1, lineIdx));
				ei.callEditorSetCursorCol(this, nextCol);
				this.tui.requestRender();
			},
		});
		if (skillChipClick) {
			return { handled: true, focus: true, render: skillChipClick === "click" };
		}

		const bodyResult = core.resolveComposerBodyOrMarginMouseAction({
			event, visibleRows, leftOffset, innerWidth, hoverStateChanged,
			onBodyClick: () => { this.manualScrollActive = false; },
			onEmptyPlaceholderClick: () =>
				this.isDraftCompletelyEmpty() && port.dispatchComposerEmptyPlaceholderClick(this),
		});
		if (bodyResult) return bodyResult;

		const translatedWidth = compact ? Math.max(3, innerWidth) : innerWidth;
		const translatedX = Math.max(0, Math.min(innerWidth, event.x - leftOffset));
		const superResult = super.handleMouse({ ...event, x: translatedX, width: translatedWidth });
		if (event.type === "click") {
			this.editingSkillToken = undefined;
			this.emitPointerOrCursorChange({
				x: event.x, y: event.y, screenX: event.screenX, screenY: event.screenY, width: totalWidth,
			});
		}
		return hoverStateChanged
			? { ...(superResult ?? { handled: true }), handled: true, render: true }
			: superResult;
	}
}
