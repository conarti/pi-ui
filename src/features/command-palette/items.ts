import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getActiveComposerEditor } from "../../shared/composer-port.ts";
import { t } from "../../shared/i18n.ts";
import { getActiveSkillCatalog } from "../../shared/skill-tokens.ts";
import {
	loadPiUiUserConfig,
	TIMESTAMP_DISPLAY_MODES,
	TOOL_DENSITY_PRESETS,
	updatePiUiUserConfig,
	type PiUiUserConfig,
} from "../../shared/pi-ui-config.ts";
import { getSessionWorkflow } from "../../shared/session-workflow.ts";
import {
	invokeSyncShortcutsBar as syncShortcutsBar,
	requestRender,
	runAppAction,
} from "../../shared/ui-action-bridge.ts";
import { showContextInspector } from "../context-inspector/index.ts";
import { getOutlineSettings, updateOutlineSettings } from "../outline-rail/index.ts";
import { setSessionMode, showPlanApproval } from "../plan-approval/index.ts";
import {
	isPromptSuggestionsEnabled,
	setPromptSuggestionsEnabled,
} from "../prompt-suggestion/index.ts";
import { showSlotArbitrationModal } from "../slot-arbitration/index.ts";
import { getStickyConfig, updateStickyConfig } from "../sticky-prompt/index.ts";
import { notifyLiveToolDensityChange } from "../tool-calls/index.ts";

export interface PaletteItem {
	id: string;
	group: string;
	icon: string;
	label: string;
	hint?: string;
	keywords: string;
	run: () => void | Promise<void>;
}

const SUBAGENT_AUTO_DETACH_PRESETS = [120, 60, 300, 0] as const;

const OWNED_PALETTE_COMMANDS = new Set([
	"palette",
	"context",
	"plan",
	"auto",
	"always-approve",
	"mode",
	"sticky",
	"outline",
	"quote",
	"quotes",
	"density",
	"suggestions",
	"shortcuts-bar",
	"slots",
]);

function formatSubagentAutoDetachValue(sec: number): string {
	return sec <= 0 ? t("palette.value.off") : `${sec}s`;
}

interface CycleConfigPresetOptions<K extends keyof PiUiUserConfig, V extends PiUiUserConfig[K]> {
	readonly ctx: ExtensionContext;
	readonly key: K;
	readonly presets: readonly V[];
	readonly settingLabel: string;
	readonly formatValue?: (value: V) => string;
	readonly onApplied?: (value: V) => void;
}

function cycleConfigPreset<K extends keyof PiUiUserConfig, V extends PiUiUserConfig[K]>(
	options: CycleConfigPresetOptions<K, V>,
): void {
	const cur = loadPiUiUserConfig()[options.key];
	const idx = options.presets.findIndex((preset) => preset === cur);
	const next = options.presets[(idx + 1) % options.presets.length]!;
	updatePiUiUserConfig({ [options.key]: next } as Partial<PiUiUserConfig>);
	options.onApplied?.(next);
	requestRender();
	const displayValue = options.formatValue ? options.formatValue(next) : String(next);
	options.ctx.ui.notify(
		t("config.updated", { setting: options.settingLabel, value: displayValue }),
		"info",
	);
}

function buildModeAndContextItems(pi: ExtensionAPI, ctx: ExtensionContext): PaletteItem[] {
	const wf = getSessionWorkflow();
	return [
		{
			id: "mode-plan",
			group: t("palette.group.mode"),
			icon: "◈",
			label: wf.mode === "plan" ? t("palette.item.planModeOff") : t("palette.item.planModeOn"),
			hint: "Shift+Tab",
			keywords: "plan mode always-approve planning",
			run: () => setSessionMode(pi, ctx, wf.mode === "plan" ? "always-approve" : "plan"),
		},
		{
			id: "plan-approval",
			group: t("palette.group.mode"),
			icon: "📋",
			label:
				wf.planLines.length > 0
					? t("palette.item.planApprovalWithLines", { count: wf.planLines.length })
					: t("palette.item.planApproval"),
			hint: "/plan",
			keywords: "plan approval review comments",
			run: () => showPlanApproval(pi, ctx),
		},
		{
			id: "mode-auto",
			group: t("palette.group.mode"),
			icon: "🛡",
			label: wf.mode === "auto" ? t("palette.item.autoModeOff") : t("palette.item.autoModeOn"),
			hint: "/auto",
			keywords: "auto mode confirm permission always-approve",
			run: () => setSessionMode(pi, ctx, wf.mode === "auto" ? "always-approve" : "auto"),
		},
		{
			id: "context",
			group: t("palette.group.context"),
			icon: "◐",
			label: t("palette.item.contextInspector"),
			hint: "/context",
			keywords: "context tokens usage cost inspector",
			run: () => showContextInspector(pi, ctx),
		},
		{
			id: "compact",
			group: t("palette.group.context"),
			icon: "⚡",
			label: t("palette.item.compact"),
			hint: "/compact",
			keywords: "compact compress context history",
			run: () => {
				if (!ctx.isIdle()) {
					ctx.ui.notify(t("palette.compactBusy"), "warning");
					return;
				}
				ctx.ui.notify(t("palette.compactStarted"), "info");
				ctx.compact({
					onComplete: () => ctx.ui.notify(t("palette.compactDone"), "info"),
					onError: (e) =>
						ctx.ui.notify(t("palette.compactError", { message: e.message }), "error"),
				});
			},
		},
	];
}

function buildInterfaceAndCoreSettingItems(
	ctx: ExtensionContext,
	userCfg: PiUiUserConfig,
): PaletteItem[] {
	const stickyCfg = getStickyConfig();
	const outlineCfg = getOutlineSettings();
	return [
		{
			id: "toggle-sticky",
			group: t("palette.group.ui"),
			icon: "📌",
			label: t("palette.item.stickyToggle", {
				action: stickyCfg.enabled ? t("palette.action.disable") : t("palette.action.enable"),
			}),
			hint: "/sticky",
			keywords: "sticky header prompt top",
			run: () => {
				const next = updateStickyConfig({ enabled: !getStickyConfig().enabled });
				requestRender();
				ctx.ui.notify(
					t("sticky.toggled", { state: next.enabled ? t("state.on") : t("state.off") }),
					"info",
				);
			},
		},
		{
			id: "toggle-outline",
			group: t("palette.group.ui"),
			icon: "☰",
			label: t("palette.item.outlineToggle", {
				action: outlineCfg.enabled ? t("palette.action.hide") : t("palette.action.show"),
			}),
			hint: "Ctrl+Alt+O",
			keywords: "outline rail navigation turns",
			run: () => {
				const next = updateOutlineSettings({ enabled: !getOutlineSettings().enabled });
				ctx.ui.notify(
					t("outline.toggled", {
						state: next.enabled ? t("state.shown") : t("state.hidden"),
					}),
					"info",
				);
			},
		},
		{
			id: "cycle-tool-density",
			group: t("palette.group.settings"),
			icon: "▤",
			label: t("palette.item.densityCycle", { current: userCfg.toolDensity }),
			hint: "/density",
			keywords: "tool density balanced compact grouped diff-focus detailed",
			run: () =>
				cycleConfigPreset({
					ctx,
					key: "toolDensity",
					presets: TOOL_DENSITY_PRESETS,
					settingLabel: "Tool Density",
					onApplied: notifyLiveToolDensityChange,
				}),
		},
		{
			id: "toggle-prompt-suggestions",
			group: t("palette.group.settings"),
			icon: "✦",
			label: t("palette.item.suggestionsToggle", {
				action: isPromptSuggestionsEnabled()
					? t("palette.action.disable")
					: t("palette.action.enable"),
			}),
			hint: "/suggestions",
			keywords: "prompt suggestions follow-up background tokens",
			run: () => {
				const next = setPromptSuggestionsEnabled(!isPromptSuggestionsEnabled());
				ctx.ui.notify(
					t("suggestions.toggled", { state: next ? t("state.on") : t("state.off") }),
					"info",
				);
			},
		},
		{
			id: "toggle-shortcuts-bar",
			group: t("palette.group.settings"),
			icon: "⌨",
			label: t("palette.item.shortcutsBarToggle", {
				action: userCfg.showShortcutsBar
					? t("palette.action.hide")
					: t("palette.action.show"),
			}),
			hint: "/shortcuts-bar",
			keywords: "shortcuts bar hints footer",
			run: () => {
				const next = !loadPiUiUserConfig().showShortcutsBar;
				updatePiUiUserConfig({ showShortcutsBar: next });
				syncShortcutsBar();
				requestRender();
				ctx.ui.notify(
					t("shortcutsBar.toggled", { state: next ? t("state.on") : t("state.off") }),
					"info",
				);
			},
		},
		{
			id: "slot-arbitration",
			group: t("palette.group.settings"),
			icon: "⇄",
			label: t("palette.item.slots"),
			hint: "/slots",
			keywords: "slots arbitration extensions owners footer header editor working command shortcut",
			run: () => showSlotArbitrationModal(ctx, undefined, "manage"),
		},
	];
}

function buildDisplaySettingItems(
	ctx: ExtensionContext,
	userCfg: PiUiUserConfig,
): PaletteItem[] {
	return [
		{
			id: "toggle-response-metrics",
			group: t("palette.group.settings"),
			icon: "⏱",
			label: t("palette.item.responseMetricsToggle", {
				action: userCfg.responseMetrics
					? t("palette.action.disable")
					: t("palette.action.enable"),
			}),
			keywords: "response metrics latency throughput duration",
			run: () => {
				const next = !loadPiUiUserConfig().responseMetrics;
				updatePiUiUserConfig({ responseMetrics: next });
				requestRender();
				ctx.ui.notify(
					t("config.updated", {
						setting: "Response Metrics",
						value: next ? t("state.on") : t("state.off"),
					}),
					"info",
				);
			},
		},
		{
			id: "toggle-copy-on-select",
			group: t("palette.group.settings"),
			icon: "⎘",
			label: t("palette.item.copyOnSelectToggle", {
				action: userCfg.copyOnSelect
					? t("palette.action.disable")
					: t("palette.action.enable"),
			}),
			keywords: "copy on select clipboard selection",
			run: () => {
				const next = !loadPiUiUserConfig().copyOnSelect;
				updatePiUiUserConfig({ copyOnSelect: next });
				requestRender();
				ctx.ui.notify(
					t("config.updated", {
						setting: "Copy on Select",
						value: next ? t("state.on") : t("state.off"),
					}),
					"info",
				);
			},
		},
		{
			id: "cycle-timestamps",
			group: t("palette.group.settings"),
			icon: "🕒",
			label: t("palette.item.timestampsCycle", { current: userCfg.timestamps }),
			keywords: "timestamps datetime time off",
			run: () =>
				cycleConfigPreset({
					ctx,
					key: "timestamps",
					presets: TIMESTAMP_DISPLAY_MODES,
					settingLabel: "Timestamps",
				}),
		},
		{
			id: "toggle-outline-timestamps",
			group: t("palette.group.settings"),
			icon: "🕒",
			label: t("palette.item.outlineTimestampsToggle", {
				action: userCfg.outlineTimestamps
					? t("palette.action.disable")
					: t("palette.action.enable"),
			}),
			hint: "/outline timestamps",
			keywords: "outline rail timestamps date time prompts menu",
			run: () => {
				const next = !loadPiUiUserConfig().outlineTimestamps;
				updatePiUiUserConfig({ outlineTimestamps: next });
				requestRender();
				ctx.ui.notify(
					t("config.updated", {
						setting: "Outline Timestamps",
						value: next ? t("state.on") : t("state.off"),
					}),
					"info",
				);
			},
		},
	];
}

function buildExecutionSettingItems(
	ctx: ExtensionContext,
	userCfg: PiUiUserConfig,
): PaletteItem[] {
	return [
		{
			id: "toggle-mid-turn-enter",
			group: t("palette.group.settings"),
			icon: "↵",
			label: t("palette.item.midTurnEnterCycle", { current: userCfg.midTurnEnter }),
			keywords: "mid turn enter queue steer composer",
			run: () => {
				const next = loadPiUiUserConfig().midTurnEnter === "queue" ? "steer" : "queue";
				updatePiUiUserConfig({ midTurnEnter: next });
				requestRender();
				ctx.ui.notify(t("config.updated", { setting: "Mid-turn Enter", value: next }), "info");
			},
		},
		{
			id: "toggle-ai-working-status",
			group: t("palette.group.settings"),
			icon: "✧",
			label: t("palette.item.aiWorkingStatusToggle", {
				action: userCfg.aiWorkingStatus
					? t("palette.action.disable")
					: t("palette.action.enable"),
			}),
			keywords: "ai working status background llm",
			run: () => {
				const next = !loadPiUiUserConfig().aiWorkingStatus;
				updatePiUiUserConfig({ aiWorkingStatus: next });
				requestRender();
				ctx.ui.notify(
					t("config.updated", {
						setting: "AI Working Status",
						value: next ? t("state.on") : t("state.off"),
					}),
					"info",
				);
			},
		},
		{
			id: "cycle-subagent-auto-detach",
			group: t("palette.group.settings"),
			icon: "⏲",
			label: t("palette.item.subagentAutoDetachCycle", {
				current: formatSubagentAutoDetachValue(userCfg.subagentAutoDetachSec),
			}),
			keywords: "subagent auto detach background timeout deadline 120s 60s 300s off",
			run: () =>
				cycleConfigPreset({
					ctx,
					key: "subagentAutoDetachSec",
					presets: SUBAGENT_AUTO_DETACH_PRESETS,
					settingLabel: "Subagent Auto-detach",
					formatValue: formatSubagentAutoDetachValue,
				}),
		},
	];
}

function buildModelAndViewItems(pi: ExtensionAPI, ctx: ExtensionContext): PaletteItem[] {
	return [
		{
			id: "model-select",
			group: t("palette.group.model"),
			icon: "✦",
			label: t("palette.item.modelSelect", {
				model: ctx.model?.name || ctx.model?.id || "current",
			}),
			hint: "Ctrl+L",
			keywords: "model select provider",
			run: () => {
				runAppAction("app.model.select");
			},
		},
		{
			id: "thinking-cycle",
			group: t("palette.group.model"),
			icon: "⚡",
			label: t("palette.item.thinkingCycle", { level: pi.getThinkingLevel() }),
			hint: "Alt+T",
			keywords: "thinking reasoning effort level",
			run: () => {
				runAppAction("app.thinking.cycle");
			},
		},
		{
			id: "thinking-toggle",
			group: t("palette.group.view"),
			icon: "💭",
			label: t("palette.item.thinkingToggle"),
			hint: "Ctrl+T",
			keywords: "thinking toggle hide show",
			run: () => {
				runAppAction("app.thinking.toggle");
			},
		},
		{
			id: "tools-toggle",
			group: t("palette.group.view"),
			icon: "🔧",
			label: t("palette.item.toolsToggle"),
			hint: "Ctrl+O",
			keywords: "tools expand collapse output",
			run: () => {
				runAppAction("app.tools.expand");
			},
		},
	];
}

function buildThemeAndSessionItems(ctx: ExtensionContext): PaletteItem[] {
	const applyTheme = (id: string, name: string): void => {
		ctx.ui.setTheme(id);
		ctx.ui.notify(t("palette.themeApplied", { name }), "info");
	};
	return [
		{
			id: "theme-one-blue",
			group: t("palette.group.theme"),
			icon: "🎨",
			label: t("palette.item.themeOneBluePro"),
			keywords: "theme blue one dark slate",
			run: () => applyTheme("one-blue-pro", "One Blue Pro"),
		},
		{
			id: "theme-nordic-ocean",
			group: t("palette.group.theme"),
			icon: "🌊",
			label: t("palette.item.themeNordicOcean"),
			keywords: "theme nordic ocean arctic blue",
			run: () => applyTheme("nordic-ocean", "Nordic Ocean"),
		},
		{
			id: "theme-midnight-cobalt",
			group: t("palette.group.theme"),
			icon: "🌌",
			label: t("palette.item.themeMidnightCobalt"),
			keywords: "theme midnight cobalt electric blue",
			run: () => applyTheme("midnight-cobalt", "Midnight Cobalt"),
		},
		{
			id: "theme-one-blue-light",
			group: t("palette.group.theme"),
			icon: "☀",
			label: t("palette.item.themeOneBlueLight"),
			keywords: "theme light blue bright",
			run: () => applyTheme("one-blue-light", "One Blue Light"),
		},
		{
			id: "session-new",
			group: t("palette.group.session"),
			icon: "＋",
			label: t("palette.item.sessionNew"),
			hint: "Ctrl+N",
			keywords: "new clear session",
			run: () => {
				runAppAction("app.session.new");
			},
		},
		{
			id: "session-resume",
			group: t("palette.group.session"),
			icon: "↺",
			label: t("palette.item.sessionResume"),
			hint: "Ctrl+R",
			keywords: "resume history sessions",
			run: () => {
				runAppAction("app.session.resume");
			},
		},
		{
			id: "session-tree",
			group: t("palette.group.session"),
			icon: "⎇",
			label: t("palette.item.sessionTree"),
			hint: "Ctrl+Alt+T",
			keywords: "tree branches session",
			run: () => {
				runAppAction("app.session.tree");
			},
		},
		{
			id: "session-fork",
			group: t("palette.group.session"),
			icon: "⑂",
			label: t("palette.item.sessionFork"),
			hint: "Ctrl+Alt+F",
			keywords: "fork branch session",
			run: () => {
				runAppAction("app.session.fork");
			},
		},
	];
}

function insertSkillFromCommandPalette(skillName: string, ctx: ExtensionContext): void {
	const editor = getActiveComposerEditor();
	const colliding = getActiveSkillCatalog().collidingCommandNames.has(skillName);
	if (!editor) {
		ctx.ui.setEditorText(`${colliding ? `/skill:${skillName}` : `/${skillName}`} `);
		return;
	}
	const cursor = editor.getCursor();
	const currentLine = editor.getLines()[cursor.line] ?? "";
	const beforeCaret = currentLine.slice(0, cursor.col);
	const atPositionZero = cursor.line === 0 && beforeCaret.trim().length === 0;
	const logicalToken = atPositionZero && colliding ? `/skill:${skillName}` : `/${skillName}`;
	editor.insertChipTokenWithAutoSpaces(logicalToken);
}

function buildExternalCommandItems(pi: ExtensionAPI, ctx: ExtensionContext): PaletteItem[] {
	const out: PaletteItem[] = [];
	for (const cmd of pi.getCommands()) {
		if (OWNED_PALETTE_COMMANDS.has(cmd.name)) continue;
		if (cmd.source === "skill") {
			const skillName = cmd.name.startsWith("skill:") ? cmd.name.slice(6) : cmd.name;
			out.push({
				id: `cmd:${cmd.name}`,
				group: t("palette.group.skill"),
				icon: "⚡",
				label: `/${skillName}${cmd.description ? ` — ${cmd.description}` : ""}`,
				keywords: `${skillName} ${cmd.name} ${cmd.description ?? ""}`,
				run: () => {
					insertSkillFromCommandPalette(skillName, ctx);
				},
			});
			continue;
		}
		out.push({
			id: `cmd:${cmd.name}`,
			group: t("palette.group.command"),
			icon: "›",
			label: `/${cmd.name}${cmd.description ? ` — ${cmd.description}` : ""}`,
			keywords: `${cmd.name} ${cmd.description ?? ""}`,
			run: () => {
				ctx.ui.setEditorText(`/${cmd.name} `);
			},
		});
	}
	return out;
}

/**
 * Builds the localized Command Palette item list for the active TUI session.
 */
export function buildCommandPaletteItems(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
): PaletteItem[] {
	const userCfg = loadPiUiUserConfig();
	return [
		...buildModeAndContextItems(pi, ctx),
		...buildInterfaceAndCoreSettingItems(ctx, userCfg),
		...buildDisplaySettingItems(ctx, userCfg),
		...buildExecutionSettingItems(ctx, userCfg),
		...buildModelAndViewItems(pi, ctx),
		...buildThemeAndSessionItems(ctx),
		...buildExternalCommandItems(pi, ctx),
	];
}
