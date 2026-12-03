import { describe, expect, it } from "vitest";
import { getMarkdownTheme, initTheme, UserMessageComponent } from "@earendil-works/pi-coding-agent";
import { Container, Text } from "@earendil-works/pi-tui";
import { collectStructuralUserMetrics } from "../src/shared/turn-viewport.ts";
import {
	computeTurnNavigationSnapshot,
	selectStickyTurn,
	type IndexedTurn,
} from "../src/shared/turn-viewport.ts";

function makeIndexedTurn(
	index: number,
	start: number,
	height: number,
	mounted = true,
): IndexedTurn {
	const ordinal = index + 1;
	return {
		id: `u${ordinal}`,
		index,
		ordinal,
		title: `Turn ${ordinal}`,
		prompt: `Turn ${ordinal}`,
		reconstructedPrompt: `Turn ${ordinal}`,
		userBodyText: `Turn ${ordinal}`,
		skills: [],
		previewText: `Turn ${ordinal}`,
		formattedTime: `10:0${ordinal}`,
		start,
		end: start + height,
		height,
		mounted,
	};
}

describe("TurnViewport pure navigation math", () => {
	it("pins Sticky Prompt in auto mode strictly once turn.start < scrollTop and handles empty/unmounted turns", () => {
		const turns = [
			makeIndexedTurn(0, 0, 3),
			makeIndexedTurn(1, 10, 3),
			makeIndexedTurn(2, 22, 3),
		];

		expect(selectStickyTurn(turns, 0, "auto")).toBeUndefined();
		expect(selectStickyTurn(turns, 1, "auto")?.id).toBe("u1");
		expect(selectStickyTurn(turns, 9, "auto")?.id).toBe("u1");
		expect(selectStickyTurn(turns, 10, "auto")?.id).toBe("u1");
		expect(selectStickyTurn(turns, 11, "auto")?.id).toBe("u2");
		expect(selectStickyTurn(turns, 22, "auto")?.id).toBe("u2");
		expect(selectStickyTurn(turns, 23, "auto")?.id).toBe("u3");
		expect(selectStickyTurn(turns, 0, "always")?.id).toBe("u1");

		expect(selectStickyTurn([], 5, "auto")).toBeUndefined();
		expect(selectStickyTurn([makeIndexedTurn(0, 0, 3, false)], 10, "always")).toBeUndefined();
	});

	it("computes coherent pinnedTurn, referenceTurn, visibleTurnRange, prevTurn, and nextTurn across scroll offsets", () => {
		const turns = [
			makeIndexedTurn(0, 0, 3),
			makeIndexedTurn(1, 20, 3),
			makeIndexedTurn(2, 45, 3),
		];

		const atTop = computeTurnNavigationSnapshot({
			turns,
			scrollTop: 0,
			viewportHeight: 15,
			contentHeight: 70,
		});
		expect(atTop.pinnedTurn("auto")).toBeUndefined();
		expect(atTop.pinnedTurn("always")?.id).toBe("u1");
		expect(atTop.referenceTurn?.id).toBe("u1");
		expect(atTop.prevTurn).toBeUndefined();
		expect(atTop.nextTurn?.id).toBe("u2");
		expect(atTop.visibleTurnRange).toMatchObject({
			startIndex: 0,
			endIndex: 0,
			atBottom: false,
		});
		expect(atTop.visibleTurnRange?.upTarget).toBeUndefined();
		expect(atTop.visibleTurnRange?.downTarget?.id).toBe("u2");

		const midFirst = computeTurnNavigationSnapshot({
			turns,
			scrollTop: 10,
			viewportHeight: 15,
			contentHeight: 70,
		});
		expect(midFirst.pinnedTurn("auto")?.id).toBe("u1");
		expect(midFirst.referenceTurn?.id).toBe("u1");
		expect(midFirst.prevTurn).toBeUndefined();
		expect(midFirst.nextTurn?.id).toBe("u2");
		expect(midFirst.visibleTurnRange).toMatchObject({
			startIndex: 1,
			endIndex: 1,
			atBottom: false,
		});
		expect(midFirst.visibleTurnRange?.upTarget?.id).toBe("u1");
		expect(midFirst.visibleTurnRange?.downTarget?.id).toBe("u2");

		const atSecondStart = computeTurnNavigationSnapshot({
			turns,
			scrollTop: 20,
			viewportHeight: 15,
			contentHeight: 70,
		});
		expect(atSecondStart.pinnedTurn("auto")?.id).toBe("u1");
		expect(atSecondStart.referenceTurn?.id).toBe("u2");
		expect(atSecondStart.prevTurn?.id).toBe("u1");
		expect(atSecondStart.nextTurn?.id).toBe("u3");

		const atBottom = computeTurnNavigationSnapshot({
			turns,
			scrollTop: 55,
			viewportHeight: 15,
			contentHeight: 70,
		});
		expect(atBottom.pinnedTurn("auto")?.id).toBe("u3");
		expect(atBottom.referenceTurn?.id).toBe("u3");
		expect(atBottom.prevTurn?.id).toBe("u2");
		expect(atBottom.nextTurn).toBeUndefined();
		expect(atBottom.visibleTurnRange).toMatchObject({
			startIndex: 2,
			endIndex: 2,
			atBottom: true,
		});
	});

	it("skips unmounted compacted prefix turns for pinnedTurn, referenceTurn, prevTurn, and nextTurn", () => {
		const turns = [
			makeIndexedTurn(0, 0, 1, false),
			makeIndexedTurn(1, 0, 1, false),
			makeIndexedTurn(2, 4, 3, true),
			makeIndexedTurn(3, 24, 3, true),
		];

		const snap = computeTurnNavigationSnapshot({
			turns,
			scrollTop: 10,
			viewportHeight: 15,
			contentHeight: 50,
		});
		expect(snap.pinnedTurn("auto")?.id).toBe("u3");
		expect(snap.referenceTurn?.id).toBe("u3");
		expect(snap.prevTurn).toBeUndefined();
		expect(snap.nextTurn?.id).toBe("u4");
	});

	it("anchors structural turn coordinates to parent rendered partHeight when a sibling container suppresses or trims output", () => {
		initTheme();
		const mdTheme = getMarkdownTheme();
		const doc = new Container();
		const header = new Container();
		header.addChild(new Text("Header line 1\nHeader line 2\nHeader line 3", 0, 0));
		const chat = new Container();
		const user1 = new UserMessageComponent("Prompt one", mdTheme);
		const filler = new Text("line1\nline2\nline3\nline4", 0, 0);
		const user2 = new UserMessageComponent("Prompt two", mdTheme);
		chat.addChild(user1);
		chat.addChild(filler);
		chat.addChild(user2);
		doc.addChild(header);
		doc.addChild(chat);

		/* Populate header.childLines before suppressing its render output, mirroring pinnedHeader */
		doc.render(80);
		header.render = () => [];
		const renderedEmpty = doc.render(80);

		const metricsAfterSuppress = collectStructuralUserMetrics(doc, 80);
		expect(metricsAfterSuppress).toHaveLength(2);
		expect(metricsAfterSuppress[0]?.start).toBe(0);
		expect(metricsAfterSuppress[1]?.start).toBe(
			renderedEmpty.length - metricsAfterSuppress[1]!.height,
		);

		/* Also anchor cursor when a sibling container renders a trimmed non-zero line count */
		header.render = () => ["Single compact banner"];
		const renderedTrimmed = doc.render(80);
		const metricsAfterTrim = collectStructuralUserMetrics(doc, 80);
		expect(metricsAfterTrim).toHaveLength(2);
		expect(metricsAfterTrim[0]?.start).toBe(1);
		expect(metricsAfterTrim[1]?.start).toBe(
			renderedTrimmed.length - metricsAfterTrim[1]!.height,
		);
	});
});
