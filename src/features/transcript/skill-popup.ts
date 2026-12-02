import type { Theme } from "@earendil-works/pi-coding-agent";
import { getActiveGlobalTheme } from "../../shared/ansi.ts";
import { getGlobalSlot } from "../../shared/global-slot.ts";
import { getActiveHostRuntime } from "../../shared/host-runtime.ts";
import {
	createClickedHoverPopup,
	createFramedHoverPopupComponent,
	formatPopupScrollStatus,
	measureFramedHoverPopupSize,
	renderPopupMarkdownLines,
	type FramedHoverPopupRow,
	type FramedHoverPopupSpec,
} from "../../shared/hover-popup.ts";
import { t } from "../../shared/i18n.ts";
import type { ParsedSkillInvocation } from "../../shared/turn-skill-format.ts";
import { loadSkillDocumentBody } from "./skill-document-loader.ts";

function buildSkillContentRows(
	skill: ParsedSkillInvocation,
	resolvedBody: string,
	textWidth: number,
	theme: Theme,
): FramedHoverPopupRow[] {
	const rows: FramedHoverPopupRow[] = [];
	const displayPath = skill.shortLocation ?? skill.location;
	if (displayPath) {
		rows.push({ text: displayPath, muted: true }, { text: "", muted: true });
	}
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

function buildSkillPopupSpec(params: {
	readonly skill: ParsedSkillInvocation;
	readonly resolvedBody: string;
	readonly textWidth: number;
	readonly termRows: number;
	readonly theme: Theme;
}): FramedHoverPopupSpec {
	const { skill, resolvedBody, textWidth, termRows, theme } = params;
	const maxBodyRows = Math.max(5, Math.min(14, termRows - 8));
	const allRows = buildSkillContentRows(skill, resolvedBody, textWidth, theme);
	return {
		title: `✦ /${skill.name}`,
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
}

function createSkillPopupComponent(onDismiss: () => void) {
	let currentSkill: ParsedSkillInvocation | undefined;
	let currentResolvedBody = "";
	const getTheme = () => getActiveGlobalTheme(getActiveHostRuntime()?.theme());
	const card = createFramedHoverPopupComponent({
		getTheme,
		onDismiss,
		requestRender: () => getActiveHostRuntime()?.tui?.requestRender(),
		buildSpec(textWidth) {
			if (!currentSkill) return undefined;
			const termRows = getActiveHostRuntime()?.tui?.terminal?.rows ?? 30;
			return buildSkillPopupSpec({
				skill: currentSkill,
				resolvedBody: currentResolvedBody,
				textWidth,
				termRows,
				theme: getTheme(),
			});
		},
	});

	return Object.assign(card, {
		setSkill(skill: ParsedSkillInvocation, resolvedBody: string) {
			currentSkill = skill;
			currentResolvedBody = resolvedBody;
			card.reset();
		},
		computeDimensions(termCols: number, termRows: number): { width: number; height: number } {
			if (!currentSkill) return { width: 24, height: 3 };
			const skill = currentSkill;
			const resolvedBody = currentResolvedBody;
			return measureFramedHoverPopupSize({
				minWidth: 24,
				maxWidth: Math.max(24, Math.min(84, termCols - 6)),
				buildSpec: (textWidth) =>
					buildSkillPopupSpec({
						skill,
						resolvedBody,
						textWidth,
						termRows,
						theme: getTheme(),
					}),
			});
		},
	});
}

const SKILL_POPUP_SLOT_KEY = Symbol.for("conarti.pi-ui.skill-preview-popup.v1");

const skillPopupSlot = () =>
	getGlobalSlot(SKILL_POPUP_SLOT_KEY, () =>
		createClickedHoverPopup("skillChips.preview", createSkillPopupComponent, { x: 4, y: 2 }),
	);

export const hideSkillPreviewPopup = (): void => {
	skillPopupSlot().hide();
};

export function toggleSkillPreviewPopup(
	skill: ParsedSkillInvocation,
	screenX: number,
	screenY: number,
): void {
	const resolvedBody = loadSkillDocumentBody(skill);
	skillPopupSlot().toggle(
		getActiveHostRuntime()?.tui,
		`${skill.id}:${skill.location ?? ""}`,
		screenX,
		screenY,
		(popup) => popup.setSkill(skill, resolvedBody),
	);
}
