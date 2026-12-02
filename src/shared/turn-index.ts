import {
	SkillInvocationMessageComponent,
	UserMessageComponent,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Container, Spacer, type Component } from "@earendil-works/pi-tui";
import type { FullscreenShellContext } from "./fullscreen-layout.ts";
import { getGlobalSlot } from "./global-slot.ts";
import { getContainerChildLines, type ContainerChildLinesLayout } from "./host-tui-tree.ts";
import {
	extractSkillInvocations,
	formatTranscriptTimestamp,
	formatTurnTime,
	renderStyledSkillChip,
	sanitizeTurnText,
	serializeSkillBlockTag,
	shortenSkillPath,
	summarizeTurnTitle,
	type ParsedSkillInvocation,
	type TimestampFormat,
} from "./turn-skill-format.ts";

export {
	extractSkillInvocations,
	formatTranscriptTimestamp,
	formatTurnTime,
	renderStyledSkillChip,
	sanitizeTurnText,
	serializeSkillBlockTag,
	shortenSkillPath,
	summarizeTurnTitle,
	type ParsedSkillInvocation,
	type TimestampFormat,
};

export type StickyDisplayMode = "auto" | "always";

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
	readonly timestampMode?: TimestampFormat;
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
	readonly precedingSkillTag?: string;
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
	getTimestampFormat?: () => TimestampFormat;
	getConfigVersion?: () => number;
	getRenderPassId?: () => number;
	cwd?: string;
}

const EXISTING_IMAGE_TOKEN_RE = /\[(?:Image #(\d+):[^\]]+|🖼 Image #(\d+))\]/gu;

function isObjectRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function readOptionalTimestamp(value: unknown): number | string | undefined {
	return typeof value === "number" || typeof value === "string" ? value : undefined;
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

/**
 * Находит непосредственно предшествующий `SkillInvocationMessageComponent` (пропуская `Spacer`),
 * чтобы смонтированный до `message_end` `UserMessageComponent` сохранял метаданные вызванного навыка.
 */
export function findPrecedingSkillBlockTag(
	children: readonly unknown[],
	userCardIdx: number,
): string | undefined {
	for (let i = userCardIdx - 1; i >= 0; i -= 1) {
		const prev = children[i];
		if (prev instanceof Spacer) continue;
		if (prev instanceof SkillInvocationMessageComponent) {
			const sb = readSkillBlock(prev);
			if (sb?.name) return serializeSkillBlockTag(sb);
		}
		return undefined;
	}
	return undefined;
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
					const precedingSkillTag =
						child instanceof UserMessageComponent
							? findPrecedingSkillBlockTag(layout.children, idx)
							: undefined;
					metrics.push({
						component: child,
						start: cursor,
						end: cursor + partHeight,
						height: partHeight,
						precedingSkillTag,
					});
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
	private readonly reconstructPrompt?: TurnPromptReconstructor;
	private readonly cwd?: string;
	private readonly getReconstructVersion?: () => number;
	private readonly getTimestampFormat?: () => TimestampFormat;
	private readonly getConfigVersion?: () => number;
	private readonly getRenderPassId?: () => number;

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
		this.reconstructPrompt = options.reconstructPrompt;
		this.cwd = options.cwd;
		this.getReconstructVersion = options.getReconstructVersion;
		this.getTimestampFormat = options.getTimestampFormat;
		this.getConfigVersion = options.getConfigVersion;
		this.getRenderPassId = options.getRenderPassId;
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

	private resolveProjectionOptions(): TurnProjectionOptions {
		return {
			reconstructPrompt: this.reconstructPrompt,
			cwd: this.cwd,
			timestampMode: this.getTimestampFormat?.() ?? "datetime",
		};
	}

	private readBranchForCurrentPass(): readonly unknown[] {
		const passId = this.getRenderPassId?.() ?? 0;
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

	private readConfigVersion(): number {
		return this.getConfigVersion?.() ?? 0;
	}

	private readReconstructVersion(): number {
		return this.getReconstructVersion?.() ?? 0;
	}

	getBranchTurns(): readonly BranchTurn[] {
		const branch = this.readBranchForCurrentPass();
		const configVersion = this.readConfigVersion();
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

		const projectionOptions = this.resolveProjectionOptions();
		if (same === this.seenEntries.length && branch.length > this.seenEntries.length && versionsUnchanged) {
			this.branchTurns = appendBranchTurns(
				this.branchTurns.slice(),
				branch.slice(this.seenEntries.length),
				branch,
				projectionOptions,
			);
		} else {
			this.branchTurns = appendBranchTurns([], branch, branch, projectionOptions);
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
			const baseText = typeof rawText === "string" ? rawText : "";
			rawPromptText = metric.precedingSkillTag
				? baseText
					? `${metric.precedingSkillTag}\n\n${baseText}`
					: metric.precedingSkillTag
				: baseText;
		}
		const prompt = sanitizeTurnText(rawPromptText).trim();
		const ordinal = idx + 1;
		const id = String(Reflect.get(metric.component, "messageId") ?? ordinal);
		const timestamp = readOptionalTimestamp(Reflect.get(metric.component, "timestamp"));
		const projected = projectTurnFields(
			{ id, ordinal, prompt, timestamp },
			this.readBranchForCurrentPass(),
			this.resolveProjectionOptions(),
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
			this.readConfigVersion() === this.cacheConfigVersion &&
			this.readReconstructVersion() === this.cacheReconstructVersion &&
			contentWidth === this.cacheWidth &&
			contentHeight === this.cacheContentHeight &&
			this.cacheMountedCount >= 0 &&
			(contentHeight > 0 || zeroHeightChildCount === this.cacheZeroHeightChildCount)
		);
	}

	findCachedTurnForComponent(
		component: UserMessageComponent | SkillInvocationMessageComponent,
	): IndexedTurn | undefined {
		return this.cacheTurns.find((turn) => turn.component === component);
	}

	getTurns(viewportWidth?: number): readonly IndexedTurn[] {
		const branchTurns = this.getBranchTurns();
		const configVersion = this.readConfigVersion();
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

const ACTIVE_TURN_INDEX_KEY = Symbol.for("conarti.pi-ui.active-turn-index.v1");

interface ActiveTurnIndexSlot {
	current?: TranscriptTurnIndex;
}

export function setActiveTurnIndex(index: TranscriptTurnIndex | undefined): void {
	getGlobalSlot<ActiveTurnIndexSlot>(ACTIVE_TURN_INDEX_KEY, () => ({})).current = index;
}

export function findActiveIndexedTurnForComponent(
	component: UserMessageComponent | SkillInvocationMessageComponent,
): IndexedTurn | undefined {
	return getGlobalSlot<ActiveTurnIndexSlot>(ACTIVE_TURN_INDEX_KEY, () => ({})).current?.findCachedTurnForComponent(
		component,
	);
}
