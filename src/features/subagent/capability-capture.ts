import { DefaultResourceLoader, ExtensionRunner } from "@earendil-works/pi-coding-agent";
import { hookMethod } from "../../shared/runtime-hooks.ts";
import {
	selectCapabilityExtensionSpecs,
	type ExtensionCapabilityDescriptor,
} from "./core.ts";

interface ExtensionRecordLike {
	readonly path?: string;
	readonly resolvedPath?: string;
	readonly tools?: ReadonlyMap<string, unknown>;
	readonly handlers?: ReadonlyMap<string, readonly unknown[]>;
	readonly flags?: ReadonlyMap<string, unknown>;
}

interface PendingPathEntry {
	readonly extensionPath?: string;
}

interface RuntimeLike {
	pendingProviderRegistrations?: readonly PendingPathEntry[];
	pendingNativeProviderRegistrations?: readonly PendingPathEntry[];
	pendingVirtualModelRegistrations?: readonly PendingPathEntry[];
	mcpServers?: { list?(): readonly PendingPathEntry[] };
	registerProvider?: (...args: unknown[]) => unknown;
	registerNativeProvider?: (...args: unknown[]) => unknown;
	registerVirtualModel?: (...args: unknown[]) => unknown;
}

interface RunnerLike {
	readonly extensions?: readonly ExtensionRecordLike[];
	readonly runtime?: RuntimeLike;
}

interface LoadExtensionsResultLike {
	readonly runtime?: RuntimeLike;
}

interface CapabilityCaptureState {
	readonly providerPathsByRuntime: WeakMap<object, Set<string>>;
	readonly wrappedRuntimes: WeakSet<object>;
	activeRunner?: WeakRef<object>;
}

const CAPABILITY_CAPTURE_STATE_KEY = Symbol.for("conarti.pi-ui.subagent-capability-capture.v1");

function getCaptureState(): CapabilityCaptureState {
	const g = globalThis as Record<symbol, CapabilityCaptureState | undefined>;
	if (!g[CAPABILITY_CAPTURE_STATE_KEY]) {
		g[CAPABILITY_CAPTURE_STATE_KEY] = {
			providerPathsByRuntime: new WeakMap(),
			wrappedRuntimes: new WeakSet(),
		};
	}
	return g[CAPABILITY_CAPTURE_STATE_KEY]!;
}

function getOrCreateProviderPaths(runtime: object): Set<string> {
	const state = getCaptureState();
	let paths = state.providerPathsByRuntime.get(runtime);
	if (!paths) {
		paths = new Set<string>();
		state.providerPathsByRuntime.set(runtime, paths);
	}
	return paths;
}

function recordPendingEntries(target: Set<string>, entries: readonly PendingPathEntry[] | undefined): void {
	if (!Array.isArray(entries)) return;
	for (const entry of entries) {
		if (typeof entry?.extensionPath === "string" && entry.extensionPath.trim()) {
			target.add(entry.extensionPath);
		}
	}
}

function recordPendingProviders(runtime: RuntimeLike | undefined): void {
	if (!runtime || typeof runtime !== "object") return;
	const target = getOrCreateProviderPaths(runtime);
	recordPendingEntries(target, runtime.pendingProviderRegistrations);
	recordPendingEntries(target, runtime.pendingNativeProviderRegistrations);
	recordPendingEntries(target, runtime.pendingVirtualModelRegistrations);
}

function observeDynamicProviderRegistrations(runtime: RuntimeLike | undefined): void {
	if (!runtime || typeof runtime !== "object") return;
	const state = getCaptureState();
	if (state.wrappedRuntimes.has(runtime)) return;
	state.wrappedRuntimes.add(runtime);

	const target = getOrCreateProviderPaths(runtime);
	const wrap = (
		methodName: "registerProvider" | "registerNativeProvider" | "registerVirtualModel",
		pathArgIndex: number,
	) => {
		const orig = runtime[methodName];
		if (typeof orig !== "function") return;
		runtime[methodName] = (...args: unknown[]) => {
			const extPath = args[pathArgIndex];
			if (typeof extPath === "string" && extPath.trim()) {
				target.add(extPath);
			}
			return orig.apply(runtime, args);
		};
	};

	wrap("registerProvider", 2);
	wrap("registerNativeProvider", 1);
	wrap("registerVirtualModel", 1);
}

/**
 * Устанавливает прототипные хуки на `DefaultResourceLoader.getExtensions` и `ExtensionRunner.bindCore`
 * для структурного захвата расширений-провайдеров до их сброса в `createAgentSessionServices` (ADR-0011).
 */
export function installSubagentCapabilityCapture(): void {
	const loaderProto = DefaultResourceLoader?.prototype;
	if (loaderProto && typeof loaderProto === "object") {
		hookMethod(
			loaderProto,
			"getExtensions",
			"subagent.capabilityCapture.getExtensions",
			(self, args, original) => {
				const loaded = original.apply(self, args) as LoadExtensionsResultLike | undefined;
				if (loaded && typeof loaded === "object") {
					recordPendingProviders(loaded.runtime);
				}
				return loaded;
			},
		);
	}

	const runnerProto = ExtensionRunner?.prototype;
	if (!runnerProto || typeof runnerProto !== "object") return;

	hookMethod(runnerProto, "bindCore", "subagent.capabilityCapture.bindCore", (self, args, original) => {
		if (self && typeof self === "object") {
			const runner = self as RunnerLike;
			getCaptureState().activeRunner = new WeakRef(self);
			recordPendingProviders(runner.runtime);
			const result = original.apply(self, args);
			observeDynamicProviderRegistrations(runner.runtime);
			return result;
		}
		return original.apply(self, args);
	});

	hookMethod(runnerProto, "invalidate", "subagent.capabilityCapture.invalidate", (self, args, original) => {
		const state = getCaptureState();
		if (state.activeRunner?.deref() === self) {
			state.activeRunner = undefined;
		}
		return original.apply(self, args);
	});
}

function collectMcpExtensionPaths(runtime: RuntimeLike | undefined): Set<string> {
	const paths = new Set<string>();
	const servers = runtime?.mcpServers?.list?.();
	recordPendingEntries(paths, servers);
	return paths;
}

function toCapabilityDescriptor(
	ext: ExtensionRecordLike,
	providerPaths: ReadonlySet<string>,
	mcpPaths: ReadonlySet<string>,
): ExtensionCapabilityDescriptor | undefined {
	if (typeof ext.path !== "string" || !ext.path) return undefined;
	const resolved = typeof ext.resolvedPath === "string" ? ext.resolvedPath : undefined;
	const hasProvider = providerPaths.has(ext.path) || (resolved ? providerPaths.has(resolved) : false);
	const hasMcpServer = mcpPaths.has(ext.path) || (resolved ? mcpPaths.has(resolved) : false);
	const toolCallHandlers = ext.handlers?.get("tool_call");
	return {
		path: ext.path,
		resolvedPath: resolved,
		hasProvider,
		hasMcpServer,
		toolCount: ext.tools?.size ?? 0,
		hasToolCallHandler: Array.isArray(toolCallHandlers) && toolCallHandlers.length > 0,
		hasPlanFlag: ext.flags?.has("plan") ?? false,
	};
}

/**
 * Возвращает список аргументов `-e` для дочернего `Subagent`, отобранных структурно из активного `ExtensionRunner`.
 */
export function getCapturedCapabilityExtensionSpecs(options?: {
	readonly disableMcp?: boolean;
}): string[] {
	const state = getCaptureState();
	const runnerObj = state.activeRunner?.deref();
	if (!runnerObj) return [];
	const runner = runnerObj as RunnerLike;
	if (!Array.isArray(runner.extensions)) return [];

	const providerPaths =
		runner.runtime && typeof runner.runtime === "object"
			? (state.providerPathsByRuntime.get(runner.runtime) ?? new Set<string>())
			: new Set<string>();
	const mcpPaths = collectMcpExtensionPaths(runner.runtime);
	const descriptors: ExtensionCapabilityDescriptor[] = [];

	for (const ext of runner.extensions) {
		if (!ext || typeof ext !== "object") continue;
		const desc = toCapabilityDescriptor(ext, providerPaths, mcpPaths);
		if (desc) descriptors.push(desc);
	}

	return selectCapabilityExtensionSpecs(descriptors, options);
}
