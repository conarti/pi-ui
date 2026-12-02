import type { ExtensionContext, ExtensionShortcut } from "@earendil-works/pi-coding-agent";
import {
	CORE_TOOL_RENDERER_NAMES,
	LOCALLY_DISPATCHED_SHORTCUTS,
	PI_UI_OWNER_ID,
	collectContendedMap,
	findShortcutKeyIgnoreCase,
	isPiUiMarkedFunction,
	isWrappedFn,
	markPiUiCommandHandler,
	markWrappedFn,
	type LocallyDispatchedShortcut,
	type RunnerCommandRecord,
	type RunnerExtensionRecord,
} from "./capabilities.ts";
import { isSupersededExtension } from "./superseded-extensions.ts";

export interface NamedResolutionContext {
	readonly syncExtensionsAndWrap: () => void;
	readonly getExtensions: () => RunnerExtensionRecord[];
	readonly getPiUiExtension: () => RunnerExtensionRecord | undefined;
	readonly getThirdPartyExtensions: () => RunnerExtensionRecord[];
	readonly getOwnerId: (ext: RunnerExtensionRecord) => string;
	readonly resolveActiveOwner: (slotId: string, candidateOwnerIds?: Iterable<string>) => string;
	readonly wrapContextForExtension: (
		ctx: ExtensionContext,
		ext: RunnerExtensionRecord,
	) => ExtensionContext;
	readonly createContext: () => ExtensionContext | undefined;
}

type WrapContextFn = (ctx: ExtensionContext, ext: RunnerExtensionRecord) => ExtensionContext;

function isContextLike(value: unknown): value is ExtensionContext {
	return (
		typeof value === "object" &&
		value !== null &&
		"ui" in value &&
		"sessionManager" in value
	);
}

function wrapExtensionHandlers(ext: RunnerExtensionRecord, wrapContext: WrapContextFn): void {
	if (!(ext.handlers instanceof Map)) return;
	for (const [eventName, list] of ext.handlers.entries()) {
		if (!Array.isArray(list)) continue;
		const wrappedList = list.map((fn) => {
			if (typeof fn !== "function" || isWrappedFn(fn)) return fn;
			const hasMarker = isPiUiMarkedFunction(fn);
			const wrapped = markWrappedFn((...args: unknown[]) => {
				if (args.length >= 2 && args[1] && typeof args[1] === "object") {
					args[1] = wrapContext(args[1] as ExtensionContext, ext);
				}
				return fn(...args);
			});
			if (hasMarker) markPiUiCommandHandler(wrapped);
			return wrapped;
		});
		ext.handlers.set(eventName, wrappedList);
	}
}

function wrapExtensionCommands(ext: RunnerExtensionRecord, wrapContext: WrapContextFn): void {
	if (!(ext.commands instanceof Map)) return;
	for (const cmd of ext.commands.values()) {
		if (!cmd || typeof cmd.handler !== "function" || isWrappedFn(cmd.handler)) continue;
		const origHandler = cmd.handler;
		const hasMarker = isPiUiMarkedFunction(origHandler);
		const wrapped = markWrappedFn((args: string, ctx: ExtensionContext) =>
			origHandler(args, wrapContext(ctx, ext)),
		);
		if (hasMarker) markPiUiCommandHandler(wrapped);
		cmd.handler = wrapped;
	}
}

function wrapExtensionTools(ext: RunnerExtensionRecord, wrapContext: WrapContextFn): void {
	if (!(ext.tools instanceof Map)) return;
	for (const registered of ext.tools.values()) {
		const origExecute = registered?.definition?.execute;
		if (typeof origExecute !== "function" || isWrappedFn(origExecute)) continue;
		registered.definition.execute = markWrappedFn((...args: unknown[]) => {
			/* Сигнатура execute(toolCallId, params, signal, onUpdate, ctx) — ctx всегда последний аргумент */
			const lastIdx = args.length - 1;
			const candidateCtx = args[lastIdx];
			if (isContextLike(candidateCtx)) {
				args[lastIdx] = wrapContext(candidateCtx, ext);
			}
			return origExecute(...args);
		});
	}
}

/**
 * Оборачивает обработчики событий, команд и тулов расширения для изоляции `ctx.ui` по владельцу.
 */
export function wrapExtensionEntryPoints(
	ext: RunnerExtensionRecord,
	wrappedExtensions: WeakSet<RunnerExtensionRecord>,
	wrapContext: WrapContextFn,
): void {
	if (wrappedExtensions.has(ext)) return;
	wrappedExtensions.add(ext);
	wrapExtensionHandlers(ext, wrapContext);
	wrapExtensionCommands(ext, wrapContext);
	wrapExtensionTools(ext, wrapContext);
}

export function resolveContendedCommands(
	ctx: NamedResolutionContext,
	original: () => unknown[],
): unknown[] {
	ctx.syncExtensionsAndWrap();
	const contended = collectContendedMap(
		"command",
		ctx.getPiUiExtension(),
		ctx.getThirdPartyExtensions(),
		(ext) => ctx.getOwnerId(ext),
	);
	if (contended.size === 0) return original();

	const removed: Array<{
		map: Map<string, RunnerCommandRecord>;
		key: string;
		value: RunnerCommandRecord;
	}> = [];
	try {
		for (const [normName, contenders] of contended.entries()) {
			const winnerOwner = ctx.resolveActiveOwner(`command:${normName}`, contenders.keys());
			for (const [ownerId, ext] of contenders.entries()) {
				if (ownerId === winnerOwner || !ext.commands) continue;
				const existing = ext.commands.get(normName);
				if (existing) {
					removed.push({ map: ext.commands, key: normName, value: existing });
					ext.commands.delete(normName);
				}
			}
		}
		return original();
	} finally {
		for (let i = removed.length - 1; i >= 0; i -= 1) {
			const item = removed[i]!;
			item.map.set(item.key, item.value);
		}
	}
}

export async function dispatchLocalContendedShortcut(
	ctx: NamedResolutionContext,
	chord: LocallyDispatchedShortcut,
): Promise<void> {
	const piUiExt = ctx.getPiUiExtension();
	if (!piUiExt) return;
	const contenders = collectContendedMap(
		"shortcut",
		piUiExt,
		ctx.getThirdPartyExtensions(),
		(ext) => ctx.getOwnerId(ext),
	).get(chord);
	const active = ctx.resolveActiveOwner(`shortcut:${chord}`, contenders?.keys());
	const winner = contenders?.get(active) ?? piUiExt;
	const key = findShortcutKeyIgnoreCase(winner.shortcuts, chord);
	const extCtx = ctx.createContext();
	if (key && extCtx) {
		await winner.shortcuts?.get(key)?.handler(ctx.wrapContextForExtension(extCtx, winner));
	}
}

function createDynamicContendedShortcut(
	ctx: NamedResolutionContext,
	normChord: string,
	contenders: Map<string, RunnerExtensionRecord>,
	piUiExt: RunnerExtensionRecord,
	piUiShortcut: ExtensionShortcut,
): ExtensionShortcut {
	return {
		...piUiShortcut,
		handler: async (extCtx: ExtensionContext) => {
			const activeOwner = ctx.resolveActiveOwner(`shortcut:${normChord}`, contenders.keys());
			const winnerExt = contenders.get(activeOwner) ?? contenders.get(PI_UI_OWNER_ID) ?? piUiExt;
			const winnerKey = findShortcutKeyIgnoreCase(winnerExt.shortcuts, normChord);
			const winnerShortcut = winnerKey ? winnerExt.shortcuts?.get(winnerKey) : undefined;
			if (!winnerShortcut) return;
			return await winnerShortcut.handler(ctx.wrapContextForExtension(extCtx, winnerExt));
		},
	};
}

interface SavedShortcutEntry {
	readonly map: Map<string, ExtensionShortcut>;
	readonly key: string;
	readonly value: ExtensionShortcut;
}

function detachShortcutFromContenders(
	contenders: Map<string, RunnerExtensionRecord>,
	normChord: string,
	savedEntries: SavedShortcutEntry[],
): void {
	for (const ext of contenders.values()) {
		const actualKey = findShortcutKeyIgnoreCase(ext.shortcuts, normChord);
		if (actualKey === undefined || !ext.shortcuts) continue;
		savedEntries.push({
			map: ext.shortcuts,
			key: actualKey,
			value: ext.shortcuts.get(actualKey)!,
		});
		ext.shortcuts.delete(actualKey);
	}
}

function wrapNonContendedShortcuts(
	ctx: NamedResolutionContext,
	shortcuts: Map<string, ExtensionShortcut>,
	contended: Map<string, Map<string, RunnerExtensionRecord>>,
): Map<string, ExtensionShortcut> {
	for (const [key, shortcut] of shortcuts.entries()) {
		if (contended.has(key.trim().toLowerCase())) continue;
		const ownerExt = ctx.getExtensions().find((ext) => ext.path === shortcut.extensionPath);
		if (!ownerExt || isWrappedFn(shortcut.handler)) continue;
		const origHandler = shortcut.handler;
		shortcut.handler = markWrappedFn((extCtx: ExtensionContext) =>
			origHandler(ctx.wrapContextForExtension(extCtx, ownerExt)),
		);
	}
	return shortcuts;
}

function includeLocallyDispatchedChords(
	contended: Map<string, Map<string, RunnerExtensionRecord>>,
	piUiExt: RunnerExtensionRecord | undefined,
	localChords: ReadonlySet<string>,
): void {
	if (!piUiExt) return;
	for (const chord of localChords) {
		if (!contended.has(chord) && findShortcutKeyIgnoreCase(piUiExt.shortcuts, chord)) {
			contended.set(chord, new Map([[PI_UI_OWNER_ID, piUiExt]]));
		}
	}
}

export function resolveContendedShortcuts(
	ctx: NamedResolutionContext,
	resolvedKeybindings: unknown,
	original: (kb: unknown) => Map<string, ExtensionShortcut>,
): Map<string, ExtensionShortcut> {
	ctx.syncExtensionsAndWrap();
	const piUiExt = ctx.getPiUiExtension();
	const contended = collectContendedMap(
		"shortcut",
		piUiExt,
		ctx.getThirdPartyExtensions(),
		(ext) => ctx.getOwnerId(ext),
	);
	/* Локальные обработчики учитывают фокус и состояние вставки; хост не должен вызывать их повторно. */
	const localChords = new Set<string>(LOCALLY_DISPATCHED_SHORTCUTS);
	includeLocallyDispatchedChords(contended, piUiExt, localChords);

	const savedEntries: SavedShortcutEntry[] = [];
	const addedTempKeys: Array<{ map: Map<string, ExtensionShortcut>; key: string }> = [];

	try {
		for (const [normChord, contenders] of contended.entries()) {
			const piUiKey = piUiExt ? findShortcutKeyIgnoreCase(piUiExt.shortcuts, normChord) : undefined;
			const piUiShortcut = piUiKey ? piUiExt?.shortcuts?.get(piUiKey) : undefined;
			detachShortcutFromContenders(contenders, normChord, savedEntries);

			if (!localChords.has(normChord) && piUiExt?.shortcuts && piUiShortcut) {
				const targetKey = piUiKey ?? normChord;
				piUiExt.shortcuts.set(
					targetKey,
					createDynamicContendedShortcut(ctx, normChord, contenders, piUiExt, piUiShortcut),
				);
				addedTempKeys.push({ map: piUiExt.shortcuts, key: targetKey });
			}
		}
		return wrapNonContendedShortcuts(ctx, original(resolvedKeybindings), contended);
	} finally {
		for (const added of addedTempKeys) added.map.delete(added.key);
		for (let i = savedEntries.length - 1; i >= 0; i -= 1) {
			const item = savedEntries[i]!;
			item.map.set(item.key, item.value);
		}
	}
}

export function resolveContendedRenderer(
	ctx: NamedResolutionContext,
	field: "messageRenderers" | "entryRenderers",
	customType: string,
	original: (type: string) => unknown,
): unknown {
	ctx.syncExtensionsAndWrap();
	const contenders = collectContendedMap(
		field,
		ctx.getPiUiExtension(),
		ctx.getThirdPartyExtensions(),
		(ext) => ctx.getOwnerId(ext),
	).get(customType);
	if (!contenders) return original(customType);

	const prefix = field === "messageRenderers" ? "messageRenderer" : "entryRenderer";
	/* Хост хранит callback на карточке. Владелец выбирается при каждой пересборке, а не при создании карточки. */
	return (...args: unknown[]) => {
		const winnerOwner = ctx.resolveActiveOwner(`${prefix}:${customType}`, contenders.keys());
		const winnerExt = contenders.get(winnerOwner) ?? contenders.get(PI_UI_OWNER_ID);
		const render = winnerExt?.[field]?.get(customType) ?? original(customType);
		return typeof render === "function" ? render(...args) : undefined;
	};
}

function resolveCoreToolRenderers(
	ctx: NamedResolutionContext,
	toolName: string,
	base: () => unknown,
	original: (name: string, baseFn: () => unknown) => unknown,
): unknown {
	const piUiExt = ctx.getPiUiExtension();
	const piUiResolvers = piUiExt?.toolRenderers ?? [];
	if (piUiResolvers.length === 0) return original(toolName, base);
	const otherResolvers = ctx
		.getExtensions()
		.filter((ext) => ext !== piUiExt && !isSupersededExtension(ext))
		.flatMap((ext) => ext.toolRenderers ?? []);
	const ordered = [...piUiResolvers, ...otherResolvers];
	const resolveChain = (idx: number): unknown =>
		idx < ordered.length ? ordered[idx]!(toolName, () => resolveChain(idx + 1)) : base();
	return resolveChain(0);
}

export function resolveContendedToolRenderers(
	ctx: NamedResolutionContext,
	toolName: string,
	base: () => unknown,
	original: (name: string, baseFn: () => unknown) => unknown,
): unknown {
	ctx.syncExtensionsAndWrap();
	/* Для базовых инструментов приоритет визуального рендеринга всегда за @conarti/pi-ui без модальных вопросов */
	if (CORE_TOOL_RENDERER_NAMES.has(toolName)) {
		return resolveCoreToolRenderers(ctx, toolName, base, original);
	}

	const contenders = collectContendedMap(
		"toolRenderer",
		ctx.getPiUiExtension(),
		ctx.getThirdPartyExtensions(),
		(ext) => ctx.getOwnerId(ext),
	).get(toolName);
	if (!contenders) return original(toolName, base);

	const winnerOwner = ctx.resolveActiveOwner(`toolRenderer:${toolName}`, contenders.keys());
	const winnerExt = contenders.get(winnerOwner) ?? contenders.get(PI_UI_OWNER_ID);
	if (!winnerExt) return original(toolName, base);

	const winnerResolvers = winnerExt.toolRenderers ?? [];
	if (winnerResolvers.length > 0) {
		const resolveWinner = (idx: number): unknown =>
			idx < winnerResolvers.length
				? winnerResolvers[idx]!(toolName, () => resolveWinner(idx + 1))
				: (winnerExt.tools?.get(toolName)?.definition ?? base());
		return resolveWinner(0);
	}
	return winnerExt.tools?.get(toolName)?.definition ?? base();
}
