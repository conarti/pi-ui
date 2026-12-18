import {
	SkillInvocationMessageComponent,
	UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import { Container, Spacer, type Component } from "@earendil-works/pi-tui";
import { getGlobalSlot } from "./global-slot.ts";
import {
	composeSkillPreviewText,
	extractSkillInvocations,
	formatTurnTime,
	sanitizeTurnText,
	serializeSkillBlockTag,
	summarizeTurnTitle,
	type ParsedSkillInvocation,
	type TimestampFormat,
} from "./turn-skill-format.ts";

export type TurnCardComponent = UserMessageComponent | SkillInvocationMessageComponent;

export interface HostSkillBlock {
	readonly name?: string;
	readonly location?: string;
	readonly content?: string;
	readonly userMessage?: string;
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
	readonly timestampMode?: TimestampFormat;
	readonly now?: Date;
}

export interface BranchTurn {
	readonly id: string;
	readonly ordinal: number;
	readonly title: string;
	readonly prompt: string;
	readonly reconstructedPrompt: string;
	readonly userBodyText: string;
	readonly skills: readonly ParsedSkillInvocation[];
	readonly previewText: string;
	readonly timestamp?: number | string;
	readonly formattedTime: string;
}

export interface TurnSessionOptions {
	readonly getBranch: () => readonly unknown[] | undefined;
	readonly getBranchSignature?: () => string | undefined;
	readonly getChatRoot?: () => Component | undefined;
	readonly reconstructPrompt?: TurnPromptReconstructor;
	readonly getReconstructVersion?: () => number;
	readonly getTimestampFormat?: () => TimestampFormat;
	readonly getConfigVersion?: () => number;
	readonly getRenderPassId?: () => number;
	readonly cwd?: string;
}

export interface SessionSnapshotSource<TEntry = unknown> {
	readonly getSessionId?: () => string;
	readonly getLeafId?: () => string | null;
	readonly getEntries?: () => readonly TEntry[];
	readonly getBranch?: () => readonly TEntry[];
}

export interface TurnSession {
	getBranchTurns(): readonly BranchTurn[];
	getVersion(): number;
	readBranchForCurrentPass(): readonly unknown[];
	resolveProjectionOptions(): TurnProjectionOptions;
	recordPendingUserMessage(message: unknown): void;
	clearPendingUserMessage(): void;
	invalidate(): void;
	projectMountedComponent(
		component: TurnCardComponent,
		ordinal: number,
		precedingSkillTag?: string,
	): BranchTurn;
	resolveTurnForComponent(component: TurnCardComponent): BranchTurn | undefined;
	dispose(): void;
}

interface MountedCardEntry {
	readonly component: TurnCardComponent;
	readonly precedingSkillTag?: string;
}

interface PendingUserRecord {
	readonly id?: string;
	readonly prompt: string;
	readonly timestamp: number | string | undefined;
	readonly baseCommittedCount: number;
}

const EXISTING_IMAGE_TOKEN_RE = /\[(?:Image #(\d+):[^\]]+|🖼 Image #(\d+))\]/gu;
const ACTIVE_TURN_SESSION_KEY = Symbol.for("conarti.pi-ui.active-turn-session.v1");

function isObjectRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

interface CachedSessionItems {
	readonly signature: string;
	readonly items: readonly unknown[];
}

const SESSION_ENTRIES_SNAPSHOT_KEY = Symbol.for("conarti.pi-ui.session-entries-snapshot.v1");
const SESSION_BRANCH_SNAPSHOT_KEY = Symbol.for("conarti.pi-ui.session-branch-snapshot.v1");

function getSessionEntriesSnapshotCache(): WeakMap<object, CachedSessionItems> {
	return getGlobalSlot(
		SESSION_ENTRIES_SNAPSHOT_KEY,
		() => new WeakMap<object, CachedSessionItems>(),
	);
}

function getSessionBranchSnapshotCache(): WeakMap<object, CachedSessionItems> {
	return getGlobalSlot(
		SESSION_BRANCH_SNAPSHOT_KEY,
		() => new WeakMap<object, CachedSessionItems>(),
	);
}

export function readSessionLeafSignature(source: unknown): string | undefined {
	if (!isObjectRecord(source)) return undefined;
	const getLeafId: unknown = Reflect.get(source, "getLeafId");
	if (typeof getLeafId !== "function") return undefined;
	const leafId: unknown = Reflect.apply(getLeafId, source, []);
	if (leafId !== null && typeof leafId !== "string") return undefined;
	const getSessionId: unknown = Reflect.get(source, "getSessionId");
	const sessionId =
		typeof getSessionId === "function" ? String(Reflect.apply(getSessionId, source, []) ?? "") : "";
	return `${sessionId}:${leafId ?? ""}`;
}

function readCachedSessionItems<TEntry>(
	source: SessionSnapshotSource<TEntry> | undefined,
	cache: WeakMap<object, CachedSessionItems>,
	readItems: (() => readonly TEntry[]) | undefined,
): readonly TEntry[] {
	if (!source || typeof readItems !== "function") return [];
	const signature = readSessionLeafSignature(source);
	if (signature === undefined) {
		return readItems.call(source) ?? [];
	}
	const cached = cache.get(source);
	if (cached && cached.signature === signature) {
		return cached.items as readonly TEntry[];
	}
	const items = readItems.call(source) ?? [];
	cache.set(source, { signature, items });
	return items;
}

export function readSessionEntriesSnapshot<TEntry = unknown>(
	source: SessionSnapshotSource<TEntry> | undefined,
): readonly TEntry[] {
	return readCachedSessionItems(source, getSessionEntriesSnapshotCache(), source?.getEntries);
}

export function readSessionBranchSnapshot<TEntry = unknown>(
	source: SessionSnapshotSource<TEntry> | undefined,
): readonly TEntry[] {
	return readCachedSessionItems(source, getSessionBranchSnapshotCache(), source?.getBranch);
}

export function readOptionalTimestamp(value: unknown): number | string | undefined {
	return typeof value === "number" || typeof value === "string" ? value : undefined;
}

export function readSkillBlock(node: unknown): HostSkillBlock | undefined {
	if (!isObjectRecord(node)) return undefined;
	const sb: unknown = Reflect.get(node, "skillBlock");
	return isObjectRecord(sb) ? (sb as HostSkillBlock) : undefined;
}

export function isWalkableTurnContainer(node: Component): node is Container {
	return (
		node instanceof Container &&
		(node.constructor === Container ||
			node.constructor?.name === "Container" ||
			node.render === Container.prototype.render)
	);
}

export function isStandaloneSkillTurnComponent(
	node: Component,
): node is SkillInvocationMessageComponent {
	if (!(node instanceof SkillInvocationMessageComponent)) return false;
	const sb = readSkillBlock(node);
	return Boolean(sb?.name && !sb.userMessage);
}

export function isTurnComponent(node: Component): node is TurnCardComponent {
	return node instanceof UserMessageComponent || isStandaloneSkillTurnComponent(node);
}

/**
 * Finds the immediately preceding `SkillInvocationMessageComponent` (skipping `Spacer`)
 * so a `UserMessageComponent` mounted before branch hydration retains invoked skill metadata.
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

function appendMissingImagePills(joinedText: string, imageBlockCount: number): string {
	let existingImageMarkers = 0;
	let maxImageNumber = 0;
	for (const match of joinedText.matchAll(EXISTING_IMAGE_TOKEN_RE)) {
		existingImageMarkers += 1;
		const parsed = Number.parseInt(match[1] ?? match[2] ?? "0", 10);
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
	const hasSkills = skillExtraction.skills.length > 0;
	const rawUserBody = hasSkills ? skillExtraction.userText : prompt;
	const reconstructedBody = rawUserBody
		? (options.reconstructPrompt
				? options.reconstructPrompt(rawUserBody, { timestamp, messageId: id, entries, cwd: options.cwd })
				: rawUserBody) || rawUserBody
		: "";
	const userBodyText = sanitizeTurnText(reconstructedBody).trim();
	const reconstructedPrompt = hasSkills
		? composeSkillPreviewText(skillExtraction, userBodyText)
		: userBodyText || prompt;
	const previewText = hasSkills
		? reconstructedPrompt
		: extractSkillInvocations(reconstructedPrompt, { cwd: options.cwd }).previewText;

	return {
		id,
		ordinal,
		title: summarizeTurnTitle(previewText || prompt, ordinal),
		prompt,
		reconstructedPrompt,
		userBodyText,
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
 * Projects a session entry branch into canonical `BranchTurn` records purely in-process
 * with unified `userBodyText`, `reconstructedPrompt`, `skills`, `previewText`, `title`,
 * and `formattedTime`.
 */
export function projectBranchTurns(
	entries: readonly unknown[],
	options: TurnProjectionOptions = {},
): BranchTurn[] {
	return appendBranchTurns([], entries, entries, options);
}

function hasVisibleTurnCardContent(component: TurnCardComponent, precedingSkillTag?: string): boolean {
	return sanitizeTurnText(readRawComponentPrompt(component, precedingSkillTag)).trim().length > 0;
}

function collectMountedTurnCards(root: Component | undefined): MountedCardEntry[] {
	const mounted: MountedCardEntry[] = [];
	const visit = (node: Component | undefined): void => {
		if (!node) return;
		if (isTurnComponent(node)) {
			if (hasVisibleTurnCardContent(node)) {
				mounted.push({ component: node });
			}
			return;
		}
		if (!isWalkableTurnContainer(node)) return;
		for (let idx = 0; idx < node.children.length; idx += 1) {
			const child = node.children[idx]!;
			if (isTurnComponent(child)) {
				const precedingSkillTag =
					child instanceof UserMessageComponent
						? findPrecedingSkillBlockTag(node.children, idx)
						: undefined;
				if (hasVisibleTurnCardContent(child, precedingSkillTag)) {
					mounted.push({ component: child, precedingSkillTag });
				}
			} else if (isWalkableTurnContainer(child)) {
				visit(child);
			}
		}
	};
	visit(root);
	return mounted;
}

export interface AlignedTurnMatch<T extends { readonly component: TurnCardComponent }> {
	readonly turn: BranchTurn;
	readonly index: number;
	readonly mounted?: T;
}

function indexMountedItemsById<T extends { readonly component: TurnCardComponent }>(
	branchTurns: readonly BranchTurn[],
	mountedItems: readonly T[],
): { readonly byId: Map<string, T>; readonly used: Set<T> } {
	const branchIds = new Set(branchTurns.map((turn) => turn.id));
	const byId = new Map<string, T>();
	const used = new Set<T>();
	for (const item of mountedItems) {
		const rawId: unknown = Reflect.get(item.component, "messageId");
		if (rawId === undefined || rawId === null) continue;
		const idStr = String(rawId);
		if (branchIds.has(idStr) && !byId.has(idStr)) {
			byId.set(idStr, item);
			used.add(item);
		}
	}
	return { byId, used };
}

/**
 * Aligns canonical branch turns with mounted turn components by explicit `messageId` first,
 * falling back to tail-offset alignment across compaction and projecting excess mounted cards.
 */
export function alignTurnsWithMounted<T extends { readonly component: TurnCardComponent }>(
	branchTurns: readonly BranchTurn[],
	mountedItems: readonly T[],
	projectMounted: (item: T, ordinal: number) => BranchTurn,
): AlignedTurnMatch<T>[] {
	if (branchTurns.length === 0 && mountedItems.length > 0) {
		return mountedItems.map((item, idx) => ({
			turn: projectMounted(item, idx + 1),
			index: idx,
			mounted: item,
		}));
	}
	if (mountedItems.length > branchTurns.length) {
		const aligned: AlignedTurnMatch<T>[] = branchTurns.map((turn, idx) => ({
			turn,
			index: idx,
			mounted: mountedItems[idx],
		}));
		for (let mIdx = branchTurns.length; mIdx < mountedItems.length; mIdx += 1) {
			const item = mountedItems[mIdx]!;
			aligned.push({ turn: projectMounted(item, mIdx + 1), index: mIdx, mounted: item });
		}
		return aligned;
	}

	const { byId, used } = indexMountedItemsById(branchTurns, mountedItems);
	const tailOffset = Math.max(0, branchTurns.length - mountedItems.length);
	return branchTurns.map((turn, tIdx) => {
		let matched = byId.get(turn.id);
		if (!matched) {
			const mIdx = tIdx - tailOffset;
			const candidate = mIdx >= 0 && mIdx < mountedItems.length ? mountedItems[mIdx] : undefined;
			if (candidate && (byId.size === 0 || !used.has(candidate))) {
				matched = candidate;
			}
		}
		return { turn, index: tIdx, mounted: matched };
	});
}

function buildComponentTurnMap(
	branchTurns: readonly BranchTurn[],
	mountedCards: readonly MountedCardEntry[],
	projectMounted: (entry: MountedCardEntry, ordinal: number) => BranchTurn,
): Map<TurnCardComponent, BranchTurn> {
	const map = new Map<TurnCardComponent, BranchTurn>();
	if (mountedCards.length === 0) return map;
	for (const match of alignTurnsWithMounted(branchTurns, mountedCards, projectMounted)) {
		if (match.mounted) {
			map.set(match.mounted.component, match.turn);
		}
	}
	return map;
}

interface ChatRootSnapshot {
	readonly length: number;
	readonly first: unknown;
	readonly last: unknown;
}

function readChatRootSnapshot(root: Component | undefined): ChatRootSnapshot {
	if (!(root instanceof Container)) {
		return { length: -1, first: undefined, last: undefined };
	}
	const { children } = root;
	return {
		length: children.length,
		first: children[0],
		last: children[children.length - 1],
	};
}

function matchesChatRootSnapshot(
	cached: ChatRootSnapshot | undefined,
	next: ChatRootSnapshot,
): boolean {
	return Boolean(
		cached &&
			cached.length === next.length &&
			cached.first === next.first &&
			cached.last === next.last,
	);
}

function readRawComponentPrompt(component: TurnCardComponent, precedingSkillTag?: string): string {
	if (isStandaloneSkillTurnComponent(component)) {
		const sb = readSkillBlock(component);
		return sb ? serializeSkillBlockTag(sb) : "";
	}
	const rawText: unknown = Reflect.get(component, "text");
	const baseText = typeof rawText === "string" ? rawText : "";
	if (!precedingSkillTag) return baseText;
	return baseText ? `${precedingSkillTag}\n\n${baseText}` : precedingSkillTag;
}

function countSharedEntryPrefix(a: readonly unknown[], b: readonly unknown[]): number {
	const limit = Math.min(a.length, b.length);
	let same = 0;
	while (same < limit && a[same] === b[same]) {
		same += 1;
	}
	return same;
}

class InProcessTurnSession implements TurnSession {
	private readonly options: TurnSessionOptions;
	private seenEntries: readonly unknown[] = [];
	private seenEntriesRef: readonly unknown[] | undefined;
	private committedTurns: BranchTurn[] = [];
	private combinedTurns: readonly BranchTurn[] = [];
	private pendingUser: PendingUserRecord | undefined;
	private pendingTurn: BranchTurn | undefined;
	private pendingProjectedVersion = -1;
	private branchVersion = 0;
	private lastBranchConfigVersion = -1;
	private lastBranchReconstructVersion = -1;
	private lastBranchPassId = -1;
	private lastBranchSignature: string | undefined;
	private lastBranchSnapshot: readonly unknown[] = [];

	private cachedChatRoot: Component | undefined;
	private cachedMapVersion = -1;
	private cachedPrimarySnapshot: ChatRootSnapshot | undefined;
	private cachedAltSnapshot: ChatRootSnapshot | undefined;
	private cachedMountedCards: readonly MountedCardEntry[] = [];
	private cachedComponentMap = new Map<TurnCardComponent, BranchTurn>();

	constructor(options: TurnSessionOptions) {
		this.options = options;
	}

	getVersion(): number {
		this.getBranchTurns();
		return this.branchVersion;
	}

	resolveProjectionOptions(): TurnProjectionOptions {
		return {
			reconstructPrompt: this.options.reconstructPrompt,
			cwd: this.options.cwd,
			timestampMode: this.options.getTimestampFormat?.() ?? "datetime",
		};
	}

	readBranchForCurrentPass(): readonly unknown[] {
		const passId = this.options.getRenderPassId?.() ?? 0;
		if (passId > 0 && passId === this.lastBranchPassId) {
			return this.lastBranchSnapshot;
		}
		const signature = this.options.getBranchSignature?.();
		if (signature !== undefined && signature === this.lastBranchSignature) {
			if (passId > 0) {
				this.lastBranchPassId = passId;
			}
			return this.lastBranchSnapshot;
		}
		const branch = this.options.getBranch() ?? [];
		if (signature !== undefined) {
			this.lastBranchSignature = signature;
			this.lastBranchSnapshot = branch;
		}
		if (passId > 0) {
			this.lastBranchPassId = passId;
			this.lastBranchSnapshot = branch;
		}
		return branch;
	}

	private readConfigVersion(): number {
		return this.options.getConfigVersion?.() ?? 0;
	}

	private readReconstructVersion(): number {
		return this.options.getReconstructVersion?.() ?? 0;
	}

	private refreshCommittedTurns(): { readonly branch: readonly unknown[]; readonly changed: boolean } {
		const branch = this.readBranchForCurrentPass();
		const configVersion = this.readConfigVersion();
		const reconstructVersion = this.readReconstructVersion();
		const versionsUnchanged =
			configVersion === this.lastBranchConfigVersion &&
			reconstructVersion === this.lastBranchReconstructVersion;

		if (
			versionsUnchanged &&
			branch === this.seenEntriesRef &&
			branch.length === this.seenEntries.length
		) {
			return { branch, changed: false };
		}

		const same = countSharedEntryPrefix(this.seenEntries, branch);
		if (same === this.seenEntries.length && branch.length === this.seenEntries.length && versionsUnchanged) {
			this.seenEntriesRef = branch;
			return { branch, changed: false };
		}

		const projectionOptions = this.resolveProjectionOptions();
		if (same === this.seenEntries.length && branch.length > this.seenEntries.length && versionsUnchanged) {
			this.committedTurns = appendBranchTurns(
				this.committedTurns.slice(),
				branch.slice(this.seenEntries.length),
				branch,
				projectionOptions,
			);
		} else {
			this.committedTurns = appendBranchTurns([], branch, branch, projectionOptions);
		}
		this.seenEntries = branch.slice();
		this.seenEntriesRef = branch;
		this.lastBranchConfigVersion = configVersion;
		/* Record version after projection so initial registry hydration does not force a redundant pass */
		this.lastBranchReconstructVersion = this.readReconstructVersion();
		this.pendingTurn = undefined;
		return { branch, changed: true };
	}

	getBranchTurns(): readonly BranchTurn[] {
		const { branch, changed } = this.refreshCommittedTurns();
		let dirty = changed;

		if (this.pendingUser && this.committedTurns.length > this.pendingUser.baseCommittedCount) {
			this.pendingUser = undefined;
			this.pendingTurn = undefined;
			dirty = true;
		}

		if (!this.pendingUser) {
			if (dirty || this.combinedTurns !== this.committedTurns) {
				this.combinedTurns = this.committedTurns;
				this.branchVersion += 1;
			}
			return this.combinedTurns;
		}

		if (!this.pendingTurn || dirty || this.pendingProjectedVersion !== this.branchVersion) {
			const ordinal = this.committedTurns.length + 1;
			const id = this.pendingUser.id ?? `pending-${ordinal}`;
			this.pendingTurn = projectTurnFields(
				{ id, ordinal, prompt: this.pendingUser.prompt, timestamp: this.pendingUser.timestamp },
				branch,
				this.resolveProjectionOptions(),
			);
			this.combinedTurns = [...this.committedTurns, this.pendingTurn];
			this.branchVersion += 1;
			this.pendingProjectedVersion = this.branchVersion;
		}

		return this.combinedTurns;
	}

	recordPendingUserMessage(message: unknown): void {
		if (!isObjectRecord(message) || message.role !== "user") return;
		const prompt = extractPromptVisibleText(message.content).trim();
		if (!prompt) return;

		this.lastBranchPassId = -1;
		this.refreshCommittedTurns();
		const rawId = message.id;
		const id = typeof rawId === "string" && rawId.trim() ? rawId.trim() : undefined;
		const timestamp = readOptionalTimestamp(message.timestamp) ?? Date.now();
		this.pendingUser = {
			id,
			prompt,
			timestamp,
			baseCommittedCount: this.committedTurns.length,
		};
		this.pendingTurn = undefined;
		this.branchVersion += 1;
	}

	clearPendingUserMessage(): void {
		if (!this.pendingUser && !this.pendingTurn) return;
		this.pendingUser = undefined;
		this.pendingTurn = undefined;
		this.lastBranchPassId = -1;
		this.branchVersion += 1;
	}

	invalidate(): void {
		this.lastBranchPassId = -1;
		this.lastBranchSignature = undefined;
		this.cachedMapVersion = -1;
		this.cachedPrimarySnapshot = undefined;
		this.cachedAltSnapshot = undefined;
		this.cachedMountedCards = [];
		this.cachedComponentMap.clear();
	}

	projectMountedComponent(
		component: TurnCardComponent,
		ordinal: number,
		precedingSkillTag?: string,
	): BranchTurn {
		const prompt = sanitizeTurnText(readRawComponentPrompt(component, precedingSkillTag)).trim();
		const rawId: unknown = Reflect.get(component, "messageId");
		const id = rawId !== undefined && rawId !== null ? String(rawId) : String(ordinal);
		const timestamp = readOptionalTimestamp(Reflect.get(component, "timestamp"));
		return projectTurnFields(
			{ id, ordinal, prompt, timestamp },
			this.readBranchForCurrentPass(),
			this.resolveProjectionOptions(),
		);
	}

	private hasValidComponentMap(
		chatRoot: Component | undefined,
		snapshot: ChatRootSnapshot,
		component: TurnCardComponent,
	): boolean {
		return (
			chatRoot === this.cachedChatRoot &&
			this.branchVersion === this.cachedMapVersion &&
			(matchesChatRootSnapshot(this.cachedPrimarySnapshot, snapshot) ||
				matchesChatRootSnapshot(this.cachedAltSnapshot, snapshot)) &&
			this.cachedComponentMap.has(component)
		);
	}

	private matchesCachedMountedCards(next: readonly MountedCardEntry[]): boolean {
		if (next.length !== this.cachedMountedCards.length) return false;
		for (let i = 0; i < next.length; i += 1) {
			const prev = this.cachedMountedCards[i]!;
			const cur = next[i]!;
			if (
				prev.component !== cur.component ||
				prev.precedingSkillTag !== cur.precedingSkillTag
			) {
				return false;
			}
		}
		return true;
	}

	resolveTurnForComponent(component: TurnCardComponent): BranchTurn | undefined {
		const turns = this.getBranchTurns();
		const chatRoot = this.options.getChatRoot?.();
		const snapshot = readChatRootSnapshot(chatRoot);

		if (this.hasValidComponentMap(chatRoot, snapshot, component)) {
			return this.cachedComponentMap.get(component);
		}

		const mountedCards = collectMountedTurnCards(chatRoot);
		if (
			chatRoot === this.cachedChatRoot &&
			this.branchVersion === this.cachedMapVersion &&
			mountedCards.length > 0 &&
			this.matchesCachedMountedCards(mountedCards)
		) {
			this.cachedAltSnapshot = snapshot;
		} else {
			this.cachedComponentMap = buildComponentTurnMap(turns, mountedCards, (entry, ordinal) =>
				this.projectMountedComponent(entry.component, ordinal, entry.precedingSkillTag),
			);
			this.cachedChatRoot = chatRoot;
			this.cachedMapVersion = this.branchVersion;
			this.cachedPrimarySnapshot = snapshot;
			this.cachedAltSnapshot = undefined;
			this.cachedMountedCards = mountedCards;
		}
		const map = this.cachedComponentMap;

		const direct = map.get(component);
		if (direct) return direct;

		const rawId: unknown = Reflect.get(component, "messageId");
		if (rawId !== undefined && rawId !== null) {
			const idStr = String(rawId);
			return turns.find((turn) => turn.id === idStr);
		}
		return undefined;
	}

	dispose(): void {
		this.pendingUser = undefined;
		this.pendingTurn = undefined;
		this.cachedMountedCards = [];
		this.cachedComponentMap.clear();
		this.cachedChatRoot = undefined;
		const slot = getActiveTurnSessionSlot();
		if (slot.current === this) {
			slot.current = undefined;
		}
	}
}

interface ActiveTurnSessionSlot {
	current?: TurnSession;
}

function getActiveTurnSessionSlot(): ActiveTurnSessionSlot {
	return getGlobalSlot<ActiveTurnSessionSlot>(ACTIVE_TURN_SESSION_KEY, () => ({}));
}

export function createTurnSession(options: TurnSessionOptions): TurnSession {
	return new InProcessTurnSession(options);
}

export function setActiveTurnSession(session: TurnSession | undefined): void {
	getActiveTurnSessionSlot().current = session;
}

export function resolveTurnForComponent(component: TurnCardComponent): BranchTurn | undefined {
	return getActiveTurnSessionSlot().current?.resolveTurnForComponent(component);
}
