import {
	AssistantMessageComponent,
	InteractiveMode,
	SkillInvocationMessageComponent,
	ToolExecutionComponent,
	UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import {
	Spacer,
	truncateToWidth,
	visibleWidth,
	type Component,
	type Container,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { getActiveComposerEditor } from "./composer-port.ts";
import { computeOuterCanvasMargin } from "./fullscreen-layout.ts";
import { getGlobalSlot } from "./global-slot.ts";
import { getContainerChildLines } from "./host-tui-tree.ts";
import { hookMethod } from "./runtime-hooks.ts";

const SELF_MARGINED_COMPONENTS_KEY = Symbol.for("conarti.pi-ui.selfMarginedComponents");
const INSET_WRAPPERS_KEY = Symbol.for("conarti.pi-ui.hostInsetWrappers");
const COMPOSER_SLOT_OWNED_KEY = Symbol.for("conarti.pi-ui.hostMargins.composerSlotOwned.v1");

export interface HostMarginOptions {
	readonly isComposerSlotOwned?: () => boolean;
}

interface ComposerSlotOwnershipState {
	isOwned: () => boolean;
}

function getComposerSlotOwnershipState(): ComposerSlotOwnershipState {
	return getGlobalSlot<ComposerSlotOwnershipState>(COMPOSER_SLOT_OWNED_KEY, () => ({
		isOwned: () => true,
	}));
}

/**
 * Возвращает актуальный результат предиката владения слотом редактора (`editor`),
 * внедрённого из точки входа расширения без зависимости `shared` от `Slot Arbitration`.
 */
export function isHostComposerSlotOwned(): boolean {
	return getComposerSlotOwnershipState().isOwned();
}

type ContainerKind = "chat" | "document" | "editor" | "status" | "pending";

interface HostModeContainers {
	readonly documentContainer?: Container;
	readonly headerContainer?: Container;
	readonly chatContainer?: Container;
	readonly pendingMessagesContainer?: Container;
	readonly statusContainer?: Container;
	readonly editorContainer?: Container;
}

interface RenderCacheEntry {
	readonly width: number;
	readonly pad: number;
	readonly rawLines: readonly string[];
	readonly outLines: readonly string[];
}

/**
 * Помечает компонент `@conarti/pi-ui`, который уже рисует собственные внешние поля
 * `computeOuterCanvasMargin(width)` и не должен оборачиваться повторно.
 */
export function markSelfMarginedComponent<T extends object>(component: T): T {
	getGlobalSlot(SELF_MARGINED_COMPONENTS_KEY, () => new WeakSet<object>()).add(component);
	return component;
}

export function isSelfMarginedComponent(component: unknown): boolean {
	if (typeof component !== "object" || component === null) return false;
	return getGlobalSlot(SELF_MARGINED_COMPONENTS_KEY, () => new WeakSet<object>()).has(component);
}

function sameLineContents(a: readonly string[], b: readonly string[]): boolean {
	if (a === b) return true;
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i += 1) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

/**
 * Добавляет симметричные внешние поля `pad` слева и справа к отрендеренным строкам
 * с жёстким сбросом ANSI-фона перед правым полем и сохранением inline-изображений.
 */
export function insetRenderedLines(
	rawLines: readonly string[],
	innerWidth: number,
	pad: number,
): string[] {
	if (rawLines.length === 0 || pad <= 0) {
		return [...rawLines];
	}
	const margin = " ".repeat(pad);
	return rawLines.map((line) => {
		if (line.length === 0) {
			return "";
		}
		if (line.includes("\x1b_G") || line.includes("\x1b]1337;File=")) {
			return `${margin}${line}`;
		}
		const clipped = visibleWidth(line) > innerWidth ? truncateToWidth(line, innerWidth, "…") : line;
		const rightFill = " ".repeat(Math.max(0, innerWidth - visibleWidth(clipped)));
		return `${margin}${clipped}\x1b[0m${rightFill}${margin}`;
	});
}

/**
 * Переводит координаты мыши во внутреннее окно inset-компонента и проксирует событие в `inner.handleMouse`.
 * При `preserveDispatchTarget = true` сохраняет смещённый `target`/`focusTarget` для перетаскивания и фокуса.
 */
export function forwardInsetMouseEvent(
	inner: Component,
	event: TuiMouseEvent,
	pad: number,
	lastInnerWidth: number,
	preserveDispatchTarget: boolean,
): TuiMouseEventResult | undefined {
	if (typeof inner.handleMouse !== "function") {
		return undefined;
	}
	const innerWidth = Math.max(1, lastInnerWidth || Math.max(1, event.width - pad * 2));
	if (
		event.type !== "drag" &&
		event.type !== "release" &&
		(event.x < pad || event.x >= pad + innerWidth)
	) {
		return undefined;
	}
	const forwardedEvent: TuiMouseEvent = {
		...event,
		x: event.x - pad,
		width: innerWidth,
	};
	const res = inner.handleMouse(forwardedEvent);
	if (!res) return undefined;
	if (!preserveDispatchTarget) {
		if (typeof res === "object" && "target" in res) {
			const { target: _ignoredTarget, focusTarget: _ignoredFocus, ...plain } = res as TuiMouseEventResult & {
				target?: unknown;
				focusTarget?: unknown;
			};
			return plain;
		}
		return res;
	}
	if ("target" in res) {
		return res;
	}
	if (!res.handled && !res.capture && !res.focus) {
		return undefined;
	}
	return {
		...res,
		handled: true,
		...(res.focus ? { focusTarget: inner } : {}),
		target: {
			component: inner,
			originX: event.screenX - forwardedEvent.x,
			originY: event.screenY - forwardedEvent.y,
			width: forwardedEvent.width,
			height: forwardedEvent.height,
		},
	} as TuiMouseEventResult;
}

function hasSelfMarginedCustomComponent(child: object): boolean {
	if (!("customComponent" in child)) return false;
	const inner = (child as { customComponent?: unknown }).customComponent;
	return isSelfMarginedComponent(inner);
}

function hasDensityToolRenderer(child: object): boolean {
	const callComp: unknown = Reflect.get(child, "callRendererComponent");
	const resultComp: unknown = Reflect.get(child, "resultRendererComponent");
	return (
		(typeof callComp === "object" && callComp !== null && callComp.constructor?.name === "DensityLiveLines") ||
		(typeof resultComp === "object" && resultComp !== null && resultComp.constructor?.name === "DensityLiveLines")
	);
}

function hasSelfMarginedToolShell(child: ToolExecutionComponent): boolean {
	const getter: unknown = Reflect.get(child, "getRenderShell");
	return typeof getter === "function" && Reflect.apply(getter, child, []) === "self" && hasDensityToolRenderer(child);
}

function isDensityToolGroup(child: Component): boolean {
	if (child.constructor?.name !== "ToolGroupComponent") return false;
	const rows: unknown = Reflect.get(child, "rows");
	if (!Array.isArray(rows) || rows.length === 0) return false;
	const first: unknown = rows[0];
	return typeof first === "object" && first !== null && hasDensityToolRenderer(first);
}

function isAlreadyMarginedChatChild(child: Component): boolean {
	if (
		child instanceof UserMessageComponent ||
		child instanceof SkillInvocationMessageComponent ||
		child instanceof AssistantMessageComponent ||
		isDensityToolGroup(child)
	) {
		return true;
	}
	if (child instanceof ToolExecutionComponent) {
		return hasSelfMarginedToolShell(child);
	}
	return hasSelfMarginedCustomComponent(child);
}

function shouldSkipInset(
	child: Component,
	kind: ContainerKind,
	skipChildren?: ReadonlySet<Component>,
): boolean {
	if (child instanceof Spacer || isSelfMarginedComponent(child) || skipChildren?.has(child)) {
		return true;
	}
	if (kind === "chat") {
		return isAlreadyMarginedChatChild(child);
	}
	if (kind === "editor") {
		return child === getActiveComposerEditor();
	}
	if (kind === "status") {
		return child.constructor?.name === "IdleStatus";
	}
	return false;
}

/**
 * Прозрачная обёртка дефолтных компонентов хоста Pi, применяющая внешние поля
 * `computeOuterCanvasMargin(width)` с референциальным кэшем (ADR-0008) и трансляцией координат мыши.
 */
class InsetHostComponent implements Component {
	private lastPad = 0;
	private lastInnerWidth = 0;
	private renderCache: RenderCacheEntry | undefined;

	constructor(readonly inner: Component) {
		markSelfMarginedComponent(this);
	}

	invalidate(): void {
		this.renderCache = undefined;
		this.inner.invalidate?.();
	}

	render(width: number): readonly string[] {
		const pad = computeOuterCanvasMargin(width);
		const innerWidth = Math.max(1, width - pad * 2);
		this.lastPad = pad;
		this.lastInnerWidth = innerWidth;

		const rawLines = this.inner.render(innerWidth);
		if (pad === 0) {
			this.renderCache = undefined;
			return rawLines;
		}
		const prev = this.renderCache;
		if (
			prev &&
			prev.width === width &&
			prev.pad === pad &&
			sameLineContents(prev.rawLines, rawLines)
		) {
			return prev.outLines;
		}
		const outLines = insetRenderedLines(rawLines, innerWidth, pad);
		this.renderCache = { width, pad, rawLines, outLines };
		return outLines;
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		return forwardInsetMouseEvent(this.inner, event, this.lastPad, this.lastInnerWidth, true);
	}
}

function getOrCreateInsetWrapper(child: Component): InsetHostComponent {
	const cache = getGlobalSlot(INSET_WRAPPERS_KEY, () => new WeakMap<Component, InsetHostComponent>());
	let wrapped = cache.get(child);
	if (!wrapped) {
		wrapped = new InsetHostComponent(child);
		cache.set(child, wrapped);
	}
	return wrapped;
}

function buildInsetChildren(
	children: readonly Component[],
	kind: ContainerKind,
	skipChildren?: ReadonlySet<Component>,
): Component[] | undefined {
	let changed = false;
	const next: Component[] = new Array<Component>(children.length);
	for (let i = 0; i < children.length; i += 1) {
		const child = children[i]!;
		if (shouldSkipInset(child, kind, skipChildren)) {
			next[i] = child;
		} else {
			next[i] = getOrCreateInsetWrapper(child);
			changed = true;
		}
	}
	return changed ? next : undefined;
}

function bindHostContainerMargins(
	container: Container | undefined,
	kind: ContainerKind,
	skipChildren?: ReadonlySet<Component>,
): void {
	if (!container) return;

	hookMethod(container, "render", `hostMargins.${kind}.render`, (self, args, original) => {
		if (kind === "editor" && !isHostComposerSlotOwned()) {
			return original.apply(self, args);
		}
		const hostContainer = self as Container;
		const originalChildren = hostContainer.children;
		const wrapped = buildInsetChildren(originalChildren, kind, skipChildren);
		if (!wrapped) {
			return original.apply(self, args);
		}
		hostContainer.children = wrapped;
		try {
			return original.apply(self, args);
		} finally {
			hostContainer.children = originalChildren;
		}
	});

	hookMethod(container, "handleMouse", `hostMargins.${kind}.mouse`, (self, args, original) => {
		const hostContainer = self as Container;
		const event = args[0] as { width?: number } | undefined;
		const cachedLines = getContainerChildLines(hostContainer);
		if (
			typeof event?.width === "number" &&
			cachedLines?.width !== event.width &&
			(kind !== "editor" || isHostComposerSlotOwned())
		) {
			hostContainer.render(event.width);
		}
		return original.apply(self, args);
	});
}

function bindModeContainers(mode: unknown): void {
	if (typeof mode !== "object" || mode === null) return;
	const containers = mode as HostModeContainers;
	bindHostContainerMargins(containers.chatContainer, "chat");
	const documentSkip = new Set<Component>();
	if (containers.headerContainer) documentSkip.add(containers.headerContainer);
	if (containers.chatContainer) documentSkip.add(containers.chatContainer);
	bindHostContainerMargins(containers.documentContainer, "document", documentSkip);
	bindHostContainerMargins(containers.pendingMessagesContainer, "pending");
	bindHostContainerMargins(containers.statusContainer, "status");
	bindHostContainerMargins(containers.editorContainer, "editor");
}

/**
 * Привязывает внешние поля к `chatContainer` до подписки `silent`/`groups`,
 * чтобы порядок обёрток гарантировал сокрытие notices в silent-режиме и группировку тулов.
 */
export function bindChatContainerMargins(chatContainer: Container | undefined): void {
	bindHostContainerMargins(chatContainer, "chat");
}

/**
 * Устанавливает единые симметричные внешние поля `x = 2 .. width - 3` для дефолтных
 * компонентов Pi во всех основных контейнерах `InteractiveMode`.
 */
export function installHostComponentMargins(options?: HostMarginOptions): void {
	if (options?.isComposerSlotOwned) {
		getComposerSlotOwnershipState().isOwned = options.isComposerSlotOwned;
	}
	const modeProto = (InteractiveMode as { prototype?: object } | undefined)?.prototype;
	if (!modeProto) return;

	for (const methodName of ["init", "setCustomEditorComponent", "showSelector", "showStatusIndicator"] as const) {
		hookMethod(modeProto, methodName, `hostMargins.bind.${methodName}`, (self, args, original) => {
			bindModeContainers(self);
			return original.apply(self, args);
		});
	}
}
