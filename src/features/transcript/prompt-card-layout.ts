import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import {
	getThemeSurfacePalette,
	paintThemeSurfaceRow,
	themeFgRgb,
	type RgbTuple,
} from "../../shared/ansi.ts";
import { computeOuterCanvasMargin } from "../../shared/host-margins.ts";
import { getActiveHostRuntime } from "../../shared/host-runtime.ts";
import { t } from "../../shared/i18n.ts";
import { findInlineSkillTokenSpans } from "../../shared/skill-tokens.ts";
import {
	extractSkillInvocations,
	renderStyledSkillChip,
	sanitizeTurnText,
	type ParsedSkillInvocation,
} from "../../shared/turn-skill-format.ts";
import { getPromptPillFormatter, type PromptPillDescriptor } from "../prompt-chips/index.ts";
import { toggleSkillPreviewPopup } from "./skill-popup.ts";

const PILL_OSC8_OPEN_PREFIX = "\x1b]8;;conarti-pill:";
const PILL_OSC8_CLOSE = "\x1b]8;;\x07";
const ANY_ESC_SEQ_RE =
	/^\x1b(?:\[[0-9;?]*[A-Za-z]|\][^\x07\x1b]*(?:\x07|\x1b\\)|_[^\x07\x1b]*(?:\x07|\x1b\\))/;

export interface PromptCardHitBox {
	readonly y: number;
	readonly xStart: number;
	readonly xEnd: number;
}

export interface PromptPillHitTarget extends PromptCardHitBox {
	readonly id: string;
	readonly onClick?: (screenX: number, screenY: number) => void;
	readonly onHover?: (screenX: number, screenY: number) => void;
}

export interface RenderUserPromptCardOptions {
	readonly formattedTime?: string;
	readonly hovered?: boolean;
	readonly copied?: boolean;
	readonly showCopyBadge?: boolean;
	readonly maxContentLines?: number;
	readonly surface: "transcript" | "sticky";
	readonly messageId?: string;
	readonly timestamp?: number | string;
	readonly skills?: readonly ParsedSkillInvocation[];
	readonly userBodyText?: string;
}

export interface RenderedUserPromptCard {
	readonly lines: string[];
	readonly totalContentLines: number;
	readonly truncated: boolean;
	readonly copyHit?: PromptCardHitBox;
	readonly pillHits: readonly PromptPillHitTarget[];
}

function findStyledLabelRange(
	result: string,
	label: string,
	searchPos: number,
): { readonly start: number; readonly end: number } | undefined {
	let fallbackIdx = -1;
	let cursor = searchPos;

	while (cursor <= result.length - label.length) {
		const found = result.indexOf(label, cursor);
		if (found === -1) break;
		if (fallbackIdx === -1) fallbackIdx = found;

		const beforeSlice = result.slice(searchPos, found);
		const leadingMatch = /((?:\x1b\[[0-9;]*m)+ ?)$/.exec(beforeSlice);
		if (leadingMatch) {
			const afterSlice = result.slice(found + label.length);
			const trailingMatch = /^( ?(?:\x1b\[[0-9;]*m)+)/.exec(afterSlice);
			return {
				start: found - leadingMatch[1]!.length,
				end: found + label.length + (trailingMatch ? trailingMatch[1]!.length : 0),
			};
		}
		cursor = found + label.length;
	}

	if (fallbackIdx !== -1) {
		return { start: fallbackIdx, end: fallbackIdx + label.length };
	}
	return undefined;
}

/* Оборачивает стилизованные пилюли во временные OSC 8 маркеры до переноса строк, чтобы не путать их с обычным текстом */
function tagFormattedPillsWithOsc8(
	text: string,
	pills: readonly PromptPillDescriptor[],
): string {
	if (pills.length === 0) return text;
	let result = text;
	let searchPos = 0;

	for (let idx = 0; idx < pills.length; idx += 1) {
		const label = pills[idx]!.label;
		if (!label) continue;
		const range = findStyledLabelRange(result, label, searchPos);
		if (!range) continue;

		const openSeq = `${PILL_OSC8_OPEN_PREFIX}${idx}\x07`;
		result =
			result.slice(0, range.start) +
			openSeq +
			result.slice(range.start, range.end) +
			PILL_OSC8_CLOSE +
			result.slice(range.end);
		searchPos = range.end + openSeq.length + PILL_OSC8_CLOSE.length;
	}

	return result;
}

/* Заменяет стилизованные пилюли на неразрывные заглушки той же видимой ширины до wrapTextWithAnsi, чтобы чипы никогда не разрывались по пробелу или «·» */
function protectPillsForWrap(
	text: string,
	pills: readonly PromptPillDescriptor[],
	maxAtomicWidth: number,
): { wrappedInput: string; restore: (row: string) => string } {
	if (pills.length === 0) {
		return { wrappedInput: text, restore: (row) => row };
	}
	const tagged = tagFormattedPillsWithOsc8(text, pills);
	const placeholders = new Map<string, string>();
	let counter = 0;

	const wrappedInput = tagged.replace(
		/\x1b\]8;;conarti-pill:(\d+)\x07([\s\S]*?)\x1b\]8;;\x07/g,
		(full, idxStr: string, inner: string) => {
			const w = visibleWidth(inner);
			const idTag = counter.toString(36);
			if (w < 2 || w > maxAtomicWidth || w < idTag.length + 2) return full;
			counter += 1;
			const bodyLen = Math.max(0, w - 2 - idTag.length);
			const token = `\uE001${idTag}${"\uE003".repeat(bodyLen)}\uE002`;
			placeholders.set(token, `${PILL_OSC8_OPEN_PREFIX}${idxStr}\x07${inner}${PILL_OSC8_CLOSE}`);
			return token;
		},
	);

	if (placeholders.size === 0) {
		return { wrappedInput: tagged, restore: (row) => row };
	}
	return {
		wrappedInput,
		restore: (row: string) =>
			row.includes("\uE001")
				? row.replace(/\uE001[0-9a-z]+\uE003*\uE002/g, (tok) => placeholders.get(tok) ?? tok)
				: row,
	};
}

function buildPillHitTarget(
	desc: PromptPillDescriptor | undefined,
	rowY: number,
	prefixWidth: number,
	startCol: number,
	endCol: number,
): PromptPillHitTarget | undefined {
	if (!desc || endCol <= startCol) return undefined;
	return {
		id: desc.id,
		y: rowY,
		xStart: prefixWidth + startCol,
		xEnd: prefixWidth + endCol,
		onClick: desc.onClick,
		onHover: desc.onHover,
	};
}

function extractAndStripPillHits(
	rowBody: string,
	rowY: number,
	prefixWidth: number,
	pills: readonly PromptPillDescriptor[],
): { cleanedRow: string; hits: PromptPillHitTarget[] } {
	if (pills.length === 0 || !rowBody.includes(PILL_OSC8_OPEN_PREFIX)) {
		return { cleanedRow: rowBody, hits: [] };
	}

	const hits: PromptPillHitTarget[] = [];
	let cleanedRow = "";
	let col = 0;
	let activePill: { idx: number; startCol: number } | undefined;
	let i = 0;

	while (i < rowBody.length) {
		const escAt = rowBody.indexOf("\x1b", i);
		if (escAt === -1) {
			const tail = rowBody.slice(i);
			cleanedRow += tail;
			col += visibleWidth(tail);
			break;
		}
		if (escAt > i) {
			const chunk = rowBody.slice(i, escAt);
			cleanedRow += chunk;
			col += visibleWidth(chunk);
			i = escAt;
		}

		const tailSlice = rowBody.slice(i);
		const pillOpen = /^\x1b\]8;;conarti-pill:(\d+)(?:\x07|\x1b\\)/.exec(tailSlice);
		if (pillOpen) {
			activePill = { idx: Number.parseInt(pillOpen[1]!, 10), startCol: col };
			i += pillOpen[0].length;
			continue;
		}

		const pillClose = /^\x1b\]8;;(?:\x07|\x1b\\)/.exec(tailSlice);
		if (pillClose && activePill !== undefined) {
			const hit = buildPillHitTarget(pills[activePill.idx], rowY, prefixWidth, activePill.startCol, col);
			if (hit) hits.push(hit);
			activePill = undefined;
			i += pillClose[0].length;
			continue;
		}

		const anyEsc = ANY_ESC_SEQ_RE.exec(tailSlice);
		if (anyEsc) {
			cleanedRow += anyEsc[0];
			i += anyEsc[0].length;
			continue;
		}

		cleanedRow += rowBody[i]!;
		col += 1;
		i += 1;
	}

	if (activePill !== undefined) {
		const hit = buildPillHitTarget(pills[activePill.idx], rowY, prefixWidth, activePill.startCol, col);
		if (hit) hits.push(hit);
	}
	return { cleanedRow, hits };
}

function styleBodyPreservingPills(line: string, rgb: RgbTuple): string {
	const fgEsc = `\x1b[38;2;${rgb[0]};${rgb[1]};${rgb[2]}m`;
	const patched = line
		.replace(/\x1b\[0m/g, `\x1b[0m${fgEsc}`)
		.replace(/\x1b\[39m/g, fgEsc);
	return `${fgEsc}${patched}\x1b[39m`;
}

const LEGACY_INLINE_IMAGE_TOKEN_RE = /\[Image #\d+:[^\]]+\]/;

function resolveCardSkillsAndBody(
	cleanRaw: string,
	options: RenderUserPromptCardOptions,
	hasFormatter: boolean,
): { readonly skills: readonly ParsedSkillInvocation[]; readonly userText: string } {
	if (options.skills !== undefined) {
		if (hasFormatter && LEGACY_INLINE_IMAGE_TOKEN_RE.test(cleanRaw)) {
			const userText =
				options.skills.length > 0 && cleanRaw.includes("<skill")
					? extractSkillInvocations(cleanRaw).userText
					: cleanRaw;
			return { skills: options.skills, userText };
		}
		if (options.userBodyText !== undefined) {
			return {
				skills: options.skills,
				userText: sanitizeTurnText(options.userBodyText).replace(/\t/g, "  ").trim(),
			};
		}
		const fallbackText =
			options.skills.length > 0 && cleanRaw.includes("<skill")
				? extractSkillInvocations(cleanRaw).userText
				: cleanRaw;
		return { skills: options.skills, userText: fallbackText };
	}
	const cwd = getActiveHostRuntime()?.ctx?.cwd ?? process.cwd();
	const skillExtraction = extractSkillInvocations(cleanRaw, { cwd });
	return { skills: skillExtraction.skills, userText: skillExtraction.userText };
}

function interleaveInlineSkillChipsInBody(params: {
	readonly formattedUserBody: string;
	readonly promptChipDescriptors: readonly PromptPillDescriptor[];
	readonly skillByName: ReadonlyMap<string, ParsedSkillInvocation>;
	readonly theme: Theme;
}): {
	readonly body: string;
	readonly descriptors: readonly PromptPillDescriptor[];
	readonly matchedNames: ReadonlySet<string>;
} {
	const { formattedUserBody, promptChipDescriptors, skillByName, theme } = params;
	if (!formattedUserBody || skillByName.size === 0) {
		return {
			body: formattedUserBody,
			descriptors: promptChipDescriptors,
			matchedNames: new Set(),
		};
	}

	const chipRanges: Array<{
		readonly start: number;
		readonly end: number;
		readonly descriptor: PromptPillDescriptor;
	}> = [];
	let searchPos = 0;
	for (const desc of promptChipDescriptors) {
		const range = desc.label ? findStyledLabelRange(formattedUserBody, desc.label, searchPos) : undefined;
		if (!range) continue;
		chipRanges.push({ start: range.start, end: range.end, descriptor: desc });
		searchPos = range.end;
	}

	const knownNames = new Set(skillByName.keys());
	const matchedNames = new Set<string>();
	const descriptors: PromptPillDescriptor[] = [];
	let out = "";
	let cursor = 0;
	let occIdx = 0;

	const appendPlainSegment = (segment: string): void => {
		if (!segment) return;
		const spans = findInlineSkillTokenSpans(segment, {
			knownSkillNames: knownNames,
			skipCodeFences: true,
			skipSkillTags: false,
			excludePos0Collisions: false,
		});
		if (spans.length === 0) {
			out += segment;
			return;
		}
		let segPos = 0;
		for (const span of spans) {
			if (span.start > segPos) out += segment.slice(segPos, span.start);
			const skill = skillByName.get(span.name);
			if (skill) {
				matchedNames.add(skill.name);
				const rendered = renderStyledSkillChip(skill.name, theme);
				out += rendered.styled;
				descriptors.push({
					id: `${skill.id}:inline-${occIdx}`,
					label: rendered.plainLabel,
					onClick: (sx, sy) => toggleSkillPreviewPopup(skill, sx, sy),
				});
				occIdx += 1;
			} else {
				out += span.raw;
			}
			segPos = span.end;
		}
		if (segPos < segment.length) out += segment.slice(segPos);
	};

	for (const range of chipRanges) {
		if (range.start > cursor) {
			appendPlainSegment(formattedUserBody.slice(cursor, range.start));
		}
		out += formattedUserBody.slice(range.start, range.end);
		descriptors.push(range.descriptor);
		cursor = range.end;
	}
	if (cursor < formattedUserBody.length) {
		appendPlainSegment(formattedUserBody.slice(cursor));
	}

	return { body: out, descriptors, matchedNames };
}

function buildFormattedPromptContent(
	cleanRaw: string,
	theme: Theme,
	light: boolean,
	surfaceRgb: RgbTuple,
	options: RenderUserPromptCardOptions,
): { readonly formattedText: string; readonly pillDescriptors: readonly PromptPillDescriptor[] } {
	const formatter = getPromptPillFormatter();
	const { skills, userText } = resolveCardSkillsAndBody(cleanRaw, options, Boolean(formatter));

	let formattedUserBody = userText;
	let promptChipDescriptors: readonly PromptPillDescriptor[] = [];
	if (formatter && formattedUserBody) {
		const res = formatter(formattedUserBody, {
			theme,
			isLight: light,
			surfaceRgb,
			messageId: options.messageId,
			timestamp: options.timestamp,
			surface: options.surface,
		});
		if (typeof res === "string") {
			formattedUserBody = res;
		} else {
			formattedUserBody = res.text;
			promptChipDescriptors = res.pills ?? [];
		}
	}

	const skillByName = new Map<string, ParsedSkillInvocation>();
	for (const skill of skills) {
		if (!skillByName.has(skill.name)) skillByName.set(skill.name, skill);
	}

	const interleaved = interleaveInlineSkillChipsInBody({
		formattedUserBody,
		promptChipDescriptors,
		skillByName,
		theme,
	});

	const leadingDescriptors: PromptPillDescriptor[] = [];
	const styledLeadingSkills: string[] = [];
	for (const skill of skills) {
		if (interleaved.matchedNames.has(skill.name)) continue;
		const renderedSkill = renderStyledSkillChip(skill.name, theme);
		styledLeadingSkills.push(renderedSkill.styled);
		leadingDescriptors.push({
			id: skill.id,
			label: renderedSkill.plainLabel,
			onClick: (sx, sy) => toggleSkillPreviewPopup(skill, sx, sy),
		});
	}

	const skillPrefix = styledLeadingSkills.join(" ");
	const formattedText =
		skillPrefix && interleaved.body
			? `${skillPrefix} ${interleaved.body}`
			: skillPrefix || interleaved.body;

	return {
		formattedText,
		pillDescriptors: [...leadingDescriptors, ...interleaved.descriptors],
	};
}

function appendTruncationHint(params: {
	readonly lastLine: string;
	readonly hiddenCount: number;
	readonly textAvail: number;
	readonly theme: Theme;
	readonly surface: "transcript" | "sticky";
	readonly hovered: boolean;
	readonly chevronRgb: RgbTuple;
	readonly dimRgb: RgbTuple;
}): string {
	const { lastLine, hiddenCount, textAvail, theme, surface, hovered, chevronRgb, dimRgb } = params;
	const trimmedLast = lastLine.replace(/\s+$/, "");
	const foldHint =
		surface === "sticky"
			? t(hiddenCount === 1 ? "sticky.foldLine" : "sticky.foldLines", { count: hiddenCount })
			: "…";
	const hintWidth = visibleWidth(foldHint);
	const styledHint = themeFgRgb(theme, hovered ? chevronRgb : dimRgb, foldHint);
	if (visibleWidth(trimmedLast) + hintWidth <= textAvail) {
		return `${trimmedLast}${styledHint}`;
	}
	if (hintWidth < textAvail) {
		return `${truncateToWidth(trimmedLast, Math.max(1, textAvail - hintWidth), "")}${styledHint}`;
	}
	return `${truncateToWidth(trimmedLast, Math.max(1, textAvail - 1), "")}${themeFgRgb(theme, dimRgb, "…")}`;
}

function wrapAndTruncatePromptRows(params: {
	readonly formattedText: string;
	readonly pillDescriptors: readonly PromptPillDescriptor[];
	readonly textAvail: number;
	readonly theme: Theme;
	readonly options: RenderUserPromptCardOptions;
	readonly chevronRgb: RgbTuple;
	readonly dimRgb: RgbTuple;
}): { readonly visibleRows: string[]; readonly totalContentLines: number; readonly truncated: boolean } {
	const { formattedText, pillDescriptors, textAvail, theme, options, chevronRgb, dimRgb } = params;
	const { wrappedInput, restore } = protectPillsForWrap(formattedText, pillDescriptors, textAvail);
	const wrappedRows: string[] = [];
	for (const logical of wrappedInput.split("\n")) {
		const chunks = wrapTextWithAnsi(logical, textAvail);
		for (const chunk of chunks.length > 0 ? chunks : [""]) {
			wrappedRows.push(restore(chunk));
		}
	}

	const totalContentLines = wrappedRows.length;
	if (options.maxContentLines === undefined || wrappedRows.length <= options.maxContentLines) {
		return { visibleRows: wrappedRows, totalContentLines, truncated: false };
	}

	const visibleRows = wrappedRows.slice(0, options.maxContentLines);
	const lastIdx = visibleRows.length - 1;
	if (lastIdx >= 0) {
		visibleRows[lastIdx] = appendTruncationHint({
			lastLine: visibleRows[lastIdx]!,
			hiddenCount: wrappedRows.length - visibleRows.length,
			textAvail,
			theme,
			surface: options.surface,
			hovered: Boolean(options.hovered),
			chevronRgb,
			dimRgb,
		});
	}
	return { visibleRows, totalContentLines, truncated: true };
}

function buildFirstRowRightGutter(params: {
	readonly rightGutterWidth: number;
	readonly showCopyBadge: boolean;
	readonly hovered: boolean;
	readonly copied: boolean;
	readonly timeText: string;
	readonly theme: Theme;
	readonly palette: ReturnType<typeof getThemeSurfacePalette>;
	readonly outerPad: number;
	readonly cardWidth: number;
	readonly prefixWidth: number;
	readonly rightPad: string;
	readonly rowY: number;
}): { readonly rightStyled: string; readonly copyHit?: PromptCardHitBox } {
	const {
		rightGutterWidth,
		showCopyBadge,
		hovered,
		copied,
		timeText,
		theme,
		palette,
		outerPad,
		cardWidth,
		prefixWidth,
		rightPad,
		rowY,
	} = params;
	if (rightGutterWidth <= 0) return { rightStyled: "" };
	if (showCopyBadge && (hovered || copied)) {
		const rawLabel = t(copied ? "transcript.prompt.copied" : "transcript.prompt.copy");
		const labelRgb: RgbTuple = copied
			? palette.success
			: palette.isLight
				? palette.accent
				: palette.accentBright;
		const labelWidth = visibleWidth(rawLabel);
		const labelColInCard = Math.max(prefixWidth, cardWidth - rightPad.length - labelWidth);
		return {
			rightStyled: `${themeFgRgb(theme, labelRgb, rawLabel)}${rightPad}`,
			copyHit: {
				y: rowY,
				xStart: Math.max(outerPad, outerPad + labelColInCard - 1),
				xEnd: Math.min(outerPad + cardWidth - 1, outerPad + labelColInCard + labelWidth),
			},
		};
	}
	if (timeText) {
		return { rightStyled: `${themeFgRgb(theme, palette.codeMetaFg, timeText)}${rightPad}` };
	}
	return { rightStyled: "" };
}

export function renderUserPromptCardLines(
	rawInputText: string,
	width: number,
	theme: Theme,
	options: RenderUserPromptCardOptions,
): RenderedUserPromptCard {
	const cleanRaw = sanitizeTurnText(rawInputText).replace(/\t/g, "  ").trim();
	if (!cleanRaw || width < 12) {
		return { lines: [], totalContentLines: 0, truncated: false, pillHits: [] };
	}

	const palette = getThemeSurfacePalette(theme);
	const hovered = Boolean(options.hovered);
	const surfaceRgb: RgbTuple = hovered ? palette.userCardHoverBg : palette.userCardBg;
	const chevronRgb: RgbTuple = hovered ? palette.accentBright : palette.accent;
	const bodyRgb: RgbTuple = palette.isLight ? [30, 41, 59] : [220, 229, 242];

	const { formattedText, pillDescriptors } = buildFormattedPromptContent(
		cleanRaw,
		theme,
		palette.isLight,
		surfaceRgb,
		options,
	);

	const outerPad = computeOuterCanvasMargin(width);
	const outerMargin = " ".repeat(outerPad);
	const cardWidth = width - outerPad * 2;
	const leftPad = "  ";
	const rightPad = "  ";
	const firstPrefix = `${leftPad}${themeFgRgb(theme, chevronRgb, "› ")}`;
	const prefixWidth = leftPad.length + 2;
	const nextPrefix = " ".repeat(prefixWidth);

	/* Резервируем фиксированную правую колонку под дату/время и Copy/✓ Copied, чтобы перенос строк не прыгал при наведении */
	const timeText = options.formattedTime ?? "";
	const desiredRightSlot = Math.max(visibleWidth(timeText), options.showCopyBadge ? 8 : 0);
	const candidateGutter = desiredRightSlot > 0 ? desiredRightSlot + rightPad.length + 1 : 0;
	const rightGutterWidth =
		candidateGutter > 0 && cardWidth - prefixWidth - candidateGutter >= 10 ? candidateGutter : 0;
	const textAvail = Math.max(4, cardWidth - prefixWidth - rightGutterWidth);

	const { visibleRows, totalContentLines, truncated } = wrapAndTruncatePromptRows({
		formattedText,
		pillDescriptors,
		textAvail,
		theme,
		options,
		chevronRgb,
		dimRgb: palette.codeMetaFg,
	});

	const paintCardRow = (inner: string): string =>
		`${outerMargin}${paintThemeSurfaceRow(theme, inner, cardWidth, surfaceRgb)}${outerMargin}`;

	/* Симметричный vpad = 1: верхняя и нижняя строки карточки всегда остаются пустыми */
	const lines: string[] = [paintCardRow("")];
	let copyHit: PromptCardHitBox | undefined;
	const pillHits: PromptPillHitTarget[] = [];

	for (let i = 0; i < visibleRows.length; i += 1) {
		const rowY = i + 1;
		const prefix = i === 0 ? firstPrefix : nextPrefix;
		const { cleanedRow, hits } = extractAndStripPillHits(
			visibleRows[i]!,
			rowY,
			outerPad + prefixWidth,
			pillDescriptors,
		);
		if (hits.length > 0) pillHits.push(...hits);
		const styledBody = styleBodyPreservingPills(cleanedRow, bodyRgb);

		let rightStyled = "";
		if (i === 0) {
			const gutter = buildFirstRowRightGutter({
				rightGutterWidth,
				showCopyBadge: Boolean(options.showCopyBadge),
				hovered,
				copied: Boolean(options.copied),
				timeText,
				theme,
				palette,
				outerPad,
				cardWidth,
				prefixWidth,
				rightPad,
				rowY,
			});
			rightStyled = gutter.rightStyled;
			copyHit = gutter.copyHit;
		}

		const gap = " ".repeat(
			Math.max(0, cardWidth - prefixWidth - visibleWidth(styledBody) - visibleWidth(rightStyled)),
		);
		lines.push(paintCardRow(`${prefix}${styledBody}${gap}${rightStyled}`));
	}

	lines.push(paintCardRow(""));
	return { lines, totalContentLines, truncated, copyHit, pillHits };
}
