import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assertIsolatedAgentDirInvariant } from "./harness/frame-invariants.ts";
import {
	createInteractiveHarness,
	waitForCondition,
	type InteractiveHarness,
} from "./harness/index.ts";

describe("InteractiveHarness and Vitest PI_CODING_AGENT_DIR isolation", () => {
	const activeHarnesses: InteractiveHarness[] = [];
	const tempDirs: string[] = [];

	afterEach(async () => {
		while (activeHarnesses.length > 0) {
			await activeHarnesses.pop()!.dispose();
		}
		while (tempDirs.length > 0) {
			rmSync(tempDirs.pop()!, { recursive: true, force: true });
		}
	});

	it("boots Vitest with PI_CODING_AGENT_DIR sandboxed outside the user's real ~/.pi/agent", () => {
		const agentDir = process.env.PI_CODING_AGENT_DIR;
		expect(agentDir).toBeTruthy();
		expect(resolve(agentDir!)).not.toBe(resolve(join(homedir(), ".pi", "agent")));
	});

	it("does not clobber a newer harness's PI_CODING_AGENT_DIR or leak /metrics off into $HOME/.pi/agent/pi-ui.json when an earlier harness disposes late", async () => {
		const fakeHome = mkdtempSync(join(tmpdir(), "pi-ui-fake-home-"));
		tempDirs.push(fakeHome);

		const prevHome = process.env.HOME;
		const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.HOME = fakeHome;
		delete process.env.PI_CODING_AGENT_DIR;

		try {
			const h1 = await createInteractiveHarness({ width: 90, height: 24 });
			activeHarnesses.push(h1);

			const h2 = await createInteractiveHarness({ width: 90, height: 24 });
			activeHarnesses.push(h2);
			const h2AgentDir = process.env.PI_CODING_AGENT_DIR;
			expect(h2AgentDir).toBeTruthy();

			/* Имитируем осиротевший dispose() упавшего по таймауту теста, сработавший уже во время следующего теста */
			activeHarnesses.splice(activeHarnesses.indexOf(h1), 1);
			await h1.dispose();

			expect(process.env.PI_CODING_AGENT_DIR).toBe(h2AgentDir);

			await h2.submitInput("/metrics off");

			const leakedConfigPath = join(fakeHome, ".pi", "agent", "pi-ui.json");
			const leakedContent = existsSync(leakedConfigPath)
				? readFileSync(leakedConfigPath, "utf8")
				: null;
			expect(leakedContent).toBeNull();
			expect(existsSync(join(h2AgentDir!, "pi-ui.json"))).toBe(true);

			activeHarnesses.splice(activeHarnesses.indexOf(h2), 1);
			await h2.dispose();
			expect(process.env.PI_CODING_AGENT_DIR).toBeUndefined();
		} finally {
			if (prevHome === undefined) delete process.env.HOME;
			else process.env.HOME = prevHome;
			if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
		}
	});

	it("fails frame invariant loudly if PI_CODING_AGENT_DIR is unset or points to real ~/.pi/agent", () => {
		const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
		try {
			delete process.env.PI_CODING_AGENT_DIR;
			expect(() => assertIsolatedAgentDirInvariant()).toThrow(
				/\[FrameInvariant\] PI_CODING_AGENT_DIR must stay set/u,
			);

			process.env.PI_CODING_AGENT_DIR = join(homedir(), ".pi", "agent");
			expect(() => assertIsolatedAgentDirInvariant()).toThrow(
				/\[FrameInvariant\] PI_CODING_AGENT_DIR points inside real user agent dir/u,
			);
		} finally {
			if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
		}
	});

	it("supports labeled options and guards non-finite timeouts in waitForCondition", async () => {
		await expect(
			waitForCondition(() => false, { timeoutMs: 15, label: "subagent wakeup" }),
		).rejects.toThrow("Timed out waiting for condition: subagent wakeup");

		let attempts = 0;
		await waitForCondition(
			() => {
				attempts += 1;
				return attempts >= 2;
			},
			{ timeoutMs: Number.NaN, label: "nan fallback" },
		);
		expect(attempts).toBe(2);
	});
});
