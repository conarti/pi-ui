import { execFile, execFileSync } from "node:child_process";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
	truncateToWidth,
	visibleWidth,
	type Component,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import {
	formatCompactTokens,
	getThemeSurfacePalette,
	themeBgRgb,
	themeFgRgb,
	type HitBox,
	type RgbTuple,
	type ThemeSurfacePalette,
} from "../../shared/ansi.ts";
import {
	formatTildeWorkspacePath,
	measureContextWindowUsage,
} from "../../shared/context-window.ts";
import { getGlobalSlot } from "../../shared/global-slot.ts";
import { computeOuterCanvasMargin } from "../../shared/host-margins.ts";
import { copyToClipboard } from "../../shared/host-os-adapters.ts";
import { isActiveHostFullscreen } from "../../shared/host-runtime.ts";
import { t } from "../../shared/i18n.ts";
import { getPiUiConfigVersion } from "../../shared/pi-ui-config.ts";
import { claimHover } from "../../shared/runtime-hooks.ts";
import { isSlotOwnedByPiUi } from "../slot-arbitration/index.ts";
import { requestRender } from "../../shared/ui-action-bridge.ts";
import { showContextInspector } from "../context-inspector/index.ts";

const GIT_BRANCH_CACHE_KEY = Symbol.for("conarti.pi-ui.git-branch-cache.v1");
const GIT_BRANCH_TTL_MS = 6_000;
const FRACTIONAL_BLOCKS = [" ", "▏", "▎", "▍", "▌", "▋", "▊", "▉", "█"] as const;
const EMPTY_HEADER_LINES: string[] = [];

interface GitBranchCacheEntry {
	branch: string | null;
	updatedAt: number;
	inflight: boolean;
}

interface HeaderContextUsage {
	readonly usageKey: string;
	readonly usedTokens: number;
	readonly contextWindow: number;
	readonly percent: number;
}

interface HeaderContextSlotParams {
	readonly theme: Theme;
	readonly palette: ThemeSurfacePalette;
	readonly usedStr: string;
	readonly winStr: string;
	readonly percent: number;
	readonly slotWidth: number;
	readonly hovered: boolean;
}

interface HeaderLeftParams {
	readonly theme: Theme;
	readonly palette: ThemeSurfacePalette;
	readonly gitBranch: string | null;
	readonly tildePath: string;
	readonly hovered: boolean;
}

interface HeaderLayoutParams {
	readonly width: number;
	readonly pinnedMode: boolean;
	readonly theme: Theme;
	readonly cwd: string;
	readonly gitBranch: string | null;
	readonly usage: HeaderContextUsage;
	readonly hoveredId: string | null;
	readonly onCopyPath: (tildePath: string) => void;
	readonly onOpenContext: () => void;
}

function getGitBranchCache(): Map<string, GitBranchCacheEntry> {
	return getGlobalSlot(GIT_BRANCH_CACHE_KEY, () => new Map<string, GitBranchCacheEntry>());
}

function detectGitBranchSync(cwd: string): string | null {
	try {
		const out = execFileSync("git", ["symbolic-ref", "--short", "HEAD"], {
			cwd,
			encoding: "utf8",
			timeout: 400,
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		if (out) return out;
	} catch {
		/* Detached HEAD or non-git directory; try short rev below. */
	}
	try {
		const rev = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
			cwd,
			encoding: "utf8",
			timeout: 400,
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		return rev ? `@${rev}` : null;
	} catch {
		return null;
	}
}

function primeGitBranchOnMount(cwd: string): void {
	const cache = getGitBranchCache();
	if (cache.has(cwd)) return;
	cache.set(cwd, {
		branch: detectGitBranchSync(cwd),
		updatedAt: Date.now(),
		inflight: false,
	});
}

function applyGitBranchResult(entry: GitBranchCacheEntry, next: string | null): void {
	const changed = entry.branch !== next;
	entry.branch = next;
	entry.updatedAt = Date.now();
	entry.inflight = false;
	if (changed) requestRender();
}

export function refreshGitBranchAsync(cwd: string): void {
	const cache = getGitBranchCache();
	const existing = cache.get(cwd);
	if (existing?.inflight) return;
	const entry: GitBranchCacheEntry = existing ?? {
		branch: null,
		updatedAt: 0,
		inflight: false,
	};
	entry.inflight = true;
	cache.set(cwd, entry);

	execFile(
		"git",
		["symbolic-ref", "--short", "HEAD"],
		{ cwd, encoding: "utf8", timeout: 400 },
		(err, stdout) => {
			const trimmed = typeof stdout === "string" ? stdout.trim() : "";
			if (!err && trimmed) {
				applyGitBranchResult(entry, trimmed);
				return;
			}
			execFile(
				"git",
				["rev-parse", "--short", "HEAD"],
				{ cwd, encoding: "utf8", timeout: 400 },
				(revErr, revOut) => {
					const rev = !revErr && typeof revOut === "string" ? revOut.trim() : "";
					applyGitBranchResult(entry, rev ? `@${rev}` : null);
				},
			);
		},
	);
}

function readCachedGitBranch(cwd: string): string | null {
	const cache = getGitBranchCache();
	const existing = cache.get(cwd);
	if (!existing) {
		cache.set(cwd, {
			branch: null,
			updatedAt: 0,
			inflight: false,
		});
		refreshGitBranchAsync(cwd);
		return null;
	}
	if (Date.now() - existing.updatedAt > GIT_BRANCH_TTL_MS) {
		refreshGitBranchAsync(cwd);
	}
	return existing.branch;
}

export { formatTildeWorkspacePath };

export function renderHeaderContextHoverBar(
	percent: number,
	targetWidth: number,
	barRgb: RgbTuple,
	trackRgb: RgbTuple,
	theme: Theme,
): string {
	const clamped = Math.max(0, Math.min(100, percent));
	const pctStr = `${clamped.toFixed(1)}%`;
	const barCells = Math.max(3, targetWidth - visibleWidth(pctStr) - 1);
	const eighths = Math.max(clamped > 0 ? 2 : 0, Math.round((clamped / 100) * barCells * 8));
	let bar = "";
	for (let i = 0; i < barCells; i += 1) {
		const cellEighths = Math.max(0, Math.min(8, eighths - i * 8));
		bar += FRACTIONAL_BLOCKS[cellEighths]!;
	}
	const paintedTrack = themeBgRgb(theme, trackRgb, themeFgRgb(theme, barRgb, bar));
	const result = `${paintedTrack} ${theme.fg("text", pctStr)}`;
	const delta = targetWidth - visibleWidth(result);
	return delta > 0 ? `${" ".repeat(delta)}${result}` : truncateToWidth(result, targetWidth, "");
}

function formatWorkspaceLabel(params: HeaderLeftParams): string {
	const { theme, palette, gitBranch, tildePath, hovered } = params;
	const branchStyled = gitBranch
		? `${hovered ? theme.fg("muted", gitBranch) : themeFgRgb(theme, palette.codeMetaFg, gitBranch)} `
		: "";
	const pathStyled = hovered
		? themeFgRgb(theme, palette.accentBright, tildePath)
		: theme.fg("text", tildePath);
	return `${branchStyled}${pathStyled}`;
}

function pickContextBarRgb(percent: number, palette: ThemeSurfacePalette): RgbTuple {
	if (percent >= 85) return palette.danger;
	if (percent >= 70) return palette.warning;
	return palette.accentBright;
}

function formatHeaderContextSlot(params: HeaderContextSlotParams): string {
	const { theme, palette, usedStr, winStr, percent, slotWidth, hovered } = params;
	if (slotWidth === 0) return "";
	if (hovered) {
		const barRgb = pickContextBarRgb(percent, palette);
		return renderHeaderContextHoverBar(percent, slotWidth, barRgb, palette.codeHeaderBg, theme);
	}
	const rawStyled = `${theme.fg("text", usedStr)} ${themeFgRgb(theme, palette.codeMetaFg, `/ ${winStr}`)}`;
	const padLead = " ".repeat(Math.max(0, slotWidth - visibleWidth(rawStyled)));
	return truncateToWidth(`${padLead}${rawStyled}`, slotWidth, "…");
}

function computeHeaderContextSlotWidth(
	available: number,
	restPlain: string,
	gapWidth: number,
): number {
	if (available < 14) return 0;
	return Math.min(available - gapWidth - 1, Math.max(11, visibleWidth(restPlain)));
}

function buildHeaderLayout(params: HeaderLayoutParams): {
	readonly lines: string[];
	readonly hits: HitBox[];
} {
	const { width, pinnedMode, theme, cwd, gitBranch, usage, hoveredId } = params;
	const palette = getThemeSurfacePalette(theme);
	const outerPad = computeOuterCanvasMargin(width);
	const contentRowY = pinnedMode ? 1 : 0;
	const tildePath = formatTildeWorkspacePath(cwd);

	const leftContent = formatWorkspaceLabel({
		theme,
		palette,
		gitBranch,
		tildePath,
		hovered: hoveredId === "workspace",
	});
	const usedStr = formatCompactTokens(usage.usedTokens);
	const winStr = formatCompactTokens(usage.contextWindow);
	const gapWidth = 2;
	const slotWidth = computeHeaderContextSlotWidth(
		width - outerPad * 2,
		`${usedStr} / ${winStr}`,
		gapWidth,
	);
	const ctxRendered = formatHeaderContextSlot({
		theme,
		palette,
		usedStr,
		winStr,
		percent: usage.percent,
		slotWidth,
		hovered: hoveredId === "context",
	});

	const rightTotalW = visibleWidth(ctxRendered) + outerPad;
	const minGap = slotWidth > 0 ? gapWidth : 0;
	const maxLeftW = width - outerPad - rightTotalW - minGap;
	const clippedLeft =
		visibleWidth(leftContent) > maxLeftW
			? truncateToWidth(leftContent, maxLeftW, "…")
			: leftContent;
	const leftW = visibleWidth(clippedLeft);
	const middleSpaces = Math.max(minGap, width - outerPad - leftW - rightTotalW);

	const hits: HitBox[] = [
		{
			id: "workspace",
			xStart: outerPad,
			xEnd: outerPad + Math.max(0, leftW - 1),
			y: contentRowY,
			onClick: () => params.onCopyPath(tildePath),
		},
	];
	const ctxW = visibleWidth(ctxRendered);
	if (ctxW > 0) {
		const ctxX = outerPad + leftW + middleSpaces;
		hits.push({
			id: "context",
			xStart: ctxX,
			xEnd: ctxX + Math.max(0, ctxW - 1),
			y: contentRowY,
			onClick: params.onOpenContext,
		});
	}

	const contentRow = `${" ".repeat(outerPad)}${clippedLeft}${" ".repeat(middleSpaces)}${ctxRendered}${" ".repeat(outerPad)}`;
	const paddedContent = contentRow + " ".repeat(Math.max(0, width - visibleWidth(contentRow)));
	const lines = pinnedMode
		? [" ".repeat(width), paddedContent, " ".repeat(width)]
		: [paddedContent];
	return { lines, hits };
}

function formatEffectiveWindowMeta(value: unknown): string {
	return typeof value === "number" || typeof value === "string" ? String(value) : "";
}

function buildHeaderContextUsageKey(
	sessionId: string,
	leafId: string,
	model:
		| {
				provider?: string;
				id?: string;
				contextWindow?: number;
				effectiveContextWindow?: unknown;
		  }
		| undefined,
): string {
	return [
		sessionId,
		leafId,
		model?.provider ?? "",
		model?.id ?? "",
		model?.contextWindow ?? "",
		formatEffectiveWindowMeta(model?.effectiveContextWindow),
		getPiUiConfigVersion(),
	].join(":");
}

class SessionHeaderView implements Component {
	private hoveredId: string | null = null;
	private hits: HitBox[] = [];
	private readonly hoverOwner = {};
	private usageCache?: {
		key: string;
		value: { readonly usedTokens: number; readonly contextWindow: number; readonly percent: number };
	};
	private renderCache?: {
		key: string;
		theme: Theme;
		lines: string[];
		hits: HitBox[];
	};

	constructor(
		private readonly pi: ExtensionAPI,
		private readonly ctx: ExtensionContext,
		private readonly getTheme: () => Theme,
		private readonly pinnedMode: boolean,
	) {
		primeGitBranchOnMount(ctx.cwd);
	}

	isVisible = (viewport: { width: number; height: number }): boolean => {
		if (!isSlotOwnedByPiUi("header")) return false;
		if (!this.pinnedMode) return true;
		return viewport.height >= 8;
	};

	invalidate(): void {
		this.usageCache = undefined;
		this.renderCache = undefined;
	}

	dispose(): void {
		this.hoveredId = null;
		this.hits = [];
		this.usageCache = undefined;
		this.renderCache = undefined;
	}

	private resolveContextUsage(): HeaderContextUsage {
		const sm = this.ctx.sessionManager as
			| { getSessionId?: () => string; getLeafId?: () => string | null }
			| undefined;
		if (typeof sm?.getLeafId === "function") {
			const usageKey = buildHeaderContextUsageKey(
				sm.getSessionId?.() ?? "",
				sm.getLeafId() ?? "",
				this.ctx.model as
					| {
							provider?: string;
							id?: string;
							contextWindow?: number;
							effectiveContextWindow?: unknown;
					  }
					| undefined,
			);
			if (this.usageCache && this.usageCache.key === usageKey) {
				return { usageKey, ...this.usageCache.value };
			}
			const computed = measureContextWindowUsage(this.ctx);
			this.usageCache = { key: usageKey, value: computed };
			return { usageKey, ...computed };
		}
		const computed = measureContextWindowUsage(this.ctx);
		return {
			usageKey: `${computed.usedTokens}:${computed.contextWindow}`,
			...computed,
		};
	}

	private findHit(event: TuiMouseEvent): HitBox | undefined {
		return this.hits.find(
			(h) => event.y === (h.y ?? 0) && event.x >= h.xStart && event.x <= h.xEnd,
		);
	}

	private handleHoverMove(matched: HitBox | undefined): TuiMouseEventResult | undefined {
		const nextId = matched?.id ?? null;
		if (nextId) {
			claimHover(this.hoverOwner, () => {
				if (this.hoveredId !== null) {
					this.hoveredId = null;
					requestRender();
				}
			});
		}
		if (nextId !== this.hoveredId) {
			this.hoveredId = nextId;
			return { handled: true, render: true };
		}
		return undefined;
	}

	private handleLeftClick(
		event: TuiMouseEvent,
		matched: HitBox,
	): TuiMouseEventResult | undefined {
		if (event.type === "press") {
			return { handled: true, render: false };
		}
		if (event.type === "click") {
			matched.onClick();
			return { handled: true, render: true };
		}
		return undefined;
	}

	render(width: number): string[] {
		if (width <= 0 || !isSlotOwnedByPiUi("header")) {
			this.hits = [];
			return EMPTY_HEADER_LINES;
		}
		const isFullscreen = isActiveHostFullscreen();
		if (!this.pinnedMode && isFullscreen) {
			this.hits = [];
			return EMPTY_HEADER_LINES;
		}

		const theme = this.getTheme();
		const gitBranch = readCachedGitBranch(this.ctx.cwd);
		const usage = this.resolveContextUsage();
		const renderKey = `${width}:${this.pinnedMode ? 1 : 0}:${isFullscreen ? 1 : 0}:${this.hoveredId ?? ""}:${this.ctx.cwd}:${gitBranch}:${usage.usageKey}`;
		if (this.renderCache && this.renderCache.key === renderKey && this.renderCache.theme === theme) {
			this.hits = this.renderCache.hits;
			return this.renderCache.lines;
		}

		const { lines, hits } = buildHeaderLayout({
			width,
			pinnedMode: this.pinnedMode,
			theme,
			cwd: this.ctx.cwd,
			gitBranch,
			usage,
			hoveredId: this.hoveredId,
			onCopyPath: (tildePath) => {
				copyToClipboard(this.ctx.cwd);
				this.ctx.ui.notify(t("header.copiedPath", { path: tildePath }), "info");
			},
			onOpenContext: () => void showContextInspector(this.pi, this.ctx),
		});
		this.hits = hits;
		this.renderCache = {
			key: renderKey,
			theme,
			lines,
			hits: [...hits],
		};
		return lines;
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		const matched = this.findHit(event);
		if (event.type === "move") {
			return this.handleHoverMove(matched);
		}
		if (event.button === "left" && matched) {
			return this.handleLeftClick(event, matched);
		}
		return undefined;
	}
}

export function createPinnedSessionHeaderSlot(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
): SessionHeaderView {
	return new SessionHeaderView(pi, ctx, () => ctx.ui.theme, true);
}

export function mountSessionHeader(pi: ExtensionAPI, ctx: ExtensionContext): void {
	if (ctx.mode !== "tui" || !ctx.hasUI) return;
	ctx.ui.setHeader((_tui, theme) => new SessionHeaderView(pi, ctx, () => theme, false));
}
