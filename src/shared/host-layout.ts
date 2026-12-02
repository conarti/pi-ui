import type { TUI } from "@earendil-works/pi-tui";
import { unwrapHostTui } from "./host-runtime.ts";

interface LayoutTreeNodeShape {
	readonly component?: unknown;
	readonly rect?: { readonly y?: unknown };
	readonly children?: readonly unknown[];
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value && typeof value === "object");
}

function searchLayoutNodeScreenY(node: unknown, target: object): number | undefined {
	if (!isObjectRecord(node)) return undefined;
	const typed = node as LayoutTreeNodeShape;
	if (
		typed.component === target &&
		isObjectRecord(typed.rect) &&
		typeof typed.rect.y === "number"
	) {
		return typed.rect.y;
	}
	if (!Array.isArray(typed.children)) return undefined;
	for (const child of typed.children) {
		const found = searchLayoutNodeScreenY(child, target);
		if (found !== undefined) return found;
	}
	return undefined;
}

/**
 * Определяет верхнюю экранную строку смонтированного TUI-узла через дерево текущего кадра хоста.
 */
export function resolveComponentScreenY(tui: TUI | undefined, target: object): number | undefined {
	if (!tui) return undefined;
	const renderer: unknown = unwrapHostTui(tui);
	if (!isObjectRecord(renderer)) return undefined;
	const currentLayout = renderer.currentLayout;
	if (!isObjectRecord(currentLayout)) return undefined;
	return searchLayoutNodeScreenY(currentLayout.root, target);
}
