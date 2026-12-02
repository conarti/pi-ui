import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	isKeyRelease,
	isKeyRepeat,
	type Component,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import type {
	FullscreenViewportContext,
	MountedViewportSlots,
	StickyOverlayRender,
} from "../../shared/fullscreen-layout.ts";
import { getGlobalSlot } from "../../shared/global-slot.ts";
import { getActiveHostRuntime } from "../../shared/host-runtime.ts";
import { t } from "../../shared/i18n.ts";
import {
	createBracketedPasteTracker,
	matchesLayoutChord,
} from "../../shared/keyboard-layout.ts";
import { hasBlockingModalOverlay } from "../../shared/modal-card.ts";
import { claimHover } from "../../shared/runtime-hooks.ts";
import type {
	IndexedTurn,
	StickyDisplayMode,
	TurnNavigationSnapshot,
	TurnViewport,
} from "../../shared/turn-viewport.ts";
import { requestRender } from "../../shared/ui-action-bridge.ts";
import { dispatchLocalShortcut } from "../slot-arbitration/index.ts";
import {
	renderUserPromptCardLines,
	type PromptPillHitTarget,
} from "../transcript/index.ts";
import {
	assertNeverSticky,
	materializeStickyOverlayRender,
	projectStickyOverlayGeometry,
	pruneUnmountedExpandedIds,
	resolveStickyClickAction,
	resolveStickyTurnSelection,
} from "./sticky-state.ts";

export interface StickyPromptConfig {
	readonly enabled: boolean;
	readonly showTimestamp: boolean;
	readonly mode: StickyDisplayMode;
}

interface MutableStickyPromptConfig {
	enabled: boolean;
	showTimestamp: boolean;
	mode: StickyDisplayMode;
}

const STICKY_CONFIG_KEY = Symbol.for("conarti.pi-ui.sticky-config.v1");
const STICKY_USAGE = "/sticky [toggle | prev | next | expand | time | auto | always | status]";

const DEFAULT_STICKY_CONFIG: StickyPromptConfig = {
	enabled: true,
	showTimestamp: true,
	mode: "auto",
};

let activeStickySlot: StickyPromptSlot | undefined;

function getMutableStickyConfig(): MutableStickyPromptConfig {
	return getGlobalSlot<MutableStickyPromptConfig>(STICKY_CONFIG_KEY, () => ({
		...DEFAULT_STICKY_CONFIG,
	}));
}

export function getStickyConfig(): Readonly<StickyPromptConfig> {
	return getMutableStickyConfig();
}

export function updateStickyConfig(
	patch: Partial<StickyPromptConfig>,
): Readonly<StickyPromptConfig> {
	const cfg = getMutableStickyConfig();
	if (patch.enabled !== undefined) cfg.enabled = patch.enabled;
	if (patch.showTimestamp !== undefined) cfg.showTimestamp = patch.showTimestamp;
	if (patch.mode !== undefined) cfg.mode = patch.mode;
	activeStickySlot?.invalidate();
	return cfg;
}

export function resetStickyConfig(): Readonly<StickyPromptConfig> {
	return updateStickyConfig(DEFAULT_STICKY_CONFIG);
}

function findNextMountedTurnAfter(
	turns: readonly IndexedTurn[],
	activeTurn: IndexedTurn | undefined,
): IndexedTurn | undefined {
	if (!activeTurn) return undefined;
	for (let i = activeTurn.index + 1; i < turns.length; i += 1) {
		if (turns[i]?.mounted) return turns[i];
	}
	return undefined;
}

class StickyPromptSlot implements Component {
	private active: IndexedTurn | undefined;
	private expanded = new Set<string>();
	private hovered = false;
	private pillHits: readonly PromptPillHitTarget[] = [];
	private lastTruncated = false;
	private lastVisibleHeight = 0;
	private lastPushOffset = 0;
	private disposed = false;
	private renderCache?: {
		readonly turn: IndexedTurn;
		readonly cardWidth: number;
		readonly theme: ReturnType<FullscreenViewportContext["theme"]>;
		readonly hovered: boolean;
		readonly showTimestamp: boolean;
		readonly maxContentLines: number | undefined;
		readonly lines: string[];
		readonly pillHits: readonly PromptPillHitTarget[];
		readonly truncated: boolean;
	};

	constructor(
		private readonly viewport: FullscreenViewportContext,
		private readonly turnViewport: TurnViewport,
	) {}

	invalidate(): void {
		this.renderCache = undefined;
		this.viewport.requestRender();
	}

	reset(): void {
		this.active = undefined;
		this.expanded.clear();
		this.hovered = false;
		this.pillHits = [];
		this.lastTruncated = false;
		this.lastVisibleHeight = 0;
		this.lastPushOffset = 0;
		this.renderCache = undefined;
		this.turnViewport.invalidate();
	}

	dispose(): void {
		this.disposed = true;
		if (activeStickySlot === this) {
			activeStickySlot = undefined;
		}
		this.reset();
	}

	hasActivePrompt(): boolean {
		return this.active !== undefined;
	}

	toggleExpanded(): void {
		const target = this.active ?? this.turnViewport.referenceTurn();
		if (!target) return;
		if (this.expanded.has(target.id)) {
			this.expanded.delete(target.id);
		} else {
			this.expanded.add(target.id);
		}
		this.viewport.requestRender();
	}

	navigate(direction: "prev" | "next"): void {
		const snapshot = this.turnViewport.getNavigationSnapshot();
		const target = direction === "prev" ? snapshot.prevTurn : snapshot.nextTurn;
		if (!target) return;
		this.turnViewport.jumpToTurn(target.index, { direction });
	}

	private handleMove(
		event: TuiMouseEvent,
		matchedPill: PromptPillHitTarget | undefined,
	): TuiMouseEventResult | undefined {
		matchedPill?.onHover?.(event.screenX, event.screenY);
		claimHover(this, () => {
			if (this.hovered) {
				this.hovered = false;
				this.viewport.requestRender();
			}
		});
		if (!this.hovered) {
			this.hovered = true;
			return { handled: true, render: true };
		}
		return undefined;
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (
			!this.active ||
			this.lastVisibleHeight <= 0 ||
			event.y < 0 ||
			event.y >= this.lastVisibleHeight
		) {
			return undefined;
		}
		const contentRowY = event.y + this.lastPushOffset;
		const matchedPill = this.pillHits.find(
			(hit) => contentRowY === hit.y && event.x >= hit.xStart && event.x < hit.xEnd,
		);

		if (event.type === "move") {
			return this.handleMove(event, matchedPill);
		}
		if (event.type === "press" && event.button === "left") {
			return { handled: true, render: false };
		}
		if (event.type !== "click" || (event.button !== "left" && event.button !== "none")) {
			return undefined;
		}

		const action = resolveStickyClickAction({
			activeTurn: this.active,
			visibleHeight: this.lastVisibleHeight,
			pushOffset: this.lastPushOffset,
			localX: event.x,
			localY: event.y,
			pillHits: this.pillHits,
			wasTruncated: this.lastTruncated,
			isExpanded: this.expanded.has(this.active.id),
		});

		switch (action.kind) {
			case "none":
				return undefined;
			case "pill":
				action.hit.onClick?.(event.screenX, event.screenY);
				return { handled: true, render: true };
			case "jump-turn-start":
				this.turnViewport.jumpToTurn(action.turnIndex, { direction: "prev" });
				return { handled: true, render: true };
			case "toggle-expand":
				this.toggleExpanded();
				return { handled: true, render: true };
			default:
				return assertNeverSticky(action);
		}
	}

	renderStickyOverlay(width: number, viewportWidth?: number): StickyOverlayRender {
		const cfg = getStickyConfig();
		const snapshot =
			!this.disposed && cfg.enabled && width >= 16 && this.viewport.scroll.children[0]
				? this.turnViewport.getNavigationSnapshot({ viewportWidth })
				: undefined;

		const lines = this.renderCardLines(width, cfg, snapshot);
		const nextTurn = snapshot ? findNextMountedTurnAfter(snapshot.turns, this.active) : undefined;
		const projection = projectStickyOverlayGeometry({
			fullHeight: lines.length,
			activeTurn: this.active,
			nextTurn,
			scrollTop: snapshot?.scrollTop ?? (this.viewport.scroll.scrollTop ?? 0),
			mode: cfg.mode,
		});
		const output = materializeStickyOverlayRender(lines, width, projection, {
			mode: cfg.mode,
			activeTurn: this.active,
		});
		this.lastPushOffset = output.pushOffset;
		this.lastVisibleHeight = output.visibleLines.length;
		return output;
	}

	render(width: number): string[] {
		return [...this.renderStickyOverlay(width).visibleLines];
	}

	private renderCardLines(
		cardWidth: number,
		cfg: Readonly<StickyPromptConfig>,
		snapshot: TurnNavigationSnapshot | undefined,
	): string[] {
		this.active = undefined;
		this.pillHits = [];
		this.lastTruncated = false;

		if (snapshot) {
			this.expanded = pruneUnmountedExpandedIds(this.expanded, snapshot.turns);
		}

		const selection = resolveStickyTurnSelection({
			disposed: this.disposed,
			enabled: cfg.enabled,
			cardWidth,
			hasContent: Boolean(this.viewport.scroll.children[0]),
			activeTurn: snapshot?.pinnedTurn(cfg.mode),
			viewportHeight: snapshot?.viewportHeight ?? (this.viewport.scroll.viewportHeight ?? 0),
			expandedIds: this.expanded,
		});

		if (selection.status === "hidden") {
			return [];
		}

		this.active = selection.activeTurn;
		const theme = this.viewport.theme();
		const cached = this.renderCache;
		if (
			cached &&
			cached.turn === selection.activeTurn &&
			cached.cardWidth === cardWidth &&
			cached.theme === theme &&
			cached.hovered === this.hovered &&
			cached.showTimestamp === cfg.showTimestamp &&
			cached.maxContentLines === selection.maxContentLines
		) {
			this.pillHits = cached.pillHits;
			this.lastTruncated = cached.truncated;
			return cached.lines;
		}

		const rendered = renderUserPromptCardLines(selection.activeTurn.prompt, cardWidth, theme, {
			formattedTime: cfg.showTimestamp ? selection.activeTurn.formattedTime : "",
			hovered: this.hovered,
			showCopyBadge: false,
			maxContentLines: selection.maxContentLines,
			surface: "sticky",
			messageId: selection.activeTurn.id,
			timestamp: selection.activeTurn.timestamp,
			skills: selection.activeTurn.skills,
			userBodyText: selection.activeTurn.userBodyText,
		});

		this.renderCache = {
			turn: selection.activeTurn,
			cardWidth,
			theme,
			hovered: this.hovered,
			showTimestamp: cfg.showTimestamp,
			maxContentLines: selection.maxContentLines,
			lines: rendered.lines,
			pillHits: rendered.pillHits,
			truncated: rendered.truncated,
		};
		this.pillHits = rendered.pillHits;
		this.lastTruncated = rendered.truncated;
		return rendered.lines;
	}
}

export function createStickyPromptSlot(
	viewport: FullscreenViewportContext,
	turnViewport: TurnViewport,
): NonNullable<MountedViewportSlots["topSlot"]> {
	const slot = new StickyPromptSlot(viewport, turnViewport);
	activeStickySlot = slot;
	return slot;
}

function applyStickyConfigCommand(sub: string, ctx: ExtensionContext): boolean {
	const cfg = getStickyConfig();
	if (sub === "" || sub === "toggle") {
		const next = updateStickyConfig({ enabled: !cfg.enabled });
		ctx.ui.notify(
			t("sticky.toggled", { state: next.enabled ? t("state.on") : t("state.off") }),
			"info",
		);
		return true;
	}
	if (sub === "time" || sub === "timestamp") {
		updateStickyConfig({ showTimestamp: !cfg.showTimestamp });
		return true;
	}
	if (sub === "auto" || sub === "always") {
		const next = updateStickyConfig({ mode: sub });
		ctx.ui.notify(t("sticky.modeChanged", { mode: next.mode }), "info");
		return true;
	}
	if (sub === "status") {
		ctx.ui.notify(
			`Sticky: ${cfg.enabled ? "on" : "off"} | mode=${cfg.mode} | time=${cfg.showTimestamp}`,
			"info",
		);
		return true;
	}
	return false;
}

function handleStickyCommand(args: string, ctx: ExtensionContext): void {
	const slot = activeStickySlot;
	if (!slot) {
		ctx.ui.notify(t("sticky.fullscreenOnly"), "info");
		return;
	}
	const sub = args.trim().toLowerCase();
	if (sub === "prev" || sub === "up") {
		slot.navigate("prev");
		return;
	}
	if (sub === "next" || sub === "down") {
		slot.navigate("next");
		return;
	}
	if (sub === "expand" || sub === "open") {
		slot.toggleExpanded();
		return;
	}
	if (!applyStickyConfigCommand(sub, ctx)) {
		ctx.ui.notify(t("sticky.usage", { usage: STICKY_USAGE }), "info");
	}
}

function bindStickyExpandKey(ctx: ExtensionContext): () => void {
	const paste = createBracketedPasteTracker();
	return ctx.ui.onTerminalInput((data) => {
		const segments = paste.split(data);
		const tui = getActiveHostRuntime()?.tui;
		if (tui && hasBlockingModalOverlay(tui)) return;
		let forwarded = "";
		let matched = false;
		for (const segment of segments) {
			const { text, inPaste } = segment;
			if (
				!inPaste &&
				!isKeyRelease(text) &&
				!isKeyRepeat(text) &&
				matchesLayoutChord(text, "alt+s")
			) {
				matched = true;
			} else {
				forwarded += text;
			}
		}
		if (!matched) return;
		void dispatchLocalShortcut("alt+s");
		return forwarded ? { data: forwarded } : { consume: true };
	});
}

export function registerStickyPromptFeature(pi: ExtensionAPI): void {
	let unsubscribeExpandKey: (() => void) | undefined;

	pi.registerCommand("sticky", {
		description: t("sticky.command", { usage: STICKY_USAGE }),
		handler: async (args, ctx) => {
			handleStickyCommand(args, ctx);
		},
	});

	pi.registerShortcut("alt+s", {
		description: t("sticky.shortcut.expand"),
		handler: async () => {
			if (activeStickySlot && getStickyConfig().enabled && activeStickySlot.hasActivePrompt()) {
				activeStickySlot.toggleExpanded();
			}
		},
	});

	const refreshActiveSlot = () => {
		if (activeStickySlot) requestRender();
	};
	const resetActiveSlot = () => {
		activeStickySlot?.reset();
		requestRender();
	};

	pi.on("message_start", refreshActiveSlot);
	pi.on("message_update", refreshActiveSlot);
	pi.on("message_end", refreshActiveSlot);
	pi.on("agent_end", refreshActiveSlot);
	pi.on("session_tree", resetActiveSlot);
	pi.on("session_compact", resetActiveSlot);

	pi.on("session_start", (_event, ctx) => {
		unsubscribeExpandKey?.();
		unsubscribeExpandKey = undefined;
		if (ctx.mode === "tui" && ctx.hasUI) {
			unsubscribeExpandKey = bindStickyExpandKey(ctx);
		}
	});

	pi.on("session_shutdown", () => {
		unsubscribeExpandKey?.();
		unsubscribeExpandKey = undefined;
		activeStickySlot = undefined;
	});
}
