import { existsSync, readFileSync } from "node:fs";
import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	truncateToWidth,
	visibleWidth,
	type Component,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import {
	CLOSE_BUTTON_LABEL,
	getActiveGlobalTheme,
	getThemeSurfacePalette,
	paintThemeSurfaceRow,
	renderCloseButton,
	themeFgRgb,
} from "../../shared/ansi.ts";
import { createClickedHoverPopup } from "../../shared/clicked-hover-popup.ts";
import { getGlobalSlot } from "../../shared/global-slot.ts";
import { getActiveHostRuntime } from "../../shared/host-runtime.ts";
import { t } from "../../shared/i18n.ts";
import {
	measurePopupLineNaturalWidth,
	paintPopupMarkdownCell,
	renderPopupMarkdownLines,
} from "../../shared/popup-markdown.ts";
import { claimHover } from "../../shared/runtime-hooks.ts";
import type { ParsedSkillInvocation } from "../../shared/turn-index.ts";

interface SkillPopupRow {
	readonly text: string;
	readonly muted?: boolean;
	readonly markdown?: boolean;
}

function resolveSkillBodyText(skill: ParsedSkillInvocation): string {
	if (skill.body.trim().length > 0) return skill.body;
	if (skill.location && existsSync(skill.location)) {
		try {
			return readFileSync(skill.location, "utf8").trim();
		} catch {
			/* Если файл недоступен для чтения, показываем только путь */
		}
	}
	return "";
}

function buildSkillContentRows(
	skill: ParsedSkillInvocation,
	textWidth: number,
	theme: Theme,
): SkillPopupRow[] {
	const rows: SkillPopupRow[] = [];
	const displayPath = skill.shortLocation ?? skill.location;
	if (displayPath) {
		rows.push({ text: displayPath, muted: true }, { text: "", muted: true });
	}
	const resolvedBody = resolveSkillBodyText(skill);
	if (resolvedBody) {
		const mdLines = renderPopupMarkdownLines(resolvedBody, Math.max(8, textWidth), theme, {
			stripYamlFrontmatter: true,
		});
		for (const mdLine of mdLines) {
			rows.push({ text: mdLine, markdown: true });
		}
	} else {
		rows.push({ text: t("transcript.skill.empty"), muted: true });
	}
	return rows;
}

function formatScrollStatusLine(scrollOffset: number, remainingBelow: number): string {
	const statusParts: string[] = [];
	if (scrollOffset > 0) statusParts.push(`↑ ${scrollOffset}`);
	if (remainingBelow > 0) {
		statusParts.push(
			t(
				remainingBelow === 1 ? "transcript.popup.moreLine" : "transcript.popup.moreLines",
				{ count: remainingBelow },
			),
		);
	}
	statusParts.push(t("transcript.popup.scrollHint"));
	return statusParts.join(" · ");
}

class SkillPreviewPopup implements Component {
	skill: ParsedSkillInvocation | undefined;
	scrollOffset = 0;
	onDismiss?: () => void;
	private maxScroll = 0;
	private closeHit: { xStart: number; xEnd: number } | undefined;
	private closeHovered = false;
	private readonly hoverOwner = {};

	constructor(private readonly getTheme: () => Theme) {}

	invalidate(): void {}

	private buildWrappedRows(
		textWidth: number,
		maxBodyRows: number,
	): { readonly rows: readonly SkillPopupRow[]; readonly maxScroll: number } {
		const skill = this.skill;
		if (!skill) return { rows: [], maxScroll: 0 };

		const allRows = buildSkillContentRows(skill, textWidth, this.getTheme());
		if (allRows.length <= maxBodyRows) {
			this.scrollOffset = 0;
			return { rows: allRows, maxScroll: 0 };
		}

		const contentBudget = Math.max(1, maxBodyRows - 1);
		const maxScroll = Math.max(0, allRows.length - contentBudget);
		this.scrollOffset = Math.max(0, Math.min(this.scrollOffset, maxScroll));
		const visibleSlice = allRows.slice(this.scrollOffset, this.scrollOffset + contentBudget);
		const remainingBelow = Math.max(0, allRows.length - (this.scrollOffset + visibleSlice.length));

		return {
			rows: [
				...visibleSlice,
				{ text: formatScrollStatusLine(this.scrollOffset, remainingBelow), muted: true },
			],
			maxScroll,
		};
	}

	computeDimensions(termCols: number, termRows: number): { width: number; height: number } {
		const maxWidth = Math.max(24, Math.min(84, termCols - 6));
		const maxBodyRows = Math.max(5, Math.min(14, termRows - 8));
		const { rows } = this.buildWrappedRows(Math.max(12, maxWidth - 4), maxBodyRows);
		const contentW = Math.max(
			visibleWidth(` ✦ /${this.skill?.name ?? "skill"} ${CLOSE_BUTTON_LABEL} `),
			...rows.map((r) => (r.markdown ? measurePopupLineNaturalWidth(r.text) : visibleWidth(r.text))),
		);
		const width = Math.max(24, Math.min(maxWidth, contentW + 4));
		const finalRows = this.buildWrappedRows(Math.max(12, width - 4), maxBodyRows).rows;
		return { width, height: finalRows.length + 2 };
	}

	private isCloseButtonHit(event: TuiMouseEvent): boolean {
		return (
			event.y === 0 &&
			this.closeHit !== undefined &&
			event.x >= this.closeHit.xStart &&
			event.x < this.closeHit.xEnd
		);
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type === "wheel" && event.wheelDelta) {
			/* overscroll = "contain": колесо внутри попапа прокручивает SKILL.md, не закрывая его и не двигая ленту */
			const next = Math.max(0, Math.min(this.maxScroll, this.scrollOffset + event.wheelDelta));
			const changed = next !== this.scrollOffset;
			this.scrollOffset = next;
			return { handled: true, render: changed };
		}
		const hitClose = this.isCloseButtonHit(event);
		if (event.type === "move") {
			if (hitClose) {
				claimHover(this.hoverOwner, () => {
					this.closeHovered = false;
				});
			}
			const changed = hitClose !== this.closeHovered;
			this.closeHovered = hitClose;
			return { handled: true, render: changed };
		}
		if (event.type === "press" && event.button === "left" && hitClose) {
			return { handled: true, render: false };
		}
		if (event.type === "click" && event.button === "left") {
			if (hitClose) {
				this.onDismiss?.();
				return { handled: true, render: true };
			}
			return { handled: true, render: false };
		}
		return undefined;
	}

	render(width: number): string[] {
		if (!this.skill) return [];
		const theme = this.getTheme();
		const palette = getThemeSurfacePalette(theme);
		const safeWidth = Math.max(18, width);
		const innerSpan = Math.max(2, safeWidth - 2);
		const textWidth = Math.max(1, safeWidth - 4);
		const termRows = getActiveHostRuntime()?.tui?.terminal?.rows ?? 30;
		const maxBodyRows = Math.max(5, Math.min(14, termRows - 8));

		const { rows, maxScroll } = this.buildWrappedRows(textWidth, maxBodyRows);
		this.maxScroll = maxScroll;

		const b = (s: string) => themeFgRgb(theme, palette.borderSubtle, s);
		const closeStyled = ` ${renderCloseButton(theme, this.closeHovered)} `;
		const closeWidth = visibleWidth(closeStyled);
		const titleBudget = Math.max(4, innerSpan - 1 - closeWidth);
		const titleText = truncateToWidth(` ✦ /${this.skill.name} `, titleBudget, "…");
		const dashCount = Math.max(0, innerSpan - 1 - visibleWidth(titleText) - closeWidth);
		const closeCol = 2 + visibleWidth(titleText) + dashCount + 1;
		this.closeHit = {
			xStart: Math.max(0, closeCol),
			xEnd: Math.min(safeWidth - 1, closeCol + visibleWidth(CLOSE_BUTTON_LABEL)),
		};

		const out: string[] = [
			paintThemeSurfaceRow(
				theme,
				`${b("╭─")}${themeFgRgb(theme, palette.accentBright, titleText)}${b("─".repeat(dashCount))}${closeStyled}${b("╮")}`,
				safeWidth,
				palette.popupSurfaceBg,
			),
		];

		const textRgb: [number, number, number] = palette.isLight ? [15, 23, 42] : [220, 232, 248];
		for (const row of rows) {
			const clipped = truncateToWidth(row.text, textWidth, "…");
			const pad = " ".repeat(Math.max(0, textWidth - visibleWidth(clipped)));
			const styled = row.muted
				? themeFgRgb(theme, palette.codeMetaFg, `${clipped}${pad}`)
				: row.markdown
					? paintPopupMarkdownCell(`${clipped}${pad}`, textRgb, theme)
					: theme.fg("text", `${clipped}${pad}`);
			out.push(
				paintThemeSurfaceRow(
					theme,
					`${b("│")} ${styled} ${b("│")}`,
					safeWidth,
					palette.popupSurfaceBg,
				),
			);
		}

		out.push(
			paintThemeSurfaceRow(
				theme,
				`${b("╰")}${b("─".repeat(innerSpan))}${b("╯")}`,
				safeWidth,
				palette.popupSurfaceBg,
			),
		);
		return out;
	}
}

const SKILL_POPUP_SLOT_KEY = Symbol.for("conarti.pi-ui.skill-preview-popup.v1");

function createSkillPopupController() {
	return createClickedHoverPopup(
		"skillChips.preview",
		(dismiss) => {
			const popup = new SkillPreviewPopup(() => getActiveGlobalTheme(getActiveHostRuntime()?.theme()));
			popup.onDismiss = dismiss;
			return popup;
		},
		{ x: 4, y: 2 },
	);
}

function getSkillPopupController() {
	return getGlobalSlot(SKILL_POPUP_SLOT_KEY, createSkillPopupController);
}

export function isSkillPreviewPopupVisible(): boolean {
	return getSkillPopupController().isVisible();
}

export function hideSkillPreviewPopup(): void {
	getSkillPopupController().hide();
}

export function toggleSkillPreviewPopup(
	skill: ParsedSkillInvocation,
	screenX: number,
	screenY: number,
): void {
	const key = `${skill.id}:${skill.location ?? ""}`;
	getSkillPopupController().toggle(getActiveHostRuntime()?.tui, key, screenX, screenY, (popup) => {
		popup.skill = skill;
		popup.scrollOffset = 0;
	});
}
