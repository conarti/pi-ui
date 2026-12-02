import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
	isKeyRelease,
	matchesKey,
	truncateToWidth,
	visibleWidth,
	type Component,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { fgRgb, renderPill, type HitBox } from "../../shared/ansi.ts";
import { t } from "../../shared/i18n.ts";
import {
	createModalCard,
	getThemeSurfacePalette,
	openModalCard,
	type ModalActionPill,
	type ModalCardController,
} from "../../shared/modal-card.ts";
import { loadPiUiUserConfig } from "../../shared/pi-ui-config.ts";
import { claimHover } from "../../shared/runtime-hooks.ts";
import type { ContendedSlotSnapshot, SlotArbitrationPromptMode } from "./capabilities.ts";

export type SlotArbitrationModalOutcome =
	| { readonly kind: "apply"; readonly owners: Record<string, string> }
	| { readonly kind: "default-all" }
	| { readonly kind: "reset-saved" };

interface CandidateHit extends HitBox {
	readonly slotIndex: number;
	readonly slotId: string;
	readonly ownerId: string;
}

interface SlotModalState {
	readonly slots: readonly ContendedSlotSnapshot[];
	readonly savedEntries: readonly [string, string][];
	readonly mode: SlotArbitrationPromptMode;
	readonly selectedOwners: Map<string, string>;
	readonly card: ModalCardController;
	readonly candidateHoverOwner: object;
	readonly requestRender: () => void;
	readonly getTermRows: () => number;
	focusedIndex: number;
	scrollOffset: number;
	hoveredCandidateKey: string | null;
	candidateHits: CandidateHit[];
}

function formatSlotLabel(slot: ContendedSlotSnapshot): string {
	switch (slot.kind) {
		case "footer":
			return `${t("slots.kind.footer")} (footer)`;
		case "header":
			return `${t("slots.kind.header")} (header)`;
		case "editor":
			return `${t("slots.kind.editor")} (editor)`;
		case "workingIndicator":
			return `${t("slots.kind.workingIndicator")} (workingIndicator)`;
		case "command":
			return `${t("slots.kind.command")} ${slot.target ?? slot.slotId}`;
		case "shortcut":
			return `${t("slots.kind.shortcut")} ${slot.target ?? slot.slotId}`;
		case "messageRenderer":
			return `${t("slots.kind.messageRenderer")} ${slot.target ?? slot.slotId}`;
		case "entryRenderer":
			return `${t("slots.kind.entryRenderer")} ${slot.target ?? slot.slotId}`;
		case "toolRenderer":
			return `${t("slots.kind.toolRenderer")} ${slot.target ?? slot.slotId}`;
	}
}

function cycleOwner(state: SlotModalState, slotIdx: number, delta: number): void {
	const slot = state.slots[slotIdx];
	if (!slot || slot.candidates.length < 2) return;
	const current = state.selectedOwners.get(slot.slotId) ?? slot.activeOwnerId;
	const curIdx = Math.max(
		0,
		slot.candidates.findIndex((candidate) => candidate.ownerId === current),
	);
	const nextIdx = (curIdx + delta + slot.candidates.length) % slot.candidates.length;
	state.selectedOwners.set(slot.slotId, slot.candidates[nextIdx]!.ownerId);
}

function buildEmptyBodyLines(state: SlotModalState, theme: Theme): string[] {
	const bodyLines = [theme.fg("muted", t("slots.modal.empty"))];
	if (state.savedEntries.length > 0) {
		bodyLines.push("");
		const summary = state.savedEntries.map(([slot, owner]) => `${slot}=${owner}`).join(", ");
		bodyLines.push(theme.fg("dim", t("slots.modal.savedSummary", { entries: summary })));
	}
	return bodyLines;
}

function buildCandidateRow(
	state: SlotModalState,
	slot: ContendedSlotSnapshot,
	slotIdx: number,
	rowY: number,
	theme: Theme,
): string {
	const chosenOwner = state.selectedOwners.get(slot.slotId) ?? slot.activeOwnerId;
	const indent = "    ";
	let curX = 2 + visibleWidth(indent);
	let pillRow = indent;
	let firstPill = true;

	for (const candidate of slot.candidates) {
		const isSelected = candidate.ownerId === chosenOwner;
		const hoverKey = `${slot.slotId}:${candidate.ownerId}`;
		const isHovered = state.hoveredCandidateKey === hoverKey;
		const glyph = isSelected ? "●" : "○";
		const rendered = renderPill(`${glyph} ${candidate.label}`, {
			active: isSelected,
			hovered: isHovered,
			variant: isSelected ? "primary" : "neutral",
			theme,
		});
		const pillW = visibleWidth(rendered);
		const gap = firstPill ? "" : "  ";
		const gapW = firstPill ? 0 : 2;

		state.candidateHits.push({
			id: hoverKey,
			slotIndex: slotIdx,
			slotId: slot.slotId,
			ownerId: candidate.ownerId,
			xStart: curX + gapW,
			xEnd: curX + gapW + pillW,
			y: rowY,
			onClick: () => {
				state.focusedIndex = slotIdx;
				state.selectedOwners.set(slot.slotId, candidate.ownerId);
			},
		});

		pillRow += `${gap}${rendered}`;
		curX += gapW + pillW;
		firstPill = false;
	}

	return pillRow;
}

function buildContendedBodyLines(
	state: SlotModalState,
	innerWidth: number,
	theme: Theme,
): string[] {
	const palette = getThemeSurfacePalette(theme);
	const bodyLines: string[] = [];
	const intro =
		state.mode === "startup" ? t("slots.modal.introNew") : t("slots.modal.introManage");
	bodyLines.push(theme.fg("muted", truncateToWidth(intro, innerWidth, "…")));
	bodyLines.push("");

	const maxVisibleSlots = Math.max(
		2,
		Math.min(state.slots.length, Math.floor((state.getTermRows() - 12) / 2)),
	);
	if (state.focusedIndex < state.scrollOffset) {
		state.scrollOffset = state.focusedIndex;
	} else if (state.focusedIndex >= state.scrollOffset + maxVisibleSlots) {
		state.scrollOffset = state.focusedIndex - maxVisibleSlots + 1;
	}
	state.scrollOffset = Math.max(
		0,
		Math.min(state.scrollOffset, Math.max(0, state.slots.length - maxVisibleSlots)),
	);

	const visibleEnd = Math.min(state.slots.length, state.scrollOffset + maxVisibleSlots);
	for (let idx = state.scrollOffset; idx < visibleEnd; idx += 1) {
		const slot = state.slots[idx]!;
		const isFocused = idx === state.focusedIndex;
		const prefix = isFocused ? fgRgb(palette.accentBright, "▸ ") : "  ";
		const label = formatSlotLabel(slot);
		const labelStyled = isFocused
			? theme.bold(theme.fg("text", label))
			: theme.fg("text", label);

		bodyLines.push(`${prefix}${labelStyled}`);
		/* Вторая строка элемента — кликабельные пилюли кандидатов-владельцев */
		const rowY = 1 + bodyLines.length;
		bodyLines.push(buildCandidateRow(state, slot, idx, rowY, theme));
	}

	bodyLines.push("");
	bodyLines.push(theme.fg("dim", t("slots.modal.navHint")));
	return bodyLines;
}

function buildFooterPills(
	state: SlotModalState,
	done: (result: SlotArbitrationModalOutcome | undefined) => void,
): ModalActionPill[] {
	if (state.slots.length > 0) {
		return [
			{
				id: "apply",
				label: t("slots.modal.apply"),
				variant: "primary",
				onClick: () =>
					done({
						kind: "apply",
						owners: Object.fromEntries(state.selectedOwners),
					}),
			},
			{
				id: "default-all",
				label: t("slots.modal.useDefault"),
				variant: "neutral",
				onClick: () => done({ kind: "default-all" }),
			},
			{
				id: "cancel",
				label: t("slots.modal.cancel"),
				variant: "neutral",
				onClick: () => done(undefined),
			},
		];
	}
	return [
		...(state.savedEntries.length > 0
			? [
					{
						id: "reset-saved",
						label: t("slots.modal.resetSaved"),
						variant: "neutral" as const,
						onClick: () => done({ kind: "reset-saved" }),
					},
				]
			: []),
		{
			id: "close",
			label: t("slots.modal.close"),
			variant: "primary",
			onClick: () => done(undefined),
		},
	];
}

function handleSlotModalInput(
	data: string,
	state: SlotModalState,
	done: (result: SlotArbitrationModalOutcome | undefined) => void,
): void {
	if (isKeyRelease(data)) return;
	if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
		done(undefined);
		return;
	}
	if (state.slots.length === 0) {
		if (matchesKey(data, "return") || matchesKey(data, "enter")) {
			done(undefined);
		}
		return;
	}
	if (matchesKey(data, "up")) {
		state.focusedIndex = (state.focusedIndex - 1 + state.slots.length) % state.slots.length;
		state.requestRender();
		return;
	}
	if (matchesKey(data, "down")) {
		state.focusedIndex = (state.focusedIndex + 1) % state.slots.length;
		state.requestRender();
		return;
	}
	if (matchesKey(data, "right") || matchesKey(data, "tab") || data === " ") {
		cycleOwner(state, state.focusedIndex, 1);
		state.requestRender();
		return;
	}
	if (matchesKey(data, "left") || matchesKey(data, "shift+tab")) {
		cycleOwner(state, state.focusedIndex, -1);
		state.requestRender();
		return;
	}
	if (matchesKey(data, "return") || matchesKey(data, "enter")) {
		done({ kind: "apply", owners: Object.fromEntries(state.selectedOwners) });
	}
}

function updateModalCandidateHover(
	state: SlotModalState,
	nextHover: string | null,
	cardRender: boolean,
): TuiMouseEventResult {
	if (nextHover !== null) {
		claimHover(state.candidateHoverOwner, () => {
			state.hoveredCandidateKey = null;
		});
	}
	const changed = nextHover !== state.hoveredCandidateKey;
	state.hoveredCandidateKey = nextHover;
	return { handled: true, render: cardRender || changed };
}

function handleSlotModalMouse(
	event: TuiMouseEvent,
	state: SlotModalState,
): TuiMouseEventResult | undefined {
	if (event.type === "wheel" && event.wheelDelta && state.slots.length > 0) {
		const delta = event.wheelDelta < 0 ? -1 : 1;
		state.focusedIndex = Math.max(0, Math.min(state.slots.length - 1, state.focusedIndex + delta));
		return { handled: true, render: true };
	}

	const cardOutcome = state.card.handleMouse(event);
	if (cardOutcome.triggered) return { handled: true, render: true };

	const matchedHit = state.candidateHits.find(
		(hit) => event.y === hit.y && event.x >= hit.xStart && event.x < hit.xEnd,
	);
	if (event.type === "move") {
		return updateModalCandidateHover(
			state,
			cardOutcome.handled ? null : (matchedHit?.id ?? null),
			cardOutcome.render,
		);
	}
	if (event.type === "press" && event.button === "left") {
		return { handled: true, render: false };
	}
	if (event.type === "click" && event.button === "left" && matchedHit) {
		matchedHit.onClick();
		return { handled: true, render: true };
	}
	return { handled: true, render: cardOutcome.render };
}

/**
 * Отображает модальную карточку `Slot Arbitration` и возвращает выбор пользователя.
 */
export async function openSlotArbitrationDialog(
	ctx: ExtensionContext,
	slots: readonly ContendedSlotSnapshot[],
	mode: SlotArbitrationPromptMode,
	onShown?: () => void,
): Promise<SlotArbitrationModalOutcome | undefined> {
	const savedEntries = Object.entries(loadPiUiUserConfig().slotOwners);
	const selectedOwners = new Map<string, string>();
	for (const slot of slots) {
		selectedOwners.set(slot.slotId, slot.activeOwnerId);
	}

	return openModalCard<SlotArbitrationModalOutcome>(
		ctx,
		(tui, theme, _kb, done) => {
			onShown?.();
			const state: SlotModalState = {
				slots,
				savedEntries,
				mode,
				selectedOwners,
				card: createModalCard(),
				candidateHoverOwner: {},
				requestRender: () => tui.requestRender(),
				getTermRows: () => tui.terminal?.rows ?? 28,
				focusedIndex: 0,
				scrollOffset: 0,
				hoveredCandidateKey: null,
				candidateHits: [],
			};

			const comp: Component & {
				handleInput(data: string): void;
				handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined;
			} = {
				invalidate() {},
				render(width: number): string[] {
					const innerWidth = Math.max(24, width - 4);
					state.candidateHits = [];
					const bodyLines =
						state.slots.length === 0
							? buildEmptyBodyLines(state, theme)
							: buildContendedBodyLines(state, innerWidth, theme);
					const countMeta =
						state.slots.length === 1
							? t("slots.modal.countSingular")
							: t("slots.modal.countPlural", { count: state.slots.length });

					return state.card.render(width, theme, {
						title: theme.bold(theme.fg("text", t("slots.modal.title"))),
						headerMeta: state.slots.length > 0 ? theme.fg("dim", countMeta) : undefined,
						closable: true,
						onClose: () => done(undefined),
						bodyLines,
						footerPills: buildFooterPills(state, done),
					});
				},
				handleInput(data: string): void {
					handleSlotModalInput(data, state, done);
				},
				handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
					return handleSlotModalMouse(event, state);
				},
			};

			return comp;
		},
		{ width: 82, minWidth: 50, anchor: "center", margin: 2 },
	);
}
