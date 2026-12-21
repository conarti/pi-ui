import {
	VERSION,
	type ExtensionAPI,
	type ExtensionContext,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import {
	isKeyRelease,
	matchesKey,
	truncateToWidth,
	visibleWidth,
	type Component,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import {
	fgRgb,
	formatCompactTokens,
	getThemeSurfacePalette,
	themeFgRgb,
	type RgbTuple,
	type ThemeSurfacePalette,
} from "../../shared/ansi.ts";
import {
	buildContextWindowSnapshot,
	type ContextWindowSnapshot,
} from "../../shared/context-window.ts";
import { copyToClipboard } from "../../shared/host-os-adapters.ts";
import { t } from "../../shared/i18n.ts";
import {
	createModalCard,
	openModalCard,
	type ModalActionPill,
	type ModalCardTabSpec,
} from "../../shared/modal-card.ts";
import {
	readSessionBranchSnapshot,
	readSessionEntriesSnapshot,
} from "../../shared/turn-session.ts";
import {
	aggregateSessionTelemetry,
	formatIntegerCount,
	formatMetricsDuration,
	type SessionTelemetrySummary,
} from "./telemetry.ts";
import {
	buildSessionUsageMarkdownTable,
	buildSessionUsageTables,
	USAGE_MISSING_CELL,
	type UsageColumnId,
	type UsageTable,
} from "./usage-table.ts";

export type ContextInspectorTab = "context" | "usage" | "session";

const TABS: ReadonlyArray<{
	readonly id: ContextInspectorTab;
	readonly labelKey: "context.tab.context" | "context.tab.usage" | "context.tab.session";
}> = [
	{ id: "context", labelKey: "context.tab.context" },
	{ id: "usage", labelKey: "context.tab.usage" },
	{ id: "session", labelKey: "context.tab.session" },
];

function padRight(text: string, width: number): string {
	const w = visibleWidth(text);
	if (w >= width) return truncateToWidth(text, width, "…");
	return text + " ".repeat(width - w);
}

function padLeft(text: string, width: number): string {
	const w = visibleWidth(text);
	if (w >= width) return truncateToWidth(text, width, "…");
	return " ".repeat(width - w) + text;
}

function columnWidth(floor: number, cells: readonly string[]): number {
	let width = floor;
	for (const cell of cells) {
		const cellWidth = visibleWidth(cell);
		if (cellWidth > width) width = cellWidth;
	}
	return width;
}

function renderDiamondGridRows(
	data: ContextWindowSnapshot,
	innerWidth: number,
	theme: Theme,
	pal: ThemeSurfacePalette,
): string[] {
	/* Сетка 20x5 (100 ячеек ◆/◇ = 1% на ячейку) при стандартной ширине карточки */
	const cols = innerWidth >= 39 ? 20 : Math.max(10, Math.floor((innerWidth + 1) / 2));
	const rows = 5;
	const totalCells = cols * rows;
	const win = Math.max(1, data.contextWindow);
	const sysCells = Math.round((data.systemTokens / win) * totalCells);
	const msgCells = Math.round((data.messageTokens / win) * totalCells);
	const overheadCells = Math.round((data.reasoningAndOverheadTokens / win) * totalCells);
	const usedTotal = Math.min(
		totalCells,
		Math.max(data.totalTokens > 0 ? 1 : 0, sysCells + msgCells + overheadCells),
	);

	const out: string[] = [];
	for (let r = 0; r < rows; r += 1) {
		const rowDiamonds: string[] = [];
		for (let c = 0; c < cols; c += 1) {
			const idx = r * cols + c;
			if (idx < sysCells) {
				rowDiamonds.push(themeFgRgb(theme, pal.accent, "◆"));
			} else if (idx < sysCells + msgCells) {
				rowDiamonds.push(themeFgRgb(theme, pal.accentBright, "◆"));
			} else if (idx < usedTotal) {
				rowDiamonds.push(themeFgRgb(theme, pal.info, "◆"));
			} else {
				rowDiamonds.push(themeFgRgb(theme, pal.freeBar, "◇"));
			}
		}
		out.push(rowDiamonds.join(" "));
	}
	return out;
}

interface InspectorPaint {
	readonly pal: ThemeSurfacePalette;
	readonly dim: (s: string) => string;
	readonly bright: (s: string) => string;
	readonly val: (s: string) => string;
	readonly accent: (s: string) => string;
}

function createInspectorPaint(theme: Theme): InspectorPaint {
	const pal = getThemeSurfacePalette(theme);
	return {
		pal,
		dim: (s: string) => themeFgRgb(theme, pal.codeMetaFg, s),
		bright: (s: string) => theme.bold(theme.fg("text", s)),
		val: (s: string) => theme.fg("text", s),
		accent: (s: string) => themeFgRgb(theme, pal.accentBright, s),
	};
}

function buildContextUsageLines(
	data: ContextWindowSnapshot,
	innerWidth: number,
	theme: Theme,
): string[] {
	const { pal, dim, bright, val } = createInspectorPaint(theme);
	const win = Math.max(1, data.contextWindow);

	const tokensLine =
		data.rawContextWindow > data.contextWindow
			? t("context.tokensLineEffective", {
					used: formatCompactTokens(data.totalTokens),
					window: formatCompactTokens(data.contextWindow),
					percent: data.percent.toFixed(1),
					rawWindow: formatCompactTokens(data.rawContextWindow),
				})
			: t("context.tokensLine", {
					used: formatCompactTokens(data.totalTokens),
					window: formatCompactTokens(data.contextWindow),
					percent: data.percent.toFixed(1),
				});

	const lines: string[] = [
		`${bright(data.modelLabel)}  ${dim("·")}  ${val(tokensLine)}`,
		"",
		...renderDiamondGridRows(data, innerWidth, theme, pal),
		"",
	];

	const labelCol = Math.max(16, Math.min(24, innerWidth - 22));
	const pct = (tokens: number) => `(${((tokens / win) * 100).toFixed(1)}%)`;
	const categoryRow = (dotRgb: RgbTuple | null, label: string, tokens: number): string => {
		const dot = dotRgb ? themeFgRgb(theme, dotRgb, "◆") : themeFgRgb(theme, pal.freeBar, "◇");
		const tokStr = t("context.tokensValue", { count: formatCompactTokens(tokens) });
		return `${dot} ${padRight(val(label), labelCol)}${dim(padLeft(tokStr, 13))}  ${dim(padLeft(pct(tokens), 7))}`;
	};

	lines.push(categoryRow(pal.accent, t("context.row.system"), data.systemTokens));
	lines.push(categoryRow(pal.accentBright, t("context.row.chat"), data.messageTokens));
	lines.push(categoryRow(pal.info, t("context.row.tools"), data.reasoningAndOverheadTokens));
	lines.push(categoryRow(null, t("context.row.free"), data.freeTokens));
	lines.push("");
	lines.push(dim(t("context.alreadyCounted")));
	lines.push(
		`${themeFgRgb(theme, pal.codeMetaFg, "◈")} ${padRight(val(t("context.row.toolDefs")), labelCol)}${dim(t("context.toolsCount", { count: data.toolCount }))}`,
	);
	lines.push(
		`${themeFgRgb(theme, pal.codeMetaFg, "◈")} ${padRight(val(t("context.row.skills")), labelCol)}${dim(t("context.skillsCount", { count: data.skillCount }))}`,
	);

	return lines;
}

function appendTitledTableSection(opts: {
	lines: string[];
	title: string;
	headerRow: string;
	bodyRows: readonly string[];
	paint: InspectorPaint;
}): void {
	if (opts.bodyRows.length === 0) return;
	opts.lines.push("", opts.paint.bright(opts.title), opts.paint.dim(opts.headerRow), ...opts.bodyRows);
}

export interface UsageModalPaint {
	readonly dim: (text: string) => string;
	readonly val: (text: string) => string;
	readonly accent: (text: string) => string;
}

type UsageCellTone = "value" | "dim" | "accent";
type UsageColumnAlign = "left" | "right";
type ModalColumnWidth =
	| { readonly kind: "flex"; readonly min: number; readonly max: number }
	| { readonly kind: "grow"; readonly floor: number };

interface ModalColumnLayout {
	readonly headerKey: Parameters<typeof t>[0];
	readonly compactHeaderKey?: Parameters<typeof t>[0];
	readonly align: UsageColumnAlign;
	readonly tone: UsageCellTone;
	readonly width: ModalColumnWidth;
	readonly formatCell?: (cell: string, compact: boolean) => string;
}

function formatModalRateCell(cell: string, compact: boolean): string {
	if (cell === USAGE_MISSING_CELL) return cell;
	return compact ? cell : t("context.usage.modalRate", { rate: cell });
}

function createRateColumnLayout(opts: {
	headerKey: Parameters<typeof t>[0];
	compactHeaderKey: Parameters<typeof t>[0];
	floor: number;
}): ModalColumnLayout {
	return {
		headerKey: opts.headerKey,
		compactHeaderKey: opts.compactHeaderKey,
		align: "right",
		tone: "accent",
		width: { kind: "grow", floor: opts.floor },
		formatCell: formatModalRateCell,
	};
}

/* Exhaustive modal layout per semantic column; flex columns take remaining space after measured grow columns and gaps. */
const MODAL_COLUMN_LAYOUTS: Record<UsageColumnId, ModalColumnLayout | null> = {
	modelGroup: {
		headerKey: "context.usage.byModel",
		align: "left",
		tone: "value",
		width: { kind: "flex", min: 14, max: 28 },
	},
	calls: {
		headerKey: "context.usage.column.calls",
		compactHeaderKey: "context.usage.column.callsCompact",
		align: "right",
		tone: "value",
		width: { kind: "grow", floor: 5 },
	},
	ttft: {
		headerKey: "context.usage.column.ttft",
		align: "right",
		tone: "dim",
		width: { kind: "grow", floor: 7 },
	},
	rate: createRateColumnLayout({
		headerKey: "context.usage.column.stepRate",
		compactHeaderKey: "context.usage.column.stepRateCompact",
		floor: 9,
	}),
	decodeRate: createRateColumnLayout({
		headerKey: "context.usage.column.decodeRate",
		compactHeaderKey: "context.usage.column.decodeRateCompact",
		floor: 10,
	}),
	apiTime: {
		headerKey: "context.usage.column.api",
		align: "right",
		tone: "dim",
		width: { kind: "grow", floor: 7 },
	},
	turn: {
		headerKey: "context.usage.column.turn",
		align: "left",
		tone: "dim",
		width: { kind: "grow", floor: 5 },
	},
	model: {
		headerKey: "context.usage.column.model",
		align: "left",
		tone: "value",
		width: { kind: "flex", min: 12, max: 24 },
	},
	duration: {
		headerKey: "context.usage.column.duration",
		align: "right",
		tone: "dim",
		width: { kind: "grow", floor: 7 },
	},
	output: null,
};

interface ModalColumnSlot {
	readonly index: number;
	readonly layout: ModalColumnLayout;
}

interface ModalSectionDensity {
	readonly gap: string;
	readonly useFloor: boolean;
	readonly compactCells: boolean;
	readonly compactHeaders: boolean;
	readonly minFlex?: number;
}

const MODAL_SECTION_DENSITIES: readonly ModalSectionDensity[] = [
	{ gap: "  ", useFloor: true, compactCells: false, compactHeaders: false },
	{ gap: "  ", useFloor: false, compactCells: false, compactHeaders: false, minFlex: 8 },
	{ gap: " ", useFloor: false, compactCells: false, compactHeaders: false, minFlex: 3 },
	{ gap: " ", useFloor: false, compactCells: true, compactHeaders: false, minFlex: 2 },
	{ gap: " ", useFloor: false, compactCells: true, compactHeaders: true, minFlex: 1 },
];

function resolveModalColumns(table: UsageTable): ModalColumnSlot[] {
	const slots: ModalColumnSlot[] = [];
	for (let index = 0; index < table.columns.length; index += 1) {
		const layout = MODAL_COLUMN_LAYOUTS[table.columns[index]!];
		if (layout !== null) slots.push({ index, layout });
	}
	return slots;
}

function modalHeaderText(layout: ModalColumnLayout, compactHeaders: boolean): string {
	return t(compactHeaders && layout.compactHeaderKey ? layout.compactHeaderKey : layout.headerKey);
}

function modalCellText(cell: string, layout: ModalColumnLayout, compactCells: boolean): string {
	return layout.formatCell ? layout.formatCell(cell, compactCells) : cell;
}

interface ResolvedModalPlan {
	readonly density: ModalSectionDensity;
	readonly headers: readonly string[];
	readonly formattedRows: readonly (readonly string[])[];
	readonly widths: readonly number[];
}

function tryBuildModalPlan(
	table: UsageTable,
	slots: readonly ModalColumnSlot[],
	innerWidth: number,
	density: ModalSectionDensity,
	allowOverflow: boolean,
): ResolvedModalPlan | undefined {
	const headers = slots.map(({ layout }) => modalHeaderText(layout, density.compactHeaders));
	const formattedRows = table.rows.map((row) =>
		slots.map(({ index, layout }) => modalCellText(row[index]!, layout, density.compactCells)),
	);

	let growSum = 0;
	let flexMinSum = 0;
	let flexCount = 0;
	const preliminary = slots.map(({ layout }, slotIdx) => {
		if (layout.width.kind === "flex") {
			flexCount += 1;
			flexMinSum += density.minFlex ?? layout.width.min;
			return 0;
		}
		const cells = [headers[slotIdx]!, ...formattedRows.map((r) => r[slotIdx]!)];
		const w = columnWidth(density.useFloor ? layout.width.floor : 0, cells);
		growSum += w;
		return w;
	});

	const gapSum = Math.max(0, slots.length - 1) * density.gap.length;
	const remaining = innerWidth - growSum - gapSum;
	if (!allowOverflow && remaining < flexMinSum) {
		return undefined;
	}

	const perFlex = flexCount > 0 ? Math.floor(remaining / flexCount) : 0;
	const widths = slots.map(({ layout }, slotIdx) => {
		if (layout.width.kind !== "flex") return preliminary[slotIdx]!;
		const floorMin = density.minFlex ?? layout.width.min;
		const floor = allowOverflow ? Math.max(1, Math.min(floorMin, perFlex)) : floorMin;
		return Math.max(floor, Math.min(layout.width.max, perFlex));
	});

	return { density, headers, formattedRows, widths };
}

function resolveModalSectionPlan(
	table: UsageTable,
	slots: readonly ModalColumnSlot[],
	innerWidth: number,
): ResolvedModalPlan {
	for (let i = 0; i < MODAL_SECTION_DENSITIES.length - 1; i += 1) {
		const plan = tryBuildModalPlan(table, slots, innerWidth, MODAL_SECTION_DENSITIES[i]!, false);
		if (plan) return plan;
	}
	const fallback = MODAL_SECTION_DENSITIES[MODAL_SECTION_DENSITIES.length - 1]!;
	return tryBuildModalPlan(table, slots, innerWidth, fallback, true)!;
}

function padAligned(text: string, width: number, align: UsageColumnAlign): string {
	return align === "left" ? padRight(text, width) : padLeft(text, width);
}

function paintUsageTone(paint: UsageModalPaint, tone: UsageCellTone, text: string): string {
	if (tone === "dim") return paint.dim(text);
	if (tone === "accent") return paint.accent(text);
	return paint.val(text);
}

export function renderUsageModalSection(
	table: UsageTable,
	innerWidth: number,
	paint: UsageModalPaint,
): { headerRow: string; bodyRows: string[] } {
	const slots = resolveModalColumns(table);
	const plan = resolveModalSectionPlan(table, slots, innerWidth);
	const headerRow = slots
		.map(({ layout }, slot) => padAligned(plan.headers[slot]!, plan.widths[slot]!, layout.align))
		.join(plan.density.gap);
	const bodyRows = plan.formattedRows.map((formatted, rowIdx) =>
		slots
			.map(({ index, layout }, slot) => {
				const padded = padAligned(formatted[slot]!, plan.widths[slot]!, layout.align);
				const tone = table.rows[rowIdx]![index] === USAGE_MISSING_CELL ? "dim" : layout.tone;
				return paintUsageTone(paint, tone, padded);
			})
			.join(plan.density.gap),
	);
	return { headerRow, bodyRows };
}

function buildSessionUsageLines(
	telemetry: SessionTelemetrySummary,
	innerWidth: number,
	theme: Theme,
): string[] {
	const paint = createInspectorPaint(theme);
	const { dim, bright, val } = paint;

	const cacheSuffix =
		telemetry.cacheReadTokens > 0
			? dim(t("context.usage.cachedSuffix", { count: formatIntegerCount(telemetry.cacheReadTokens) }))
			: "";
	const reasoningSuffix =
		telemetry.reasoningTokens > 0
			? dim(t("context.usage.reasoningSuffix", { count: formatIntegerCount(telemetry.reasoningTokens) }))
			: "";
	const apiTimeSuffix = dim(
		t("context.usage.apiTimeSuffix", { duration: formatMetricsDuration(telemetry.apiTimeMs) }),
	);

	const lines: string[] = [
		bright(t("context.usageHeader")),
		`  ${padRight(dim(t("context.usage.input")), 16)}${val(formatIntegerCount(telemetry.inputTokens))}${cacheSuffix}`,
		`  ${padRight(dim(t("context.usage.output")), 16)}${val(formatIntegerCount(telemetry.outputTokens))}${reasoningSuffix}`,
		`  ${padRight(dim(t("context.usage.total")), 16)}${val(formatIntegerCount(telemetry.totalTokens))}`,
		`  ${padRight(dim(t("context.usage.calls")), 16)}${val(String(telemetry.modelCalls))}${apiTimeSuffix}`,
		`  ${padRight(dim(t("context.usage.cost")), 16)}${val(`$${telemetry.costTotal.toFixed(4)}`)}`,
	];

	if (telemetry.modelGroups.length === 0 && telemetry.turnSummaries.length === 0) {
		lines.push("", dim(t("context.usage.empty")));
		return lines;
	}

	const tables = buildSessionUsageTables(telemetry);
	const modelSec = renderUsageModalSection(tables.modelGroups, innerWidth, paint);
	appendTitledTableSection({
		lines,
		title: t("context.usage.byModel"),
		headerRow: modelSec.headerRow,
		bodyRows: modelSec.bodyRows,
		paint,
	});

	const turnSec = renderUsageModalSection(tables.turns, innerWidth, paint);
	appendTitledTableSection({
		lines,
		title: t("context.usage.byTurn"),
		headerRow: turnSec.headerRow,
		bodyRows: turnSec.bodyRows,
		paint,
	});
	return lines;
}

function formatSessionInfoContextSummary(data: ContextWindowSnapshot): string {
	if (data.rawContextWindow > data.contextWindow) {
		return t("context.info.contextValueEffective", {
			used: formatIntegerCount(data.totalTokens),
			window: formatIntegerCount(data.contextWindow),
			percent: data.percent.toFixed(1),
			rawWindow: formatCompactTokens(data.rawContextWindow),
		});
	}
	return t("context.info.contextValue", {
		used: formatIntegerCount(data.totalTokens),
		window: formatIntegerCount(data.contextWindow),
		percent: data.percent.toFixed(1),
	});
}

function buildSessionInfoLines(
	data: ContextWindowSnapshot,
	turnCount: number,
	theme: Theme,
): string[] {
	const { dim, val } = createInspectorPaint(theme);
	const contextSummary = formatSessionInfoContextSummary(data);

	const pairs: ReadonlyArray<readonly [string, string, boolean]> = [
		[t("context.info.title"), data.sessionTitle, true],
		[t("context.info.piVersion"), VERSION, false],
		[t("context.info.sessionId"), data.sessionId, true],
		[t("context.info.workingDir"), data.workingDir, true],
		[t("context.info.model"), data.modelLabel, false],
		[t("context.info.turn"), String(turnCount), false],
		[t("context.info.context"), contextSummary, false],
	];

	const out: string[] = [];
	for (const [label, value, multiline] of pairs) {
		if (multiline) {
			out.push(dim(`${label}:`), `  ${val(value)}`);
		} else {
			out.push(`${dim(`${label}:`)} ${val(value)}`);
		}
	}
	return out;
}

function formatSessionInfoClipboardText(data: ContextWindowSnapshot, turnCount: number): string {
	return [
		`${t("context.info.title")}: ${data.sessionTitle}`,
		`${t("context.info.piVersion")}: ${VERSION}`,
		`${t("context.info.sessionId")}: ${data.sessionId}`,
		`${t("context.info.workingDir")}: ${data.workingDir}`,
		`${t("context.info.model")}: ${data.modelLabel}`,
		`${t("context.info.turn")}: ${turnCount}`,
		`${t("context.info.context")}: ${formatSessionInfoContextSummary(data)}`,
	].join("\n");
}

function buildInspectorFooterPills(opts: {
	activeTab: ContextInspectorTab;
	flashedId: string | null;
	onCopyMarkdown: () => void;
	onCopyAll: () => void;
	onCopyId: () => void;
	onClose: () => void;
}): ModalActionPill[] {
	const pills: ModalActionPill[] = [];
	if (opts.activeTab === "usage") {
		const isCopied = opts.flashedId === "markdown";
		pills.push({
			id: "copy-markdown",
			label: isCopied ? t("context.pill.copiedMarkdown") : t("context.pill.copyMarkdown"),
			variant: isCopied ? "success" : "primary",
			active: true,
			onClick: opts.onCopyMarkdown,
		});
	} else {
		if (opts.activeTab === "session") {
			const allCopied = opts.flashedId === "all";
			pills.push({
				id: "copy-all",
				label: allCopied ? t("context.pill.copiedAll") : t("context.pill.copyAll"),
				variant: allCopied ? "success" : "primary",
				active: true,
				onClick: opts.onCopyAll,
			});
		}
		const idCopied = opts.flashedId === "id";
		pills.push({
			id: "copy-id",
			label: idCopied ? t("context.pill.copiedId") : t("context.pill.copyId"),
			variant: idCopied ? "success" : "secondary",
			onClick: opts.onCopyId,
		});
	}
	pills.push({
		id: "close",
		label: t("context.pill.close"),
		variant: "neutral",
		onClick: opts.onClose,
	});
	return pills;
}

interface CachedSessionTelemetry {
	readonly branch: readonly unknown[];
	readonly activeModelLabel: string;
	readonly summary: SessionTelemetrySummary;
}

const sessionTelemetryCache = new WeakMap<readonly unknown[], CachedSessionTelemetry>();

function resolveCachedSessionTelemetry(
	entries: readonly unknown[],
	branch: readonly unknown[],
	activeModelLabel: string,
): SessionTelemetrySummary {
	const cached = sessionTelemetryCache.get(entries);
	if (cached && cached.branch === branch && cached.activeModelLabel === activeModelLabel) {
		return cached.summary;
	}
	const summary = aggregateSessionTelemetry(branch, activeModelLabel, entries);
	sessionTelemetryCache.set(entries, { branch, activeModelLabel, summary });
	return summary;
}

export async function showContextInspector(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	initialTab: ContextInspectorTab = "context",
): Promise<void> {
	if (ctx.mode !== "tui") return;

	const entries = readSessionEntriesSnapshot(ctx.sessionManager);
	const branch = readSessionBranchSnapshot(ctx.sessionManager);
	const data = buildContextWindowSnapshot(pi, ctx, branch);
	const telemetry = resolveCachedSessionTelemetry(entries, branch, data.modelLabel);
	const markdownTable = buildSessionUsageMarkdownTable(telemetry);
	const sessionInfoText = formatSessionInfoClipboardText(data, telemetry.turnCount);

	await openModalCard<void>(
		ctx,
		(tui, theme, _kb, done) => {
			const card = createModalCard();
			let activeTab: ContextInspectorTab = initialTab;
			const rerender = () => tui.requestRender();

			const copyMarkdownSummary = () => {
				copyToClipboard(markdownTable);
				card.flash("markdown", rerender);
			};
			const copySessionId = () => {
				copyToClipboard(data.sessionId);
				card.flash("id", rerender);
			};
			const copyAllSessionInfo = () => {
				copyToClipboard(sessionInfoText);
				card.flash("all", rerender);
			};
			const switchTab = (next: ContextInspectorTab) => {
				if (activeTab === next) return;
				activeTab = next;
				card.resetScroll();
				rerender();
			};
			const stepTab = (delta: 1 | -1) => {
				const idx = TABS.findIndex((tab) => tab.id === activeTab);
				switchTab(TABS[(idx + delta + TABS.length) % TABS.length]!.id);
			};
			const closeModal = () => {
				card.dispose();
				done(undefined);
			};

			const comp: Component & {
				handleInput?(input: string): void;
				handleMouse?(event: TuiMouseEvent): TuiMouseEventResult | undefined;
			} = {
				invalidate() {},
				render(width: number): string[] {
					const pal = getThemeSurfacePalette(theme);
					const safeWidth = Math.max(24, width);
					const innerWidth = Math.max(20, safeWidth - 4);
					const termRows = tui.terminal?.rows ?? 32;
					const maxBodyRows = Math.max(6, Math.min(18, termRows - 10));

					const tabs: ModalCardTabSpec[] = TABS.map((tab) => ({
						id: tab.id,
						label: t(tab.labelKey),
						active: activeTab === tab.id,
						onSelect: () => switchTab(tab.id),
					}));

					const bodyLines =
						activeTab === "context"
							? buildContextUsageLines(data, innerWidth, theme)
							: activeTab === "usage"
								? buildSessionUsageLines(telemetry, innerWidth, theme)
								: buildSessionInfoLines(data, telemetry.turnCount, theme);

					return card.render(safeWidth, theme, {
						title: fgRgb(pal.accentBright, theme.bold(t("context.title"))),
						closable: true,
						onClose: closeModal,
						tabs,
						maxBodyRows,
						bodyLines,
						borderVariant: "primary",
						footerPills: buildInspectorFooterPills({
							activeTab,
							flashedId: card.activeFlashId,
							onCopyMarkdown: copyMarkdownSummary,
							onCopyAll: copyAllSessionInfo,
							onCopyId: copySessionId,
							onClose: closeModal,
						}),
					});
				},
				handleInput(input: string): void {
					if (isKeyRelease(input)) return;
					if (matchesKey(input, "escape") || input === "q" || input === "Q") {
						closeModal();
						return;
					}
					if (matchesKey(input, "tab") || matchesKey(input, "right")) {
						stepTab(1);
						return;
					}
					if (matchesKey(input, "shift+tab") || matchesKey(input, "left")) {
						stepTab(-1);
						return;
					}
					if (card.handleScrollInput(input, 6)) {
						rerender();
						return;
					}
					if (input === "m" || input === "M") copyMarkdownSummary();
					else if (input === "y" || input === "Y") copyAllSessionInfo();
					else if (input === "c" || input === "C") copySessionId();
				},
				handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
					const outcome = card.handleMouse(event);
					return { handled: true, render: outcome.render };
				},
			};

			return comp;
		},
		{ width: 82, minWidth: 44, anchor: "center", margin: 2 },
	);
}
