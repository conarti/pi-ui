import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getActiveHostRuntime, type HostRuntimeHandle } from "../../shared/host-runtime.ts";
import { ViewportAnchorController } from "../../shared/viewport-anchor.ts";
import {
	isSilentModeActive,
	SilentModeController,
	type SilentDisplayMode,
} from "./silent-controller.ts";
import { ThinkingCycleController } from "./thinking-cycle.ts";
import { WorkingProgressController } from "./working-progress.ts";

export { isSilentModeActive };

export interface SessionChromePolicy {
	readonly mode: SilentDisplayMode;
	readonly thinking: boolean;
	readonly working: boolean;
}

export interface SessionChromeFailure {
	readonly operation: string;
	readonly error: unknown;
}

export interface BindSessionChromeOptions {
	readonly reload: boolean;
	readonly resume: boolean;
	readonly host?: HostRuntimeHandle;
}

export interface DisposeSessionChromeOptions {
	readonly preservePhase?: boolean;
	readonly restoreNative?: boolean;
}

function attempt(
	failures: SessionChromeFailure[],
	operation: string,
	action: () => void,
): void {
	try {
		action();
	} catch (error) {
		failures.push({ operation, error });
	}
}

/**
 * Координирует `Silent Mode`, удержание позиции полноэкранного `ScrollView` и опциональные
 * перехватчики `thinking`/`working` за единым узким швом жизненного цикла сессии.
 */
export function createSilentSessionChrome(
	pi: ExtensionAPI,
	isThinkingTransformEnabled: () => boolean,
) {
	const thinkingCycle = new ThinkingCycleController(pi, isThinkingTransformEnabled);
	const progress = new WorkingProgressController(pi);
	const viewport = new ViewportAnchorController();
	const silent = new SilentModeController(pi);

	return {
		bind(
			ctx: ExtensionContext,
			policy: SessionChromePolicy,
			options: BindSessionChromeOptions,
			failures: SessionChromeFailure[],
		): void {
			const resolvedHost = options.host ?? getActiveHostRuntime();
			attempt(failures, "viewport bind", () => viewport.bind(ctx, resolvedHost));
			if (policy.working) {
				attempt(failures, "progress bind", () => progress.bind(ctx, options.resume));
			}
			if (policy.thinking) {
				attempt(failures, "thinking bind", () => thinkingCycle.bind(ctx));
			}
			attempt(failures, "silent bind", () =>
				silent.bind(ctx, {
					mode: policy.mode,
					reload: options.reload,
					resume: options.resume,
					host: resolvedHost,
				}),
			);
		},

		syncLivePolicy(
			ctx: ExtensionContext,
			previous: SessionChromePolicy,
			next: SessionChromePolicy,
			failures: SessionChromeFailure[],
		): void {
			if (next.thinking !== previous.thinking) {
				if (next.thinking) attempt(failures, "thinking bind", () => thinkingCycle.bind(ctx));
				else attempt(failures, "thinking cleanup", () => thinkingCycle.dispose(true));
			}
			if (next.working !== previous.working) {
				if (next.working) attempt(failures, "progress bind", () => progress.bind(ctx, true));
				else attempt(failures, "progress cleanup", () => progress.dispose(true));
			}
		},

		restoreNativeThinking(ctx: ExtensionContext, failures: SessionChromeFailure[]): void {
			attempt(failures, "native thinking", () => ctx.ui.setHiddenThinkingLabel());
		},

		dispose(options: DisposeSessionChromeOptions, failures: SessionChromeFailure[]): void {
			attempt(failures, "thinking cleanup", () =>
				thinkingCycle.dispose(options.restoreNative === true),
			);
			attempt(failures, "progress cleanup", () =>
				progress.dispose(options.preservePhase === true),
			);
			attempt(failures, "silent cleanup", () => silent.dispose());
			attempt(failures, "viewport cleanup", () => viewport.dispose());
		},
	};
}
