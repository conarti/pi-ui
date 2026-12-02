import { basename } from "node:path";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	CURSOR_MARKER,
	getImageDimensions,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { bgRgb, fgRgb, isLightTheme, type RgbTuple } from "../../shared/ansi.ts";
import type { ComposerVisualSlice } from "../../shared/composer-port.ts";
import {
	extractSkillInvocations,
	renderStyledSkillChip,
	type ParsedSkillInvocation,
} from "../../shared/turn-index.ts";
import { extensionForImageMime } from "./clipboard.ts";
import { getActivePromptChipRegistry, type PromptChipRegistry } from "./registry.ts";
import {
	findPromptChipSpans,
	IMAGE_MARKER_RE,
	inferChipKindFromToken,
	PROMPT_CHIP_TOKEN_BODY_SOURCE,
	type PromptChipKind,
	type PromptChipSpan,
	type SerializedPromptChip,
} from "./tokens.ts";

const FAKE_CURSOR_START = "\x1b_pi:fc\x07";

export interface PromptPillDescriptor {
	readonly id: string;
	readonly label: string;
	readonly onClick?: (screenX: number, screenY: number) => void;
	readonly onHover?: (screenX: number, screenY: number) => void;
}

export interface PromptPillFormatContext {
	readonly theme: Theme;
	readonly isLight: boolean;
	readonly surfaceRgb: RgbTuple;
	readonly messageId?: string;
	readonly timestamp?: number | string;
	readonly surface: "transcript" | "sticky";
}

export interface PromptPillFormatResult {
	readonly text: string;
	readonly pills?: readonly PromptPillDescriptor[];
}

export type PromptPillFormatter = (
	rawText: string,
	context: PromptPillFormatContext,
) => string | PromptPillFormatResult;
const FAKE_CURSOR_END = "\x1b_pi:/fc\x07";
const CHIP_DECORATION_RE = new RegExp(
	`(?:(\\x1b_pi:c\\x07)?(\\x1b_pi:fc\\x07))?(${PROMPT_CHIP_TOKEN_BODY_SOURCE})(\\x1b_pi:\\/fc\\x07)?`,
	"gu",
);

function resolveInlineChipColors(
	kind: PromptChipKind,
	light: boolean,
	active: boolean,
): { readonly bg: RgbTuple; readonly fg: RgbTuple } {
	if (light) {
		if (active) return { bg: [191, 219, 254], fg: [15, 23, 42] };
		if (kind === "image") return { bg: [214, 230, 252], fg: [29, 78, 216] };
		if (kind === "paste") return { bg: [219, 234, 250], fg: [30, 64, 175] };
		return { bg: [212, 234, 244], fg: [14, 116, 144] };
	}
	if (active) return { bg: [44, 68, 98], fg: [226, 240, 255] };
	if (kind === "image") return { bg: [34, 52, 76], fg: [125, 207, 255] };
	if (kind === "paste") return { bg: [33, 49, 68], fg: [148, 198, 242] };
	return { bg: [32, 50, 66], fg: [134, 202, 224] };
}

export function styleInlinePromptChip(
	token: string,
	options: { kind: PromptChipKind; theme: Theme; active?: boolean },
): string {
	const { bg, fg } = resolveInlineChipColors(
		options.kind,
		isLightTheme(options.theme),
		Boolean(options.active),
	);
	return bgRgb(bg, fgRgb(fg, token));
}

export function decorateComposerLineWithChips(line: string, theme: Theme): string {
	if (!line.includes("[")) return line;
	return line.replace(
		CHIP_DECORATION_RE,
		(
			_full,
			cursorMarker: string | undefined,
			fakeStart: string | undefined,
			token: string,
			fakeEnd: string | undefined,
		) => {
			const kind = inferChipKindFromToken(token);
			const isCursorOnChip = Boolean(fakeStart);
			const styled = styleInlinePromptChip(token, {
				kind,
				theme,
				active: isCursorOnChip,
			});
			if (isCursorOnChip) {
				return `${cursorMarker ?? ""}${FAKE_CURSOR_START}${styled}${fakeEnd ?? FAKE_CURSOR_END}`;
			}
			return `${cursorMarker ?? ""}${styled}`;
		},
	);
}

function consumeComposerCursorMarker(rawInner: string, rawIdx: number): string | undefined {
	if (rawInner.startsWith(CURSOR_MARKER, rawIdx)) return CURSOR_MARKER;
	if (rawInner.startsWith(FAKE_CURSOR_START, rawIdx)) return FAKE_CURSOR_START;
	if (rawInner.startsWith(FAKE_CURSOR_END, rawIdx)) return FAKE_CURSOR_END;
	return undefined;
}

function resolveOverlappingSliceSpans(
	slice: ComposerVisualSlice,
	registry: PromptChipRegistry,
): PromptChipSpan[] {
	const { logicalLine } = slice;
	const vlEnd = slice.startCol + slice.length;
	if (!logicalLine || slice.length <= 0 || !logicalLine.includes("[")) {
		return [];
	}
	return findPromptChipSpans(logicalLine).filter(
		(span) => span.end > slice.startCol && span.start < vlEnd && registry.isKnownChipSpan(span),
	);
}

export function decorateComposerVisualSliceLine(params: {
	readonly rawInner: string;
	readonly slice: ComposerVisualSlice | undefined;
	readonly registry: PromptChipRegistry;
	readonly theme: Theme;
}): string {
	const { rawInner, slice, registry, theme } = params;
	if (!slice) {
		return decorateComposerLineWithChips(rawInner, theme);
	}
	const overlapping = resolveOverlappingSliceSpans(slice, registry);
	if (overlapping.length === 0) {
		return rawInner;
	}

	let out = "";
	let rawIdx = 0;
	let logicalOffset = 0;
	let spanPtr = 0;
	let styledRun = "";
	let styledSpan: PromptChipSpan | undefined;

	const flushStyledRun = () => {
		if (!styledRun || !styledSpan) return;
		const isCursorOnChip =
			slice.cursorLine === slice.logicalLineIndex && slice.cursorCol === styledSpan.start;
		out += styleInlinePromptChip(styledRun, {
			kind: styledSpan.kind,
			theme,
			active: isCursorOnChip,
		});
		styledRun = "";
	};

	while (rawIdx < rawInner.length && logicalOffset < slice.length) {
		const marker = consumeComposerCursorMarker(rawInner, rawIdx);
		if (marker) {
			flushStyledRun();
			out += marker;
			rawIdx += marker.length;
			continue;
		}

		const absCol = slice.startCol + logicalOffset;
		while (spanPtr < overlapping.length && overlapping[spanPtr]!.end <= absCol) {
			spanPtr += 1;
		}
		const candidate = overlapping[spanPtr];
		const activeSpan =
			candidate && absCol >= candidate.start && absCol < candidate.end ? candidate : undefined;

		if (activeSpan !== styledSpan) {
			flushStyledRun();
			styledSpan = activeSpan;
		}

		const ch = rawInner[rawIdx]!;
		if (styledSpan) styledRun += ch;
		else out += ch;
		rawIdx += 1;
		logicalOffset += 1;
	}

	flushStyledRun();
	return rawIdx < rawInner.length ? out + rawInner.slice(rawIdx) : out;
}

/**
 * Очищает текст черновика или истории `Composer` от служебных `<skill>`-блоков
 * и при необходимости сворачивает маркеры `[Image #N]` обратно в пилюли `Prompt Chip`.
 */
export function sanitizePromptDraftOrHistoryText(
	rawText: string,
	options?: { readonly cwd?: string; readonly rewriteImageMarkers?: boolean },
): string {
	let cleaned = rawText;
	if (cleaned.includes("<skill")) {
		const extracted = extractSkillInvocations(cleaned, { cwd: options?.cwd });
		if (extracted.skills.length > 0) {
			cleaned = extracted.cleanCopyText;
		}
	}
	if (options?.rewriteImageMarkers && cleaned.includes("[Image #")) {
		cleaned = cleaned.replace(IMAGE_MARKER_RE, (_m, num: string) => `[🖼 Image #${num}]`);
	}
	return cleaned;
}

function registerQueuedImageAttachment(
	registry: PromptChipRegistry,
	image: ImageContent,
	filePath = "",
): string {
	const dims = getImageDimensions(image.data, image.mimeType);
	return registry.registerImage({
		fileName: basename(filePath) || `image.${extensionForImageMime(image.mimeType)}`,
		filePath,
		mimeType: image.mimeType,
		byteLength: Buffer.byteLength(image.data, "base64"),
		base64Data: image.data,
		widthPx: dims?.widthPx,
		heightPx: dims?.heightPx,
	}).token;
}

function restorePersistedChipsInBody(
	registry: PromptChipRegistry,
	displayText: string,
	chips: readonly SerializedPromptChip[],
	images: readonly ImageContent[],
): { readonly body: string; readonly consumedImages: number } {
	let rebuilt = "";
	let pos = 0;
	let nextImage = 0;
	const spans = findPromptChipSpans(displayText);

	for (let i = 0; i < spans.length; i += 1) {
		const span = spans[i]!;
		rebuilt += displayText.slice(pos, span.start);
		const chipMeta =
			chips.find((c) => c.kind === span.kind && c.number === span.number) ?? chips[i];
		if (span.kind === "image") {
			const image = images[nextImage];
			nextImage += 1;
			rebuilt += image
				? registerQueuedImageAttachment(
						registry,
						image,
						chipMeta?.kind === "image" ? chipMeta.filePath : "",
					)
				: span.token;
		} else if (span.kind === "paste" && chipMeta?.kind === "paste" && chipMeta.previewText) {
			rebuilt += registry.registerPaste(chipMeta.previewText).token;
		} else if (span.kind === "quote" && chipMeta?.kind === "quote" && chipMeta.previewText) {
			rebuilt += registry.registerQuote(chipMeta.previewText, chipMeta.sourceLabel).token;
		} else {
			rebuilt += span.token;
		}
		pos = span.end;
	}

	rebuilt += displayText.slice(pos);
	return { body: rebuilt, consumedImages: nextImage };
}

/**
 * Восстанавливает отправленное или отложенное сообщение (включая `Skill Chip`, `ImageContent`,
 * `Pasted` и `Quote` чипы) обратно в живой черновик `Composer`.
 */
export function restoreSubmittedPromptToDraft(params: {
	readonly text: string;
	readonly images?: readonly ImageContent[];
	readonly cwd: string;
	readonly registry?: PromptChipRegistry;
}): string {
	const registry = params.registry ?? getActivePromptChipRegistry();
	const images = params.images ?? [];
	const skillExtracted = extractSkillInvocations(params.text, { cwd: params.cwd });
	const slashPrefix = skillExtracted.skills.map((s) => `/skill:${s.name}`).join(" ");
	const bodySource = skillExtracted.skills.length > 0 ? skillExtracted.userText : params.text;

	let nextImage = 0;
	let restoredBody =
		[...bodySource.matchAll(IMAGE_MARKER_RE)].length === images.length
			? bodySource.replace(IMAGE_MARKER_RE, (marker, _number: string, path: string | undefined) => {
					const image = images[nextImage];
					nextImage += 1;
					return image ? registerQueuedImageAttachment(registry, image, path) : marker;
				})
			: bodySource;

	const reconstructed = registry.reconstructSubmittedPrompt(bodySource);
	if (reconstructed.chips.some((c) => c.kind === "paste" || c.kind === "quote")) {
		const rebuilt = restorePersistedChipsInBody(
			registry,
			reconstructed.displayText,
			reconstructed.chips,
			images,
		);
		restoredBody = rebuilt.body;
		nextImage = rebuilt.consumedImages;
	}

	const trailingImages = images
		.slice(nextImage)
		.map((image) => registerQueuedImageAttachment(registry, image));
	return [slashPrefix, restoredBody.trim(), ...trailingImages].filter(Boolean).join(" ");
}

export interface RelativeSkillChipHit {
	readonly id: string;
	readonly xOffset: number;
	readonly width: number;
	readonly onClickAt?: (screenX: number, screenY: number) => void;
}

function extractSkillsOrLeadingSlashCommands(
	rawText: string,
	cwd: string,
): { readonly skills: ParsedSkillInvocation[]; readonly userBody: string } {
	const extracted = extractSkillInvocations(rawText, { cwd });
	if (extracted.skills.length > 0) {
		return { skills: [...extracted.skills], userBody: extracted.userText };
	}
	const slashMatch = /^((?:\s*\/skill:[^\s]+)+)(?:\s+|$)([\s\S]*)$/u.exec(extracted.userText);
	if (!slashMatch) {
		return { skills: [], userBody: extracted.userText };
	}
	const names = [...slashMatch[1]!.matchAll(/\/skill:([^\s]+)/gu)].map((m) => m[1]!);
	const skills: ParsedSkillInvocation[] = names.map((name, idx) => ({
		id: `slash-skill:${idx}:${name}`,
		name,
		body: "",
		lineCount: 0,
	}));
	return { skills, userBody: slashMatch[2] ?? "" };
}

function styleSingleLineBodyWithChips(singleLineBody: string, theme: Theme): string {
	const spans = findPromptChipSpans(singleLineBody);
	if (spans.length === 0) return theme.fg("text", singleLineBody);
	let styled = "";
	let pos = 0;
	for (const span of spans) {
		if (span.start > pos) {
			styled += theme.fg("text", singleLineBody.slice(pos, span.start));
		}
		styled += styleInlinePromptChip(span.token, { kind: span.kind, theme });
		pos = span.end;
	}
	if (pos < singleLineBody.length) {
		styled += theme.fg("text", singleLineBody.slice(pos));
	}
	return styled;
}

/**
 * Форматирует однострочное представление отложенного сообщения с пилюлями `Skill Chip` и `Prompt Chip`
 * и относительными зонами клика для превью навыков.
 */
export function renderSingleLineSubmittedPrompt(params: {
	readonly text: string;
	readonly cwd: string;
	readonly theme: Theme;
	readonly maxWidth: number;
	readonly hoveredId?: string | null;
	readonly skillIdPrefix: string;
	readonly registry?: PromptChipRegistry;
	readonly onSkillClick?: (skill: ParsedSkillInvocation, screenX: number, screenY: number) => void;
}): {
	readonly text: string;
	readonly width: number;
	readonly skillHits: readonly RelativeSkillChipHit[];
} {
	const registry = params.registry ?? getActivePromptChipRegistry();
	const { skills, userBody } = extractSkillsOrLeadingSlashCommands(params.text, params.cwd);
	const reconstructed = registry.reconstructSubmittedPrompt(userBody);

	let styledMsg = "";
	let localCol = 0;
	const pendingSkillHits: RelativeSkillChipHit[] = [];

	for (const skill of skills) {
		const skillId = `${params.skillIdPrefix}:${skill.id}`;
		const renderedSkill = renderStyledSkillChip(skill.name, params.theme, {
			active: params.hoveredId === skillId,
		});
		if (styledMsg) {
			styledMsg += " ";
			localCol += 1;
		}
		const sw = visibleWidth(renderedSkill.styled);
		if (params.onSkillClick && (skill.body || skill.location)) {
			const handleSkillClick = params.onSkillClick;
			pendingSkillHits.push({
				id: skillId,
				xOffset: localCol,
				width: sw,
				onClickAt: (sx, sy) => handleSkillClick(skill, sx, sy),
			});
		}
		styledMsg += renderedSkill.styled;
		localCol += sw;
	}

	const singleLineBody = reconstructed.displayText.replace(/\s+/gu, " ").trim();
	if (singleLineBody) {
		if (styledMsg) styledMsg += " ";
		styledMsg += styleSingleLineBodyWithChips(singleLineBody, params.theme);
	}

	const clipped = truncateToWidth(styledMsg, Math.max(1, params.maxWidth), "…");
	const clippedW = visibleWidth(clipped);
	const visibleHits = pendingSkillHits.filter((hit) => hit.xOffset + hit.width <= clippedW);
	return { text: clipped, width: clippedW, skillHits: visibleHits };
}

export function formatSubmittedPromptWithPills(params: {
	readonly rawText: string;
	readonly context: PromptPillFormatContext;
	readonly registry: PromptChipRegistry;
	readonly hydrateSession: () => void;
	readonly onShowSentPill: (
		chip: SerializedPromptChip,
		key: string,
		screenX: number,
		screenY: number,
		hover: boolean,
	) => void;
}): string | PromptPillFormatResult {
	const { rawText, context, registry, hydrateSession, onShowSentPill } = params;
	let reconstructed = registry.reconstructSubmittedPrompt(
		rawText,
		context.timestamp,
		context.messageId,
	);
	if (reconstructed.chips.length === 0) {
		hydrateSession();
		reconstructed = registry.reconstructSubmittedPrompt(
			rawText,
			context.timestamp,
			context.messageId,
		);
	}
	if (reconstructed.chips.length === 0) {
		return rawText;
	}

	const spans = findPromptChipSpans(reconstructed.displayText);
	if (spans.length === 0) {
		return reconstructed.displayText;
	}

	const chipByKindAndNum = new Map<string, SerializedPromptChip>();
	for (const chip of reconstructed.chips) {
		chipByKindAndNum.set(`${chip.kind}:${chip.number}`, chip);
	}

	let formatted = "";
	let pos = 0;
	const pills: PromptPillDescriptor[] = [];

	for (let idx = 0; idx < spans.length; idx += 1) {
		const span = spans[idx]!;
		const chip = chipByKindAndNum.get(`${span.kind}:${span.number}`);
		formatted += reconstructed.displayText.slice(pos, span.start).replace(/\t/g, "  ");
		formatted += styleInlinePromptChip(span.token, {
			kind: span.kind,
			theme: context.theme,
		});
		pos = span.end;

		const id = `${context.surface}-${chip?.id ?? `${span.kind}-${span.number}`}-${idx}`;
		const key = `sent-pill:${context.messageId ?? context.timestamp ?? rawText}:${id}`;
		pills.push({
			id,
			label: span.token,
			onClick: chip ? (sx, sy) => onShowSentPill(chip, key, sx, sy, false) : undefined,
			onHover: chip ? (sx, sy) => onShowSentPill(chip, key, sx, sy, true) : undefined,
		});
	}
	formatted += reconstructed.displayText.slice(pos).replace(/\t/g, "  ");

	return { text: formatted, pills };
}
