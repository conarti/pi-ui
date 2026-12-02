import { CURSOR_MARKER } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import {
	classifyComposerEnterChord,
	computeAtomicChipSpaceCollapseDelete,
	computeChipAutoSpaceInsertion,
	decorateComposerVisualSliceWithAtomicTokens,
	hitTestComposerSpanAtCursor,
	hitTestComposerSpanAtMouse,
	reassemblePasteStartPrefix,
	resolveComposerAtomicTokenHits,
	resolveComposerEnterDecision,
	splitInPasteChunkAtEndMarker,
} from "../src/features/chrome/composer-draft-core.ts";

describe("composer-draft-core pure state, chip spacing, and multiline hit-testing", () => {
	it("inserts surrounding spaces uniformly across Image, Paste, and Quote Prompt Chips and steps cursor before trailing word", () => {
		for (const token of [
			"[🖼 Image #1]",
			"[📋 Pasted #1 · 12 lines]",
			"[❝ Quote #1 · 3 lines]",
		]) {
			expect(computeChipAutoSpaceInsertion(token, "", "")).toEqual({
				textToInsert: `${token} `,
				stepCursorLeft: false,
			});
			expect(computeChipAutoSpaceInsertion(token, "x", "")).toEqual({
				textToInsert: ` ${token} `,
				stepCursorLeft: false,
			});
			expect(computeChipAutoSpaceInsertion(token, "x", "y")).toEqual({
				textToInsert: ` ${token} `,
				stepCursorLeft: true,
			});
			expect(computeChipAutoSpaceInsertion(token, " ", " ")).toEqual({
				textToInsert: token,
				stepCursorLeft: false,
			});
		}
	});

	it("collapses duplicate spaces on atomic Backspace and Delete around surrounded Prompt Chips", () => {
		const line = "hello [🖼 Image #1] world";
		const spans = [{ start: 6, end: 19 }];

		expect(
			computeAtomicChipSpaceCollapseDelete([line], 0, 19, "backward", spans),
		).toEqual({
			nextLines: ["hello world"],
			nextCursorCol: 6,
		});

		expect(
			computeAtomicChipSpaceCollapseDelete([line], 0, 6, "forward", spans),
		).toEqual({
			nextLines: ["hello world"],
			nextCursorCol: 6,
		});
	});

	it("reassembles split bracketed-paste start prefixes and splits back-to-back paste chunks", () => {
		const step1 = reassemblePasteStartPrefix("\x1b[20", false, "");
		expect(step1).toEqual({ data: "", nextPendingPrefix: "\x1b[20" });

		const step2 = reassemblePasteStartPrefix("0~alpha", false, step1.nextPendingPrefix);
		expect(step2).toEqual({ data: "\x1b[200~alpha", nextPendingPrefix: "" });

		expect(splitInPasteChunkAtEndMarker("!\x1b[201~\x1b[200~ second")).toEqual({
			upToEnd: "!\x1b[201~",
			tail: "\x1b[200~ second",
		});
	});

	it("resolves multiline visual row offsets for mouse hover and caret on scrolled Prompt Chips", () => {
		const lines = ["first line", "prefix [📋 Pasted #2 · 5 lines] tail", "third line"];
		const visualLines = [
			{ logicalLine: 0, startCol: 0, length: lines[0]!.length },
			{ logicalLine: 1, startCol: 0, length: lines[1]!.length },
			{ logicalLine: 2, startCol: 0, length: lines[2]!.length },
		];
		const findSpans = (l: string) => {
			const idx = l.indexOf("[📋");
			if (idx === -1) return [];
			const end = l.indexOf("]", idx) + 1;
			return [{ start: idx, end }];
		};

		const mouseHit = hitTestComposerSpanAtMouse({
			mouseX: 15,
			mouseY: 2,
			leftOffset: 6,
			visibleRows: 3,
			scrollOffset: 0,
			lines,
			visualLines,
			findSpans,
		});
		expect(mouseHit).toEqual({
			span: { start: 7, end: 31 },
			col: 13,
			rowOffset: 2,
		});

		const caretHit = hitTestComposerSpanAtCursor({
			focused: true,
			leftOffset: 6,
			visibleRows: 2,
			scrollOffset: 1,
			lines,
			cursorLine: 1,
			cursorCol: 31,
			visualLines,
			findSpans,
		});
		expect(caretHit).toEqual({
			span: { start: 7, end: 31 },
			col: 13,
			rowOffset: 1,
		});
	});

	it("routes Enter, Ctrl+Enter, and Alt+Enter deterministically across idle and mid-turn states", () => {
		expect(
			resolveComposerEnterDecision({
				chord: classifyComposerEnterChord("\r"),
				isShowingAutocomplete: false,
				hasBlockingModal: false,
				isSessionIdle: false,
				expandedText: "follow-up message",
				hasQueuedMessages: false,
				msSinceLastQueue: 5000,
				midTurnEnterBehavior: "queue",
			}),
		).toEqual({ kind: "queue-followup" });

		expect(
			resolveComposerEnterDecision({
				chord: classifyComposerEnterChord("\x1b[13;5u"),
				isShowingAutocomplete: false,
				hasBlockingModal: false,
				isSessionIdle: false,
				expandedText: "urgent steer",
				hasQueuedMessages: false,
				msSinceLastQueue: 5000,
				midTurnEnterBehavior: "queue",
			}),
		).toEqual({ kind: "send-now-draft", expanded: "urgent steer" });

		expect(
			resolveComposerEnterDecision({
				chord: classifyComposerEnterChord("\x1b\r"),
				isShowingAutocomplete: false,
				hasBlockingModal: false,
				isSessionIdle: true,
				expandedText: "draft",
				hasQueuedMessages: false,
				msSinceLastQueue: 5000,
				midTurnEnterBehavior: "queue",
			}),
		).toEqual({ kind: "insert-newline" });
	});

	it("decorates wrapped visual slices with atomic tokens while preserving cursor markers and full logical tokens", () => {
		const token = "[📋 Pasted #2 · 5 lines]";
		const logicalLine = `say ${token} now`;
		const span = { start: 4, end: 4 + token.length };
		const findSpans = () => [span];
		const styleToken = ({
			text,
			token: fullToken,
			active,
		}: {
			readonly text: string;
			readonly token: string;
			readonly active: boolean;
		}) => `<${active ? "A" : "I"}:${fullToken.slice(0, 3)}>${text}</>`;

		const fakeStart = "\x1b_pi:fc\x07";
		const fakeEnd = "\x1b_pi:/fc\x07";
		const firstSliceRaw = `say ${CURSOR_MARKER}${fakeStart}[${fakeEnd}📋 Pasted #2`;
		const firstStyled = decorateComposerVisualSliceWithAtomicTokens({
			rawInner: firstSliceRaw,
			slice: {
				logicalLineIndex: 0,
				logicalLine,
				startCol: 0,
				length: 17,
				cursorLine: 0,
				cursorCol: 4,
			},
			findSpans,
			styleToken,
		});
		expect(firstStyled).toBe(
			`say ${CURSOR_MARKER}${fakeStart}<A:[📋>[</>${fakeEnd}<A:[📋>📋 Pasted #2</>`,
		);

		const secondSliceStyled = decorateComposerVisualSliceWithAtomicTokens({
			rawInner: " · 5 lines] now",
			slice: {
				logicalLineIndex: 0,
				logicalLine,
				startCol: 17,
				length: logicalLine.length - 17,
				cursorLine: 0,
				cursorCol: 0,
			},
			findSpans,
			styleToken,
		});
		expect(secondSliceStyled).toBe("<I:[📋> · 5 lines]</> now");

		expect(
			decorateComposerVisualSliceWithAtomicTokens({
				rawInner: "plain text",
				slice: undefined,
				findSpans,
				styleToken,
			}),
		).toBe("plain text");
	});

	it("resolves screen-column hovered and caret atomic token hits with hover-bridge coordinates", () => {
		const token = "[📋 Pasted #2 · 5 lines]";
		const lines = ["first line", `prefix ${token} tail`];
		const visualLines = [
			{ logicalLine: 0, startCol: 0, length: lines[0]!.length },
			{ logicalLine: 1, startCol: 0, length: lines[1]!.length },
		];
		const findSpans = (l: string) => {
			const idx = l.indexOf("[📋");
			if (idx === -1) return [];
			return [{ start: idx, end: idx + token.length }];
		};

		const hoverInfo = resolveComposerAtomicTokenHits({
			hovered: true,
			pointer: { x: 15, y: 2, screenX: 15, screenY: 22 },
			topRow: 20,
			focused: true,
			leftOffset: 6,
			visibleRows: 2,
			scrollOffset: 0,
			lines,
			cursorLine: 1,
			cursorCol: 7 + token.length,
			visualLines,
			findSpans,
		});
		expect(hoverInfo).toEqual({
			hovered: true,
			screenX: 15,
			screenY: 22,
			hoveredToken: {
				start: 7,
				end: 7 + token.length,
				token,
				col: 13,
				screenY: 22,
				triggerBounds: { xStart: 13, xEnd: 37, y: 22 },
			},
			caretToken: {
				start: 7,
				end: 7 + token.length,
				token,
				col: 13,
				screenY: 22,
			},
		});

		const bridgeInfo = resolveComposerAtomicTokenHits({
			hovered: true,
			pointer: { x: 15, y: 0, screenX: 15, screenY: 20 },
			topRow: 20,
			focused: false,
			leftOffset: 6,
			visibleRows: 2,
			scrollOffset: 0,
			lines,
			cursorLine: 1,
			cursorCol: 7 + token.length,
			visualLines,
			findSpans,
		});
		expect(bridgeInfo).toEqual({
			hovered: true,
			screenX: 15,
			screenY: 20,
			hoveredToken: undefined,
			caretToken: undefined,
		});
	});
});
