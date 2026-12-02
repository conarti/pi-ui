import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	isKeyRelease,
	isKeyRepeat,
	type Component,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import type {
	FullscreenShellContext,
	StickyOverlayRender,
} from "../../shared/fullscreen-layout.ts";
import {
	createBracketedPasteTracker,
	matchesLayoutChord,
} from "../../shared/keyboard-layout.ts";
import { claimHover } from "../../shared/runtime-hooks.ts";
import { getActiveHostRuntime } from "../../shared/host-runtime.ts";
import { hasBlockingModalOverlay } from "../../shared/modal-card.ts";
import { dispatchLocalShortcut } from "../slot-arbitration/index.ts";
import { t } from "../../shared/i18n.ts";
import type {
	IndexedTurn,
	StickyDisplayMode,
	TranscriptTurnIndex,
} from "../../shared/turn-index.ts";
import {
	renderUserPromptCardLines,
	type PromptPillHitTarget,
} from "../transcript/index.ts";
import {
	assertNeverSticky,
	findAdjacentMountedTurn,
	materializeStickyOverlayRender,
	projectStickyOverlayGeometry,
	pruneUnmountedExpandedIds,
	resolveStickyClickAction,
	resolveStickyReferenceTurn,
	resolveStickyTurnSelection,
} from "./sticky-state.ts";

export {
	materializeStickyOverlayRender,
	projectStickyOverlayGeometry,
	resolveStickyClickAction,
	resolveStickyTurnSelection,
} from "./sticky-state.ts";

export interface StickyPromptConfig {
	enabled: boolean;
	showTimestamp: boolean;
	showNavigation: boolean;
	mode: StickyDisplayMode;
}

const STICKY_CONFIG_KEY = Symbol.for("conarti.pi-ui.sticky-config.v1");

export function getStickyConfig(): StickyPromptConfig {
	const g = globalThis as Record<symbol, StickyPromptConfig | undefined>;
	if (!g[STICKY_CONFIG_KEY]) {
		g[STICKY_CONFIG_KEY] = {
			enabled: true,
			showTimestamp: true,
			showNavigation: false,
			mode: "auto",
		};
	}
	return g[STICKY_CONFIG_KEY]!;
}

export class StickyPromptBar implements Component {
	private turns: readonly IndexedTurn[] = [];
	private active: IndexedTurn | undefined;
	private expanded = new Set<string>();
	private hovered = false;
	private pillHits: readonly PromptPillHitTarget[] = [];
	private lastTruncated = false;
	private disposed = false;
	private renderCache?: {
		readonly turn: IndexedTurn;
		readonly cardWidth: number;
		readonly theme: ReturnType<FullscreenShellContext["theme"]>;
		readonly hovered: boolean;
		readonly showTimestamp: boolean;
		readonly maxContentLines: number | undefined;
		readonly lines: string[];
		readonly pillHits: readonly PromptPillHitTarget[];
		readonly truncated: boolean;
	};
	lastRenderedHeight = 0;
	lastVisibleHeight = 0;
	lastPushOffset = 0;

	constructor(
		private readonly shell: FullscreenShellContext,
		private readonly turnIndex: TranscriptTurnIndex,
		readonly config: StickyPromptConfig,
	) {}

	invalidate(): void {
		this.renderCache = undefined;
		this.shell.requestRender();
	}

	reset(): void {
		this.turns = [];
		this.active = undefined;
		this.expanded.clear();
		this.hovered = false;
		this.pillHits = [];
		this.lastTruncated = false;
		this.renderCache = undefined;
		this.lastRenderedHeight = 0;
		this.lastVisibleHeight = 0;
		this.lastPushOffset = 0;
		this.turnIndex.invalidate();
	}

	dispose(): void {
		this.disposed = true;
		this.reset();
	}

	getActivePrompt(): IndexedTurn | undefined {
		return this.active;
	}

	toggleExpanded(): void {
		const target =
			this.active ??
			resolveStickyReferenceTurn(this.turnIndex.getTurns(), this.shell.scroll.scrollTop ?? 0);
		if (!target) return;
		if (this.expanded.has(target.id)) {
			this.expanded.delete(target.id);
		} else {
			this.expanded.add(target.id);
		}
		this.shell.requestRender();
	}

	navigate(direction: "prev" | "next"): void {
		this.turns = this.turnIndex.getTurns();
		const reference = resolveStickyReferenceTurn(this.turns, this.shell.scroll.scrollTop ?? 0);
		const target = findAdjacentMountedTurn(this.turns, reference, direction);
		if (!target) return;
		this.turnIndex.jumpToTurn(target.index, { direction });
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (!this.active || this.lastVisibleHeight <= 0 || event.y < 0 || event.y >= this.lastVisibleHeight) {
			return undefined;
		}
		const contentRowY = event.y + this.lastPushOffset;
		const matchedPill = this.pillHits.find(
			(hit) => contentRowY === hit.y && event.x >= hit.xStart && event.x < hit.xEnd,
		);

		if (event.type === "move") {
			matchedPill?.onHover?.(event.screenX, event.screenY);
			claimHover(this, () => {
				if (this.hovered) {
					this.hovered = false;
					this.shell.requestRender();
				}
			});
			if (!this.hovered) {
				this.hovered = true;
				return { handled: true, render: true };
			}
			return undefined;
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
				this.turnIndex.jumpToTurn(action.turnIndex, { direction: "prev" });
				return { handled: true, render: true };
			case "toggle-expand":
				this.toggleExpanded();
				return { handled: true, render: true };
			default:
				return assertNeverSticky(action);
		}
	}

	renderStickyOverlay(width: number, viewportWidth?: number): StickyOverlayRender {
		const lines = this.renderInternal(width, viewportWidth);
		const scrollTop = this.shell.scroll.scrollTop ?? 0;
		const nextTurn = findAdjacentMountedTurn(this.turns, this.active, "next");
		const projection = projectStickyOverlayGeometry({
			fullHeight: lines.length,
			activeTurn: this.active,
			nextTurn,
			scrollTop,
			mode: this.config.mode,
		});
		const output = materializeStickyOverlayRender(lines, width, projection);
		this.lastPushOffset = output.pushOffset;
		this.lastVisibleHeight = output.visibleLines.length;
		return output;
	}

	render(width: number): string[] {
		return [...this.renderStickyOverlay(width).visibleLines];
	}

	private renderInternal(cardWidth: number, viewportWidth?: number): string[] {
		this.active = undefined;
		this.pillHits = [];
		this.lastTruncated = false;

		const { scroll } = this.shell;
		if (!this.disposed && this.config.enabled && cardWidth >= 16 && scroll.children[0]) {
			this.turns = this.turnIndex.getTurns(viewportWidth);
			this.expanded = pruneUnmountedExpandedIds(this.expanded, this.turns);
		}

		const selection = resolveStickyTurnSelection({
			disposed: this.disposed,
			enabled: this.config.enabled,
			cardWidth,
			hasContent: Boolean(scroll.children[0]),
			turns: this.turns,
			scrollTop: scroll.scrollTop ?? 0,
			viewportHeight: scroll.viewportHeight ?? 0,
			mode: this.config.mode,
			expandedIds: this.expanded,
		});

		if (selection.status === "hidden") {
			this.lastRenderedHeight = 0;
			return [];
		}

		this.active = selection.activeTurn;
		const theme = this.shell.theme();
		const cached = this.renderCache;
		if (
			cached &&
			cached.turn === selection.activeTurn &&
			cached.cardWidth === cardWidth &&
			cached.theme === theme &&
			cached.hovered === this.hovered &&
			cached.showTimestamp === this.config.showTimestamp &&
			cached.maxContentLines === selection.maxContentLines
		) {
			this.pillHits = cached.pillHits;
			this.lastTruncated = cached.truncated;
			this.lastRenderedHeight = cached.lines.length;
			return cached.lines;
		}

		const rendered = renderUserPromptCardLines(
			selection.activeTurn.prompt,
			cardWidth,
			theme,
			{
				formattedTime: this.config.showTimestamp
					? selection.activeTurn.formattedTime
					: "",
				hovered: this.hovered,
				showCopyBadge: false,
				maxContentLines: selection.maxContentLines,
				surface: "sticky",
				messageId: selection.activeTurn.id,
				timestamp: selection.activeTurn.timestamp,
				skills: selection.activeTurn.skills,
				reconstructedPrompt: selection.activeTurn.reconstructedPrompt,
			},
		);

		this.renderCache = {
			turn: selection.activeTurn,
			cardWidth,
			theme,
			hovered: this.hovered,
			showTimestamp: this.config.showTimestamp,
			maxContentLines: selection.maxContentLines,
			lines: rendered.lines,
			pillHits: rendered.pillHits,
			truncated: rendered.truncated,
		};
		this.pillHits = rendered.pillHits;
		this.lastTruncated = rendered.truncated;
		this.lastRenderedHeight = rendered.lines.length;
		return rendered.lines;
	}
}

export function registerStickyPromptCommands(
	pi: ExtensionAPI,
	getBar: () => StickyPromptBar | undefined,
): void {
	const usage = "/sticky [toggle | prev | next | expand | time | auto | always | status]";

	pi.registerCommand("sticky", {
		description: t("sticky.command", { usage }),
		handler: async (args, ctx) => {
			const bar = getBar();
			if (!bar) {
				ctx.ui.notify(t("sticky.fullscreenOnly"), "info");
				return;
			}
			const cfg = bar.config;
			const sub = args.trim().toLowerCase();
			switch (sub) {
				case "":
				case "toggle":
					cfg.enabled = !cfg.enabled;
					ctx.ui.notify(
						t("sticky.toggled", { state: cfg.enabled ? t("state.on") : t("state.off") }),
						"info",
					);
					break;
				case "prev":
				case "up":
					bar.navigate("prev");
					return;
				case "next":
				case "down":
					bar.navigate("next");
					return;
				case "expand":
				case "open":
					bar.toggleExpanded();
					return;
				case "nav":
				case "buttons":
					cfg.showNavigation = !cfg.showNavigation;
					break;
				case "time":
				case "timestamp":
					cfg.showTimestamp = !cfg.showTimestamp;
					break;
				case "auto":
				case "always":
					cfg.mode = sub;
					ctx.ui.notify(t("sticky.modeChanged", { mode: cfg.mode }), "info");
					break;
				case "status":
					ctx.ui.notify(
						`Sticky: ${cfg.enabled ? "on" : "off"} | mode=${cfg.mode} | time=${cfg.showTimestamp}`,
						"info",
					);
					return;
				default:
					ctx.ui.notify(t("sticky.usage", { usage }), "info");
					return;
			}
			bar.invalidate();
		},
	});
}

export function bindStickyExpandKey(ctx: ExtensionContext): () => void {
	const paste = createBracketedPasteTracker();
	return ctx.ui.onTerminalInput((data) => {
		const segments = paste.split(data);
		const tui = getActiveHostRuntime()?.tui;
		if (tui && hasBlockingModalOverlay(tui)) return;
		let forwarded = "";
		let matched = false;
		for (const segment of segments) {
			const { text, inPaste } = segment;
			if (!inPaste && !isKeyRelease(text) && !isKeyRepeat(text) && matchesLayoutChord(text, "alt+s")) {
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
