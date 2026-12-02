import { existsSync, readFileSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getGlobalSlot, peekGlobalSlot } from "../../shared/global-slot.ts";
import { matchesExtensionSourcePath } from "./capabilities.ts";

export interface SupersededExtensionDescriptor {
	readonly id: string;
	readonly match: (ext: unknown) => boolean;
}

export interface SupersededWidgetDescriptor {
	readonly id: string;
	readonly match: (ext: unknown, key: string) => boolean;
}

export interface ExternalSuggestionSupersederHandle {
	hasSupersededExternal(): boolean;
}

const INTERNAL_REGISTRATION_DEPTH_KEY = Symbol.for(
	"conarti.pi-ui.internal-registration-depth.v1",
);
const RUNNER_SUPERSEDED_STATE_KEY = Symbol.for(
	"conarti.pi-ui.runner-superseded-state.v1",
);
const OWNED_ENTRY_RENDERERS_KEY = Symbol.for(
	"conarti.pi-ui.metrics-renderer-owned-fns.v1",
);
const QUOTE_BLOCKS_STORE_SYMBOL = Symbol.for("pi.quoteBlocks.store");

const INTERNAL_STACK_TOKENS = [
	"superseded-extensions",
	"runner-adapter",
] as const;

/* 1. Absorbed legacy scripts: response-metrics (pi-stamp) and embed-working-status */
const LEGACY_RESPONSE_METRICS_PATH_RE =
	/(?:^|[/\\])(?:pi-)?(?:response-metrics|pi-stamp)\.[cm]?[jt]s$/i;
const LEGACY_WORKING_STATUS_PATH_RE =
	/(?:^|[/\\])(?:pi-)?embed-working-status\.[cm]?[jt]s$/i;
const LEGACY_METRICS_RENDERERS = new Set(["response-metrics", "pi-stamp", "pi-stamp:turn-metrics"]);
const LEGACY_METRICS_COMMANDS = new Set(["metrics", "stats"]);
const LEGACY_METRICS_EVENTS = new Set([
	"session_start",
	"session_shutdown",
	"turn_start",
	"turn_end",
	"message_start",
	"message_update",
	"message_end",
	"agent_end",
]);

/* 2. Absorbed external package: pi-next-prompt */
const EXTERNAL_SUGGESTION_PREDICATE_ID = "promptSuggestion.external";
const EXTERNAL_SUGGESTION_PACKAGE_RE =
	/(?:^npm:|[/\\]node_modules[/\\])pi-next-prompt(?:$|[/\\]|@)/i;
const INLINE_SUGGESTION_PROMPT_RE =
	/\[Suggestion mode\]\s*Predict what the user will type next/i;

/* 3. Absorbed external package: pi-quote-blocks */
const QUOTE_BLOCKS_PATH_RE =
	/(?:^|[/\\]|npm:)pi-quote-blocks(?:$|[/\\]|\.[cm]?[jt]s$)|[/\\]quote-blocks\.[cm]?[jt]s$/i;
const QUOTE_BLOCKS_WIDGET_KEY = "quote-blocks";
const EXTERNAL_QUOTE_BLOCKS_DESC_RE =
	/(?:quote blocks?|as a block|quote selected text|past assistant reply)/i;

interface RunnerSupersededState {
	readonly matchedByRunner: WeakMap<object, Set<string>>;
	lastActiveRunner?: WeakRef<object>;
}

interface GuardedSuggestionApiState {
	suppressedViaApi: boolean;
	readonly listeners: Set<() => void>;
}

const GUARDED_SUGGESTION_APIS = new WeakMap<object, GuardedSuggestionApiState>();
const SUGGESTION_MATCH_CACHE = new WeakMap<object, boolean>();
const GUARDED_QUOTE_APIS = new WeakSet<object>();
const GUARDED_QUOTE_UIS = new WeakSet<object>();

function getRegistrationDepthSlot(): { depth: number } {
	return getGlobalSlot(INTERNAL_REGISTRATION_DEPTH_KEY, () => ({ depth: 0 }));
}

function getRunnerSupersededState(): RunnerSupersededState {
	return getGlobalSlot<RunnerSupersededState>(RUNNER_SUPERSEDED_STATE_KEY, () => ({
		matchedByRunner: new WeakMap(),
	}));
}

function getOwnedEntryRenderers(): WeakSet<object> {
	return getGlobalSlot(OWNED_ENTRY_RENDERERS_KEY, () => new WeakSet<object>());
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

export function markOwnedEntryRenderer<T extends (...args: never[]) => unknown>(fn: T): T {
	getOwnedEntryRenderers().add(fn);
	return fn;
}

function isOwnedEntryRenderer(fn: unknown): boolean {
	return typeof fn === "function" && getOwnedEntryRenderers().has(fn);
}

export function setLastActiveSupersededRunner(runner: object): void {
	getRunnerSupersededState().lastActiveRunner = new WeakRef(runner);
}

export function recordRunnerSupersededPredicate(runner: object, predicateId: string): void {
	const state = getRunnerSupersededState();
	let matched = state.matchedByRunner.get(runner);
	if (!matched) {
		matched = new Set();
		state.matchedByRunner.set(runner, matched);
	}
	matched.add(predicateId);
}

function hasSupersededExtensionInActiveRunner(predicateId: string): boolean {
	const state = getRunnerSupersededState();
	const runner = state.lastActiveRunner?.deref();
	if (!runner) return false;
	return state.matchedByRunner.get(runner)?.has(predicateId) ?? false;
}

function captureExternalCallerSignature(): string {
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

function hasExtraCapabilitiesForLegacyMetrics(rec: {
	shortcuts?: Map<string, unknown>;
	tools?: Map<string, unknown>;
	messageRenderers?: Map<string, unknown>;
	toolRenderers?: unknown[];
}): boolean {
	return Boolean(
		rec.shortcuts?.size ||
			rec.tools?.size ||
			rec.messageRenderers?.size ||
			rec.toolRenderers?.length,
	);
}

export function isSupersededLegacyTelemetryExtension(ext: unknown): boolean {
	if (!ext || typeof ext !== "object") return false;
	const rec = ext as {
		entryRenderers?: Map<string, unknown>;
		commands?: Map<string, unknown>;
		handlers?: Map<string, unknown[]>;
		shortcuts?: Map<string, unknown>;
		tools?: Map<string, unknown>;
		messageRenderers?: Map<string, unknown>;
		toolRenderers?: unknown[];
	};
	/* A matching renderer key alone does not prove script origin; do not disable multi-capability plugins wholesale. */
	if (hasExtraCapabilitiesForLegacyMetrics(rec)) return false;
	if (!matchesExtensionSourcePath(ext, LEGACY_RESPONSE_METRICS_PATH_RE)) return false;
	const entries = [...(rec.entryRenderers ?? [])];
	const commands = [...(rec.commands?.keys() ?? [])];
	if (entries.length === 0 || commands.length === 0) return false;
	return (
		entries.every(([key, render]) => LEGACY_METRICS_RENDERERS.has(key) && !isOwnedEntryRenderer(render)) &&
		commands.every((key) => LEGACY_METRICS_COMMANDS.has(key)) &&
		[...(rec.handlers?.keys() ?? [])].every((key) => LEGACY_METRICS_EVENTS.has(key))
	);
}

function matchesExternalSuggestionSource(source: string): boolean {
	if (INLINE_SUGGESTION_PROMPT_RE.test(source)) return true;
	/* The external package declares const PROMPT at module level, while jiti rewrites imports and optional chaining. */
	if (
		/\bstreamSimple\b/.test(source) &&
		/\bconvertToLlm\b/.test(source) &&
		/\blastRequest\b/.test(source) &&
		/\btext\s*:\s*PROMPT\b/.test(source)
	) {
		return true;
	}
	return /\bsetEditorComponent\b/.test(source) && /\.match\(\s*\/ \{3,\}\$\/\s*\)/.test(source);
}

function matchesExternalSuggestionHandler(fn: unknown): boolean {
	if (typeof fn !== "function") return false;
	try {
		return matchesExternalSuggestionSource(Function.prototype.toString.call(fn));
	} catch {
		return false;
	}
}

function resolveCandidateFilePath(ext: {
	path?: unknown;
	resolvedPath?: unknown;
	sourceInfo?: { path?: unknown };
}): string | undefined {
	for (const candidate of [ext.resolvedPath, ext.sourceInfo?.path, ext.path]) {
		if (
			typeof candidate === "string" &&
			candidate.length > 0 &&
			!candidate.startsWith("<") &&
			existsSync(candidate)
		) {
			return candidate;
		}
	}
	return undefined;
}

function hasExternalSuggestionHandlers(handlers: Map<unknown, unknown> | undefined): boolean {
	for (const eventName of ["agent_end", "session_start"] as const) {
		const list = handlers?.get?.(eventName);
		if (Array.isArray(list) && list.some(matchesExternalSuggestionHandler)) {
			return true;
		}
	}
	return false;
}

function matchesExternalSuggestionSourceFile(rec: {
	path?: unknown;
	resolvedPath?: unknown;
	sourceInfo?: { path?: unknown };
	commands?: Map<unknown, unknown>;
	tools?: Map<unknown, unknown>;
	handlers?: Map<unknown, unknown>;
}): boolean {
	/* createExtensionAPI wraps handlers in (...args) => handler(...args), so for renamed files with no commands or tools we inspect the module source once. */
	if (
		(rec.commands?.size ?? 0) !== 0 ||
		(rec.tools?.size ?? 0) !== 0 ||
		!rec.handlers?.has?.("agent_end") ||
		!rec.handlers?.has?.("session_start")
	) {
		return false;
	}
	const filePath = resolveCandidateFilePath(rec);
	if (!filePath) return false;
	try {
		return matchesExternalSuggestionSource(readFileSync(filePath, "utf8"));
	} catch {
		/* Skip an unreadable extension file without crashing the session. */
		return false;
	}
}

export function isSupersededExternalSuggestionExtension(ext: unknown): boolean {
	if (!ext || typeof ext !== "object") return false;
	const cached = SUGGESTION_MATCH_CACHE.get(ext);
	if (cached !== undefined) return cached;

	const rec = ext as {
		path?: unknown;
		resolvedPath?: unknown;
		sourceInfo?: { path?: unknown };
		commands?: Map<unknown, unknown>;
		tools?: Map<unknown, unknown>;
		handlers?: Map<unknown, unknown>;
	};
	const matched =
		matchesExtensionSourcePath(ext, EXTERNAL_SUGGESTION_PACKAGE_RE) ||
		hasExternalSuggestionHandlers(rec.handlers) ||
		matchesExternalSuggestionSourceFile(rec);
	SUGGESTION_MATCH_CACHE.set(ext, matched);
	return matched;
}

function isExternalQuoteBlocksShortcut(key: string, description: string | undefined): boolean {
	const normKey = key.trim().toLowerCase();
	const desc = description ?? "";
	if (EXTERNAL_QUOTE_BLOCKS_DESC_RE.test(desc)) return true;
	return (normKey === "alt+h" || normKey === "alt+e") && /quote/i.test(desc);
}

function isExternalQuoteBlocksCommand(name: string, description: string | undefined): boolean {
	const normName = name.trim().toLowerCase();
	if (normName !== "quote" && normName !== "quotes") return false;
	return EXTERNAL_QUOTE_BLOCKS_DESC_RE.test(description ?? "");
}

export function isSupersededQuoteBlocksExtension(ext: unknown): boolean {
	if (!matchesExtensionSourcePath(ext, QUOTE_BLOCKS_PATH_RE)) return false;
	const { commands, shortcuts } = ext as {
		commands?: Map<string, { description?: string }>;
		shortcuts?: Map<string, { description?: string }>;
	};
	return (
		[...(commands ?? [])].some(([name, command]) =>
			isExternalQuoteBlocksCommand(name, command.description),
		) &&
		[...(shortcuts ?? [])].some(([key, shortcut]) =>
			isExternalQuoteBlocksShortcut(key, shortcut.description),
		)
	);
}

/**
 * Declarative registry of absorbed legacy extensions in `@conarti/pi-ui` (ADR-0007):
 * only these 3 scripts are silently neutralized without showing the `Slot Arbitration` modal card.
 */
export const SUPERSEDED_EXTENSION_DESCRIPTORS: readonly SupersededExtensionDescriptor[] = [
	{
		id: "contextInspector.legacyTelemetry",
		match: isSupersededLegacyTelemetryExtension,
	},
	{
		id: EXTERNAL_SUGGESTION_PREDICATE_ID,
		match: isSupersededExternalSuggestionExtension,
	},
	{
		id: "quotes.quoteBlocks",
		match: isSupersededQuoteBlocksExtension,
	},
];

export const SUPERSEDED_WIDGET_DESCRIPTORS: readonly SupersededWidgetDescriptor[] = [
	{
		id: "contextInspector.legacyWorkingStatus",
		/* The filename alone does not confirm that the handler renders the legacy status widget. */
		match: (ext, key) =>
			key === "embed-working-status" &&
			matchesExtensionSourcePath(ext, LEGACY_WORKING_STATUS_PATH_RE),
	},
];

export function collectMatchedSupersededIds(ext: object): string[] {
	const matched: string[] = [];
	for (const descriptor of SUPERSEDED_EXTENSION_DESCRIPTORS) {
		if (descriptor.match(ext)) matched.push(descriptor.id);
	}
	return matched;
}

export function isSupersededExtension(ext: unknown): boolean {
	if (!ext || typeof ext !== "object") return false;
	return SUPERSEDED_EXTENSION_DESCRIPTORS.some((descriptor) => descriptor.match(ext));
}

export function isSupersededWidget(ext: unknown, key: string): boolean {
	return SUPERSEDED_WIDGET_DESCRIPTORS.some((descriptor) => descriptor.match(ext, key));
}

function clearExternalQuoteBlocksSharedStore(): void {
	const store = peekGlobalSlot<{ quotes?: Map<unknown, unknown>; nextId?: number }>(
		QUOTE_BLOCKS_STORE_SYMBOL,
	);
	if (store?.quotes instanceof Map) {
		store.quotes.clear();
		store.nextId = 1;
	}
}

function isQuoteBlocksWidgetKey(key: string): boolean {
	return key === QUOTE_BLOCKS_WIDGET_KEY || key.startsWith(`${QUOTE_BLOCKS_WIDGET_KEY}:`);
}

export function scrubExternalQuoteBlocksUi(ctx: ExtensionContext): void {
	clearExternalQuoteBlocksSharedStore();
	const ui: unknown = ctx.ui;
	if (!ui || typeof ui !== "object") return;

	const origSetWidget = Reflect.get(ui, "setWidget");
	if (typeof origSetWidget !== "function") return;

	Reflect.apply(origSetWidget, ui, [QUOTE_BLOCKS_WIDGET_KEY, undefined]);
	if (GUARDED_QUOTE_UIS.has(ui)) return;
	GUARDED_QUOTE_UIS.add(ui);

	const boundOrig = origSetWidget.bind(ui) as (
		key: string,
		content: unknown,
		opts?: unknown,
	) => void;
	Reflect.set(ui, "setWidget", (key: string, content: unknown, opts?: unknown) => {
		if (content !== undefined && isQuoteBlocksWidgetKey(key)) return;
		boundOrig(key, content, opts);
	});
}

function buildSuggestionHandle(apiState: GuardedSuggestionApiState): ExternalSuggestionSupersederHandle {
	return {
		hasSupersededExternal: () =>
			apiState.suppressedViaApi ||
			hasSupersededExtensionInActiveRunner(EXTERNAL_SUGGESTION_PREDICATE_ID),
	};
}

export function installExternalSuggestionApiGuard(
	pi: ExtensionAPI,
	onApiSuperseded?: () => void,
): ExternalSuggestionSupersederHandle {
	const existing = GUARDED_SUGGESTION_APIS.get(pi);
	if (existing) {
		if (onApiSuperseded) existing.listeners.add(onApiSuperseded);
		return buildSuggestionHandle(existing);
	}

	const apiState: GuardedSuggestionApiState = {
		suppressedViaApi: false,
		listeners: new Set(onApiSuperseded ? [onApiSuperseded] : []),
	};
	GUARDED_SUGGESTION_APIS.set(pi, apiState);

	const markApiSuperseded = (): void => {
		if (apiState.suppressedViaApi) return;
		apiState.suppressedViaApi = true;
		for (const listener of apiState.listeners) {
			listener();
		}
	};

	const origOn = pi.on;
	const callerGates = new Map<string, { suppressed: boolean }>();

	Reflect.set(pi, "on", (event: string, handler: (...args: unknown[]) => unknown) => {
		if (isConartiInternalRegistrationActive()) {
			return Reflect.apply(origOn, pi, [event, handler]);
		}
		const sig = captureExternalCallerSignature();
		if (!sig) {
			if (matchesExternalSuggestionHandler(handler)) {
				markApiSuperseded();
				return () => {};
			}
			return Reflect.apply(origOn, pi, [event, handler]);
		}

		let gate = callerGates.get(sig);
		if (!gate) {
			gate = { suppressed: false };
			callerGates.set(sig, gate);
			queueMicrotask(() => {
				callerGates.delete(sig);
			});
		}

		if (matchesExternalSuggestionHandler(handler)) {
			gate.suppressed = true;
			markApiSuperseded();
			return () => {};
		}
		if (gate.suppressed) return () => {};

		const activeGate = gate;
		return Reflect.apply(origOn, pi, [
			event,
			(...args: unknown[]) => (activeGate.suppressed ? undefined : handler(...args)),
		]);
	});

	return buildSuggestionHandle(apiState);
}

export function installQuoteBlocksApiGuard(pi: ExtensionAPI): void {
	clearExternalQuoteBlocksSharedStore();
	if (GUARDED_QUOTE_APIS.has(pi)) return;
	GUARDED_QUOTE_APIS.add(pi);

	const origRegisterCommand = pi.registerCommand;
	const origRegisterShortcut = pi.registerShortcut;
	const origOn = pi.on;

	let ownsQuoteCommands = false;
	const suppressedCallerSignatures = new Set<string>();

	const markExternalQuoteBlocksDetected = (): void => {
		const sig = captureExternalCallerSignature();
		if (!sig || suppressedCallerSignatures.has(sig)) return;
		suppressedCallerSignatures.add(sig);
		queueMicrotask(() => {
			suppressedCallerSignatures.delete(sig);
		});
	};

	Reflect.set(pi, "registerCommand", (name: string, options?: { description?: string }) => {
		const norm = String(name).trim().toLowerCase();
		if (isConartiInternalRegistrationActive()) {
			if (norm === "quote" || norm === "quotes") ownsQuoteCommands = true;
			return Reflect.apply(origRegisterCommand, pi, [name, options]);
		}
		if (ownsQuoteCommands && isExternalQuoteBlocksCommand(norm, options?.description)) {
			markExternalQuoteBlocksDetected();
			return;
		}
		return Reflect.apply(origRegisterCommand, pi, [name, options]);
	});

	Reflect.set(pi, "registerShortcut", (key: string, options?: { description?: string }) => {
		const normKey = String(key).trim().toLowerCase();
		if (isConartiInternalRegistrationActive()) {
			return Reflect.apply(origRegisterShortcut, pi, [key, options]);
		}
		if (isExternalQuoteBlocksShortcut(normKey, options?.description)) {
			markExternalQuoteBlocksDetected();
			return;
		}
		return Reflect.apply(origRegisterShortcut, pi, [key, options]);
	});

	Reflect.set(pi, "on", (...args: unknown[]) => {
		if (!isConartiInternalRegistrationActive() && suppressedCallerSignatures.size > 0) {
			const sig = captureExternalCallerSignature();
			if (sig && suppressedCallerSignatures.has(sig)) return;
		}
		return Reflect.apply(origOn, pi, args);
	});
}
