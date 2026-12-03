import {
	InteractiveMode,
	SessionSelectorComponent,
	TreeSelectorComponent,
	UserMessageSelectorComponent,
	type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { getActiveGlobalTheme } from "../../shared/ansi.ts";
import { getActiveHostRuntime } from "../../shared/host-runtime.ts";
import { hookMethod } from "../../shared/runtime-hooks.ts";
import { extractSkillInvocations } from "../../shared/turn-skill-format.ts";
import { reconstructTurnPromptText } from "../prompt-chips/index.ts";

function isObjectRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function readSelectorSessionContext(self: unknown): {
	readonly cwd: string;
	readonly entries: readonly SessionEntry[];
} {
	const sm = isObjectRecord(self) ? Reflect.get(self, "sessionManager") : undefined;
	const getCwd = isObjectRecord(sm) ? Reflect.get(sm, "getCwd") : undefined;
	const getEntries = isObjectRecord(sm) ? Reflect.get(sm, "getEntries") : undefined;
	const rawCwd = typeof getCwd === "function" ? Reflect.apply(getCwd, sm, []) : undefined;
	const rawEntries =
		typeof getEntries === "function" ? Reflect.apply(getEntries, sm, []) : undefined;
	return {
		cwd:
			typeof rawCwd === "string" && rawCwd
				? rawCwd
				: (getActiveHostRuntime()?.ctx.cwd ?? process.cwd()),
		entries: Array.isArray(rawEntries) ? (rawEntries as readonly SessionEntry[]) : [],
	};
}

function sanitizeForkSelectorMessages(
	comp: UserMessageSelectorComponent,
	entries: readonly SessionEntry[],
	cwd: string,
): void {
	const getList = Reflect.get(comp, "getMessageList");
	const msgList =
		typeof getList === "function"
			? Reflect.apply(getList, comp, [])
			: Reflect.get(comp, "messageList");
	const messages = isObjectRecord(msgList) ? Reflect.get(msgList, "messages") : undefined;
	if (!Array.isArray(messages)) return;

	for (const item of messages) {
		if (!isObjectRecord(item) || typeof item.text !== "string") continue;
		item.text = reconstructTurnPromptText(item.text, {
			messageId: item.id !== undefined ? String(item.id) : undefined,
			entries,
			cwd,
		});
	}
}

function extractTreeContentText(treeList: Record<string, unknown>, content: unknown): string {
	const extract = Reflect.get(treeList, "extractFullContent");
	if (typeof extract !== "function") return "";
	return String(Reflect.apply(extract, treeList, [content]) ?? "");
}

function formatSanitizedTreeEntryRow(
	treeList: Record<string, unknown>,
	node: unknown,
	isSelected: boolean,
	entries: readonly SessionEntry[],
	cwd: string,
): string | undefined {
	const entry = isObjectRecord(node) ? Reflect.get(node, "entry") : undefined;
	if (!isObjectRecord(entry)) return undefined;
	const theme = getActiveGlobalTheme();

	if (entry.type === "message" && isObjectRecord(entry.message) && entry.message.role === "user") {
		const raw = extractTreeContentText(treeList, entry.message.content);
		if (!raw) return undefined;
		const tsRaw = entry.message.timestamp ?? entry.timestamp;
		const timestamp =
			typeof tsRaw === "number" || typeof tsRaw === "string" ? tsRaw : undefined;
		const clean = reconstructTurnPromptText(raw, {
			timestamp,
			messageId: entry.id !== undefined ? String(entry.id) : undefined,
			entries,
			cwd,
		})
			.replace(/[\n\t]+/g, " ")
			.trim();
		const row = theme.fg("accent", "user: ") + clean;
		return isSelected ? theme.bold(row) : row;
	}

	if (entry.type === "custom_message" && entry.customType === "skill") {
		const raw = extractTreeContentText(treeList, entry.content);
		const extracted = extractSkillInvocations(raw, { cwd });
		if (extracted.skills.length === 0) return undefined;
		const row =
			theme.fg("accent", "user: ") + extracted.previewText.replace(/[\n\t]+/g, " ").trim();
		return isSelected ? theme.bold(row) : row;
	}
	return undefined;
}

function patchTreeSelectorFormatters(
	comp: TreeSelectorComponent,
	entries: readonly SessionEntry[],
	cwd: string,
): void {
	const treeList = Reflect.get(comp, "treeList");
	if (!isObjectRecord(treeList)) return;

	const getDisplay = Reflect.get(treeList, "getEntryDisplayText");
	if (typeof getDisplay === "function") {
		const origDisplay = getDisplay.bind(treeList) as (node: unknown, selected: boolean) => string;
		Reflect.set(treeList, "getEntryDisplayText", (node: unknown, isSelected: boolean) => {
			return (
				formatSanitizedTreeEntryRow(treeList, node, isSelected, entries, cwd) ??
				origDisplay(node, isSelected)
			);
		});
	}

	const getCopy = Reflect.get(treeList, "getEntryCopyText");
	if (typeof getCopy === "function") {
		const origCopy = getCopy.bind(treeList) as (node: unknown) => unknown;
		Reflect.set(treeList, "getEntryCopyText", (node: unknown) => {
			const text = origCopy(node);
			if (typeof text === "string" && text.includes("<skill")) {
				const extracted = extractSkillInvocations(text, { cwd });
				if (extracted.skills.length > 0) return extracted.cleanCopyText;
			}
			return text;
		});
	}
}

function sanitizeSessionPreviewEntries(sessions: unknown, cwd: string): void {
	if (!Array.isArray(sessions)) return;
	for (const s of sessions) {
		if (!isObjectRecord(s) || s.name || typeof s.firstMessage !== "string") continue;
		if (s.firstMessage.includes("<skill") || s.firstMessage.includes("[Image #")) {
			s.firstMessage = reconstructTurnPromptText(s.firstMessage, { cwd });
		}
	}
}

function patchSessionSelectorPreviews(comp: SessionSelectorComponent, cwd: string): void {
	const sessionList = Reflect.get(comp, "sessionList");
	if (!isObjectRecord(sessionList)) return;
	const setSessions = Reflect.get(sessionList, "setSessions");
	if (typeof setSessions !== "function") return;

	sanitizeSessionPreviewEntries(Reflect.get(sessionList, "sessions"), cwd);
	const origSetSessions = setSessions.bind(sessionList) as (
		sessions: unknown,
		showCwd: boolean,
	) => unknown;
	Reflect.set(sessionList, "setSessions", (sessions: unknown, showCwd: boolean) => {
		sanitizeSessionPreviewEntries(sessions, cwd);
		return origSetSessions(sessions, showCwd);
	});
}

export function installHostSelectorPromptSanitizers(): void {
	const modeProto = InteractiveMode.prototype;
	if (!modeProto) return;

	hookMethod(
		modeProto,
		"showSelector",
		"transcript.cleanSelectorSkillAndChipPreviews",
		(self: unknown, args: unknown[], original: (...fnArgs: unknown[]) => unknown) => {
			const create = args[0];
			if (typeof create !== "function") return original.apply(self, args);

			const wrappedCreate = (done: () => void) => {
				const created = (create as (onDone: () => void) => unknown)(done);
				const comp = isObjectRecord(created) ? Reflect.get(created, "component") : undefined;
				const { cwd, entries } = readSelectorSessionContext(self);

				if (comp instanceof UserMessageSelectorComponent) {
					sanitizeForkSelectorMessages(comp, entries, cwd);
				} else if (comp instanceof TreeSelectorComponent) {
					patchTreeSelectorFormatters(comp, entries, cwd);
				} else if (comp instanceof SessionSelectorComponent) {
					patchSessionSelectorPreviews(comp, cwd);
				}
				return created;
			};
			return original.call(self, wrappedCreate);
		},
	);
}
