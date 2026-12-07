import { basename } from "node:path";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { getImageDimensions, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { bgRgb, fgRgb, isLightTheme, type RgbTuple } from "../../shared/ansi.ts";
import {
	findInlineSkillTokenSpans,
	formatPromptCopyTextFromPreview,
	getActiveSkillCatalog,
} from "../../shared/skill-tokens.ts";
import {
	composeSkillPreviewText,
	extractSkillInvocations,
	renderStyledSkillChip,
	shortenSkillPath,
	type ParsedSkillInvocation,
} from "../../shared/turn-skill-format.ts";
import { extensionForImageMime } from "./clipboard.ts";
import { getActivePromptChipRegistry, type PromptChipRegistry } from "./registry.ts";
import {
	findPromptChipSpans,
	IMAGE_MARKER_RE,
	type PromptChipKind,
	type SerializedPromptChip,
} from "./tokens.ts";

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
	const baseText =
		skillExtracted.skills.length > 0
			? formatPromptCopyTextFromPreview(
					composeSkillPreviewText(skillExtracted, restoredBody.trim()),
					new Set(skillExtracted.skills.map((skill) => skill.name)),
					getActiveSkillCatalog().collidingCommandNames,
				)
			: restoredBody.trim();
	return [baseText, ...trailingImages].filter(Boolean).join(" ");
}

export interface RelativeSkillChipHit {
	readonly id: string;
	readonly xOffset: number;
	readonly width: number;
	readonly onClickAt?: (screenX: number, screenY: number) => void;
}

function resolveQueueSkillContext(
	rawText: string,
	cwd: string,
): {
	readonly leadingSkills: readonly ParsedSkillInvocation[];
	readonly inlineSkillsByName: ReadonlyMap<string, ParsedSkillInvocation>;
	readonly userBody: string;
} {
	const extracted = extractSkillInvocations(rawText, { cwd });
	const inlineSkillsByName = new Map<string, ParsedSkillInvocation>();
	if (extracted.skills.length > 0) {
		for (const skill of extracted.skills) {
			if (!inlineSkillsByName.has(skill.name)) inlineSkillsByName.set(skill.name, skill);
		}
		return {
			leadingSkills: extracted.leadingOnlySkills,
			inlineSkillsByName,
			userBody: extracted.userText,
		};
	}

	const catalog = getActiveSkillCatalog();
	for (const [name, summary] of catalog.skillsByName) {
		inlineSkillsByName.set(name, {
			id: `catalog-skill:${name}`,
			name,
			location: summary.filePath || undefined,
			shortLocation: shortenSkillPath(summary.filePath, cwd),
			body: "",
			lineCount: 0,
		});
	}
	return {
		leadingSkills: [],
		inlineSkillsByName,
		userBody: extracted.userText,
	};
}

interface SingleLineInlineToken {
	readonly start: number;
	readonly end: number;
	readonly kind: "prompt-chip" | "skill-chip";
	readonly promptChipKind?: PromptChipKind;
	readonly tokenText: string;
	readonly skill?: ParsedSkillInvocation;
}

function collectSingleLineTokens(
	singleLineBody: string,
	inlineSkillsByName: ReadonlyMap<string, ParsedSkillInvocation>,
): readonly SingleLineInlineToken[] {
	const promptSpans = findPromptChipSpans(singleLineBody);
	const tokens: SingleLineInlineToken[] = promptSpans.map((span) => ({
		start: span.start,
		end: span.end,
		kind: "prompt-chip",
		promptChipKind: span.kind,
		tokenText: span.token,
	}));

	if (inlineSkillsByName.size > 0) {
		const skillSpans = findInlineSkillTokenSpans(singleLineBody, {
			knownSkillNames: new Set(inlineSkillsByName.keys()),
			skipCodeFences: false,
			skipSkillTags: false,
			excludePos0Collisions: false,
		});
		for (const span of skillSpans) {
			const overlapsPromptChip = promptSpans.some(
				(chip) => span.start < chip.end && span.end > chip.start,
			);
			if (overlapsPromptChip) continue;
			const skill = inlineSkillsByName.get(span.name);
			if (!skill) continue;
			tokens.push({
				start: span.start,
				end: span.end,
				kind: "skill-chip",
				tokenText: span.raw,
				skill,
			});
		}
	}

	tokens.sort((a, b) => a.start - b.start);
	return tokens;
}

/**
 * Formats a single-line queued prompt with inline `Skill Chip` and `Prompt Chip` pills
 * and relative click hit-boxes for skill previews.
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
	const { leadingSkills, inlineSkillsByName, userBody } = resolveQueueSkillContext(
		params.text,
		params.cwd,
	);
	const reconstructed = registry.reconstructSubmittedPrompt(userBody);

	let styledMsg = "";
	let localCol = 0;
	let hitCounter = 0;
	const pendingSkillHits: RelativeSkillChipHit[] = [];

	const appendSkillChip = (skill: ParsedSkillInvocation): void => {
		const skillId = `${params.skillIdPrefix}:${skill.id}:${hitCounter}`;
		hitCounter += 1;
		const renderedSkill = renderStyledSkillChip(skill.name, params.theme, {
			active: params.hoveredId === skillId,
		});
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
	};

	for (const skill of leadingSkills) {
		if (styledMsg) {
			styledMsg += " ";
			localCol += 1;
		}
		appendSkillChip(skill);
	}

	const singleLineBody = reconstructed.displayText.replace(/\s+/gu, " ").trim();
	if (singleLineBody) {
		if (styledMsg) {
			styledMsg += " ";
			localCol += 1;
		}
		const tokens = collectSingleLineTokens(singleLineBody, inlineSkillsByName);
		let pos = 0;
		for (const token of tokens) {
			if (token.start > pos) {
				const plain = singleLineBody.slice(pos, token.start);
				styledMsg += params.theme.fg("text", plain);
				localCol += visibleWidth(plain);
			}
			if (token.kind === "skill-chip" && token.skill) {
				appendSkillChip(token.skill);
			} else if (token.promptChipKind) {
				const styledChip = styleInlinePromptChip(token.tokenText, {
					kind: token.promptChipKind,
					theme: params.theme,
				});
				styledMsg += styledChip;
				localCol += visibleWidth(styledChip);
			}
			pos = token.end;
		}
		if (pos < singleLineBody.length) {
			const tail = singleLineBody.slice(pos);
			styledMsg += params.theme.fg("text", tail);
			localCol += visibleWidth(tail);
		}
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
