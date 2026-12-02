import { beforeAll, describe, expect, it, vi } from "vitest";
import { initTheme, UserMessageComponent } from "@earendil-works/pi-coding-agent";
import { Container, ScrollView, Spacer, Text } from "@earendil-works/pi-tui";
import { createTurnSession } from "../src/shared/turn-session.ts";
import {
	computeTurnNavigationSnapshot,
	createTurnViewport,
	type IndexedTurn,
} from "../src/shared/turn-viewport.ts";

beforeAll(() => {
	initTheme("dark", false);
});

function createMarkdownTheme() {
	return {
		heading: (t: string) => t,
		link: (t: string) => t,
		linkUrl: (t: string) => t,
		code: (t: string) => t,
		codeBlock: (t: string) => t,
		codeBlockBorder: (t: string) => t,
		quote: (t: string) => t,
		quoteBorder: (t: string) => t,
		hr: (t: string) => t,
		listBullet: (t: string) => t,
		bold: (t: string) => t,
		italic: (t: string) => t,
		strikethrough: (t: string) => t,
		underline: (t: string) => t,
		codeBlockIndent: "  ",
	};
}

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

describe("computeTurnNavigationSnapshot (pure in-process viewport navigation math)", () => {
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
});

describe("createTurnViewport (structural ScrollView Turn geometry and caching)", () => {
	it("computes mounted row spans with O(1) cache hits and routes jumpToTurn tail-follow behavior", () => {
		const mdTheme = createMarkdownTheme();
		const chat = new Container();
		const card1 = new UserMessageComponent("Prompt one", mdTheme);
		const filler1 = new Text(Array.from({ length: 14 }, (_, i) => `reply1-${i}`).join("\n"), 0, 0);
		const card2 = new UserMessageComponent("Prompt two", mdTheme);
		const filler2 = new Text(Array.from({ length: 14 }, (_, i) => `reply2-${i}`).join("\n"), 0, 0);
		const card3 = new UserMessageComponent("Prompt three", mdTheme);
		const filler3 = new Text(Array.from({ length: 14 }, (_, i) => `reply3-${i}`).join("\n"), 0, 0);

		chat.addChild(card1);
		chat.addChild(new Spacer(1));
		chat.addChild(filler1);
		chat.addChild(new Spacer(1));
		chat.addChild(card2);
		chat.addChild(new Spacer(1));
		chat.addChild(filler2);
		chat.addChild(new Spacer(1));
		chat.addChild(card3);
		chat.addChild(new Spacer(1));
		chat.addChild(filler3);

		const scroll = new ScrollView(chat, { primary: true, follow: "end", scrollbar: "hidden" });
		const rendered = scroll.render(80);
		scroll.updateLayout(rendered.length, 15, () => {});

		const ts1 = new Date(2026, 10, 25, 10, 0).getTime();
		const ts2 = new Date(2026, 10, 25, 10, 5).getTime();
		const ts3 = new Date(2026, 10, 25, 10, 10).getTime();
		const entries = [
			{ type: "message", id: "u1", message: { role: "user", timestamp: ts1, content: "Prompt one" } },
			{ type: "message", id: "u2", message: { role: "user", timestamp: ts2, content: "Prompt two" } },
			{ type: "message", id: "u3", message: { role: "user", timestamp: ts3, content: "Prompt three" } },
		];

		let renderCount = 0;
		const session = createTurnSession({
			getBranch: () => entries as never,
			getChatRoot: () => chat,
			getTimestampFormat: () => "time",
		});

		const viewport = createTurnViewport({
			session,
			scroll,
			getViewportWidth: () => 80,
			requestRender: () => {
				renderCount += 1;
			},
		});

		const turnsA = viewport.getTurns(80);
		expect(turnsA).toHaveLength(3);
		expect(turnsA[0]).toMatchObject({ id: "u1", mounted: true, start: 0 });
		expect(turnsA[0]!.height).toBeGreaterThan(0);
		expect(turnsA[0]!.end).toBe(turnsA[0]!.start + turnsA[0]!.height);
		expect(turnsA[1]!.start).toBeGreaterThan(turnsA[0]!.end);
		expect(turnsA[2]!.start).toBeGreaterThan(turnsA[1]!.end);

		/* Repeated getTurns calls hit the O(1) cache without re-rendering chatContainer */
		const renderSpy = vi.spyOn(chat, "render");
		const turnsB = viewport.getTurns(80);
		expect(turnsB).toBe(turnsA);
		expect(renderSpy).not.toHaveBeenCalled();
		renderSpy.mockRestore();

		/* Jumping to an earlier Turn disables follow-end */
		const jumped1 = viewport.jumpToTurn(0);
		expect(jumped1?.id).toBe("u1");
		expect(scroll.scrollTop).toBe(turnsA[0]!.start);
		expect(scroll.isFollowingEnd).toBe(false);
		expect(renderCount).toBe(1);

		/* Unified navigation queries match scroll state */
		expect(viewport.referenceTurn(80)?.id).toBe("u1");
		expect(viewport.prevTurn(80)).toBeUndefined();
		expect(viewport.nextTurn(80)?.id).toBe("u2");
		expect(viewport.pinnedTurn("auto", 80)).toBeUndefined();
		expect(viewport.pinnedTurn("always", 80)?.id).toBe("u1");

		/* Advancing forward to the final Turn follows tail */
		const jumpedFinal = viewport.jumpToTurn(2, { direction: "next" });
		expect(jumpedFinal?.id).toBe("u3");
		expect(scroll.isFollowingEnd).toBe(true);
		expect(renderCount).toBe(2);

		session.dispose();
	});
});
