import { Box, Container, Text, type Component } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it } from "vitest";
import { markSelfMarginedComponent } from "../src/shared/host-margins.ts";
import { getActiveHostRuntime } from "../src/shared/host-runtime.ts";
import {
	createInteractiveHarness,
	makeAssistantEntry,
	makeUserEntry,
	type InteractiveHarness,
	type SessionEntry,
} from "./harness/index.ts";

function findRowBgSpan(
	harness: InteractiveHarness,
	row: number,
): { firstBgCol: number; lastBgCol: number } {
	const screen = harness.screen();
	let firstBgCol = -1;
	let lastBgCol = -1;
	for (let c = 0; c < screen.width; c += 1) {
		const cell = screen.cellAt(row, c);
		if (cell && cell.bg.kind !== "default") {
			if (firstBgCol === -1) firstBgCol = c;
			lastBgCol = c;
		}
	}
	return { firstBgCol, lastBgCol };
}

function findRowTextSpan(
	harness: InteractiveHarness,
	row: number,
): { firstCol: number; lastCol: number } {
	const screen = harness.screen();
	let firstCol = -1;
	let lastCol = -1;
	for (let c = 0; c < screen.width; c += 1) {
		const cell = screen.cellAt(row, c);
		if (cell && cell.char !== " " && cell.char !== "") {
			if (firstCol === -1) firstCol = c;
			lastCol = c;
		}
	}
	return { firstCol, lastCol };
}

describe("Default Pi components inherit symmetric pi-ui outer margins", () => {
	let harness: InteractiveHarness | undefined;

	afterEach(async () => {
		if (harness) {
			await harness.dispose();
			harness = undefined;
		}
	});

	it("aligns compaction, branch summary, custom message, and notices inside x = 2 .. width - 3 without double-indenting pi-ui cards", async () => {
		const t1 = new Date(2026, 3, 19, 18, 55).getTime();
		const width = 90;
		const compactionEntry: SessionEntry = {
			type: "compaction",
			id: "c1",
			parentId: "a1",
			timestamp: new Date(t1 + 2000).toISOString(),
			summary: "Summary of earlier work.",
			firstKeptEntryId: "u2",
			tokensBefore: 406_076,
		};
		const branchSummaryEntry: SessionEntry = {
			type: "branch_summary",
			id: "b1",
			parentId: "c1",
			timestamp: new Date(t1 + 3000).toISOString(),
			fromId: "a1",
			summary: "Summary from branched path.",
		};
		const customEntry: SessionEntry = {
			type: "custom_message",
			id: "m1",
			parentId: "b1",
			timestamp: new Date(t1 + 4000).toISOString(),
			customType: "notice",
			content: "Custom extension message body",
			display: true,
		};

		harness = await createInteractiveHarness({
			theme: "dark",
			width,
			height: 48,
			initialEntries: [
				makeUserEntry("u1", null, "Initial prompt", t1),
				makeAssistantEntry("a1", "u1", "Initial reply", t1 + 1000),
				compactionEntry,
				branchSummaryEntry,
				customEntry,
				makeUserEntry("u2", "m1", "Follow-up prompt", t1 + 5000),
				makeAssistantEntry("a2", "u2", "Follow-up reply", t1 + 6000),
			],
			extensionFactories: [
				(pi) => {
					pi.registerCommand("emit-notices", {
						description: "Emit default Pi warning, status, and error notices",
						handler: async (_args, ctx) => {
							ctx.ui.notify("Compaction: 0 tokens billed", "warning");
							ctx.ui.notify("Status notice from Pi", "info");
							ctx.ui.notify("Error notice from Pi", "error");
						},
					});
				},
			],
		});

		await harness.submitInput("/emit-notices");
		const screen = harness.screen();

		/* Собственные карточки pi-ui не должны получить двойной отступ */
		const userHit = screen.findText("› Follow-up prompt");
		expect(userHit).toBeDefined();
		expect(userHit!.col).toBe(4);
		expect(findRowBgSpan(harness, userHit!.row)).toEqual({
			firstBgCol: 2,
			lastBgCol: width - 3,
		});

		const assistantHit = screen.findText("Follow-up reply");
		expect(assistantHit).toBeDefined();
		expect(assistantHit!.col).toBe(4);

		/* Дефолтные карточки Pi выровнены по тем же внешним полям x = 2 .. width - 3 */
		const compactionHit = screen.findText("[compaction]");
		expect(compactionHit).toBeDefined();
		expect(compactionHit!.col).toBe(3);
		expect(findRowBgSpan(harness, compactionHit!.row)).toEqual({
			firstBgCol: 2,
			lastBgCol: width - 3,
		});

		const branchHit = screen.findText("[branch]");
		expect(branchHit).toBeDefined();
		expect(branchHit!.col).toBe(3);
		expect(findRowBgSpan(harness, branchHit!.row)).toEqual({
			firstBgCol: 2,
			lastBgCol: width - 3,
		});

		const customHit = screen.findText("[notice]");
		expect(customHit).toBeDefined();
		expect(customHit!.col).toBe(3);
		expect(findRowBgSpan(harness, customHit!.row)).toEqual({
			firstBgCol: 2,
			lastBgCol: width - 3,
		});

		/* Текстовые уведомления Pi (warning / info / error) тоже смещены на внешнее поле */
		const warningHit = screen.findText("Warning: Compaction: 0 tokens billed");
		expect(warningHit).toBeDefined();
		expect(warningHit!.col).toBe(3);

		const statusHit = screen.findText("Status notice from Pi");
		expect(statusHit).toBeDefined();
		expect(statusHit!.col).toBe(3);

		const errorHit = screen.findText("Error: Error notice from Pi");
		expect(errorHit).toBeDefined();
		expect(errorHit!.col).toBe(3);

		/* Клик по внешнему левому полю (x = 0) не раскрывает [compaction], а клик внутри карточки раскрывает */
		await harness.mouseClick(0, compactionHit!.row);
		expect(harness.screen().findText("Summary of earlier work.")).toBeUndefined();

		await harness.mouseClick(compactionHit!.col, compactionHit!.row);
		const expandedHit = harness.screen().findText("Summary of earlier work.");
		expect(expandedHit).toBeDefined();
		expect(expandedHit!.col).toBe(3);
		expect(findRowBgSpan(harness, expandedHit!.row)).toEqual({
			firstBgCol: 2,
			lastBgCol: width - 3,
		});
	});

	it("aligns /hotkeys borders and /settings selector inside x = 2 .. width - 3", async () => {
		const width = 90;
		harness = await createInteractiveHarness({
			theme: "dark",
			width,
			height: 40,
		});

		await harness.submitInput("/hotkeys");
		await harness.mouseWheel("up", 12, 12, 40);
		const hotkeysScreen = harness.screen();
		const hotkeysTitle = hotkeysScreen.findText("Keyboard Shortcuts");
		expect(hotkeysTitle).toBeDefined();
		expect(hotkeysTitle!.col).toBe(3);
		const topBorderRow = hotkeysTitle!.row - 1;
		expect(findRowTextSpan(harness, topBorderRow)).toEqual({
			firstCol: 2,
			lastCol: width - 3,
		});

		await harness.submitInput("/settings");
		const settingsScreen = harness.screen();
		const autoCompactHit = settingsScreen.findText("Auto-compact");
		expect(autoCompactHit).toBeDefined();
		expect(autoCompactHit!.col).toBeGreaterThanOrEqual(4);

		let selectorBorderRow = -1;
		for (let r = settingsScreen.height - 1; r >= 0; r -= 1) {
			if (settingsScreen.rowText(r).includes("────────")) {
				selectorBorderRow = r;
				break;
			}
		}
		expect(selectorBorderRow).toBeGreaterThanOrEqual(0);
		expect(findRowTextSpan(harness, selectorBorderRow)).toEqual({
			firstCol: 2,
			lastCol: width - 3,
		});

		/* Закрываем /settings по Esc и проверяем возврат фокуса в Composer */
		await harness.pressKey("escape");
		const afterClose = harness.screen();
		expect(afterClose.findText("Auto-compact")).toBeUndefined();
	});

	it("preserves margins across /reload and degrades to 0 margin on narrow terminals (width < 13)", async () => {
		const t1 = new Date(2026, 3, 19, 18, 55).getTime();
		const width = 80;
		const compactionEntry: SessionEntry = {
			type: "compaction",
			id: "c1",
			parentId: "u1",
			timestamp: new Date(t1 + 1000).toISOString(),
			summary: "Compacted summary.",
			firstKeptEntryId: "u2",
			tokensBefore: 120_000,
		};

		harness = await createInteractiveHarness({
			theme: "dark",
			width,
			height: 30,
			initialEntries: [
				makeUserEntry("u1", null, "Before compaction", t1),
				compactionEntry,
				makeUserEntry("u2", "c1", "After compaction", t1 + 2000),
			],
		});

		await harness.reload();
		const afterReload = harness.screen();
		const compactionHit = afterReload.findText("[compaction]");
		expect(compactionHit).toBeDefined();
		expect(compactionHit!.col).toBe(3);
		expect(findRowBgSpan(harness, compactionHit!.row)).toEqual({
			firstBgCol: 2,
			lastBgCol: width - 3,
		});

		await harness.resize(12, 30);
		await harness.mouseWheel("up", 6, 12, 20);
		const narrowScreen = harness.screen();
		const narrowCompaction = narrowScreen.findText("[compactio");
		expect(narrowCompaction).toBeDefined();
		expect(findRowBgSpan(harness, narrowCompaction!.row)).toEqual({
			firstBgCol: 0,
			lastBgCol: 11,
		});
	});

	it("automatically insets unknown future host containers added to documentContainer", async () => {
		const t1 = new Date(2026, 3, 19, 18, 55).getTime();
		const width = 90;
		harness = await createInteractiveHarness({
			theme: "dark",
			width,
			height: 36,
			initialEntries: [
				makeUserEntry("u1", null, "Prompt stays aligned", t1),
				makeAssistantEntry("a1", "u1", "Reply stays aligned", t1 + 1000),
			],
		});

		const scroll = getActiveHostRuntime()?.scroll;
		const documentContainer: unknown = scroll ? Reflect.get(scroll, "child") : undefined;
		expect(documentContainer).toBeInstanceOf(Container);

		/* Имитируем новый контейнер Pi из будущего обновления, добавленный рядом с chatContainer */
		const futureContainer = new Container();
		const futureBox = new Box(1, 0, (text) => `\x1b[48;2;30;45;70m${text}\x1b[49m`);
		futureBox.addChild(new Text("[future-pi-banner] New host release notice", 0, 0));
		futureContainer.addChild(futureBox);
		(documentContainer as Container).addChild(futureContainer);
		await harness.flush();

		const screen = harness.screen();
		const bannerHit = screen.findText("[future-pi-banner]");
		expect(bannerHit).toBeDefined();
		expect(bannerHit!.col).toBe(3);
		expect(findRowBgSpan(harness, bannerHit!.row)).toEqual({
			firstBgCol: 2,
			lastBgCol: width - 3,
		});

		/* Собственные карточки в chatContainer не получают двойной отступ */
		const userHit = screen.findText("› Prompt stays aligned");
		expect(userHit).toBeDefined();
		expect(userHit!.col).toBe(4);
		expect(findRowBgSpan(harness, userHit!.row)).toEqual({
			firstBgCol: 2,
			lastBgCol: width - 3,
		});
	});

	it("fails global frame invariants if a transcript component leaks text or background into outer margins", async () => {
		const t1 = new Date(2026, 3, 19, 18, 55).getTime();
		harness = await createInteractiveHarness({
			theme: "dark",
			width: 80,
			height: 28,
			initialEntries: [
				makeUserEntry("u1", null, "Baseline prompt", t1),
				makeAssistantEntry("a1", "u1", "Baseline reply", t1 + 1000),
			],
		});

		const chat = getActiveHostRuntime()?.chatContainer;
		expect(chat).toBeDefined();

		const leakingBgComponent: Component = markSelfMarginedComponent({
			invalidate() {},
			render(width: number): string[] {
				return [`\x1b[48;2;40;60;90m${" ".repeat(width)}\x1b[49m`];
			},
		});
		chat!.addChild(leakingBgComponent);

		await expect(harness.flush()).rejects.toThrow(/\[FrameInvariant\] Transcript .*outer margin/i);

		chat!.removeChild(leakingBgComponent);
		await harness.flush();
	});

	it("insets standard extension widgets symmetrically without double-padding self-margined widgets", async () => {
		const width = 90;
		harness = await createInteractiveHarness({
			theme: "dark",
			width,
			height: 28,
			extensionFactories: [
				(pi) => {
					pi.on("session_start", (_ev, ctx) => {
						ctx.ui.setWidget("plain-above", ["Plain above widget"], { placement: "aboveEditor" });
						ctx.ui.setWidget(
							"self-margined-below",
							() =>
								markSelfMarginedComponent({
									invalidate() {},
									render(renderWidth: number): string[] {
										const innerWidth = renderWidth - 4;
										const label = "Self-margined below widget";
										const padRight = " ".repeat(Math.max(0, innerWidth - label.length));
										return [`  ${label}${padRight}  `];
									},
								}),
							{ placement: "belowEditor" },
						);
					});
				},
			],
		});

		const screen = harness.screen();
		const plainHit = screen.findText("Plain above widget");
		expect(plainHit).toBeDefined();
		expect(plainHit!.col).toBe(4);

		const selfMarginedHit = screen.findText("Self-margined below widget");
		expect(selfMarginedHit).toBeDefined();
		expect(selfMarginedHit!.col).toBe(2);
	});
});
