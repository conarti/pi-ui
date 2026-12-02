import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { t } from "../../shared/i18n.ts";
import {
	getPiUiConfigPath,
	TOOL_DENSITY_PRESETS,
	updatePiUiUserConfig,
	type ToolDensityPreset,
} from "../../shared/pi-ui-config.ts";
import {
	configFileExists,
	configPath,
	fileDefinesStyleOrDensity,
	isToolDensityValue,
	loadConfig,
	notifyLiveToolDensityChange,
	saveStyle,
	setLiveToolDensityListener,
	setSessionStyleOverride,
	type ConfigScope,
} from "./config.ts";
import {
	TOOL_DENSITIES,
	type CompactToolsConfig,
	type DisplayStyle,
	type ToolDensity,
} from "./types.ts";

export {
	configPath,
	notifyLiveToolDensityChange,
	saveStyle,
	setLiveToolDensityListener,
	setSessionStyleOverride,
};

const SCOPES: readonly ConfigScope[] = ["global", "project"];
const DENSITY_HELP = t("density.help");
const COMPACT_HELP = t("density.compatHelp");

const DENSITY_CHOICES: Readonly<Record<ToolDensity, string>> = {
	balanced: t("density.choice.balanced"),
	compact: t("density.choice.compact"),
	grouped: t("density.choice.grouped"),
	"diff-focus": t("density.choice.diff-focus"),
	detailed: t("density.choice.detailed"),
};

type SelectableStyle = ToolDensity | "off";
const STYLE_CHOICES: Readonly<Record<SelectableStyle, string>> = {
	balanced: DENSITY_CHOICES.balanced,
	compact: DENSITY_CHOICES.compact,
	grouped: DENSITY_CHOICES.grouped,
	"diff-focus": DENSITY_CHOICES["diff-focus"],
	detailed: DENSITY_CHOICES.detailed,
	off: t("density.choice.off"),
};

function projectSetsStyle(cwd: string, trusted: boolean): boolean {
	return trusted && fileDefinesStyleOrDensity(configPath(cwd, "project"));
}

function globalSetsStyle(cwd: string): boolean {
	return fileDefinesStyleOrDensity(configPath(cwd, "global"));
}

function describePath(path: string): string {
	return t(configFileExists(path) ? "density.fileExists" : "density.fileMissing", { path });
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function formatStatus(config: CompactToolsConfig, ctx: ExtensionContext): string {
	const activePreset = config.style === "density" ? config.density : config.style;
	return [
		t("density.status.main", {
			density: config.density,
			active: activePreset,
			mode: config.mode,
			lines: config.previewLines,
		}),
		t("density.status.thinking", {
			thinking: String(config.thinking),
			working: String(config.working),
		}),
		t("density.status.global", { path: describePath(getPiUiConfigPath()) }),
		t(ctx.isProjectTrusted() ? "density.status.projectTrusted" : "density.status.projectUntrusted", {
			path: describePath(configPath(ctx.cwd, "project")),
		}),
		t("density.status.hint"),
	].join("\n");
}

export type ApplyStyle = (cwd: string, trusted: boolean, ctx: ExtensionContext) => boolean;

interface SelectionRequest {
	readonly selection: DisplayStyle;
	readonly explicitScope?: ConfigScope;
	readonly ctx: ExtensionCommandContext;
	readonly applyStyle?: ApplyStyle;
	readonly commandName: "density" | "compact-tools";
}

function persistScopedSelection(
	selection: DisplayStyle,
	targetScope: ConfigScope,
	ctx: ExtensionCommandContext,
): { ok: boolean; path: string } {
	const unified = targetScope === "global" && isToolDensityValue(selection);
	const path = unified ? getPiUiConfigPath() : configPath(ctx.cwd, targetScope);
	try {
		if (unified) updatePiUiUserConfig({ toolDensity: selection });
		else saveStyle(path, selection);
		return { ok: true, path };
	} catch (error) {
		ctx.ui.notify(t("density.saveFailed", { path, error: errorMessage(error) }), "error");
		return { ok: false, path };
	}
}

function finalizeScopedSwitch(
	req: SelectionRequest,
	targetScope: ConfigScope,
	trusted: boolean,
): Promise<void> | void {
	const { selection, ctx, applyStyle, commandName } = req;
	setSessionStyleOverride(undefined);
	const effectiveConfig = loadConfig(ctx.cwd, trusted);
	const effectiveLabel =
		effectiveConfig.style === "density" ? effectiveConfig.density : effectiveConfig.style;
	const requestedLabel = selection === "density" ? "balanced" : selection;
	const where = t(targetScope === "project" ? "density.scope.project" : "density.scope.global");

	if (targetScope === "global" && effectiveLabel !== requestedLabel) {
		ctx.ui.notify(
			t("density.savedOverridden", {
				preset: requestedLabel,
				effective: effectiveLabel,
				command: commandName,
			}),
			"warning",
		);
		return;
	}
	if (applyStyle && applyStyle(ctx.cwd, trusted, ctx)) {
		ctx.ui.notify(t("density.switchedAndSaved", { preset: requestedLabel, where }), "info");
		return;
	}
	if (!ctx.isIdle()) {
		ctx.ui.notify(t("density.savedPending", { preset: requestedLabel, where }), "warning");
		return;
	}
	if (typeof ctx.reload !== "function") {
		ctx.ui.notify(t("density.savedReload", { preset: requestedLabel, where }), "info");
		return;
	}
	const ui = ctx.ui;
	return Promise.resolve(ctx.reload()).catch((error) => {
		ui.notify(t("density.reloadFailed", { error: errorMessage(error) }), "error");
	});
}

function applySessionOnlySelection(req: SelectionRequest, trusted: boolean): void {
	const { selection, ctx, applyStyle, commandName } = req;
	if (isToolDensityValue(selection)) {
		if (commandName === "density") updatePiUiUserConfig({ toolDensity: selection });
		setSessionStyleOverride({ style: "density", density: selection });
	} else if (selection === "density") {
		setSessionStyleOverride({ style: "density", density: "balanced" });
	} else {
		setSessionStyleOverride({ style: selection });
	}
	const label = selection === "density" ? "balanced" : selection;
	if (applyStyle && applyStyle(ctx.cwd, trusted, ctx)) {
		ctx.ui.notify(t("density.switched", { preset: label }), "info");
	}
}

function applySelection(req: SelectionRequest): Promise<void> | void {
	const { selection, explicitScope, ctx, applyStyle } = req;
	const trusted = ctx.isProjectTrusted();
	if (explicitScope === "project" && !trusted) {
		ctx.ui.notify(t("density.projectUntrusted"), "warning");
		return;
	}
	if (!applyStyle && !ctx.isIdle()) {
		ctx.ui.notify(t("density.busy"), "warning");
		return;
	}

	const targetScope: ConfigScope | undefined =
		explicitScope ??
		(projectSetsStyle(ctx.cwd, trusted)
			? "project"
			: globalSetsStyle(ctx.cwd)
				? "global"
				: undefined);

	if (targetScope) {
		if (!persistScopedSelection(selection, targetScope, ctx).ok) return;
		return finalizeScopedSwitch(req, targetScope, trusted);
	}
	applySessionOnlySelection(req, trusted);
}

function buildCompletions(
	prefix: string,
	choices: readonly string[],
): Array<{ value: string; label: string }> | null {
	const typed = prefix.trimStart().toLowerCase();
	const parts = typed.split(/\s+/);
	const scoped = parts.length === 2 && choices.includes(parts[0]!);
	const values = scoped
		? SCOPES.map((scope) => `${parts[0]} ${scope}`)
		: [...choices, "status", "help"];
	const items = values
		.filter((value) => value.startsWith(typed) && value !== typed.trimEnd())
		.map((value) => ({ value, label: value }));
	return items.length ? items : null;
}

async function promptScopeSelection(ctx: ExtensionCommandContext): Promise<ConfigScope | undefined> {
	const projectDecides = projectSetsStyle(ctx.cwd, ctx.isProjectTrusted());
	const project = t("density.scope.projectChoice");
	const global = t(
		projectDecides ? "density.scope.globalOverriddenChoice" : "density.scope.globalChoice",
	);
	const scopes = projectDecides ? [project, global] : ctx.isProjectTrusted() ? [global, project] : [global];
	const selectedScope = await ctx.ui.select(t("density.selectScope"), scopes);
	if (!selectedScope) return undefined;
	return selectedScope === project ? "project" : "global";
}

interface MetaSubcommandCheck {
	readonly parts: readonly string[];
	readonly allowedChoices: readonly string[];
	readonly helpText: string;
	readonly getConfig: () => CompactToolsConfig;
	readonly ctx: ExtensionCommandContext;
}

function handleCommandMetaOrInvalid(check: MetaSubcommandCheck): boolean {
	const { parts, allowedChoices, helpText, getConfig, ctx } = check;
	if (parts.length === 1 && parts[0] === "help") {
		ctx.ui.notify(helpText, "info");
		return true;
	}
	if (parts.length === 1 && parts[0] === "status") {
		ctx.ui.notify(formatStatus(getConfig(), ctx), "info");
		return true;
	}
	if (
		parts.length > 2 ||
		(parts.length > 0 && !allowedChoices.includes(parts[0]!)) ||
		(parts[1] !== undefined && !SCOPES.includes(parts[1] as ConfigScope))
	) {
		ctx.ui.notify(helpText, "warning");
		return true;
	}
	return false;
}

export function registerDensityCommand(
	pi: ExtensionAPI,
	getConfig: () => CompactToolsConfig,
	applyStyle?: ApplyStyle,
): void {
	pi.registerCommand("density", {
		description: t("density.command"),
		getArgumentCompletions: (prefix) => buildCompletions(prefix, TOOL_DENSITY_PRESETS),
		handler: async (args, ctx) => {
			const parts = args.trim() ? args.trim().toLowerCase().split(/\s+/) : [];
			if (
				handleCommandMetaOrInvalid({
					parts,
					allowedChoices: TOOL_DENSITY_PRESETS,
					helpText: DENSITY_HELP,
					getConfig,
					ctx,
				})
			) {
				return;
			}

			let preset: ToolDensityPreset | undefined = TOOL_DENSITY_PRESETS.find((p) => p === parts[0]);
			const explicitScope = parts[1] as ConfigScope | undefined;
			if (!preset) {
				if (ctx.mode !== "tui") {
					ctx.ui.notify(DENSITY_HELP, "info");
					return;
				}
				const selected = await ctx.ui.select(
					t("density.select", { preset: getConfig().density }),
					Object.values(DENSITY_CHOICES),
				);
				preset = TOOL_DENSITIES.find((value) => DENSITY_CHOICES[value] === selected);
				if (!preset) return;
			}

			await applySelection({
				selection: preset,
				explicitScope,
				ctx,
				applyStyle,
				commandName: "density",
			});
		},
	});
}

async function promptCompactStyleAndScope(
	ctx: ExtensionCommandContext,
	current: CompactToolsConfig,
	selectableStyles: readonly SelectableStyle[],
): Promise<{ style: SelectableStyle; explicitScope: ConfigScope } | undefined> {
	if (ctx.mode !== "tui") {
		ctx.ui.notify(COMPACT_HELP, "info");
		return undefined;
	}
	const activeLabel = current.style === "density" ? current.density : current.style;
	const selected = await ctx.ui.select(
		t("density.selectStyle", { preset: activeLabel }),
		Object.values(STYLE_CHOICES),
	);
	const style = selectableStyles.find((value) => STYLE_CHOICES[value] === selected);
	if (!style) return undefined;
	const explicitScope = await promptScopeSelection(ctx);
	return explicitScope ? { style, explicitScope } : undefined;
}

export function registerCompactToolsCommand(
	pi: ExtensionAPI,
	getConfig: () => CompactToolsConfig,
	applyStyle?: ApplyStyle,
): void {
	const selectableStyles = Object.keys(STYLE_CHOICES) as SelectableStyle[];
	pi.registerCommand("compact-tools", {
		description: t("density.compatCommand"),
		getArgumentCompletions: (prefix) => buildCompletions(prefix, selectableStyles),
		handler: async (args, ctx) => {
			const rawParts = args.trim() ? args.trim().toLowerCase().split(/\s+/) : [];
			const normalizedFirst =
				rawParts[0] === "diff_focus" || rawParts[0] === "difffocus" ? "diff-focus" : rawParts[0];
			const parts = normalizedFirst !== undefined ? [normalizedFirst, ...rawParts.slice(1)] : [];

			if (
				handleCommandMetaOrInvalid({
					parts,
					allowedChoices: selectableStyles,
					helpText: COMPACT_HELP,
					getConfig,
					ctx,
				})
			) {
				return;
			}

			let style = parts[0] as SelectableStyle | undefined;
			let explicitScope = parts[1] as ConfigScope | undefined;
			if (!style) {
				const prompted = await promptCompactStyleAndScope(ctx, getConfig(), selectableStyles);
				if (!prompted) return;
				style = prompted.style;
				explicitScope = prompted.explicitScope;
			}

			await applySelection({
				selection: style,
				explicitScope,
				ctx,
				applyStyle,
				commandName: "compact-tools",
			});
		},
	});
}
