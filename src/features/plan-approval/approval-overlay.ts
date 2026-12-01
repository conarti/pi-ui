import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
	matchesKey,
	truncateToWidth,
	visibleWidth,
	type Component,
	type Focusable,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { bgRgb, fgRgb } from "../../shared/ansi.ts";
import { t } from "../../shared/i18n.ts";
import {
	createModalCard,
	createSingleLineInput,
	getThemeSurfacePalette,
	openModalCard,
	type ModalActionPill,
} from "../../shared/modal-card.ts";
import { getSessionWorkflow, type SessionMode } from "../../shared/session-workflow.ts";
import { claimHover } from "../../shared/runtime-hooks.ts";

export interface PlanApprovalCallbacks {
	setSessionMode(pi: ExtensionAPI, ctx: ExtensionContext, mode: SessionMode): void;
	updatePlanWidget(pi: ExtensionAPI, ctx: ExtensionContext): void;
	approveAndExecutePlan(pi: ExtensionAPI, ctx: ExtensionContext): void;
	revisePlanWithComments(pi: ExtensionAPI, ctx: ExtensionContext): void;
}

const PLAN_CALLBACKS_KEY = Symbol.for("conarti.pi-ui.plan-approval-callbacks.v1");

export function registerPlanApprovalCallbacks(callbacks: PlanApprovalCallbacks): void {
	(globalThis as Record<symbol, PlanApprovalCallbacks | undefined>)[PLAN_CALLBACKS_KEY] = callbacks;
}

function getPlanApprovalCallbacks(): PlanApprovalCallbacks | undefined {
	return (globalThis as Record<symbol, PlanApprovalCallbacks | undefined>)[PLAN_CALLBACKS_KEY];
}

function stylePlanLine(raw: string, theme: Theme): string {
	const palette = getThemeSurfacePalette(theme);
	const trimmed = raw.trimStart();
	const indent = raw.slice(0, raw.length - trimmed.length);
	if (/^#{1,6}\s+/.test(trimmed)) {
		const clean = trimmed.replace(/^#{1,6}\s+/, "");
		return indent + fgRgb(palette.accentBright, theme.bold(clean));
	}
	const stepMatch = trimmed.match(/^(\d+[.)])\s+(.*)$/);
	if (stepMatch) {
		return `${indent}${fgRgb(palette.warning, theme.bold(stepMatch[1]!))} ${theme.fg("text", stepMatch[2]!)}`;
	}
	if (/^[-*•]\s+/.test(trimmed)) {
		const clean = trimmed.slice(2);
		return `${indent}${fgRgb(palette.accent, "•")} ${theme.fg("text", clean)}`;
	}
	return raw ? theme.fg("text", raw) : "";
}

export async function showPlanApproval(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
): Promise<void> {
	if (ctx.mode !== "tui") return;
	const callbacks = getPlanApprovalCallbacks();
	const wf = getSessionWorkflow();

	if (wf.planLines.length === 0) {
		if (wf.mode !== "plan") {
			callbacks?.setSessionMode(pi, ctx, "plan");
		} else {
			ctx.ui.notify(t("planApproval.emptyNotify"), "info");
		}
		return;
	}

	const outcome = await openModalCard<"close" | "approve" | "revise">(
		ctx,
		(_tui, theme, _kb, done) => {
			const card = createModalCard();
			const rowHoverOwner = {};
			const commentInput = createSingleLineInput();
			let cursorIdx = 0;
			let scrollTop = 0;
			let editingLine: number | null = null;
			let hoveredRowLine: number | null = null;
			let rowToPlanLine = new Map<number, number>();

			const startCommentEdit = (lineIdx: number) => {
				cursorIdx = Math.max(0, Math.min(wf.planLines.length - 1, lineIdx));
				editingLine = cursorIdx;
				commentInput.setValue(wf.planComments[cursorIdx] ?? "");
			};

			const saveCommentEdit = () => {
				if (editingLine === null) return;
				wf.setPlanComment(editingLine, commentInput.getValue());
				editingLine = null;
				commentInput.clear();
				wf.persist(pi);
			};

			const comp: Component & Focusable = {
				focused: true,
				capturesViewportInput: true,
				invalidate() {},
				render(width: number): string[] {
					rowToPlanLine = new Map();
					const palette = getThemeSurfacePalette(theme);
					const innerWidth = Math.max(24, width - 4);
					const termRows = _tui.terminal?.rows ?? 32;
					const maxBodyRows = Math.max(10, Math.min(24, termRows - 9));

					if (cursorIdx < scrollTop) scrollTop = cursorIdx;
					if (cursorIdx >= scrollTop + maxBodyRows - 3) {
						scrollTop = Math.max(0, cursorIdx - Math.floor(maxBodyRows * 0.6));
					}

					const commentCount = Object.keys(wf.planComments).length;
					const subHeader = `${theme.fg("muted", t("planApproval.subHeader"))}${
						commentCount > 0
							? `  ${fgRgb(palette.warning, theme.bold(`· 💬 ${commentCount}`))}`
							: ""
					}`;

					const body: string[] = [
						truncateToWidth(subHeader, innerWidth, "…"),
						theme.fg("borderMuted", "─".repeat(innerWidth)),
					];
					let currentBodyRow = 3;

					for (let i = scrollTop; i < wf.planLines.length && body.length < maxBodyRows; i++) {
						const raw = wf.planLines[i] ?? "";
						const isSelected = i === cursorIdx;
						const isHovered = i === hoveredRowLine;
						const hasComment = Boolean(wf.planComments[i]);
						const numStr = String(i + 1).padStart(3, " ");
						const marker = hasComment
							? fgRgb(palette.warning, "💬")
							: isSelected
								? fgRgb(palette.accent, "▸ ")
								: "  ";
						const numStyled = isSelected
							? fgRgb(palette.accentBright, theme.bold(numStr))
							: theme.fg("dim", numStr);

						const contentAvail = Math.max(8, innerWidth - 8);
						const styledContent = truncateToWidth(stylePlanLine(raw, theme), contentAvail, "…");
						let lineOut = `${marker}${numStyled} │ ${styledContent}`;
						const pad = " ".repeat(Math.max(0, innerWidth - visibleWidth(lineOut)));
						lineOut += pad;

						if (isSelected) {
							lineOut = bgRgb(palette.selectedRowBg, lineOut);
						} else if (isHovered) {
							lineOut = bgRgb(palette.hoveredRowBg, lineOut);
						}

						rowToPlanLine.set(currentBodyRow, i);
						body.push(lineOut);
						currentBodyRow++;

						if (editingLine === i && body.length < maxBodyRows) {
							const editPrefix = `      ${fgRgb(palette.warning, "↳ 💬 ")}`;
							const editHint = theme.fg("dim", t("planApproval.editHint"));
							const maxDraft = Math.max(6, innerWidth - visibleWidth(editPrefix) - visibleWidth(editHint));
							const renderedInput = commentInput.render({
								theme,
								focused: Boolean(comp.focused),
								maxWidth: maxDraft,
								placeholder: t("planApproval.commentPlaceholder"),
							});
							const editRow = truncateToWidth(`${editPrefix}${renderedInput}${editHint}`, innerWidth, "…");
							const editPad = " ".repeat(Math.max(0, innerWidth - visibleWidth(editRow)));
							body.push(bgRgb(palette.noteEditRowBg, editRow + editPad));
							currentBodyRow++;
						} else if (hasComment && body.length < maxBodyRows) {
							const notePrefix = `      ${fgRgb(palette.warning, "↳ 💬 ")}`;
							const noteText = fgRgb(palette.noteText, wf.planComments[i]!);
							const noteRow = truncateToWidth(`${notePrefix}${noteText}`, innerWidth, "…");
							const notePad = " ".repeat(Math.max(0, innerWidth - visibleWidth(noteRow)));
							rowToPlanLine.set(currentBodyRow, i);
							body.push(bgRgb(palette.noteRowBg, noteRow + notePad));
							currentBodyRow++;
						}
					}

					const footerPills: ModalActionPill[] = [
						{
							id: "approve",
							label: t("planApproval.pill.approve"),
							variant: "success",
							active: true,
							onClick: () => {
								if (editingLine !== null) saveCommentEdit();
								done("approve");
							},
						},
						{
							id: "revise",
							label:
								commentCount > 0
									? t("planApproval.pill.reviseWithCount", { count: commentCount })
									: t("planApproval.pill.revise"),
							variant: "warning",
							active: commentCount > 0,
							onClick: () => {
								if (editingLine !== null) saveCommentEdit();
								done("revise");
							},
						},
					];
					if (commentCount > 0) {
						footerPills.push({
							id: "clear",
							label: t("planApproval.pill.clearComments"),
							variant: "neutral",
							onClick: () => {
								wf.clearPlanComments();
								wf.persist(pi);
							},
						});
					}
					footerPills.push({
						id: "close",
						label: t("planApproval.pill.close"),
						variant: "neutral",
						onClick: () => {
							if (editingLine !== null) saveCommentEdit();
							done("close");
						},
					});

					return card.render(width, theme, {
						title: fgRgb(palette.warning, theme.bold(t("planApproval.title"))),
						headerMeta: theme.fg("muted", `${cursorIdx + 1}/${wf.planLines.length}`),
						onClose: () => {
							if (editingLine !== null) saveCommentEdit();
							done("close");
						},
						bodyLines: body,
						footerPills,
						borderVariant: "warning",
					});
				},
				handleInput(data: string): void {
					if (editingLine !== null) {
						if (commentInput.handlePaste(data)) return;
						if (matchesKey(data, "escape")) {
							editingLine = null;
							commentInput.clear();
							return;
						}
						if (matchesKey(data, "enter") || matchesKey(data, "return")) {
							saveCommentEdit();
							return;
						}
						commentInput.handleInput(data);
						return;
					}

					if (matchesKey(data, "escape") || data === "q") {
						done("close");
						return;
					}
					if (matchesKey(data, "ctrl+enter") || matchesKey(data, "ctrl+return") || data === "a") {
						done("approve");
						return;
					}
					if (matchesKey(data, "ctrl+r") || data === "r") {
						done("revise");
						return;
					}
					if (matchesKey(data, "up") || data === "k") {
						cursorIdx = Math.max(0, cursorIdx - 1);
						return;
					}
					if (matchesKey(data, "down") || data === "j") {
						cursorIdx = Math.min(wf.planLines.length - 1, cursorIdx + 1);
						return;
					}
					if (matchesKey(data, "pageUp")) {
						cursorIdx = Math.max(0, cursorIdx - 8);
						return;
					}
					if (matchesKey(data, "pageDown")) {
						cursorIdx = Math.min(wf.planLines.length - 1, cursorIdx + 8);
						return;
					}
					if (matchesKey(data, "backspace") || matchesKey(data, "delete") || data === "d") {
						if (wf.deletePlanComment(cursorIdx)) {
							wf.persist(pi);
						}
						return;
					}
					if (matchesKey(data, "enter") || matchesKey(data, "return") || data === "c") {
						startCommentEdit(cursorIdx);
					}
				},
				handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
					if (event.type === "wheel" && event.wheelDelta) {
						const delta = event.wheelDelta < 0 ? -2 : 2;
						scrollTop = Math.max(0, Math.min(Math.max(0, wf.planLines.length - 4), scrollTop + delta));
						cursorIdx = Math.max(0, Math.min(wf.planLines.length - 1, cursorIdx + (delta < 0 ? -1 : 1)));
						return { handled: true, render: true };
					}
					const cardOutcome = card.handleMouse(event);
					if (event.type === "move") {
						const lineHit = cardOutcome.handled ? null : (rowToPlanLine.get(event.y) ?? null);
						if (lineHit !== null) {
							claimHover(rowHoverOwner, () => {
								hoveredRowLine = null;
							});
						}
						const rowChanged = lineHit !== hoveredRowLine;
						hoveredRowLine = lineHit;
						return { handled: true, render: cardOutcome.render || rowChanged };
					}
					if (event.type === "click" && event.button === "left") {
						if (cardOutcome.triggered) {
							return { handled: true, render: true };
						}
						const lineHit = rowToPlanLine.get(event.y);
						if (lineHit !== undefined) {
							if (editingLine !== null && editingLine !== lineHit) saveCommentEdit();
							startCommentEdit(lineHit);
							return { handled: true, render: true };
						}
					}
					return { handled: true, render: false };
				},
			};
			return comp;
		},
		{ width: "86%", minWidth: 52, maxHeight: "84%", anchor: "center", margin: 1 },
	);

	callbacks?.updatePlanWidget(pi, ctx);

	if (outcome === "approve") callbacks?.approveAndExecutePlan(pi, ctx);
	else if (outcome === "revise") callbacks?.revisePlanWithComments(pi, ctx);
}

export async function confirmSafeToolCall(
	ctx: ExtensionContext,
	toolName: string,
	summary: string,
): Promise<"allow" | "allow-turn" | "block"> {
	const turnSignal = (ctx as ExtensionContext & { signal?: AbortSignal }).signal;
	if (turnSignal?.aborted) {
		return "block";
	}
	if (!ctx.hasUI || ctx.mode !== "tui") {
		const ok = await ctx.ui.confirm(t("permission.confirmTitle", { toolName }), summary);
		return ok ? "allow" : "block";
	}

	let onAbort: (() => void) | undefined;
	try {
		const decision = await openModalCard<"allow" | "allow-turn" | "block">(
			ctx,
			(_tui, theme, _kb, done) => {
				if (turnSignal?.aborted) {
					done("block");
				} else if (turnSignal) {
					onAbort = () => done("block");
					turnSignal.addEventListener("abort", onAbort, { once: true });
				}
				const card = createModalCard();

			return {
				invalidate() {},
				render(width: number): string[] {
					const palette = getThemeSurfacePalette(theme);
					const inner = Math.max(24, width - 4);
					const body = [
						`${theme.fg("muted", t("permission.toolLabel"))} ${fgRgb(palette.info, theme.bold(toolName))}`,
						truncateToWidth(theme.fg("text", summary), inner, "…"),
					];

					return card.render(width, theme, {
						title: fgRgb(palette.info, theme.bold(t("permission.modalTitle"))),
						onClose: () => done("block"),
						bodyLines: body,
						borderVariant: "info",
						footerPills: [
							{
								id: "allow",
								label: t("permission.pill.allow"),
								variant: "success",
								active: true,
								onClick: () => done("allow"),
							},
							{
								id: "turn",
								label: t("permission.pill.allowTurn"),
								variant: "secondary",
								active: true,
								onClick: () => done("allow-turn"),
							},
							{
								id: "deny",
								label: t("permission.pill.deny"),
								variant: "danger",
								onClick: () => done("block"),
							},
						],
					});
				},
				handleInput(data: string): void {
					if (matchesKey(data, "enter") || matchesKey(data, "return") || data === "y") done("allow");
					else if (data === "a" || data === "A") done("allow-turn");
					else if (matchesKey(data, "escape") || data === "n") done("block");
				},
				handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
					const outcome = card.handleMouse(event);
					return { handled: true, render: outcome.render };
				},
			};
		},
		{ width: 72, minWidth: 44, anchor: "center", margin: 2 },
	);

		return decision ?? "block";
	} finally {
		if (onAbort && turnSignal) {
			turnSignal.removeEventListener("abort", onAbort);
		}
	}
}
