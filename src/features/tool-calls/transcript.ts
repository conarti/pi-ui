import {
	ToolExecutionComponent,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { getActiveHostRuntime, type HostRuntimeHandle } from "../../shared/host-runtime.ts";
import { findChatContainer, isHostComponentKind } from "../../shared/host-tui-tree.ts";
import type { RowRenderers, ToolRow } from "./custom.ts";
import { refreshRowShell, syncNativeToolTimer } from "./rendering.ts";
import type { ToolRuntime } from "./runtime.ts";
import type { AnyToolDefinition } from "./types.ts";

type OptionalDefinition = AnyToolDefinition | undefined;

export interface UIFailure {
	operation: string;
	error: unknown;
}

export function attemptUI(failures: UIFailure[], operation: string, action: () => void): void {
	try {
		action();
	} catch (error) {
		failures.push({ operation, error });
	}
}

export interface TranscriptOptions {
	runtime: ToolRuntime;
	publicRendering: boolean;
	resolve(row: ToolRow): RowRenderers | undefined;
	definition(name: string, base: OptionalDefinition): OptionalDefinition;
	unwrap(definition: OptionalDefinition): OptionalDefinition;
	isRowCurrent?(row: object): boolean;
}

export function createTranscriptRenderer(options: TranscriptOptions) {
	let refresh: ((failures: UIFailure[]) => void) | undefined;

	const reconcile = (host: HostRuntimeHandle, failures: UIFailure[]) => {
		const visit = (parent: { children?: unknown[] }) => {
			for (const child of parent.children ?? []) {
				if (!child || typeof child !== "object") continue;
				attemptUI(failures, "tool row", () => {
					if (!isHostComponentKind(child, ToolExecutionComponent)) {
						visit(child as { children?: unknown[] });
						return;
					}
					const row = child as ToolRow & {
						toolCallId: string;
						updateDisplay?(): void;
						callRendererComponent?: unknown;
						resultRendererComponent?: unknown;
					};
					const base = options.unwrap(row.toolDefinition);
					syncNativeToolTimer({
						row,
						name: row.toolName,
						base,
						native: !options.resolve({ toolName: row.toolName, toolDefinition: base }),
						timing: options.runtime.timing(row.toolCallId),
					});
					const nextDefinition = options.publicRendering
						? options.definition(row.toolName, base)
						: row.toolDefinition;
					const definitionChanged =
						options.publicRendering && row.toolDefinition !== nextDefinition;
					if (definitionChanged) {
						row.toolDefinition = nextDefinition;
						row.callRendererComponent = undefined;
						row.resultRendererComponent = undefined;
					}
					const shellChanged = refreshRowShell(row);
					if (
						!options.publicRendering ||
						definitionChanged ||
						shellChanged ||
						!options.isRowCurrent?.(row)
					) {
						row.updateDisplay?.();
					}
				});
			}
		};

		attemptUI(failures, "transcript", () => {
			const chat = host.chatContainer ?? findChatContainer(host.tui, host.scroll);
			if (chat && chat.children.length > 0) {
				visit(chat);
				attemptUI(failures, "repaint", () => host.requestRender());
			}
		});
	};

	return {
		bind(_ctx: ExtensionContext, failures: UIFailure[], host?: HostRuntimeHandle): void {
			const resolved = host ?? getActiveHostRuntime();
			if (!resolved) {
				options.runtime.bindRenderer(undefined);
				refresh = undefined;
				return;
			}
			options.runtime.bindRenderer(() => resolved.requestRender());
			refresh = (errors) => reconcile(resolved, errors);
			refresh(failures);
		},
		refresh(failures: UIFailure[]): void {
			refresh?.(failures);
		},
		detach(): void {
			refresh = undefined;
			options.runtime.bindRenderer(undefined);
		},
		reconcileOnce(_ctx: ExtensionContext, failures: UIFailure[], host?: HostRuntimeHandle): void {
			if (refresh) {
				refresh(failures);
				return;
			}
			const resolved = host ?? getActiveHostRuntime();
			if (resolved) reconcile(resolved, failures);
		},
	};
}
