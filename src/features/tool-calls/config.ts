import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";
import { getGlobalSlot, peekGlobalSlot } from "../../shared/global-slot.ts";
import {
	loadExplicitToolDensity,
	loadPiUiUserConfig,
	resolveConfigWritePath,
	writeConfigJsonAtomically,
} from "../../shared/pi-ui-config.ts";
import {
	DISPLAY_MODES,
	DISPLAY_STYLES,
	SUPPORTED_TOOLS,
	SUPPORTED_TOOL_SET,
	TOOL_DENSITIES,
	type CompactToolName,
	type CompactToolsConfig,
	type DisplayMode,
	type DisplayStyle,
	type ToolDensity,
} from "./types.ts";

const CONFIG_FILE = "compact-tools.json";
const LEGACY_TRUST_KEY = Symbol.for("pi-compact-tools.trust");
const LEGACY_SESSION_OVERRIDE_KEY = Symbol.for("conarti.pi-ui.tool-style-override.v1");
const LEGACY_LIVE_DENSITY_LISTENER_KEY = Symbol.for("conarti.pi-ui.live-density-listener.v1");
const TRUST_SLOT_KEY = Symbol.for("conarti.pi-ui.tool-trust.v2");
const SESSION_OVERRIDE_SLOT_KEY = Symbol.for("conarti.pi-ui.tool-style-override.v2");
const LIVE_DENSITY_LISTENER_SLOT_KEY = Symbol.for("conarti.pi-ui.live-density-listener.v2");
const LEGACY_GROUPED_STYLES = new Set<unknown>([
	"claude",
	"codex",
	"classic-rows",
	"exploration-tail",
]);

export type ConfigScope = "global" | "project";
export type LiveDensityListener = (preset: ToolDensity) => void;

export interface SessionStyleOverride {
	readonly style: DisplayStyle;
	readonly density?: ToolDensity;
}

export const DEFAULT_CONFIG: CompactToolsConfig = {
	mode: "normal",
	style: "density",
	density: "balanced",
	tools: [...SUPPORTED_TOOLS],
	auto_compact: {
		read: true,
		write: true,
		edit: false,
		bash: true,
		powershell: true,
		grep: true,
		find: true,
		ls: true,
	},
	custom_tools: {
		enabled: true,
		auto_compact: true,
		exclude: [],
	},
	previewLines: 8,
	thinking: false,
	working: false,
};

function realDirectory(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
}

interface MigratedSlot<T> {
	value?: T;
}

function getMigratedSlot<T>(
	slotKey: symbol,
	legacyKey: symbol,
	parseLegacy: (raw: unknown) => T | undefined,
): MigratedSlot<T> {
	return getGlobalSlot<MigratedSlot<T>>(slotKey, () => ({
		value: parseLegacy(peekGlobalSlot<unknown>(legacyKey)),
	}));
}

function parseLegacyTrustEntry(raw: unknown): { cwd: string; trusted: boolean } | undefined {
	if (!isObject(raw) || typeof raw.cwd !== "string" || typeof raw.trusted !== "boolean") {
		return undefined;
	}
	return { cwd: realDirectory(raw.cwd), trusted: raw.trusted };
}

function parseLegacyLiveDensityListener(raw: unknown): LiveDensityListener | undefined {
	return typeof raw === "function" ? (raw as LiveDensityListener) : undefined;
}

function parseLegacySessionOverride(raw: unknown): SessionStyleOverride | undefined {
	if (!isObject(raw)) return undefined;
	if (LEGACY_GROUPED_STYLES.has(raw.style)) {
		return { style: "density", density: "grouped" };
	}
	if (raw.style === "off") {
		return { style: "off" };
	}
	if (typeof raw.style === "string" && (TOOL_DENSITIES as readonly string[]).includes(raw.style)) {
		return { style: "density", density: raw.style as ToolDensity };
	}
	if (raw.style === "density") {
		if (typeof raw.density === "string" && (TOOL_DENSITIES as readonly string[]).includes(raw.density)) {
			return { style: "density", density: raw.density as ToolDensity };
		}
		return { style: "density" };
	}
	return undefined;
}

export function rememberDirectoryTrust(cwd: string, trusted: boolean): void {
	getMigratedSlot(TRUST_SLOT_KEY, LEGACY_TRUST_KEY, parseLegacyTrustEntry).value = {
		cwd: realDirectory(cwd),
		trusted,
	};
}

export function wasDirectoryTrusted(cwd: string): boolean {
	const last = getMigratedSlot(TRUST_SLOT_KEY, LEGACY_TRUST_KEY, parseLegacyTrustEntry).value;
	return last?.cwd === realDirectory(cwd) && last.trusted;
}

export function setLiveToolDensityListener(listener: LiveDensityListener | undefined): void {
	getMigratedSlot(
		LIVE_DENSITY_LISTENER_SLOT_KEY,
		LEGACY_LIVE_DENSITY_LISTENER_KEY,
		parseLegacyLiveDensityListener,
	).value = listener;
}

export function notifyLiveToolDensityChange(preset: ToolDensity): void {
	getMigratedSlot(
		LIVE_DENSITY_LISTENER_SLOT_KEY,
		LEGACY_LIVE_DENSITY_LISTENER_KEY,
		parseLegacyLiveDensityListener,
	).value?.(preset);
}

export function getSessionStyleOverride(): SessionStyleOverride | undefined {
	return getMigratedSlot(
		SESSION_OVERRIDE_SLOT_KEY,
		LEGACY_SESSION_OVERRIDE_KEY,
		parseLegacySessionOverride,
	).value;
}

export function setSessionStyleOverride(override: SessionStyleOverride | undefined): void {
	getMigratedSlot(
		SESSION_OVERRIDE_SLOT_KEY,
		LEGACY_SESSION_OVERRIDE_KEY,
		parseLegacySessionOverride,
	).value = override;
}

export function isToolDensityValue(value: DisplayStyle): value is ToolDensity {
	return (TOOL_DENSITIES as readonly string[]).includes(value);
}

function warn(path: string, message: string): void {
	console.warn(`[compact-tools] ${path}: ${message}`);
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isIntegerInRange(value: unknown, min: number, max: number): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

function parseChoice<T extends string>(
	value: unknown,
	choices: readonly T[],
	name: string,
	path: string,
): T | undefined {
	if (typeof value === "string" && (choices as readonly string[]).includes(value)) {
		return value as T;
	}
	warn(path, `${name} must be ${choices.map((item) => JSON.stringify(item)).join(", ")}; using previous value`);
	return undefined;
}

function parseBoolean(value: unknown, fallback: boolean, name: string, path: string): boolean {
	if (value === undefined) return fallback;
	if (typeof value === "boolean") return value;
	warn(path, `${name} must be true or false; using previous value`);
	return fallback;
}

function parseTools(value: unknown, path: string): CompactToolName[] | undefined {
	if (!Array.isArray(value)) {
		warn(path, "tools must be an array; using previous value");
		return undefined;
	}
	const tools: CompactToolName[] = [];
	const invalid: unknown[] = [];
	for (const item of value) {
		if (typeof item === "string" && SUPPORTED_TOOL_SET.has(item)) tools.push(item as CompactToolName);
		else invalid.push(item);
	}
	if (invalid.length > 0) warn(path, `ignoring unsupported tools: ${invalid.map(String).join(", ")}`);
	return [...new Set(tools)];
}

function parseAutoCompact(
	base: CompactToolsConfig["auto_compact"],
	value: unknown,
	path: string,
): CompactToolsConfig["auto_compact"] {
	if (value === undefined) return base;
	if (!isObject(value)) {
		warn(path, "auto_compact must be an object; using previous values");
		return base;
	}
	const result = { ...base };
	for (const [name, enabled] of Object.entries(value)) {
		if (typeof enabled !== "boolean") {
			warn(path, `auto_compact.${name} must be true or false; using previous value`);
		} else {
			result[name] = enabled;
		}
	}
	return result;
}

function parseCustomTools(
	base: CompactToolsConfig["custom_tools"],
	value: unknown,
	path: string,
): CompactToolsConfig["custom_tools"] {
	if (value === undefined) return base;
	if (typeof value === "boolean") return { ...base, enabled: value };
	if (!isObject(value)) {
		warn(path, "custom_tools must be true, false, or an object; using previous values");
		return base;
	}
	const result = { ...base };
	for (const key of ["enabled", "auto_compact"] as const) {
		if (value[key] === undefined) continue;
		if (typeof value[key] === "boolean") result[key] = value[key];
		else warn(path, `custom_tools.${key} must be true or false; using previous value`);
	}
	if (value.exclude !== undefined) {
		if (Array.isArray(value.exclude) && value.exclude.every((name) => typeof name === "string")) {
			result.exclude = [...new Set(value.exclude as string[])];
		} else {
			warn(path, "custom_tools.exclude must be an array of tool names; using previous values");
		}
	}
	return result;
}

function resolveStyleAndDensity(
	base: Pick<CompactToolsConfig, "style" | "density">,
	value: Record<string, unknown>,
	path: string,
): { style: DisplayStyle; density: ToolDensity } {
	if (LEGACY_GROUPED_STYLES.has(value.style)) {
		return { style: "density", density: "grouped" };
	}
	const rawStyle =
		value.style === undefined
			? undefined
			: parseChoice<DisplayStyle>(value.style, DISPLAY_STYLES, "style", path);
	const rawDensity =
		value.density === undefined
			? undefined
			: parseChoice<ToolDensity>(value.density, TOOL_DENSITIES, "density", path);

	let style: DisplayStyle = base.style;
	let density: ToolDensity = base.density;
	if (rawStyle !== undefined) {
		if (isToolDensityValue(rawStyle)) {
			style = "density";
			density = rawStyle;
		} else {
			style = rawStyle;
		}
	}
	if (rawDensity !== undefined) {
		density = rawDensity;
		if (rawStyle === undefined) style = "density";
	}
	return { style, density };
}

function parsePreviewLines(base: number, raw: unknown, path: string): number {
	if (raw === undefined) return base;
	if (isIntegerInRange(raw, 1, 100)) return raw;
	warn(path, "previewLines must be 1–100; using previous value");
	return base;
}

export function mergeConfig(
	base: CompactToolsConfig,
	value: unknown,
	path: string,
): CompactToolsConfig {
	if (value === undefined) return base;
	if (!isObject(value)) {
		warn(path, "expected a JSON object; using previous values");
		return base;
	}
	const mode =
		value.mode === undefined
			? base.mode
			: (parseChoice<DisplayMode>(value.mode, DISPLAY_MODES, "mode", path) ?? base.mode);
	const { style, density } = resolveStyleAndDensity(base, value, path);
	const tools = value.tools === undefined ? base.tools : (parseTools(value.tools, path) ?? base.tools);
	const auto_compact = parseAutoCompact(base.auto_compact, value.auto_compact, path);
	const custom_tools = parseCustomTools(base.custom_tools, value.custom_tools, path);
	const previewLines = parsePreviewLines(base.previewLines, value.previewLines, path);
	const thinking = parseBoolean(value.thinking, base.thinking, "thinking", path);
	const working = parseBoolean(value.working, base.working, "working", path);
	return { mode, style, density, tools, auto_compact, custom_tools, previewLines, thinking, working };
}

function readJson(path: string): unknown {
	if (!existsSync(path)) return undefined;
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch (error) {
		warn(path, error instanceof Error ? error.message : String(error));
		return undefined;
	}
}

export function configPath(cwd: string, scope: ConfigScope): string {
	return scope === "global"
		? join(getAgentDir(), CONFIG_FILE)
		: join(cwd, CONFIG_DIR_NAME, CONFIG_FILE);
}

export function configFileExists(path: string): boolean {
	return existsSync(path);
}

export function fileDefinesStyleOrDensity(path: string): boolean {
	try {
		const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
		return isObject(parsed) && ("style" in parsed || "density" in parsed);
	} catch {
		return false;
	}
}

export function saveStyle(path: string, style: DisplayStyle): void {
	const writePath = resolveConfigWritePath(path);
	let data: Record<string, unknown> = {};
	let mode = 0o600;
	try {
		const parsed: unknown = JSON.parse(readFileSync(writePath, "utf8"));
		if (!isObject(parsed)) throw new Error("expected a JSON object");
		data = parsed;
		mode = statSync(writePath).mode & 0o777;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	const payload: Record<string, unknown> = isToolDensityValue(style)
		? { ...data, style, density: style }
		: style === "density"
			? { ...data, style: "density", density: "balanced" }
			: { ...data, style };
	writeConfigJsonAtomically(writePath, payload, mode);
}

export function loadConfig(cwd?: string, projectTrusted = false): CompactToolsConfig {
	const piUiDensity = loadPiUiUserConfig().toolDensity;
	const baseConfig: CompactToolsConfig = { ...DEFAULT_CONFIG, density: piUiDensity };
	const globalPath = join(getAgentDir(), CONFIG_FILE);
	const legacyGlobal = mergeConfig(baseConfig, readJson(globalPath), globalPath);
	const explicitDensity = loadExplicitToolDensity();
	const globalConfig: CompactToolsConfig =
		explicitDensity && legacyGlobal.style !== "off"
			? { ...legacyGlobal, style: "density", density: explicitDensity }
			: legacyGlobal;
	if (!cwd || !projectTrusted) return globalConfig;
	const projectPath = join(cwd, CONFIG_DIR_NAME, CONFIG_FILE);
	return mergeConfig(globalConfig, readJson(projectPath), projectPath);
}

export function loadEffectiveConfig(cwd?: string, projectTrusted = false): CompactToolsConfig {
	const base = loadConfig(cwd, projectTrusted);
	const override = getSessionStyleOverride();
	if (!override) return base;
	if (isToolDensityValue(override.style)) {
		return { ...base, style: "density", density: override.style };
	}
	return {
		...base,
		style: override.style,
		...(override.density ? { density: override.density } : {}),
	};
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
	return a.length === b.length && a.every((item, idx) => item === b[idx]);
}

function sameAutoCompact(
	a: CompactToolsConfig["auto_compact"],
	b: CompactToolsConfig["auto_compact"],
): boolean {
	const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
	for (const key of keys) {
		if (a[key] !== b[key]) return false;
	}
	return true;
}

/**
 * Определяет, можно ли применить новую конфигурацию на лету без перезагрузки реестра инструментов.
 */
export function canSwitchConfigLive(next: CompactToolsConfig, current: CompactToolsConfig): boolean {
	return (
		next.mode === current.mode &&
		next.previewLines === current.previewLines &&
		sameStringArray(next.tools, current.tools) &&
		sameAutoCompact(next.auto_compact, current.auto_compact) &&
		next.custom_tools.enabled === current.custom_tools.enabled &&
		next.custom_tools.auto_compact === current.custom_tools.auto_compact &&
		sameStringArray(next.custom_tools.exclude, current.custom_tools.exclude)
	);
}
