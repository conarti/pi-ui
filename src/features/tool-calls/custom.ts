import { ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { hookMethod } from "../../shared/runtime-hooks.ts";
import { refreshRowShell } from "./rendering.ts";
import type { AnyToolDefinition } from "./types.ts";

const RESOLVER_KEY = Symbol.for("pi-compact-tools.custom.resolver.v2");
const LEGACY_RESOLVER_KEY = Symbol.for("pi-compact-tools.custom.resolver");
const ROUTED_METHODS = [
	"getCallRenderer",
	"getResultRenderer",
	"getRenderShell",
	"hasRendererDefinition",
] as const;

export interface ToolRow {
	toolName: string;
	toolDefinition?: AnyToolDefinition;
}

export interface RowRenderers {
	renderCall: NonNullable<AnyToolDefinition["renderCall"]>;
	renderResult: NonNullable<AnyToolDefinition["renderResult"]>;
}

export type RowResolver = (row: ToolRow) => RowRenderers | undefined;

type RoutedPrototype = Record<(typeof ROUTED_METHODS)[number], (...args: unknown[]) => unknown>;

export function setRowResolver(resolver: RowResolver | undefined): void {
	const holder = globalThis as Record<symbol, unknown>;
	holder[LEGACY_RESOLVER_KEY] = undefined;
	holder[RESOLVER_KEY] = resolver;
}

export function clearRowResolver(resolver: RowResolver): void {
	const holder = globalThis as Record<symbol, unknown>;
	if (holder[RESOLVER_KEY] === resolver) setRowResolver(undefined);
}

export function patchToolRows(prototype: object | undefined): boolean {
	if (!prototype) return false;
	const routed = prototype as RoutedPrototype;
	if (!ROUTED_METHODS.every((method) => typeof routed[method] === "function")) return false;

	hookMethod(prototype, "updateDisplay", "custom.refreshShell", (self, args, original) => {
		refreshRowShell(self);
		return original.apply(self, args);
	});

	const decisions = new WeakMap<
		object,
		{ resolver: RowResolver | undefined; renderers: RowRenderers | null }
	>();
	const owners = new WeakMap<object, { call?: unknown; result?: unknown }>();

	const changed = (row: object, kind: "call" | "result", renderer: unknown) => {
		let owner = owners.get(row);
		if (!owner) {
			owner = {};
			owners.set(row, owner);
		}
		if (owner[kind] !== renderer) {
			const field = kind === "call" ? "callRendererComponent" : "resultRendererComponent";
			(row as Record<string, unknown>)[field] = undefined;
			owner[kind] = renderer;
		}
		return renderer;
	};

	const resolve = (row: ToolRow): RowRenderers | undefined => {
		const resolver = (globalThis as Record<symbol, RowResolver | undefined>)[RESOLVER_KEY];
		let decision = decisions.get(row);
		if (!decision || decision.resolver !== resolver) {
			let renderers: RowRenderers | null;
			try {
				renderers = resolver?.(row) ?? null;
			} catch {
				renderers = null;
			}
			decision = { resolver, renderers };
			decisions.set(row, decision);
		}
		return decision.renderers ?? undefined;
	};

	hookMethod(prototype, "getCallRenderer", "custom.getCallRenderer", (self: ToolRow, args, original) => {
		return changed(self, "call", resolve(self)?.renderCall ?? original.apply(self, args));
	});
	hookMethod(prototype, "getResultRenderer", "custom.getResultRenderer", (self: ToolRow, args, original) => {
		return changed(self, "result", resolve(self)?.renderResult ?? original.apply(self, args));
	});
	hookMethod(prototype, "getRenderShell", "custom.getRenderShell", (self: ToolRow, args, original) => {
		return resolve(self) ? "self" : original.apply(self, args);
	});
	hookMethod(
		prototype,
		"hasRendererDefinition",
		"custom.hasRendererDefinition",
		(self: ToolRow, args, original) => {
			return resolve(self) ? true : original.apply(self, args);
		},
	);
	return true;
}

export function installToolRowPatch(): boolean {
	return patchToolRows(ToolExecutionComponent?.prototype);
}
