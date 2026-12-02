import type {
	ExtensionContext,
	ExtensionShortcut,
	ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import { getGlobalSlot } from "../../shared/global-slot.ts";
import { getActiveHostRuntime } from "../../shared/host-runtime.ts";
import { t } from "../../shared/i18n.ts";
import { hasBlockingModalOverlay } from "../../shared/modal-card.ts";
import { loadPiUiUserConfig, updatePiUiUserConfig } from "../../shared/pi-ui-config.ts";
import { requestRender } from "../../shared/ui-action-bridge.ts";
import {
	PI_UI_OWNER_ID,
	SINGLETON_UI_SLOTS,
	buildContendedSlotSnapshots,
	deriveExtensionOwnerId,
	isBuiltinExtension,
	isPiUiExtension,
	isSingletonSlot,
	normalizeSlotOwnerId,
	type ContendedSlotSnapshot,
	type LocallyDispatchedShortcut,
	type RunnerExtensionRecord,
	type RunnerLike,
	type SingletonUiSlot,
	type SlotArbitrationPromptMode,
	type SlotOwnershipChangeListener,
} from "./capabilities.ts";
import { openSlotArbitrationDialog } from "./modal.ts";
import {
	dispatchLocalContendedShortcut,
	resolveContendedCommands,
	resolveContendedRenderer,
	resolveContendedShortcuts,
	resolveContendedToolRenderers,
	wrapExtensionEntryPoints,
	type NamedResolutionContext,
} from "./named-resolution.ts";
import {
	getRunnerExtensions,
	installRunnerAdapterHooks,
	neutralizeRunnerExtensions,
	type RunnerArbitrationDelegate,
} from "./runner-adapter.ts";
import { isSupersededExtension, isSupersededWidget } from "./superseded-extensions.ts";

interface RawUiSlotMethods {
	setFooter?: ExtensionUIContext["setFooter"];
	setHeader?: ExtensionUIContext["setHeader"];
	setEditorComponent?: ExtensionUIContext["setEditorComponent"];
	setWorkingIndicator?: ExtensionUIContext["setWorkingIndicator"];
	getEditorComponent?: ExtensionUIContext["getEditorComponent"];
}

type EditorFactory = NonNullable<ReturnType<ExtensionUIContext["getEditorComponent"]>>;
type EditorProbe = { ownerId: string; delegated?: ReturnType<EditorFactory> };

interface ArbitrationGlobalState {
	readonly controllers: WeakMap<object, SessionArbitrationController>;
	activeController?: SessionArbitrationController;
	readonly ownershipListeners: Map<string, SlotOwnershipChangeListener>;
}

const SLOT_ARBITRATION_STATE_KEY = Symbol.for("conarti.pi-ui.slot-arbitration.state.v1");

function getArbitrationState(): ArbitrationGlobalState {
	return getGlobalSlot<ArbitrationGlobalState>(SLOT_ARBITRATION_STATE_KEY, () => ({
		controllers: new WeakMap(),
		ownershipListeners: new Map(),
	}));
}

function notifyOwnershipListeners(slotId: string, ownerId: string): void {
	for (const listener of getArbitrationState().ownershipListeners.values()) {
		try {
			listener(slotId, ownerId);
		} catch {
			/* Ошибка одного слушателя не должна срывать переключение слотов */
		}
	}
}

function isPromiseLike(value: unknown): value is Promise<unknown> {
	return (
		typeof value === "object" &&
		value !== null &&
		typeof (value as { finally?: unknown }).finally === "function"
	);
}

function getOrInitWeakEntry<K extends object, V>(map: WeakMap<K, V>, key: K, create: () => V): V {
	let entry = map.get(key);
	if (!entry) {
		entry = create();
		map.set(key, entry);
	}
	return entry;
}

class SessionArbitrationController {
	private rawSlots: RawUiSlotMethods = {};
	private readonly ownerIdsByExt = new WeakMap<RunnerExtensionRecord, string>();
	private readonly extsByOwnerId = new Map<string, RunnerExtensionRecord>();
	private readonly wrappedExtensions = new WeakSet<RunnerExtensionRecord>();
	private readonly wrappedCtxCache = new WeakMap<
		object,
		WeakMap<RunnerExtensionRecord, ExtensionContext>
	>();
	private readonly ownerUiCache = new WeakMap<
		ExtensionUIContext,
		Map<string, ExtensionUIContext>
	>();

	private readonly singletonCandidates: Record<SingletonUiSlot, Map<string, unknown>> = {
		footer: new Map(),
		header: new Map(),
		editor: new Map(),
		workingIndicator: new Map(),
	};

	private readonly appliedSingletonOwners: Partial<Record<SingletonUiSlot, string>> = {};
	private readonly appliedSingletonValues: Partial<Record<SingletonUiSlot, unknown>> = {};
	private readonly editorDelegates = new Map<string, EditorFactory>();
	private readonly cooperativeEditorWrappers = new Map<string, EditorFactory>();
	private editorProbe?: EditorProbe;
	private inSessionStart = false;
	private sessionStartFinished = false;
	private readonly promptedSlots = new Set<string>();
	private pendingPromptTimer: ReturnType<typeof setTimeout> | undefined;
	private modalOpen = false;
	private disposed = false;

	private readonly resolutionContext: NamedResolutionContext;

	constructor(private readonly runner: RunnerLike) {
		this.resolutionContext = {
			syncExtensionsAndWrap: () => this.syncExtensionsAndWrap(),
			getExtensions: () => this.getExtensions(),
			getPiUiExtension: () => this.getPiUiExtension(),
			getThirdPartyExtensions: () => this.getThirdPartyExtensions(),
			getOwnerId: (ext) => this.getOwnerId(ext),
			resolveActiveOwner: (slotId, candidates) => this.resolveActiveOwner(slotId, candidates),
			wrapContextForExtension: (ctx, ext) => this.wrapContextForExtension(ctx, ext),
			createContext: () => this.runner.createContext?.(),
		};
	}

	bindRawUi(ui: ExtensionUIContext | undefined): void {
		if (!ui) {
			this.rawSlots = {};
			return;
		}
		this.rawSlots = {
			setFooter: ui.setFooter?.bind(ui),
			setHeader: ui.setHeader?.bind(ui),
			setEditorComponent: ui.setEditorComponent?.bind(ui),
			setWorkingIndicator: ui.setWorkingIndicator?.bind(ui),
			getEditorComponent: ui.getEditorComponent?.bind(ui),
		};
		this.syncExtensionsAndWrap();
	}

	private getExtensions(): RunnerExtensionRecord[] {
		return getRunnerExtensions(this.runner);
	}

	private getPiUiExtension(): RunnerExtensionRecord | undefined {
		return this.getExtensions().find((ext) => isPiUiExtension(ext));
	}

	private getThirdPartyExtensions(): RunnerExtensionRecord[] {
		return this.getExtensions().filter(
			(ext) => !isPiUiExtension(ext) && !isBuiltinExtension(ext) && !isSupersededExtension(ext),
		);
	}

	getOwnerId(ext: RunnerExtensionRecord): string {
		const cached = this.ownerIdsByExt.get(ext);
		if (cached) return cached;
		const derived = deriveExtensionOwnerId(ext);
		this.ownerIdsByExt.set(ext, derived);
		this.extsByOwnerId.set(derived, ext);
		return derived;
	}

	syncExtensionsAndWrap(): void {
		neutralizeRunnerExtensions(this.runner);
		for (const ext of this.getExtensions()) {
			if (isBuiltinExtension(ext) || isSupersededExtension(ext)) continue;
			this.getOwnerId(ext);
			wrapExtensionEntryPoints(ext, this.wrappedExtensions, (ctx, record) =>
				this.wrapContextForExtension(ctx, record),
			);
		}
	}

	wrapContextForExtension(ctx: ExtensionContext, ext: RunnerExtensionRecord): ExtensionContext {
		if (!ctx || typeof ctx !== "object") return ctx;
		const perExt = getOrInitWeakEntry(
			this.wrappedCtxCache,
			ctx,
			() => new WeakMap<RunnerExtensionRecord, ExtensionContext>(),
		);
		const ownerId = this.getOwnerId(ext);
		return getOrInitWeakEntry(
			perExt,
			ext,
			() =>
				new Proxy(ctx, {
					get: (target, prop) => {
						if (prop === "ui") {
							const baseUi = Reflect.get(target, "ui", target) as ExtensionUIContext;
							return this.getOwnerScopedUi(baseUi, ownerId);
						}
						return Reflect.get(target, prop, target);
					},
				}),
		);
	}

	private getOwnerScopedUi(baseUi: ExtensionUIContext, ownerId: string): ExtensionUIContext {
		if (!baseUi || typeof baseUi !== "object") return baseUi;
		const perOwner = getOrInitWeakEntry(
			this.ownerUiCache,
			baseUi,
			() => new Map<string, ExtensionUIContext>(),
		);
		const cached = perOwner.get(ownerId);
		if (cached) return cached;
		const proxiedUi = new Proxy(baseUi, {
			get: (target, prop) => this.resolveOwnerScopedUiProp(target, prop, ownerId),
		});
		perOwner.set(ownerId, proxiedUi);
		return proxiedUi;
	}

	private resolveOwnerScopedUiProp(
		target: ExtensionUIContext,
		prop: PropertyKey,
		ownerId: string,
	): unknown {
		switch (prop) {
			case "setWidget": {
				const setWidget = target.setWidget;
				return (...args: Parameters<ExtensionUIContext["setWidget"]>) => {
					if (!isSupersededWidget(this.extsByOwnerId.get(ownerId), args[0])) {
						setWidget.apply(target, args);
					}
				};
			}
			case "setFooter":
				return (factory: Parameters<ExtensionUIContext["setFooter"]>[0]) => {
					this.registerSingletonSlot("footer", ownerId, factory);
				};
			case "setHeader":
				return (factory: Parameters<ExtensionUIContext["setHeader"]>[0]) => {
					this.registerSingletonSlot("header", ownerId, factory);
				};
			case "setEditorComponent":
				return (factory: Parameters<ExtensionUIContext["setEditorComponent"]>[0]) => {
					this.registerEditorComponent(ownerId, factory);
				};
			case "setWorkingIndicator":
				return (options: Parameters<ExtensionUIContext["setWorkingIndicator"]>[0]) => {
					this.registerSingletonSlot("workingIndicator", ownerId, options);
				};
			case "getEditorComponent":
				return () => this.getEditorComponentForOwner(ownerId);
			default:
				return Reflect.get(target, prop, target);
		}
	}

	private getEditorComponentForOwner(
		ownerId: string,
	): ReturnType<ExtensionUIContext["getEditorComponent"]> {
		if (ownerId !== PI_UI_OWNER_ID) {
			const delegated = ([...this.cooperativeEditorWrappers.entries()]
				.filter(([id]) => id !== ownerId)
				.at(-1)?.[1] ??
				this.singletonCandidates.editor.get(PI_UI_OWNER_ID) ??
				this.rawSlots.getEditorComponent?.()) as EditorFactory | undefined;
			if (!delegated) return undefined;
			this.editorDelegates.set(ownerId, delegated);
			return (...args) => {
				const editor = delegated(...args);
				const probe = this.editorProbe;
				if (probe?.ownerId === ownerId) probe.delegated = editor;
				return editor;
			};
		}
		const own = this.singletonCandidates.editor.get(ownerId);
		if (own !== undefined) {
			return own as ReturnType<ExtensionUIContext["getEditorComponent"]>;
		}
		/* Изолируем конкурирующие фабрики редактора, чтобы Composer не оборачивал чужой редактор */
		if (this.singletonCandidates.editor.size > 0) return undefined;
		return this.rawSlots.getEditorComponent?.();
	}

	private registerEditorComponent(ownerId: string, factory: EditorFactory | undefined): void {
		const delegated = this.editorDelegates.get(ownerId);
		this.editorDelegates.delete(ownerId);
		this.cooperativeEditorWrappers.delete(ownerId);
		const candidates = this.singletonCandidates.editor;
		if (
			!factory ||
			!delegated ||
			!candidates.has(PI_UI_OWNER_ID) ||
			this.resolveWinnerForSingletonSlot("editor").ownerId !== PI_UI_OWNER_ID
		) {
			this.registerSingletonSlot("editor", ownerId, factory);
			return;
		}

		/* Хост синхронно вызывает фабрику с реальными аргументами; декоратор должен вернуть тот же экземпляр Composer. */
		let cooperative = false;
		this.cooperativeEditorWrappers.set(ownerId, (...args) => {
			const probe: EditorProbe = { ownerId };
			const previousProbe = this.editorProbe;
			this.editorProbe = probe;
			try {
				const proposed = factory(...args);
				cooperative = probe.delegated !== undefined && proposed === probe.delegated;
				if (cooperative) return proposed;
			} catch {
				/* Не ломаем Composer, если сторонняя фабрика не смогла его декорировать. */
				cooperative = false;
			} finally {
				this.editorProbe = previousProbe;
			}
			return probe.delegated ?? delegated(...args);
		});
		this.applySingletonSlot("editor", true);
		if (cooperative) {
			candidates.delete(ownerId);
		} else {
			this.cooperativeEditorWrappers.delete(ownerId);
			this.registerSingletonSlot("editor", ownerId, factory);
		}
	}

	registerSingletonSlot(slot: SingletonUiSlot, ownerId: string, value: unknown): void {
		const candidates = this.singletonCandidates[slot];
		if (value === undefined) {
			candidates.delete(ownerId);
		} else {
			candidates.set(ownerId, value);
		}

		this.applySingletonSlot(slot, false);

		if (
			this.sessionStartFinished &&
			!this.inSessionStart &&
			candidates.size > 1 &&
			candidates.has(PI_UI_OWNER_ID)
		) {
			this.schedulePromptIfUnsettled();
		}
	}

	private resolveWinnerForSingletonSlot(slot: SingletonUiSlot): {
		ownerId: string;
		value: unknown;
	} {
		const candidates = this.singletonCandidates[slot];
		const saved = normalizeSlotOwnerId(loadPiUiUserConfig().slotOwners[slot]);
		if (saved && candidates.has(saved)) {
			return { ownerId: saved, value: candidates.get(saved) };
		}
		if (candidates.has(PI_UI_OWNER_ID)) {
			if (slot === "editor" && this.cooperativeEditorWrappers.size > 0) {
				const topWrapper = [...this.cooperativeEditorWrappers.values()].at(-1);
				return { ownerId: PI_UI_OWNER_ID, value: topWrapper };
			}
			return { ownerId: PI_UI_OWNER_ID, value: candidates.get(PI_UI_OWNER_ID) };
		}
		let fallbackOwner = PI_UI_OWNER_ID;
		let fallbackValue: unknown = undefined;
		for (const [owner, val] of candidates.entries()) {
			fallbackOwner = owner;
			fallbackValue = val;
		}
		return { ownerId: fallbackOwner, value: fallbackValue };
	}

	getAppliedSingletonOwner(slot: SingletonUiSlot): string {
		return this.appliedSingletonOwners[slot] ?? PI_UI_OWNER_ID;
	}

	private applyRawSingletonSlot(slot: SingletonUiSlot, value: unknown): void {
		switch (slot) {
			case "footer":
				this.rawSlots.setFooter?.(value as Parameters<ExtensionUIContext["setFooter"]>[0]);
				break;
			case "header":
				this.rawSlots.setHeader?.(value as Parameters<ExtensionUIContext["setHeader"]>[0]);
				break;
			case "editor":
				this.rawSlots.setEditorComponent?.(
					value as Parameters<ExtensionUIContext["setEditorComponent"]>[0],
				);
				break;
			case "workingIndicator":
				this.rawSlots.setWorkingIndicator?.(
					value as Parameters<ExtensionUIContext["setWorkingIndicator"]>[0],
				);
				break;
		}
	}

	applySingletonSlot(slot: SingletonUiSlot, force: boolean): void {
		if (this.disposed) return;
		const { ownerId, value } = this.resolveWinnerForSingletonSlot(slot);
		if (
			!force &&
			this.appliedSingletonOwners[slot] === ownerId &&
			this.appliedSingletonValues[slot] === value
		) {
			return;
		}
		this.appliedSingletonOwners[slot] = ownerId;
		this.appliedSingletonValues[slot] = value;

		if (this.runner.mode === "tui" && this.runner.hasUI?.()) {
			this.applyRawSingletonSlot(slot, value);
		}
		notifyOwnershipListeners(slot, ownerId);
		if (slot === "header") {
			getActiveHostRuntime()?.tui?.invalidate?.();
		}
		requestRender();
	}

	beginSessionStart(): void {
		this.inSessionStart = true;
		this.syncExtensionsAndWrap();
	}

	endSessionStart(): void {
		this.inSessionStart = false;
		this.sessionStartFinished = true;
		this.syncExtensionsAndWrap();
		for (const slot of SINGLETON_UI_SLOTS) {
			if (this.singletonCandidates[slot].size > 0 || loadPiUiUserConfig().slotOwners[slot]) {
				this.applySingletonSlot(slot, false);
			}
		}
		this.schedulePromptIfUnsettled();
	}

	resolveActiveOwner(slotId: string, candidateOwnerIds?: Iterable<string>): string {
		const saved = normalizeSlotOwnerId(loadPiUiUserConfig().slotOwners[slotId]);
		if (!saved) return PI_UI_OWNER_ID;
		const candidates =
			candidateOwnerIds ?? (isSingletonSlot(slotId) ? this.singletonCandidates[slotId].keys() : []);
		for (const id of candidates) {
			if (id === saved) return saved;
		}
		return PI_UI_OWNER_ID;
	}

	getContendedSlots(): ContendedSlotSnapshot[] {
		this.syncExtensionsAndWrap();
		return buildContendedSlotSnapshots({
			singletonCandidates: this.singletonCandidates,
			piUiExt: this.getPiUiExtension(),
			thirdParties: this.getThirdPartyExtensions(),
			getOwnerId: (ext) => this.getOwnerId(ext),
			savedOwners: loadPiUiUserConfig().slotOwners,
		});
	}

	private getUnsettledCollisions(): ContendedSlotSnapshot[] {
		return this.getContendedSlots().filter((slot) => {
			if (this.promptedSlots.has(slot.slotId)) return false;
			if (!slot.savedOwnerId) return true;
			return !slot.candidates.some((c) => c.ownerId === slot.savedOwnerId);
		});
	}

	private schedulePromptIfUnsettled(delay = 0): void {
		if (this.disposed || this.modalOpen) return;
		if (this.runner.mode !== "tui" || !this.runner.hasUI?.()) return;
		if (this.getUnsettledCollisions().length === 0) return;

		if (this.pendingPromptTimer) clearTimeout(this.pendingPromptTimer);
		this.pendingPromptTimer = setTimeout(() => {
			this.pendingPromptTimer = undefined;
			void this.openBatchedStartupModal();
		}, delay);
	}

	private async openBatchedStartupModal(): Promise<void> {
		if (this.disposed || this.modalOpen) return;
		if (this.runner.mode !== "tui" || !this.runner.hasUI?.()) return;
		const unsettled = this.getUnsettledCollisions();
		if (unsettled.length === 0) return;

		const ctx = this.runner.createContext?.();
		if (!ctx || ctx.mode !== "tui" || !ctx.hasUI) return;
		const tui = getActiveHostRuntime()?.tui;
		if (tui && hasBlockingModalOverlay(tui)) {
			this.schedulePromptIfUnsettled(100);
			return;
		}

		this.modalOpen = true;
		let shown = false;
		try {
			await showSlotArbitrationModal(ctx, unsettled, "startup", () => {
				shown = true;
				for (const slot of unsettled) this.promptedSlots.add(slot.slotId);
			});
		} finally {
			this.modalOpen = false;
		}
		if (!shown) this.schedulePromptIfUnsettled(100);
	}

	resolveCommandsHook(original: () => unknown[]): unknown[] {
		return resolveContendedCommands(this.resolutionContext, original);
	}

	async dispatchLocalShortcut(chord: LocallyDispatchedShortcut): Promise<void> {
		await dispatchLocalContendedShortcut(this.resolutionContext, chord);
	}

	resolveShortcutsHook(
		resolvedKeybindings: unknown,
		original: (kb: unknown) => Map<string, ExtensionShortcut>,
	): Map<string, ExtensionShortcut> {
		return resolveContendedShortcuts(this.resolutionContext, resolvedKeybindings, original);
	}

	resolveRendererHook(
		field: "messageRenderers" | "entryRenderers",
		customType: string,
		original: (type: string) => unknown,
	): unknown {
		return resolveContendedRenderer(this.resolutionContext, field, customType, original);
	}

	resolveToolRenderersHook(
		toolName: string,
		base: () => unknown,
		original: (name: string, baseFn: () => unknown) => unknown,
	): unknown {
		return resolveContendedToolRenderers(this.resolutionContext, toolName, base, original);
	}

	applySlotOwnershipUpdates(
		updates: Readonly<Record<string, string>>,
		options?: { readonly replace?: boolean },
	): void {
		const previous = loadPiUiUserConfig().slotOwners;
		const nextOwners: Record<string, string> = options?.replace ? {} : { ...previous };

		for (const [slotId, rawOwner] of Object.entries(updates)) {
			const cleanSlot = slotId.trim();
			const cleanOwner = normalizeSlotOwnerId(rawOwner);
			if (cleanSlot && cleanOwner) {
				nextOwners[cleanSlot] = cleanOwner;
				this.promptedSlots.add(cleanSlot);
			}
		}

		updatePiUiUserConfig({ slotOwners: nextOwners });
		const changed = [...new Set([...Object.keys(previous), ...Object.keys(nextOwners)])].filter(
			(slotId) => normalizeSlotOwnerId(previous[slotId]) !== nextOwners[slotId],
		);
		let invalidate = false;
		for (const slotId of changed) {
			if (isSingletonSlot(slotId)) {
				this.applySingletonSlot(slotId, false);
			} else {
				notifyOwnershipListeners(slotId, nextOwners[slotId] ?? PI_UI_OWNER_ID);
				invalidate = true;
			}
		}
		if (invalidate) getActiveHostRuntime()?.tui?.invalidate?.();
		requestRender();
	}

	clearAllSlotOwners(): void {
		this.applySlotOwnershipUpdates({}, { replace: true });
	}

	dispose(): void {
		this.disposed = true;
		if (this.pendingPromptTimer) {
			clearTimeout(this.pendingPromptTimer);
			this.pendingPromptTimer = undefined;
		}
		const state = getArbitrationState();
		if (state.activeController === this) {
			state.activeController = undefined;
		}
	}
}

function getOrCreateController(runner: RunnerLike): SessionArbitrationController {
	const state = getArbitrationState();
	let ctrl = state.controllers.get(runner);
	if (!ctrl) {
		ctrl = new SessionArbitrationController(runner);
		state.controllers.set(runner, ctrl);
	}
	return ctrl;
}

function createRunnerDelegate(): RunnerArbitrationDelegate {
	return {
		onSetUIContext(runner) {
			const ctrl = getOrCreateController(runner);
			getArbitrationState().activeController = ctrl;
			ctrl.bindRawUi(runner.getUIContext?.());
		},
		onEmit(runner, event, invokeOriginal) {
			const ctrl = getOrCreateController(runner);
			ctrl.syncExtensionsAndWrap();
			if (event?.type === "session_start") {
				getArbitrationState().activeController = ctrl;
				ctrl.beginSessionStart();
				const result = invokeOriginal();
				if (isPromiseLike(result)) {
					return result.finally(() => ctrl.endSessionStart());
				}
				ctrl.endSessionStart();
				return result;
			}
			if (event?.type === "session_shutdown") {
				const result = invokeOriginal();
				if (isPromiseLike(result)) {
					return result.finally(() => ctrl.dispose());
				}
				ctrl.dispose();
				return result;
			}
			return invokeOriginal();
		},
		resolveRegisteredCommands(runner, invokeOriginal) {
			return getOrCreateController(runner).resolveCommandsHook(invokeOriginal);
		},
		getShortcuts(runner, resolvedKeybindings, invokeOriginal) {
			return getOrCreateController(runner).resolveShortcutsHook(
				resolvedKeybindings,
				invokeOriginal,
			);
		},
		getMessageRenderer(runner, customType, invokeOriginal) {
			return getOrCreateController(runner).resolveRendererHook(
				"messageRenderers",
				customType,
				invokeOriginal,
			);
		},
		getEntryRenderer(runner, customType, invokeOriginal) {
			return getOrCreateController(runner).resolveRendererHook(
				"entryRenderers",
				customType,
				invokeOriginal,
			);
		},
		resolveToolRenderers(runner, toolName, base, invokeOriginal) {
			return getOrCreateController(runner).resolveToolRenderersHook(
				toolName,
				base,
				invokeOriginal,
			);
		},
		onInvalidate(runner) {
			getArbitrationState().controllers.get(runner)?.dispose();
		},
	};
}

/**
 * Устанавливает единый прототипный адаптер `Slot Arbitration` (ADR-0007) и декларативного superseding.
 */
export function installSlotArbitration(): void {
	installRunnerAdapterHooks(createRunnerDelegate());
}

/**
 * Открывает модальную карточку `Slot Arbitration` и применяет выбранных владельцев слотов после её закрытия.
 */
export async function showSlotArbitrationModal(
	ctx: ExtensionContext,
	explicitSlots?: readonly ContendedSlotSnapshot[],
	mode: SlotArbitrationPromptMode = "manage",
	onShown?: () => void,
): Promise<void> {
	if (ctx.mode !== "tui" || !ctx.hasUI) return;

	const slots = explicitSlots ? [...explicitSlots] : getContendedSlots();
	const outcome = await openSlotArbitrationDialog(ctx, slots, mode, onShown);

	/* Применяем изменения строго после закрытия модалки, чтобы фокус корректно перешёл на новый Editor при его смене */
	if (!outcome) return;
	if (outcome.kind === "apply") {
		applySlotOwners(outcome.owners);
		ctx.ui.notify(
			t("slots.modal.applied", { count: Object.keys(outcome.owners).length }),
			"info",
		);
		return;
	}
	if (outcome.kind === "default-all") {
		const defaults: Record<string, string> = {};
		for (const slot of slots) {
			defaults[slot.slotId] = PI_UI_OWNER_ID;
		}
		applySlotOwners(defaults);
		ctx.ui.notify(t("slots.modal.applied", { count: slots.length }), "info");
		return;
	}
	clearAllSlotOwners();
	ctx.ui.notify(t("slots.cleared"), "info");
}

export async function dispatchLocalShortcut(chord: LocallyDispatchedShortcut): Promise<void> {
	await getArbitrationState().activeController?.dispatchLocalShortcut(chord);
}

export function registerSlotOwnershipChangeListener(
	id: string,
	listener: SlotOwnershipChangeListener,
): () => void {
	const map = getArbitrationState().ownershipListeners;
	map.set(id, listener);
	return () => {
		if (map.get(id) === listener) {
			map.delete(id);
		}
	};
}

export function getContendedSlots(): ContendedSlotSnapshot[] {
	return getArbitrationState().activeController?.getContendedSlots() ?? [];
}

export function getActiveSlotOwner(slotId: string): string {
	const ctrl = getArbitrationState().activeController;
	if (!ctrl) return PI_UI_OWNER_ID;
	if (isSingletonSlot(slotId)) return ctrl.getAppliedSingletonOwner(slotId);
	const match = ctrl.getContendedSlots().find((slot) => slot.slotId === slotId);
	return match ? match.activeOwnerId : ctrl.resolveActiveOwner(slotId);
}

export function isSlotOwnedByPiUi(slotId: string): boolean {
	return getActiveSlotOwner(slotId) === PI_UI_OWNER_ID;
}

export function applySlotOwners(
	updates: Readonly<Record<string, string>>,
	options?: { readonly replace?: boolean },
): void {
	const ctrl = getArbitrationState().activeController;
	if (ctrl) {
		ctrl.applySlotOwnershipUpdates(updates, options);
		return;
	}
	const existing = options?.replace ? {} : { ...loadPiUiUserConfig().slotOwners };
	const next: Record<string, string> = { ...existing };
	for (const [slot, owner] of Object.entries(updates)) {
		const normalized = normalizeSlotOwnerId(owner);
		if (slot.trim() && normalized) {
			next[slot.trim()] = normalized;
		}
	}
	updatePiUiUserConfig({ slotOwners: next });
}

export function clearAllSlotOwners(): void {
	const ctrl = getArbitrationState().activeController;
	if (ctrl) {
		ctrl.clearAllSlotOwners();
		return;
	}
	updatePiUiUserConfig({ slotOwners: {} });
}
