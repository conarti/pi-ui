import { describe, expect, it } from "vitest";
import {
	computeStickyPushOffset,
	materializeStickyOverlayRender,
	projectStickyOverlayGeometry,
} from "../src/features/sticky-prompt/sticky-state.ts";
import type { IndexedTurn } from "../src/shared/turn-viewport.ts";

function makeTurn(index: number, start: number, height: number): IndexedTurn {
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
		mounted: true,
	};
}

describe("Sticky Prompt rigid 1-row-gap push projection", () => {
	it("starts pushing at distanceToNext === fullHeight while keeping full vpad=1 rows intact", () => {
		const turn1 = makeTurn(0, 0, 3);
		const turn2 = makeTurn(1, 20, 3);
		const cardLines = ["TOP_PAD", "BODY_ROW", "BOT_PAD"];

		expect(computeStickyPushOffset(3, 16, 20)).toMatchObject({ pushOffset: 0, visibleHeight: 3 });
		expect(computeStickyPushOffset(3, 17, 20)).toMatchObject({ pushOffset: 1, visibleHeight: 2 });
		expect(computeStickyPushOffset(3, 18, 20)).toMatchObject({ pushOffset: 2, visibleHeight: 1 });
		expect(computeStickyPushOffset(3, 19, 20)).toMatchObject({ pushOffset: 3, visibleHeight: 0 });
		expect(computeStickyPushOffset(3, 20, 20)).toMatchObject({ pushOffset: 3, visibleHeight: 0 });

		const projectAt = (scrollTop: number) => {
			const projection = projectStickyOverlayGeometry({
				fullHeight: 3,
				activeTurn: turn1,
				nextTurn: turn2,
				scrollTop,
				mode: "auto",
			});
			return materializeStickyOverlayRender(cardLines, 40, projection, {
				mode: "auto",
				activeTurn: turn1,
			});
		};

		expect(projectAt(16)).toMatchObject({ pushOffset: 0, visibleLines: ["TOP_PAD", "BODY_ROW", "BOT_PAD"] });
		expect(projectAt(17)).toMatchObject({ pushOffset: 1, visibleLines: ["BODY_ROW", "BOT_PAD"] });
		expect(projectAt(18)).toMatchObject({ pushOffset: 2, visibleLines: ["BOT_PAD"] });
		expect(projectAt(19)).toMatchObject({ pushOffset: 3, visibleLines: [] });
		expect(projectAt(20)).toMatchObject({ pushOffset: 3, visibleLines: [] });
	});
});
