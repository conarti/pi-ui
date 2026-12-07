import {
	AssistantMessageComponent,
	ToolExecutionComponent,
	type AgentToolResult,
	type ExtensionContext,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import {
	Container,
	Spacer,
	Text,
	stripTerminalSequences,
	truncateToWidth,
	type Component,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { preserveViewportAnchor } from "../../shared/fullscreen-layout.ts";
import { computeOuterCanvasMargin } from "../../shared/host-margins.ts";
import { getActiveHostRuntime, type HostRuntimeHandle } from "../../shared/host-runtime.ts";
import {
	findChatContainer,
	getContainerChildLines,
	isHostComponentKind,
} from "../../shared/host-tui-tree.ts";
import { withPiUiConfigRenderPass } from "../../shared/pi-ui-config.ts";
import { hookMethod } from "../../shared/runtime-hooks.ts";
import { classifyIntermediateMetricsNode } from "../context-inspector/index.ts";
import { isSilentModeActive } from "../silent-mode/index.ts";
import { classicFailure, lookHint } from "./classic-rows.ts";
import type { RowStatus } from "./core.ts";
import { densityPalette } from "./density.ts";
import { tailDisclosure } from "./exploration-tail.ts";
import {
	asRecordArgs,
	partitionTranscriptNodes,
	reconcileGroupExpansion,
	resolveToolBucket,
	summarizeClassicGroup,
	toggleGroupExpansion,
	translateCompactTreeMouse,
	type GroupBucket,
	type GroupCandidateNode,
	type GroupExpansionState,
	type GroupStyle,
} from "./group-core.ts";
import {
	drawClassicGroupHeader,
	drawDensityGroupHeader,
	drawTailGroupHeader,
	type GroupHeaderDrawContext,
	type GroupPaint,
} from "./group-headers.ts";
import {
	classifyExploration,
	exploreActions,
	getTextResult,
	hasImageContent,
	pathOf,
	type ExploreAction,
	type LookKind,
} from "./invocation.ts";
import { outputPadLines } from "./layout.ts";
import { chromePainter } from "./palette.ts";
import type { ToolRuntime } from "./runtime.ts";
import { classifyAgentSkillInvocation, createAgentSkillRowComponent } from "./skill-rows.ts";
import type { ToolDensity } from "./types.ts";

export { type GroupStyle };

export const EXPAND_HINT = "(click to expand)";

export interface ToolRowLike {
	toolName: string;
	toolCallId: string;
	args: unknown;
	result?: AgentToolResult<unknown> & { isError?: boolean; durationMs?: number };
	isPartial: boolean;
	expanded: boolean;
	outputPad?: number;
	render(width: number): string[];
	handleMouse?(event: unknown): unknown;
	invalidate(): void;
	setExpanded?(expanded: boolean): void;
}

export type CanRun = (row: ToolRowLike) => boolean;

const ALWAYS_RUNS: CanRun = () => true;
const PAINT_COLORS = [
	"toolTitle",
	"error",
	"success",
	"muted",
	"dim",
	"text",
	"borderMuted",
	"accent",
] as const;

export function memberStatus(row: ToolRowLike, canRun: CanRun = ALWAYS_RUNS): RowStatus {
	if (!row.result || row.isPartial) return canRun(row) ? "running" : "pending";
	return row.result.isError ? "error" : "success";
}

function rowArgsFingerprint(row: ToolRowLike): string {
	const a = asRecordArgs(row.args);
	const cmd = typeof a.command === "string" ? a.command : "";
	const pat = typeof a.pattern === "string" ? a.pattern : "";
	return `${pathOf(a)}\0${cmd}\0${pat}`;
}

const kindsCache = new WeakMap<
	object,
	{ args: unknown; fingerprint: string; kind: LookKind | undefined }
>();

function kindOf(row: ToolRowLike): LookKind | undefined {
	const fingerprint = rowArgsFingerprint(row);
	const cached = kindsCache.get(row);
	if (cached && cached.args === row.args && cached.fingerprint === fingerprint) return cached.kind;
	const kind = classifyExploration(row.toolName, asRecordArgs(row.args));
	kindsCache.set(row, { args: row.args, fingerprint, kind });
	return kind;
}

const explorationsCache = new WeakMap<object, { args: unknown; actions: ExploreAction[] | undefined }>();

function exploreOf(row: ToolRowLike): ExploreAction[] | undefined {
	const cached = explorationsCache.get(row);
	if (cached && cached.args === row.args) return cached.actions;
	const actions = exploreActions(row.toolName, asRecordArgs(row.args));
	explorationsCache.set(row, { args: row.args, actions });
	return actions;
}

function lastRunning(rows: readonly ToolRowLike[], canRun: CanRun): ToolRowLike | undefined {
	for (let index = rows.length - 1; index >= 0; index--) {
		if (memberStatus(rows[index]!, canRun) === "running") return rows[index];
	}
	return undefined;
}

export function summarizeGroup(
	rows: readonly ToolRowLike[],
	bold: (text: string) => string = (text) => text,
	canRun: CanRun = ALWAYS_RUNS,
): string {
	return summarizeClassicGroup(
		rows,
		bold,
		(row) => memberStatus(row, canRun) === "running",
		(row) => kindOf(row as ToolRowLike),
	);
}

export function groupHint(rows: readonly ToolRowLike[], canRun: CanRun = ALWAYS_RUNS): string | undefined {
	const running = lastRunning(rows, canRun);
	if (!running) return undefined;
	return lookHint(running.toolName, asRecordArgs(running.args)) || undefined;
}

export function groupFailures(rows: readonly ToolRowLike[]): string[] {
	return rows
		.filter((row) => memberStatus(row) === "error")
		.map((row) => classicFailure(row.toolName, getTextResult(row.result!)).headline);
}

interface HeaderCache {
	paint: string;
	width: number;
	outerWidth: number;
	pad: number | undefined;
	expanded: boolean;
	hostExpanded: boolean;
	rows: readonly ToolRowLike[];
	args: unknown[];
	fingerprints: string[];
	results: unknown[];
	lines: string[];
	paddedLines: string[];
}

interface CachedGroupInstance {
	readonly component: Component;
	readonly style: GroupStyle;
	readonly bucket: GroupBucket;
	readonly expanded: boolean;
	readonly tui: { requestRender(): void };
	readonly rows: readonly ToolRowLike[];
	readonly members: readonly unknown[];
}

interface GroupSlot {
	expansion: GroupExpansionState;
	header?: HeaderCache;
	cachedGroup?: CachedGroupInstance;
}

function sameRefList(a: readonly unknown[], b: readonly unknown[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i += 1) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

function headerStill(
	cache: HeaderCache,
	rows: readonly ToolRowLike[],
	paint: string,
	width: number,
	expanded: boolean,
): boolean {
	if (
		cache.paint !== paint ||
		cache.width !== width ||
		cache.expanded !== expanded ||
		cache.hostExpanded !== rows[0]?.expanded ||
		cache.rows.length !== rows.length
	) {
		return false;
	}
	return rows.every(
		(row, index) =>
			row === cache.rows[index] &&
			row.args === cache.args[index] &&
			rowArgsFingerprint(row) === cache.fingerprints[index] &&
			row.result === cache.results[index],
	);
}

function createCompactTreeMemberWrapper(comp: Component): Component {
	let strippedTopBlank = false;
	let guideWidth = 0;
	let removedMargins: number[] = [];
	let lastTreeWidth = -1;
	let lastSourceLines: readonly string[] | undefined;
	let lastHostTheme: Theme | undefined;
	let lastTreeLines: string[] = [];

	return {
		render: (w: number) => {
			const outer = computeOuterCanvasMargin(w);
			guideWidth = outer + 2;
			const rendered = comp.render(w);
			const hostTheme = getActiveHostRuntime()?.ctx.ui.theme as Theme | undefined;
			if (w === lastTreeWidth && rendered === lastSourceLines && hostTheme === lastHostTheme) {
				return lastTreeLines;
			}
			strippedTopBlank =
				rendered.length > 1 && stripTerminalSequences(rendered[0] ?? "").trim() === "";
			const body = strippedTopBlank ? rendered.slice(1) : rendered;
			const guideText = `${" ".repeat(outer)}│ `;
			const guide = hostTheme ? densityPalette(hostTheme).rail(guideText) : guideText;
			removedMargins = body.map((line) => Math.min(guideWidth, /^ */u.exec(line)![0].length));
			lastTreeWidth = w;
			lastSourceLines = rendered;
			lastHostTheme = hostTheme;
			lastTreeLines = body.map((line, row) =>
				truncateToWidth(`${guide}${line.slice(removedMargins[row])}`, Math.max(1, w - outer), "…"),
			);
			return lastTreeLines;
		},
		invalidate: () => {
			lastSourceLines = undefined;
			comp.invalidate();
		},
		handleMouse: (ev: TuiMouseEvent): TuiMouseEventResult | undefined => {
			if (typeof comp.handleMouse !== "function") return undefined;
			const translated = translateCompactTreeMouse(ev, {
				guideWidth,
				strippedTopBlank,
				removedMargins,
			});
			return comp.handleMouse(translated);
		},
	};
}

export interface ToolGroupComponentOptions {
	readonly rows: readonly ToolRowLike[];
	readonly members: readonly unknown[];
	readonly slot: GroupSlot;
	readonly draw: (rows: readonly ToolRowLike[], width: number, expanded: boolean) => string[];
	readonly onToggle: (expanded: boolean) => void;
	readonly footer?: (width: number) => string[];
	readonly compactTree?: boolean;
}

export class ToolGroupComponent extends Container {
	readonly rows: readonly ToolRowLike[];

	constructor(options: ToolGroupComponentOptions) {
		super();
		const { rows, members, slot, draw, onToggle, footer, compactTree = false } = options;
		this.rows = rows;
		slot.expansion = reconcileGroupExpansion(
			slot.expansion,
			rows.map((row) => row.expanded),
		);
		let lastHeaderLines: string[] = [];

		const toggleGroup = () => {
			preserveViewportAnchor();
			slot.expansion = toggleGroupExpansion(slot.expansion);
			onToggle(slot.expansion.expanded);
			return { handled: true };
		};

		const handleHeaderMouse = (event: { type?: string; button?: string; y?: number }) => {
			if (event.button !== "left") return undefined;
			if (
				event.y === 0 &&
				lastHeaderLines.length > 1 &&
				stripTerminalSequences(lastHeaderLines[0] ?? "").trim() === ""
			) {
				return undefined;
			}
			if (event.type === "press") return { handled: true, render: false };
			return event.type === "click" ? toggleGroup() : undefined;
		};

		const handleFooterMouse = (event: { type?: string; button?: string }) => {
			if (event.button !== "left") return undefined;
			if (event.type === "press") return { handled: true, render: false };
			return event.type === "click" ? toggleGroup() : undefined;
		};

		this.addChild({
			render: (width) => {
				lastHeaderLines = draw(this.rows, width, slot.expansion.expanded);
				return lastHeaderLines;
			},
			invalidate() {},
			handleMouse: handleHeaderMouse,
		} as Component);

		if (!slot.expansion.expanded) return;

		if (compactTree) {
			for (const member of members) {
				if (
					isHostComponentKind(member, ToolExecutionComponent) ||
					isHostComponentKind(member, AssistantMessageComponent)
				) {
					this.addChild(createCompactTreeMemberWrapper(member as Component));
				} else if (!isHostComponentKind(member, Spacer)) {
					this.addChild(member as Component);
				}
			}
		} else {
			for (const member of members) this.addChild(member as Component);
		}

		if (footer) {
			this.addChild({ render: footer, invalidate() {}, handleMouse: handleFooterMouse } as Component);
		}
	}
}

const imageResultCache = new WeakMap<object, boolean>();

function hasCachedImageContent(result: ToolRowLike["result"]): boolean {
	if (!result || typeof result !== "object") return false;
	const cached = imageResultCache.get(result);
	if (cached !== undefined) return cached;
	const computed = hasImageContent(result);
	imageResultCache.set(result, computed);
	return computed;
}

interface AssistantNodeLike {
	isStreaming?: boolean;
	thinkingVisibilityOverrides?: Map<number, boolean>;
	lastMessage?: { content?: Array<{ type: string; text?: string; thinking?: string }> };
}

function unexpandedTextlessAssistant(child: unknown): AssistantNodeLike | undefined {
	if (!isHostComponentKind(child, AssistantMessageComponent)) return undefined;
	const assistant = child as AssistantNodeLike;
	if (assistant.isStreaming) return undefined;
	if (assistant.thinkingVisibilityOverrides) {
		for (const hidden of assistant.thinkingVisibilityOverrides.values()) {
			if (hidden === false) return undefined;
		}
	}
	const content = assistant.lastMessage?.content ?? [];
	if (content.some((block) => block.type === "text" && block.text?.trim())) return undefined;
	return assistant;
}

function isThinkingOnlyAssistant(child: unknown): boolean {
	const assistant = unexpandedTextlessAssistant(child);
	if (!assistant) return false;
	const content = assistant.lastMessage?.content ?? [];
	return content.some((block) => block.type === "thinking" && block.thinking?.trim());
}

function classifyTranscriptChild(
	child: unknown,
	style: GroupStyle,
	density: ToolDensity,
	cwd: string,
): GroupCandidateNode<unknown, ToolRowLike> {
	if (isHostComponentKind(child, ToolExecutionComponent)) {
		const row = child as ToolRowLike;
		const agentSkill = classifyAgentSkillInvocation(row, cwd);
		const bucket = resolveToolBucket({
			toolName: row.toolName,
			hasImage: hasCachedImageContent(row.result),
			lookKind: kindOf(row),
			hasExploreActions: exploreOf(row) !== undefined,
			isAgentSkill: agentSkill !== undefined,
			isAgentSkillError: agentSkill?.isError,
			style,
			density,
		});
		if (bucket !== undefined) {
			return { kind: "tool", node: child, row, bucket };
		}
	}
	const metricsKind = classifyIntermediateMetricsNode(child);
	if (metricsKind !== undefined) {
		return { kind: "metrics", node: child, displayable: metricsKind === "displayable" };
	}
	if (
		unexpandedTextlessAssistant(child) !== undefined ||
		isHostComponentKind(child, Text) ||
		isHostComponentKind(child, Spacer)
	) {
		return {
			kind: "foldable",
			node: child,
			isThinkingOnly: isThinkingOnlyAssistant(child),
			isSpacer: isHostComponentKind(child, Spacer),
		};
	}
	return { kind: "other", node: child };
}

export function groupChildren(
	children: readonly unknown[],
	makeGroup: (rows: ToolRowLike[], members: unknown[], bucket: GroupBucket) => Component,
	style: GroupStyle = "classic-rows",
	density: ToolDensity = "balanced",
	cwd: string = process.cwd(),
): unknown[] {
	const candidates = children.map((child) => classifyTranscriptChild(child, style, density, cwd));
	const partitioned = partitionTranscriptNodes(candidates, { style, density });
	return partitioned.map((entry) =>
		entry.kind === "single"
			? entry.node
			: makeGroup([...entry.rows], [...entry.members], entry.bucket),
	);
}

function isGroupStyle(style: string): style is GroupStyle {
	return style === "density" || style === "classic-rows" || style === "exploration-tail";
}

export class ToolGroupController {
	private context: ExtensionContext | undefined;
	private readonly slots = new WeakMap<object, GroupSlot>();
	private paint: GroupPaint | undefined;
	private readonly canRun: CanRun = (row) => this.runtime.canRun(row.toolCallId);

	constructor(private readonly runtime: ToolRuntime) {}

	bind(ctx: ExtensionContext, host?: HostRuntimeHandle): void {
		this.dispose();
		this.context = ctx;
		const resolvedHost = host ?? getActiveHostRuntime();
		const chat =
			resolvedHost?.chatContainer ??
			(resolvedHost ? findChatContainer(resolvedHost.tui, resolvedHost.scroll) : undefined);
		if (!chat || !resolvedHost) return;

		hookMethod(chat, "render", "classic.groups", (self, args, original) =>
			withPiUiConfigRenderPass(() => {
				const style = this.runtime.config.style;
				if (!this.context || isSilentModeActive() || !isGroupStyle(style)) {
					return original.apply(self, args);
				}
				const children = self.children as unknown[];
				this.paint = this.resolvePaint();
				this.runtime.clearGroupedExplorations();
				self.children = groupChildren(
					children,
					(rows, members, bucket) => this.makeGroup(rows, members, resolvedHost.tui, bucket),
					style,
					this.runtime.config.density,
					this.context.cwd,
				);
				try {
					return original.apply(self, args);
				} finally {
					self.children = children;
					this.paint = undefined;
				}
			}),
		);

		hookMethod(chat, "handleMouse", "density.groups.mouse", (self, args, original) => {
			const style = this.runtime.config.style;
			const event = args[0] as { width?: number } | undefined;
			if (
				this.context &&
				!isSilentModeActive() &&
				isGroupStyle(style) &&
				typeof event?.width === "number" &&
				getContainerChildLines(self)?.width !== event.width
			) {
				self.render(event.width);
			}
			return original.apply(self, args);
		});
	}

	dispose(): void {
		this.context = undefined;
	}

	private createTailFooter(rows: readonly ToolRowLike[]): (width: number) => string[] {
		let lastWidth = -1;
		let lastTheme: Theme | undefined;
		let lastPad: number | undefined;
		let lastLines: string[] = [];
		return (width: number) => {
			const theme = this.paint?.theme ?? this.context?.ui.theme;
			const pad = rows[0]?.outputPad;
			if (!theme) return [];
			if (width === lastWidth && theme === lastTheme && pad === lastPad) return lastLines;
			const available = width + (pad === 0 ? 1 : 0);
			lastWidth = width;
			lastTheme = theme;
			lastPad = pad;
			lastLines = outputPadLines(
				[truncateToWidth(theme.fg("dim", tailDisclosure(available, true)), Math.max(1, available), "…")],
				width,
				pad,
			);
			return lastLines;
		};
	}

	private getOrReconcileSlot(rows: readonly ToolRowLike[]): GroupSlot {
		const key = rows[0]!;
		let slot = this.slots.get(key);
		if (!slot) {
			slot = { expansion: reconcileGroupExpansion(undefined, rows.map((row) => row.expanded)) };
			this.slots.set(key, slot);
		} else {
			slot.expansion = reconcileGroupExpansion(
				slot.expansion,
				rows.map((row) => row.expanded),
			);
		}
		return slot;
	}

	private makeGroup(
		rows: ToolRowLike[],
		members: unknown[],
		tui: { requestRender(): void },
		bucket: GroupBucket,
	): Component {
		const slot = this.getOrReconcileSlot(rows);
		const style = this.runtime.config.style as GroupStyle;
		const cached = slot.cachedGroup;
		if (
			cached &&
			cached.style === style &&
			cached.bucket === bucket &&
			cached.expanded === slot.expansion.expanded &&
			cached.tui === tui &&
			sameRefList(cached.rows, rows) &&
			sameRefList(cached.members, members)
		) {
			return cached.component;
		}

		if (bucket === "skill" || bucket === "skill-error") {
			const component = createAgentSkillRowComponent({
				rows,
				isErrorRow: bucket === "skill-error",
				getTheme: () => this.paint?.theme ?? this.context?.ui.theme,
				getCwd: () => this.context?.cwd ?? process.cwd(),
			});
			slot.cachedGroup = {
				component,
				style,
				bucket,
				expanded: slot.expansion.expanded,
				tui,
				rows,
				members,
			};
			return component;
		}

		if (style === "exploration-tail" && slot.expansion.expanded) {
			for (const row of rows) {
				this.runtime.markGroupedExplorationOpen(row.toolCallId);
				if (!row.expanded) row.setExpanded?.(true);
			}
		}

		const activeSlot = slot;
		const draw = (group: readonly ToolRowLike[], width: number, expanded: boolean) =>
			this.drawPaddedCached(group, width, expanded, activeSlot, members);

		const component =
			style !== "exploration-tail"
				? new ToolGroupComponent({
						rows,
						members,
						slot,
						draw,
						onToggle: () => tui.requestRender(),
						compactTree: style === "density",
					})
				: new ToolGroupComponent({
						rows,
						members,
						slot,
						draw,
						onToggle: (expanded) => {
							for (const row of rows) row.setExpanded?.(expanded);
							tui.requestRender();
						},
						footer: this.createTailFooter(rows),
					});

		slot.cachedGroup = {
			component,
			style,
			bucket,
			expanded: slot.expansion.expanded,
			tui,
			rows: [...rows],
			members: [...members],
		};
		return component;
	}

	private resolvePaint(): GroupPaint | undefined {
		const theme = this.context?.ui.theme;
		if (!theme) return undefined;
		const chrome = chromePainter(theme);
		const densityKey =
			this.runtime.config.style === "density"
				? `${this.runtime.config.density}:${densityPalette(theme).key}`
				: "";
		const key =
			this.runtime.config.style +
			densityKey +
			PAINT_COLORS.map((color) => theme.fg(color, "x")).join("") +
			theme.bold("x") +
			chrome("x");
		return { theme, chrome, key };
	}

	private drawPaddedCached(
		rows: readonly ToolRowLike[],
		outerWidth: number,
		expanded: boolean,
		slot: GroupSlot,
		members: readonly unknown[] = rows,
	): string[] {
		const paint = this.paint ?? this.resolvePaint();
		if (!paint) return [];
		const pad = rows[0]?.outputPad;
		const innerWidth = outerWidth + (pad === 0 ? 1 : 0);
		if (lastRunning(rows, this.canRun)) {
			return outputPadLines(this.draw(rows, innerWidth, expanded, paint, members), outerWidth, pad);
		}
		if (
			slot.header &&
			slot.header.outerWidth === outerWidth &&
			slot.header.pad === pad &&
			headerStill(slot.header, rows, paint.key, innerWidth, expanded)
		) {
			return slot.header.paddedLines;
		}
		const lines = this.draw(rows, innerWidth, expanded, paint, members);
		const paddedLines = outputPadLines(lines, outerWidth, pad);
		slot.header = {
			paint: paint.key,
			width: innerWidth,
			outerWidth,
			pad,
			expanded,
			hostExpanded: rows[0]!.expanded,
			rows: [...rows],
			args: rows.map((row) => row.args),
			fingerprints: rows.map(rowArgsFingerprint),
			results: rows.map((row) => row.result),
			lines,
			paddedLines,
		};
		return paddedLines;
	}

	private draw(
		rows: readonly ToolRowLike[],
		width: number,
		expanded: boolean,
		paint: GroupPaint,
		members: readonly unknown[] = rows,
	): string[] {
		const foldedThinkingCount =
			this.runtime.config.density === "compact"
				? members.filter((member) => isThinkingOnlyAssistant(member)).length
				: 0;
		const headerCtx: GroupHeaderDrawContext = {
			rows,
			width,
			expanded,
			paint,
			runtime: this.runtime,
			canRun: this.canRun,
			memberStatus,
			expandHint: EXPAND_HINT,
			summarizeClassic: (group) => summarizeGroup(group, (count) => paint.theme.bold(count), this.canRun),
			groupHint: (group) => groupHint(group, this.canRun),
			groupFailures,
			exploreOf,
			foldedThinkingCount,
		};
		if (this.runtime.config.style === "density") return drawDensityGroupHeader(headerCtx);
		if (this.runtime.config.style === "exploration-tail") return drawTailGroupHeader(headerCtx);
		return drawClassicGroupHeader(headerCtx);
	}
}
