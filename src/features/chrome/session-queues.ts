import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { Component, Container } from "@earendil-works/pi-tui";
import { getGlobalSlot } from "../../shared/global-slot.ts";
import { getActiveHostRuntime } from "../../shared/host-runtime.ts";
import { t } from "../../shared/i18n.ts";

export type QueuedItemKind = "steer" | "followUp";

export interface QueuedMessageEntry {
	readonly kind: QueuedItemKind;
	readonly index: number;
	readonly text: string;
}

export interface QueuedPayload {
	readonly text: string;
	readonly images?: ImageContent[];
}

export interface HostQueuedSnapshot {
	readonly steering: QueuedPayload[];
	readonly followUp: QueuedPayload[];
}

interface HostAgentQueueChannel {
	readonly messages?: readonly AgentMessage[];
}

interface HostAgentQueues {
	readonly steeringQueue?: HostAgentQueueChannel;
	readonly followUpQueue?: HostAgentQueueChannel;
}

interface HostInteractiveEditorSurface {
	getText(): string;
	getExpandedText?: () => string;
	setText(text: string): void;
}

export interface HostInteractiveModeQueueSurface {
	session: {
		isStreaming: boolean;
		isCompacting?: boolean;
		agent?: HostAgentQueues;
		abort(): Promise<void>;
		prompt(
			text: string,
			options?: {
				images?: ImageContent[];
				streamingBehavior?: "steer" | "followUp";
				preflightResult?: (result: string) => void;
			},
		): Promise<void>;
		steer(text: string, images?: ImageContent[]): Promise<void>;
		followUp(text: string, images?: ImageContent[]): Promise<void>;
		_queueSteer?(text: string, images?: ImageContent[]): Promise<void>;
		_queueFollowUp?(text: string, images?: ImageContent[]): Promise<void>;
		getSteeringMessages(): readonly string[];
		getFollowUpMessages(): readonly string[];
	};
	ui: {
		requestRender(): void;
	};
	pendingMessagesContainer: Container;
	pendingBashComponents?: Component[];
	editor?: HostInteractiveEditorSurface;
	renderWidgets?(): void;
	isExtensionCommand?(text: string): boolean;
	queueCompactionMessage?(text: string, mode: QueuedItemKind): void;
	getAllQueuedMessages(): { steering: string[]; followUp: string[] };
	clearAllQueues(): { steering: string[]; followUp: string[] };
	updatePendingMessagesDisplay(): void;
}

const HOST_SESSION_QUEUE_STATE_KEY = Symbol.for("conarti.pi-ui.host-session-queue-state.v1");

interface HostSessionQueueState {
	activeMode?: HostInteractiveModeQueueSurface;
	sendingNow?: boolean;
}

function getHostSessionQueueState(): HostSessionQueueState {
	return getGlobalSlot<HostSessionQueueState>(HOST_SESSION_QUEUE_STATE_KEY, () => ({}));
}

export function captureActiveInteractiveMode(
	mode: unknown,
): HostInteractiveModeQueueSurface | undefined {
	if (!mode || typeof mode !== "object") return undefined;
	const typed = mode as HostInteractiveModeQueueSurface;
	getHostSessionQueueState().activeMode = typed;
	return typed;
}

export function getActiveInteractiveMode(): HostInteractiveModeQueueSurface | undefined {
	return getHostSessionQueueState().activeMode;
}

export function resetActiveInteractiveMode(): void {
	const state = getHostSessionQueueState();
	state.activeMode = undefined;
	state.sendingNow = false;
}

export function isHostSendNowInFlight(): boolean {
	return Boolean(getHostSessionQueueState().sendingNow);
}

function flattenHostQueues(queues: {
	readonly steering: readonly string[];
	readonly followUp: readonly string[];
}): QueuedMessageEntry[] {
	const entries: QueuedMessageEntry[] = [];
	queues.steering.forEach((text, index) => {
		entries.push({ kind: "steer", index, text });
	});
	queues.followUp.forEach((text, index) => {
		entries.push({ kind: "followUp", index, text });
	});
	return entries;
}

export function getActiveHostQueuedEntries(
	mode?: HostInteractiveModeQueueSurface,
): QueuedMessageEntry[] {
	const active = mode ?? getActiveInteractiveMode();
	if (!active) return [];
	return flattenHostQueues(active.getAllQueuedMessages());
}

function extractQueuedMessagePayload(
	message: AgentMessage | undefined,
	text: string,
): QueuedPayload | undefined {
	if (message?.role !== "user" || typeof message.content === "string") return undefined;
	const [first, ...rest] = message.content;
	if (first?.type !== "text" || first.text !== text) return undefined;
	const images = rest.filter((part): part is ImageContent => part.type === "image");
	return { text, images: images.length > 0 ? images : undefined };
}

function captureQueueChannelPayloads(
	all: readonly string[],
	queued: readonly string[],
	messages?: readonly AgentMessage[],
): QueuedPayload[] | undefined {
	if (queued.length === 0) return all.map((text): QueuedPayload => ({ text }));
	if (messages?.length !== queued.length) return undefined;
	const result: QueuedPayload[] = [];
	for (let i = 0; i < queued.length; i += 1) {
		const payload = extractQueuedMessagePayload(messages[i], queued[i]!);
		if (!payload) return undefined;
		result.push(payload);
	}
	return [...result, ...all.slice(queued.length).map((text): QueuedPayload => ({ text }))];
}

/**
 * Captures a consistent snapshot of the `steer` and `followUp` queues including attached images.
 */
export function snapshotHostQueues(
	mode: HostInteractiveModeQueueSurface,
): HostQueuedSnapshot | undefined {
	const { session } = mode;
	/* The public peek only shows the next batch; verify the full agent snapshot against the session text queue before clearing it. */
	const agent = session.agent;
	const all = mode.getAllQueuedMessages();
	const steering = captureQueueChannelPayloads(
		all.steering,
		session.getSteeringMessages(),
		agent?.steeringQueue?.messages,
	);
	const followUp = captureQueueChannelPayloads(
		all.followUp,
		session.getFollowUpMessages(),
		agent?.followUpQueue?.messages,
	);
	return steering && followUp ? { steering, followUp } : undefined;
}

export async function reenqueueHostItems(
	mode: HostInteractiveModeQueueSurface,
	items: HostQueuedSnapshot,
): Promise<void> {
	const { session } = mode;
	const steer = session._queueSteer ?? session.steer;
	const followUp = session._queueFollowUp ?? session.followUp;
	for (const item of items.steering) {
		await steer.call(session, item.text, item.images);
	}
	for (const item of items.followUp) {
		await followUp.call(session, item.text, item.images);
	}
}

export function takeHostQueuedItem(
	mode: HostInteractiveModeQueueSurface,
	kind: QueuedItemKind,
	index: number,
): { readonly removed: QueuedPayload; readonly remaining: HostQueuedSnapshot } | undefined {
	const remaining = snapshotHostQueues(mode);
	const target = kind === "steer" ? remaining?.steering : remaining?.followUp;
	if (!remaining || !target?.[index]) return undefined;
	const [removed] = target.splice(index, 1);
	mode.clearAllQueues();
	return { removed: removed!, remaining };
}

/**
 * Queues already-submitted mid-turn text into the host `followUp` channel (or executes extension
 * commands immediately), preventing `Editor.submitValue()` fallbacks from silently steering.
 */
export function enqueueSubmittedMidTurnFollowUp(
	text: string,
	addToHistory?: (entry: string) => void,
): boolean {
	const mode = getActiveInteractiveMode();
	if (!mode) return false;
	const reportError = (error: unknown): void => {
		if (getActiveInteractiveMode() !== mode) return;
		getActiveHostRuntime()?.ctx.ui.notify(
			error instanceof Error ? error.message : String(error),
			"error",
		);
	};
	if (mode.session.isCompacting) {
		if (mode.isExtensionCommand?.(text)) {
			addToHistory?.(text);
			void mode.session.prompt(text).catch(reportError);
			return true;
		}
		if (mode.queueCompactionMessage) {
			mode.queueCompactionMessage(text, "followUp");
			return true;
		}
		return false;
	}
	if (!mode.session.isStreaming) return false;
	addToHistory?.(text);
	void mode.session
		.prompt(text, { streamingBehavior: "followUp" })
		.then(() => {
			if (getActiveInteractiveMode() !== mode) return;
			mode.updatePendingMessagesDisplay();
			mode.ui.requestRender();
		}, reportError);
	return true;
}

export async function executeHostSendNow(
	mode: HostInteractiveModeQueueSurface,
	item: QueuedPayload,
	remaining: HostQueuedSnapshot,
): Promise<void> {
	const state = getHostSessionQueueState();
	if (state.sendingNow) return;
	state.sendingNow = true;
	let restoration: Promise<void> | undefined;
	const restoreQueues = (): Promise<void> =>
		(restoration ??= reenqueueHostItems(mode, remaining)
			.catch((error: unknown) => {
				if (state.activeMode !== mode) return;
				getActiveHostRuntime()?.ctx.ui.notify(
					t("composer.queue.restoreFailed", {
						error: error instanceof Error ? error.message : String(error),
					}),
					"error",
				);
			})
			.finally(() => {
				if (state.activeMode === mode || !state.activeMode) {
					state.sendingNow = false;
				}
				if (state.activeMode === mode) {
					mode.updatePendingMessagesDisplay();
					mode.ui.requestRender();
				}
			}));
	try {
		mode.updatePendingMessagesDisplay();
		mode.ui.requestRender();
		await mode.session.abort();
		if (state.activeMode !== mode) {
			if (!state.activeMode) {
				state.sendingNow = false;
			}
			return;
		}
		/* Restore the queue before the new turn finishes, even if an extension intercepts the input. */
		void mode.session
			.prompt(item.text, {
				images: item.images,
				preflightResult: () => {
					void restoreQueues();
				},
			})
			.then(restoreQueues, restoreQueues);
	} catch {
		await restoreQueues();
	}
}
