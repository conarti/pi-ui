import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	Editor,
	fuzzyFilter,
	type AutocompleteItem,
	type AutocompleteProvider,
} from "@earendil-works/pi-tui";
import { themeBgRgb, themeFgRgb } from "../../shared/ansi.ts";
import { getComposerHooks, type ComposerEditorPort } from "../../shared/composer-port.ts";
import {
	findInlineSkillTokenSpans,
	getActiveSkillCatalog,
	type LoadedSkillSummary,
} from "../../shared/skill-tokens.ts";
import {
	resolveSkillChipColors,
	shortenSkillPath,
	type ParsedSkillInvocation,
} from "../../shared/turn-skill-format.ts";
import { toggleSkillPreviewPopup } from "../transcript/index.ts";
import type { AtomicTokenSpan } from "./composer-atomic-nav.ts";
import {
	hitTestComposerSpanAtMouse,
	type ComposerVisualLineEntry,
} from "./composer-draft-core.ts";
import { getActiveInteractiveMode } from "./session-queues.ts";

export interface EditingSkillTokenRange {
	readonly line: number;
	readonly start: number;
	readonly end: number;
}

export interface SlashTriggerMatch {
	readonly prefix: string;
	readonly query: string;
}

const POS0_SLASH_RE = /^\s*(\/([^\s/]*))$/u;
const INLINE_SLASH_RE = /(?:^|\s)(\/([^\s/]*))$/u;
const PATH_OR_URL_SLASH_RE = /(?:[^\s]\/[^\s]*|\/[^\s]*\/[^\s]*)$/u;
const SKILL_VALUE_PREFIX = "skill:";

function isObjectRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

export function isPositionZeroSlashContext(
	lines: readonly string[],
	cursorLine: number,
	cursorCol: number,
): SlashTriggerMatch | undefined {
	if (cursorLine !== 0) return undefined;
	const beforeCursor = (lines[0] ?? "").slice(0, cursorCol);
	const match = POS0_SLASH_RE.exec(beforeCursor);
	if (!match) return undefined;
	return { prefix: match[1] ?? "/", query: match[2] ?? "" };
}

export function matchesInlineSkillSlashContext(
	lines: readonly string[],
	cursorLine: number,
	cursorCol: number,
): SlashTriggerMatch | undefined {
	if (isPositionZeroSlashContext(lines, cursorLine, cursorCol)) return undefined;
	const beforeCursor = (lines[cursorLine] ?? "").slice(0, cursorCol);
	const match = INLINE_SLASH_RE.exec(beforeCursor);
	if (!match) return undefined;
	return { prefix: match[1] ?? "/", query: match[2] ?? "" };
}

function isPathOrUrlSlashContext(beforeCursor: string): boolean {
	return PATH_OR_URL_SLASH_RE.test(beforeCursor);
}

function readHostEnableSkillCommands(baseProvider?: AutocompleteProvider): boolean {
	const mode = getActiveInteractiveMode();
	const settingsMgr = isObjectRecord(mode) ? Reflect.get(mode, "settingsManager") : undefined;
	const getter = isObjectRecord(settingsMgr)
		? Reflect.get(settingsMgr, "getEnableSkillCommands")
		: undefined;
	if (typeof getter === "function") {
		return Boolean(Reflect.apply(getter, settingsMgr, []));
	}
	/* Fallback before first InteractiveMode hook capture: check if baseProvider carries any skill: commands */
	const catalog = getActiveSkillCatalog();
	if (catalog.skillsByName.size > 0 && isObjectRecord(baseProvider)) {
		const commands = Reflect.get(baseProvider, "commands");
		if (Array.isArray(commands)) {
			const hasAnySkillCmd = commands.some(
				(cmd) =>
					isObjectRecord(cmd) &&
					typeof cmd.name === "string" &&
					cmd.name.startsWith(SKILL_VALUE_PREFIX),
			);
			return hasAnySkillCmd;
		}
	}
	return true;
}

export function isSkillCommandsAutocompleteEnabled(baseProvider?: AutocompleteProvider): boolean {
	return readHostEnableSkillCommands(baseProvider);
}

function filterSkillSuggestions(
	skills: readonly LoadedSkillSummary[],
	rawQuery: string,
): AutocompleteItem[] {
	const query = rawQuery.trim();
	const strippedQuery = query.toLowerCase().startsWith(SKILL_VALUE_PREFIX)
		? query.slice(SKILL_VALUE_PREFIX.length)
		: query;

	const matched = !strippedQuery
		? [...skills]
		: fuzzyFilter([...skills], strippedQuery, (skill) => `${skill.name} skill:${skill.name}`);

	return matched.map((skill) => ({
		value: `${SKILL_VALUE_PREFIX}${skill.name}`,
		label: skill.name,
		...(skill.description ? { description: skill.description } : {}),
	}));
}

function cleanPositionZeroSkillItems(
	baseItems: readonly AutocompleteItem[],
	query: string,
	skillsEnabled: boolean,
): AutocompleteItem[] {
	const out: AutocompleteItem[] = [];
	const seenSkillNames = new Set<string>();

	for (const item of baseItems) {
		if (item.value.startsWith(SKILL_VALUE_PREFIX)) {
			if (!skillsEnabled) continue;
			const name = item.value.slice(SKILL_VALUE_PREFIX.length);
			seenSkillNames.add(name);
			out.push({
				...item,
				label: name,
			});
		} else {
			out.push(item);
		}
	}

	if (skillsEnabled) {
		const skills = [...getActiveSkillCatalog().skillsByName.values()];
		for (const candidate of filterSkillSuggestions(skills, query)) {
			const name = candidate.value.slice(SKILL_VALUE_PREFIX.length);
			if (seenSkillNames.has(name)) continue;
			seenSkillNames.add(name);
			out.push(candidate);
		}
	}

	return out;
}

function applySkillCompletion(
	lines: string[],
	cursorLine: number,
	cursorCol: number,
	skillName: string,
	prefix: string,
): { lines: string[]; cursorLine: number; cursorCol: number } {
	const line = lines[cursorLine] ?? "";
	const prefixStart = Math.max(0, cursorCol - prefix.length);
	const beforePrefix = line.slice(0, prefixStart);
	const afterCursor = line.slice(cursorCol);

	const atPositionZero = cursorLine === 0 && beforePrefix.trim().length === 0;
	const colliding =
		atPositionZero && getActiveSkillCatalog().collidingCommandNames.has(skillName);
	const logicalToken = colliding ? `/skill:${skillName}` : `/${skillName}`;
	const hasTrailingSpace = afterCursor.startsWith(" ");
	const inserted = hasTrailingSpace ? logicalToken : `${logicalToken} `;
	const nextLines = [...lines];
	nextLines[cursorLine] = `${beforePrefix}${inserted}${afterCursor}`;
	return {
		lines: nextLines,
		cursorLine,
		cursorCol: prefixStart + logicalToken.length + 1,
	};
}

export function createSkillAwareAutocompleteProvider(
	baseProvider: AutocompleteProvider,
): AutocompleteProvider {
	return {
		get triggerCharacters() {
			return baseProvider.triggerCharacters;
		},

		async getSuggestions(lines, cursorLine, cursorCol, options) {
			const beforeCursor = (lines[cursorLine] ?? "").slice(0, cursorCol);
			const skillsEnabled = isSkillCommandsAutocompleteEnabled(baseProvider);

			const pos0 = isPositionZeroSlashContext(lines, cursorLine, cursorCol);
			if (pos0) {
				const baseRes = await baseProvider.getSuggestions(lines, cursorLine, cursorCol, options);
				const items = cleanPositionZeroSkillItems(baseRes?.items ?? [], pos0.query, skillsEnabled);
				if (items.length === 0) return null;
				return { prefix: baseRes?.prefix ?? pos0.prefix, items };
			}

			const inline = matchesInlineSkillSlashContext(lines, cursorLine, cursorCol);
			if (inline) {
				if (!skillsEnabled) {
					return options.force
						? baseProvider.getSuggestions(lines, cursorLine, cursorCol, options)
						: null;
				}
				const skills = [...getActiveSkillCatalog().skillsByName.values()];
				const items = filterSkillSuggestions(skills, inline.query);
				if (items.length > 0) {
					return { prefix: inline.prefix, items };
				}
				return options.force
					? baseProvider.getSuggestions(lines, cursorLine, cursorCol, options)
					: null;
			}

			if (!options.force && isPathOrUrlSlashContext(beforeCursor)) {
				return null;
			}

			return baseProvider.getSuggestions(lines, cursorLine, cursorCol, options);
		},

		applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
			if (item.value.startsWith(SKILL_VALUE_PREFIX)) {
				const skillName = item.value.slice(SKILL_VALUE_PREFIX.length);
				return applySkillCompletion(lines, cursorLine, cursorCol, skillName, prefix);
			}
			return baseProvider.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
		},

		shouldTriggerFileCompletion: baseProvider.shouldTriggerFileCompletion
			? (lines, cursorLine, cursorCol) =>
					baseProvider.shouldTriggerFileCompletion!(lines, cursorLine, cursorCol)
			: undefined,
	};
}

function isAutocompleteItem(value: unknown): value is AutocompleteItem {
	return isObjectRecord(value) && typeof value.value === "string" && typeof value.label === "string";
}

function readSelectedAutocompleteItem(editor: object): AutocompleteItem | undefined {
	const state: unknown = Reflect.get(editor, "autocompleteState");
	const list: unknown = Reflect.get(editor, "autocompleteList");
	if (!state || !isObjectRecord(list)) return undefined;
	const getSelected = Reflect.get(list, "getSelectedItem");
	if (typeof getSelected !== "function") return undefined;
	const selected: unknown = Reflect.apply(getSelected, list, []);
	return isAutocompleteItem(selected) ? selected : undefined;
}

export function isSelectedAutocompleteItemSkill(editor: object): boolean {
	const selected = readSelectedAutocompleteItem(editor);
	return Boolean(selected && selected.value.startsWith(SKILL_VALUE_PREFIX));
}

function applyAutocompleteSelectionDirectly(editor: object): boolean {
	const list: unknown = Reflect.get(editor, "autocompleteList");
	const selected = readSelectedAutocompleteItem(editor);
	if (!selected || !isObjectRecord(list)) return false;

	const onSelect = Reflect.get(list, "onSelect");
	if (typeof onSelect === "function") {
		Reflect.apply(onSelect, list, [selected]);
		return true;
	}

	const applyFn: unknown = Reflect.get(Editor.prototype, "applySelectedCompletion");
	if (typeof applyFn === "function") {
		return Boolean(Reflect.apply(applyFn, editor, []));
	}

	const provider = getEditorAutocompleteProvider(editor);
	const state: unknown = Reflect.get(editor, "state");
	if (
		!provider ||
		!isObjectRecord(state) ||
		!Array.isArray(state.lines) ||
		typeof state.cursorLine !== "number" ||
		typeof state.cursorCol !== "number"
	) {
		return false;
	}
	const prefix = String(Reflect.get(editor, "autocompletePrefix") ?? "");
	const pushUndo: unknown = Reflect.get(editor, "pushUndoSnapshot");
	if (typeof pushUndo === "function") Reflect.apply(pushUndo, editor, []);
	Reflect.set(editor, "lastAction", null);
	const result = provider.applyCompletion(
		state.lines as string[],
		state.cursorLine,
		state.cursorCol,
		selected,
		prefix,
	);
	state.lines = result.lines;
	state.cursorLine = result.cursorLine;
	const setCursorCol: unknown = Reflect.get(editor, "setCursorCol");
	if (typeof setCursorCol === "function") Reflect.apply(setCursorCol, editor, [result.cursorCol]);
	else state.cursorCol = result.cursorCol;
	const cancelAc: unknown = Reflect.get(editor, "cancelAutocomplete");
	if (typeof cancelAc === "function") Reflect.apply(cancelAc, editor, []);
	return true;
}

export function applySelectedSkillAutocomplete(editor: object): boolean {
	return applyAutocompleteSelectionDirectly(editor);
}

export function triggerComposerAutocomplete(editor: object): void {
	const fn: unknown = Reflect.get(Editor.prototype, "tryTriggerAutocomplete");
	if (typeof fn === "function") {
		Reflect.apply(fn, editor, [false]);
	}
}

function isAutocompleteProvider(value: unknown): value is AutocompleteProvider {
	return (
		isObjectRecord(value) &&
		typeof value.getSuggestions === "function" &&
		typeof value.applyCompletion === "function"
	);
}

export function getEditorAutocompleteProvider(editor: object): AutocompleteProvider | undefined {
	const raw: unknown = Reflect.get(editor, "autocompleteProvider");
	return isAutocompleteProvider(raw) ? raw : undefined;
}

function isPositionZeroCommandSubmitContext(editor: object): boolean {
	const state: unknown = Reflect.get(editor, "state");
	const prefix = String(Reflect.get(editor, "autocompletePrefix") ?? "");
	if (
		!isObjectRecord(state) ||
		!Array.isArray(state.lines) ||
		typeof state.cursorLine !== "number" ||
		typeof state.cursorCol !== "number"
	) {
		return false;
	}
	const beforeCursor = String(state.lines[state.cursorLine] ?? "").slice(0, state.cursorCol);
	return (
		state.cursorLine === 0 &&
		prefix.startsWith("/") &&
		beforeCursor.trimStart().startsWith("/") &&
		!beforeCursor.trimStart().includes(" ")
	);
}

export function confirmSkillAwareComposerAutocomplete(params: {
	readonly editor: object;
	readonly clearEditingSkillToken: () => void;
	readonly notifyChange: () => void;
	readonly allowBaseConfirm?: boolean;
}): "none" | "applied" | "submit" {
	params.clearEditingSkillToken();
	if (isSelectedAutocompleteItemSkill(params.editor)) {
		if (!applySelectedSkillAutocomplete(params.editor)) return "none";
		params.notifyChange();
		return "applied";
	}
	if (!params.allowBaseConfirm) return "none";
	const confirmFn: unknown = Reflect.get(Editor.prototype, "confirmAutocomplete");
	if (typeof confirmFn === "function") {
		const res: unknown = Reflect.apply(confirmFn, params.editor, []);
		return res === "applied" || res === "submit" ? res : "none";
	}
	const submitsCommand = isPositionZeroCommandSubmitContext(params.editor);
	if (!applyAutocompleteSelectionDirectly(params.editor)) return "none";
	if (submitsCommand) return "submit";
	params.notifyChange();
	return "applied";
}

export function isTypingOrBackspaceForSkillToken(
	data: string,
	isDeleteBackward: boolean,
): boolean {
	if (isDeleteBackward) return true;
	return !data.startsWith("\x1b") && data.length > 0 && data !== "\r" && data !== "\n" && data !== "\t";
}

export function computeNextEditingSkillToken(params: {
	readonly editor: object;
	readonly lines: readonly string[];
	readonly cursorLine: number;
	readonly cursorCol: number;
	readonly current: EditingSkillTokenRange | undefined;
	readonly wasTypingInput: boolean;
	readonly isShowingAutocomplete: boolean;
}): EditingSkillTokenRange | undefined {
	const { editor, lines, cursorLine, cursorCol, current, wasTypingInput, isShowingAutocomplete } =
		params;
	let next = current;
	if (wasTypingInput) {
		next = findUnfinishedSkillTokenAtCaret(lines[cursorLine] ?? "", cursorLine, cursorCol);
	} else if (
		current &&
		(cursorLine !== current.line || cursorCol < current.start || cursorCol > current.end)
	) {
		next = undefined;
	}
	if (
		wasTypingInput &&
		!isShowingAutocomplete &&
		matchesInlineSkillSlashContext(lines, cursorLine, cursorCol) &&
		isSkillCommandsAutocompleteEnabled(getEditorAutocompleteProvider(editor))
	) {
		triggerComposerAutocomplete(editor);
	}
	return next;
}

export function findCrystallizedComposerSkillSpans(
	line: string,
	lineIndex: number | undefined,
	editingToken: EditingSkillTokenRange | undefined,
): readonly AtomicTokenSpan[] {
	if (!line || !line.includes("/")) return [];
	const catalog = getActiveSkillCatalog();
	if (catalog.skillsByName.size === 0) return [];
	const spans = findInlineSkillTokenSpans(line, {
		knownSkillNames: new Set(catalog.skillsByName.keys()),
		collidingCommandNames: catalog.collidingCommandNames,
		skipCodeFences: false,
		skipSkillTags: false,
		excludePos0Collisions: lineIndex === 0,
	});
	if (spans.length === 0) return [];
	return spans
		.filter(
			(span) =>
				!(
					editingToken &&
					(lineIndex === undefined || editingToken.line === lineIndex) &&
					span.start === editingToken.start &&
					span.end === editingToken.end
				),
		)
		.map((span) => ({ start: span.start, end: span.end }));
}

export function findUnfinishedSkillTokenAtCaret(
	line: string,
	lineIndex: number,
	cursorCol: number,
): EditingSkillTokenRange | undefined {
	if (!line || !line.includes("/")) return undefined;
	const catalog = getActiveSkillCatalog();
	if (catalog.skillsByName.size === 0) return undefined;
	const spans = findInlineSkillTokenSpans(line, {
		knownSkillNames: new Set(catalog.skillsByName.keys()),
		collidingCommandNames: catalog.collidingCommandNames,
		skipCodeFences: false,
		skipSkillTags: false,
		excludePos0Collisions: lineIndex === 0,
	});
	for (const span of spans) {
		const followedByWs = span.end < line.length && /\s/u.test(line[span.end]!);
		if (span.start <= cursorCol && cursorCol <= span.end && !followedByWs) {
			return { line: lineIndex, start: span.start, end: span.end };
		}
	}
	return undefined;
}

export function mergeSortedAtomicTokenSpans(
	promptSpans: ReadonlyArray<AtomicTokenSpan> | undefined,
	skillSpans: ReadonlyArray<AtomicTokenSpan>,
): AtomicTokenSpan[] {
	if (!promptSpans || promptSpans.length === 0) return [...skillSpans];
	if (skillSpans.length === 0) return [...promptSpans];
	const merged: AtomicTokenSpan[] = [...promptSpans];
	for (const skillSpan of skillSpans) {
		const overlaps = promptSpans.some(
			(ps) => skillSpan.start < ps.end && skillSpan.end > ps.start,
		);
		if (!overlaps) merged.push(skillSpan);
	}
	merged.sort((a, b) => a.start - b.start);
	return merged;
}

export function resolveComposerSkillTokenName(token: string): string | undefined {
	if (!token.startsWith("/")) return undefined;
	const afterSlash = token.slice(1);
	const name = afterSlash.startsWith(SKILL_VALUE_PREFIX)
		? afterSlash.slice(SKILL_VALUE_PREFIX.length)
		: afterSlash;
	if (!name) return undefined;
	return getActiveSkillCatalog().skillsByName.has(name) ? name : undefined;
}

export function styleComposerSkillToken(params: {
	readonly text: string;
	readonly token: string;
	readonly theme: Theme;
	readonly active: boolean;
}): string {
	const { text, token, theme, active } = params;
	const { bg, fg } = resolveSkillChipColors(theme, active);

	let display = text;
	if (text === token && token.startsWith("/skill:")) {
		const clean = `/${token.slice(7)}`;
		if (clean.length <= text.length) {
			const padTotal = text.length - clean.length;
			const padLeft = padTotal >= 2 ? 1 : 0;
			const padRight = padTotal - padLeft;
			display = `${" ".repeat(padLeft)}${clean}${" ".repeat(padRight)}`;
		}
	}

	return themeBgRgb(theme, bg, themeFgRgb(theme, fg, display));
}

export interface ClickedComposerSkillChip {
	readonly skill: ParsedSkillInvocation;
	readonly lineIndex: number;
	readonly start: number;
	readonly end: number;
}

export function hitTestComposerSkillChipClick(params: {
	readonly mouseX: number;
	readonly mouseY: number;
	readonly leftOffset: number;
	readonly visibleRows: number;
	readonly scrollOffset: number;
	readonly lines: readonly string[];
	readonly visualLines: readonly ComposerVisualLineEntry[];
	readonly editingToken: EditingSkillTokenRange | undefined;
	readonly cwd: string;
}): ClickedComposerSkillChip | undefined {
	const {
		mouseX,
		mouseY,
		leftOffset,
		visibleRows,
		scrollOffset,
		lines,
		visualLines,
		editingToken,
		cwd,
	} = params;
	const vl = visualLines[scrollOffset + (mouseY - 1)];
	if (!vl) return undefined;
	const hit = hitTestComposerSpanAtMouse({
		mouseX,
		mouseY,
		leftOffset,
		visibleRows,
		scrollOffset,
		lines,
		visualLines,
		findSpans: (logicalLine) =>
			findCrystallizedComposerSkillSpans(logicalLine, vl.logicalLine, editingToken),
	});
	if (!hit) return undefined;
	const token = (lines[vl.logicalLine] ?? "").slice(hit.span.start, hit.span.end);
	const skillName = resolveComposerSkillTokenName(token);
	if (!skillName) return undefined;
	const summary = getActiveSkillCatalog().skillsByName.get(skillName);
	if (!summary) return undefined;
	return {
		lineIndex: vl.logicalLine,
		start: hit.span.start,
		end: hit.span.end,
		skill: {
			id: `composer-skill:${vl.logicalLine}:${hit.span.start}:${skillName}`,
			name: skillName,
			location: summary.filePath || undefined,
			shortLocation: shortenSkillPath(summary.filePath, cwd),
			body: "",
			lineCount: 0,
		},
	};
}

export function computeRemoveComposerSkillChipEdit(
	lines: readonly string[],
	lineIndex: number,
	start: number,
	end: number,
): { readonly nextLines: string[]; readonly nextCursorCol: number } | undefined {
	const line = lines[lineIndex];
	if (line === undefined || start < 0 || end > line.length || start >= end) return undefined;
	const hasLeadSpace = start > 0 && line[start - 1] === " ";
	const hasTrailSpace = end < line.length && line[end] === " ";
	const nextLines = [...lines];
	if (hasTrailSpace) {
		nextLines[lineIndex] = `${line.slice(0, start)}${line.slice(end + 1)}`;
		return { nextLines, nextCursorCol: start };
	}
	if (hasLeadSpace) {
		nextLines[lineIndex] = `${line.slice(0, start - 1)}${line.slice(end)}`;
		return { nextLines, nextCursorCol: start - 1 };
	}
	nextLines[lineIndex] = `${line.slice(0, start)}${line.slice(end)}`;
	return { nextLines, nextCursorCol: start };
}

export function tryHandleComposerSkillChipClick(params: {
	readonly editor: ComposerEditorPort;
	readonly event: {
		readonly type: string;
		readonly button?: string;
		readonly x: number;
		readonly y: number;
		readonly screenX?: number;
		readonly screenY?: number;
	};
	readonly leftOffset: number;
	readonly visibleRows: number;
	readonly scrollOffset: number;
	readonly lines: readonly string[];
	readonly visualLines: readonly ComposerVisualLineEntry[];
	readonly editingToken: EditingSkillTokenRange | undefined;
	readonly cwd: string;
	readonly onRemoveSpan: (
		nextLines: string[],
		lineIndex: number,
		nextCursorCol: number,
		undoSnapshot: unknown,
	) => void;
}): "press" | "click" | false {
	const isLeftPressOrClick =
		params.event.button === "left" &&
		(params.event.type === "press" || params.event.type === "click");
	if (!isLeftPressOrClick || params.editor.isShowingAutocomplete()) {
		return false;
	}
	const hit = hitTestComposerSkillChipClick({
		mouseX: params.event.x,
		mouseY: params.event.y,
		leftOffset: params.leftOffset,
		visibleRows: params.visibleRows,
		scrollOffset: params.scrollOffset,
		lines: params.lines,
		visualLines: params.visualLines,
		editingToken: params.editingToken,
		cwd: params.cwd,
	});
	if (!hit) return false;
	if (params.event.type === "press") return "press";
	toggleSkillPreviewPopup(
		hit.skill,
		params.event.screenX ?? params.event.x,
		params.event.screenY ?? params.event.y,
		{
			onRemove: () => {
				const edit = computeRemoveComposerSkillChipEdit(
					params.editor.getLines(),
					hit.lineIndex,
					hit.start,
					hit.end,
				);
				if (!edit) return;
				params.onRemoveSpan(
					edit.nextLines,
					hit.lineIndex,
					edit.nextCursorCol,
					getComposerHooks()?.captureUndoState?.(params.editor),
				);
			},
		},
	);
	return "click";
}
