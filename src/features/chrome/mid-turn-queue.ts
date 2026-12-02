import { InteractiveMode, type Theme } from "@earendil-works/pi-coding-agent";
import {
	Container,
	isFocusable,
	Spacer,
	Text,
	visibleWidth,
	type Component,
	type Focusable,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import {
	fgRgb,
	isLightTheme,
	renderCloseButton,
	type HitBox,
	type RgbTuple,
} from "../../shared/ansi.ts";
import { getActiveComposerEditor } from "../../shared/composer-port.ts";
import type { ChromeComposerAccess } from "./composer-draft-core.ts";
import { computeOuterCanvasMargin } from "../../shared/fullscreen-layout.ts";
import { getGlobalSlot } from "../../shared/global-slot.ts";
import {
	forwardInsetMouseEvent,
	insetRenderedLines,
	installHostComponentMargins,
	type HostMarginOptions,
	markSelfMarginedComponent,
} from "../../shared/host-margins.ts";
import { getActiveHostRuntime } from "../../shared/host-runtime.ts";
import { getFocusedHostComponent } from "../../shared/host-tui-tree.ts";
import {
	captureActiveInteractiveMode,
	executeHostSendNow,
	getActiveHostQueuedEntries,
	getActiveInteractiveMode,
	isHostSendNowInFlight,
	reenqueueHostItems,
	resetActiveInteractiveMode,
	snapshotHostQueues,
	takeHostQueuedItem,
	type HostInteractiveModeQueueSurface,
	type HostQueuedSnapshot,
	type QueuedItemKind,
	type QueuedMessageEntry,
	type QueuedPayload,
} from "./session-queues.ts";
import { t } from "../../shared/i18n.ts";
import { claimHover, hookMethod } from "../../shared/runtime-hooks.ts";
import { isSlotOwnedByPiUi } from "../slot-arbitration/index.ts";
import {
	getActivePromptChipRegistry,
	renderSingleLineSubmittedPrompt,
	restoreSubmittedPromptToDraft,
} from "../prompt-chips/index.ts";
import { toggleSkillPreviewPopup } from "../transcript/index.ts";

export type { QueuedItemKind, QueuedMessageEntry };

const MID_TURN_QUEUE_UI_STATE_KEY = Symbol.for("conarti.pi-ui.mid-turn-queue-ui-state.v1");

interface MidTurnQueueUiState {
	getTheme?: () => Theme;
}

function getQueueUiState(): MidTurnQueueUiState {
	return getGlobalSlot<MidTurnQueueUiState>(MID_TURN_QUEUE_UI_STATE_KEY, () => ({}));
}

export function getActiveQueuedEntries(): QueuedMessageEntry[] {
	return getActiveHostQueuedEntries();
}

export function hasQueuedMidTurnMessages(): boolean {
	return getActiveQueuedEntries().length > 0;
}

function restoreQueuedPayloadToDraft(item: QueuedPayload, cwd: string): string {
	return restoreSubmittedPromptToDraft({
		text: item.text,
		images: item.images,
		cwd,
	});
}

export async function removeQueuedMidTurnItem(
	kind: QueuedItemKind,
	index: number,
): Promise<boolean> {
	const mode = getActiveInteractiveMode();
	if (!mode) return false;
	const item = takeHostQueuedItem(mode, kind, index);
	if (!item) return false;
	await reenqueueHostItems(mode, item.remaining);
	mode.updatePendingMessagesDisplay();
	mode.ui.requestRender();
	return true;
}

export async function editQueuedMidTurnItem(
	kind: QueuedItemKind,
	index: number,
	editor?: ChromeComposerAccess,
): Promise<boolean> {
	const mode = getActiveInteractiveMode();
	const runtime = getActiveHostRuntime();
	if (!mode || !runtime) return false;
	const targetEditor = editor ?? getActiveComposerEditor<ChromeComposerAccess>();
	const composer = getFocusedHostComponent(runtime.tui) === targetEditor ? targetEditor : undefined;
	const ui = runtime.ctx.ui;
	const current = ui.getEditorText();
	const item = takeHostQueuedItem(mode, kind, index);
	if (!item) return false;

	const registry = getActivePromptChipRegistry();
	const before = registry.captureUndoSnapshot();
	const cwd = runtime.ctx.cwd ?? process.cwd();
	const draft = restoreQueuedPayloadToDraft(item.removed, cwd);
	const combined = [draft, current].filter((part) => part.trim().length > 0).join("\n\n");
	if (composer) composer.setTextWithUndoSnapshot(combined, before);
	else ui.setEditorText(combined);
	await reenqueueHostItems(mode, item.remaining);
	mode.updatePendingMessagesDisplay();
	mode.ui.requestRender();
	return true;
}

export async function sendNowQueuedMidTurnItem(
	kind: QueuedItemKind,
	index: number,
): Promise<boolean> {
	const mode = getActiveInteractiveMode();
	if (!mode || isHostSendNowInFlight()) return false;
	const item = takeHostQueuedItem(mode, kind, index);
	if (!item) return false;
	await executeHostSendNow(mode, item.removed, item.remaining);
	return true;
}

export async function sendNowTopQueuedMidTurnItem(): Promise<boolean> {
	const entries = getActiveQueuedEntries();
	const first = entries[0];
	if (!first) return false;
	return await sendNowQueuedMidTurnItem(first.kind, first.index);
}

export async function sendNowDraftMidTurn(
	text: string,
	editor?: ChromeComposerAccess,
): Promise<boolean> {
	const trimmed = text.trim();
	if (!trimmed) return false;
	const mode = getActiveInteractiveMode();
	if (!mode || isHostSendNowInFlight()) return false;
	const remaining: HostQueuedSnapshot | undefined = snapshotHostQueues(mode);
	if (!remaining) return false;
	const targetEditor = editor ?? getActiveComposerEditor<ChromeComposerAccess>();
	targetEditor?.addToHistory?.(trimmed);
	targetEditor?.setText("");
	mode.clearAllQueues();
	await executeHostSendNow(mode, { text: trimmed }, remaining);
	return true;
}

interface QueueHitBox extends HitBox {
	onClickAt?: (screenX: number, screenY: number) => void;
}

interface QueueStripPalette {
	readonly accentRgb: RgbTuple;
	readonly badgeSteerRgb: RgbTuple;
	readonly badgeQueueRgb: RgbTuple;
}

interface QueueEntryRowParams {
	readonly entry: QueuedMessageEntry;
	readonly screenRowY: number;
	readonly innerLeft: number;
	readonly contentWidth: number;
	readonly marginLeft: string;
	readonly marginRight: string;
	readonly theme: Theme;
	readonly palette: QueueStripPalette;
	readonly hoveredId: string | null;
	readonly cwd: string;
}

function renderQueueEntryRow(params: QueueEntryRowParams): {
	readonly line: string;
	readonly hits: readonly QueueHitBox[];
} {
	const {
		entry,
		screenRowY,
		innerLeft,
		contentWidth,
		marginLeft,
		marginRight,
		theme,
		palette,
		hoveredId,
		cwd,
	} = params;
	const hits: QueueHitBox[] = [];

	const sendId = `send:${entry.kind}:${entry.index}`;
	const editId = `edit:${entry.kind}:${entry.index}`;
	const delId = `del:${entry.kind}:${entry.index}`;

	const sendRaw = `[${t("composer.queue.sendNow")}]`;
	const editRaw = `[${t("composer.queue.edit")}]`;

	const sendStyled =
		hoveredId === sendId
			? fgRgb(palette.accentRgb, theme.bold(sendRaw))
			: fgRgb(palette.accentRgb, sendRaw);
	const editStyled =
		hoveredId === editId ? fgRgb(palette.accentRgb, editRaw) : theme.fg("muted", editRaw);
	const delStyled = renderCloseButton(theme, hoveredId === delId);

	const actionsStr = `${sendStyled} ${editStyled} ${delStyled}`;
	const actionsW = visibleWidth(actionsStr);

	const badgeText =
		entry.kind === "steer"
			? t("composer.queue.steerBadge")
			: t("composer.queue.followUpBadge");
	const badgeStyled = fgRgb(
		entry.kind === "steer" ? palette.badgeSteerRgb : palette.badgeQueueRgb,
		`${badgeText}:`,
	);
	const prefixW = visibleWidth(badgeStyled) + 1;
	const msgAvail = Math.max(4, contentWidth - prefixW - actionsW - 2);
	const formattedPrompt = renderSingleLineSubmittedPrompt({
		text: entry.text,
		cwd,
		theme,
		maxWidth: msgAvail,
		hoveredId,
		skillIdPrefix: `skill:${entry.kind}:${entry.index}`,
		onSkillClick: toggleSkillPreviewPopup,
	});
	const msgStartCol = innerLeft + prefixW;
	for (const sh of formattedPrompt.skillHits) {
		hits.push({
			id: sh.id,
			xStart: msgStartCol + sh.xOffset,
			xEnd: msgStartCol + sh.xOffset + sh.width,
			y: screenRowY,
			onClick: () => {},
			onClickAt: sh.onClickAt,
		});
	}
	const leftPart = `${badgeStyled} ${formattedPrompt.text}`;
	const leftW = visibleWidth(leftPart);
	const gap = " ".repeat(Math.max(1, contentWidth - leftW - actionsW));

	let curX = innerLeft + leftW + gap.length;
	const actionHits: readonly (readonly [string, string, () => void])[] = [
		[sendId, sendStyled, () => void sendNowQueuedMidTurnItem(entry.kind, entry.index)],
		[editId, editStyled, () => void editQueuedMidTurnItem(entry.kind, entry.index)],
		[delId, delStyled, () => void removeQueuedMidTurnItem(entry.kind, entry.index)],
	];
	for (const [id, styled, onClick] of actionHits) {
		const w = visibleWidth(styled);
		hits.push({ id, xStart: curX, xEnd: curX + w, y: screenRowY, onClick });
		curX += w + 1;
	}

	return {
		line: `${marginLeft}${leftPart}${gap}${actionsStr}${marginRight}`,
		hits,
	};
}

class PendingQueueStripComponent implements Component {
	private hoveredId: string | null = null;
	private hits: QueueHitBox[] = [];
	private readonly hoverOwner = {};

	constructor(
		private readonly entries: readonly QueuedMessageEntry[],
		private readonly getTheme: () => Theme | undefined,
		private readonly onRequestRender: () => void,
	) {
		markSelfMarginedComponent(this);
	}

	invalidate(): void {}

	render(width: number): string[] {
		this.hits = [];
		const theme = this.getTheme();
		if (!theme || this.entries.length === 0 || width < 12) return [];

		const light = isLightTheme(theme);
		const outerPad = computeOuterCanvasMargin(width);
		const innerLeft = outerPad + 2;
		const contentWidth = Math.max(8, width - outerPad * 2 - 4);
		const marginLeft = " ".repeat(innerLeft);
		const marginRight = " ".repeat(outerPad + 2);
		const palette: QueueStripPalette = light
			? {
					accentRgb: [29, 78, 216],
					badgeSteerRgb: [2, 132, 199],
					badgeQueueRgb: [71, 85, 105],
				}
			: {
					accentRgb: [125, 207, 255],
					badgeSteerRgb: [100, 178, 240],
					badgeQueueRgb: [148, 163, 184],
				};
		const cwd = getActiveHostRuntime()?.ctx.cwd ?? process.cwd();

		const rows: string[] = [""];
		for (let rowIdx = 0; rowIdx < this.entries.length; rowIdx += 1) {
			const rendered = renderQueueEntryRow({
				entry: this.entries[rowIdx]!,
				screenRowY: rowIdx + 1,
				innerLeft,
				contentWidth,
				marginLeft,
				marginRight,
				theme,
				palette,
				hoveredId: this.hoveredId,
				cwd,
			});
			this.hits.push(...rendered.hits);
			rows.push(rendered.line);
		}
		return rows;
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		const hit = this.hits.find(
			(h) => h.y === event.y && event.x >= h.xStart && event.x < h.xEnd,
		);
		if (event.type === "move") {
			const nextId = hit?.id ?? null;
			if (nextId !== null) {
				claimHover(this.hoverOwner, () => {
					if (this.hoveredId !== null) {
						this.hoveredId = null;
						this.onRequestRender();
					}
				});
			}
			if (nextId !== this.hoveredId) {
				this.hoveredId = nextId;
				return { handled: true, render: true };
			}
			return hit ? { handled: true, render: false } : undefined;
		}
		if (event.type === "press" && event.button === "left" && hit) {
			return { handled: true, render: false };
		}
		if (event.type === "click" && event.button === "left" && hit) {
			if (hit.onClickAt) {
				hit.onClickAt(event.screenX, event.screenY);
			} else {
				hit.onClick();
			}
			return { handled: true, render: true };
		}
		return undefined;
	}
}

const STRING_ARRAY_WIDGETS = new WeakSet<object>();

function computeWidgetSidePadding(width: number): number {
	const outerPad = computeOuterCanvasMargin(width);
	return outerPad > 0 && width >= 16 ? outerPad + 2 : outerPad;
}

function normalizeHostStringArrayWidget(component: Component): void {
	if (!(component instanceof Container)) return;
	if (
		!STRING_ARRAY_WIDGETS.has(component) &&
		!(component.children.length > 0 && component.children.every((child) => child instanceof Text))
	) {
		return;
	}
	for (const child of component.children) {
		if (child instanceof Text) {
			child.setPaddingX(0);
		}
	}
}

class InsetExtensionWidgetComponent implements Component, Focusable {
	private lastPad = 0;
	private lastInnerWidth = 0;

	constructor(private readonly inner: Component) {}

	get focused(): boolean {
		return isFocusable(this.inner) ? this.inner.focused : false;
	}

	set focused(value: boolean) {
		if (isFocusable(this.inner)) {
			this.inner.focused = value;
		}
	}

	invalidate(): void {
		this.inner.invalidate?.();
	}

	render(width: number): string[] {
		const pad = computeWidgetSidePadding(width);
		const innerWidth = Math.max(1, width - pad * 2);
		this.lastPad = pad;
		this.lastInnerWidth = innerWidth;

		const rawLines = this.inner.render(innerWidth);
		return insetRenderedLines(rawLines, innerWidth, pad);
	}

	handleInput(data: string): void {
		this.inner.handleInput?.(data);
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		return forwardInsetMouseEvent(this.inner, event, this.lastPad, this.lastInnerWidth, false);
	}
}

function handleSetExtensionWidget(
	self: unknown,
	args: unknown[],
	original: (...callArgs: unknown[]) => unknown,
): unknown {
	const result = original.apply(self, args);
	const [key, content, options] = args as [
		string,
		unknown,
		{ placement?: "aboveEditor" | "belowEditor" } | undefined,
	];
	if (Array.isArray(content)) {
		const mode = self as HostInteractiveModeQueueSurface;
		const targetMap =
			options?.placement === "belowEditor"
				? mode.extensionWidgetsBelow
				: mode.extensionWidgetsAbove;
		const created = targetMap?.get(key);
		if (created && typeof created === "object") {
			STRING_ARRAY_WIDGETS.add(created);
		}
	}
	return result;
}

function handleRenderWidgetContainer(
	self: unknown,
	args: unknown[],
	original: (...callArgs: unknown[]) => unknown,
): unknown {
	if (!isSlotOwnedByPiUi("editor")) {
		return original.apply(self, args);
	}
	const [container, widgets, spacerWhenEmpty, leadingSpacer] = args as [
		Container,
		Map<string, Component>,
		boolean,
		boolean,
	];
	container.clear();
	if (widgets.size === 0) {
		if (spacerWhenEmpty) {
			container.addChild(new Spacer(1));
		}
		return undefined;
	}
	if (leadingSpacer) {
		container.addChild(new Spacer(1));
	}
	for (const component of widgets.values()) {
		normalizeHostStringArrayWidget(component);
		container.addChild(
			component instanceof InsetExtensionWidgetComponent
				? component
				: new InsetExtensionWidgetComponent(component),
		);
	}
	return undefined;
}

export function installExtensionWidgetMargins(options?: HostMarginOptions): void {
	installHostComponentMargins(options);
	const modeProto = InteractiveMode?.prototype;
	if (!modeProto) return;

	hookMethod(
		modeProto,
		"setExtensionWidget",
		"chrome.tagStringArrayWidget",
		handleSetExtensionWidget,
	);

	hookMethod(
		modeProto,
		"renderWidgetContainer",
		"chrome.insetExtensionWidgets",
		handleRenderWidgetContainer,
	);
}

function handleRestoreQueuedMessagesToEditor(
	self: unknown,
	args: unknown[],
	original: (...callArgs: unknown[]) => unknown,
): unknown {
	const mode = self as HostInteractiveModeQueueSurface;
	const snap = snapshotHostQueues(mode);
	if (!snap || (snap.steering.length === 0 && snap.followUp.length === 0)) {
		return original.apply(self, args);
	}
	const options = (args[0] ?? {}) as { abort?: boolean; currentText?: string };
	mode.clearAllQueues();
	const cwd = getActiveHostRuntime()?.ctx.cwd ?? process.cwd();
	const allPayloads = [...snap.steering, ...snap.followUp];
	const restoredItems = allPayloads.map((p) => restoreQueuedPayloadToDraft(p, cwd));
	const currentText =
		options.currentText ?? mode.editor?.getExpandedText?.() ?? mode.editor?.getText() ?? "";
	const combined = [...restoredItems, currentText]
		.filter((part) => part.trim().length > 0)
		.join("\n\n");
	mode.editor?.setText(combined);
	mode.updatePendingMessagesDisplay();
	if (options.abort) {
		void mode.session.abort();
	}
	return allPayloads.length;
}

function handleDequeueTopItem(
	self: unknown,
	args: unknown[],
	original: (...callArgs: unknown[]) => unknown,
): unknown {
	if (!getActiveHostRuntime()) return original.apply(self, args);
	captureActiveInteractiveMode(self);
	const top = getActiveQueuedEntries()[0];
	if (!top) return original.apply(self, args);
	void editQueuedMidTurnItem(top.kind, top.index).catch((error: unknown) => {
		getActiveHostRuntime()?.ctx.ui.notify(
			t("composer.queue.restoreFailed", { error: String(error) }),
			"error",
		);
	});
	return undefined;
}

function handleUpdatePendingMessagesDisplay(self: unknown): void {
	const mode = captureActiveInteractiveMode(self);
	if (!mode) return;
	mode.pendingMessagesContainer.clear();
	for (const component of mode.pendingBashComponents ?? []) {
		mode.pendingMessagesContainer.addChild(component);
	}
	const entries = getActiveHostQueuedEntries(mode);
	if (entries.length > 0) {
		mode.pendingMessagesContainer.addChild(
			new PendingQueueStripComponent(
				entries,
				() => getQueueUiState().getTheme?.(),
				() => mode.ui.requestRender(),
			),
		);
	}
}

/**
 * Устанавливает перехват отображения очереди отложенных сообщений над Composer,
 * заменяя статичные строки хоста на кликабельную панель `[Send now] [Edit · Alt+↑] [×]`.
 */
export function installMidTurnQueueUi(getTheme: () => Theme): void {
	getQueueUiState().getTheme = getTheme;
	installExtensionWidgetMargins();

	const modeProto = InteractiveMode?.prototype;
	if (!modeProto) return;

	hookMethod(modeProto, "init", "midTurnQueue.captureMode", (self, args, original) => {
		captureActiveInteractiveMode(self);
		return original.apply(self, args);
	});

	hookMethod(
		modeProto,
		"setCustomEditorComponent",
		"midTurnQueue.captureOnEditorMount",
		(self, args, original) => {
			captureActiveInteractiveMode(self);
			return original.apply(self, args);
		},
	);

	hookMethod(
		modeProto,
		"restoreQueuedMessagesToEditor",
		"midTurnQueue.cleanRestoreQueued",
		handleRestoreQueuedMessagesToEditor,
	);

	hookMethod(modeProto, "handleDequeue", "midTurnQueue.editTopItem", handleDequeueTopItem);

	hookMethod(
		modeProto,
		"updatePendingMessagesDisplay",
		"midTurnQueue.renderStrip",
		handleUpdatePendingMessagesDisplay,
	);

	getActiveInteractiveMode()?.renderWidgets?.();
}

export function resetMidTurnQueueUi(): void {
	resetActiveInteractiveMode();
}
