import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	getKeybindings,
	isKeyRelease,
	isKeyRepeat,
	matchesKey,
	stripTerminalSequences,
	TuiAltScreen,
} from "@earendil-works/pi-tui";
import { getActiveHostRuntime, type HostRuntimeHandle } from "./host-runtime.ts";
import { hookMethod } from "./runtime-hooks.ts";

const STATE_KEY = Symbol.for("pi-compact-tools.viewport.state");
const ANCHOR_LINES = 2;
const TIE_BREAK_LINES = 200;
const RELAYOUT_BINDINGS = [
	["app.tools.expand", "ctrl+o"],
	["app.thinking.toggle", "ctrl+t"],
] as const;

interface ScrollViewLike {
	readonly scrollTop: number;
	readonly isFollowingEnd: boolean;
	readonly viewportHeight: number;
	child?: { render(width: number): string[] };
	getContentWidth?(width: number): number;
	updateLayout?(contentHeight: number, viewportHeight: number, requestRender?: () => void): void;
	requestRenderCallback?: () => void;
	scrollTo(scrollTop: number, options?: { disableFollow?: boolean }): void;
}

interface LayoutBox {
	scrollView?: unknown;
	scrollContentLines?: string[];
	rect?: { width: number };
	children?: LayoutBox[];
}

interface TuiLike {
	currentLayout?: { root?: LayoutBox };
	terminal?: { columns?: number };
	getPrimaryScrollView?(): ScrollViewLike | undefined;
	doRender?(...args: unknown[]): unknown;
}

interface Snapshot {
	scrollView: ScrollViewLike;
	columns: number | undefined;
	width: number;
	lines: string[];
	top: number;
	height: number;
}

interface ViewportState {
	tui?: TuiLike;
	pending?: Snapshot;
	restore?: (tui: TuiLike) => void;
}

/**
 * Проверяет принадлежность узла классу `pi-tui` / `pi-coding-agent`, сохраняя совместимость
 * при дублировании экземпляра конструктора между средами разработки.
 */
export function isHostComponentKind(
	child: unknown,
	kind: abstract new (...args: never[]) => unknown,
): boolean {
	if (child instanceof kind) return true;
	return typeof child === "object" && child !== null && child.constructor?.name === kind.name;
}

function sharedState(): ViewportState {
	const holder = globalThis as Record<symbol, ViewportState | undefined>;
	let state = holder[STATE_KEY];
	if (!state) {
		state = {};
		holder[STATE_KEY] = state;
	}
	return state;
}

function hasText(line: string | undefined): boolean {
	return line !== undefined && stripTerminalSequences(line).trim().length > 0;
}

function matchingRun(
	before: readonly string[],
	row: number,
	after: readonly string[],
	start: number,
	limit: number,
): number {
	let length = 0;
	while (
		length < limit &&
		row + length < before.length &&
		before[row + length] === after[start + length]
	) {
		length++;
	}
	return length;
}

function bestAnchorStart(
	before: readonly string[],
	row: number,
	after: readonly string[],
	candidates: readonly number[],
): number | undefined {
	let best: number | undefined;
	let bestRun = 0;
	for (const start of candidates) {
		const run = matchingRun(before, row, after, start, TIE_BREAK_LINES);
		if (run < ANCHOR_LINES) continue;
		const closerTie = run === bestRun && best !== undefined && Math.abs(start - row) < Math.abs(best - row);
		if (best === undefined || run > bestRun || closerTie) {
			best = start;
			bestRun = run;
		}
	}
	return best;
}

/**
 * Вычисляет новую позицию `scrollTop`, удерживающую читаемую строку на том же ряду экрана
 * после сворачивания или раскрытия карточек выше неё.
 */
export function findAnchorTop(
	before: readonly string[],
	top: number,
	height: number,
	after: readonly string[],
): number | undefined {
	const starts = new Map<string, number[]>();
	after.forEach((line, index) => {
		const list = starts.get(line);
		if (list) list.push(index);
		else starts.set(line, [index]);
	});
	const bottom = Math.min(before.length, top + Math.max(1, height));
	for (let candidate = 0; candidate < bottom; candidate++) {
		const row = candidate < bottom - top ? top + candidate : bottom - candidate - 1;
		if (row + ANCHOR_LINES > before.length) continue;
		if (!hasText(before[row]) && !hasText(before[row + 1])) continue;
		const best = bestAnchorStart(before, row, after, starts.get(before[row]!) ?? []);
		if (best !== undefined) return Math.max(0, best - (row - top));
	}
	return undefined;
}

function findScrollBox(box: LayoutBox | undefined, scrollView: ScrollViewLike): LayoutBox | undefined {
	if (!box) return undefined;
	if (box.scrollView === scrollView) return box;
	for (const child of box.children ?? []) {
		const match = findScrollBox(child, scrollView);
		if (match) return match;
	}
	return undefined;
}

/**
 * Снимает снимок видимых строк полноэкранного `ScrollView` перед релейаутом транскрипта,
 * чтобы следующий кадр восстановил позицию чтения без визуального прыжка.
 */
export function captureViewport(): void {
	const state = sharedState();
	state.pending = undefined;
	const tui = state.tui;
	const scrollView = tui?.getPrimaryScrollView?.();
	if (!tui || !scrollView || scrollView.isFollowingEnd) return;
	const box = findScrollBox(tui.currentLayout?.root, scrollView);
	if (!box?.scrollContentLines || !box.rect) return;
	state.pending = {
		scrollView,
		columns: tui.terminal?.columns,
		width: scrollView.getContentWidth?.(box.rect.width) ?? box.rect.width,
		lines: box.scrollContentLines.slice(),
		top: scrollView.scrollTop,
		height: scrollView.viewportHeight,
	};
}

function restoreViewport(tui: TuiLike): void {
	const state = sharedState();
	const pending = state.pending;
	state.pending = undefined;
	if (!pending || pending.columns !== tui.terminal?.columns) return;
	const scrollView = pending.scrollView;
	if (scrollView !== tui.getPrimaryScrollView?.() || scrollView.isFollowingEnd || !scrollView.child) {
		return;
	}
	if (scrollView.scrollTop !== pending.top) return;
	const after = scrollView.child.render(pending.width);
	const top = findAnchorTop(pending.lines, pending.top, pending.height, after);
	if (top === undefined || top === scrollView.scrollTop) return;
	scrollView.updateLayout?.(after.length, scrollView.viewportHeight, scrollView.requestRenderCallback);
	scrollView.scrollTo(top, { disableFollow: true });
}

function hookFullscreenRender(): void {
	const prototype = Reflect.get(TuiAltScreen, "prototype");
	if (typeof prototype !== "object" || prototype === null) return;
	hookMethod(prototype, "doRender", "viewport.doRender", (self: TuiLike, args, original) => {
		if (sharedState().pending) {
			try {
				restoreViewport(self);
			} catch {
				/* Сбой восстановления якоря не должен блокировать отрисовку кадра */
			}
		}
		return original.apply(self, args);
	});
}

function isRelayoutKey(data: string): boolean {
	if (isKeyRelease(data) || isKeyRepeat(data)) return false;
	const keybindings = getKeybindings();
	return RELAYOUT_BINDINGS.some(([binding, fallback]) =>
		keybindings.getKeys(binding).length > 0
			? keybindings.matches(data, binding)
			: matchesKey(data, fallback),
	);
}

/**
 * Удерживает позицию чтения полноэкранного транскрипта при сворачивании/раскрытии карточек,
 * переключении блоков размышлений и переходе в `Silent Mode`.
 */
export class ViewportAnchorController {
	private unsubscribe: (() => void) | undefined;

	bind(ctx: ExtensionContext, host?: HostRuntimeHandle): void {
		this.dispose();
		hookFullscreenRender();
		const state = sharedState();
		state.restore = restoreViewport;
		const resolvedHost = host ?? getActiveHostRuntime();
		state.tui = resolvedHost?.tui ? (resolvedHost.tui as TuiLike) : undefined;
		this.unsubscribe = ctx.ui.onTerminalInput((data) => {
			if (isRelayoutKey(data)) captureViewport();
			return undefined;
		});
	}

	dispose(): void {
		const unsubscribe = this.unsubscribe;
		this.unsubscribe = undefined;
		const state = sharedState();
		state.pending = undefined;
		state.tui = undefined;
		unsubscribe?.();
	}
}
