import { UserMessageComponent } from "@earendil-works/pi-coding-agent";
import { Container, type Component } from "@earendil-works/pi-tui";
import { getContainerChildLines, type ContainerChildLinesLayout } from "./host-tui-tree.ts";
import {
	alignTurnsWithMounted,
	findPrecedingSkillBlockTag,
	isTurnComponent,
	isWalkableTurnContainer,
	type BranchTurn,
	type TurnCardComponent,
	type TurnSession,
} from "./turn-session.ts";

export type StickyDisplayMode = "auto" | "always";

export interface IndexedTurn extends BranchTurn {
	readonly index: number;
	readonly start: number;
	readonly end: number;
	readonly height: number;
	readonly component?: TurnCardComponent;
	readonly mounted: boolean;
}

export interface MountedUserMetric {
	readonly component: TurnCardComponent;
	readonly start: number;
	readonly end: number;
	readonly height: number;
	readonly precedingSkillTag?: string;
}

export interface JumpToTurnOptions {
	readonly direction?: "prev" | "next" | "jump";
	readonly viewportWidth?: number;
}

export interface TurnVisibleRange {
	readonly startIndex: number;
	readonly endIndex: number;
	readonly turns: readonly IndexedTurn[];
	readonly atBottom: boolean;
	readonly upTarget?: IndexedTurn;
	readonly downTarget?: IndexedTurn;
}

export interface TurnNavigationSnapshot {
	readonly turns: readonly IndexedTurn[];
	readonly scrollTop: number;
	readonly viewportHeight: number;
	readonly contentHeight: number;
	readonly referenceTurn?: IndexedTurn;
	readonly prevTurn?: IndexedTurn;
	readonly nextTurn?: IndexedTurn;
	readonly visibleTurnRange?: TurnVisibleRange;
	pinnedTurn(mode?: StickyDisplayMode): IndexedTurn | undefined;
}

export interface TurnViewportScrollTarget {
	readonly children: readonly Component[];
	readonly scrollTop?: number;
	readonly viewportHeight?: number;
	getContentWidth(width: number): number;
	scrollTo(row: number, options?: { disableFollow?: boolean }): void;
	scrollToEnd(): void;
}

export interface TurnViewportOptions {
	readonly session: TurnSession;
	readonly scroll: TurnViewportScrollTarget;
	readonly getViewportWidth: () => number;
	readonly requestRender: () => void;
	readonly getTranscriptWidth?: (viewportWidth?: number) => number;
}

export interface TurnViewport {
	invalidate(): void;
	getBranchTurns(): readonly BranchTurn[];
	getTurnCount(): number;
	getContentWidth(viewportWidth?: number): number;
	getTurns(viewportWidth?: number): readonly IndexedTurn[];
	jumpToTurn(turnIndex: number, options?: JumpToTurnOptions): IndexedTurn | undefined;
	getNavigationSnapshot(options?: {
		readonly viewportWidth?: number;
		readonly viewportHeight?: number;
	}): TurnNavigationSnapshot;
	pinnedTurn(mode?: StickyDisplayMode, viewportWidth?: number): IndexedTurn | undefined;
	referenceTurn(viewportWidth?: number): IndexedTurn | undefined;
	visibleTurnRange(viewportWidth?: number, explicitHeight?: number): TurnVisibleRange | undefined;
	prevTurn(viewportWidth?: number): IndexedTurn | undefined;
	nextTurn(viewportWidth?: number): IndexedTurn | undefined;
}

function readScrollContentHeight(scroll: object): number {
	const raw: unknown = Reflect.get(scroll, "contentHeight");
	return typeof raw === "number" ? raw : 0;
}

function countMountedUserComponents(node: Component | undefined): number {
	if (!node) return 0;
	if (isTurnComponent(node)) return 1;
	if (isWalkableTurnContainer(node)) {
		let count = 0;
		for (const child of node.children) {
			count += countMountedUserComponents(child);
		}
		return count;
	}
	return 0;
}

function countLayoutUserComponents(layout: ContainerChildLinesLayout): number {
	let count = 0;
	for (const child of layout.children) {
		if (isTurnComponent(child)) {
			count += 1;
		} else if (isWalkableTurnContainer(child)) {
			const nested = getContainerChildLines(child);
			count += nested ? countLayoutUserComponents(nested) : countMountedUserComponents(child);
		}
	}
	return count;
}

function resolveFreshContainerLayout(
	node: Container,
	width: number,
): { readonly layout?: ContainerChildLinesLayout; readonly fallbackHeight: number } {
	const expectedUsers = countMountedUserComponents(node);
	let layout = getContainerChildLines(node);
	if (!layout || layout.width !== width || countLayoutUserComponents(layout) !== expectedUsers) {
		const rendered = node.render(width);
		layout = getContainerChildLines(node);
		if (!layout || layout.width !== width) {
			return { fallbackHeight: rendered.length };
		}
	}
	return { layout, fallbackHeight: 0 };
}

/**
 * Walks cached `Container.childLines` layout so `Turn.start` / `Turn.end`
 * match `ScrollView` rows without extra `render()` passes.
 */
export function collectStructuralUserMetrics(doc: Component, width: number): MountedUserMetric[] {
	const metrics: MountedUserMetric[] = [];
	let cursor = 0;

	const visit = (node: Component | undefined): void => {
		if (!node) return;
		if (isTurnComponent(node)) {
			const height = node.render(width).length;
			if (height > 0) {
				metrics.push({ component: node, start: cursor, end: cursor + height, height });
				cursor += height;
			}
			return;
		}
		if (!isWalkableTurnContainer(node)) {
			cursor += node.render(width).length;
			return;
		}
		const { layout, fallbackHeight } = resolveFreshContainerLayout(node, width);
		if (!layout) {
			cursor += fallbackHeight;
			return;
		}
		for (let idx = 0; idx < layout.children.length; idx += 1) {
			const child = layout.children[idx]!;
			const partHeight = layout.parts[idx]?.length ?? 0;
			if (isTurnComponent(child)) {
				if (partHeight > 0) {
					const precedingSkillTag =
						child instanceof UserMessageComponent
							? findPrecedingSkillBlockTag(layout.children, idx)
							: undefined;
					metrics.push({
						component: child,
						start: cursor,
						end: cursor + partHeight,
						height: partHeight,
						precedingSkillTag,
					});
					cursor += partHeight;
				}
			} else if (isWalkableTurnContainer(child)) {
				visit(child);
			} else {
				cursor += partHeight;
			}
		}
	};

	visit(doc);
	return metrics;
}

export function selectStickyTurn(
	turns: readonly IndexedTurn[],
	scrollTop: number,
	mode?: StickyDisplayMode,
): IndexedTurn | undefined;
export function selectStickyTurn(
	turns: readonly IndexedTurn[],
	scrollTop: number,
	followingEnd: boolean,
	mode: StickyDisplayMode,
): IndexedTurn | undefined;
export function selectStickyTurn(
	turns: readonly IndexedTurn[],
	scrollTop: number,
	modeOrFollowingEnd: StickyDisplayMode | boolean = "auto",
	maybeMode?: StickyDisplayMode,
): IndexedTurn | undefined {
	const mode: StickyDisplayMode =
		typeof modeOrFollowingEnd === "string" ? modeOrFollowingEnd : (maybeMode ?? "auto");
	const mounted = turns.filter((turn) => turn.mounted);
	if (mounted.length === 0) return undefined;
	const above = mounted.findLast((item) => item.start < scrollTop);
	if (above) return above;
	return mode === "always" ? mounted[0] : undefined;
}

function countTurnsBefore(turns: readonly IndexedTurn[], row: number, strict: boolean): number {
	let count = 0;
	for (const turn of turns) {
		if (strict ? turn.start < row : turn.start <= row) {
			count += 1;
		} else {
			break;
		}
	}
	return count;
}

function findAdjacentMounted(
	turns: readonly IndexedTurn[],
	fromTurn: IndexedTurn | undefined,
	direction: "prev" | "next",
): IndexedTurn | undefined {
	if (!fromTurn) return undefined;
	const step = direction === "prev" ? -1 : 1;
	for (let i = fromTurn.index + step; i >= 0 && i < turns.length; i += step) {
		if (turns[i]?.mounted) return turns[i];
	}
	return undefined;
}

function computeVisibleTurnRange(
	turns: readonly IndexedTurn[],
	scrollTop: number,
	viewportHeight: number,
	contentHeight: number,
): TurnVisibleRange | undefined {
	if (turns.length === 0) return undefined;
	const above = countTurnsBefore(turns, scrollTop, false);
	const aboveStrict = countTurnsBefore(turns, scrollTop, true);
	const shown = countTurnsBefore(turns, scrollTop + Math.max(1, viewportHeight) - 1, false);
	const endIndex = Math.max(0, shown - 1);

	let from = shown;
	while (from > 0) {
		const candidate = turns[from - 1]!;
		if (candidate.start + Math.max(1, candidate.height) - 1 >= scrollTop) {
			from -= 1;
		} else {
			break;
		}
	}
	const startIndex = from < shown ? from : endIndex;
	const atBottom = contentHeight <= viewportHeight || scrollTop >= contentHeight - viewportHeight;
	return {
		startIndex,
		endIndex,
		turns: turns.slice(startIndex, endIndex + 1),
		atBottom,
		upTarget: aboveStrict > 0 ? turns[aboveStrict - 1] : undefined,
		downTarget: above < turns.length ? turns[above] : undefined,
	};
}

/**
 * Pure viewport navigation projection unifying `Sticky Prompt` pinning, reference/adjacent
 * turn selection, and `Outline Rail` visible window bounds from a single `scrollTop` read.
 */
export function computeTurnNavigationSnapshot(params: {
	readonly turns: readonly IndexedTurn[];
	readonly scrollTop: number;
	readonly viewportHeight: number;
	readonly contentHeight: number;
}): TurnNavigationSnapshot {
	const { turns, scrollTop, viewportHeight, contentHeight } = params;
	const mounted = turns.filter((turn) => turn.mounted);
	const referenceTurn = mounted.findLast((turn) => turn.start <= scrollTop) ?? mounted[0];
	const prevTurn = findAdjacentMounted(turns, referenceTurn, "prev");
	const nextTurn = findAdjacentMounted(turns, referenceTurn, "next");
	const visibleTurnRange = computeVisibleTurnRange(turns, scrollTop, viewportHeight, contentHeight);

	return {
		turns,
		scrollTop,
		viewportHeight,
		contentHeight,
		referenceTurn,
		prevTurn,
		nextTurn,
		visibleTurnRange,
		pinnedTurn: (mode: StickyDisplayMode = "auto") => selectStickyTurn(turns, scrollTop, mode),
	};
}

function toIndexedTurn(
	turn: BranchTurn,
	index: number,
	metric: MountedUserMetric | undefined,
): IndexedTurn {
	return {
		...turn,
		index,
		start: metric ? metric.start : 0,
		end: metric ? metric.end : 1,
		height: metric ? Math.max(1, metric.height) : 1,
		component: metric?.component,
		mounted: Boolean(metric),
	};
}

class ScrollTurnViewport implements TurnViewport {
	private readonly options: TurnViewportOptions;
	private cacheDoc: Component | undefined;
	private cacheDocLayout: ContainerChildLinesLayout | undefined;
	private cacheSessionVersion = -1;
	private cacheWidth = -1;
	private cacheContentHeight = -1;
	private cacheMountedCount = -1;
	private cacheZeroHeightChildCount = -1;
	private cacheTurns: readonly IndexedTurn[] = [];

	constructor(options: TurnViewportOptions) {
		this.options = options;
	}

	invalidate(): void {
		this.cacheDoc = undefined;
		this.cacheDocLayout = undefined;
		this.cacheSessionVersion = -1;
		this.cacheWidth = -1;
		this.cacheContentHeight = -1;
		this.cacheMountedCount = -1;
		this.cacheZeroHeightChildCount = -1;
		this.options.session.invalidate();
	}

	getBranchTurns(): readonly BranchTurn[] {
		return this.options.session.getBranchTurns();
	}

	getTurnCount(): number {
		const branchCount = this.options.session.getBranchTurns().length;
		const doc = this.options.scroll.children[0];
		const docLayout = doc instanceof Container ? getContainerChildLines(doc) : undefined;
		const mountedCount =
			doc === this.cacheDoc &&
			docLayout !== undefined &&
			docLayout === this.cacheDocLayout &&
			this.cacheMountedCount >= 0
				? this.cacheMountedCount
				: countMountedUserComponents(doc);
		return Math.max(branchCount, mountedCount);
	}

	getContentWidth(viewportWidth?: number): number {
		const transcriptWidth = this.options.getTranscriptWidth
			? this.options.getTranscriptWidth(viewportWidth)
			: (viewportWidth ?? this.options.getViewportWidth());
		return Math.max(1, this.options.scroll.getContentWidth(Math.max(1, transcriptWidth)));
	}

	private hasMatchingCache(params: {
		readonly doc: Component | undefined;
		readonly docLayout: ContainerChildLinesLayout | undefined;
		readonly sessionVersion: number;
		readonly contentWidth: number;
		readonly contentHeight: number;
		readonly zeroHeightChildCount: number;
	}): boolean {
		return (
			params.doc === this.cacheDoc &&
			params.docLayout !== undefined &&
			params.docLayout === this.cacheDocLayout &&
			params.sessionVersion === this.cacheSessionVersion &&
			params.contentWidth === this.cacheWidth &&
			params.contentHeight === this.cacheContentHeight &&
			this.cacheMountedCount >= 0 &&
			(params.contentHeight > 0 || params.zeroHeightChildCount === this.cacheZeroHeightChildCount)
		);
	}

	getTurns(viewportWidth?: number): readonly IndexedTurn[] {
		const branchTurns = this.options.session.getBranchTurns();
		const sessionVersion = this.options.session.getVersion();
		const doc = this.options.scroll.children[0];
		const contentWidth = this.getContentWidth(viewportWidth);
		const contentHeight = readScrollContentHeight(this.options.scroll);
		const docLayout = doc instanceof Container ? getContainerChildLines(doc) : undefined;
		const zeroHeightChildCount =
			contentHeight === 0 && doc instanceof Container ? doc.children.length : -1;

		if (
			this.hasMatchingCache({
				doc,
				docLayout,
				sessionVersion,
				contentWidth,
				contentHeight,
				zeroHeightChildCount,
			})
		) {
			return this.cacheTurns;
		}

		const mountedCount = countMountedUserComponents(doc);
		const mountedUsers = doc ? collectStructuralUserMetrics(doc, contentWidth) : [];
		const indexed = alignTurnsWithMounted(branchTurns, mountedUsers, (metric, ordinal) =>
			this.options.session.projectMountedComponent(
				metric.component,
				ordinal,
				metric.precedingSkillTag,
			),
		).map((match) => toIndexedTurn(match.turn, match.index, match.mounted));

		this.cacheDoc = doc;
		this.cacheDocLayout = doc instanceof Container ? getContainerChildLines(doc) : undefined;
		this.cacheSessionVersion = sessionVersion;
		this.cacheWidth = contentWidth;
		this.cacheContentHeight = contentHeight;
		this.cacheMountedCount = mountedCount;
		this.cacheZeroHeightChildCount = zeroHeightChildCount;
		this.cacheTurns = indexed;
		return indexed;
	}

	jumpToTurn(turnIndex: number, options?: JumpToTurnOptions): IndexedTurn | undefined {
		const turns = this.getTurns(options?.viewportWidth);
		const target = turns[turnIndex];
		if (!target) return undefined;

		const { scroll } = this.options;
		const targetRow = Math.max(0, target.start);
		const isFinal = turnIndex === turns.length - 1;
		const contentHeight = readScrollContentHeight(scroll);
		const viewportHeight = scroll.viewportHeight ?? 0;
		const maxScrollTop = Math.max(0, contentHeight - viewportHeight);
		const currentScrollTop = scroll.scrollTop ?? 0;
		const movingForward =
			options?.direction === "next" || currentScrollTop < targetRow || targetRow >= maxScrollTop;

		if (isFinal && movingForward) {
			scroll.scrollToEnd();
		} else {
			scroll.scrollTo(targetRow, { disableFollow: true });
		}
		this.options.requestRender();
		return target;
	}

	getNavigationSnapshot(options?: {
		readonly viewportWidth?: number;
		readonly viewportHeight?: number;
	}): TurnNavigationSnapshot {
		const turns = this.getTurns(options?.viewportWidth);
		const { scroll } = this.options;
		return computeTurnNavigationSnapshot({
			turns,
			scrollTop: scroll.scrollTop ?? 0,
			viewportHeight: options?.viewportHeight ?? scroll.viewportHeight ?? 0,
			contentHeight: readScrollContentHeight(scroll),
		});
	}

	pinnedTurn(mode: StickyDisplayMode = "auto", viewportWidth?: number): IndexedTurn | undefined {
		return this.getNavigationSnapshot({ viewportWidth }).pinnedTurn(mode);
	}

	referenceTurn(viewportWidth?: number): IndexedTurn | undefined {
		return this.getNavigationSnapshot({ viewportWidth }).referenceTurn;
	}

	visibleTurnRange(
		viewportWidth?: number,
		explicitHeight?: number,
	): TurnVisibleRange | undefined {
		return this.getNavigationSnapshot({
			viewportWidth,
			viewportHeight: explicitHeight,
		}).visibleTurnRange;
	}

	prevTurn(viewportWidth?: number): IndexedTurn | undefined {
		return this.getNavigationSnapshot({ viewportWidth }).prevTurn;
	}

	nextTurn(viewportWidth?: number): IndexedTurn | undefined {
		return this.getNavigationSnapshot({ viewportWidth }).nextTurn;
	}
}

export function createTurnViewport(options: TurnViewportOptions): TurnViewport {
	return new ScrollTurnViewport(options);
}
