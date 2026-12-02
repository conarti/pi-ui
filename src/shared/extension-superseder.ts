import { ExtensionRunner } from "@earendil-works/pi-coding-agent";
import { hookMethod } from "./runtime-hooks.ts";

export type SupersededExtensionPredicate = (ext: unknown) => boolean;

const INTERNAL_REGISTRATION_DEPTH_KEY = Symbol.for(
	"conarti.pi-ui.internal-registration-depth.v1",
);
const SUPERSEDED_EXTENSION_PREDICATES_KEY = Symbol.for(
	"conarti.pi-ui.superseded-extension-predicates.v1",
);
const RUNNER_SUPERSEDED_STATE_KEY = Symbol.for(
	"conarti.pi-ui.runner-superseded-state.v1",
);

const INTERNAL_STACK_TOKENS = [
	"extension-superseder",
	"supersede-external",
	"supersede-quote-blocks",
] as const;

const RUNNER_METHODS_TO_GUARD = [
	"bindCore",
	"setUIContext",
	"getShortcuts",
	"getEntryRenderer",
	"getMessageRenderer",
	"hasHandlers",
	"resolveRegisteredCommands",
	"emit",
	"emitContext",
	"emitInput",
	"emitMessageEnd",
] as const;

function getRegistrationDepthSlot(): { depth: number } {
	const g = globalThis as Record<symbol, { depth: number } | undefined>;
	if (!g[INTERNAL_REGISTRATION_DEPTH_KEY]) {
		g[INTERNAL_REGISTRATION_DEPTH_KEY] = { depth: 0 };
	}
	return g[INTERNAL_REGISTRATION_DEPTH_KEY]!;
}

function getPredicatesMap(): Map<string, SupersededExtensionPredicate> {
	const g = globalThis as Record<symbol, Map<string, SupersededExtensionPredicate> | undefined>;
	if (!g[SUPERSEDED_EXTENSION_PREDICATES_KEY]) {
		g[SUPERSEDED_EXTENSION_PREDICATES_KEY] = new Map();
	}
	return g[SUPERSEDED_EXTENSION_PREDICATES_KEY]!;
}

export function withConartiInternalRegistration<T>(fn: () => T): T {
	const slot = getRegistrationDepthSlot();
	slot.depth += 1;
	try {
		return fn();
	} finally {
		slot.depth -= 1;
	}
}

export function isConartiInternalRegistrationActive(): boolean {
	return getRegistrationDepthSlot().depth > 0;
}

export function matchesExtensionSourcePath(ext: unknown, pathRegex: RegExp): boolean {
	if (!ext || typeof ext !== "object") return false;
	const rec = ext as {
		path?: unknown;
		resolvedPath?: unknown;
		sourceInfo?: { source?: unknown; path?: unknown };
	};
	const candidates = [
		rec.path,
		rec.resolvedPath,
		rec.sourceInfo?.source,
		rec.sourceInfo?.path,
	];
	return candidates.some((candidate) => typeof candidate === "string" && pathRegex.test(candidate));
}

type SupersededWidgetPredicate = (ext: unknown, key: string) => boolean;
const SUPERSEDED_WIDGET_PREDICATES_KEY = Symbol.for("conarti.pi-ui.superseded-widget-predicates.v1");

function getWidgetPredicates(): Map<string, SupersededWidgetPredicate> {
	const globals = globalThis as Record<symbol, Map<string, SupersededWidgetPredicate> | undefined>;
	return globals[SUPERSEDED_WIDGET_PREDICATES_KEY] ??= new Map();
}

export function registerSupersededWidgetPredicate(id: string, predicate: SupersededWidgetPredicate): void {
	getWidgetPredicates().set(id, predicate);
}

export function isSupersededWidget(ext: unknown, key: string): boolean {
	for (const predicate of getWidgetPredicates().values()) {
		if (predicate(ext, key)) return true;
	}
	return false;
}

export function isSupersededExtension(ext: unknown): boolean {
	if (!ext || typeof ext !== "object") return false;
	for (const predicate of getPredicatesMap().values()) {
		if (predicate(ext)) return true;
	}
	return false;
}

interface RunnerSupersededState {
	readonly matchedByRunner: WeakMap<object, Set<string>>;
	lastActiveRunner?: WeakRef<object>;
}

function getRunnerSupersededState(): RunnerSupersededState {
	const g = globalThis as Record<symbol, RunnerSupersededState | undefined>;
	if (!g[RUNNER_SUPERSEDED_STATE_KEY]) {
		g[RUNNER_SUPERSEDED_STATE_KEY] = { matchedByRunner: new WeakMap() };
	}
	return g[RUNNER_SUPERSEDED_STATE_KEY]!;
}

function recordRunnerSupersededPredicate(runner: object, predicateId: string): void {
	const state = getRunnerSupersededState();
	let matched = state.matchedByRunner.get(runner);
	if (!matched) {
		matched = new Set();
		state.matchedByRunner.set(runner, matched);
	}
	matched.add(predicateId);
}

export function hasSupersededExtensionInActiveRunner(predicateId: string): boolean {
	const state = getRunnerSupersededState();
	const runner = state.lastActiveRunner?.deref();
	if (!runner) return false;
	return state.matchedByRunner.get(runner)?.has(predicateId) ?? false;
}

function collectMatchedPredicates(
	ext: object,
	predicates: ReadonlyMap<string, SupersededExtensionPredicate>,
): string[] {
	const matched: string[] = [];
	for (const [predicateId, predicate] of predicates.entries()) {
		if (predicate(ext)) matched.push(predicateId);
	}
	return matched;
}

function clearSupersededExtensionRegistrations(ext: object): void {
	const rec = ext as {
		shortcuts?: Map<unknown, unknown>;
		commands?: Map<unknown, unknown>;
		handlers?: Map<unknown, unknown>;
		entryRenderers?: Map<unknown, unknown>;
		messageRenderers?: Map<unknown, unknown>;
	};
	rec.shortcuts?.clear?.();
	rec.commands?.clear?.();
	rec.handlers?.clear?.();
	rec.entryRenderers?.clear?.();
	rec.messageRenderers?.clear?.();
}

export function neutralizeRunnerExtensions(runner: unknown): void {
	if (!runner || typeof runner !== "object") return;
	const extensions = (runner as { extensions?: unknown[] }).extensions;
	if (!Array.isArray(extensions)) return;
	const predicates = getPredicatesMap();
	if (predicates.size === 0) return;

	getRunnerSupersededState().lastActiveRunner = new WeakRef(runner);

	for (const ext of extensions) {
		if (!ext || typeof ext !== "object") continue;
		const matchedIds = collectMatchedPredicates(ext, predicates);
		if (matchedIds.length === 0) continue;
		for (const predicateId of matchedIds) {
			recordRunnerSupersededPredicate(runner, predicateId);
		}
		clearSupersededExtensionRegistrations(ext);
	}
}

function installSharedExtensionRunnerNeutralizer(): void {
	const proto = (ExtensionRunner as unknown as { prototype?: object } | undefined)?.prototype;
	if (!proto) return;

	for (const methodName of RUNNER_METHODS_TO_GUARD) {
		hookMethod(
			proto,
			methodName,
			`extensionSuperseder.neutralize.${methodName}`,
			(self, args, original) => {
				neutralizeRunnerExtensions(self);
				return original.apply(self, args);
			},
		);
	}
}

export function registerSupersededExtensionPredicate(
	id: string,
	predicate: SupersededExtensionPredicate,
): void {
	getPredicatesMap().set(id, predicate);
	installSharedExtensionRunnerNeutralizer();
}

export function captureExternalCallerSignature(): string {
	const rawStack = new Error("captureExternalCallerSignature").stack ?? "";
	const frames = rawStack
		.split("\n")
		.slice(1)
		.map((line) => line.trim())
		.filter(
			(line) =>
				line.startsWith("at ") &&
				!INTERNAL_STACK_TOKENS.some((token) => line.includes(token)),
		);
	if (frames.length === 0) return "";
	const topWithoutLineCol = frames[0]!.replace(/:\d+:\d+(\)?)$/, "$1");
	return `${topWithoutLineCol}\n${frames.slice(1).join("\n")}`;
}
