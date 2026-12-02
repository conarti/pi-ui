import { pathToFileURL } from "node:url";
import { getCapabilities, sliceByColumn, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import {
	classifyMarkdownLinkTarget,
	findFilePathSpansInLine,
	type InspectableLinkTarget,
} from "../../shared/link-targets.ts";

const LINK_OSC8_PREFIX = "\x1b]8;;conarti-link:";
const LINK_OSC8_CLOSE = "\x1b]8;;\x07";
const ANY_ESC_SEQ_RE =
	/^\x1b(?:\[[0-9;?]*[A-Za-z]|\][^\x07\x1b]*(?:\x07|\x1b\\)|_[^\x07\x1b]*(?:\x07|\x1b\\))/;

export interface BlockLinkHitMeta {
	readonly rowOffset: number;
	readonly xStart: number;
	readonly xEnd: number;
	readonly fromOsc8: boolean;
	readonly target: InspectableLinkTarget;
}

export interface ResolvedLinkHit {
	readonly y: number;
	readonly xStart: number;
	readonly xEnd: number;
	readonly fromOsc8: boolean;
	readonly target: InspectableLinkTarget;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

export function tagFilePathsInRenderedSlice(
	line: string,
	targets: InspectableLinkTarget[],
	cwd: string,
): string {
	if (line.includes("\x1b]8;")) return line;
	const spans = findFilePathSpansInLine(stripTerminalSequences(line), { cwd });
	if (spans.length === 0) return line;
	let out = "";
	let col = 0;
	for (const { xStart, xEnd, target } of spans) {
		out += sliceByColumn(line, col, xStart - col, true);
		const index = targets.push(target) - 1;
		out += `${LINK_OSC8_PREFIX}${index}\x07${sliceByColumn(line, xStart, xEnd - xStart, true)}${LINK_OSC8_CLOSE}`;
		col = xEnd;
	}
	return out + sliceByColumn(line, col, visibleWidth(line) - col, true);
}

export function renderInlineTokensWithLinkTags(params: {
	readonly tokens: readonly unknown[];
	readonly styleContext: unknown;
	readonly cwd: string;
	readonly pendingLinks: InspectableLinkTarget[];
	readonly renderTokenSlice: (slice: readonly unknown[], styleContext: unknown) => string;
}): string {
	const { tokens, styleContext, cwd, pendingLinks, renderTokenSlice } = params;
	const renderPathAware = (slice: readonly unknown[]) =>
		tagFilePathsInRenderedSlice(renderTokenSlice(slice, styleContext), pendingLinks, cwd);

	let out = "";
	let sliceStart = 0;

	for (let idx = 0; idx < tokens.length; idx += 1) {
		const tok = tokens[idx];
		if (!isObjectRecord(tok) || tok.type !== "link") continue;

		if (idx > sliceStart) {
			out += renderPathAware(tokens.slice(sliceStart, idx));
		}

		const renderedLink = renderTokenSlice([tok], styleContext);
		const target = classifyMarkdownLinkTarget(String(tok.href ?? ""), String(tok.text ?? ""), {
			cwd,
		});
		if (target && !renderedLink.includes("\x1b]8;")) {
			const linkIdx = pendingLinks.push(target) - 1;
			out += `${LINK_OSC8_PREFIX}${linkIdx}\x07${renderedLink}${LINK_OSC8_CLOSE}`;
		} else {
			out += renderedLink;
		}
		sliceStart = idx + 1;
	}

	if (sliceStart < tokens.length) {
		out += renderPathAware(tokens.slice(sliceStart));
	}
	return out;
}

function resolveNativeOsc8Href(target: InspectableLinkTarget | undefined): string | undefined {
	if (!target || !getCapabilities().hyperlinks) return undefined;
	if (target.kind === "url") return target.url;
	try {
		return pathToFileURL(target.resolvedPath).href;
	} catch {
		return undefined;
	}
}

interface Osc8ScanState {
	cleanedLine: string;
	col: number;
	readonly rowOffset: number;
	readonly pendingLinks: readonly InspectableLinkTarget[];
	readonly cwd: string;
	readonly hits: BlockLinkHitMeta[];
	activeSynthetic?: { idx: number; startCol: number; emittedOsc8: boolean };
	activeOsc8?: { href: string; startCol: number; label: string };
}

function appendPlainChunk(state: Osc8ScanState, chunk: string): void {
	state.cleanedLine += chunk;
	if (state.activeOsc8) state.activeOsc8.label += chunk;
	state.col += visibleWidth(chunk);
}

function handleOsc8Close(state: Osc8ScanState, closeSeq: string): void {
	if (state.activeSynthetic !== undefined) {
		const target = state.pendingLinks[state.activeSynthetic.idx];
		if (target && state.col > state.activeSynthetic.startCol) {
			state.hits.push({
				rowOffset: state.rowOffset,
				xStart: state.activeSynthetic.startCol,
				xEnd: state.col,
				fromOsc8: state.activeSynthetic.emittedOsc8,
				target,
			});
		}
		if (state.activeSynthetic.emittedOsc8) {
			state.cleanedLine += LINK_OSC8_CLOSE;
		}
		state.activeSynthetic = undefined;
		return;
	}
	if (state.activeOsc8 !== undefined) {
		const target = classifyMarkdownLinkTarget(state.activeOsc8.href, state.activeOsc8.label, {
			cwd: state.cwd,
		});
		if (target && state.col > state.activeOsc8.startCol) {
			state.hits.push({
				rowOffset: state.rowOffset,
				xStart: state.activeOsc8.startCol,
				xEnd: state.col,
				fromOsc8: true,
				target,
			});
		}
		state.activeOsc8 = undefined;
	}
	state.cleanedLine += closeSeq;
}

function consumeEscapeAt(tailSlice: string, state: Osc8ScanState): number {
	const synthOpen = /^\x1b\]8;;conarti-link:(\d+)(?:\x07|\x1b\\)/.exec(tailSlice);
	if (synthOpen) {
		const idx = Number.parseInt(synthOpen[1]!, 10);
		const osc8Href = resolveNativeOsc8Href(state.pendingLinks[idx]);
		if (osc8Href) state.cleanedLine += `\x1b]8;;${osc8Href}\x07`;
		state.activeSynthetic = { idx, startCol: state.col, emittedOsc8: Boolean(osc8Href) };
		return synthOpen[0].length;
	}

	const osc8Close = /^\x1b\]8;;(?:\x07|\x1b\\)/.exec(tailSlice);
	if (osc8Close) {
		handleOsc8Close(state, osc8Close[0]);
		return osc8Close[0].length;
	}

	const osc8Open = /^\x1b\]8;[^;]*;([^\x07\x1b]+)(?:\x07|\x1b\\)/.exec(tailSlice);
	if (osc8Open) {
		state.activeOsc8 = { href: osc8Open[1]!, startCol: state.col, label: "" };
		state.cleanedLine += osc8Open[0];
		return osc8Open[0].length;
	}

	const anyEsc = ANY_ESC_SEQ_RE.exec(tailSlice);
	if (anyEsc) {
		state.cleanedLine += anyEsc[0];
		return anyEsc[0].length;
	}

	return 0;
}

function scanOsc8TaggedLine(
	ansiLine: string,
	rowOffset: number,
	pendingLinks: readonly InspectableLinkTarget[],
	cwd: string,
): { readonly cleanedLine: string; readonly hits: BlockLinkHitMeta[] } {
	if (!ansiLine.includes("\x1b]8;")) {
		return { cleanedLine: ansiLine, hits: [] };
	}

	const state: Osc8ScanState = {
		cleanedLine: "",
		col: 0,
		rowOffset,
		pendingLinks,
		cwd,
		hits: [],
	};
	let i = 0;

	while (i < ansiLine.length) {
		const escAt = ansiLine.indexOf("\x1b", i);
		if (escAt === -1) {
			appendPlainChunk(state, ansiLine.slice(i));
			break;
		}
		if (escAt > i) {
			appendPlainChunk(state, ansiLine.slice(i, escAt));
			i = escAt;
		}
		const consumed = consumeEscapeAt(ansiLine.slice(i), state);
		if (consumed > 0) {
			i += consumed;
		} else {
			appendPlainChunk(state, ansiLine[i]!);
			i += 1;
		}
	}

	return { cleanedLine: state.cleanedLine, hits: state.hits };
}

export function extractLineLinkHits(params: {
	readonly ansiLine: string;
	readonly rowOffset: number;
	readonly pendingLinks: readonly InspectableLinkTarget[];
	readonly cwd: string;
	readonly scanFilePaths: boolean;
}): { readonly cleanedLine: string; readonly hits: BlockLinkHitMeta[] } {
	const { ansiLine, rowOffset, pendingLinks, cwd, scanFilePaths } = params;
	const { cleanedLine, hits } = scanOsc8TaggedLine(ansiLine, rowOffset, pendingLinks, cwd);

	if (scanFilePaths) {
		const plain = stripTerminalSequences(cleanedLine);
		for (const span of findFilePathSpansInLine(plain, { cwd })) {
			const overlapsLink = hits.some(
				(existing) => span.xStart < existing.xEnd && span.xEnd > existing.xStart,
			);
			if (!overlapsLink) {
				hits.push({
					rowOffset,
					xStart: span.xStart,
					xEnd: span.xEnd,
					fromOsc8: false,
					target: span.target,
				});
			}
		}
	}
	return { cleanedLine, hits };
}

export function extractBlockLinesLinkHits(params: {
	readonly lines: string[];
	readonly actionRowToSkip: number;
	readonly pendingLinks: readonly InspectableLinkTarget[];
	readonly cwd: string;
	readonly scanFilePaths: boolean;
}): BlockLinkHitMeta[] | undefined {
	const { lines, actionRowToSkip, pendingLinks, cwd, scanFilePaths } = params;
	const blockLinkHits: BlockLinkHitMeta[] = [];
	for (let rowIdx = 0; rowIdx < lines.length; rowIdx += 1) {
		if (rowIdx === actionRowToSkip) continue;
		const { cleanedLine, hits } = extractLineLinkHits({
			ansiLine: lines[rowIdx]!,
			rowOffset: rowIdx,
			pendingLinks,
			cwd,
			scanFilePaths,
		});
		lines[rowIdx] = cleanedLine;
		if (hits.length > 0) blockLinkHits.push(...hits);
	}
	return blockLinkHits.length > 0 ? blockLinkHits : undefined;
}
