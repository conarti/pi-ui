import { createHash } from "node:crypto";
import { basename, dirname, extname, normalize } from "node:path";
import type {
	ExtensionContext,
	ExtensionShortcut,
	ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import { getGlobalSlot } from "../../shared/global-slot.ts";

export const PI_UI_OWNER_ID = "@conarti/pi-ui";

export const SINGLETON_UI_SLOTS = [
	"footer",
	"header",
	"editor",
	"workingIndicator",
] as const;

export type SingletonUiSlot = (typeof SINGLETON_UI_SLOTS)[number];

export type CapabilityKind =
	| SingletonUiSlot
	| "command"
	| "shortcut"
	| "messageRenderer"
	| "entryRenderer"
	| "toolRenderer";

export interface ContendedSlotCandidate {
	readonly ownerId: string;
	readonly label: string;
}

export interface ContendedSlotSnapshot {
	readonly slotId: string;
	readonly kind: CapabilityKind;
	readonly target?: string;
	readonly activeOwnerId: string;
	readonly savedOwnerId?: string;
	readonly candidates: readonly ContendedSlotCandidate[];
}

export type SlotArbitrationPromptMode = "startup" | "manage";
export type SlotOwnershipChangeListener = (slotId: string, ownerId: string) => void;

export const COMMAND_PALETTE_CHORD = "ctrl+k";
export const LOCALLY_DISPATCHED_SHORTCUTS = [
	COMMAND_PALETTE_CHORD,
	"ctrl+l",
	"alt+t",
	"alt+s",
] as const;
export type LocallyDispatchedShortcut = (typeof LOCALLY_DISPATCHED_SHORTCUTS)[number];

export const CORE_TOOL_RENDERER_NAMES = new Set<string>([
	"read",
	"edit",
	"write",
	"bash",
	"powershell",
	"codemode",
]);

export interface RunnerCommandRecord {
	readonly name: string;
	readonly description?: string;
	handler: (args: string, ctx: ExtensionContext) => unknown;
	readonly [key: string]: unknown;
}

export interface RunnerToolRecord {
	readonly definition: {
		readonly name: string;
		execute?: (...args: unknown[]) => unknown;
		readonly renderCall?: unknown;
		readonly renderResult?: unknown;
		readonly [key: string]: unknown;
	};
	readonly sourceInfo?: unknown;
}

export interface RunnerExtensionRecord {
	readonly path?: string;
	readonly resolvedPath?: string;
	readonly sourceInfo?: {
		readonly source?: string;
		readonly path?: string;
	};
	readonly handlers?: Map<string, Array<(...args: unknown[]) => unknown>>;
	readonly commands?: Map<string, RunnerCommandRecord>;
	readonly shortcuts?: Map<string, ExtensionShortcut>;
	readonly tools?: Map<string, RunnerToolRecord>;
	readonly messageRenderers?: Map<string, unknown>;
	readonly entryRenderers?: Map<string, unknown>;
	readonly toolRenderers?: Array<(toolName: string, next: () => unknown) => unknown>;
}

export interface RunnerLike {
	readonly extensions?: RunnerExtensionRecord[];
	readonly runtime?: object;
	readonly mode?: string;
	readonly hasUI?: () => boolean;
	readonly getUIContext?: () => ExtensionUIContext;
	readonly createContext?: () => ExtensionContext;
}

const PI_UI_MARKED_FNS_KEY = Symbol.for("conarti.pi-ui.extension-owner-marked-fns.v1");
const WRAPPED_FNS_KEY = Symbol.for("conarti.pi-ui.slot-arbitration.wrapped-fns.v1");

const PI_UI_PATH_RE = /(?:^|[/\\]|npm:)@conarti[/\\]pi-ui(?:$|[/\\])/i;
const GENERIC_SOURCE_TOKENS = new Set([
	"local",
	"temporary",
	"user",
	"project",
	"cli",
	"unknown",
	"inline",
	"auto",
]);

const SENTINEL_TOOL_RENDERER = Object.freeze({
	renderCall: () => undefined,
	renderResult: () => undefined,
});

function getPiUiMarkedFns(): WeakSet<object> {
	return getGlobalSlot(PI_UI_MARKED_FNS_KEY, () => new WeakSet<object>());
}

function getWrappedFns(): WeakSet<object> {
	return getGlobalSlot(WRAPPED_FNS_KEY, () => new WeakSet<object>());
}

/**
 * Marks a `@conarti/pi-ui` command handler so `ExtensionRunner` can reliably
 * distinguish our extension from third-party plugins regardless of how it was loaded.
 */
export function markPiUiCommandHandler<T extends (...args: never[]) => unknown>(handler: T): T {
	getPiUiMarkedFns().add(handler);
	return handler;
}

export function isPiUiMarkedFunction(fn: unknown): boolean {
	return typeof fn === "function" && getPiUiMarkedFns().has(fn);
}

export function markWrappedFn<T extends (...args: never[]) => unknown>(fn: T): T {
	getWrappedFns().add(fn);
	return fn;
}

export function isWrappedFn(fn: unknown): boolean {
	return typeof fn === "function" && getWrappedFns().has(fn);
}

export function normalizeSlotOwnerId(owner: string | undefined): string | undefined {
	if (typeof owner !== "string") return undefined;
	const trimmed = owner.trim();
	if (!trimmed) return undefined;
	if (trimmed === "pi-ui" || trimmed === PI_UI_OWNER_ID) return PI_UI_OWNER_ID;
	return trimmed;
}

export function isSingletonSlot(slotId: string): slotId is SingletonUiSlot {
	return (SINGLETON_UI_SLOTS as readonly string[]).includes(slotId);
}

export function isBuiltinExtension(ext: RunnerExtensionRecord): boolean {
	return typeof ext.path === "string" && ext.path.startsWith("builtin:");
}

export function matchesExtensionSourcePath(ext: unknown, pathRegex: RegExp): boolean {
	if (!ext || typeof ext !== "object") return false;
	const rec = ext as {
		path?: unknown;
		resolvedPath?: unknown;
		sourceInfo?: { source?: unknown; path?: unknown };
	};
	const candidates = [rec.path, rec.resolvedPath, rec.sourceInfo?.source, rec.sourceInfo?.path];
	return candidates.some((candidate) => typeof candidate === "string" && pathRegex.test(candidate));
}

function hasPiUiMarkerInHandlers(handlers: RunnerExtensionRecord["handlers"]): boolean {
	if (!(handlers instanceof Map)) return false;
	for (const list of handlers.values()) {
		if (Array.isArray(list) && list.some(isPiUiMarkedFunction)) {
			return true;
		}
	}
	return false;
}

function hasPiUiMarkerInCommands(commands: RunnerExtensionRecord["commands"]): boolean {
	if (!(commands instanceof Map)) return false;
	for (const cmd of commands.values()) {
		if (cmd && isPiUiMarkedFunction(cmd.handler)) {
			return true;
		}
	}
	return false;
}

export function isPiUiExtension(ext: unknown): boolean {
	if (!ext || typeof ext !== "object") return false;
	const rec = ext as RunnerExtensionRecord;
	if (hasPiUiMarkerInHandlers(rec.handlers) || hasPiUiMarkerInCommands(rec.commands)) {
		return true;
	}
	return matchesExtensionSourcePath(rec, PI_UI_PATH_RE);
}

function sanitizeOwnerSlug(raw: string): string {
	const cleaned = raw
		.trim()
		.replace(/^npm:/i, "")
		.replace(/[^a-zA-Z0-9@/_.-]+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-|-$/g, "");
	return cleaned || "extension";
}

function extractNodeModulesPackage(filePath: string): string | undefined {
	const normalized = filePath.replaceAll("\\", "/");
	const idx = normalized.lastIndexOf("/node_modules/");
	if (idx === -1) return undefined;
	const parts = normalized
		.slice(idx + "/node_modules/".length)
		.split("/")
		.filter(Boolean);
	if (parts.length === 0) return undefined;
	if (parts[0]!.startsWith("@") && parts.length >= 2) {
		return `${parts[0]}/${parts[1]}`;
	}
	return parts[0];
}

function resolveCandidateFromSourceInfo(rec: RunnerExtensionRecord): string | undefined {
	const rawSource = rec.sourceInfo?.source?.trim();
	if (!rawSource) return undefined;
	const stripped = rawSource.replace(/^npm:/i, "").trim();
	if (!stripped || GENERIC_SOURCE_TOKENS.has(stripped.toLowerCase()) || stripped.startsWith("<")) {
		return undefined;
	}
	return stripped;
}

function resolveCandidateFromPath(rec: RunnerExtensionRecord): string | undefined {
	const rawPath = rec.path ?? rec.resolvedPath ?? rec.sourceInfo?.path ?? "";
	const inlineMatch = /^<inline:([^>]+)>$/.exec(rawPath);
	if (inlineMatch?.[1]) {
		const inner = inlineMatch[1].trim();
		return /^\d+$/.test(inner) ? `inline-${inner}` : inner;
	}
	if (!rawPath || rawPath.startsWith("<")) return undefined;
	const pkg = extractNodeModulesPackage(rawPath);
	if (pkg) return pkg;
	const base = basename(rawPath, extname(rawPath));
	if (base.toLowerCase() !== "index") return base;
	const parentName = basename(dirname(rawPath));
	return parentName && parentName !== "." ? parentName : base;
}

/**
 * Computes a stable extension owner ID for persistence in `pi-ui.json` (`slotOwners`)
 * and display in the `Slot Arbitration` modal card.
 */
export function deriveExtensionOwnerId(ext: unknown): string {
	if (isPiUiExtension(ext)) return PI_UI_OWNER_ID;
	const rec = (ext && typeof ext === "object" ? ext : {}) as RunnerExtensionRecord;
	const candidate = resolveCandidateFromSourceInfo(rec) ?? resolveCandidateFromPath(rec);
	const baseSlug = sanitizeOwnerSlug(candidate ?? "third-party");
	const path = rec.resolvedPath ?? rec.path ?? rec.sourceInfo?.path;
	if (!path || path.startsWith("<")) return baseSlug;
	/* The suffix does not depend on sibling extensions or load order; for npm packages, hash the path within the package. */
	const normalized = normalize(path).replaceAll("\\", "/");
	const pkg = extractNodeModulesPackage(normalized);
	const identity = pkg
		? normalized.slice(normalized.lastIndexOf("/node_modules/") + "/node_modules/".length)
		: normalized;
	const suffix = createHash("sha256").update(identity).digest("hex").slice(0, 12);
	return `${baseSlug}-${suffix}`;
}

export function findShortcutKeyIgnoreCase(
	map: Map<string, ExtensionShortcut> | undefined,
	normChord: string,
): string | undefined {
	if (!map) return undefined;
	if (map.has(normChord)) return normChord;
	for (const key of map.keys()) {
		if (key.trim().toLowerCase() === normChord) return key;
	}
	return undefined;
}

export function doesExtensionProvideToolRenderer(
	ext: RunnerExtensionRecord,
	toolName: string,
): boolean {
	const tool = ext.tools?.get(toolName);
	if (
		tool?.definition &&
		(typeof tool.definition.renderCall === "function" ||
			typeof tool.definition.renderResult === "function")
	) {
		return true;
	}
	for (const resolver of ext.toolRenderers ?? []) {
		try {
			const probed = resolver(toolName, () => SENTINEL_TOOL_RENDERER);
			if (probed !== undefined && probed !== SENTINEL_TOOL_RENDERER) {
				return true;
			}
		} catch {
			/* A third-party resolver error during probing must not break the session. */
		}
	}
	return false;
}

export function sortCandidates(candidates: ContendedSlotCandidate[]): ContendedSlotCandidate[] {
	return [...candidates].sort((a, b) => {
		if (a.ownerId === PI_UI_OWNER_ID) return -1;
		if (b.ownerId === PI_UI_OWNER_ID) return 1;
		return a.ownerId.localeCompare(b.ownerId);
	});
}

export function slotSortOrder(slot: ContendedSlotSnapshot): number {
	const singletonIdx = SINGLETON_UI_SLOTS.indexOf(slot.kind as SingletonUiSlot);
	if (singletonIdx !== -1) return singletonIdx;
	switch (slot.kind) {
		case "command":
			return 10;
		case "shortcut":
			return 20;
		case "messageRenderer":
			return 30;
		case "entryRenderer":
			return 40;
		case "toolRenderer":
			return 50;
		default:
			return 99;
	}
}

export type ContendedNamedKind =
	| "command"
	| "shortcut"
	| "messageRenderers"
	| "entryRenderers"
	| "toolRenderer";

function resolveContendedKeys(
	kind: ContendedNamedKind,
	piUiExt: RunnerExtensionRecord,
): Iterable<string> | undefined {
	switch (kind) {
		case "command":
			return piUiExt.commands?.size ? piUiExt.commands.keys() : undefined;
		case "shortcut":
			return piUiExt.shortcuts?.size
				? [...piUiExt.shortcuts.keys()].map((chord) => chord.trim().toLowerCase())
				: undefined;
		case "messageRenderers":
		case "entryRenderers": {
			const map = piUiExt[kind];
			return map instanceof Map && map.size > 0 ? map.keys() : undefined;
		}
		case "toolRenderer":
			return piUiExt.tools?.size
				? [...piUiExt.tools.keys()].filter((name) => !CORE_TOOL_RENDERER_NAMES.has(name))
				: undefined;
	}
}

function matchesContendedCapability(
	kind: ContendedNamedKind,
	ext: RunnerExtensionRecord,
	key: string,
): boolean {
	switch (kind) {
		case "command":
			return Boolean(ext.commands?.has(key));
		case "shortcut":
			return Boolean(findShortcutKeyIgnoreCase(ext.shortcuts, key));
		case "messageRenderers":
		case "entryRenderers": {
			const extMap = ext[kind];
			return extMap instanceof Map && extMap.has(key);
		}
		case "toolRenderer":
			return doesExtensionProvideToolRenderer(ext, key);
	}
}

export function collectContendedMap(
	kind: ContendedNamedKind,
	piUiExt: RunnerExtensionRecord | undefined,
	thirdParties: readonly RunnerExtensionRecord[],
	getOwnerId: (ext: RunnerExtensionRecord) => string,
): Map<string, Map<string, RunnerExtensionRecord>> {
	const out = new Map<string, Map<string, RunnerExtensionRecord>>();
	if (!piUiExt || thirdParties.length === 0) return out;
	const keys = resolveContendedKeys(kind, piUiExt);
	if (!keys) return out;
	for (const key of keys) {
		const contenders = new Map<string, RunnerExtensionRecord>();
		for (const ext of thirdParties) {
			if (matchesContendedCapability(kind, ext, key)) {
				contenders.set(getOwnerId(ext), ext);
			}
		}
		if (contenders.size > 0) {
			contenders.set(PI_UI_OWNER_ID, piUiExt);
			out.set(key, contenders);
		}
	}
	return out;
}

export function buildContendedSlotSnapshots(input: {
	readonly singletonCandidates: Record<SingletonUiSlot, Map<string, unknown>>;
	readonly piUiExt: RunnerExtensionRecord | undefined;
	readonly thirdParties: readonly RunnerExtensionRecord[];
	readonly getOwnerId: (ext: RunnerExtensionRecord) => string;
	readonly savedOwners: Readonly<Record<string, string>>;
}): ContendedSlotSnapshot[] {
	const snapshots: ContendedSlotSnapshot[] = [];
	const addSnapshot = (kind: CapabilityKind, owners: Iterable<string>, name?: string): void => {
		const slotId = name === undefined ? kind : `${kind}:${name}`;
		const ownerIds = [...owners];
		const savedOwnerId = normalizeSlotOwnerId(input.savedOwners[slotId]);
		snapshots.push({
			slotId,
			kind,
			target: kind === "command" ? `/${name}` : name,
			activeOwnerId:
				savedOwnerId && ownerIds.includes(savedOwnerId) ? savedOwnerId : PI_UI_OWNER_ID,
			savedOwnerId,
			candidates: sortCandidates(ownerIds.map((ownerId) => ({ ownerId, label: ownerId }))),
		});
	};

	for (const slot of SINGLETON_UI_SLOTS) {
		const map = input.singletonCandidates[slot];
		if (map.size > 1 && map.has(PI_UI_OWNER_ID)) addSnapshot(slot, map.keys());
	}

	const namedMappings: readonly [ContendedNamedKind, CapabilityKind][] = [
		["command", "command"],
		["shortcut", "shortcut"],
		["messageRenderers", "messageRenderer"],
		["entryRenderers", "entryRenderer"],
		["toolRenderer", "toolRenderer"],
	];
	for (const [sourceKind, capabilityKind] of namedMappings) {
		const contended = collectContendedMap(
			sourceKind,
			input.piUiExt,
			input.thirdParties,
			input.getOwnerId,
		);
		for (const [name, contenders] of contended) {
			addSnapshot(capabilityKind, contenders.keys(), name);
		}
	}

	return snapshots.sort((a, b) => {
		const diff = slotSortOrder(a) - slotSortOrder(b);
		return diff !== 0 ? diff : a.slotId.localeCompare(b.slotId);
	});
}
