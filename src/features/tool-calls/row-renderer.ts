import type {
	AgentToolResult,
	ExtensionContext,
	Theme,
	ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { getActiveHostRuntime } from "../../shared/host-runtime.ts";
import { paletteOf } from "../../shared/theme-contrast.ts";
import { classifyCallStatus, type RowStatus } from "./core.ts";
import { renderDensityCall, renderDensityResult } from "./density.ts";
import { getEditDiff, getFileOutput, getTextResult } from "./invocation.ts";
import type { NestedCallSummaries } from "./nested.ts";
import { hasAuthorRenderers } from "./rendering.ts";
import { buildRowResultSnapshot, sameRowResultCacheKey } from "./row-snapshot.ts";
import type { ToolRuntime } from "./runtime.ts";
import { resolveExternalToolSummary } from "./step-summaries.ts";
import {
	CORE_RENDERER_TOOLS,
	SUPPORTED_TOOL_SET,
	toolExpandKey,
	type AnyToolDefinition,
	type CompactToolName,
	type RenderContext,
	type RowKind,
	type RowRenderers,
	type RowResultCacheKey,
	type RowState,
	type ToolArgs,
	type ToolRow,
} from "./types.ts";

export { buildRowResultSnapshot };

type AuthorResultRenderer = (expanded: boolean) => Component | undefined;

/* Strip one-shot `lastComponent` pointers before passing `RenderContext` into closures so V8 shared lexical contexts never retain a linked list of superseded components and partial results across streaming tool updates. */
function detachLastComponent<TState>(ctx: RenderContext<TState>): {
	readonly cleanCtx: RenderContext<TState>;
	readonly lastComponent: Component | undefined;
} {
	const lastComponent = ctx.lastComponent;
	const cleanCtx =
		lastComponent === undefined ? ctx : ({ ...ctx, lastComponent: undefined } as RenderContext<TState>);
	return { cleanCtx, lastComponent };
}

interface AuthorResultRendererInput {
	readonly authorRenderer: NonNullable<AnyToolDefinition["renderResult"]>;
	readonly slotEntry: { state: RowState; component?: Component };
	readonly result: AgentToolResult<unknown>;
	readonly resultOptions: ToolRenderResultOptions;
	readonly theme: Theme;
	readonly cleanAuthorCtx: RenderContext<unknown>;
}

function createAuthorResultRenderer(input: AuthorResultRendererInput): AuthorResultRenderer {
	const { authorRenderer, slotEntry, result, resultOptions, theme, cleanAuthorCtx } = input;
	return (expanded) => {
		const built = authorRenderer(
			result,
			{ ...resultOptions, expanded },
			theme,
			{ ...cleanAuthorCtx, expanded, lastComponent: slotEntry.component } as never,
		);
		slotEntry.component = built;
		return built;
	};
}

function rowKind(name: string): RowKind {
	return name === "bash" || name === "powershell"
		? "shell"
		: SUPPORTED_TOOL_SET.has(name)
			? "file"
			: "custom";
}

function asToolArgs(value: unknown): ToolArgs {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as ToolArgs)
		: {};
}

function callStatus(runtime: ToolRuntime, ctx: RenderContext, state: RowState): RowStatus {
	/* Стриминг аргументов write/edit длится дольше записи на диск: фаза !argsComplete считается running */
	const active = runtime.canRun(ctx.toolCallId) && (ctx.executionStarted || !ctx.argsComplete);
	return classifyCallStatus(ctx.isError, active, state.finished === true || state.endedAt !== undefined);
}

export interface ToolRowRendererCoordinatorOptions {
	readonly runtime: ToolRuntime;
	readonly nestedSummaries: NestedCallSummaries;
	readonly getSessionContext: () => ExtensionContext | undefined;
	readonly isSessionReady: () => boolean;
}

class ToolRowRendererCoordinator {
	private builtinStates = new WeakMap<object, RowState>();
	private authorStates = new WeakMap<object, { state: RowState; component?: Component }>();
	private publicBases = new WeakMap<object, AnyToolDefinition | undefined>();
	private publicOwners = new WeakMap<object, { call?: unknown; result?: unknown; config?: unknown }>();
	private publicDefinitions = new WeakMap<object, Map<string, AnyToolDefinition>>();
	private noBaseSentinel: object = {};
	private readonly compactRendererDefinitions = new WeakSet<object>();

	constructor(private readonly options: ToolRowRendererCoordinatorOptions) {}

	resetSlots(): void {
		this.builtinStates = new WeakMap();
		this.authorStates = new WeakMap();
		this.publicOwners = new WeakMap();
		this.publicBases = new WeakMap();
		this.publicDefinitions = new WeakMap();
		this.noBaseSentinel = {};
	}

	isPublicRowCurrent = (row: object): boolean => {
		const r = row as { rendererState?: unknown; callRendererComponent?: unknown; result?: unknown; resultRendererComponent?: unknown };
		if (typeof r.rendererState !== "object" || r.rendererState === null) return false;
		const owner = this.publicOwners.get(r.rendererState);
		if (!owner || owner.config !== this.options.runtime.config) return false;
		return r.callRendererComponent !== undefined && (r.result === undefined || r.resultRendererComponent !== undefined);
	};

	unwrapPublicBase = (current: AnyToolDefinition | undefined): AnyToolDefinition | undefined => {
		return current && this.publicBases.has(current) ? this.publicBases.get(current) : current;
	};

	resolveCustomRow = (row: ToolRow): RowRenderers | undefined => {
		const { runtime } = this.options;
		/* Инструмент subagent рисует собственную живую карточку (renderShell: "self"). */
		if (runtime.config.style === "off" || row.toolName === "subagent") return undefined;
		const { tools, custom_tools: customTools } = runtime.config;
		if (this.isOwnCompactDefinition(row.toolDefinition)) return undefined;

		if (SUPPORTED_TOOL_SET.has(row.toolName)) {
			if (!tools.includes(row.toolName as CompactToolName)) return undefined;
			if (hasAuthorRenderers(row.toolName, row.toolDefinition)) {
				return customTools.enabled && !customTools.exclude.includes(row.toolName)
					? this.createCustomRenderers(row.toolName, row.toolDefinition)
					: undefined;
			}
			const renderers: RowRenderers = {
				renderCall: (args, theme, rawCtx) => {
					const { cleanCtx } = detachLastComponent(rawCtx as RenderContext<unknown>);
					return this.renderRowCall(row.toolName, asToolArgs(args), theme, this.builtinContext(cleanCtx));
				},
				renderResult: (result, resultOpts, theme, rawCtx) => {
					const { cleanCtx, lastComponent } = detachLastComponent(rawCtx as RenderContext<unknown>);
					return this.renderRowResult({
						name: row.toolName,
						result,
						resultOptions: resultOpts,
						theme,
						ctx: this.builtinContext(cleanCtx),
						lastComponent,
					});
				},
			};
			this.compactRendererDefinitions.add(renderers);
			this.compactRendererDefinitions.add(renderers.renderResult);
			return renderers;
		}

		const isCoreCodemode =
			row.toolName === "codemode" && !customTools.exclude.includes("codemode");
		if (!isCoreCodemode && (!customTools.enabled || customTools.exclude.includes(row.toolName))) {
			return undefined;
		}
		const renderers = this.createCustomRenderers(row.toolName, row.toolDefinition);
		if (isCoreCodemode) {
			this.compactRendererDefinitions.add(renderers);
			this.compactRendererDefinitions.add(renderers.renderResult);
		}
		return renderers;
	};

	publicRowDefinition = (
		name: string,
		base: AnyToolDefinition | undefined,
	): AnyToolDefinition | undefined => {
		const { runtime, isSessionReady } = this.options;
		const baseKey = base ?? this.noBaseSentinel;
		const existing = this.publicDefinitions.get(baseKey)?.get(name);
		if (existing) return existing;
		let config: unknown;
		let decision: RowRenderers | undefined;
		const decide = () => {
			if (config !== runtime.config) {
				config = runtime.config;
				decision = this.resolveCustomRow({ toolName: name, toolDefinition: base });
			}
			return decision;
		};
		if (!decide() && (isSessionReady() || !base)) return base;

		const wrapContext = (
			ctx: Parameters<RowRenderers["renderCall"]>[2],
			kind: "call" | "result",
			renderFn: unknown,
		): typeof ctx => {
			let owner = this.publicOwners.get(ctx.state);
			if (!owner) {
				owner = {};
				this.publicOwners.set(ctx.state, owner);
			}
			const changed = owner[kind] !== renderFn;
			owner[kind] = renderFn;
			owner.config = runtime.config;
			return changed ? { ...ctx, lastComponent: undefined } : ctx;
		};

		const call: RowRenderers["renderCall"] = (args, theme, ctx) => {
			const renderFn = decide()?.renderCall ?? base?.renderCall;
			return renderFn!(args, theme, wrapContext(ctx, "call", renderFn));
		};
		const result: RowRenderers["renderResult"] = (value, resultOpts, theme, ctx) => {
			const renderFn = decide()?.renderResult ?? base?.renderResult;
			return renderFn!(value, resultOpts, theme, wrapContext(ctx, "result", renderFn));
		};

		const definition = {
			get renderShell() {
				return decide() ? "self" : (base?.renderShell ?? "default");
			},
			get renderCall() {
				return decide()?.renderCall || base?.renderCall ? call : undefined;
			},
			get renderResult() {
				return decide()?.renderResult || base?.renderResult ? result : undefined;
			},
		} as AnyToolDefinition;

		this.publicBases.set(definition, base);
		let byName = this.publicDefinitions.get(baseKey);
		if (!byName) {
			byName = new Map();
			this.publicDefinitions.set(baseKey, byName);
		}
		byName.set(name, definition);
		return definition;
	};

	private isOwnCompactDefinition(def: AnyToolDefinition | undefined): boolean {
		if (!def) return false;
		if (this.compactRendererDefinitions.has(def)) return true;
		return Boolean(def.renderResult && this.compactRendererDefinitions.has(def.renderResult));
	}

	private builtinContext(ctx: RenderContext<unknown>): RenderContext {
		let state = this.builtinStates.get(ctx.state);
		if (!state) {
			state = {};
			this.builtinStates.set(ctx.state, state);
		}
		return { ...ctx, args: asToolArgs(ctx.args), state, lastComponent: undefined };
	}

	private createCustomRenderers(
		name: string,
		author: AnyToolDefinition | undefined,
	): RowRenderers {
		const slot = (ctx: RenderContext<unknown>) => {
			let value = this.authorStates.get(ctx.state);
			if (!value) {
				value = { state: {} };
				this.authorStates.set(ctx.state, value);
			}
			return value;
		};
		const own = (ctx: RenderContext<unknown>): RenderContext => ({
			...ctx,
			args: asToolArgs(ctx.args),
			state: slot(ctx).state,
			lastComponent: undefined,
		});
		return {
			renderCall: (args, theme, rawCtx) => {
				const { cleanCtx } = detachLastComponent(rawCtx as RenderContext<unknown>);
				return this.renderRowCall(name, asToolArgs(args), theme, own(cleanCtx));
			},
			renderResult: (result, resultOpts, theme, rawCtx) => {
				const { cleanCtx, lastComponent } = detachLastComponent(rawCtx as RenderContext<unknown>);
				const authorRenderer = hasAuthorRenderers(name, author) ? author?.renderResult : undefined;
				const renderAuthorResult = authorRenderer
					? createAuthorResultRenderer({
							authorRenderer,
							slotEntry: slot(cleanCtx),
							result,
							resultOptions: resultOpts,
							theme,
							cleanAuthorCtx: cleanCtx,
						})
					: undefined;
				return this.renderRowResult({
					name,
					result,
					resultOptions: resultOpts,
					theme,
					ctx: own(cleanCtx),
					lastComponent,
					author: renderAuthorResult,
				});
			},
		};
	}

	private resolveActiveCwd(ctx: RenderContext): string | undefined {
		return ctx.cwd ?? this.options.getSessionContext()?.cwd ?? getActiveHostRuntime()?.ctx.cwd;
	}

	private renderDensityRowCall(
		name: string,
		args: ToolArgs,
		theme: Theme,
		ctx: RenderContext,
		state: RowState,
	): Component {
		const { runtime, nestedSummaries, getSessionContext } = this.options;
		return renderDensityCall({
			name,
			args,
			theme,
			state,
			cwd: this.resolveActiveCwd(ctx),
			getStatus: () => callStatus(runtime, ctx, state),
			syncRunning: (running) => {
				runtime.syncIndicator(ctx.toolCallId, running, () => ctx.invalidate());
			},
			getStepSummary: () => {
				const sm = (getSessionContext() ?? getActiveHostRuntime()?.ctx)?.sessionManager;
				return resolveExternalToolSummary(ctx.toolCallId, args, sm);
			},
			getNestedSummary:
				name === "codemode"
					? () =>
							state.finished === true
								? nestedSummaries.format(ctx.toolCallId, theme, state.expanded === true)
								: undefined
					: undefined,
		});
	}

	private renderRowCall(
		name: string,
		args: ToolArgs,
		theme: Theme,
		ctx: RenderContext,
	): Component {
		const { runtime } = this.options;
		if (name === "write" && ctx.argsComplete && runtime.canRun(ctx.toolCallId)) {
			runtime.captureWriteBaseline(ctx.toolCallId, args, this.resolveActiveCwd(ctx));
		}
		const state = runtime.syncRow(ctx);
		runtime.syncExpansion(state, ctx.expanded, name);
		return this.renderDensityRowCall(name, args, theme, ctx, state);
	}

	private renderRowResult(input: {
		readonly name: string;
		readonly result: AgentToolResult<unknown>;
		readonly resultOptions: ToolRenderResultOptions;
		readonly theme: Theme;
		readonly ctx: RenderContext;
		readonly lastComponent?: Component;
		readonly author?: AuthorResultRenderer;
		readonly watchNested?: boolean;
	}): Component {
		const { name, result, resultOptions, theme, ctx, lastComponent, author, watchNested = true } = input;
		const { runtime, nestedSummaries } = this.options;
		const state = runtime.syncRow(ctx, !resultOptions.isPartial);
		runtime.syncExpansion(state, ctx.expanded, name);
		const nextKey: RowResultCacheKey = {
			content: result.content,
			details: result.details,
			isPartial: resultOptions.isPartial,
			expanded: state.expanded,
			preview: state.preview,
			isError: ctx.isError,
			configRevision: state.configRevision,
			palette: paletteOf(theme),
			durationMs: state.durationMs,
			outputPad: ctx.outputPad,
			expandKey: toolExpandKey(ctx),
		};
		if (lastComponent !== undefined && sameRowResultCacheKey(state.resultCacheKey, nextKey)) {
			return lastComponent;
		}

		const kind = rowKind(name);
		const rawOutput = this.extractResultOutput(name, kind, result, ctx, author);
		const hasEditDiff = name === "edit" && getEditDiff(result).length > 0;
		runtime.setResultAvailable(state, name, hasEditDiff || rawOutput.length > 0 || author !== undefined);

		const nestedSummary =
			name === "codemode" && !resultOptions.isPartial
				? nestedSummaries.format(ctx.toolCallId, theme, state.expanded === true)
				: undefined;

		const snapshot = buildRowResultSnapshot({
			name,
			kind: author ? "custom" : kind,
			args: ctx.args,
			result,
			output: rawOutput,
			isError: ctx.isError,
			isPartial: resultOptions.isPartial,
			nestedSummary,
			previousWriteContent: name === "write" ? runtime.writeBaseline(ctx.toolCallId) : undefined,
		});
		state.resultSnapshot = snapshot;
		state.resultCacheKey = nextKey;

		const drawn = renderDensityResult({
			name,
			args: ctx.args,
			result,
			snapshot,
			theme,
			state,
			getDensity: () => runtime.config.density,
			canRun: () => runtime.canRun(ctx.toolCallId),
			syncRunning: (running) => {
				runtime.syncIndicator(ctx.toolCallId, running, () => ctx.invalidate());
			},
			author,
			showImages: ctx.showImages,
		});
		if (name !== "codemode" || resultOptions.isPartial || !watchNested) return drawn;
		return this.buildNestedWatchRow(drawn, {
			name,
			result,
			resultOptions,
			theme,
			ctx,
			author,
		});
	}

	private buildNestedWatchRow(
		drawn: Component,
		settledInput: {
			readonly name: string;
			readonly result: AgentToolResult<unknown>;
			readonly resultOptions: ToolRenderResultOptions;
			readonly theme: Theme;
			readonly ctx: RenderContext;
			readonly author?: AuthorResultRenderer;
		},
	): Component {
		return this.wrapWithNestedRevisionWatch(drawn, settledInput.ctx.toolCallId, () =>
			this.renderRowResult({
				...settledInput,
				watchNested: false,
			}),
		);
	}

	private extractResultOutput(
		name: string,
		kind: RowKind,
		result: AgentToolResult<unknown>,
		ctx: RenderContext,
		author?: AuthorResultRenderer,
	): string {
		if (kind === "file" && (!author || CORE_RENDERER_TOOLS.has(name))) {
			return getFileOutput(name, ctx.args, result, ctx.isError);
		}
		return getTextResult(result);
	}

	private wrapWithNestedRevisionWatch(
		initial: Component,
		toolCallId: string,
		rebuild: () => Component,
	): Component {
		const { nestedSummaries } = this.options;
		let drawn = initial;
		let revision = nestedSummaries.revision(toolCallId);
		return {
			render: (width) => {
				const next = nestedSummaries.revision(toolCallId);
				if (next !== revision) {
					revision = next;
					drawn = rebuild();
				}
				return drawn.render(width);
			},
			invalidate: () => {
				drawn.invalidate();
			},
		};
	}
}

export function createToolRowRendererCoordinator(options: ToolRowRendererCoordinatorOptions) {
	return new ToolRowRendererCoordinator(options);
}
