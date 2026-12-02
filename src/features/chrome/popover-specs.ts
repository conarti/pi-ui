import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { getSupportedThinkingLevels, type Api, type Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, type TUI } from "@earendil-works/pi-tui";
import {
	blueBgRgb,
	themeFgRgb,
	type ThemeSurfacePalette,
} from "../../shared/ansi.ts";
import { t } from "../../shared/i18n.ts";
import type { SingleLineInput } from "../../shared/modal-card.ts";
import { getSessionWorkflow, MODE_META, type SessionMode } from "../../shared/session-workflow.ts";
import { setSessionMode } from "../plan-approval/index.ts";

export type ComposerPopoverKind = "model" | "thinking" | "mode";

export const COMPOSER_POPOVER_ORDER: readonly ComposerPopoverKind[] = [
	"model",
	"thinking",
	"mode",
];

export const POPOVER_MODE_ORDER: readonly SessionMode[] = ["always-approve", "auto", "plan"];
export const MAX_MODEL_ROWS = 8;

const STANDARD_THINKING_LEVELS: readonly ThinkingLevel[] = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
];

export interface PopoverSelectionSnapshot {
	readonly selectedIdx: number;
	readonly scrollOffset: number;
}

export interface PopoverInitialSelectionParams {
	readonly pi: ExtensionAPI;
	readonly ctx: ExtensionContext;
	readonly searchQuery: string;
}

export interface PopoverDimensionParams {
	readonly ctx: ExtensionContext;
	readonly searchQuery: string;
	readonly termCols: number;
	readonly outerPad: number;
}

export interface PopoverDimensions {
	readonly width: number;
	readonly bodyHeight: number;
}

export interface PopoverBodyRenderParams {
	readonly pi: ExtensionAPI;
	readonly ctx: ExtensionContext;
	readonly theme: Theme;
	readonly palette: ThemeSurfacePalette;
	readonly innerWidth: number;
	readonly focused: boolean;
	readonly searchInput: SingleLineInput;
	readonly selectedIdx: number;
	readonly scrollOffset: number;
	readonly hoveredIdx: number | null;
}

export interface PopoverBodyRenderResult {
	readonly lines: string[];
	readonly rowToItemIdx: Map<number, number>;
	readonly selectedIdx: number;
	readonly scrollOffset: number;
}

export interface PopoverSelectionApplyParams {
	readonly pi: ExtensionAPI;
	readonly ctx: ExtensionContext;
	readonly tui: TUI;
	readonly searchQuery: string;
	readonly index: number;
	readonly close: () => void;
}

interface PopoverKindSpec {
	readonly getTitle: () => string;
	readonly getItemCount: (ctx: ExtensionContext, searchQuery: string) => number;
	readonly resolveInitialSelection: (
		params: PopoverInitialSelectionParams,
	) => PopoverSelectionSnapshot;
	readonly computeDimensions: (params: PopoverDimensionParams) => PopoverDimensions;
	readonly renderBody: (params: PopoverBodyRenderParams) => PopoverBodyRenderResult;
	readonly applySelection: (params: PopoverSelectionApplyParams) => void;
}

export function fuzzyMatchModel(query: string, model: Model<Api>): boolean {
	const q = query.trim().toLowerCase();
	if (!q) return true;
	const haystack = `${model.name ?? ""} ${model.id} ${model.provider}`.toLowerCase();
	if (haystack.includes(q)) return true;
	let qi = 0;
	for (let i = 0; i < haystack.length && qi < q.length; i += 1) {
		if (haystack[i] === q[qi]) qi += 1;
	}
	return qi === q.length;
}

export function listAvailableModels(ctx: ExtensionContext): Model<Api>[] {
	const avail = ctx.modelRegistry.getAvailable?.() ?? [];
	if (avail.length > 0) return [...avail];
	const all = ctx.modelRegistry.getAll?.() ?? [];
	if (all.length > 0) return [...all];
	return ctx.model ? [ctx.model] : [];
}

function filterAvailableModels(ctx: ExtensionContext, query: string): Model<Api>[] {
	return listAvailableModels(ctx).filter((model) => fuzzyMatchModel(query, model));
}

export function listAvailableThinkingLevels(ctx: ExtensionContext): ThinkingLevel[] {
	if (!ctx.model) {
		return [...STANDARD_THINKING_LEVELS];
	}
	const supported = getSupportedThinkingLevels(ctx.model);
	return supported.length > 0 ? (supported as ThinkingLevel[]) : ["off"];
}

function applyRowHighlight(
	theme: Theme,
	palette: ThemeSurfacePalette,
	row: string,
	isSelected: boolean,
	isHovered: boolean,
): string {
	if (isSelected) return blueBgRgb(theme, palette.selectedRowBg, row);
	if (isHovered) return blueBgRgb(theme, palette.hoveredRowBg, row);
	return row;
}

function clampModelViewport(
	selectedIdx: number,
	scrollOffset: number,
	totalCount: number,
): PopoverSelectionSnapshot {
	const nextSelected = Math.max(0, Math.min(totalCount - 1, selectedIdx));
	let nextScroll = scrollOffset;
	if (nextSelected < nextScroll) {
		nextScroll = nextSelected;
	}
	if (nextSelected >= nextScroll + MAX_MODEL_ROWS) {
		nextScroll = nextSelected - MAX_MODEL_ROWS + 1;
	}
	const maxScroll = Math.max(0, totalCount - MAX_MODEL_ROWS);
	return {
		selectedIdx: nextSelected,
		scrollOffset: Math.max(0, Math.min(nextScroll, maxScroll)),
	};
}

interface ModelRowFormatParams {
	readonly model: Model<Api>;
	readonly activeModel: Model<Api> | undefined;
	readonly theme: Theme;
	readonly palette: ThemeSurfacePalette;
	readonly innerWidth: number;
	readonly isSelected: boolean;
	readonly isHovered: boolean;
}

function formatModelRow(params: ModelRowFormatParams): string {
	const { model, activeModel, theme, palette, innerWidth, isSelected, isHovered } = params;
	const isActive = Boolean(
		activeModel && model.id === activeModel.id && model.provider === activeModel.provider,
	);
	const mark = isActive ? themeFgRgb(theme, palette.success, "✓ ") : "  ";
	const prov = theme.fg("dim", ` ${model.provider}`);
	const nameAvail = Math.max(4, innerWidth - 2 - visibleWidth(prov));
	const nameLabel = truncateToWidth(model.name || model.id, nameAvail, "…");
	const styledName = isSelected
		? themeFgRgb(theme, palette.accentBright, theme.bold(nameLabel))
		: theme.fg("text", nameLabel);
	const gap = " ".repeat(
		Math.max(0, innerWidth - 2 - visibleWidth(nameLabel) - visibleWidth(prov)),
	);
	return applyRowHighlight(theme, palette, `${mark}${styledName}${gap}${prov}`, isSelected, isHovered);
}

function renderModelPopoverBody(params: PopoverBodyRenderParams): PopoverBodyRenderResult {
	const { ctx, theme, palette, innerWidth, focused, searchInput, hoveredIdx } = params;
	const lines: string[] = [];
	const rowToItemIdx = new Map<number, number>();
	const searchIcon = themeFgRgb(theme, palette.accent, "⌕ ");
	const renderedSearch = searchInput.render({
		theme,
		focused,
		maxWidth: Math.max(6, innerWidth - 2),
		placeholder: t("composer.popover.modelSearch"),
	});
	lines.push(`${searchIcon}${renderedSearch}`);
	lines.push(theme.fg("borderMuted", "─".repeat(innerWidth)));

	const models = filterAvailableModels(ctx, searchInput.getValue());
	if (models.length === 0) {
		lines.push(theme.fg("muted", t("composer.popover.modelEmpty")));
		return {
			lines,
			rowToItemIdx,
			selectedIdx: params.selectedIdx,
			scrollOffset: params.scrollOffset,
		};
	}

	const viewport = clampModelViewport(params.selectedIdx, params.scrollOffset, models.length);
	const visible = models.slice(viewport.scrollOffset, viewport.scrollOffset + MAX_MODEL_ROWS);
	for (let i = 0; i < visible.length; i += 1) {
		const absIdx = viewport.scrollOffset + i;
		const row = formatModelRow({
			model: visible[i]!,
			activeModel: ctx.model,
			theme,
			palette,
			innerWidth,
			isSelected: absIdx === viewport.selectedIdx,
			isHovered: absIdx === hoveredIdx,
		});
		rowToItemIdx.set(1 + lines.length, absIdx);
		lines.push(row);
	}

	return {
		lines,
		rowToItemIdx,
		selectedIdx: viewport.selectedIdx,
		scrollOffset: viewport.scrollOffset,
	};
}

function formatOptionMark(theme: Theme, palette: ThemeSurfacePalette, active: boolean): string {
	return active ? themeFgRgb(theme, palette.success, "✓ ") : "  ";
}

function formatPaddedOptionRow(params: {
	readonly theme: Theme;
	readonly palette: ThemeSurfacePalette;
	readonly active: boolean;
	readonly body: string;
	readonly innerWidth: number;
	readonly isSelected: boolean;
	readonly isHovered: boolean;
}): string {
	const content = `${formatOptionMark(params.theme, params.palette, params.active)}${params.body}`;
	const pad = " ".repeat(Math.max(0, params.innerWidth - visibleWidth(content)));
	return applyRowHighlight(
		params.theme,
		params.palette,
		`${content}${pad}`,
		params.isSelected,
		params.isHovered,
	);
}

function renderThinkingPopoverBody(params: PopoverBodyRenderParams): PopoverBodyRenderResult {
	const { pi, ctx, theme, palette, innerWidth, hoveredIdx } = params;
	const lines: string[] = [];
	const rowToItemIdx = new Map<number, number>();
	const levels = listAvailableThinkingLevels(ctx);
	const current = pi.getThinkingLevel();
	const selectedIdx = Math.max(0, Math.min(levels.length - 1, params.selectedIdx));
	if (ctx.model?.reasoning === false) {
		lines.push(theme.fg("muted", t("composer.popover.thinkingUnsupported")));
	}
	for (let i = 0; i < levels.length; i += 1) {
		const level = levels[i]!;
		const isSelected = i === selectedIdx;
		const label = isSelected
			? themeFgRgb(theme, palette.accentBright, theme.bold(level))
			: theme.fg("text", level);
		const row = formatPaddedOptionRow({
			theme,
			palette,
			active: level === current,
			body: label,
			innerWidth,
			isSelected,
			isHovered: i === hoveredIdx,
		});
		rowToItemIdx.set(1 + lines.length, i);
		lines.push(row);
	}
	return { lines, rowToItemIdx, selectedIdx, scrollOffset: 0 };
}

function renderModePopoverBody(params: PopoverBodyRenderParams): PopoverBodyRenderResult {
	const { theme, palette, innerWidth, hoveredIdx } = params;
	const lines: string[] = [];
	const rowToItemIdx = new Map<number, number>();
	const current = getSessionWorkflow().mode;
	const selectedIdx = Math.max(0, Math.min(POPOVER_MODE_ORDER.length - 1, params.selectedIdx));
	for (let i = 0; i < POPOVER_MODE_ORDER.length; i += 1) {
		const mode = POPOVER_MODE_ORDER[i]!;
		const meta = MODE_META[mode];
		const isSelected = i === selectedIdx;
		const labelText = meta.label;
		const styledLabel = isSelected
			? themeFgRgb(theme, palette.accentBright, theme.bold(labelText))
			: themeFgRgb(theme, meta.rgb, labelText);
		const descAvail = Math.max(0, innerWidth - 4 - visibleWidth(labelText));
		const desc =
			descAvail >= 8 ? `  ${theme.fg("dim", truncateToWidth(meta.desc, descAvail, "…"))}` : "";
		const row = formatPaddedOptionRow({
			theme,
			palette,
			active: mode === current,
			body: `${styledLabel}${desc}`,
			innerWidth,
			isSelected,
			isHovered: i === hoveredIdx,
		});
		rowToItemIdx.set(1 + lines.length, i);
		lines.push(row);
	}
	return { lines, rowToItemIdx, selectedIdx, scrollOffset: 0 };
}

const POPOVER_SPECS: Record<ComposerPopoverKind, PopoverKindSpec> = {
	model: {
		getTitle: () => t("composer.popover.modelTitle"),
		getItemCount: (ctx, searchQuery) => filterAvailableModels(ctx, searchQuery).length,
		resolveInitialSelection: ({ ctx, searchQuery }) => {
			const models = filterAvailableModels(ctx, searchQuery);
			const activeIdx = models.findIndex(
				(model) =>
					ctx.model && model.id === ctx.model.id && model.provider === ctx.model.provider,
			);
			const selectedIdx = activeIdx >= 0 ? activeIdx : 0;
			const scrollOffset = selectedIdx >= MAX_MODEL_ROWS ? selectedIdx - MAX_MODEL_ROWS + 1 : 0;
			return { selectedIdx, scrollOffset };
		},
		computeDimensions: ({ ctx, searchQuery, termCols, outerPad }) => {
			const width = Math.max(30, Math.min(60, termCols - outerPad * 2 - 2));
			const count = Math.max(1, Math.min(MAX_MODEL_ROWS, filterAvailableModels(ctx, searchQuery).length));
			/* Поле поиска + разделитель + строки моделей + подсказка */
			return { width, bodyHeight: 2 + count + 1 };
		},
		renderBody: renderModelPopoverBody,
		applySelection: ({ pi, ctx, tui, searchQuery, index, close }) => {
			const picked = filterAvailableModels(ctx, searchQuery)[index];
			if (!picked) return;
			close();
			void pi
				.setModel(picked)
				.then(() => tui.requestRender())
				.catch((err: unknown) => {
					ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
				});
		},
	},
	thinking: {
		getTitle: () => t("composer.popover.thinkingTitle"),
		getItemCount: (ctx) => listAvailableThinkingLevels(ctx).length,
		resolveInitialSelection: ({ pi, ctx }) => {
			const levels = listAvailableThinkingLevels(ctx);
			const activeIdx = levels.indexOf(pi.getThinkingLevel());
			return { selectedIdx: activeIdx >= 0 ? activeIdx : 0, scrollOffset: 0 };
		},
		computeDimensions: ({ ctx, termCols, outerPad }) => {
			const width = Math.max(28, Math.min(38, termCols - outerPad * 2 - 2));
			const levels = listAvailableThinkingLevels(ctx);
			return {
				width,
				bodyHeight: levels.length + (ctx.model?.reasoning === false ? 1 : 0) + 1,
			};
		},
		renderBody: renderThinkingPopoverBody,
		applySelection: ({ pi, ctx, index, close }) => {
			const picked = listAvailableThinkingLevels(ctx)[index];
			if (!picked) return;
			pi.setThinkingLevel(picked);
			close();
		},
	},
	mode: {
		getTitle: () => t("composer.popover.modeTitle"),
		getItemCount: () => POPOVER_MODE_ORDER.length,
		resolveInitialSelection: () => {
			const activeIdx = POPOVER_MODE_ORDER.indexOf(getSessionWorkflow().mode);
			return { selectedIdx: activeIdx >= 0 ? activeIdx : 0, scrollOffset: 0 };
		},
		computeDimensions: ({ termCols, outerPad }) => ({
			width: Math.max(34, Math.min(58, termCols - outerPad * 2 - 2)),
			bodyHeight: POPOVER_MODE_ORDER.length + 1,
		}),
		renderBody: renderModePopoverBody,
		applySelection: ({ pi, ctx, index, close }) => {
			const picked = POPOVER_MODE_ORDER[index];
			if (!picked) return;
			setSessionMode(pi, ctx, picked);
			close();
		},
	},
};

type PopoverSpecEntry = (typeof POPOVER_SPECS)[ComposerPopoverKind];

function bindSpec<TParams, TResult>(
	pick: (spec: PopoverSpecEntry) => (params: TParams) => TResult,
): (kind: ComposerPopoverKind, params: TParams) => TResult {
	return (kind, params) => pick(POPOVER_SPECS[kind])(params);
}

export const getPopoverTitleForKind = (kind: ComposerPopoverKind): string =>
	POPOVER_SPECS[kind].getTitle();

export const getPopoverItemCountForKind = (
	kind: ComposerPopoverKind,
	ctx: ExtensionContext,
	searchQuery: string,
): number => POPOVER_SPECS[kind].getItemCount(ctx, searchQuery);

export const resolveInitialSelectedIndexForKind = bindSpec((s) => s.resolveInitialSelection);
export const computePopoverDimensionsForKind = bindSpec((s) => s.computeDimensions);
export const renderPopoverBodyForKind = bindSpec((s) => s.renderBody);
export const applyPopoverSelectionForKind = bindSpec((s) => s.applySelection);
