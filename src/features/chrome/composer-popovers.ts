import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
	isKeyRelease,
	matchesKey,
	truncateToWidth,
	TuiAltScreen,
	visibleWidth,
	type Component,
	type Focusable,
	type OverlayHandle,
	type OverlayOptions,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import {
	CLOSE_BUTTON_LABEL,
	getThemeSurfacePalette,
	paintThemeSurfaceRow,
	renderCloseButton,
	themeFgRgb,
} from "../../shared/ansi.ts";
import { getActiveComposerEditor } from "../../shared/composer-port.ts";
import { computeOuterCanvasMargin } from "../../shared/fullscreen-layout.ts";
import { getGlobalSlot } from "../../shared/global-slot.ts";
import { getActiveHostRuntime } from "../../shared/host-runtime.ts";
import { resolveComponentScreenY } from "../../shared/host-tui-tree.ts";
import { t } from "../../shared/i18n.ts";
import { createBracketedPasteTracker, matchesLayoutChord } from "../../shared/keyboard-layout.ts";
import {
	createSingleLineInput,
	hasBlockingModalOverlay,
	type SingleLineInput,
} from "../../shared/modal-card.ts";
import { claimHover, hookMethod } from "../../shared/runtime-hooks.ts";
import { setModePopoverOpener } from "../../shared/ui-action-bridge.ts";
import {
	applyPopoverSelectionForKind,
	COMPOSER_POPOVER_ORDER,
	computePopoverDimensionsForKind,
	getPopoverItemCountForKind,
	getPopoverTitleForKind,
	renderPopoverBodyForKind,
	resolveInitialSelectedIndexForKind,
	type ComposerPopoverKind,
} from "./popover-specs.ts";

export { COMPOSER_POPOVER_ORDER };
export type { ComposerPopoverKind };

setModePopoverOpener((pi, ctx) => {
	openComposerPopover(pi, ctx, "mode");
});

interface ActivePopoverController {
	kind: ComposerPopoverKind;
	handle: OverlayHandle;
	tui: TUI;
	switchKind: (next: ComposerPopoverKind, initialSearch?: string) => void;
	close: () => void;
}

interface PopoverGlobalSlot {
	active?: ActivePopoverController;
	clickedInside?: boolean;
}

interface PopoverRuntimeState {
	readonly pi: ExtensionAPI;
	readonly ctx: ExtensionContext;
	readonly tui: TUI;
	readonly slot: PopoverGlobalSlot;
	readonly searchInput: SingleLineInput;
	readonly pasteTracker: ReturnType<typeof createBracketedPasteTracker>;
	readonly overlayOptions: OverlayOptions;
	readonly hoverOwner: object;
	kind: ComposerPopoverKind;
	selectedIdx: number;
	scrollOffset: number;
	hoveredIdx: number | null;
	closeHovered: boolean;
	closeHit: { xStart: number; xEnd: number } | undefined;
	rowToItemIdx: Map<number, number>;
	closed: boolean;
	handle: OverlayHandle | undefined;
	focused: boolean;
}

const POPOVER_STATE_KEY = Symbol.for("conarti.pi-ui.composer-popover-state.v1");

const POPOVER_CHORD_SHORTCUTS: readonly (readonly [string, ComposerPopoverKind])[] = [
	["ctrl+l", "model"],
	["alt+t", "thinking"],
	["alt+m", "mode"],
];

function getPopoverSlot(): PopoverGlobalSlot {
	return getGlobalSlot<PopoverGlobalSlot>(POPOVER_STATE_KEY, () => ({}));
}

export function getActiveComposerPopoverKind(): ComposerPopoverKind | undefined {
	return getPopoverSlot().active?.kind;
}

export function closeActiveComposerPopover(): boolean {
	const slot = getPopoverSlot();
	if (!slot.active) return false;
	slot.active.close();
	return true;
}

function resolveComposerAnchorRow(tui: TUI): number {
	const editor = getActiveComposerEditor();
	if (editor) {
		const fromLayout = resolveComponentScreenY(tui, editor);
		if (fromLayout !== undefined) return fromLayout;
		const termRows = tui.terminal?.rows ?? 24;
		return Math.max(1, termRows - editor.getRenderedBoxHeight() - 1);
	}
	return Math.max(1, (tui.terminal?.rows ?? 24) - 4);
}

function installOutsideClickDismissHook(): void {
	const altProto = TuiAltScreen?.prototype;
	if (!altProto) return;

	hookMethod(
		altProto,
		"handleMouseEvent",
		"composerPopover.outsideReleaseDismiss",
		(self, args, original) => {
			const raw = args[0] as { button: number; release: boolean } | undefined;
			const slot = getPopoverSlot();
			const isButtonRelease = Boolean(raw && raw.release && (raw.button & 32) === 0);
			if (!isButtonRelease || !slot.active) {
				return original.apply(self, args);
			}
			slot.clickedInside = false;
			const res = original.apply(self, args);
			if (!slot.clickedInside && slot.active) {
				slot.active.close();
				self.requestRender?.();
			}
			return res;
		},
	);
}

function syncSelectionForKind(state: PopoverRuntimeState): void {
	state.hoveredIdx = null;
	state.closeHovered = false;
	const snapshot = resolveInitialSelectedIndexForKind(state.kind, {
		pi: state.pi,
		ctx: state.ctx,
		searchQuery: state.searchInput.getValue(),
	});
	state.selectedIdx = snapshot.selectedIdx;
	state.scrollOffset = snapshot.scrollOffset;
}

function updateOverlayGeometry(state: PopoverRuntimeState): void {
	const termCols = Math.max(24, state.tui.terminal?.columns ?? 80);
	const termRows = Math.max(8, state.tui.terminal?.rows ?? 24);
	const outerPad = computeOuterCanvasMargin(termCols);
	const composerTop = resolveComposerAnchorRow(state.tui);
	const dims = computePopoverDimensionsForKind(state.kind, {
		ctx: state.ctx,
		searchQuery: state.searchInput.getValue(),
		termCols,
		outerPad,
	});
	const height = Math.max(4, Math.min(dims.bodyHeight + 2, Math.max(4, termRows - 2)));
	state.overlayOptions.width = dims.width;
	state.overlayOptions.row = Math.max(0, Math.min(composerTop - height, termRows - height));
	state.overlayOptions.col = Math.max(outerPad, termCols - outerPad - dims.width);
}

function closePopover(state: PopoverRuntimeState): void {
	if (state.closed) return;
	state.closed = true;
	if (state.slot.active?.handle === state.handle) {
		state.slot.active = undefined;
	}
	try {
		state.handle?.hide();
	} catch {
		/* Уже скрыт хостом */
	}
	const editor = getActiveComposerEditor();
	if (editor) {
		editor.clearPopoverHoverState();
		state.tui.setFocus(editor);
	}
	state.tui.requestRender();
}

function switchPopoverKind(
	state: PopoverRuntimeState,
	next: ComposerPopoverKind,
	initialSearch?: string,
): void {
	state.kind = next;
	if (state.slot.active) {
		state.slot.active.kind = next;
	}
	if (next === "model") {
		state.searchInput.setValue(initialSearch ?? "");
	}
	syncSelectionForKind(state);
	updateOverlayGeometry(state);
	state.tui.requestRender();
}

function stepPopoverKind(state: PopoverRuntimeState, delta: 1 | -1): void {
	const idx = COMPOSER_POPOVER_ORDER.indexOf(state.kind);
	const next =
		COMPOSER_POPOVER_ORDER[
			(idx + delta + COMPOSER_POPOVER_ORDER.length) % COMPOSER_POPOVER_ORDER.length
		]!;
	switchPopoverKind(state, next);
}

function renderPopoverFrame(state: PopoverRuntimeState, width: number): string[] {
	const theme: Theme = state.ctx.ui.theme;
	const palette = getThemeSurfacePalette(theme);
	const safeWidth = Math.max(20, width);
	const innerWidth = Math.max(12, safeWidth - 4);
	const border = (glyph: string) => themeFgRgb(theme, palette.border, glyph);

	const titleText = getPopoverTitleForKind(state.kind);
	const tabBadge = theme.fg("dim", "Tab ⇄");
	const closeBtn = renderCloseButton(theme, state.closeHovered);
	const leftTitle = ` ${themeFgRgb(theme, palette.accentBright, theme.bold(titleText))} `;
	const rightTitle = ` ${tabBadge}  ${closeBtn} `;
	const fill = Math.max(1, safeWidth - 3 - visibleWidth(leftTitle) - visibleWidth(rightTitle));
	const closeCol = 2 + visibleWidth(leftTitle) + fill + 1 + visibleWidth(tabBadge) + 2;
	state.closeHit = {
		xStart: closeCol,
		xEnd: closeCol + visibleWidth(CLOSE_BUTTON_LABEL),
	};
	const topRow = `${border("╭─")}${leftTitle}${border("─".repeat(fill))}${rightTitle}${border("╮")}`;

	const renderedBody = renderPopoverBodyForKind(state.kind, {
		pi: state.pi,
		ctx: state.ctx,
		theme,
		palette,
		innerWidth,
		focused: state.focused,
		searchInput: state.searchInput,
		selectedIdx: state.selectedIdx,
		scrollOffset: state.scrollOffset,
		hoveredIdx: state.hoveredIdx,
	});
	state.rowToItemIdx = renderedBody.rowToItemIdx;
	state.selectedIdx = renderedBody.selectedIdx;
	state.scrollOffset = renderedBody.scrollOffset;

	const bodyLines = [
		...renderedBody.lines,
		theme.fg("dim", truncateToWidth(t("composer.popover.navHint"), innerWidth, "…")),
	];
	const rows: string[] = [topRow];
	for (const line of bodyLines) {
		const clipped = truncateToWidth(line, innerWidth, "…");
		const pad = " ".repeat(Math.max(0, innerWidth - visibleWidth(clipped)));
		rows.push(`${border("│")} ${clipped}${pad} ${border("│")}`);
	}
	rows.push(`${border("╰")}${border("─".repeat(Math.max(0, safeWidth - 2)))}${border("╯")}`);
	return rows.map((row) =>
		paintThemeSurfaceRow(theme, row, safeWidth, palette.popupSurfaceBg, true),
	);
}

function handlePopoverPaste(state: PopoverRuntimeState, data: string): boolean {
	const pasteChunk = state.pasteTracker
		.split(data)
		.some(
			(segment) => segment.inPaste || (data !== "\x1b" && segment.trailingStartPrefixLength > 0),
		);
	const pasted = state.kind === "model" ? state.searchInput.handlePaste(data) : undefined;
	if (!pasteChunk && !pasted) return false;
	if (pasted?.changed) {
		state.selectedIdx = 0;
		state.scrollOffset = 0;
		state.tui.requestRender();
	}
	return true;
}

function toggleOrSwitchPopoverKind(
	state: PopoverRuntimeState,
	targetKind: ComposerPopoverKind,
): void {
	if (state.kind === targetKind) closePopover(state);
	else switchPopoverKind(state, targetKind);
}

function canStepKindHorizontally(state: PopoverRuntimeState, delta: 1 | -1): boolean {
	if (state.kind !== "model" || state.searchInput.getValue().length === 0) return true;
	return delta > 0 ? state.searchInput.isCursorAtEnd() : state.searchInput.isCursorAtStart();
}

function handlePopoverKindShortcut(state: PopoverRuntimeState, data: string): boolean {
	if (matchesKey(data, "escape") || data === "\x1b") {
		closePopover(state);
		return true;
	}
	for (const [chord, targetKind] of POPOVER_CHORD_SHORTCUTS) {
		if (matchesLayoutChord(data, chord)) {
			toggleOrSwitchPopoverKind(state, targetKind);
			return true;
		}
	}
	if (
		matchesKey(data, "tab") ||
		(matchesKey(data, "right") && canStepKindHorizontally(state, 1))
	) {
		stepPopoverKind(state, 1);
		return true;
	}
	if (
		matchesKey(data, "shift+tab") ||
		(matchesKey(data, "left") && canStepKindHorizontally(state, -1))
	) {
		stepPopoverKind(state, -1);
		return true;
	}
	return false;
}

function handleModelSearchInput(state: PopoverRuntimeState, data: string): void {
	if (state.kind !== "model") return;
	const res = state.searchInput.handleInput(data);
	if (!res.handled) return;
	if (res.changed) {
		state.selectedIdx = 0;
		state.scrollOffset = 0;
		updateOverlayGeometry(state);
	}
	state.tui.requestRender();
}

function handlePopoverInput(state: PopoverRuntimeState, data: string): void {
	if (!data || handlePopoverPaste(state, data) || isKeyRelease(data)) return;
	if (handlePopoverKindShortcut(state, data)) return;

	const count = getPopoverItemCountForKind(state.kind, state.ctx, state.searchInput.getValue());
	if (matchesKey(data, "up")) {
		if (count > 0) {
			state.selectedIdx = (state.selectedIdx - 1 + count) % count;
			state.tui.requestRender();
		}
		return;
	}
	if (matchesKey(data, "down")) {
		if (count > 0) {
			state.selectedIdx = (state.selectedIdx + 1) % count;
			state.tui.requestRender();
		}
		return;
	}
	if (matchesKey(data, "enter") || matchesKey(data, "return")) {
		applyPopoverSelectionForKind(state.kind, {
			pi: state.pi,
			ctx: state.ctx,
			tui: state.tui,
			searchQuery: state.searchInput.getValue(),
			index: state.selectedIdx,
			close: () => closePopover(state),
		});
		return;
	}
	handleModelSearchInput(state, data);
}

function isCloseButtonHit(state: PopoverRuntimeState, event: TuiMouseEvent): boolean {
	return (
		event.y === 0 &&
		state.closeHit !== undefined &&
		event.x >= state.closeHit.xStart &&
		event.x < state.closeHit.xEnd
	);
}

function handlePopoverMouseMove(
	state: PopoverRuntimeState,
	event: TuiMouseEvent,
	hitClose: boolean,
): TuiMouseEventResult {
	const nextHover = hitClose ? null : (state.rowToItemIdx.get(event.y) ?? null);
	if (nextHover !== null || hitClose) {
		claimHover(state.hoverOwner, () => {
			state.hoveredIdx = null;
			state.closeHovered = false;
		});
	}
	const changed = nextHover !== state.hoveredIdx || hitClose !== state.closeHovered;
	state.hoveredIdx = nextHover;
	state.closeHovered = hitClose;
	return { handled: true, render: changed };
}

function handlePopoverMouseClick(
	state: PopoverRuntimeState,
	event: TuiMouseEvent,
	hitClose: boolean,
): TuiMouseEventResult {
	if (hitClose) {
		closePopover(state);
		return { handled: true, render: true };
	}
	const hitIdx = state.rowToItemIdx.get(event.y);
	if (hitIdx === undefined) {
		return { handled: true, render: false };
	}
	applyPopoverSelectionForKind(state.kind, {
		pi: state.pi,
		ctx: state.ctx,
		tui: state.tui,
		searchQuery: state.searchInput.getValue(),
		index: hitIdx,
		close: () => closePopover(state),
	});
	return { handled: true, render: true };
}

function handlePopoverMouse(
	state: PopoverRuntimeState,
	event: TuiMouseEvent,
): TuiMouseEventResult {
	state.slot.clickedInside = true;
	if (event.type === "wheel" && event.wheelDelta) {
		const count = getPopoverItemCountForKind(state.kind, state.ctx, state.searchInput.getValue());
		if (count <= 0) return { handled: true, render: false };
		const delta = event.wheelDelta < 0 ? -1 : 1;
		state.selectedIdx = Math.max(0, Math.min(count - 1, state.selectedIdx + delta));
		return { handled: true, render: true };
	}
	const hitClose = isCloseButtonHit(state, event);
	if (event.type === "move") {
		return handlePopoverMouseMove(state, event, hitClose);
	}
	if (event.type === "click" && event.button === "left") {
		return handlePopoverMouseClick(state, event, hitClose);
	}
	return { handled: true, render: false };
}

function createPopoverComponent(state: PopoverRuntimeState): Component & Focusable {
	return {
		get focused() {
			return state.focused;
		},
		set focused(value: boolean) {
			state.focused = value;
		},
		capturesViewportInput: true,
		invalidate() {},
		render(width: number): string[] {
			return renderPopoverFrame(state, width);
		},
		handleInput(data: string): void {
			handlePopoverInput(state, data);
		},
		handleMouse(event: TuiMouseEvent): TuiMouseEventResult {
			return handlePopoverMouse(state, event);
		},
	};
}

export function openComposerPopover(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	initialKind: ComposerPopoverKind,
	options?: { readonly initialSearch?: string },
): void {
	if (ctx.mode !== "tui" || !ctx.hasUI) return;
	const slot = getPopoverSlot();
	if (slot.active) {
		if (slot.active.kind === initialKind) {
			slot.active.close();
			return;
		}
		slot.active.switchKind(initialKind, options?.initialSearch);
		return;
	}

	const tui = getActiveHostRuntime()?.tui ?? getActiveComposerEditor()?.getTui();
	if (!tui || hasBlockingModalOverlay(tui)) return;

	installOutsideClickDismissHook();

	const state: PopoverRuntimeState = {
		pi,
		ctx,
		tui,
		slot,
		searchInput: createSingleLineInput(options?.initialSearch ?? ""),
		pasteTracker: createBracketedPasteTracker(),
		overlayOptions: {
			nonCapturing: false,
			width: 48,
			col: 2,
			row: 1,
			visible: () => !state.closed,
		},
		hoverOwner: {},
		kind: initialKind,
		selectedIdx: 0,
		scrollOffset: 0,
		hoveredIdx: null,
		closeHovered: false,
		closeHit: undefined,
		rowToItemIdx: new Map(),
		closed: false,
		handle: undefined,
		focused: true,
	};

	syncSelectionForKind(state);
	updateOverlayGeometry(state);

	const handle = tui.showOverlay(createPopoverComponent(state), state.overlayOptions);
	state.handle = handle;
	getActiveComposerEditor()?.clearPopoverHoverState();
	slot.active = {
		get kind() {
			return state.kind;
		},
		set kind(next: ComposerPopoverKind) {
			state.kind = next;
		},
		handle,
		tui,
		switchKind: (next, initialSearch) => switchPopoverKind(state, next, initialSearch),
		close: () => closePopover(state),
	};
	tui.requestRender();
}
