import {
	createBashToolDefinition,
	createCodemodeExtension,
	createEditToolDefinition,
	createFindToolDefinition,
	createGrepToolDefinition,
	createLsToolDefinition,
	createPowerShellToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import type { AnyToolDefinition } from "./types.ts";

const factories = {
	read: createReadToolDefinition,
	write: createWriteToolDefinition,
	edit: createEditToolDefinition,
	bash: createBashToolDefinition,
	powershell: createPowerShellToolDefinition,
	grep: createGrepToolDefinition,
	find: createFindToolDefinition,
	ls: createLsToolDefinition,
};

const builtinRenderers = new Map<string, { call: string; result: string }>();
for (const [name, factory] of Object.entries(factories)) {
	try {
		const definition = factory(process.cwd());
		builtinRenderers.set(name, {
			call: String(definition.renderCall),
			result: String(definition.renderResult),
		});
	} catch {
		/* Отсутствующий эталонный рендерер не блокирует загрузку UI */
	}
}

if (typeof createCodemodeExtension === "function") {
	try {
		const probeApi: Partial<ExtensionAPI> = {
			appendEntry() {},
			getAllTools: () => [],
		};
		Reflect.set(probeApi, "registerTool", (definition: { renderCall?: unknown; renderResult?: unknown }) => {
			if (typeof definition?.renderCall === "function" && typeof definition?.renderResult === "function") {
				builtinRenderers.set("codemode", {
					call: String(definition.renderCall),
					result: String(definition.renderResult),
				});
			}
		});
		Reflect.set(probeApi, "getSettings", () => ({}));
		createCodemodeExtension()(probeApi as ExtensionAPI);
	} catch {
		/* На старых версиях хоста встроенный codemode может отсутствовать */
	}
}

export function hasAuthorRenderers(name: string, definition: AnyToolDefinition | undefined): boolean {
	if (!definition) return false;
	const builtin = builtinRenderers.get(name);
	return Boolean(
		(definition.renderCall && String(definition.renderCall) !== builtin?.call) ||
			(definition.renderResult && String(definition.renderResult) !== builtin?.result),
	);
}

export interface SyncNativeTimerOptions {
	readonly row: object;
	readonly name: string;
	readonly base: AnyToolDefinition | undefined;
	readonly native: boolean;
	readonly timing?: { readonly startedAt: number; readonly endedAt?: number };
}

export function syncNativeToolTimer(options: SyncNativeTimerOptions): void {
	const { row, name, base, native, timing } = options;
	if (
		!base ||
		!builtinRenderers.has(name) ||
		!["bash", "powershell", "codemode"].includes(name) ||
		hasAuthorRenderers(name, base)
	) {
		return;
	}
	const state = (
		row as {
			rendererState?: {
				startedAt?: number;
				endedAt?: number;
				interval?: ReturnType<typeof setInterval>;
			};
		}
	).rendererState;
	if (!state) return;
	if (native) {
		if (state.startedAt === undefined && timing) state.startedAt = timing.startedAt;
		if (state.endedAt === undefined && timing?.endedAt !== undefined) state.endedAt = timing.endedAt;
	} else if (state.interval !== undefined) {
		clearInterval(state.interval);
		state.interval = undefined;
	}
}

export function refreshRowShell(row: object): boolean {
	const target = row as {
		children?: unknown[];
		selfRenderContainer?: unknown;
		contentBox?: unknown;
		contentTextRegion?: unknown;
		hasRendererDefinition?(): boolean;
		getRenderShell?(): string;
		callRendererComponent?: unknown;
		resultRendererComponent?: unknown;
	};
	if (
		!Array.isArray(target.children) ||
		!target.selfRenderContainer ||
		!target.contentBox ||
		!target.contentTextRegion
	) {
		return false;
	}
	const wanted = target.hasRendererDefinition?.()
		? target.getRenderShell?.() === "self"
			? target.selfRenderContainer
			: target.contentBox
		: target.contentTextRegion;
	const shells: unknown[] = [target.selfRenderContainer, target.contentBox, target.contentTextRegion];
	const index = target.children.findIndex((child) => shells.includes(child));
	if (index >= 0 && target.children[index] !== wanted) {
		target.children[index] = wanted;
		target.callRendererComponent = undefined;
		target.resultRendererComponent = undefined;
		return true;
	}
	return false;
}
