import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import {
	classifyComposerEnterChord,
	isHostBashCommand,
	isHostBuiltinInteractiveCommand,
	resolveComposerEnterDecision,
} from "../src/features/chrome/composer-draft-core.ts";
import { getActiveComposerEditor } from "../src/features/chrome/index.ts";
import {
	captureActiveInteractiveMode,
	enqueueSubmittedMidTurnFollowUp,
	resetActiveInteractiveMode,
	type HostInteractiveModeQueueSurface,
} from "../src/features/chrome/session-queues.ts";
import { updatePiUiUserConfig } from "../src/shared/pi-ui-config.ts";
import { createInteractiveHarness, type InteractiveHarness } from "./harness/index.ts";

const ZERO_USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

async function waitForCondition(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
	const started = Date.now();
	while (!predicate()) {
		if (Date.now() - started > timeoutMs) throw new Error("Timed out waiting for condition");
		await new Promise((r) => setTimeout(r, 15));
	}
}

describe("Mid-turn queue routing — queued messages never silently leak into steer", () => {
	let harness: InteractiveHarness | undefined;
	const tempDirs: string[] = [];

	const makeTempDir = (prefix: string): string => {
		const dir = mkdtempSync(join(tmpdir(), prefix));
		tempDirs.push(dir);
		return dir;
	};

	afterEach(async () => {
		if (harness) {
			await harness.dispose();
			harness = undefined;
		}
		for (const dir of tempDirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	async function startBusyHarness(options?: {
		readonly cwd?: string;
		readonly additionalSkillPaths?: string[];
		readonly keybindings?: Record<string, string | string[]>;
		readonly extensionFactories?: NonNullable<
			Parameters<typeof createInteractiveHarness>[0]
		>["extensionFactories"];
	}) {
		const agentDir = makeTempDir("pi-ui-queue-routing-");
		if (options?.keybindings) {
			writeFileSync(
				join(agentDir, "keybindings.json"),
				JSON.stringify(options.keybindings, null, 2),
				"utf8",
			);
		}
		const streams: Array<ReturnType<typeof createAssistantMessageEventStream>> = [];
		harness = await createInteractiveHarness({
			agentDir,
			cwd: options?.cwd,
			additionalSkillPaths: options?.additionalSkillPaths,
			extensionFactories: options?.extensionFactories,
			theme: "dark",
			width: 110,
			height: 28,
			streamSimple: (_m, _ctx, opts) => {
				const st = createAssistantMessageEventStream();
				streams.push(st);
				opts?.signal?.addEventListener(
					"abort",
					() => {
						const abortedMsg: AssistantMessage = {
							role: "assistant",
							content: [],
							api: "faux",
							provider: "faux",
							model: "faux-1",
							usage: ZERO_USAGE,
							stopReason: "aborted",
							timestamp: Date.now(),
						};
						st.push({ type: "error", reason: "aborted", error: abortedMsg });
						st.end(abortedMsg);
					},
					{ once: true },
				);
				return st;
			},
		});
		const turn1 = harness.session.prompt("Initial streaming turn");
		await waitForCondition(() => streams.length === 1 && harness!.session.isStreaming);
		return {
			streams,
			finish: async () => {
				harness!.session.clearQueue();
				await harness!.session.abort();
				await turn1;
				await harness!.waitForIdle();
			},
		};
	}

	it("queues slash-prefixed paths, comments, prompt templates, skills, and edited queued skills into followUp instead of steer", async () => {
		const tmpCwd = makeTempDir("pi-ui-queue-slash-");
		const skillDir = join(tmpCwd, ".agents", "skills", "retro");
		mkdirSync(skillDir, { recursive: true });
		writeFileSync(
			join(skillDir, "SKILL.md"),
			["---", "name: retro", "description: Run retro", "---", "# Retro body"].join("\n"),
			"utf8",
		);
		let extCmdRan = false;
		const { finish } = await startBusyHarness({
			cwd: tmpCwd,
			additionalSkillPaths: [skillDir],
			extensionFactories: [
				(pi) => {
					pi.registerCommand("ping-midturn", {
						description: "Test extension command",
						handler: async () => {
							extCmdRan = true;
						},
					});
				},
			],
		});
		try {
			/* 1. Plain file path starting with '/' */
			await harness!.typeText("/src/features/chrome/composer.ts check this");
			await harness!.pressKey("\r");
			await harness!.flush();
			expect(harness!.session.getSteeringMessages()).toEqual([]);
			expect(harness!.session.getFollowUpMessages()).toEqual([
				"/src/features/chrome/composer.ts check this",
			]);

			/* 2. Comment starting with '//' */
			await harness!.typeText("// TODO verify queue");
			await harness!.pressKey("\r");
			await harness!.flush();
			expect(harness!.session.getSteeringMessages()).toEqual([]);
			expect(harness!.session.getFollowUpMessages()).toEqual([
				"/src/features/chrome/composer.ts check this",
				"// TODO verify queue",
			]);

			/* 2b. Non-builtin slash command / prompt-template-shaped text queues into followUp */
			harness!.session.clearQueue();
			await harness!.typeText("/hello world");
			await harness!.pressKey("\r");
			await harness!.flush();
			expect(harness!.session.getSteeringMessages()).toEqual([]);
			expect(harness!.session.getFollowUpMessages()).toEqual(["/hello world"]);

			/* 3. Skill invocation typed mid-turn */
			harness!.session.clearQueue();
			await harness!.typeText("/skill:retro review sprint");
			await harness!.pressKey("\r");
			await harness!.flush();
			expect(harness!.session.getSteeringMessages()).toEqual([]);
			expect(harness!.session.getFollowUpMessages()).toHaveLength(1);
			expect(harness!.session.getFollowUpMessages()[0]).toContain("review sprint");

			/* 4. Editing a queued skill via Alt+Up and pressing Enter re-queues into followUp */
			await harness!.pressKey("\x1b[1;3A");
			await harness!.flush();
			expect(getActiveComposerEditor()!.getText()).toContain("/retro");
			expect(getActiveComposerEditor()!.getText()).not.toContain("/skill:retro");
			await harness!.pressKey("\r");
			await harness!.flush();
			expect(harness!.session.getSteeringMessages()).toEqual([]);
			expect(harness!.session.getFollowUpMessages()).toHaveLength(1);

			/* 5. Extension commands still execute immediately without queueing or steering */
			harness!.session.clearQueue();
			await harness!.typeText("/ping-midturn");
			await harness!.pressKey("\r");
			await harness!.flush();
			expect(extCmdRan).toBe(true);
			expect(harness!.session.getSteeringMessages()).toEqual([]);
			expect(harness!.session.getFollowUpMessages()).toEqual([]);

			/* 6. Built-in interactive command (/model) still opens popover instead of queueing */
			await harness!.typeText("/model");
			await harness!.pressKey("\r");
			await harness!.flush();
			expect(harness!.session.getSteeringMessages()).toEqual([]);
			expect(harness!.session.getFollowUpMessages()).toEqual([]);
			await harness!.pressKey("\x1b");
			await harness!.flush();

			/* 7. Explicit Alt+Enter in queue mode still steers */
			await harness!.typeText("/skill:retro urgent steer");
			await harness!.pressKey("\x1b\r");
			await harness!.flush();
			expect(harness!.session.getFollowUpMessages()).toEqual([]);
			expect(harness!.session.getSteeringMessages()).toHaveLength(1);
			expect(harness!.session.getSteeringMessages()[0]).toContain("urgent steer");
		} finally {
			await finish();
		}
	});

	it("routes autocomplete Enter and Alt+Enter confirmations through mid-turn queue/steer semantics without leaking to steer", async () => {
		const tmpCwd = makeTempDir("pi-ui-queue-ac-");
		const skillDir = join(tmpCwd, ".agents", "skills", "retro");
		mkdirSync(skillDir, { recursive: true });
		writeFileSync(
			join(skillDir, "SKILL.md"),
			["---", "name: retro", "description: Run retro", "---", "# Retro body"].join("\n"),
			"utf8",
		);
		writeFileSync(join(tmpCwd, "alpha-file.ts"), "export const a = 1;\n", "utf8");
		const { finish } = await startBusyHarness({ cwd: tmpCwd, additionalSkillPaths: [skillDir] });
		try {
			const editor = getActiveComposerEditor()!;

			/* 1. Slash autocomplete open for /skill:retro + Enter inserts /retro without auto-submitting; second Enter queues followUp */
			await harness!.typeText("/skill:ret");
			await harness!.flush();
			expect(editor.isShowingAutocomplete()).toBe(true);
			await harness!.pressKey("\r");
			await harness!.flush();
			expect(editor.getText()).toBe("/retro ");
			expect(harness!.session.getSteeringMessages()).toEqual([]);
			expect(harness!.session.getFollowUpMessages()).toEqual([]);
			await harness!.pressKey("\r");
			await harness!.flush();
			expect(harness!.session.getSteeringMessages()).toEqual([]);
			expect(harness!.session.getFollowUpMessages()).toHaveLength(1);

			/* 2. Command-argument autocomplete open + Enter applies completion without submitting */
			harness!.session.clearQueue();
			await harness!.typeText("/shortcuts-bar st");
			await harness!.pressKey("\t");
			await harness!.flush();
			if (editor.isShowingAutocomplete()) {
				await harness!.pressKey("\r");
				await harness!.flush();
			}
			expect(harness!.session.getSteeringMessages()).toEqual([]);
			expect(harness!.session.getFollowUpMessages()).toEqual([]);
			expect(editor.getText()).toContain("/shortcuts-bar status");
			editor.setText("");

			/* 2b. File @ autocomplete open + Enter applies completion without submitting */
			await harness!.typeText("read @alpha");
			await waitForCondition(() => editor.isShowingAutocomplete());
			await harness!.pressKey("\r");
			await harness!.flush();
			expect(harness!.session.getSteeringMessages()).toEqual([]);
			expect(harness!.session.getFollowUpMessages()).toEqual([]);
			expect(editor.getText()).toContain("alpha-file.ts");
			editor.setText("");

			/* 3. Autocomplete returning "none" + Enter in queue mode -> followUp, not steer */
			await harness!.typeText("check file");
			Reflect.set(editor, "autocompleteState", "regular");
			Reflect.set(editor, "autocompleteList", {
				getSelectedItem: () => undefined,
				handleInput: () => {},
				render: () => [],
			});
			await harness!.pressKey("\r");
			await harness!.flush();
			expect(harness!.session.getSteeringMessages()).toEqual([]);
			expect(harness!.session.getFollowUpMessages()).toEqual(["check file"]);

			/* 4. Skill autocomplete open + Alt+Enter in steer mode applies /retro without auto-submitting; second Alt+Enter queues followUp */
			harness!.session.clearQueue();
			updatePiUiUserConfig({ midTurnEnter: "steer" });
			await harness!.typeText("/skill:ret");
			await harness!.flush();
			expect(editor.isShowingAutocomplete()).toBe(true);
			await harness!.pressKey("\x1b\r");
			await harness!.flush();
			expect(editor.getText()).toBe("/retro ");
			expect(harness!.session.getSteeringMessages()).toEqual([]);
			expect(harness!.session.getFollowUpMessages()).toEqual([]);
			await harness!.pressKey("\x1b\r");
			await harness!.flush();
			expect(harness!.session.getSteeringMessages()).toEqual([]);
			expect(harness!.session.getFollowUpMessages()).toHaveLength(1);
		} finally {
			await finish();
		}
	});

	it("respects custom tui.input.submit / tui.input.newLine keybindings and backslash-Enter submit without leaking to steer", async () => {
		const { finish } = await startBusyHarness({
			keybindings: {
				"tui.input.submit": "shift+enter",
				"tui.input.newLine": "enter",
			},
		});
		try {
			const editor = getActiveComposerEditor()!;

			/* 1. Plain Enter bound to tui.input.newLine inserts newline instead of queueing */
			await harness!.typeText("line one");
			await harness!.pressKey("\r");
			await harness!.typeText("line two");
			await harness!.flush();
			expect(editor.getText()).toBe("line one\nline two");
			expect(harness!.session.getSteeringMessages()).toEqual([]);
			expect(harness!.session.getFollowUpMessages()).toEqual([]);

			/* 2. Custom submit key (Shift+Enter) queues into followUp, not steer */
			await harness!.pressKey("\x1b[13;2u");
			await harness!.flush();
			expect(harness!.session.getSteeringMessages()).toEqual([]);
			expect(harness!.session.getFollowUpMessages()).toEqual(["line one\nline two"]);

			/* 3. Backslash + Enter fallback (shouldSubmitOnBackslashEnter) strips backslash and queues into followUp */
			harness!.session.clearQueue();
			await harness!.typeText("Backslash submit\\");
			await harness!.pressKey("\r");
			await harness!.flush();
			expect(harness!.session.getSteeringMessages()).toEqual([]);
			expect(harness!.session.getFollowUpMessages()).toEqual(["Backslash submit"]);
		} finally {
			await finish();
		}
	});

	it("classifies built-in interactive commands vs slash-prefixed prompts and custom keybindings in pure composer-draft-core", () => {
		expect(isHostBuiltinInteractiveCommand("/settings")).toBe(true);
		expect(isHostBuiltinInteractiveCommand("/model")).toBe(true);
		expect(isHostBuiltinInteractiveCommand("/model gpt-4")).toBe(true);
		expect(isHostBuiltinInteractiveCommand("/compact focus on tests")).toBe(true);
		expect(isHostBuiltinInteractiveCommand("/settings extra")).toBe(false);
		expect(isHostBuiltinInteractiveCommand("/settings/foo.json")).toBe(false);
		expect(isHostBuiltinInteractiveCommand("/skill:retro review")).toBe(false);
		expect(isHostBuiltinInteractiveCommand("/src/app.ts")).toBe(false);
		expect(isHostBuiltinInteractiveCommand("// comment")).toBe(false);

		expect(isHostBashCommand("!ls")).toBe(true);
		expect(isHostBashCommand("!!git status")).toBe(true);
		expect(isHostBashCommand("!")).toBe(false);
		expect(isHostBashCommand("!!")).toBe(false);

		expect(
			classifyComposerEnterChord("\x1b[13;2u", { isSubmitKey: true, isNewLineKey: false }),
		).toEqual({ kind: "plain-enter" });
		expect(
			classifyComposerEnterChord("\r", { isSubmitKey: false, isNewLineKey: true }),
		).toEqual({ kind: "shift-enter" });
		expect(
			classifyComposerEnterChord("\n", { isSubmitKey: false, isNewLineKey: true }),
		).toEqual({ kind: "shift-enter" });

		expect(
			resolveComposerEnterDecision({
				chord: classifyComposerEnterChord("\r"),
				isShowingAutocomplete: false,
				hasBlockingModal: false,
				isSessionIdle: false,
				expandedText: "/skill:retro check PR",
				hasQueuedMessages: false,
				msSinceLastQueue: 5000,
				midTurnEnterBehavior: "queue",
			}),
		).toEqual({ kind: "queue-followup" });

		expect(
			resolveComposerEnterDecision({
				chord: classifyComposerEnterChord("\r"),
				isShowingAutocomplete: false,
				hasBlockingModal: false,
				isSessionIdle: false,
				expandedText: "/compact",
				hasQueuedMessages: false,
				msSinceLastQueue: 5000,
				midTurnEnterBehavior: "queue",
			}),
		).toEqual({ kind: "passthrough" });
	});

	it("queues into followUp (not steer) during compaction via enqueueSubmittedMidTurnFollowUp", () => {
		const queued: Array<{ text: string; mode: "steer" | "followUp" }> = [];
		const prompted: string[] = [];
		const fakeMode = {
			session: {
				isStreaming: false,
				isCompacting: true,
				abort: async () => {},
				prompt: async (text: string) => {
					prompted.push(text);
				},
				steer: async () => {},
				followUp: async () => {},
				getSteeringMessages: () => [],
				getFollowUpMessages: () => [],
			},
			ui: { requestRender: () => {} },
			pendingMessagesContainer: { clear: () => {}, addChild: () => {} } as never,
			isExtensionCommand: (text: string) => text === "/plan",
			queueCompactionMessage: (text: string, mode: "steer" | "followUp") => {
				queued.push({ text, mode });
			},
			getAllQueuedMessages: () => ({ steering: [], followUp: [] }),
			clearAllQueues: () => ({ steering: [], followUp: [] }),
			updatePendingMessagesDisplay: () => {},
		} satisfies HostInteractiveModeQueueSurface;

		captureActiveInteractiveMode(fakeMode);
		try {
			expect(enqueueSubmittedMidTurnFollowUp("/skill:retro check")).toBe(true);
			expect(queued).toEqual([{ text: "/skill:retro check", mode: "followUp" }]);
			expect(enqueueSubmittedMidTurnFollowUp("/plan")).toBe(true);
			expect(prompted).toEqual(["/plan"]);
		} finally {
			resetActiveInteractiveMode();
		}
	});
});
