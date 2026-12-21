import { randomUUID } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

const PI_UI_CONFIG_FILE = "pi-ui.json";
const LEGACY_TOOL_DISPLAY_FILE = "tool-display.json";

export const TOOL_DENSITY_PRESETS = [
	"balanced",
	"compact",
	"grouped",
	"diff-focus",
	"detailed",
] as const;
export type ToolDensityPreset = (typeof TOOL_DENSITY_PRESETS)[number];

export const TIMESTAMP_DISPLAY_MODES = ["datetime", "time", "off"] as const;
export type TimestampDisplayMode = (typeof TIMESTAMP_DISPLAY_MODES)[number];

export const MID_TURN_ENTER_BEHAVIORS = ["queue", "steer"] as const;
export type MidTurnEnterBehavior = (typeof MID_TURN_ENTER_BEHAVIORS)[number];

export const CANONICAL_SESSION_MODES = ["always-approve", "plan", "auto"] as const;
export type CanonicalSessionMode = (typeof CANONICAL_SESSION_MODES)[number];

export interface PiUiUserConfig {
	readonly toolDensity: ToolDensityPreset;
	readonly responseMetrics: boolean;
	readonly timestamps: TimestampDisplayMode;
	readonly outlineTimestamps: boolean;
	readonly copyOnSelect: boolean;
	readonly showShortcutsBar: boolean;
	readonly midTurnEnter: MidTurnEnterBehavior;
	readonly promptSuggestions: boolean;
	readonly aiWorkingStatus: boolean;
	readonly subagentAutoDetachSec: number;
	readonly slotOwners: Readonly<Record<string, string>>;
	readonly contextWindowOverrides: Readonly<Record<string, number | string>>;
}

export const DEFAULT_PI_UI_USER_CONFIG: PiUiUserConfig = {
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
};

function isJsonObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseChoice<T extends string>(value: unknown, choices: readonly T[]): T | undefined {
	return typeof value === "string" && (choices as readonly string[]).includes(value)
		? (value as T)
		: undefined;
}

function parseLegacyToolDensityPreset(value: unknown): ToolDensityPreset | undefined {
	if (typeof value !== "string") return undefined;
	const normalized = value.trim().toLowerCase();
	if (normalized === "diff_focus" || normalized === "difffocus") return "diff-focus";
	if (normalized === "claude" || normalized === "codex") return "grouped";
	return parseChoice(normalized, TOOL_DENSITY_PRESETS);
}

function parseBooleanOrDefault(value: unknown, fallback: boolean): boolean {
	return typeof value === "boolean" ? value : fallback;
}

function assignDefined(out: Record<string, unknown>, key: string, value: unknown): void {
	if (value !== undefined) out[key] = value;
}

function assignBooleanPatch(out: Record<string, unknown>, key: string, value: unknown): void {
	if (value !== undefined) out[key] = Boolean(value);
}

function parseSubagentAutoDetachSec(value: unknown): number | undefined {
	return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function parseSlotOwners(value: unknown): Record<string, string> {
	if (!isJsonObject(value)) return {};
	const out: Record<string, string> = {};
	for (const [slot, owner] of Object.entries(value)) {
		const trimmedSlot = slot.trim();
		if (trimmedSlot && typeof owner === "string" && owner.trim().length > 0) {
			out[trimmedSlot] = owner.trim();
		}
	}
	return out;
}

function parseContextWindowOverrides(value: unknown): Record<string, number | string> {
	if (!isJsonObject(value)) return {};
	const out: Record<string, number | string> = {};
	for (const [rawKey, rawVal] of Object.entries(value)) {
		const key = rawKey.trim();
		if (!key) continue;
		if (typeof rawVal === "number" && Number.isFinite(rawVal) && rawVal > 0) {
			out[key] = rawVal;
		} else if (typeof rawVal === "string" && rawVal.trim().length > 0) {
			out[key] = rawVal.trim();
		}
	}
	return out;
}

/**
 * Computes the user config `pi-ui.json` path dynamically via `getAgentDir()`
 * so `PI_CODING_AGENT_DIR` overrides in tests and restarts take effect without stale caching.
 */
export function getPiUiConfigPath(): string {
	return join(getAgentDir(), PI_UI_CONFIG_FILE);
}

/**
 * Returns the legacy `tool-display.json` config path for one-time transparent migration.
 */
export function getLegacyToolDisplayConfigPath(): string {
	return join(getAgentDir(), LEGACY_TOOL_DISPLAY_FILE);
}

export function parsePiUiUserConfig(raw: unknown): PiUiUserConfig {
	if (!isJsonObject(raw)) {
		return { ...DEFAULT_PI_UI_USER_CONFIG, slotOwners: {}, contextWindowOverrides: {} };
	}
	const d = DEFAULT_PI_UI_USER_CONFIG;
	return {
		toolDensity: parseChoice(raw.toolDensity, TOOL_DENSITY_PRESETS) ?? d.toolDensity,
		responseMetrics: parseBooleanOrDefault(raw.responseMetrics, d.responseMetrics),
		timestamps: parseChoice(raw.timestamps, TIMESTAMP_DISPLAY_MODES) ?? d.timestamps,
		outlineTimestamps: parseBooleanOrDefault(raw.outlineTimestamps, d.outlineTimestamps),
		copyOnSelect: parseBooleanOrDefault(raw.copyOnSelect, d.copyOnSelect),
		showShortcutsBar: parseBooleanOrDefault(raw.showShortcutsBar, d.showShortcutsBar),
		midTurnEnter: parseChoice(raw.midTurnEnter, MID_TURN_ENTER_BEHAVIORS) ?? d.midTurnEnter,
		promptSuggestions: parseBooleanOrDefault(raw.promptSuggestions, d.promptSuggestions),
		aiWorkingStatus: parseBooleanOrDefault(raw.aiWorkingStatus, d.aiWorkingStatus),
		subagentAutoDetachSec:
			parseSubagentAutoDetachSec(raw.subagentAutoDetachSec) ?? d.subagentAutoDetachSec,
		slotOwners: parseSlotOwners(raw.slotOwners),
		contextWindowOverrides: parseContextWindowOverrides(raw.contextWindowOverrides),
	};
}

interface FileStatSnapshot {
	readonly exists: boolean;
	readonly ino: bigint;
	readonly size: bigint;
	readonly mtimeNs: bigint;
}

const MISSING_STAT: FileStatSnapshot = {
	exists: false,
	ino: 0n,
	size: 0n,
	mtimeNs: 0n,
};

/* 50 ms window guards against coarse mtime granularity (4 ms on tmpfs/ext4 in CI) during synchronous test rewrites */
const COARSE_MTIME_GUARD_NS = 50_000_000n;

let cachedConfigPath = "";
let cachedLegacyPath = "";
let cachedPrimaryStat: FileStatSnapshot = MISSING_STAT;
let cachedLegacyStat: FileStatSnapshot = MISSING_STAT;
let cachedHasExplicitToolDensity = false;
let cachedConfig: PiUiUserConfig | undefined;
let configVersion = 1;
let renderPassDepth = 0;
let renderPassId = 0;
let renderPassValidated = false;

function readStatSnapshot(filePath: string): FileStatSnapshot {
	try {
		const st = statSync(filePath, { bigint: true });
		return {
			exists: true,
			ino: st.ino,
			size: st.size,
			mtimeNs: st.mtimeNs,
		};
	} catch {
		return MISSING_STAT;
	}
}

function isStatFreshAndUnchanged(prev: FileStatSnapshot, next: FileStatSnapshot, nowNs: bigint): boolean {
	if (!prev.exists && !next.exists) return true;
	if (prev.exists !== next.exists) return false;
	if (prev.ino !== next.ino || prev.size !== next.size || prev.mtimeNs !== next.mtimeNs) {
		return false;
	}
	return nowNs - next.mtimeNs > COARSE_MTIME_GUARD_NS;
}

function areFlatRecordsEqual(
	a: Readonly<Record<string, string | number>>,
	b: Readonly<Record<string, string | number>>,
	orderSensitive = false,
): boolean {
	const aKeys = Object.keys(a);
	const bKeys = Object.keys(b);
	if (aKeys.length !== bKeys.length) return false;
	for (let i = 0; i < aKeys.length; i += 1) {
		const key = aKeys[i]!;
		if (orderSensitive && key !== bKeys[i]) return false;
		if (a[key] !== b[key]) return false;
	}
	return true;
}

function arePiUiConfigsEqual(a: PiUiUserConfig | undefined, b: PiUiUserConfig): boolean {
	if (!a) return false;
	return (
		a.toolDensity === b.toolDensity &&
		a.responseMetrics === b.responseMetrics &&
		a.timestamps === b.timestamps &&
		a.outlineTimestamps === b.outlineTimestamps &&
		a.copyOnSelect === b.copyOnSelect &&
		a.showShortcutsBar === b.showShortcutsBar &&
		a.midTurnEnter === b.midTurnEnter &&
		a.promptSuggestions === b.promptSuggestions &&
		a.aiWorkingStatus === b.aiWorkingStatus &&
		a.subagentAutoDetachSec === b.subagentAutoDetachSec &&
		areFlatRecordsEqual(a.slotOwners, b.slotOwners) &&
		areFlatRecordsEqual(a.contextWindowOverrides, b.contextWindowOverrides, true)
	);
}

function commitCachedConfig(
	path: string,
	legacyPath: string,
	primaryStat: FileStatSnapshot,
	legacyStat: FileStatSnapshot,
	hasExplicitToolDensity: boolean,
	nextConfig: PiUiUserConfig,
): PiUiUserConfig {
	if (!arePiUiConfigsEqual(cachedConfig, nextConfig)) {
		configVersion += 1;
	}
	cachedConfigPath = path;
	cachedLegacyPath = legacyPath;
	cachedPrimaryStat = primaryStat;
	cachedLegacyStat = legacyStat;
	cachedHasExplicitToolDensity = hasExplicitToolDensity;
	cachedConfig = nextConfig;
	if (renderPassDepth > 0) {
		renderPassValidated = true;
	}
	return nextConfig;
}

/**
 * Wraps a synchronous TUI frame render pass so hundreds of `loadPiUiUserConfig()`
 * and `getPiUiConfigVersion()` calls within a single frame invoke `statSync` at most once.
 */
export function withPiUiConfigRenderPass<T>(fn: () => T): T {
	if (renderPassDepth === 0) {
		renderPassId += 1;
		renderPassValidated = false;
	}
	renderPassDepth += 1;
	try {
		return fn();
	} finally {
		renderPassDepth -= 1;
		if (renderPassDepth === 0) {
			renderPassValidated = false;
		}
	}
}

export function getPiUiRenderPassId(): number {
	return renderPassId;
}

export function getActivePiUiRenderPassId(): number {
	return renderPassDepth > 0 ? renderPassId : 0;
}

export function getPiUiConfigVersion(): number {
	if (renderPassDepth > 0 && renderPassValidated && cachedConfig) {
		return configVersion;
	}
	loadPiUiUserConfig();
	return configVersion;
}

function readLegacyToolDensity(legacyPath: string): ToolDensityPreset | undefined {
	if (!existsSync(legacyPath)) return undefined;
	try {
		const parsed: unknown = JSON.parse(readFileSync(legacyPath, "utf8"));
		if (!isJsonObject(parsed)) return undefined;
		return (
			parseLegacyToolDensityPreset(parsed.toolDensity) ??
			parseLegacyToolDensityPreset(parsed.density) ??
			parseLegacyToolDensityPreset(parsed.style)
		);
	} catch {
		return undefined;
	}
}

export function loadPiUiUserConfig(): PiUiUserConfig {
	if (renderPassDepth > 0 && renderPassValidated && cachedConfig) {
		return cachedConfig;
	}
	const path = getPiUiConfigPath();

	const legacyPath = getLegacyToolDisplayConfigPath();
	const primaryStat = readStatSnapshot(path);
	const nowNs = BigInt(Date.now()) * 1_000_000n;

	if (
		cachedConfig &&
		cachedConfigPath === path &&
		cachedLegacyPath === legacyPath &&
		isStatFreshAndUnchanged(cachedPrimaryStat, primaryStat, nowNs)
	) {
		const legacyUnchanged =
			cachedHasExplicitToolDensity ||
			isStatFreshAndUnchanged(cachedLegacyStat, readStatSnapshot(legacyPath), nowNs);
		if (legacyUnchanged) {
			if (renderPassDepth > 0) {
				renderPassValidated = true;
			}
			return cachedConfig;
		}
	}

	let rawObject: Record<string, unknown> | undefined;
	let parsedValidJson = false;

	if (primaryStat.exists) {
		try {
			const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
			if (isJsonObject(parsed)) {
				rawObject = parsed;
				parsedValidJson = true;
			}
		} catch {
			const fallback = {
				...DEFAULT_PI_UI_USER_CONFIG,
				slotOwners: {},
				contextWindowOverrides: {},
			};
			return commitCachedConfig(path, legacyPath, primaryStat, MISSING_STAT, false, fallback);
		}
	}

	/* One-time transparent migration from tool-display.json while pi-ui.json has no toolDensity yet */
	const hasExplicitToolDensity =
		parsedValidJson && rawObject !== undefined && "toolDensity" in rawObject;
	const legacyStat = hasExplicitToolDensity ? MISSING_STAT : readStatSnapshot(legacyPath);
	if (!hasExplicitToolDensity && legacyStat.exists) {
		const migratedDensity = readLegacyToolDensity(legacyPath);
		if (migratedDensity) {
			try {
				return updatePiUiUserConfig({ toolDensity: migratedDensity });
			} catch {
				const migrated = parsePiUiUserConfig({ ...(rawObject ?? {}), toolDensity: migratedDensity });
				return commitCachedConfig(path, legacyPath, primaryStat, legacyStat, false, migrated);
			}
		}
	}

	const resolved = parsePiUiUserConfig(rawObject);
	return commitCachedConfig(
		path,
		legacyPath,
		primaryStat,
		legacyStat,
		hasExplicitToolDensity,
		resolved,
	);
}

function readExplicitPiUiConfigObject(): Record<string, unknown> | undefined {
	try {
		const raw: unknown = JSON.parse(readFileSync(getPiUiConfigPath(), "utf8"));
		return isJsonObject(raw) ? raw : undefined;
	} catch {
		return undefined;
	}
}

export function loadExplicitToolDensity(): ToolDensityPreset | undefined {
	const raw = readExplicitPiUiConfigObject();
	return raw ? parseChoice(raw.toolDensity, TOOL_DENSITY_PRESETS) : undefined;
}

export function loadExplicitPromptSuggestions(): boolean | undefined {
	const raw = readExplicitPiUiConfigObject();
	return raw && typeof raw.promptSuggestions === "boolean" ? raw.promptSuggestions : undefined;
}

/**
 * Atomically updates fields in `pi-ui.json`, preserving dotfile symlinks, file permissions,
 * and sibling keys for the upcoming `Settings Modal`.
 */
export function updatePiUiUserConfig(patch: Partial<PiUiUserConfig>): PiUiUserConfig {
	const targetPath = resolveConfigWritePath(getPiUiConfigPath());

	let existing: Record<string, unknown> = {};
	let mode = 0o600;
	try {
		const rawText = readFileSync(targetPath, "utf8");
		mode = statSync(targetPath).mode & 0o777;
		const parsed: unknown = JSON.parse(rawText);
		if (isJsonObject(parsed)) {
			existing = parsed;
		}
	} catch (error) {
		if (
			error instanceof SyntaxError ||
			(error as NodeJS.ErrnoException).code === "ENOENT"
		) {
			/* Corrupt or missing file is safely recreated with a valid object */
		} else {
			throw error;
		}
	}

	const nextPatch: Record<string, unknown> = {};
	assignDefined(nextPatch, "toolDensity", parseChoice(patch.toolDensity, TOOL_DENSITY_PRESETS));
	assignBooleanPatch(nextPatch, "responseMetrics", patch.responseMetrics);
	assignDefined(nextPatch, "timestamps", parseChoice(patch.timestamps, TIMESTAMP_DISPLAY_MODES));
	assignBooleanPatch(nextPatch, "outlineTimestamps", patch.outlineTimestamps);
	assignBooleanPatch(nextPatch, "copyOnSelect", patch.copyOnSelect);
	assignBooleanPatch(nextPatch, "showShortcutsBar", patch.showShortcutsBar);
	assignDefined(
		nextPatch,
		"midTurnEnter",
		parseChoice(patch.midTurnEnter, MID_TURN_ENTER_BEHAVIORS),
	);
	assignBooleanPatch(nextPatch, "promptSuggestions", patch.promptSuggestions);
	assignBooleanPatch(nextPatch, "aiWorkingStatus", patch.aiWorkingStatus);
	assignDefined(
		nextPatch,
		"subagentAutoDetachSec",
		parseSubagentAutoDetachSec(patch.subagentAutoDetachSec),
	);
	if (patch.slotOwners !== undefined) {
		nextPatch.slotOwners = parseSlotOwners(patch.slotOwners);
	}
	if (patch.contextWindowOverrides !== undefined) {
		nextPatch.contextWindowOverrides = parseContextWindowOverrides(patch.contextWindowOverrides);
	}

	const payload: Record<string, unknown> = {
		...existing,
		...nextPatch,
	};

	writeConfigJsonAtomically(targetPath, payload, mode);

	const configPath = getPiUiConfigPath();
	const legacyPath = getLegacyToolDisplayConfigPath();
	const nextConfig = parsePiUiUserConfig(payload);
	renderPassValidated = false;
	return commitCachedConfig(
		configPath,
		legacyPath,
		readStatSnapshot(configPath),
		MISSING_STAT,
		"toolDensity" in payload,
		nextConfig,
	);
}

/**
 * Reads the `hideThinkingBlock` flag from the host's native `settings.json` to initialize the thinking phase.
 */
export function readHostHideThinkingBlock(): boolean {
	try {
		const raw: unknown = JSON.parse(readFileSync(join(getAgentDir(), "settings.json"), "utf8"));
		return isJsonObject(raw) && raw.hideThinkingBlock === true;
	} catch {
		return false;
	}
}

export function resolveConfigWritePath(filePath: string): string {
	const seen = new Set<string>();
	let path = resolve(filePath);
	while (!seen.has(path)) {
		seen.add(path);
		try {
			const target = readlinkSync(path);
			path = resolve(realpathSync(dirname(path)), target);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "EINVAL" || code === "ENOENT") return path;
			throw error;
		}
	}
	throw new Error(`Symlink cycle in configuration path: ${path}`);
}

export function writeConfigJsonAtomically(
	targetPath: string,
	data: Record<string, unknown>,
	mode: number,
): void {
	const parent = dirname(targetPath);
	mkdirSync(parent, { recursive: true });
	const temporary = join(parent, `.${basename(targetPath)}-${randomUUID()}.tmp`);
	try {
		writeFileSync(temporary, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600, flag: "wx" });
		chmodSync(temporary, mode);
		renameSync(temporary, targetPath);
	} finally {
		rmSync(temporary, { force: true });
	}
}

function isShiftTabBinding(value: unknown): boolean {
	if (typeof value === "string") {
		return value.trim().toLowerCase() === "shift+tab";
	}
	if (Array.isArray(value) && value.length === 1 && typeof value[0] === "string") {
		return value[0].trim().toLowerCase() === "shift+tab";
	}
	return false;
}

/**
 * Syncs `"app.thinking.cycle": "alt+t"` in the Pi host `keybindings.json`
 * when the binding is not yet customized or still points to `"shift+tab"`,
 * so `Shift+Tab` switches only `Session Mode` without double-triggering thinking.
 */
export function syncThinkingCycleKeybinding(agentDir = getAgentDir()): boolean {
	const targetPath = resolveConfigWritePath(join(agentDir, "keybindings.json"));

	let existing: Record<string, unknown> = {};
	let mode = 0o600;
	if (existsSync(targetPath)) {
		try {
			const rawText = readFileSync(targetPath, "utf8");
			mode = statSync(targetPath).mode & 0o777;
			const parsed: unknown = JSON.parse(rawText);
			if (isJsonObject(parsed)) {
				existing = parsed;
			} else {
				return false;
			}
		} catch {
			/* Do not overwrite a malformed user keybindings.json */
			return false;
		}
	}

	const hasCanonical = Object.hasOwn(existing, "app.thinking.cycle");
	const hasLegacy = Object.hasOwn(existing, "cycleThinkingLevel");
	const shouldSync =
		(!hasCanonical && !hasLegacy) ||
		(hasCanonical && isShiftTabBinding(existing["app.thinking.cycle"])) ||
		(!hasCanonical && hasLegacy && isShiftTabBinding(existing.cycleThinkingLevel));

	if (!shouldSync) {
		return false;
	}

	const payload: Record<string, unknown> = { ...existing };
	if (!hasCanonical && hasLegacy) {
		delete payload.cycleThinkingLevel;
	}
	payload["app.thinking.cycle"] = "alt+t";

	writeConfigJsonAtomically(targetPath, payload, mode);
	return true;
}

