import { homedir } from "node:os";
import { relative } from "node:path";
import {
	SkillInvocationMessageComponent,
	UserMessageComponent,
	type ExtensionContext,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import { Container, stripTerminalSequences, type Component } from "@earendil-works/pi-tui";
import { getThemeSurfacePalette, mixRgb, themeBgRgb, themeFgRgb } from "./ansi.ts";
import type { FullscreenShellContext } from "./fullscreen-layout.ts";
import { t } from "./i18n.ts";
import {
	getPiUiConfigVersion,
	getPiUiRenderPassId,
	loadPiUiUserConfig,
	type TimestampDisplayMode,
} from "./pi-ui-config.ts";

export type StickyDisplayMode = "auto" | "always";

export interface ParsedSkillInvocation {
	readonly id: string;
	readonly name: string;
	readonly location?: string;
	readonly shortLocation?: string;
	readonly body: string;
	readonly lineCount: number;
}

export interface ExtractedSkillPrompt {
	readonly skills: readonly ParsedSkillInvocation[];
	readonly userText: string;
	readonly cleanCopyText: string;
	readonly previewText: string;
}

export interface ExtractSkillOptions {
	readonly cwd?: string;
}

export interface TurnPromptReconstructOptions {
	readonly timestamp?: number | string;
	readonly messageId?: string;
	readonly entries?: readonly unknown[];
	readonly cwd?: string;
}

export type TurnPromptReconstructor = (
	rawPrompt: string,
	options?: TurnPromptReconstructOptions,
) => string;

export interface TurnProjectionOptions {
	readonly reconstructPrompt?: TurnPromptReconstructor;
	readonly cwd?: string;
	readonly timestampMode?: TimestampDisplayMode;
	readonly now?: Date;
}

export interface BranchTurn {
	readonly id: string;
	readonly ordinal: number;
	readonly title: string;
	readonly prompt: string;
	readonly reconstructedPrompt: string;
	readonly skills: readonly ParsedSkillInvocation[];
	readonly previewText: string;
	readonly timestamp?: number | string;
	readonly formattedTime: string;
}

export interface IndexedTurn extends BranchTurn {
	readonly index: number;
	readonly start: number;
	readonly end: number;
	readonly height: number;
	readonly component?: UserMessageComponent | SkillInvocationMessageComponent;
	readonly mounted: boolean;
}

export interface MountedUserMetric {
	readonly component: UserMessageComponent | SkillInvocationMessageComponent;
	readonly start: number;
	readonly end: number;
	readonly height: number;
}

export interface JumpToTurnOptions {
	direction?: "prev" | "next" | "jump";
	viewportWidth?: number;
}

export interface TranscriptTurnIndexOptions {
	shell: FullscreenShellContext;
	getBranch: ExtensionContext["sessionManager"]["getBranch"];
	getTranscriptWidth?: (viewportWidth?: number) => number;
	reconstructPrompt?: TurnPromptReconstructor;
	getReconstructVersion?: () => number;
	cwd?: string;
}

export interface FormatTurnTimeOptions {
	readonly mode?: TimestampDisplayMode;
	readonly now?: Date;
}

const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;
const LEADING_SKILL_TAG_RE = /^\s*<skill\s+([^>]+)>([\s\S]*?)<\/skill>/i;
const ATTR_RE = /\b(name|location)="([^"]*)"/gi;
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
const EXISTING_IMAGE_TOKEN_RE = /\[(?:Image #(\d+):[^\]]+|🖼 Image #(\d+))\]/gu;

function isObjectRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function readOptionalTimestamp(value: unknown): number | string | undefined {
	return typeof value === "number" || typeof value === "string" ? value : undefined;
}

export function formatTranscriptTimestamp(
	timestamp: number | string | undefined,
	mode: TimestampDisplayMode,
	now: Date = new Date(),
): string {
	if (mode === "off" || timestamp === undefined) return "";
	const date = new Date(timestamp);
	if (Number.isNaN(date.getTime())) return "";
	const hours = String(date.getHours()).padStart(2, "0");
	const minutes = String(date.getMinutes()).padStart(2, "0");
	const time = `${hours}:${minutes}`;
	if (mode === "time") return time;
	const year = date.getFullYear();
	const month = SHORT_MONTHS[date.getMonth()];
	return `${date.getDate()} ${month}${year === now.getFullYear() ? "" : ` ${year}`}, ${time}`;
}

export function shortenSkillPath(filePath: string | undefined, cwd = process.cwd()): string | undefined {
	if (!filePath) return undefined;
	const trimmed = filePath.trim();
	if (!trimmed) return undefined;
	try {
		const rel = relative(cwd, trimmed).replaceAll("\\", "/");
		if (rel && !rel.startsWith("..") && !rel.startsWith("/")) {
			return rel;
		}
	} catch {
		/* Игнорируем пути на разных корнях файловой системы */
	}
	const home = homedir();
	if (home && trimmed.startsWith(home)) {
		return `~${trimmed.slice(home.length)}`;
	}
	return trimmed;
}

function cleanSkillBody(rawBody: string): string {
	return rawBody
		.replace(/^\s*References are relative to [^\n]+\n+/i, "")
		.trim();
}

export function serializeSkillBlockTag(skillBlock: {
	readonly name?: string;
	readonly location?: string;
	readonly content?: string;
}): string {
	const name = String(skillBlock.name ?? "").trim();
	const location = String(skillBlock.location ?? "").trim();
	const content = String(skillBlock.content ?? "");
	const locAttr = location ? ` location="${location}"` : "";
	return `<skill name="${name}"${locAttr}>\n${content}\n</skill>`;
}

function parseSkillTagAttributes(attrText: string): { readonly name: string; readonly location: string } {
	let rawName = "";
	let rawLoc = "";
	ATTR_RE.lastIndex = 0;
	let match: RegExpExecArray | null;
	while ((match = ATTR_RE.exec(attrText)) !== null) {
		const key = match[1]?.toLowerCase();
		if (key === "name") rawName = match[2] ?? "";
		else if (key === "location") rawLoc = match[2] ?? "";
	}
	return { name: rawName.trim(), location: rawLoc.trim() };
}

export function extractSkillInvocations(
	rawText: string,
	options?: ExtractSkillOptions,
): ExtractedSkillPrompt {
	if (!rawText.includes("<skill")) {
		const trimmed = rawText.trim();
		return { skills: [], userText: rawText, cleanCopyText: trimmed, previewText: trimmed };
	}

	const cwd = options?.cwd ?? process.cwd();
	const skills: ParsedSkillInvocation[] = [];
	let remaining = rawText;

	for (let tag = LEADING_SKILL_TAG_RE.exec(remaining); tag; tag = LEADING_SKILL_TAG_RE.exec(remaining)) {
		const [full, attrText = "", rawBody = ""] = tag;
		const attrs = parseSkillTagAttributes(attrText);
		if (!attrs.name) break;

		const body = cleanSkillBody(rawBody);
		const lines = body ? body.split(/\r?\n/) : [];
		skills.push({
			id: `skill:${skills.length}:${attrs.name}`,
			name: attrs.name,
			location: attrs.location || undefined,
			shortLocation: shortenSkillPath(attrs.location, cwd),
			body,
			lineCount: lines.length,
		});
		remaining = remaining.slice(full.length);
	}

	if (skills.length === 0) {
		const trimmed = rawText.trim();
		return { skills: [], userText: rawText, cleanCopyText: trimmed, previewText: trimmed };
	}

	const userText = remaining.trim();
	const slashTokens = skills.map((s) => `/skill:${s.name}`).join(" ");
	const shortTokens = skills.map((s) => `/${s.name}`).join(" ");
	const cleanCopyText = userText ? `${slashTokens} ${userText}` : slashTokens;
	const previewText = userText ? `${shortTokens} · ${userText}` : shortTokens;

	return { skills, userText, cleanCopyText, previewText };
}

export function renderStyledSkillChip(
	skillName: string,
	theme: Theme,
	options?: { active?: boolean },
): { styled: string; plainLabel: string } {
	const palette = getThemeSurfacePalette(theme);
	const light = palette.isLight;
	const plainLabel = `/${skillName}`;
	const bg = options?.active
		? mixRgb(palette.userCardBg, palette.accent, light ? 0.24 : 0.3)
		: mixRgb(palette.userCardBg, palette.accent, light ? 0.14 : 0.2);
	const fg = light
		? mixRgb([15, 23, 42], palette.accent, 0.72)
		: mixRgb([224, 236, 252], palette.accentBright, 0.45);

	return {
		plainLabel,
		styled: themeBgRgb(theme, bg, themeFgRgb(theme, fg, ` ${plainLabel} `)),
	};
}

export function sanitizeTurnText(text: string): string {
	return stripTerminalSequences(text.replace(/\r\n?/g, "\n")).replace(CONTROL_CHARS_RE, "");
}

export function summarizeTurnTitle(prompt: string, ordinal: number): string {
	const preview = extractSkillInvocations(prompt).previewText;
	const oneLine = preview.replace(/\s+/g, " ").trim();
	return oneLine || t("turn.fallbackTitle", { ordinal });
}

export function formatTurnTime(
	timestamp: number | string | undefined,
	options?: FormatTurnTimeOptions,
): string {
	if (timestamp === undefined) return "";
	return formatTranscriptTimestamp(timestamp, options?.mode ?? loadPiUiUserConfig().timestamps, options?.now);
}

function appendMissingImagePills(joinedText: string, imageBlockCount: number): string {
	let existingImageMarkers = 0;
	let maxImageNumber = 0;
	for (const m of joinedText.matchAll(EXISTING_IMAGE_TOKEN_RE)) {
		existingImageMarkers += 1;
		const parsed = Number.parseInt(m[1] ?? m[2] ?? "0", 10);
		if (parsed > maxImageNumber) maxImageNumber = parsed;
	}
	const remainingImages = imageBlockCount - existingImageMarkers;
	if (remainingImages <= 0) return joinedText;

	const pills = Array.from(
		{ length: remainingImages },
		(_, idx) => `[🖼 Image #${maxImageNumber + idx + 1}]`,
	).join(" ");
	const trimmedText = joinedText.trim();
	return trimmedText ? `${trimmedText} ${pills}` : pills;
}

function extractPromptVisibleText(content: unknown): string {
	if (typeof content === "string") return sanitizeTurnText(content);
	if (!Array.isArray(content)) return "";
	const textParts: string[] = [];
	let imageBlockCount = 0;
	for (const block of content) {
		if (!isObjectRecord(block)) continue;
		if (block.type === "text" && typeof block.text === "string") {
			textParts.push(sanitizeTurnText(block.text));
		} else if (block.type === "image") {
			imageBlockCount += 1;
		}
	}
	const joinedText = textParts.join("\n\n");
	return imageBlockCount === 0 ? joinedText : appendMissingImagePills(joinedText, imageBlockCount);
}

function projectTurnFields(
	turn: {
		readonly id: string;
		readonly ordinal: number;
		readonly prompt: string;
		readonly timestamp: number | string | undefined;
	},
	entries: readonly unknown[],
	options: TurnProjectionOptions,
): BranchTurn {
	const { id, ordinal, prompt, timestamp } = turn;
	const skillExtraction = extractSkillInvocations(prompt, { cwd: options.cwd });
	const rawReconstructed = options.reconstructPrompt
		? options.reconstructPrompt(prompt, { timestamp, messageId: id, entries, cwd: options.cwd })
		: prompt;
	const reconstructedPrompt = rawReconstructed || prompt;
	const previewText = extractSkillInvocations(reconstructedPrompt, { cwd: options.cwd }).previewText;
	return {
		id,
		ordinal,
		title: summarizeTurnTitle(previewText || prompt, ordinal),
		prompt,
		reconstructedPrompt,
		skills: skillExtraction.skills,
		previewText,
		timestamp,
		formattedTime: formatTurnTime(timestamp, { mode: options.timestampMode, now: options.now }),
	};
}

function appendBranchTurns(
	turns: BranchTurn[],
	entries: readonly unknown[],
	allEntries: readonly unknown[],
	options: TurnProjectionOptions,
): BranchTurn[] {
	for (const entry of entries) {
		if (!isObjectRecord(entry) || entry.type !== "message") continue;
		const message = entry.message;
		if (!isObjectRecord(message) || message.role !== "user") continue;
		const prompt = extractPromptVisibleText(message.content).trim();
		if (!prompt) continue;
		const ordinal = turns.length + 1;
		const id = String(entry.id ?? ordinal);
		const timestamp = readOptionalTimestamp(message.timestamp) ?? readOptionalTimestamp(entry.timestamp);
		turns.push(projectTurnFields({ id, ordinal, prompt, timestamp }, allEntries, options));
	}
	return turns;
}

/**
 * Проецирует ветку записей сессии в канонические `BranchTurn` с единым расчётом
 * `reconstructedPrompt`, `skills`, `previewText`, `title` и `formattedTime`.
 */
export function projectBranchTurns(
	entries: readonly unknown[],
	options: TurnProjectionOptions = {},
): BranchTurn[] {
	return appendBranchTurns([], entries, entries, options);
}

interface ContainerChildLinesLayout {
	readonly width: number;
	readonly children: readonly Component[];
	readonly parts: readonly (readonly string[])[];
	readonly lines: readonly string[];
}

function isContainerChildLinesLayout(value: unknown): value is ContainerChildLinesLayout {
	return (
		isObjectRecord(value) &&
		typeof value.width === "number" &&
		Array.isArray(value.children) &&
		Array.isArray(value.parts) &&
		Array.isArray(value.lines)
	);
}

function getContainerChildLines(node: Container): ContainerChildLinesLayout | undefined {
	const layout: unknown = Reflect.get(node, "childLines");
	return isContainerChildLinesLayout(layout) ? layout : undefined;
}

function isWalkableContainer(node: Component): node is Container {
	return (
		node instanceof Container &&
		(node.constructor === Container ||
			node.constructor?.name === "Container" ||
			node.render === Container.prototype.render)
	);
}

interface HostSkillBlock {
	readonly name?: string;
	readonly location?: string;
	readonly content?: string;
	readonly userMessage?: string;
}

function readSkillBlock(node: Component): HostSkillBlock | undefined {
	const sb: unknown = Reflect.get(node, "skillBlock");
	return isObjectRecord(sb) ? (sb as HostSkillBlock) : undefined;
}

function isStandaloneSkillTurnComponent(node: Component): node is SkillInvocationMessageComponent {
	if (!(node instanceof SkillInvocationMessageComponent)) return false;
	const sb = readSkillBlock(node);
	return Boolean(sb?.name && !sb.userMessage);
}

function isTurnComponent(node: Component): node is UserMessageComponent | SkillInvocationMessageComponent {
	return node instanceof UserMessageComponent || isStandaloneSkillTurnComponent(node);
}

function countLayoutUserComponents(layout: ContainerChildLinesLayout): number {
	let count = 0;
	for (const child of layout.children) {
		if (isTurnComponent(child)) {
			count += 1;
		} else if (isWalkableContainer(child)) {
			const nested = getContainerChildLines(child);
			count += nested ? countLayoutUserComponents(nested) : countMountedUserComponents(child);
		}
	}
	return count;
}

function resolveFreshContainerLayout(
	node: Container,
	width: number,
): { readonly layout?: ContainerChildLinesLayout; readonly fallbackHeight: number } {
	const expectedUsers = countMountedUserComponents(node);
	let layout = getContainerChildLines(node);
	if (!layout || layout.width !== width || countLayoutUserComponents(layout) !== expectedUsers) {
		const rendered = node.render(width);
		layout = getContainerChildLines(node);
		if (!layout || layout.width !== width) {
			return { fallbackHeight: rendered.length };
		}
	}
	return { layout, fallbackHeight: 0 };
}

/**
 * Обходит кэшированную раскладку `Container.childLines`, чтобы `Turn.start` / `Turn.end`
 * совпадали со строками `ScrollView` без лишних проходов `render()`.
 */
export function collectStructuralUserMetrics(doc: Component, width: number): MountedUserMetric[] {
	const metrics: MountedUserMetric[] = [];
	let cursor = 0;

	const visit = (node: Component | undefined): void => {
		if (!node) return;
		if (isTurnComponent(node)) {
			const height = node.render(width).length;
			if (height > 0) {
				metrics.push({ component: node, start: cursor, end: cursor + height, height });
				cursor += height;
			}
			return;
		}
		if (!isWalkableContainer(node)) {
			cursor += node.render(width).length;
			return;
		}
		const { layout, fallbackHeight } = resolveFreshContainerLayout(node, width);
		if (!layout) {
			cursor += fallbackHeight;
			return;
		}
		for (let idx = 0; idx < layout.children.length; idx += 1) {
			const child = layout.children[idx]!;
			const partHeight = layout.parts[idx]?.length ?? 0;
			if (isTurnComponent(child)) {
				if (partHeight > 0) {
					metrics.push({ component: child, start: cursor, end: cursor + partHeight, height: partHeight });
					cursor += partHeight;
				}
			} else if (isWalkableContainer(child)) {
				visit(child);
			} else {
				cursor += partHeight;
			}
		}
	};

	visit(doc);
	return metrics;
}

function countMountedUserComponents(node: Component | undefined): number {
	if (!node) return 0;
	if (isTurnComponent(node)) return 1;
	if (isWalkableContainer(node)) {
		let count = 0;
		for (const child of node.children) {
			count += countMountedUserComponents(child);
		}
		return count;
	}
	return 0;
}

export function selectStickyTurn(
	turns: readonly IndexedTurn[],
	scrollTop: number,
	mode?: StickyDisplayMode,
): IndexedTurn | undefined;
export function selectStickyTurn(
	turns: readonly IndexedTurn[],
	scrollTop: number,
	followingEnd: boolean,
	mode: StickyDisplayMode,
): IndexedTurn | undefined;
export function selectStickyTurn(
	turns: readonly IndexedTurn[],
	scrollTop: number,
	modeOrFollowingEnd: StickyDisplayMode | boolean = "auto",
	maybeMode?: StickyDisplayMode,
): IndexedTurn | undefined {
	const mode: StickyDisplayMode =
		typeof modeOrFollowingEnd === "string" ? modeOrFollowingEnd : (maybeMode ?? "auto");
	const mounted = turns.filter((turn) => turn.mounted);
	if (mounted.length === 0) return undefined;
	const above = mounted.findLast((item) => item.start < scrollTop);
	if (above) return above;
	return mode === "always" ? mounted[0] : undefined;
}

function toIndexedTurn(bt: BranchTurn, index: number, metric: MountedUserMetric | undefined): IndexedTurn {
	return {
		...bt,
		index,
		start: metric ? metric.start : 0,
		end: metric ? metric.end : 1,
		height: metric ? Math.max(1, metric.height) : 1,
		component: metric?.component,
		mounted: Boolean(metric),
	};
}

function indexMountedMetricsById(
	branchTurns: readonly BranchTurn[],
	mountedUsers: readonly MountedUserMetric[],
): { readonly byId: Map<string, MountedUserMetric>; readonly used: Set<MountedUserMetric> } {
	const branchIds = new Set(branchTurns.map((bt) => bt.id));
	const byId = new Map<string, MountedUserMetric>();
	const used = new Set<MountedUserMetric>();
	for (const metric of mountedUsers) {
		const rawId: unknown = Reflect.get(metric.component, "messageId");
		if (rawId === undefined || rawId === null) continue;
		const idStr = String(rawId);
		if (branchIds.has(idStr) && !byId.has(idStr)) {
			byId.set(idStr, metric);
			used.add(metric);
		}
	}
	return { byId, used };
}

function alignBranchAndMountedTurns(
	branchTurns: readonly BranchTurn[],
	mountedUsers: readonly MountedUserMetric[],
	buildMountedTurn: (metric: MountedUserMetric, idx: number) => IndexedTurn,
): IndexedTurn[] {
	if (branchTurns.length === 0 && mountedUsers.length > 0) {
		return mountedUsers.map((metric, idx) => buildMountedTurn(metric, idx));
	}
	if (mountedUsers.length > branchTurns.length) {
		/* Новая карточка реплики уже смонтирована на message_start до записи в ветку на message_end */
		const indexed = branchTurns.map((bt, tIdx) => toIndexedTurn(bt, tIdx, mountedUsers[tIdx]));
		for (let mIdx = branchTurns.length; mIdx < mountedUsers.length; mIdx += 1) {
			indexed.push(buildMountedTurn(mountedUsers[mIdx]!, mIdx));
		}
		return indexed;
	}

	/* При компакте старые карточки удаляются, но если у карточек есть явный messageId, сопоставляем сначала по нему */
	const { byId, used } = indexMountedMetricsById(branchTurns, mountedUsers);
	const tailOffset = Math.max(0, branchTurns.length - mountedUsers.length);
	return branchTurns.map((bt, tIdx) => {
		let metric = byId.get(bt.id);
		if (!metric) {
			const uIdx = tIdx - tailOffset;
			const candidate = uIdx >= 0 && uIdx < mountedUsers.length ? mountedUsers[uIdx] : undefined;
			if (candidate && (byId.size === 0 || !used.has(candidate))) {
				metric = candidate;
			}
		}
		return toIndexedTurn(bt, tIdx, metric);
	});
}

function readScrollContentHeight(scroll: object): number {
	const raw: unknown = Reflect.get(scroll, "contentHeight");
	return typeof raw === "number" ? raw : 0;
}

/**
 * Единый источник канонической проекции `Turn`: индексация ветки, выравнивание после компакта,
 * кэширование строк/высот, выбор активного `Turn` и переход по ленте.
 */
export class TranscriptTurnIndex {
	private readonly shell: FullscreenShellContext;
	private readonly getBranch: ExtensionContext["sessionManager"]["getBranch"];
	private readonly getTranscriptWidth?: (viewportWidth?: number) => number;
	private readonly projectionOptions: TurnProjectionOptions;
	private readonly getReconstructVersion?: () => number;

	private seenEntries: readonly unknown[] = [];
	private branchTurns: BranchTurn[] = [];
	private branchVersion = 0;
	private lastBranchConfigVersion = -1;
	private lastBranchReconstructVersion = -1;
	private lastBranchPassId = -1;
	private lastBranchSnapshot: readonly unknown[] = [];

	private cacheDoc: Component | undefined;
	private cacheDocLayout: unknown = undefined;
	private cacheBranchVersion = -1;
	private cacheConfigVersion = -1;
	private cacheReconstructVersion = -1;
	private cacheWidth = -1;
	private cacheContentHeight = -1;
	private cacheMountedCount = -1;
	private cacheZeroHeightChildCount = -1;
	private cacheTurns: readonly IndexedTurn[] = [];

	constructor(options: TranscriptTurnIndexOptions) {
		this.shell = options.shell;
		this.getBranch = options.getBranch;
		this.getTranscriptWidth = options.getTranscriptWidth;
		this.projectionOptions = {
			reconstructPrompt: options.reconstructPrompt,
			cwd: options.cwd,
		};
		this.getReconstructVersion = options.getReconstructVersion;
	}

	invalidate(): void {
		this.cacheDoc = undefined;
		this.cacheDocLayout = undefined;
		this.cacheBranchVersion = -1;
		this.cacheConfigVersion = -1;
		this.cacheReconstructVersion = -1;
		this.cacheWidth = -1;
		this.cacheContentHeight = -1;
		this.cacheMountedCount = -1;
		this.cacheZeroHeightChildCount = -1;
		this.lastBranchPassId = -1;
	}

	private readBranchForCurrentPass(): readonly unknown[] {
		const passId = getPiUiRenderPassId();
		if (passId > 0 && passId === this.lastBranchPassId) {
			return this.lastBranchSnapshot;
		}
		const branch = this.getBranch() ?? [];
		if (passId > 0) {
			this.lastBranchPassId = passId;
			this.lastBranchSnapshot = branch;
		}
		return branch;
	}

	private readReconstructVersion(): number {
		return this.getReconstructVersion?.() ?? 0;
	}

	getBranchTurns(): readonly BranchTurn[] {
		const branch = this.readBranchForCurrentPass();
		const configVersion = getPiUiConfigVersion();
		const reconstructVersion = this.readReconstructVersion();
		let same = 0;
		const max = Math.min(this.seenEntries.length, branch.length);
		while (same < max && this.seenEntries[same] === branch[same]) {
			same++;
		}

		const versionsUnchanged =
			configVersion === this.lastBranchConfigVersion &&
			reconstructVersion === this.lastBranchReconstructVersion;

		if (same === this.seenEntries.length && branch.length === this.seenEntries.length && versionsUnchanged) {
			return this.branchTurns;
		}

		if (same === this.seenEntries.length && branch.length > this.seenEntries.length && versionsUnchanged) {
			this.branchTurns = appendBranchTurns(
				this.branchTurns.slice(),
				branch.slice(this.seenEntries.length),
				branch,
				this.projectionOptions,
			);
		} else {
			this.branchTurns = appendBranchTurns([], branch, branch, this.projectionOptions);
		}
		this.seenEntries = branch.slice();
		this.lastBranchConfigVersion = configVersion;
		/* Фиксируем версию после проекции, чтобы первичная гидратация реестра не вызывала лишний пересчёт */
		this.lastBranchReconstructVersion = this.readReconstructVersion();
		this.branchVersion += 1;
		return this.branchTurns;
	}

	getTurnCount(): number {
		const branchCount = this.getBranchTurns().length;
		const doc = this.shell.scroll.children[0];
		const docLayout = doc instanceof Container ? getContainerChildLines(doc) : undefined;
		const mountedCount =
			doc === this.cacheDoc &&
			docLayout !== undefined &&
			docLayout === this.cacheDocLayout &&
			this.cacheMountedCount >= 0
				? this.cacheMountedCount
				: countMountedUserComponents(doc);
		return Math.max(branchCount, mountedCount);
	}

	getContentWidth(viewportWidth?: number): number {
		const transcriptWidth = this.getTranscriptWidth
			? this.getTranscriptWidth(viewportWidth)
			: (viewportWidth ?? this.shell.tui.terminal?.columns ?? 80);
		return Math.max(1, this.shell.scroll.getContentWidth(Math.max(1, transcriptWidth)));
	}

	private buildMountedTurn(metric: MountedUserMetric, idx: number): IndexedTurn {
		let rawPromptText = "";
		if (isStandaloneSkillTurnComponent(metric.component)) {
			const sb = readSkillBlock(metric.component);
			rawPromptText = sb ? serializeSkillBlockTag(sb) : "";
		} else {
			const rawText: unknown = Reflect.get(metric.component, "text");
			rawPromptText = typeof rawText === "string" ? rawText : "";
		}
		const prompt = sanitizeTurnText(rawPromptText).trim();
		const ordinal = idx + 1;
		const id = String(Reflect.get(metric.component, "messageId") ?? ordinal);
		const timestamp = readOptionalTimestamp(Reflect.get(metric.component, "timestamp"));
		const projected = projectTurnFields(
			{ id, ordinal, prompt, timestamp },
			this.readBranchForCurrentPass(),
			this.projectionOptions,
		);
		return toIndexedTurn(projected, idx, metric);
	}

	private hasMatchingCache(
		doc: Component | undefined,
		docLayout: ContainerChildLinesLayout | undefined,
		contentWidth: number,
		contentHeight: number,
		zeroHeightChildCount: number,
	): boolean {
		return (
			doc === this.cacheDoc &&
			docLayout !== undefined &&
			docLayout === this.cacheDocLayout &&
			this.branchVersion === this.cacheBranchVersion &&
			getPiUiConfigVersion() === this.cacheConfigVersion &&
			this.readReconstructVersion() === this.cacheReconstructVersion &&
			contentWidth === this.cacheWidth &&
			contentHeight === this.cacheContentHeight &&
			this.cacheMountedCount >= 0 &&
			(contentHeight > 0 || zeroHeightChildCount === this.cacheZeroHeightChildCount)
		);
	}

	getTurns(viewportWidth?: number): readonly IndexedTurn[] {
		const branchTurns = this.getBranchTurns();
		const configVersion = getPiUiConfigVersion();
		const doc = this.shell.scroll.children[0];
		const contentWidth = this.getContentWidth(viewportWidth);
		const contentHeight = readScrollContentHeight(this.shell.scroll);
		const docLayout = doc instanceof Container ? getContainerChildLines(doc) : undefined;
		const zeroHeightChildCount = contentHeight === 0 && doc instanceof Container ? doc.children.length : -1;

		if (this.hasMatchingCache(doc, docLayout, contentWidth, contentHeight, zeroHeightChildCount)) {
			return this.cacheTurns;
		}

		const mountedCount = countMountedUserComponents(doc);
		const mountedUsers = doc ? collectStructuralUserMetrics(doc, contentWidth) : [];
		const indexed = alignBranchAndMountedTurns(branchTurns, mountedUsers, (metric, idx) =>
			this.buildMountedTurn(metric, idx),
		);

		this.cacheDoc = doc;
		this.cacheDocLayout = doc instanceof Container ? getContainerChildLines(doc) : undefined;
		this.cacheBranchVersion = this.branchVersion;
		this.cacheConfigVersion = configVersion;
		this.cacheReconstructVersion = this.readReconstructVersion();
		this.cacheWidth = contentWidth;
		this.cacheContentHeight = contentHeight;
		this.cacheMountedCount = mountedCount;
		this.cacheZeroHeightChildCount = zeroHeightChildCount;
		this.cacheTurns = indexed;
		return indexed;
	}

	jumpToTurn(turnIndex: number, options?: JumpToTurnOptions): IndexedTurn | undefined {
		const turns = this.getTurns(options?.viewportWidth);
		const target = turns[turnIndex];
		if (!target) return undefined;

		const { scroll } = this.shell;
		const targetRow = Math.max(0, target.start);
		const isFinal = turnIndex === turns.length - 1;
		const contentHeight = readScrollContentHeight(scroll);
		const viewportHeight = scroll.viewportHeight ?? 0;
		const maxScrollTop = Math.max(0, contentHeight - viewportHeight);
		const movingForward =
			options?.direction === "next" || scroll.scrollTop < targetRow || targetRow >= maxScrollTop;

		if (isFinal && movingForward) {
			scroll.scrollToEnd();
		} else {
			scroll.scrollTo(targetRow, { disableFollow: true });
		}
		this.shell.requestRender();
		return target;
	}
}
