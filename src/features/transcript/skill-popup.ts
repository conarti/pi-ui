import { stripFrontmatter, type Theme } from "@earendil-works/pi-coding-agent";
import { getActiveGlobalTheme } from "../../shared/ansi.ts";
import { getGlobalSlot } from "../../shared/global-slot.ts";
import { copyToClipboard, resolveActiveExternalOpener } from "../../shared/host-os-adapters.ts";
import { getActiveHostRuntime } from "../../shared/host-runtime.ts";
import {
	createClickedHoverPopup,
	createFramedHoverPopupComponent,
	formatPopupScrollStatus,
	measureFramedHoverPopupSize,
	renderPopupMarkdownLines,
	type FramedHoverPopupAction,
	type FramedHoverPopupRow,
	type FramedHoverPopupSpec,
} from "../../shared/hover-popup.ts";
import { t } from "../../shared/i18n.ts";
import type { ParsedSkillInvocation } from "../../shared/turn-skill-format.ts";
import { loadSkillDocumentBody } from "./skill-document-loader.ts";

export interface SkillPreviewPopupOptions {
	readonly onRemove?: () => void;
}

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

function buildSkillPopupActions(params: {
	readonly skill: ParsedSkillInvocation;
	readonly resolvedBody: string;
	readonly onRemove?: () => void;
	readonly onDismiss: () => void;
}): FramedHoverPopupAction[] {
	const { skill, resolvedBody, onRemove, onDismiss } = params;
	const actions: FramedHoverPopupAction[] = [
		{
			id: "copy",
			label: t("transcript.action.copy"),
			tone: "accent",
			hoverStyle: "badge",
			onClick: () => {
				const cleanBody = resolvedBody ? stripFrontmatter(resolvedBody).trim() : "";
				copyToClipboard(cleanBody || `/${skill.name}`);
				onDismiss();
			},
		},
	];
	if (skill.location) {
		const targetPath = skill.location;
		actions.push({
			id: "open",
			label: t("transcript.action.open"),
			tone: "accent",
			hoverStyle: "badge",
			onClick: () => {
				onDismiss();
				void resolveActiveExternalOpener().openPath(targetPath);
			},
		});
	}
	if (onRemove) {
		actions.push({
			id: "remove",
			label: t("transcript.action.remove"),
			tone: "danger",
			hoverStyle: "badge",
			onClick: () => {
				onDismiss();
				onRemove();
			},
		});
	}
	return actions;
}

function buildSkillPopupSpec(params: {
	readonly skill: ParsedSkillInvocation;
	readonly resolvedBody: string;
	readonly onRemove?: () => void;
	readonly onDismiss: () => void;
	readonly textWidth: number;
	readonly termRows: number;
	readonly theme: Theme;
}): FramedHoverPopupSpec {
	const { skill, resolvedBody, onRemove, onDismiss, textWidth, termRows, theme } = params;
	const maxBodyRows = Math.max(5, Math.min(14, termRows - 9));
	const allRows = buildSkillContentRows(skill, resolvedBody, textWidth, theme);
	return {
		title: `✦ /${skill.name}`,
		showCloseButton: true,
		rows: allRows,
		maxVisibleContentRows:
			allRows.length > maxBodyRows ? Math.max(1, maxBodyRows - 1) : maxBodyRows,
		actions: buildSkillPopupActions({ skill, resolvedBody, onRemove, onDismiss }),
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
	let currentOnRemove: (() => void) | undefined;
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
				onRemove: currentOnRemove,
				onDismiss,
				textWidth,
				termRows,
				theme: getTheme(),
			});
		},
	});

	return Object.assign(card, {
		setSkill(
			skill: ParsedSkillInvocation,
			resolvedBody: string,
			options?: SkillPreviewPopupOptions,
		) {
			currentSkill = skill;
			currentResolvedBody = resolvedBody;
			currentOnRemove = options?.onRemove;
			card.reset();
		},
		computeDimensions(termCols: number, termRows: number): { width: number; height: number } {
			if (!currentSkill) return { width: 24, height: 3 };
			const skill = currentSkill;
			const resolvedBody = currentResolvedBody;
			const onRemove = currentOnRemove;
			return measureFramedHoverPopupSize({
				minWidth: 28,
				maxWidth: Math.max(28, Math.min(84, termCols - 6)),
				buildSpec: (textWidth) =>
					buildSkillPopupSpec({
						skill,
						resolvedBody,
						onRemove,
						onDismiss,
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
	options?: SkillPreviewPopupOptions,
): void {
	const resolvedBody = loadSkillDocumentBody(skill);
	skillPopupSlot().toggle(
		getActiveHostRuntime()?.tui,
		`${skill.id}:${skill.location ?? ""}:${options?.onRemove ? "composer" : "readonly"}`,
		screenX,
		screenY,
		(popup) => popup.setSkill(skill, resolvedBody, options),
	);
}
