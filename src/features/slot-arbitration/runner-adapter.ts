import {
	DefaultResourceLoader,
	ExtensionRunner,
	type ExtensionShortcut,
} from "@earendil-works/pi-coding-agent";
import { getGlobalSlot } from "../../shared/global-slot.ts";
import { hookMethod } from "../../shared/runtime-hooks.ts";
import type { RunnerExtensionRecord, RunnerLike } from "./capabilities.ts";
import {
	collectMatchedSupersededIds,
	recordRunnerSupersededPredicate,
	setLastActiveSupersededRunner,
} from "./superseded-extensions.ts";

export interface RunnerArbitrationDelegate {
	onSetUIContext(runner: RunnerLike): void;
	onEmit(runner: RunnerLike, event: { type?: string } | undefined, invokeOriginal: () => unknown): unknown;
	resolveRegisteredCommands(runner: RunnerLike, invokeOriginal: () => unknown[]): unknown[];
	getShortcuts(
		runner: RunnerLike,
		resolvedKeybindings: unknown,
		invokeOriginal: (kb: unknown) => Map<string, ExtensionShortcut>,
	): Map<string, ExtensionShortcut>;
	getMessageRenderer(
		runner: RunnerLike,
		customType: string,
		invokeOriginal: (type: string) => unknown,
	): unknown;
	getEntryRenderer(
		runner: RunnerLike,
		customType: string,
		invokeOriginal: (type: string) => unknown,
	): unknown;
	resolveToolRenderers(
		runner: RunnerLike,
		toolName: string,
		base: () => unknown,
		invokeOriginal: (name: string, baseFn: () => unknown) => unknown,
	): unknown;
	onInvalidate(runner: RunnerLike): void;
}

interface PendingPathEntry {
	readonly extensionPath?: string;
}

interface RuntimeProviderSurface {
	readonly pendingProviderRegistrations?: readonly PendingPathEntry[];
	readonly pendingNativeProviderRegistrations?: readonly PendingPathEntry[];
	readonly pendingVirtualModelRegistrations?: readonly PendingPathEntry[];
}

interface RunnerAdapterState {
	delegate?: RunnerArbitrationDelegate;
	readonly providerPathsByRuntime: WeakMap<object, Set<string>>;
}

const RUNNER_ADAPTER_STATE_KEY = Symbol.for("conarti.pi-ui.slot-arbitration.runner-adapter.v1");

const NEUTRALIZE_ONLY_METHODS = [
	"emitContext",
	"emitInput",
	"emitMessageEnd",
	"hasHandlers",
] as const;

function getAdapterState(): RunnerAdapterState {
	return getGlobalSlot<RunnerAdapterState>(RUNNER_ADAPTER_STATE_KEY, () => ({
		providerPathsByRuntime: new WeakMap(),
	}));
}

function recordPendingProviderEntries(
	target: Set<string>,
	entries: readonly PendingPathEntry[] | undefined,
): void {
	if (!Array.isArray(entries)) return;
	for (const entry of entries) {
		if (typeof entry?.extensionPath === "string" && entry.extensionPath.trim()) {
			target.add(entry.extensionPath);
		}
	}
}

function recordRuntimeProviderPaths(runtime: unknown): void {
	if (!runtime || typeof runtime !== "object") return;
	const state = getAdapterState();
	let target = state.providerPathsByRuntime.get(runtime);
	if (!target) {
		target = new Set();
		state.providerPathsByRuntime.set(runtime, target);
	}
	const surface = runtime as RuntimeProviderSurface;
	recordPendingProviderEntries(target, surface.pendingProviderRegistrations);
	recordPendingProviderEntries(target, surface.pendingNativeProviderRegistrations);
	recordPendingProviderEntries(target, surface.pendingVirtualModelRegistrations);
}

function isProviderBearingExtension(runner: RunnerLike, ext: RunnerExtensionRecord): boolean {
	const runtime = runner.runtime;
	if (!runtime || typeof runtime !== "object") return false;
	const providerPaths = getAdapterState().providerPathsByRuntime.get(runtime);
	if (!providerPaths || providerPaths.size === 0) return false;
	return Boolean(
		(typeof ext.path === "string" && providerPaths.has(ext.path)) ||
			(typeof ext.resolvedPath === "string" && providerPaths.has(ext.resolvedPath)),
	);
}

function clearSupersededExtensionRegistrations(ext: RunnerExtensionRecord): void {
	ext.shortcuts?.clear?.();
	ext.commands?.clear?.();
	ext.handlers?.clear?.();
	ext.entryRenderers?.clear?.();
	ext.messageRenderers?.clear?.();
}

export function getRunnerExtensions(runner: RunnerLike): RunnerExtensionRecord[] {
	return Array.isArray(runner.extensions) ? runner.extensions : [];
}

/**
 * Нейтрализует поглощённые legacy-расширения внутри `ExtensionRunner`,
 * никогда не затрагивая провайдерские расширения, зафиксированные на `DefaultResourceLoader`/`bindCore`.
 */
export function neutralizeRunnerExtensions(runner: unknown): void {
	if (!runner || typeof runner !== "object") return;
	const runnerLike = runner as RunnerLike;
	const extensions = getRunnerExtensions(runnerLike);
	if (extensions.length === 0) return;

	setLastActiveSupersededRunner(runner);

	for (const ext of extensions) {
		if (!ext || typeof ext !== "object") continue;
		if (isProviderBearingExtension(runnerLike, ext)) continue;
		const matchedIds = collectMatchedSupersededIds(ext);
		if (matchedIds.length === 0) continue;
		for (const predicateId of matchedIds) {
			recordRunnerSupersededPredicate(runner, predicateId);
		}
		clearSupersededExtensionRegistrations(ext);
	}
}

function installLoaderProviderCaptureHook(): void {
	const loaderProto = DefaultResourceLoader?.prototype;
	if (!loaderProto || typeof loaderProto !== "object") return;

	hookMethod(
		loaderProto,
		"getExtensions",
		"slotArbitration.loader.getExtensions",
		(self, args, original) => {
			const loaded = original.apply(self, args) as { runtime?: unknown } | undefined;
			if (loaded && typeof loaded === "object") {
				recordRuntimeProviderPaths(loaded.runtime);
			}
			return loaded;
		},
	);
}

function installRunnerCoreHooks(proto: object): void {
	hookMethod(proto, "bindCore", "slotArbitration.runner.bindCore", (self, args, original) => {
		if (self && typeof self === "object") {
			recordRuntimeProviderPaths((self as RunnerLike).runtime);
			neutralizeRunnerExtensions(self);
		}
		return original.apply(self, args);
	});

	hookMethod(proto, "setUIContext", "slotArbitration.setUIContext", (self, args, original) => {
		neutralizeRunnerExtensions(self);
		const res = original.apply(self, args);
		getAdapterState().delegate?.onSetUIContext(self as RunnerLike);
		return res;
	});

	hookMethod(proto, "emit", "slotArbitration.emit", (self, args, original) => {
		neutralizeRunnerExtensions(self);
		const delegate = getAdapterState().delegate;
		if (!delegate) return original.apply(self, args);
		const event = args[0] as { type?: string } | undefined;
		return delegate.onEmit(self as RunnerLike, event, () => original.apply(self, args));
	});

	for (const methodName of NEUTRALIZE_ONLY_METHODS) {
		hookMethod(
			proto,
			methodName,
			`slotArbitration.runner.${methodName}`,
			(self, args, original) => {
				neutralizeRunnerExtensions(self);
				return original.apply(self, args);
			},
		);
	}

	hookMethod(proto, "invalidate", "slotArbitration.invalidate", (self, args, original) => {
		getAdapterState().delegate?.onInvalidate(self as RunnerLike);
		return original.apply(self, args);
	});
}

function installRunnerResolutionHooks(proto: object): void {
	hookMethod(
		proto,
		"resolveRegisteredCommands",
		"slotArbitration.resolveRegisteredCommands",
		(self, args, original) => {
			neutralizeRunnerExtensions(self);
			const delegate = getAdapterState().delegate;
			const invoke = () => original.apply(self, args) as unknown[];
			return delegate ? delegate.resolveRegisteredCommands(self as RunnerLike, invoke) : invoke();
		},
	);

	hookMethod(proto, "getShortcuts", "slotArbitration.getShortcuts", (self, args, original) => {
		neutralizeRunnerExtensions(self);
		const delegate = getAdapterState().delegate;
		const invoke = (kb: unknown) => original.apply(self, [kb]) as Map<string, ExtensionShortcut>;
		return delegate ? delegate.getShortcuts(self as RunnerLike, args[0], invoke) : invoke(args[0]);
	});

	for (const methodName of ["getMessageRenderer", "getEntryRenderer"] as const) {
		hookMethod(proto, methodName, `slotArbitration.${methodName}`, (self, args, original) => {
			neutralizeRunnerExtensions(self);
			const delegate = getAdapterState().delegate;
			const customType = String(args[0] ?? "");
			const invoke = (type: string) => original.apply(self, [type]);
			return delegate ? delegate[methodName](self as RunnerLike, customType, invoke) : invoke(customType);
		});
	}

	hookMethod(
		proto,
		"resolveToolRenderers",
		"slotArbitration.resolveToolRenderers",
		(self, args, original) => {
			neutralizeRunnerExtensions(self);
			const delegate = getAdapterState().delegate;
			const toolName = String(args[0] ?? "");
			const base = args[1] as () => unknown;
			const invoke = (name: string, baseFn: () => unknown) => original.apply(self, [name, baseFn]);
			return delegate
				? delegate.resolveToolRenderers(self as RunnerLike, toolName, base, invoke)
				: invoke(toolName, base);
		},
	);
}

/**
 * Устанавливает единый адаптер перехвата `DefaultResourceLoader` и `ExtensionRunner`,
 * общий для динамического арбитража слотов и декларативной нейтрализации legacy-скриптов.
 */
export function installRunnerAdapterHooks(delegate?: RunnerArbitrationDelegate): void {
	if (delegate) {
		getAdapterState().delegate = delegate;
	}
	installLoaderProviderCaptureHook();
	const runnerProto = ExtensionRunner?.prototype;
	if (!runnerProto || typeof runnerProto !== "object") return;
	installRunnerCoreHooks(runnerProto);
	installRunnerResolutionHooks(runnerProto);
}
