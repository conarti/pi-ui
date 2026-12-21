import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	DEFAULT_PI_UI_USER_CONFIG,
	getLegacyToolDisplayConfigPath,
	getPiUiConfigPath,
	getPiUiConfigVersion,
	loadPiUiUserConfig,
	parsePiUiUserConfig,
	TOOL_DENSITY_PRESETS,
	updatePiUiUserConfig,
} from "../src/shared/pi-ui-config.ts";
import { resolveEffectiveContextWindow } from "../src/shared/context-window.ts";

describe("Unified pi-ui.json config and legacy migration (pure seam)", () => {
	let prevAgentDir: string | undefined;
	let tempRoot: string;

	beforeEach(() => {
		prevAgentDir = process.env.PI_CODING_AGENT_DIR;
		tempRoot = mkdtempSync(join(tmpdir(), "pi-ui-config-"));
		process.env.PI_CODING_AGENT_DIR = join(tempRoot, "agent");
	});

	afterEach(() => {
		if (prevAgentDir === undefined) {
			delete process.env.PI_CODING_AGENT_DIR;
		} else {
			process.env.PI_CODING_AGENT_DIR = prevAgentDir;
		}
		if (tempRoot) {
			rmSync(tempRoot, { recursive: true, force: true });
		}
	});

	it("returns Echelon 1 defaults with promptSuggestions and aiWorkingStatus off on fresh installs", () => {
		expect(TOOL_DENSITY_PRESETS).toEqual([
			"balanced",
			"compact",
			"grouped",
			"diff-focus",
			"detailed",
		]);
		expect(DEFAULT_PI_UI_USER_CONFIG).toEqual({
			toolDensity: "balanced",
			responseMetrics: true,
			timestamps: "datetime",
			outlineTimestamps: true,
			copyOnSelect: false,
			showShortcutsBar: true,
			midTurnEnter: "queue",
			promptSuggestions: false,
			aiWorkingStatus: false,
			subagentAutoDetachSec: 120,
			slotOwners: {},
			contextWindowOverrides: {},
		});
		expect(loadPiUiUserConfig()).toEqual(DEFAULT_PI_UI_USER_CONFIG);
		expect(existsSync(getPiUiConfigPath())).toBe(false);
	});

	it("preserves explicit promptSuggestions: true and validates invalid field values safely", () => {
		const parsed = parsePiUiUserConfig({
			toolDensity: "diff-focus",
			responseMetrics: false,
			timestamps: "time",
			outlineTimestamps: false,
			copyOnSelect: true,
			showShortcutsBar: false,
			midTurnEnter: "steer",
			promptSuggestions: true,
			aiWorkingStatus: true,
			subagentAutoDetachSec: 45,
			slotOwners: { footer: "third-party-status", invalid: 42, empty: "" },
			contextWindowOverrides: {
				"external-cli/alpha-4-*": " 800K ",
				"alpha-4-pro": 512_000,
				"": "100K",
				badNum: -10,
				zero: 0,
				emptyStr: "   ",
				badType: true,
			},
		});
		expect(parsed).toEqual({
			toolDensity: "diff-focus",
			responseMetrics: false,
			timestamps: "time",
			outlineTimestamps: false,
			copyOnSelect: true,
			showShortcutsBar: false,
			midTurnEnter: "steer",
			promptSuggestions: true,
			aiWorkingStatus: true,
			subagentAutoDetachSec: 45,
			slotOwners: { footer: "third-party-status" },
			contextWindowOverrides: {
				"external-cli/alpha-4-*": "800K",
				"alpha-4-pro": 512_000,
			},
		});

		expect(parsePiUiUserConfig({ subagentAutoDetachSec: 0 }).subagentAutoDetachSec).toBe(0);
		expect(parsePiUiUserConfig({ subagentAutoDetachSec: 900 }).subagentAutoDetachSec).toBe(900);
		for (const invalid of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "120", true, null]) {
			expect(parsePiUiUserConfig({ subagentAutoDetachSec: invalid }).subagentAutoDetachSec).toBe(120);
		}

		expect(
			parsePiUiUserConfig({
				toolDensity: "unknown",
				timestamps: "epoch",
				midTurnEnter: "instant",
				promptSuggestions: "yes",
				slotOwners: ["bad"],
			}),
		).toEqual(DEFAULT_PI_UI_USER_CONFIG);
	});

	it("performs one-time transparent migration from legacy tool-display.json without overriding existing pi-ui.json keys", () => {
		const agentDir = join(tempRoot, "agent");
		mkdirSync(agentDir, { recursive: true });
		const legacyPath = getLegacyToolDisplayConfigPath();
		expect(legacyPath).toBe(join(agentDir, "tool-display.json"));

		writeFileSync(
			legacyPath,
			`${JSON.stringify({ density: "diff-focus", extraLegacy: true }, null, 2)}\n`,
			"utf8",
		);
		writeFileSync(
			getPiUiConfigPath(),
			`${JSON.stringify({ promptSuggestions: true, futureKey: "keep-me" }, null, 2)}\n`,
			"utf8",
		);

		const migrated = loadPiUiUserConfig();
		expect(migrated.toolDensity).toBe("diff-focus");
		expect(migrated.promptSuggestions).toBe(true);

		const savedDisk = JSON.parse(readFileSync(getPiUiConfigPath(), "utf8")) as Record<string, unknown>;
		expect(savedDisk).toMatchObject({
			toolDensity: "diff-focus",
			promptSuggestions: true,
			futureKey: "keep-me",
		});

		/* После однократной миграции повторное изменение legacy-файла не перезаписывает pi-ui.json */
		writeFileSync(legacyPath, `${JSON.stringify({ density: "compact" }, null, 2)}\n`, "utf8");
		expect(loadPiUiUserConfig().toolDensity).toBe("diff-focus");
	});

	it("writes through a dangling relative symlink chain", () => {
		const agentDir = join(tempRoot, "agent");
		mkdirSync(agentDir);
		const intermediate = join(tempRoot, "dotfiles-link.json");
		const target = join(tempRoot, "dotfiles", "settings.json");
		symlinkSync("../dotfiles-link.json", getPiUiConfigPath());
		symlinkSync("dotfiles/settings.json", intermediate);

		updatePiUiUserConfig({ toolDensity: "grouped" });

		expect(lstatSync(getPiUiConfigPath()).isSymbolicLink()).toBe(true);
		expect(lstatSync(intermediate).isSymbolicLink()).toBe(true);
		expect(JSON.parse(readFileSync(target, "utf8"))).toEqual({ toolDensity: "grouped" });
	});

	it("preserves symlinks, file permissions, and forward-compatible sibling keys across updates", () => {
		const agentDir = join(tempRoot, "agent-symlink");
		process.env.PI_CODING_AGENT_DIR = agentDir;
		mkdirSync(agentDir, { recursive: true });

		const realTarget = join(tempRoot, "dotfiles-pi-ui.json");
		writeFileSync(
			realTarget,
			`${JSON.stringify({ appearanceMode: "auto", futureFlag: 123, promptSuggestions: true }, null, 2)}\n`,
			"utf8",
		);
		chmodSync(realTarget, 0o640);
		symlinkSync(realTarget, getPiUiConfigPath());

		const updated = updatePiUiUserConfig({
			toolDensity: "grouped",
			showShortcutsBar: false,
			slotOwners: { header: "custom-header" },
		});

		expect(updated.toolDensity).toBe("grouped");
		expect(updated.showShortcutsBar).toBe(false);
		expect(updated.promptSuggestions).toBe(true);
		expect(updated.slotOwners).toEqual({ header: "custom-header" });
		expect(lstatSync(getPiUiConfigPath()).isSymbolicLink()).toBe(true);
		expect(statSync(realTarget).mode & 0o777).toBe(0o640);
		expect(JSON.parse(readFileSync(realTarget, "utf8"))).toEqual({
			appearanceMode: "auto",
			futureFlag: 123,
			promptSuggestions: true,
			toolDensity: "grouped",
			showShortcutsBar: false,
			slotOwners: { header: "custom-header" },
		});
	});

	it("persists subagentAutoDetachSec atomically, ignores invalid updates, and bumps configVersion on change", () => {
		expect(loadPiUiUserConfig().subagentAutoDetachSec).toBe(120);
		const v0 = getPiUiConfigVersion();

		const updated60 = updatePiUiUserConfig({ subagentAutoDetachSec: 60 });
		expect(updated60.subagentAutoDetachSec).toBe(60);
		expect(loadPiUiUserConfig().subagentAutoDetachSec).toBe(60);
		expect(JSON.parse(readFileSync(getPiUiConfigPath(), "utf8"))).toEqual({
			subagentAutoDetachSec: 60,
		});
		const v1 = getPiUiConfigVersion();
		expect(v1).toBeGreaterThan(v0);

		updatePiUiUserConfig({ subagentAutoDetachSec: 60 });
		expect(getPiUiConfigVersion()).toBe(v1);

		const updatedOff = updatePiUiUserConfig({ subagentAutoDetachSec: 0 });
		expect(updatedOff.subagentAutoDetachSec).toBe(0);
		expect(loadPiUiUserConfig().subagentAutoDetachSec).toBe(0);
		const v2 = getPiUiConfigVersion();
		expect(v2).toBeGreaterThan(v1);

		const afterInvalid = updatePiUiUserConfig({ subagentAutoDetachSec: -5 });
		expect(afterInvalid.subagentAutoDetachSec).toBe(0);
		expect(JSON.parse(readFileSync(getPiUiConfigPath(), "utf8"))).toEqual({
			subagentAutoDetachSec: 0,
		});

		const v3 = getPiUiConfigVersion();
		const withOverrides = updatePiUiUserConfig({
			contextWindowOverrides: { "external-cli/*": "700K", bad: -1 },
		});
		expect(withOverrides.contextWindowOverrides).toEqual({ "external-cli/*": "700K" });
		expect(getPiUiConfigVersion()).toBeGreaterThan(v3);
	});

	it("bumps configVersion and updates tie-breaking winner when contextWindowOverrides keys are reordered", () => {
		const model = { provider: "external-cli", id: "alpha-4-pro" };
		updatePiUiUserConfig({
			contextWindowOverrides: {
				"alpha*": 700_000,
				"*4-pro": 500_000,
			},
		});
		const v1 = getPiUiConfigVersion();
		expect(resolveEffectiveContextWindow(model, 1_000_000)).toBe(700_000);

		updatePiUiUserConfig({
			contextWindowOverrides: {
				"*4-pro": 500_000,
				"alpha*": 700_000,
			},
		});
		expect(getPiUiConfigVersion()).toBeGreaterThan(v1);
		expect(resolveEffectiveContextWindow(model, 1_000_000)).toBe(500_000);
	});
});
