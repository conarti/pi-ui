import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { TOOL_DENSITY_PRESETS, type ToolDensityPreset } from "../../shared/pi-ui-config.ts";
import type { ExtractedCommandOutput } from "./invocation.ts";
import type { CodeDiffLine } from "./layout.ts";

export const SUPPORTED_TOOLS = [
	"read",
	"write",
	"edit",
	"bash",
	"powershell",
	"grep",
	"find",
	"ls",
] as const;
export const SUPPORTED_TOOL_SET = new Set<string>(SUPPORTED_TOOLS);
export const CORE_RENDERER_TOOLS = new Set<string>([
	"read",
	"edit",
	"write",
	"bash",
	"powershell",
	"codemode",
]);

export type CompactToolName = (typeof SUPPORTED_TOOLS)[number];
export type ToolArgs = Record<string, unknown>;
export type AnyToolDefinition = ReturnType<
	Parameters<Parameters<NonNullable<ExtensionAPI["registerToolRenderer"]>>[0]>[1]
> extends infer TRenderers | undefined
	? NonNullable<TRenderers>
	: Pick<ToolDefinition, "renderShell" | "renderCall" | "renderResult">;

export const DISPLAY_MODES = ["normal", "silent"] as const;
export type DisplayMode = (typeof DISPLAY_MODES)[number];
export const TOOL_DENSITIES = TOOL_DENSITY_PRESETS;
export type ToolDensity = ToolDensityPreset;
export const DISPLAY_STYLES = [
	"density",
	"balanced",
	"compact",
	"grouped",
	"diff-focus",
	"detailed",
	"off",
] as const;
export type DisplayStyle = (typeof DISPLAY_STYLES)[number];
export type RowKind = "file" | "shell" | "custom";

export interface ToolRow {
	toolName: string;
	toolDefinition?: AnyToolDefinition;
}

export interface RowRenderers {
	renderCall: NonNullable<AnyToolDefinition["renderCall"]>;
	renderResult: NonNullable<AnyToolDefinition["renderResult"]>;
}

export interface CustomToolsConfig {
	enabled: boolean;
	auto_compact: boolean;
	exclude: string[];
}

export interface CompactToolsConfig {
	mode: DisplayMode;
	style: DisplayStyle;
	density: ToolDensity;
	tools: CompactToolName[];
	auto_compact: Record<CompactToolName, boolean> & { [tool: string]: boolean | undefined };
	custom_tools: CustomToolsConfig;
	previewLines: number;
	thinking: boolean;
	working: boolean;
}

/**
 * Неизменяемый снимок результата вызова инструмента, вычисляемый один раз при поступлении ответа
 * и совместно читаемый шапкой и телом строки без побочной обратной мутации.
 */
export interface RowResultSnapshot {
	readonly output: string;
	readonly isError: boolean;
	readonly isPartial: boolean;
	readonly hasImages: boolean;
	readonly exitCode?: number;
	readonly changes?: { readonly added: number; readonly removed: number };
	readonly diffLines?: readonly CodeDiffLine[];
	readonly extractedCmd?: ExtractedCommandOutput;
	readonly lineSummary?: string;
	readonly nestedSummary?: string;
	readonly failureReason?: string;
}

export interface RowResultCacheKey {
	readonly content: unknown;
	readonly details: unknown;
	readonly isPartial: boolean;
	readonly expanded: boolean | undefined;
	readonly preview: boolean | undefined;
	readonly isError: boolean;
	readonly configRevision: object | undefined;
	readonly palette: object;
	readonly durationMs: number | undefined;
	readonly outputPad: number | undefined;
	readonly expandKey: string;
}

export interface RowState {
	expanded?: boolean;
	preview?: boolean;
	hasResult?: boolean;
	lastHostExpanded?: boolean;
	configRevision?: object;
	finished?: boolean;
	startedAt?: number;
	endedAt?: number;
	durationMs?: number;
	resultSnapshot?: RowResultSnapshot;
	resultCacheKey?: RowResultCacheKey;
}

type BaseRenderContext = Parameters<NonNullable<AnyToolDefinition["renderCall"]>>[2];
export type RenderContext<TArgs = ToolArgs> = Omit<
	BaseRenderContext,
	"args" | "state" | "durationMs" | "outputPad" | "keyText" | "keyHint"
> & {
	args: TArgs;
	state: RowState;
	durationMs?: number;
	outputPad?: number;
	keyText?: (keybinding: "app.tools.expand") => string;
	keyHint?: (keybinding: "app.tools.expand", description: string) => string;
};

export function toolExpandKey(ctx: Pick<RenderContext, "keyText">): string {
	return ctx.keyText?.("app.tools.expand") ?? "ctrl+o";
}
