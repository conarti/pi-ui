import type { StickyOverlayRender } from "../../shared/fullscreen-layout.ts";
import type { IndexedTurn, StickyDisplayMode } from "../../shared/turn-viewport.ts";
import type { PromptPillHitTarget } from "../transcript/index.ts";

export const STICKY_COLLAPSED_MAX_CONTENT_LINES = 3;

export interface StickyPushOffset {
	readonly pushOffset: number;
	readonly visibleHeight: number;
	readonly distanceToNext: number;
}

export type StickyTurnSelection =
	| { readonly status: "hidden" }
	| {
			readonly status: "selected";
			readonly activeTurn: IndexedTurn;
			readonly isExpanded: boolean;
			readonly maxContentLines: number | undefined;
	  };

export type StickyOverlayProjection =
	| {
			readonly status: "hidden";
			readonly fullHeight: number;
			readonly visibleHeight: 0;
			readonly pushOffset: number;
	  }
	| {
			readonly status: "visible";
			readonly fullHeight: number;
			readonly visibleHeight: number;
			readonly pushOffset: number;
			readonly maskBottomSeparator: boolean;
	  };

export type StickyClickAction =
	| { readonly kind: "none" }
	| { readonly kind: "pill"; readonly hit: PromptPillHitTarget }
	| { readonly kind: "jump-turn-start"; readonly turnIndex: number }
	| { readonly kind: "toggle-expand"; readonly turnId: string };

export function assertNeverSticky(value: never): never {
	throw new Error(`Unhandled sticky-prompt variant: ${JSON.stringify(value)}`);
}

/**
 * Drops expanded prompt IDs that are no longer mounted in the current session branch.
 */
export function pruneUnmountedExpandedIds(
	expanded: ReadonlySet<string>,
	turns: readonly IndexedTurn[],
): Set<string> {
	const mountedIds = new Set<string>();
	for (const turn of turns) {
		if (turn.mounted) {
			mountedIds.add(turn.id);
		}
	}
	const next = new Set<string>();
	for (const id of expanded) {
		if (mountedIds.has(id)) {
			next.add(id);
		}
	}
	return next;
}

/**
 * Computes upward push displacement as the next Turn approaches within Sticky Prompt height.
 */
export function computeStickyPushOffset(
	stickyHeight: number,
	scrollTop: number,
	nextTurnStart: number | undefined,
): StickyPushOffset {
	const safeHeight = Math.max(0, Math.floor(stickyHeight));
	const distanceToNext =
		nextTurnStart !== undefined ? nextTurnStart - scrollTop : Number.POSITIVE_INFINITY;
	if (safeHeight === 0 || distanceToNext >= safeHeight) {
		return { pushOffset: 0, visibleHeight: safeHeight, distanceToNext };
	}
	const pushOffset = Math.max(0, Math.min(safeHeight, safeHeight - distanceToNext));
	return { pushOffset, visibleHeight: safeHeight - pushOffset, distanceToNext };
}

/**
 * Computes the body line cap for collapsed or expanded Sticky Prompt within the viewport.
 */
export function computeStickyMaxContentLines(
	viewportHeight: number,
	isExpanded: boolean,
): number | undefined {
	const vpHeight = Math.max(0, Math.floor(viewportHeight));
	if (isExpanded) {
		return vpHeight > 0 ? Math.max(1, vpHeight - 3) : undefined;
	}
	if (vpHeight > 0 && vpHeight < STICKY_COLLAPSED_MAX_CONTENT_LINES + 2) {
		return Math.max(1, vpHeight - 2);
	}
	return STICKY_COLLAPSED_MAX_CONTENT_LINES;
}

/**
 * Selects the active Sticky Prompt Turn and body line cap before rendering the card.
 */
export function resolveStickyTurnSelection(params: {
	readonly disposed: boolean;
	readonly enabled: boolean;
	readonly cardWidth: number;
	readonly hasContent: boolean;
	readonly activeTurn: IndexedTurn | undefined;
	readonly viewportHeight: number;
	readonly expandedIds: ReadonlySet<string>;
}): StickyTurnSelection {
	if (
		params.disposed ||
		!params.enabled ||
		params.cardWidth < 16 ||
		!params.hasContent ||
		!params.activeTurn
	) {
		return { status: "hidden" };
	}
	const isExpanded = params.expandedIds.has(params.activeTurn.id);
	return {
		status: "selected",
		activeTurn: params.activeTurn,
		isExpanded,
		maxContentLines: computeStickyMaxContentLines(params.viewportHeight, isExpanded),
	};
}

/**
 * Projects Sticky Prompt visibility, auto-mode self-overlap suppression, and upward push-off.
 */
export function projectStickyOverlayGeometry(params: {
	readonly fullHeight: number;
	readonly activeTurn: IndexedTurn | undefined;
	readonly nextTurn: IndexedTurn | undefined;
	readonly scrollTop: number;
	readonly mode: StickyDisplayMode;
}): StickyOverlayProjection {
	const fullHeight = Math.max(0, Math.floor(params.fullHeight));
	const { activeTurn, nextTurn, scrollTop, mode } = params;
	if (fullHeight === 0 || !activeTurn) {
		return {
			status: "hidden",
			fullHeight: 0,
			visibleHeight: 0,
			pushOffset: 0,
		};
	}

	/* Avoid overlapping the card's own lower rows while it is still visible in the transcript */
	if (
		mode === "auto" &&
		activeTurn.start <= scrollTop &&
		activeTurn.end - scrollTop >= fullHeight
	) {
		return {
			status: "hidden",
			fullHeight: 0,
			visibleHeight: 0,
			pushOffset: 0,
		};
	}

	const push = computeStickyPushOffset(fullHeight, scrollTop, nextTurn?.start);
	if (push.visibleHeight <= 0) {
		return {
			status: "hidden",
			fullHeight,
			visibleHeight: 0,
			pushOffset: push.pushOffset,
		};
	}

	const touchingNextTurn = nextTurn !== undefined && nextTurn.start - scrollTop <= fullHeight;
	if (touchingNextTurn && push.visibleHeight === 1) {
		return {
			status: "hidden",
			fullHeight,
			visibleHeight: 0,
			pushOffset: push.pushOffset,
		};
	}

	return {
		status: "visible",
		fullHeight,
		visibleHeight: push.visibleHeight,
		pushOffset: push.pushOffset,
		maskBottomSeparator: touchingNextTurn,
	};
}

/**
 * Materializes the final `StickyOverlayRender` slice from `StickyOverlayProjection`.
 */
export function materializeStickyOverlayRender(
	lines: readonly string[],
	width: number,
	projection: StickyOverlayProjection,
	meta: {
		readonly mode: StickyDisplayMode;
		readonly activeTurn?: IndexedTurn;
	},
): StickyOverlayRender {
	const activeTurnSpan = meta.activeTurn
		? {
				id: meta.activeTurn.id,
				index: meta.activeTurn.index,
				start: meta.activeTurn.start,
				end: meta.activeTurn.end,
				height: meta.activeTurn.height,
			}
		: undefined;

	switch (projection.status) {
		case "hidden":
			return {
				lines: projection.fullHeight > 0 ? [...lines] : [],
				visibleLines: [],
				fullHeight: projection.fullHeight,
				pushOffset: projection.pushOffset,
				mode: meta.mode,
				activeTurn: activeTurnSpan,
			};
		case "visible": {
			let visibleLines =
				projection.pushOffset > 0 ? lines.slice(projection.pushOffset) : [...lines];
			if (projection.maskBottomSeparator && visibleLines.length > 1) {
				visibleLines = [...visibleLines.slice(0, -1), " ".repeat(Math.max(0, width))];
			}
			return {
				lines: [...lines],
				visibleLines,
				fullHeight: projection.fullHeight,
				pushOffset: projection.pushOffset,
				mode: meta.mode,
				activeTurn: activeTurnSpan,
			};
		}
		default:
			return assertNeverSticky(projection);
	}
}

/**
 * Resolves a click inside the visible Sticky Prompt area: pill -> jump to Turn start -> toggle expand.
 */
export function resolveStickyClickAction(params: {
	readonly activeTurn: IndexedTurn | undefined;
	readonly visibleHeight: number;
	readonly pushOffset: number;
	readonly localX: number;
	readonly localY: number;
	readonly pillHits: readonly PromptPillHitTarget[];
	readonly wasTruncated: boolean;
	readonly isExpanded: boolean;
}): StickyClickAction {
	const {
		activeTurn,
		visibleHeight,
		pushOffset,
		localX,
		localY,
		pillHits,
		wasTruncated,
		isExpanded,
	} = params;
	if (!activeTurn || visibleHeight <= 0 || localY < 0 || localY >= visibleHeight) {
		return { kind: "none" };
	}
	const contentRowY = localY + pushOffset;
	const matchedPill = pillHits.find(
		(hit) => contentRowY === hit.y && localX >= hit.xStart && localX < hit.xEnd,
	);
	if (matchedPill) {
		return { kind: "pill", hit: matchedPill };
	}
	if (!wasTruncated && !isExpanded) {
		return { kind: "jump-turn-start", turnIndex: activeTurn.index };
	}
	return { kind: "toggle-expand", turnId: activeTurn.id };
}
