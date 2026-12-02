import {
	computeStickyPushOffset,
	type StickyOverlayRender,
} from "../../shared/fullscreen-layout.ts";
import {
	selectStickyTurn,
	type IndexedTurn,
	type StickyDisplayMode,
} from "../../shared/turn-viewport.ts";
import type { PromptPillHitTarget } from "../transcript/index.ts";

export const STICKY_COLLAPSED_MAX_CONTENT_LINES = 3;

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
 * Удаляет из набора развёрнутых промптов ID карточек, которые больше не смонтированы в текущей ветке.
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
 * Находит текущий смонтированный Turn на или выше `scrollTop` (либо первый смонтированный).
 */
export function resolveStickyReferenceTurn(
	turns: readonly IndexedTurn[],
	scrollTop: number,
): IndexedTurn | undefined {
	const mounted = turns.filter((turn) => turn.mounted);
	if (mounted.length === 0) return undefined;
	return mounted.findLast((turn) => turn.start <= scrollTop) ?? mounted[0];
}

/**
 * Находит соседний смонтированный Turn слева (`prev`) или справа (`next`) от опорного.
 */
export function findAdjacentMountedTurn(
	turns: readonly IndexedTurn[],
	fromTurn: IndexedTurn | undefined,
	direction: "prev" | "next",
): IndexedTurn | undefined {
	if (!fromTurn) return undefined;
	if (direction === "prev") {
		for (let i = fromTurn.index - 1; i >= 0; i -= 1) {
			if (turns[i]?.mounted) return turns[i];
		}
		return undefined;
	}
	for (let i = fromTurn.index + 1; i < turns.length; i += 1) {
		if (turns[i]?.mounted) return turns[i];
	}
	return undefined;
}

/**
 * Вычисляет лимит строк текста для свёрнутого или развёрнутого Sticky Prompt с учётом высоты вьюпорта.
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
 * Чистый выбор активного Turn и параметров свёртывания перед рендером карточки Sticky Prompt.
 */
export function resolveStickyTurnSelection(params: {
	readonly disposed: boolean;
	readonly enabled: boolean;
	readonly cardWidth: number;
	readonly hasContent: boolean;
	readonly turns: readonly IndexedTurn[];
	readonly scrollTop: number;
	readonly viewportHeight: number;
	readonly mode: StickyDisplayMode;
	readonly expandedIds: ReadonlySet<string>;
}): StickyTurnSelection {
	if (params.disposed || !params.enabled || params.cardWidth < 16 || !params.hasContent) {
		return { status: "hidden" };
	}
	const activeTurn = selectStickyTurn(params.turns, params.scrollTop, params.mode);
	if (!activeTurn) {
		return { status: "hidden" };
	}
	const isExpanded = params.expandedIds.has(activeTurn.id);
	return {
		status: "selected",
		activeTurn,
		isExpanded,
		maxContentLines: computeStickyMaxContentLines(params.viewportHeight, isExpanded),
	};
}

/**
 * Чистая геометрическая проекция отрендеренных строк Sticky Prompt с учётом самоперекрытия
 * длинных карточек и выталкивания следующим Turn (ADR-0002, ADR-0010).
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

	/* Пока сама карточка промпта в ленте ещё занимает не меньше строк, чем Sticky Prompt,
	 * не рисуем усечённую плашку поверх её собственной нижней части */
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

	const touchingNextTurn =
		nextTurn !== undefined && nextTurn.start - scrollTop <= fullHeight;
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
 * Формирует итоговый срез строк `StickyOverlayRender` по чистой проекции `StickyOverlayProjection`.
 */
export function materializeStickyOverlayRender(
	lines: readonly string[],
	width: number,
	projection: StickyOverlayProjection,
): StickyOverlayRender {
	switch (projection.status) {
		case "hidden":
			return {
				lines: projection.fullHeight > 0 ? [...lines] : [],
				visibleLines: [],
				fullHeight: projection.fullHeight,
				pushOffset: projection.pushOffset,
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
			};
		}
		default:
			return assertNeverSticky(projection);
	}
}

/**
 * Чистый резолвер клика внутри видимой области Sticky Prompt: чип -> прыжок к началу -> разворот.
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
	const { activeTurn, visibleHeight, pushOffset, localX, localY, pillHits, wasTruncated, isExpanded } =
		params;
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
