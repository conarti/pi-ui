import {
	SkillInvocationMessageComponent,
	UserMessageComponent,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Container, stripTerminalSequences, type Component } from "@earendil-works/pi-tui";
import { reconstructTurnPrompt as reconstructTurnPromptText } from "./prompt-pill-registry.ts";
import type { FullscreenShellContext } from "./fullscreen-layout.ts";
import { t } from "./i18n.ts";
import {
	getPiUiConfigVersion,
	getPiUiRenderPassId,
	loadPiUiUserConfig,
	type TimestampDisplayMode,
} from "./pi-ui-config.ts";
import { extractSkillInvocations, serializeSkillBlockTag } from "./skill-tags.ts";
import { formatTranscriptTimestamp } from "./transcript-timestamp.ts";

export type StickyDisplayMode = "auto" | "always";

export interface BranchTurn {
	readonly id: string;
	readonly ordinal: number;
	readonly title: string;
	readonly prompt: string;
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
}

const CONTROL_CHARS_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

export function sanitizeTurnText(text: string): string {
	return stripTerminalSequences(text.replace(/\r\n?/g, "\n")).replace(CONTROL_CHARS_RE, "");
}

export function summarizeTurnTitle(prompt: string, ordinal: number): string {
	const preview = extractSkillInvocations(prompt).previewText;
	const oneLine = preview.replace(/\s+/g, " ").trim();
	return oneLine || t("turn.fallbackTitle", { ordinal });
}

export interface FormatTurnTimeOptions {
	readonly mode?: TimestampDisplayMode;
	readonly now?: Date;
}

export function formatTurnTime(
	timestamp: number | string | undefined,
	options?: FormatTurnTimeOptions,
): string {
	if (timestamp === undefined) return "";
	return formatTranscriptTimestamp(timestamp, options?.mode ?? loadPiUiUserConfig().timestamps, options?.now);
}

const EXISTING_IMAGE_TOKEN_RE = /\[(?:Image #(\d+):[^\]]+|🖼 Image #(\d+))\]/gu;

function extractPromptVisibleText(content: unknown): string {
	if (typeof content === "string") return sanitizeTurnText(content);
	if (!Array.isArray(content)) return "";
	const textParts: string[] = [];
	let imageBlockCount = 0;
	for (const block of content) {
		if (block?.type === "text" && typeof block.text === "string") {
			textParts.push(sanitizeTurnText(block.text));
		} else if (block?.type === "image") {
			imageBlockCount += 1;
		}
	}
	const joinedText = textParts.join("\n\n");
	if (imageBlockCount === 0) return joinedText;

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

function appendBranchTurns(
	turns: BranchTurn[],
	entries: readonly any[],
	allEntries: readonly any[] = entries,
): BranchTurn[] {
	for (const entry of entries) {
		if (entry?.type !== "message" || entry.message?.role !== "user") continue;
		const prompt = extractPromptVisibleText(entry.message.content).trim();
		if (!prompt) continue;
		const ordinal = turns.length + 1;
		const id = String(entry.id ?? ordinal);
		const timestamp: number | string | undefined = entry.message?.timestamp ?? entry.timestamp;
		const displayPrompt = reconstructTurnPromptText(prompt, {
			timestamp,
			messageId: id,
			entries: allEntries,
		});
		turns.push({
			id,
			ordinal,
			title: summarizeTurnTitle(displayPrompt || prompt, ordinal),
			prompt,
			timestamp,
			formattedTime: formatTurnTime(timestamp),
		});
	}
	return turns;
}

interface ContainerChildLinesLayout {
	readonly width: number;
	readonly children: readonly Component[];
	readonly parts: readonly (readonly string[])[];
	readonly lines: readonly string[];
}

function getContainerChildLines(node: Container): ContainerChildLinesLayout | undefined {
	const layout = (node as unknown as { childLines?: ContainerChildLinesLayout }).childLines;
	if (
		layout &&
		typeof layout.width === "number" &&
		Array.isArray(layout.children) &&
		Array.isArray(layout.parts) &&
		Array.isArray(layout.lines)
	) {
		return layout;
	}
	return undefined;
}

function isWalkableContainer(node: Component): node is Container {
	return (
		node instanceof Container &&
		(node.constructor === Container ||
			node.constructor?.name === "Container" ||
			node.render === Container.prototype.render)
	);
}

function isStandaloneSkillTurnComponent(node: Component): node is SkillInvocationMessageComponent {
	if (!(node instanceof SkillInvocationMessageComponent)) return false;
	const sb = (node as unknown as { skillBlock?: { name?: string; userMessage?: string } }).skillBlock;
	return Boolean(sb?.name && !sb.userMessage);
}

function countLayoutUserComponents(layout: ContainerChildLinesLayout): number {
	let count = 0;
	for (const child of layout.children) {
		if (child instanceof UserMessageComponent || isStandaloneSkillTurnComponent(child)) {
			count += 1;
		} else if (isWalkableContainer(child)) {
			const nested = getContainerChildLines(child);
			count += nested ? countLayoutUserComponents(nested) : countMountedUserComponents(child);
		}
	}
	return count;
}

/**
 * Walks the rendered `Container.childLines` layout (including `chatContainer`'s folded
 * `ToolGroupComponent` children) so `Turn.start` / `Turn.end` match `ScrollView` row-for-row
 * without extra `render()` passes when the frame layout is already fresh.
 */
export function collectStructuralUserMetrics(doc: Component, width: number): MountedUserMetric[] {
	const metrics: MountedUserMetric[] = [];
	let cursor = 0;

	const visit = (node: Component | undefined): void => {
		if (!node) return;
		if (node instanceof UserMessageComponent || isStandaloneSkillTurnComponent(node)) {
			const lines = node.render(width);
			const height = lines.length;
			if (height > 0) {
				metrics.push({
					component: node,
					start: cursor,
					end: cursor + height,
					height,
				});
				cursor += height;
			}
			return;
		}
		if (isWalkableContainer(node)) {
			const expectedUsers = countMountedUserComponents(node);
			let layout = getContainerChildLines(node);
			if (
				!layout ||
				layout.width !== width ||
				countLayoutUserComponents(layout) !== expectedUsers
			) {
				const rendered = node.render(width);
				layout = getContainerChildLines(node);
				if (!layout || layout.width !== width) {
					cursor += rendered.length;
					return;
				}
			}
			for (let idx = 0; idx < layout.children.length; idx += 1) {
				const child = layout.children[idx]!;
				const partHeight = layout.parts[idx]?.length ?? 0;
				if (child instanceof UserMessageComponent || isStandaloneSkillTurnComponent(child)) {
					if (partHeight > 0) {
						metrics.push({
							component: child,
							start: cursor,
							end: cursor + partHeight,
							height: partHeight,
						});
						cursor += partHeight;
					}
				} else if (isWalkableContainer(child)) {
					visit(child);
				} else {
					cursor += partHeight;
				}
			}
			return;
		}
		const lines = node.render(width);
		cursor += lines.length;
	};

	visit(doc);
	return metrics;
}

function countMountedUserComponents(node: Component | undefined): number {
	if (!node) return 0;
	if (node instanceof UserMessageComponent || isStandaloneSkillTurnComponent(node)) return 1;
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
	const mounted = turns.filter((t) => t.mounted);
	if (mounted.length === 0) return undefined;
	const above = mounted.findLast((item) => item.start < scrollTop);
	if (above) return above;
	return mode === "always" ? mounted[0] : undefined;
}

/**
 * Single shared source of truth for transcript `Turn` discovery, post-compaction tail
 * alignment, structural row/height caching, active `Turn` selection, and scroll navigation.
 */
export class TranscriptTurnIndex {
	private readonly shell: FullscreenShellContext;
	private readonly getBranch: ExtensionContext["sessionManager"]["getBranch"];
	private readonly getTranscriptWidth?: (viewportWidth?: number) => number;

	private seenEntries: readonly unknown[] = [];
	private branchTurns: BranchTurn[] = [];
	private branchVersion = 0;
	private lastBranchConfigVersion = -1;
	private lastBranchPassId = -1;
	private lastBranchSnapshot: readonly unknown[] = [];

	private cacheDoc: Component | undefined;
	private cacheDocLayout: unknown = undefined;
	private cacheBranchVersion = -1;
	private cacheConfigVersion = -1;
	private cacheWidth = -1;
	private cacheContentHeight = -1;
	private cacheMountedCount = -1;
	private cacheZeroHeightChildCount = -1;
	private cacheTurns: readonly IndexedTurn[] = [];

	constructor(options: TranscriptTurnIndexOptions) {
		this.shell = options.shell;
		this.getBranch = options.getBranch;
		this.getTranscriptWidth = options.getTranscriptWidth;
	}

	invalidate(): void {
		this.cacheDoc = undefined;
		this.cacheDocLayout = undefined;
		this.cacheBranchVersion = -1;
		this.cacheConfigVersion = -1;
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

	getBranchTurns(): readonly BranchTurn[] {
		const branch = this.readBranchForCurrentPass();
		const configVersion = getPiUiConfigVersion();
		let same = 0;
		const max = Math.min(this.seenEntries.length, branch.length);
		while (same < max && this.seenEntries[same] === branch[same]) {
			same++;
		}

		if (
			same === this.seenEntries.length &&
			branch.length === this.seenEntries.length &&
			configVersion === this.lastBranchConfigVersion
		) {
			return this.branchTurns;
		}

		if (
			same === this.seenEntries.length &&
			branch.length > this.seenEntries.length &&
			configVersion === this.lastBranchConfigVersion
		) {
			this.branchTurns = appendBranchTurns(this.branchTurns.slice(), branch.slice(this.seenEntries.length), branch);
		} else {
			this.branchTurns = appendBranchTurns([], branch);
		}
		this.seenEntries = branch.slice();
		this.lastBranchConfigVersion = configVersion;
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

	getTurns(viewportWidth?: number): readonly IndexedTurn[] {
		const branchTurns = this.getBranchTurns();
		const configVersion = getPiUiConfigVersion();
		const doc = this.shell.scroll.children[0];
		const contentWidth = this.getContentWidth(viewportWidth);
		const contentHeight = (this.shell.scroll as unknown as { contentHeight?: number }).contentHeight ?? 0;
		const docLayout = doc instanceof Container ? getContainerChildLines(doc) : undefined;
		const zeroHeightChildCount = contentHeight === 0 && doc instanceof Container ? doc.children.length : -1;

		if (
			doc === this.cacheDoc &&
			docLayout !== undefined &&
			docLayout === this.cacheDocLayout &&
			this.branchVersion === this.cacheBranchVersion &&
			configVersion === this.cacheConfigVersion &&
			contentWidth === this.cacheWidth &&
			contentHeight === this.cacheContentHeight &&
			this.cacheMountedCount >= 0 &&
			(contentHeight > 0 || zeroHeightChildCount === this.cacheZeroHeightChildCount)
		) {
			return this.cacheTurns;
		}

		const mountedCount = countMountedUserComponents(doc);

		const mountedUsers = doc ? collectStructuralUserMetrics(doc, contentWidth) : [];
		let indexed: IndexedTurn[];

		const buildMountedTurn = (metric: MountedUserMetric, idx: number): IndexedTurn => {
			let rawPromptText = "";
			if (isStandaloneSkillTurnComponent(metric.component)) {
				const sb = (metric.component as unknown as { skillBlock?: { name?: string; location?: string; content?: string } }).skillBlock;
				rawPromptText = sb ? serializeSkillBlockTag(sb) : "";
			} else {
				const rawText: unknown = Reflect.get(metric.component, "text");
				rawPromptText = typeof rawText === "string" ? rawText : "";
			}
			const prompt = sanitizeTurnText(rawPromptText).trim();
			const ordinal = idx + 1;
			const rawId: unknown = Reflect.get(metric.component, "messageId");
			const id = String(rawId ?? ordinal);
			const rawTs: unknown = Reflect.get(metric.component, "timestamp");
			const timestamp = typeof rawTs === "number" || typeof rawTs === "string" ? rawTs : undefined;
			const displayPrompt = reconstructTurnPromptText(prompt, {
				timestamp,
				messageId: id,
				entries: this.getBranch() ?? [],
			});
			return {
				id,
				index: idx,
				ordinal,
				title: summarizeTurnTitle(displayPrompt || prompt, ordinal),
				prompt,
				timestamp,
				formattedTime: formatTurnTime(timestamp),
				start: metric.start,
				end: metric.end,
				height: Math.max(1, metric.height),
				component: metric.component,
				mounted: true,
			};
		};

		if (branchTurns.length === 0 && mountedUsers.length > 0) {
			indexed = mountedUsers.map((metric, idx) => buildMountedTurn(metric, idx));
		} else if (mountedUsers.length > branchTurns.length) {
			/* Новая карточка реплики уже смонтирована на message_start до записи в ветку на message_end */
			indexed = branchTurns.map((bt, tIdx) => {
				const metric = mountedUsers[tIdx];
				return {
					...bt,
					index: tIdx,
					start: metric ? metric.start : 0,
					end: metric ? metric.end : 1,
					height: metric ? Math.max(1, metric.height) : 1,
					component: metric?.component,
					mounted: Boolean(metric),
				};
			});
			for (let mIdx = branchTurns.length; mIdx < mountedUsers.length; mIdx++) {
				indexed.push(buildMountedTurn(mountedUsers[mIdx]!, mIdx));
			}
		} else {
			/* При компакте старые карточки удаляются, но если у карточек есть явный messageId, сопоставляем сначала по нему */
			const branchIds = new Set(branchTurns.map((bt) => bt.id));
			const byId = new Map<string, MountedUserMetric>();
			const usedMetrics = new Set<MountedUserMetric>();
			for (const metric of mountedUsers) {
				const rawId: unknown = Reflect.get(metric.component, "messageId");
				if (rawId !== undefined && rawId !== null) {
					const idStr = String(rawId);
					if (branchIds.has(idStr) && !byId.has(idStr)) {
						byId.set(idStr, metric);
						usedMetrics.add(metric);
					}
				}
			}

			const tailOffset = Math.max(0, branchTurns.length - mountedUsers.length);
			indexed = branchTurns.map((bt, tIdx) => {
				let metric = byId.get(bt.id);
				if (!metric && byId.size === 0) {
					const uIdx = tIdx - tailOffset;
					metric = uIdx >= 0 && uIdx < mountedUsers.length ? mountedUsers[uIdx] : undefined;
				} else if (!metric) {
					const uIdx = tIdx - tailOffset;
					const candidate = uIdx >= 0 && uIdx < mountedUsers.length ? mountedUsers[uIdx] : undefined;
					if (candidate && !usedMetrics.has(candidate)) {
						metric = candidate;
					}
				}
				return {
					...bt,
					index: tIdx,
					start: metric ? metric.start : 0,
					end: metric ? metric.end : 1,
					height: metric ? Math.max(1, metric.height) : 1,
					component: metric?.component,
					mounted: Boolean(metric),
				};
			});
		}

		this.cacheDoc = doc;
		this.cacheDocLayout = doc instanceof Container ? getContainerChildLines(doc) : undefined;
		this.cacheBranchVersion = this.branchVersion;
		this.cacheConfigVersion = configVersion;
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
		const contentHeight = (scroll as unknown as { contentHeight?: number }).contentHeight ?? 0;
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
