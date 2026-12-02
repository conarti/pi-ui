import {
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
	isKeyRelease,
	isKeyRepeat,
	matchesKey,
	truncateToWidth,
	visibleWidth,
	type Component,
	type Focusable,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { blueBgRgb, fgRgb } from "../../shared/ansi.ts";
import { getActiveHostRuntime } from "../../shared/host-runtime.ts";
import { getTopmostVisibleOverlay } from "../../shared/host-tui-tree.ts";
import { t } from "../../shared/i18n.ts";
import {
	createBracketedPasteTracker,
	matchesLayoutChord,
} from "../../shared/keyboard-layout.ts";
import {
	createModalCard,
	createSingleLineInput,
	getThemeSurfacePalette,
	hasBlockingModalOverlay,
	openModalCard,
} from "../../shared/modal-card.ts";
import { claimHover } from "../../shared/runtime-hooks.ts";
import { getSessionWorkflow, MODE_META } from "../../shared/session-workflow.ts";
import {
	COMMAND_PALETTE_CHORD,
	dispatchLocalShortcut,
} from "../slot-arbitration/index.ts";
import { buildCommandPaletteItems, type PaletteItem } from "./items.ts";

function fuzzyMatch(query: string, target: string): boolean {
	if (!query) return true;
	const q = query.toLowerCase().trim();
	const tStr = target.toLowerCase();
	if (tStr.includes(q)) return true;
	let qi = 0;
	for (let i = 0; i < tStr.length && qi < q.length; i++) {
		if (tStr[i] === q[qi]) qi++;
	}
	return qi === q.length;
}

export async function showCommandPalette(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
	if (ctx.mode !== "tui") return;
	const wf = getSessionWorkflow();
	const items = buildCommandPaletteItems(pi, ctx);

	const picked = await openModalCard<PaletteItem | null>(
		ctx,
		(_tui, theme, _kb, done) => {
			const card = createModalCard();
			const rowHoverOwner = {};
			const searchInput = createSingleLineInput();
			let selectedIdx = 0;
			let scrollOffset = 0;
			let hoveredIdx: number | null = null;
			let rowMap = new Map<number, number>();

			const getFiltered = (): PaletteItem[] =>
				items.filter((it) =>
					fuzzyMatch(searchInput.getValue(), `${it.group} ${it.label} ${it.keywords} ${it.hint ?? ""}`),
				);

			const comp: Component & Focusable = {
				focused: true,
				capturesViewportInput: true,
				invalidate() {},
				render(width: number): string[] {
					rowMap = new Map();
					const palette = getThemeSurfacePalette(theme);
					const innerWidth = Math.max(24, width - 4);
					const filtered = getFiltered();

					if (selectedIdx >= filtered.length) selectedIdx = Math.max(0, filtered.length - 1);
					const maxVisible = 12;
					if (selectedIdx < scrollOffset) scrollOffset = selectedIdx;
					if (selectedIdx >= scrollOffset + maxVisible) scrollOffset = selectedIdx - maxVisible + 1;
					scrollOffset = Math.max(0, Math.min(scrollOffset, Math.max(0, filtered.length - maxVisible)));

					const searchPrompt = fgRgb(palette.accent, theme.bold("⌕ "));
					const inputRendered = searchInput.render({
						theme,
						focused: Boolean(comp.focused),
						maxWidth: Math.max(8, innerWidth - 3),
						placeholder: t("palette.searchPlaceholder"),
					});
					const searchRow = truncateToWidth(` ${searchPrompt}${inputRendered}`, innerWidth, "…");

					const body: string[] = [searchRow, theme.fg("borderMuted", "─".repeat(innerWidth))];

					if (filtered.length === 0) {
						body.push(theme.fg("muted", t("palette.empty")));
					} else {
						const slice = filtered.slice(scrollOffset, scrollOffset + maxVisible);
						let renderRowIdx = 3;
						for (let i = 0; i < slice.length; i++) {
							const itemIndex = scrollOffset + i;
							const item = slice[i]!;
							const isSelected = itemIndex === selectedIdx;
							const isHovered = itemIndex === hoveredIdx;

							const badge = theme.fg("dim", `[${item.group}]`);
							const rightHint = item.hint ? theme.fg("muted", ` ${item.hint} `) : "";
							const iconRgb = isSelected ? palette.accentBright : palette.accent;
							const iconPart = fgRgb(
								iconRgb,
								isSelected ? theme.bold(`${item.icon} `) : `${item.icon} `,
							);

							const availLeft = Math.max(10, innerWidth - visibleWidth(rightHint) - visibleWidth(badge) - 5);
							const mainText = truncateToWidth(
								isSelected
									? fgRgb(palette.selectedText, theme.bold(item.label))
									: theme.fg("text", item.label),
								availLeft,
								"…",
							);
							const leftComposed = ` ${iconPart}${mainText} ${badge}`;
							const gap = " ".repeat(Math.max(1, innerWidth - visibleWidth(leftComposed) - visibleWidth(rightHint)));
							let fullRow = truncateToWidth(`${leftComposed}${gap}${rightHint}`, innerWidth, "…");
							const pad = " ".repeat(Math.max(0, innerWidth - visibleWidth(fullRow)));
							fullRow += pad;

							if (isSelected) {
								fullRow = blueBgRgb(theme, palette.selectedRowBg, fullRow);
							} else if (isHovered) {
								fullRow = blueBgRgb(theme, palette.hoveredRowBg, fullRow);
							}

							rowMap.set(renderRowIdx, itemIndex);
							body.push(fullRow);
							renderRowIdx++;
						}
					}

					const modeMeta = MODE_META[wf.mode];
					const modeRgb =
						wf.mode === "plan" ? palette.warning : wf.mode === "auto" ? palette.info : palette.accent;
					const footer = `${fgRgb(modeRgb, `${modeMeta.icon} ${modeMeta.label}`)}  ${theme.fg("dim", t("palette.footerHint"))}`;

					return card.render(width, theme, {
						title: fgRgb(palette.accentBright, theme.bold(t("palette.title"))),
						headerMeta: theme.fg("muted", `${filtered.length}`),
						onClose: () => done(null),
						bodyLines: body,
						footerText: footer,
						borderVariant: "primary",
					});
				},
				handleInput(data: string): void {
					const pasted = searchInput.handlePaste(data);
					if (pasted) {
						if (pasted.changed) {
							selectedIdx = 0;
							scrollOffset = 0;
						}
						return;
					}
					const filtered = getFiltered();
					if (matchesKey(data, "escape") || matchesKey(data, "ctrl+k")) {
						done(null);
						return;
					}
					if (matchesKey(data, "enter") || matchesKey(data, "return")) {
						done(filtered[selectedIdx] ?? null);
						return;
					}
					if (matchesKey(data, "up") || matchesKey(data, "ctrl+p")) {
						selectedIdx = Math.max(0, selectedIdx - 1);
						return;
					}
					if (matchesKey(data, "down") || matchesKey(data, "ctrl+n")) {
						selectedIdx = Math.min(Math.max(0, filtered.length - 1), selectedIdx + 1);
						return;
					}
					if (matchesKey(data, "pageUp")) {
						selectedIdx = Math.max(0, selectedIdx - 6);
						return;
					}
					if (matchesKey(data, "pageDown")) {
						selectedIdx = Math.min(Math.max(0, filtered.length - 1), selectedIdx + 6);
						return;
					}
					const inputRes = searchInput.handleInput(data);
					if (inputRes.changed) {
						selectedIdx = 0;
						scrollOffset = 0;
					}
				},
				handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
					const filtered = getFiltered();
					if (event.type === "wheel" && event.wheelDelta && filtered.length > 0) {
						const delta = event.wheelDelta < 0 ? -1 : 1;
						selectedIdx = Math.max(0, Math.min(filtered.length - 1, selectedIdx + delta));
						return { handled: true, render: true };
					}
					const cardOutcome = card.handleMouse(event);
					if (event.type === "move") {
						const nextHover = cardOutcome.handled ? null : (rowMap.get(event.y) ?? null);
						if (nextHover !== null) {
							claimHover(rowHoverOwner, () => {
								hoveredIdx = null;
							});
						}
						const rowChanged = nextHover !== hoveredIdx;
						hoveredIdx = nextHover;
						return { handled: true, render: cardOutcome.render || rowChanged };
					}
					if (event.type === "click" && event.button === "left") {
						if (cardOutcome.triggered) {
							return { handled: true };
						}
						const hitIdx = rowMap.get(event.y);
						if (hitIdx !== undefined && filtered[hitIdx]) {
							done(filtered[hitIdx]!);
							return { handled: true };
						}
					}
					return { handled: true, render: false };
				},
			};
			return comp;
		},
		{ width: 78, minWidth: 46, anchor: "center", margin: 2 },
	);

	if (picked) {
		await picked.run();
	}
}

export function registerCommandPaletteFeature(pi: ExtensionAPI): void {
	let unsubscribeInput: (() => void) | undefined;
	const dispatchPaletteShortcut = () => dispatchLocalShortcut(COMMAND_PALETTE_CHORD);

	pi.registerShortcut(COMMAND_PALETTE_CHORD, {
		description: t("palette.shortcut"),
		handler: async (ctx) => {
			await showCommandPalette(pi, ctx);
		},
	});

	pi.registerCommand("palette", {
		description: t("palette.command"),
		handler: async (_args, ctx) => {
			await showCommandPalette(pi, ctx);
		},
	});

	/* Ctrl+K зарезервирован в Pi под tui.editor.deleteToLineEnd (restrictOverride: true), поэтому перехватываем напрямую на входе TUI */
	pi.on("session_start", (_event, ctx) => {
		unsubscribeInput?.();
		unsubscribeInput = undefined;
		if (ctx.mode !== "tui" || !ctx.hasUI) return;

		const pasteTracker = createBracketedPasteTracker();
		const isCtrlKInput = (seq: string): boolean =>
			Boolean(seq) &&
			!isKeyRelease(seq) &&
			!isKeyRepeat(seq) &&
			(matchesKey(seq, COMMAND_PALETTE_CHORD) || matchesLayoutChord(seq, COMMAND_PALETTE_CHORD));

		const resolveCtrlKDisposition = (): "passthrough" | "consume" | "open" => {
			const hostTui = getActiveHostRuntime()?.tui;
			if (hostTui) {
				if (getTopmostVisibleOverlay(hostTui)) {
					return "passthrough";
				}
				if (hasBlockingModalOverlay(hostTui)) {
					return "consume";
				}
			}
			return "open";
		};

		unsubscribeInput = ctx.ui.onTerminalInput((data) => {
			const segments = pasteTracker.split(data);
			if (segments.length === 0 || segments.every((seg) => seg.inPaste)) {
				return undefined;
			}

			if (segments.length === 1) {
				if (!isCtrlKInput(data)) {
					return undefined;
				}
				const disposition = resolveCtrlKDisposition();
				if (disposition === "passthrough") return undefined;
				if (disposition === "open") {
					void dispatchPaletteShortcut();
				}
				return { consume: true };
			}

			let matchedCtrlK = false;
			let forwarded = "";
			for (const seg of segments) {
				if (!seg.inPaste && isCtrlKInput(seg.text)) {
					matchedCtrlK = true;
				} else {
					forwarded += seg.text;
				}
			}
			if (!matchedCtrlK) {
				return undefined;
			}

			const disposition = resolveCtrlKDisposition();
			if (disposition === "passthrough") {
				return undefined;
			}
			if (!forwarded) {
				if (disposition === "open") {
					void dispatchPaletteShortcut();
				}
				return { consume: true };
			}
			if (disposition === "open") {
				queueMicrotask(() => {
					if (resolveCtrlKDisposition() === "open") {
						void dispatchPaletteShortcut();
					}
				});
			}
			return { data: forwarded };
		});
	});

	pi.on("session_shutdown", () => {
		unsubscribeInput?.();
		unsubscribeInput = undefined;
	});
}
