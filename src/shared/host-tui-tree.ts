import { Container, ScrollView, type Component, type TUI } from "@earendil-works/pi-tui";

export interface LayoutRect {
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
}

export interface LayoutBoxNode {
	readonly component: unknown;
	readonly rect: LayoutRect;
	readonly clip: LayoutRect;
	readonly children?: readonly LayoutBoxNode[];
	readonly scrollView?: ScrollView;
	readonly scrollContentLines?: readonly string[];
}

export interface VisibleOverlayEntry {
	readonly component?: Component;
}

export interface RenderedOverlayLayout {
	readonly entry?: VisibleOverlayEntry;
	readonly col: number;
	readonly row: number;
	readonly width: number;
	readonly height: number;
}

export interface ContainerChildLinesLayout {
	readonly width: number;
	readonly children: readonly Component[];
	readonly parts: readonly (readonly string[])[];
	readonly lines: readonly string[];
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function entryComponentOf(item: unknown): unknown {
	const entry: unknown = isObjectRecord(item) ? Reflect.get(item, "entry") : undefined;
	return isObjectRecord(entry) ? Reflect.get(entry, "component") : undefined;
}

function isRenderedOverlayLayout(value: unknown): value is RenderedOverlayLayout {
	if (!isObjectRecord(value)) return false;
	return (
		typeof value.col === "number" &&
		typeof value.row === "number" &&
		typeof value.width === "number" &&
		typeof value.height === "number"
	);
}

function isContainerChildLinesLayout(value: unknown): value is ContainerChildLinesLayout {
	return (
		isObjectRecord(value) &&
		typeof value.width === "number" &&
		Array.isArray(value.children) &&
		Array.isArray(value.parts) &&
		Array.isArray(value.lines)
	);
}

function isLayoutRect(value: unknown): value is LayoutRect {
	return (
		isObjectRecord(value) &&
		typeof value.x === "number" &&
		typeof value.y === "number" &&
		typeof value.width === "number" &&
		typeof value.height === "number"
	);
}

function isLayoutBoxNode(value: unknown): value is LayoutBoxNode {
	return isObjectRecord(value) && isLayoutRect(value.rect);
}

function isPlainContainer(value: unknown): value is Container {
	return (
		isObjectRecord(value) &&
		Array.isArray(value.children) &&
		(value.constructor === Container || value.constructor?.name === "Container")
	);
}

function isContainerLike(value: unknown): value is Container {
	return isObjectRecord(value) && Array.isArray(value.children);
}

function resolveContainerCandidate(candidate: unknown): Container | undefined {
	if (!isContainerLike(candidate)) return undefined;
	const last: unknown = candidate.children.at(-1);
	return isPlainContainer(last) ? last : candidate;
}

function searchLayoutNodeScreenY(node: unknown, target: object): number | undefined {
	if (!isObjectRecord(node)) return undefined;
	const rect: unknown = Reflect.get(node, "rect");
	if (Reflect.get(node, "component") === target && isObjectRecord(rect) && typeof rect.y === "number") {
		return rect.y;
	}
	const children: unknown = Reflect.get(node, "children");
	if (!Array.isArray(children)) return undefined;
	for (const child of children) {
		const found = searchLayoutNodeScreenY(child, target);
		if (found !== undefined) return found;
	}
	return undefined;
}

/**
 * Разворачивает Proxy-ссылку `InteractiveMode` (`this.ui`) до текущего рендерера (`this.renderer`),
 * чтобы `WeakMap` и проверки идентичности совпадали с `self` внутри прототипных хуков `TuiAltScreen`.
 */
export function unwrapHostTui<T>(tui: T): T {
	if (!isObjectRecord(tui)) return tui;
	const valueOfFn: unknown = Reflect.get(tui, "valueOf");
	if (typeof valueOfFn === "function") {
		const unwrapped: unknown = Reflect.apply(valueOfFn, tui, []);
		if (isObjectRecord(unwrapped)) {
			return unwrapped as T;
		}
	}
	return tui;
}

export function isSameHostTui(a: unknown, b: unknown): boolean {
	if (!a || !b) return false;
	return a === b || unwrapHostTui(a) === unwrapHostTui(b);
}

export function getFocusedHostComponent(tui: TUI | undefined): Component | null | undefined {
	if (!tui) return undefined;
	const renderer: unknown = unwrapHostTui(tui);
	if (!isObjectRecord(renderer)) return undefined;
	const fn: unknown = Reflect.get(renderer, "getFocusedComponent");
	if (typeof fn !== "function") return undefined;
	const focused: unknown = Reflect.apply(fn, renderer, []);
	return focused === null || isObjectRecord(focused) ? (focused as Component | null) : undefined;
}

/**
 * Возвращает корневой узел дерева раскладки последнего отрендеренного кадра хоста (`currentLayout.root`).
 */
export function readLayoutRoot(tui: unknown): LayoutBoxNode | undefined {
	if (!tui) return undefined;
	const renderer: unknown = unwrapHostTui(tui);
	if (!isObjectRecord(renderer)) return undefined;
	const currentLayout: unknown = Reflect.get(renderer, "currentLayout");
	if (!isObjectRecord(currentLayout)) return undefined;
	const root: unknown = Reflect.get(currentLayout, "root");
	return isLayoutBoxNode(root) ? root : undefined;
}

/**
 * Определяет верхнюю экранную строку смонтированного TUI-узла через дерево текущего кадра хоста.
 */
export function resolveComponentScreenY(tui: TUI | undefined, target: object): number | undefined {
	if (!tui) return undefined;
	return searchLayoutNodeScreenY(readLayoutRoot(tui), target);
}

export function findScrollViewLayoutBox(
	box: LayoutBoxNode | undefined,
	scroll: unknown,
): LayoutBoxNode | undefined {
	if (!box) return undefined;
	if (box.scrollView === scroll || box.component === scroll) return box;
	for (const child of box.children ?? []) {
		const found = findScrollViewLayoutBox(child, scroll);
		if (found) return found;
	}
	return undefined;
}

export function findPrimaryScroll(component: Component | undefined): ScrollView | undefined {
	if (!component) return undefined;
	if (component instanceof ScrollView) return component.primary ? component : undefined;
	if (component instanceof Container) {
		for (const child of component.children) {
			const found = findPrimaryScroll(child);
			if (found) return found;
		}
	}
	return undefined;
}

/**
 * Разрешает контейнер сообщений транскрипта как в fullscreen (`ScrollView`),
 * так и в обычном (`regular`) режиме вложенного документа Pi (`[header, ..., chatContainer]`).
 */
export function findChatContainer(tui: unknown, scroll?: ScrollView): Container | undefined {
	const scrollChild: unknown = isObjectRecord(scroll) ? Reflect.get(scroll, "child") : undefined;
	const fromScroll = resolveContainerCandidate(scrollChild);
	if (fromScroll) return fromScroll;

	const renderer: unknown = unwrapHostTui(tui);
	const rootChildren: unknown = isObjectRecord(renderer) ? Reflect.get(renderer, "children") : undefined;
	return resolveContainerCandidate(Array.isArray(rootChildren) ? rootChildren[0] : undefined);
}

export function getRenderedOverlayLayouts(tui: unknown): readonly RenderedOverlayLayout[] {
	if (!tui) return [];
	const renderer: unknown = unwrapHostTui(tui);
	if (!isObjectRecord(renderer)) return [];
	const layouts: unknown = Reflect.get(renderer, "renderedOverlayLayouts");
	if (!Array.isArray(layouts)) return [];
	const out: RenderedOverlayLayout[] = [];
	for (const item of layouts) {
		if (isRenderedOverlayLayout(item)) {
			out.push(item);
		}
	}
	return out;
}

export function findRenderedOverlayRect(
	tui: unknown,
	component: Component,
): { readonly col: number; readonly row: number; readonly width: number; readonly height: number } | undefined {
	for (const item of getRenderedOverlayLayouts(tui)) {
		if (entryComponentOf(item) === component) {
			return { col: item.col, row: item.row, width: item.width, height: item.height };
		}
	}
	return undefined;
}

export function isCoveredByRenderedOverlay(tui: unknown, screenX: number, screenY: number): boolean {
	const layouts = getRenderedOverlayLayouts(tui);
	for (let i = layouts.length - 1; i >= 0; i -= 1) {
		const layout = layouts[i]!;
		if (
			screenX >= layout.col &&
			screenX < layout.col + layout.width &&
			screenY >= layout.row &&
			screenY < layout.row + layout.height
		) {
			return true;
		}
	}
	return false;
}

/**
 * Синхронно удаляет скрытый компонент из `renderedOverlayLayouts`, чтобы следующий клик
 * в том же кадре не попал в уже закрытый `Hover Popup`.
 */
export function pruneComponentFromRenderedOverlays(
	tui: unknown,
	component: Component | undefined,
): void {
	if (!tui || !component) return;
	const renderer: unknown = unwrapHostTui(tui);
	if (!isObjectRecord(renderer)) return;
	const layouts: unknown = Reflect.get(renderer, "renderedOverlayLayouts");
	if (!Array.isArray(layouts)) return;
	Reflect.set(
		renderer,
		"renderedOverlayLayouts",
		layouts.filter((item) => entryComponentOf(item) !== component),
	);
}

export function getTopmostVisibleOverlay(tui: unknown): VisibleOverlayEntry | undefined {
	if (!tui) return undefined;
	const renderer: unknown = unwrapHostTui(tui);
	if (!isObjectRecord(renderer)) return undefined;
	const fn: unknown = Reflect.get(renderer, "getTopmostVisibleOverlay");
	if (typeof fn !== "function") return undefined;
	const result: unknown = Reflect.apply(fn, renderer, []);
	return isObjectRecord(result) ? (result as VisibleOverlayEntry) : undefined;
}

export function pruneOrphanedProbeOverlays(tui: TUI, preserveLast: boolean): void {
	const renderer: unknown = unwrapHostTui(tui);
	if (!isObjectRecord(renderer)) return;
	const stack: unknown = Reflect.get(renderer, "overlayStack");
	if (!Array.isArray(stack)) return;
	const isVisibleFn: unknown = Reflect.get(renderer, "isOverlayVisible");
	for (let i = stack.length - 1; i >= 0; i -= 1) {
		const entry: unknown = stack[i];
		const options: unknown = isObjectRecord(entry) ? Reflect.get(entry, "options") : undefined;
		const isNonCapturing = isObjectRecord(options) && Boolean(Reflect.get(options, "nonCapturing"));
		if (!isNonCapturing) continue;
		const isVisible =
			typeof isVisibleFn === "function" ? Boolean(Reflect.apply(isVisibleFn, renderer, [entry])) : false;
		if (!isVisible) {
			if (preserveLast && i === stack.length - 1) continue;
			stack.splice(i, 1);
		}
	}
}

export function getContainerChildLines(
	node: Container | undefined,
): ContainerChildLinesLayout | undefined {
	if (!node) return undefined;
	const layout: unknown = Reflect.get(node, "childLines");
	return isContainerChildLinesLayout(layout) ? layout : undefined;
}
