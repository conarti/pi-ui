import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	sliceByColumn,
	stripTerminalSequences,
	visibleWidth,
	wrapTextWithAnsi,
	type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import {
	getThemeSurfacePalette,
	paintThemeSurfaceRow,
	themeBgRgb,
	themeFgRgb,
} from "../../shared/ansi.ts";
import { t } from "../../shared/i18n.ts";
import type { InspectableLinkTarget } from "../../shared/link-targets.ts";
import {
	serializeMarkdownTableToCsv,
	serializeMarkdownTableToMd,
	serializeMarkdownTableToTsv,
	stripBlockquoteMarkers,
	type MarkdownTableToken,
} from "../../shared/markdown-serializers.ts";
import { markSelectionChrome, markSelectionCodeRow } from "../../shared/selection-copy.ts";
import type { BlockLinkHitMeta, ResolvedLinkHit } from "./markdown-links.ts";

export interface ActionButtonSpec {
	readonly key: string;
	readonly label: string;
	readonly payload: string;
}

export interface BlockActionMeta {
	readonly kind: "code-footer" | "code-inline-hover" | "table-actions" | "blockquote-copy";
	readonly lang?: string;
	readonly raw?: string;
	readonly cardWidth: number;
	readonly startOffset: number;
	readonly endOffset: number;
	readonly actionOffset: number;
	readonly buttons: readonly ActionButtonSpec[];
}

export interface ActionButtonHit {
	readonly id: string;
	readonly key: string;
	readonly label: string;
	readonly payload: string;
	readonly xStart: number;
	readonly xEnd: number;
}

export interface ResolvedActionZone {
	readonly id: string;
	readonly kind: BlockActionMeta["kind"];
	readonly lang?: string;
	readonly cardWidth: number;
	readonly startRow: number;
	readonly endRow: number;
	readonly actionRow: number;
	readonly buttons: readonly ActionButtonHit[];
}

export interface CachedBlockSnapshot {
	readonly tokenIndex: number;
	readonly rowCursor: number;
	readonly linkHits?: readonly BlockLinkHitMeta[];
	readonly meta?: BlockActionMeta;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

export function isShortUntaggedCode(lang: string, rawCode: string): boolean {
	if (lang.length > 0) return false;
	const lineCount = rawCode.length === 0 ? 0 : rawCode.split(/\r?\n/).length;
	return lineCount <= 2;
}

export function tableCopyButtons(token: MarkdownTableToken): ActionButtonSpec[] {
	return [
		{ key: "tsv", label: t("transcript.action.copyTsv"), payload: serializeMarkdownTableToTsv(token) },
		{ key: "csv", label: t("transcript.action.copyCsv"), payload: serializeMarkdownTableToCsv(token) },
		{ key: "md", label: t("transcript.action.copyMd"), payload: serializeMarkdownTableToMd(token) },
	];
}

export function buildCodeFooterRow(params: {
	readonly activeTheme: Theme;
	readonly palette: ReturnType<typeof getThemeSurfacePalette>;
	readonly cardW: number;
	readonly lang: string;
	readonly state: "rest" | "hover" | "copied";
}): { readonly line: string; readonly btnStartInCard: number; readonly btnEndInCard: number } {
	const { activeTheme, palette, cardW, lang, state } = params;
	const accentFg = palette.isLight ? palette.accent : palette.accentBright;
	const btnText = t(state === "copied" ? "transcript.action.copied" : "transcript.action.copy");
	const styledBtn =
		state === "copied"
			? themeFgRgb(activeTheme, palette.success, btnText)
			: state === "hover"
				? themeBgRgb(
						activeTheme,
						palette.codeHeaderActiveBg,
						themeFgRgb(activeTheme, accentFg, btnText),
					)
				: themeFgRgb(activeTheme, palette.codeActionMutedFg, btnText);

	const langPart = lang
		? `${themeFgRgb(activeTheme, palette.codeMetaFg, lang)}${themeFgRgb(activeTheme, palette.borderSubtle, " · ")}`
		: "";
	const rightCluster = `${langPart}${styledBtn}  `;
	const padLeft = " ".repeat(Math.max(0, cardW - visibleWidth(rightCluster)));
	const btnWidth = visibleWidth(btnText);
	const btnEndInCard = Math.max(0, cardW - 2);
	const btnStartInCard = Math.max(0, btnEndInCard - btnWidth);

	return {
		line: paintThemeSurfaceRow(activeTheme, `${padLeft}${rightCluster}`, cardW, palette.codeFooterBg),
		btnStartInCard,
		btnEndInCard,
	};
}

export function buildInlineActionBarRow(params: {
	readonly activeTheme: Theme;
	readonly palette: ReturnType<typeof getThemeSurfacePalette>;
	readonly zoneId: string;
	readonly buttons: readonly ActionButtonSpec[];
	readonly padX: number;
	readonly hoveredAction: string | null;
	readonly copiedAction: string | null;
}): { readonly row: string; readonly hits: ActionButtonHit[] } {
	const { activeTheme, palette, zoneId, buttons, padX, hoveredAction, copiedAction } = params;
	const accentFg = palette.isLight ? palette.accent : palette.accentBright;
	const parts: string[] = [];
	const hits: ActionButtonHit[] = [];
	let colCursor = padX;

	for (let i = 0; i < buttons.length; i += 1) {
		const btn = buttons[i]!;
		const actionId = `${zoneId}:${btn.key}`;
		const isCopied = copiedAction === actionId;
		const isHovered = hoveredAction === actionId;
		const text = isCopied ? t("transcript.action.copied") : btn.label;
		const styled = isCopied
			? themeFgRgb(activeTheme, palette.success, text)
			: isHovered
				? themeBgRgb(activeTheme, palette.badgeHoverBg, themeFgRgb(activeTheme, accentFg, text))
				: themeFgRgb(activeTheme, palette.codeActionMutedFg, text);
		const w = visibleWidth(text);
		hits.push({
			id: actionId,
			key: btn.key,
			label: btn.label,
			payload: btn.payload,
			xStart: colCursor,
			xEnd: colCursor + w,
		});
		parts.push(styled);
		colCursor += w;
		if (i < buttons.length - 1) {
			parts.push("  ");
			colCursor += 2;
		}
	}

	return { row: parts.join(""), hits };
}

export function spliceActionRowBeforeTrailingBlank(lines: string[], actionRow: string): void {
	if (lines.length > 0 && stripTerminalSequences(lines[lines.length - 1]!).trim() === "") {
		lines.splice(lines.length - 1, 0, actionRow);
	} else {
		lines.push(actionRow);
	}
}

export function wrapHighlightedCodeLines(
	highlighted: readonly string[],
	codeInnerW: number,
): { ansi: string; width: number; gapBefore?: number }[] {
	const wrappedOut: { ansi: string; width: number; gapBefore?: number }[] = [];
	for (const hlLine of highlighted) {
		const expandedTabs = hlLine.replace(/\t/g, "  ");
		const source = stripTerminalSequences(expandedTabs);
		let offset = 0;
		for (const [index, ansi] of wrapTextWithAnsi(expandedTabs, codeInnerW).entries()) {
			const text = stripTerminalSequences(ansi);
			const start = source.indexOf(text, offset);
			/* Перенос не выводит пробелы на границе строк; сохраняем их для копирования. */
			const gapBefore = index === 0 ? undefined : Math.max(0, start - offset);
			offset = Math.max(offset, start) + text.length;
			wrappedOut.push({ ansi, width: visibleWidth(text), gapBefore });
		}
	}
	return wrappedOut.length > 0 ? wrappedOut : [{ ansi: "", width: 0 }];
}

export function renderCodeCardTokenLines(params: {
	readonly activeTheme: Theme;
	readonly highlightedLines: readonly string[];
	readonly lang: string;
	readonly rawCode: string;
	readonly width: number;
	readonly nextTokenType: string | undefined;
	readonly showFooter: boolean;
	readonly markCodeRows: boolean;
}): string[] {
	const {
		activeTheme,
		highlightedLines,
		lang,
		rawCode,
		width,
		nextTokenType,
		showFooter,
		markCodeRows,
	} = params;
	const palette = getThemeSurfacePalette(activeTheme);
	const cardW = Math.max(12, width);
	const codeInnerW = Math.max(6, cardW - 4);
	const bodyLines = wrapHighlightedCodeLines(highlightedLines, codeInnerW);

	const out = bodyLines.map(({ ansi, width: textWidth, gapBefore }) => {
		const row = paintThemeSurfaceRow(activeTheme, `  ${ansi}`, cardW, palette.codeBodyBg);
		return markCodeRows ? markSelectionCodeRow(row, textWidth, gapBefore) : row;
	});

	if (showFooter && !isShortUntaggedCode(lang, rawCode)) {
		const footer = buildCodeFooterRow({ activeTheme, palette, cardW, lang, state: "rest" });
		out.push(footer.line);
	}
	if (nextTokenType && nextTokenType !== "space") out.push("");
	return out;
}

export function toMarkdownTableToken(token: Record<string, unknown>): MarkdownTableToken {
	return {
		header: Array.isArray(token.header) ? (token.header as MarkdownTableToken["header"]) : [],
		rows: Array.isArray(token.rows) ? (token.rows as MarkdownTableToken["rows"]) : [],
		align: Array.isArray(token.align) ? (token.align as MarkdownTableToken["align"]) : undefined,
	};
}

function buildCodeBlockActionMeta(
	token: Record<string, unknown>,
	lastContentOffset: number,
	cardWidth: number,
): BlockActionMeta {
	const lang = String(token.lang || "").trim();
	const rawCode = String(token.text ?? "");
	const inlineHover = isShortUntaggedCode(lang, rawCode);
	return {
		kind: inlineHover ? "code-inline-hover" : "code-footer",
		lang: inlineHover ? "" : lang,
		raw: rawCode,
		cardWidth,
		startOffset: 0,
		endOffset: lastContentOffset,
		actionOffset: inlineHover ? 0 : lastContentOffset,
		buttons: [{ key: "copy", label: t("transcript.action.copy"), payload: rawCode }],
	};
}

export function classifyBlockActionMeta(
	token: unknown,
	lastContentOffset: number,
	cardWidth: number,
): BlockActionMeta | undefined {
	if (!isObjectRecord(token) || lastContentOffset < 0) return undefined;

	if (token.type === "code" && cardWidth >= 16) {
		return buildCodeBlockActionMeta(token, lastContentOffset, cardWidth);
	}

	if (
		token.type === "table" &&
		Array.isArray(token.header) &&
		Array.isArray(token.rows) &&
		cardWidth >= 24
	) {
		return {
			kind: "table-actions",
			cardWidth,
			startOffset: lastContentOffset,
			endOffset: lastContentOffset,
			actionOffset: lastContentOffset,
			buttons: tableCopyButtons(toMarkdownTableToken(token)),
		};
	}

	if (token.type === "blockquote" && cardWidth >= 16) {
		const strippedMd = stripBlockquoteMarkers(String(token.raw ?? ""));
		if (!strippedMd) return undefined;
		return {
			kind: "blockquote-copy",
			cardWidth,
			startOffset: lastContentOffset,
			endOffset: lastContentOffset,
			actionOffset: lastContentOffset,
			buttons: [{ key: "copy", label: t("transcript.action.copy"), payload: strippedMd }],
		};
	}
	return undefined;
}

function buildZoneButtons(params: {
	readonly meta: BlockActionMeta;
	readonly zoneId: string;
	readonly activeTheme: Theme;
	readonly palette: ReturnType<typeof getThemeSurfacePalette>;
	readonly width: number;
	readonly padX: number;
	readonly hoveredAction: string | null;
	readonly copiedAction: string | null;
}): ActionButtonHit[] {
	const { meta, zoneId, activeTheme, palette, width, padX, hoveredAction, copiedAction } = params;
	if (meta.kind === "code-footer") {
		const actionId = `${zoneId}:copy`;
		const state =
			copiedAction === actionId ? "copied" : hoveredAction === actionId ? "hover" : "rest";
		const footer = buildCodeFooterRow({
			activeTheme,
			palette,
			cardW: meta.cardWidth,
			lang: meta.lang ?? "",
			state,
		});
		return [
			{
				id: actionId,
				key: "copy",
				label: t("transcript.action.copy"),
				payload: meta.raw ?? "",
				xStart: Math.max(padX, padX + footer.btnStartInCard - 1),
				xEnd: Math.min(width - 1, padX + footer.btnEndInCard + 1),
			},
		];
	}

	if (meta.kind === "code-inline-hover") {
		const actionId = `${zoneId}:copy`;
		const pillText = t(copiedAction === actionId ? "transcript.action.copied" : "transcript.action.copy");
		const pillW = visibleWidth(pillText);
		const btnCol = Math.max(padX + 2, padX + meta.cardWidth - pillW - 2);
		return [
			{
				id: actionId,
				key: "copy",
				label: t("transcript.action.copy"),
				payload: meta.raw ?? "",
				xStart: Math.max(padX, btnCol - 1),
				xEnd: Math.min(width - 1, btnCol + pillW + 1),
			},
		];
	}

	return buildInlineActionBarRow({
		activeTheme,
		palette,
		zoneId,
		buttons: meta.buttons,
		padX,
		hoveredAction,
		copiedAction,
	}).hits;
}

function patchSingleActiveZoneRow(params: {
	readonly out: string[];
	readonly zone: ResolvedActionZone;
	readonly activeTheme: Theme;
	readonly palette: ReturnType<typeof getThemeSurfacePalette>;
	readonly width: number;
	readonly padX: number;
	readonly hoveredAction: string | null;
	readonly copiedAction: string | null;
}): void {
	const { out, zone, activeTheme, palette, width, padX, hoveredAction, copiedAction } = params;
	if (zone.actionRow < 0 || zone.actionRow >= out.length) return;
	const zoneActive = zone.buttons.some((b) => b.id === hoveredAction || b.id === copiedAction);
	if (!zoneActive) return;

	const leftMargin = " ".repeat(padX);
	const rightMargin = " ".repeat(padX);

	if (zone.kind === "code-footer") {
		const btn = zone.buttons[0]!;
		const state = copiedAction === btn.id ? "copied" : hoveredAction === btn.id ? "hover" : "rest";
		const footer = buildCodeFooterRow({
			activeTheme,
			palette,
			cardW: zone.cardWidth,
			lang: zone.lang ?? "",
			state,
		});
		const full = leftMargin + footer.line + rightMargin;
		out[zone.actionRow] = full + " ".repeat(Math.max(0, width - visibleWidth(full)));
		return;
	}

	if (zone.kind === "code-inline-hover") {
		const btn = zone.buttons[0]!;
		const isCopied = copiedAction === btn.id;
		const accentFg = palette.isLight ? palette.accent : palette.accentBright;
		const pillText = ` ${t(isCopied ? "transcript.action.copied" : "transcript.action.copy")} `;
		const styledPill = isCopied
			? themeBgRgb(activeTheme, palette.codeBodyBg, themeFgRgb(activeTheme, palette.success, pillText))
			: themeBgRgb(activeTheme, palette.codeHeaderActiveBg, themeFgRgb(activeTheme, accentFg, pillText));
		const pillW = visibleWidth(pillText);
		const targetCol = Math.max(padX + 2, padX + zone.cardWidth - pillW - 2);
		const baseRow = out[zone.actionRow] ?? "";
		const leftSlice = sliceByColumn(baseRow, 0, targetCol, true);
		const padBefore = " ".repeat(Math.max(0, targetCol - visibleWidth(leftSlice)));
		const trailing = paintThemeSurfaceRow(activeTheme, "  ", 2, palette.codeBodyBg);
		const patched = `${leftSlice}${padBefore}${styledPill}${trailing}${rightMargin}`;
		out[zone.actionRow] = patched + " ".repeat(Math.max(0, width - visibleWidth(patched)));
		return;
	}

	const specs: ActionButtonSpec[] = zone.buttons.map((b) => ({
		key: b.key,
		label: b.label,
		payload: b.payload,
	}));
	const built = buildInlineActionBarRow({
		activeTheme,
		palette,
		zoneId: zone.id,
		buttons: specs,
		padX,
		hoveredAction,
		copiedAction,
	});
	const full = leftMargin + built.row + rightMargin;
	out[zone.actionRow] = full + " ".repeat(Math.max(0, width - visibleWidth(full)));
}

function markFullscreenActionRows(
	lines: string[],
	zones: readonly ResolvedActionZone[],
	isFullscreen: boolean,
): string[] {
	if (!isFullscreen) return lines;
	for (const zone of zones) {
		const line = lines[zone.actionRow];
		if (line !== undefined && zone.kind !== "code-inline-hover") {
			lines[zone.actionRow] = markSelectionChrome(line);
		}
	}
	return lines;
}

export function materializeMarkdownRenderZones(params: {
	readonly baseLines: string[];
	readonly blockSnapshots: readonly CachedBlockSnapshot[];
	readonly activeTheme: Theme;
	readonly width: number;
	readonly padX: number;
	readonly hoveredAction: string | null;
	readonly copiedAction: string | null;
	readonly isFullscreen: boolean;
}): {
	readonly zones: ResolvedActionZone[];
	readonly linkHits: ResolvedLinkHit[];
	readonly outLines: string[];
} {
	const {
		baseLines,
		blockSnapshots,
		activeTheme,
		width,
		padX,
		hoveredAction,
		copiedAction,
		isFullscreen,
	} = params;
	const palette = getThemeSurfacePalette(activeTheme);
	const zones: ResolvedActionZone[] = [];
	const linkHits: ResolvedLinkHit[] = [];

	for (const snap of blockSnapshots) {
		if (snap.linkHits) {
			for (const lh of snap.linkHits) {
				linkHits.push({
					y: snap.rowCursor + lh.rowOffset,
					xStart: lh.xStart,
					xEnd: lh.xEnd,
					fromOsc8: lh.fromOsc8,
					target: lh.target,
				});
			}
		}
		if (snap.meta) {
			const zoneId = `${snap.meta.kind}-${snap.tokenIndex}`;
			zones.push({
				id: zoneId,
				kind: snap.meta.kind,
				lang: snap.meta.lang,
				cardWidth: snap.meta.cardWidth,
				startRow: snap.rowCursor + snap.meta.startOffset,
				endRow: snap.rowCursor + snap.meta.endOffset,
				actionRow: snap.rowCursor + snap.meta.actionOffset,
				buttons: buildZoneButtons({
					meta: snap.meta,
					zoneId,
					activeTheme,
					palette,
					width,
					padX,
					hoveredAction,
					copiedAction,
				}),
			});
		}
	}

	if (!hoveredAction && !copiedAction) {
		if (!isFullscreen || zones.every((z) => z.kind === "code-inline-hover")) {
			return { zones, linkHits, outLines: baseLines };
		}
		return { zones, linkHits, outLines: markFullscreenActionRows([...baseLines], zones, true) };
	}

	const out = [...baseLines];
	for (const zone of zones) {
		patchSingleActiveZoneRow({
			out,
			zone,
			activeTheme,
			palette,
			width,
			padX,
			hoveredAction,
			copiedAction,
		});
	}
	return { zones, linkHits, outLines: markFullscreenActionRows(out, zones, isFullscreen) };
}

function findHoveredActionId(
	zones: readonly ResolvedActionZone[],
	x: number,
	y: number,
): string | null {
	for (const z of zones) {
		if (z.kind === "code-inline-hover") {
			if (y >= z.startRow && y <= z.endRow) return z.buttons[0]?.id ?? null;
			continue;
		}
		if (y === z.actionRow) {
			const btn = z.buttons.find((b) => x >= b.xStart && x <= b.xEnd);
			if (btn) return btn.id;
		}
	}
	return null;
}

function findClickedActionButton(
	zones: readonly ResolvedActionZone[],
	x: number,
	y: number,
	hoveredAction: string | null,
	copiedAction: string | null,
): ActionButtonHit | undefined {
	for (const z of zones) {
		if (y !== z.actionRow) continue;
		const btn = z.buttons.find((b) => x >= b.xStart && x <= b.xEnd);
		if (!btn) continue;
		if (z.kind === "code-inline-hover" && hoveredAction !== btn.id && copiedAction !== btn.id) {
			continue;
		}
		return btn;
	}
	return undefined;
}

function isModifiedPointerEvent(event: TuiMouseEvent): boolean {
	return Boolean(
		event.alt ||
			event.ctrl ||
			Reflect.get(event, "super") === true ||
			Reflect.get(event, "meta") === true,
	);
}

export type MarkdownMouseOutcome =
	| { readonly kind: "none" }
	| { readonly kind: "hover"; readonly nextAction: string | null }
	| { readonly kind: "capture-press" }
	| { readonly kind: "copy"; readonly button: ActionButtonHit }
	| { readonly kind: "open-link"; readonly target: InspectableLinkTarget }
	| {
			readonly kind: "toggle-link-popup";
			readonly target: InspectableLinkTarget;
			readonly screenX: number;
			readonly screenY: number;
	  };

export function resolveMarkdownMouseOutcome(params: {
	readonly event: TuiMouseEvent;
	readonly zones: readonly ResolvedActionZone[];
	readonly linkHits: readonly ResolvedLinkHit[];
	readonly hoveredAction: string | null;
	readonly copiedAction: string | null;
}): MarkdownMouseOutcome {
	const { event, zones, linkHits, hoveredAction, copiedAction } = params;
	if (event.type === "move") {
		return { kind: "hover", nextAction: findHoveredActionId(zones, event.x, event.y) };
	}
	if (event.button !== "left") return { kind: "none" };

	const matchedButton = findClickedActionButton(zones, event.x, event.y, hoveredAction, copiedAction);
	const matchedLink = linkHits.find(
		(lh) => event.y === lh.y && event.x >= lh.xStart && event.x < lh.xEnd,
	);

	if (event.type === "press") {
		return matchedButton || matchedLink ? { kind: "capture-press" } : { kind: "none" };
	}
	if (event.type === "click") {
		if (matchedButton) return { kind: "copy", button: matchedButton };
		if (!matchedLink) return { kind: "none" };
		return isModifiedPointerEvent(event)
			? { kind: "open-link", target: matchedLink.target }
			: {
					kind: "toggle-link-popup",
					target: matchedLink.target,
					screenX: event.screenX,
					screenY: event.screenY,
				};
	}
	return { kind: "none" };
}
