import { existsSync, readFileSync } from "node:fs";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { CLOSE_BUTTON_LABEL, getActiveGlobalTheme } from "../../shared/ansi.ts";
import { getGlobalSlot } from "../../shared/global-slot.ts";
import { getActiveHostRuntime } from "../../shared/host-runtime.ts";
import {
	createClickedHoverPopup,
	createFramedHoverPopupComponent,
	formatPopupScrollStatus,
	measurePopupLineNaturalWidth,
	renderPopupMarkdownLines,
	type FramedHoverPopupRow,
} from "../../shared/hover-popup.ts";
import { t } from "../../shared/i18n.ts";
import type { ParsedSkillInvocation } from "../../shared/turn-index.ts";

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
): FramedHoverPopupRow[] {
	const rows: FramedHoverPopupRow[] = [];
	const displayPath = skill.shortLocation ?? skill.location;
	if (displayPath) {
		rows.push({ text: displayPath, muted: true }, { text: "", muted: true });
	}
	const resolvedBody = resolveSkillBodyText(skill);
	if (resolvedBody) {
		for (const mdLine of renderPopupMarkdownLines(resolvedBody, Math.max(8, textWidth), theme, {
			stripYamlFrontmatter: true,
		})) {
			rows.push({ text: mdLine, markdown: true });
		}
	} else {
		rows.push({ text: t("transcript.skill.empty"), muted: true });
	}
	return rows;
}

function createSkillPopupComponent(onDismiss: () => void) {
	let currentSkill: ParsedSkillInvocation | undefined;
	const getTheme = () => getActiveGlobalTheme(getActiveHostRuntime()?.theme());
	const card = createFramedHoverPopupComponent({
		getTheme,
		onDismiss,
		requestRender: () => getActiveHostRuntime()?.tui?.requestRender(),
		buildSpec(textWidth) {
			if (!currentSkill) return undefined;
			const termRows = getActiveHostRuntime()?.tui?.terminal?.rows ?? 30;
			const maxBodyRows = Math.max(5, Math.min(14, termRows - 8));
			const allRows = buildSkillContentRows(currentSkill, textWidth, getTheme());
			return {
				title: `✦ /${currentSkill.name}`,
				showCloseButton: true,
				rows: allRows,
				maxVisibleContentRows:
					allRows.length > maxBodyRows ? Math.max(1, maxBodyRows - 1) : maxBodyRows,
				formatScrollStatus: (offset, remaining) =>
					formatPopupScrollStatus(offset, remaining, {
						formatMore: (count) =>
							t(count === 1 ? "transcript.popup.moreLine" : "transcript.popup.moreLines", {
								count,
							}),
						suffix: t("transcript.popup.scrollHint"),
					}),
			};
		},
	});

	return Object.assign(card, {
		setSkill(skill: ParsedSkillInvocation) {
			currentSkill = skill;
			card.reset();
		},
		computeDimensions(termCols: number, termRows: number): { width: number; height: number } {
			const maxWidth = Math.max(24, Math.min(84, termCols - 6));
			const maxBodyRows = Math.max(5, Math.min(14, termRows - 8));
			const theme = getTheme();
			const measured = currentSkill
				? buildSkillContentRows(currentSkill, Math.max(12, maxWidth - 4), theme)
				: [];
			const contentW = Math.max(
				visibleWidth(` ✦ /${currentSkill?.name ?? "skill"} ${CLOSE_BUTTON_LABEL} `),
				...measured.map((r) =>
					r.markdown ? measurePopupLineNaturalWidth(r.text) : visibleWidth(r.text),
				),
			);
			const width = Math.max(24, Math.min(maxWidth, contentW + 4));
			const finalRows = currentSkill
				? buildSkillContentRows(currentSkill, Math.max(12, width - 4), theme)
				: [];
			return { width, height: Math.min(finalRows.length || 1, maxBodyRows) + 2 };
		},
	});
}

const SKILL_POPUP_SLOT_KEY = Symbol.for("conarti.pi-ui.skill-preview-popup.v1");

const skillPopupSlot = () =>
	getGlobalSlot(SKILL_POPUP_SLOT_KEY, () =>
		createClickedHoverPopup("skillChips.preview", createSkillPopupComponent, { x: 4, y: 2 }),
	);

export const isSkillPreviewPopupVisible = (): boolean => skillPopupSlot().isVisible();

export const hideSkillPreviewPopup = (): void => {
	skillPopupSlot().hide();
};

export function toggleSkillPreviewPopup(
	skill: ParsedSkillInvocation,
	screenX: number,
	screenY: number,
): void {
	skillPopupSlot().toggle(
		getActiveHostRuntime()?.tui,
		`${skill.id}:${skill.location ?? ""}`,
		screenX,
		screenY,
		(popup) => popup.setSkill(skill),
	);
}
