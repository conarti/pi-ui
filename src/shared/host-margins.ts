import {
	AssistantMessageComponent,
	InteractiveMode,
	SkillInvocationMessageComponent,
	ToolExecutionComponent,
	UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import {
	Container,
	isFocusable,
	Spacer,
	Text,
	truncateToWidth,
	visibleWidth,
	type Component,
	type Focusable,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { getActiveComposerEditor } from "./composer-port.ts";
import { getGlobalSlot } from "./global-slot.ts";
import { getContainerChildLines } from "./host-tui-tree.ts";
import { hookMethod } from "./runtime-hooks.ts";

export const OUTER_CANVAS_MARGIN = 2;

export function computeOuterCanvasMargin(width: number): number {
	/* With two-column outer margins, the Composer frame still needs at least nine inner columns. */
	return width >= 13 ? OUTER_CANVAS_MARGIN : 0;
}

const SELF_MARGINED_COMPONENTS_KEY = Symbol.for("conarti.pi-ui.selfMarginedComponents");
const INSET_WRAPPERS_KEY = Symbol.for("conarti.pi-ui.hostInsetWrappers");
const STRING_ARRAY_WIDGETS_KEY = Symbol.for("conarti.pi-ui.stringArrayWidgets");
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
 * Returns the current result of the editor slot ownership predicate (`editor`),
 * injected from the extension entry point without coupling `shared` to `Slot Arbitration`.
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
	readonly extensionWidgetsAbove?: Map<string, Component>;
	readonly extensionWidgetsBelow?: Map<string, Component>;
}

interface RenderCacheEntry {
	readonly width: number;
	readonly pad: number;
	readonly rawLines: readonly string[];
	readonly outLines: readonly string[];
}

/**
 * Marks a `@conarti/pi-ui` component that already renders its own outer margins
 * via `computeOuterCanvasMargin(width)` and must not be wrapped again.
 */
export function markSelfMarginedComponent<T extends object>(component: T): T {
	getGlobalSlot(SELF_MARGINED_COMPONENTS_KEY, () => new WeakSet<object>()).add(component);
	return component;
}

function isSelfMarginedComponent(component: unknown): boolean {
	if (typeof component !== "object" || component === null) return false;
	return getGlobalSlot(SELF_MARGINED_COMPONENTS_KEY, () => new WeakSet<object>()).has(component);
}

function getStringArrayWidgets(): WeakSet<object> {
	return getGlobalSlot(STRING_ARRAY_WIDGETS_KEY, () => new WeakSet<object>());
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
 * Adds symmetric outer margins `pad` on the left and right of rendered lines,
 * resetting ANSI backgrounds before the right margin while preserving inline images.
 */
function insetRenderedLines(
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
 * Translates mouse coordinates into an inset component's inner viewport and forwards the event to `inner.handleMouse`.
 * When `preserveDispatchTarget = true`, keeps the shifted `target`/`focusTarget` for dragging and focus.
 */
function forwardInsetMouseEvent(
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

interface CachedToolShellState {
	readonly toolDef: unknown;
	readonly callComp: unknown;
	readonly resultComp: unknown;
	readonly selfMargined: boolean;
}

const toolShellMarginCache = new WeakMap<ToolExecutionComponent, CachedToolShellState>();

function hasSelfMarginedToolShell(child: ToolExecutionComponent): boolean {
	const toolDef: unknown = Reflect.get(child, "toolDefinition");
	const callComp: unknown = Reflect.get(child, "callRendererComponent");
	const resultComp: unknown = Reflect.get(child, "resultRendererComponent");
	const cached = toolShellMarginCache.get(child);
	if (
		cached &&
		cached.toolDef === toolDef &&
		cached.callComp === callComp &&
		cached.resultComp === resultComp
	) {
		return cached.selfMargined;
	}
	const getter: unknown = Reflect.get(child, "getRenderShell");
	const selfMargined =
		typeof getter === "function" &&
		Reflect.apply(getter, child, []) === "self" &&
		hasDensityToolRenderer(child);
	toolShellMarginCache.set(child, { toolDef, callComp, resultComp, selfMargined });
	return selfMargined;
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

abstract class BaseInsetComponent implements Component {
	protected lastPad = 0;
	protected lastInnerWidth = 0;

	constructor(readonly inner: Component) {
		markSelfMarginedComponent(this);
	}

	protected abstract computePad(width: number): number;
	protected abstract readonly preserveDispatchTarget: boolean;

	protected computeInsetMetrics(width: number): { readonly pad: number; readonly innerWidth: number } {
		const pad = this.computePad(width);
		const innerWidth = Math.max(1, width - pad * 2);
		this.lastPad = pad;
		this.lastInnerWidth = innerWidth;
		return { pad, innerWidth };
	}

	invalidate(): void {
		this.inner.invalidate?.();
	}

	abstract render(width: number): readonly string[];

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		return forwardInsetMouseEvent(
			this.inner,
			event,
			this.lastPad,
			this.lastInnerWidth,
			this.preserveDispatchTarget,
		);
	}
}

/**
 * Transparent wrapper for default Pi host components that applies outer margins
 * `computeOuterCanvasMargin(width)` with a referential cache (ADR-0008) and mouse coordinate translation.
 */
class InsetHostComponent extends BaseInsetComponent {
	protected readonly preserveDispatchTarget = true;
	private renderCache: RenderCacheEntry | undefined;

	protected computePad(width: number): number {
		return computeOuterCanvasMargin(width);
	}

	override invalidate(): void {
		this.renderCache = undefined;
		super.invalidate();
	}

	render(width: number): readonly string[] {
		const { pad, innerWidth } = this.computeInsetMetrics(width);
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

interface CachedInsetList {
	readonly source: readonly Component[];
	readonly skipFlags: readonly boolean[];
	readonly wrapped: Component[] | undefined;
}

function matchesCachedInsetList(
	cache: CachedInsetList | undefined,
	children: readonly Component[],
	kind: ContainerKind,
	skipChildren?: ReadonlySet<Component>,
): boolean {
	if (!cache || cache.source.length !== children.length) return false;
	for (let i = 0; i < children.length; i += 1) {
		const child = children[i]!;
		if (child !== cache.source[i]) return false;
		if (
			(kind === "editor" || child instanceof ToolExecutionComponent) &&
			shouldSkipInset(child, kind, skipChildren) !== cache.skipFlags[i]
		) {
			return false;
		}
	}
	return true;
}

function createCachedInsetList(
	children: readonly Component[],
	kind: ContainerKind,
	skipChildren?: ReadonlySet<Component>,
): CachedInsetList {
	let changed = false;
	const source = [...children];
	const skipFlags = new Array<boolean>(children.length);
	const next = new Array<Component>(children.length);
	for (let i = 0; i < children.length; i += 1) {
		const child = children[i]!;
		const skip = shouldSkipInset(child, kind, skipChildren);
		skipFlags[i] = skip;
		if (skip) {
			next[i] = child;
		} else {
			next[i] = getOrCreateInsetWrapper(child);
			changed = true;
		}
	}
	return { source, skipFlags, wrapped: changed ? next : undefined };
}

function bindHostContainerMargins(
	container: Container | undefined,
	kind: ContainerKind,
	skipChildren?: ReadonlySet<Component>,
): void {
	if (!container) return;
	let insetCache: CachedInsetList | undefined;

	hookMethod(container, "render", `hostMargins.${kind}.render`, (self, args, original) => {
		if (kind === "editor" && !isHostComposerSlotOwned()) {
			return original.apply(self, args);
		}
		const hostContainer = self as Container;
		const originalChildren = hostContainer.children;
		if (!matchesCachedInsetList(insetCache, originalChildren, kind, skipChildren)) {
			insetCache = createCachedInsetList(originalChildren, kind, skipChildren);
		}
		const wrapped = insetCache!.wrapped;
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

function computeWidgetSidePadding(width: number): number {
	const outerPad = computeOuterCanvasMargin(width);
	return outerPad > 0 && width >= 16 ? outerPad + 2 : outerPad;
}

function normalizeHostStringArrayWidget(component: Component): void {
	if (!(component instanceof Container)) return;
	if (
		!getStringArrayWidgets().has(component) &&
		!(component.children.length > 0 && component.children.every((child) => child instanceof Text))
	) {
		return;
	}
	for (const child of component.children) {
		if (child instanceof Text) {
			child.setPaddingX(0);
		}
	}
}

class InsetExtensionWidgetComponent extends BaseInsetComponent implements Focusable {
	protected readonly preserveDispatchTarget = false;

	protected computePad(width: number): number {
		return computeWidgetSidePadding(width);
	}

	get focused(): boolean {
		return isFocusable(this.inner) ? this.inner.focused : false;
	}

	set focused(value: boolean) {
		if (isFocusable(this.inner)) {
			this.inner.focused = value;
		}
	}

	render(width: number): string[] {
		const { pad, innerWidth } = this.computeInsetMetrics(width);
		const rawLines = this.inner.render(innerWidth);
		return insetRenderedLines(rawLines, innerWidth, pad);
	}

	handleInput(data: string): void {
		this.inner.handleInput?.(data);
	}
}

function handleSetExtensionWidget(
	self: unknown,
	args: unknown[],
	original: (...callArgs: unknown[]) => unknown,
): unknown {
	const result = original.apply(self, args);
	const [key, content, options] = args as [
		string,
		unknown,
		{ placement?: "aboveEditor" | "belowEditor" } | undefined,
	];
	if (Array.isArray(content)) {
		const mode = self as HostModeContainers;
		const targetMap =
			options?.placement === "belowEditor"
				? mode.extensionWidgetsBelow
				: mode.extensionWidgetsAbove;
		const created = targetMap?.get(key);
		if (created && typeof created === "object") {
			getStringArrayWidgets().add(created);
		}
	}
	return result;
}

function handleRenderWidgetContainer(
	self: unknown,
	args: unknown[],
	original: (...callArgs: unknown[]) => unknown,
): unknown {
	if (!isHostComposerSlotOwned()) {
		return original.apply(self, args);
	}
	const [container, widgets, spacerWhenEmpty, leadingSpacer] = args as [
		Container,
		Map<string, Component>,
		boolean,
		boolean,
	];
	container.clear();
	if (widgets.size === 0) {
		if (spacerWhenEmpty) {
			container.addChild(new Spacer(1));
		}
		return undefined;
	}
	if (leadingSpacer) {
		container.addChild(new Spacer(1));
	}
	for (const component of widgets.values()) {
		normalizeHostStringArrayWidget(component);
		container.addChild(
			component instanceof InsetExtensionWidgetComponent || isSelfMarginedComponent(component)
				? component
				: new InsetExtensionWidgetComponent(component),
		);
	}
	return undefined;
}

/**
 * Idempotently installs symmetric outer canvas margins (`x = 2 .. width - 3`) across
 * default Pi host containers (`chat`, `document`, `pending`, `status`, `editor`) and
 * `aboveEditor` / `belowEditor` extension widgets from initial session startup.
 */
export function installHostMargins(options?: HostMarginOptions): void {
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

	hookMethod(
		modeProto,
		"setExtensionWidget",
		"hostMargins.tagStringArrayWidget",
		handleSetExtensionWidget,
		[Symbol.for("conarti.pi-ui.hook.chrome.tagStringArrayWidget")],
	);

	hookMethod(
		modeProto,
		"renderWidgetContainer",
		"hostMargins.insetExtensionWidgets",
		handleRenderWidgetContainer,
		[Symbol.for("conarti.pi-ui.hook.chrome.insetExtensionWidgets")],
	);
}
