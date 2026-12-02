import type {
	ExtensionContext,
	KeybindingsManager,
	Theme,
} from "@earendil-works/pi-coding-agent";
import {
	Editor,
	truncateToWidth,
	type Component,
	type EditorTheme,
	type Focusable,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { fgRgb } from "../../shared/ansi.ts";
import { getActiveComposerEditor, getComposerHooks } from "../../shared/composer-port.ts";
import { t } from "../../shared/i18n.ts";
import {
	createModalCard,
	getThemeSurfacePalette,
	openModalCard,
	type ModalActionPill,
} from "../../shared/modal-card.ts";
import {
	clearComposerDraftQuotes,
	dispatchQuotesCommand,
	editComposerDraftQuote,
	listComposerDraftQuotes,
	removeComposerDraftQuote,
	type QuotesModalOpenOptions,
} from "./draft-session.ts";
import type { ActiveDraftQuoteItem } from "./quote-model.ts";
import {
	buildQuotePreviewLines,
	buildQuotesListRow,
	clampQuotesListViewport,
	classifyQuotesEditKey,
	classifyQuotesInspectKey,
	MAX_LIST_VISIBLE_ROWS,
	recordQuoteEditSnapshot,
	type QuotesEditHistory,
} from "./quotes-modal-state.ts";

function createEmbeddedEditorTheme(theme: Theme): EditorTheme {
	return {
		borderColor: (s: string) => theme.fg("borderMuted", s),
		selectList: {
			selectedPrefix: (s: string) => theme.fg("accent", s),
			selectedText: (s: string) => theme.fg("accent", s),
			description: (s: string) => theme.fg("muted", s),
			scrollInfo: (s: string) => theme.fg("dim", s),
			noMatch: (s: string) => theme.fg("muted", s),
		},
	};
}

function isEditorMidPaste(editor: Editor): boolean {
	return Reflect.get(editor, "isInPaste") === true;
}

interface QuotesModalInit {
	readonly ctx: ExtensionContext;
	readonly tui: TUI;
	readonly theme: Theme;
	readonly kb: KeybindingsManager;
	readonly done: () => void;
	readonly initialItems: readonly ActiveDraftQuoteItem[];
	readonly options?: QuotesModalOpenOptions;
}

class QuotesModalComponent implements Component, Focusable {
	focused = true;
	readonly capturesViewportInput = true;
	private readonly ctx: ExtensionContext;
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly kb: KeybindingsManager;
	private readonly done: () => void;
	private readonly card = createModalCard();
	private selectedIdx = 0;
	private scrollOffset = 0;
	private hoveredListIdx: number | null = null;
	private rowToItemIdx = new Map<number, number>();
	private mode: "inspect" | "edit" = "inspect";
	private editingQuoteNumber: number | undefined;
	private editBuffer: Editor | undefined;
	private readonly history: QuotesEditHistory = { undoStack: [], redoStack: [] };

	constructor(init: QuotesModalInit) {
		this.ctx = init.ctx;
		this.tui = init.tui;
		this.theme = init.theme;
		this.kb = init.kb;
		this.done = init.done;
		if (init.options?.initialSelectQuoteNumber !== undefined) {
			const foundSelectIdx = init.initialItems.findIndex(
				(it) => it.number === init.options?.initialSelectQuoteNumber,
			);
			if (foundSelectIdx !== -1) this.selectedIdx = foundSelectIdx;
		}
		if (init.options?.initialEditQuoteNumber !== undefined) {
			const foundIdx = init.initialItems.findIndex(
				(it) => it.number === init.options?.initialEditQuoteNumber,
			);
			if (foundIdx !== -1) this.startEditForIndex(foundIdx);
		}
	}

	invalidate(): void {}

	private getItems(): ActiveDraftQuoteItem[] {
		return listComposerDraftQuotes(this.ctx);
	}

	private startEditForIndex(idx: number): boolean {
		const item = this.getItems()[idx];
		if (!item) return false;
		this.selectedIdx = idx;
		this.editingQuoteNumber = item.number;
		const ed = new Editor(this.tui, createEmbeddedEditorTheme(this.theme), { paddingX: 0 });
		ed.focused = true;
		ed.setText(item.entry.text);
		this.history.undoStack.length = 0;
		this.history.redoStack.length = 0;
		this.editBuffer = ed;
		this.mode = "edit";
		return true;
	}

	private cancelEdit(): void {
		this.mode = "inspect";
		this.editingQuoteNumber = undefined;
		this.editBuffer = undefined;
	}

	private syncRemainingAfterMutation(): void {
		const remaining = this.getItems();
		if (remaining.length === 0) {
			this.done();
			return;
		}
		if (this.selectedIdx >= remaining.length) {
			this.selectedIdx = remaining.length - 1;
		}
	}

	private commitEdit(): void {
		if (this.mode !== "edit" || this.editingQuoteNumber === undefined || !this.editBuffer) return;
		const quoteNumber = this.editingQuoteNumber;
		const nextText = this.editBuffer.getText();
		this.cancelEdit();
		editComposerDraftQuote(this.ctx, quoteNumber, nextText);
		this.syncRemainingAfterMutation();
	}

	private removeSelectedQuote(): void {
		const item = this.getItems()[this.selectedIdx];
		if (!item) return;
		removeComposerDraftQuote(this.ctx, item.number);
		this.syncRemainingAfterMutation();
	}

	private clearAllQuotes(): void {
		clearComposerDraftQuotes(this.ctx);
		this.done();
	}

	private renderEditView(width: number, innerWidth: number): string[] {
		const palette = getThemeSurfacePalette(this.theme);
		const editor = this.editBuffer!;
		const quoteNumber = this.editingQuoteNumber!;
		editor.focused = Boolean(this.focused);
		const rawEditorLines = editor.render(Math.max(12, innerWidth - 2));
		const contentLines =
			rawEditorLines.length >= 2
				? rawEditorLines.slice(1, rawEditorLines.length - 1)
				: rawEditorLines;
		const body: string[] = [
			this.theme.fg("muted", t("quotes.modal.editHeader", { num: quoteNumber })),
			this.theme.fg("borderMuted", "─".repeat(innerWidth)),
			...contentLines.map((line) =>
				truncateToWidth(`${fgRgb(palette.accent, "│ ")}${line}`, innerWidth, "…"),
			),
		];

		const editPills: ModalActionPill[] = [
			{
				id: "save-edit",
				label: t("quotes.modal.save"),
				variant: "primary",
				active: true,
				onClick: () => this.commitEdit(),
			},
			{
				id: "cancel-edit",
				label: t("quotes.modal.cancel"),
				variant: "neutral",
				onClick: () => this.cancelEdit(),
			},
		];

		return this.card.render(width, this.theme, {
			title: fgRgb(
				palette.accentBright,
				this.theme.bold(t("quotes.modal.editTitle", { num: quoteNumber })),
			),
			onClose: () => this.cancelEdit(),
			bodyLines: body,
			footerPills: editPills,
			borderVariant: "primary",
		});
	}

	private renderInspectView(
		width: number,
		innerWidth: number,
		items: readonly ActiveDraftQuoteItem[],
	): string[] {
		const palette = getThemeSurfacePalette(this.theme);
		const clamped = clampQuotesListViewport(this.selectedIdx, this.scrollOffset, items.length);
		this.selectedIdx = clamped.selectedIdx;
		this.scrollOffset = clamped.scrollOffset;

		const body: string[] = [];
		const visibleItems = items.slice(this.scrollOffset, this.scrollOffset + MAX_LIST_VISIBLE_ROWS);
		let renderRowIdx = 1;

		for (let i = 0; i < visibleItems.length; i += 1) {
			const itemIdx = this.scrollOffset + i;
			const rowText = buildQuotesListRow({
				item: visibleItems[i]!,
				isSelected: itemIdx === this.selectedIdx,
				isHovered: itemIdx === this.hoveredListIdx,
				innerWidth,
				theme: this.theme,
				palette,
			});
			this.rowToItemIdx.set(renderRowIdx, itemIdx);
			body.push(rowText);
			renderRowIdx += 1;
		}

		body.push(this.theme.fg("borderMuted", "─".repeat(innerWidth)));
		body.push(
			...buildQuotePreviewLines(items[this.selectedIdx]!, innerWidth, this.theme, palette.accent),
		);

		const inspectPills: ModalActionPill[] = [
			{
				id: "edit-quote",
				label: t("quotes.modal.edit"),
				variant: "primary",
				active: true,
				onClick: () => {
					this.startEditForIndex(this.selectedIdx);
				},
			},
			{
				id: "remove-quote",
				label: t("quotes.modal.remove"),
				variant: "danger",
				onClick: () => this.removeSelectedQuote(),
			},
			{
				id: "clear-quotes",
				label: t("quotes.modal.clearAll"),
				variant: "warning",
				onClick: () => this.clearAllQuotes(),
			},
			{
				id: "close-quotes",
				label: t("quotes.modal.close"),
				variant: "neutral",
				onClick: () => this.done(),
			},
		];

		return this.card.render(width, this.theme, {
			title: fgRgb(palette.accentBright, this.theme.bold(t("quotes.modal.title"))),
			headerMeta: this.theme.fg("muted", `${items.length}`),
			onClose: () => this.done(),
			bodyLines: body,
			footerPills: inspectPills,
			borderVariant: "primary",
		});
	}

	render(width: number): string[] {
		this.rowToItemIdx = new Map();
		const palette = getThemeSurfacePalette(this.theme);
		const innerWidth = Math.max(24, width - 4);
		const items = this.getItems();

		if (items.length === 0) {
			return this.card.render(width, this.theme, {
				title: fgRgb(palette.accentBright, this.theme.bold(t("quotes.modal.emptyTitle"))),
				onClose: () => this.done(),
				bodyLines: [this.theme.fg("muted", t("quotes.modal.emptyBody"))],
				borderVariant: "primary",
			});
		}
		if (this.mode === "edit" && this.editBuffer && this.editingQuoteNumber !== undefined) {
			return this.renderEditView(width, innerWidth);
		}
		return this.renderInspectView(width, innerWidth, items);
	}

	private handleEditInput(data: string, editor: Editor): void {
		if (isEditorMidPaste(editor) || data.includes("\x1b[200~")) {
			editor.handleInput(data);
			this.tui.requestRender();
			return;
		}
		const action = classifyQuotesEditKey(data);
		switch (action.kind) {
			case "cancel":
				this.cancelEdit();
				this.tui.requestRender();
				return;
			case "newline-prefix":
				editor.insertTextAtCursor("\n");
				if (action.tail.length > 0) this.handleInput(action.tail);
				this.tui.requestRender();
				return;
			case "newline":
				editor.insertTextAtCursor("\n");
				this.tui.requestRender();
				return;
			case "redo": {
				const redoText = this.history.redoStack.pop();
				if (redoText !== undefined) {
					this.history.undoStack.push(editor.getText());
					editor.setText(redoText);
					this.tui.requestRender();
				}
				return;
			}
			case "undo": {
				const undoText = this.history.undoStack.pop();
				if (undoText !== undefined) {
					this.history.redoStack.push(editor.getText());
					editor.setText(undoText);
					this.tui.requestRender();
				}
				return;
			}
			case "commit":
				this.commitEdit();
				this.tui.requestRender();
				return;
			case "editor": {
				const beforeText = editor.getText();
				editor.handleInput(data);
				recordQuoteEditSnapshot(this.history, beforeText, editor.getText());
				this.tui.requestRender();
			}
		}
	}

	private handleInspectInput(data: string): void {
		const items = this.getItems();
		if (items.length === 0) {
			this.done();
			return;
		}
		const action = classifyQuotesInspectKey(data, this.kb);
		switch (action) {
			case "close":
				this.done();
				return;
			case "up":
				this.selectedIdx = Math.max(0, this.selectedIdx - 1);
				break;
			case "down":
				this.selectedIdx = Math.min(items.length - 1, this.selectedIdx + 1);
				break;
			case "pageUp":
				this.selectedIdx = Math.max(0, this.selectedIdx - MAX_LIST_VISIBLE_ROWS);
				break;
			case "pageDown":
				this.selectedIdx = Math.min(items.length - 1, this.selectedIdx + MAX_LIST_VISIBLE_ROWS);
				break;
			case "edit":
				this.startEditForIndex(this.selectedIdx);
				break;
			case "remove":
				this.removeSelectedQuote();
				break;
			case "clear":
				this.clearAllQuotes();
				break;
			case "none":
				return;
		}
		this.tui.requestRender();
	}

	handleInput(data: string): void {
		if (this.mode === "edit" && this.editBuffer) {
			this.handleEditInput(data, this.editBuffer);
			return;
		}
		this.handleInspectInput(data);
	}

	private handleInspectListClick(
		rowY: number,
		clickCount: number,
		items: readonly ActiveDraftQuoteItem[],
	): boolean {
		if (this.mode !== "inspect") return false;
		const hitIdx = this.rowToItemIdx.get(rowY);
		if (hitIdx === undefined || !items[hitIdx]) return false;
		if (this.selectedIdx === hitIdx && clickCount >= 2) {
			this.startEditForIndex(hitIdx);
		} else {
			this.selectedIdx = hitIdx;
		}
		return true;
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		const items = this.getItems();
		if (this.mode === "inspect" && event.type === "wheel" && event.wheelDelta && items.length > 0) {
			const delta = event.wheelDelta < 0 ? -1 : 1;
			this.selectedIdx = Math.max(0, Math.min(items.length - 1, this.selectedIdx + delta));
			return { handled: true, render: true };
		}
		const cardOutcome = this.card.handleMouse(event);
		if (event.type === "move") {
			const nextHover =
				this.mode === "inspect" && !cardOutcome.handled
					? (this.rowToItemIdx.get(event.y) ?? null)
					: null;
			const changed = nextHover !== this.hoveredListIdx;
			this.hoveredListIdx = nextHover;
			return { handled: true, render: cardOutcome.render || changed };
		}
		if (event.type === "click" && event.button === "left") {
			if (cardOutcome.triggered) return { handled: true, render: true };
			if (this.handleInspectListClick(event.y, event.clickCount ?? 1, items)) {
				return { handled: true, render: true };
			}
		}
		return { handled: true, render: false };
	}
}

export async function showQuotesManagerModal(
	ctx: ExtensionContext,
	options?: QuotesModalOpenOptions,
): Promise<void> {
	if (ctx.mode !== "tui" || !ctx.hasUI) return;
	const initialItems = listComposerDraftQuotes(ctx);
	if (initialItems.length === 0) {
		ctx.ui.notify(t("quotes.noneInDraft"), "info");
		return;
	}

	await openModalCard<void>(
		ctx,
		(tui, theme, kb, done) =>
			new QuotesModalComponent({ ctx, tui, theme, kb, done, initialItems, options }),
		{ width: 76, minWidth: 46, anchor: "center", margin: 2 },
	);

	const activeEditor = getActiveComposerEditor();
	if (activeEditor) {
		getComposerHooks()?.onPointerOrCursorChange?.({ hovered: false }, activeEditor);
	}
}

export async function handleQuotesCommand(rawArgs: string, ctx: ExtensionContext): Promise<void> {
	await dispatchQuotesCommand(rawArgs, ctx, showQuotesManagerModal);
}
