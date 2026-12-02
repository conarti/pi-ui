import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
	isKeyRelease,
	isKeyRepeat,
	Key,
	matchesKey,
	stripTerminalSequences,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { readHostHideThinkingBlock } from "../../shared/pi-ui-config.ts";
import { chromePainter } from "../../shared/theme-contrast.ts";

export type ThinkingView = "summary" | "detail" | "hidden";
export type ThinkingPhase = "summary" | "detail" | "summary-after-detail" | "hidden";

interface ThinkingRenderOptions {
	styleSummary?: (summary: string, sectionIndex: number) => string;
	styleDetailPrefix?: (prefix: string) => string;
	controls?: string | ((hasDetail: boolean) => string | undefined);
	styleControlPrefix?: (prefix: string) => string;
}

const NEXT_PHASE: Readonly<Record<ThinkingPhase, ThinkingPhase>> = {
	summary: "detail",
	detail: "summary-after-detail",
	"summary-after-detail": "hidden",
	hidden: "summary",
};

export function thinkingViewForPhase(phase: ThinkingPhase): ThinkingView {
	return phase === "summary-after-detail" ? "summary" : phase;
}

export function nextThinkingPhase(phase: ThinkingPhase): ThinkingPhase {
	return NEXT_PHASE[phase];
}

export type ThinkingToggleInput = "toggle" | "repeat" | "release";

export function classifyThinkingToggleInput(data: string): ThinkingToggleInput | undefined {
	if (!matchesKey(data, Key.ctrl("t"))) return undefined;
	if (isKeyRelease(data)) return "release";
	return isKeyRepeat(data) ? "repeat" : "toggle";
}

function plainSummary(line: string): string {
	return line
		.replace(/^\s{0,3}#{1,6}\s+/u, "")
		.replace(/^\s*[-*+]\s+/u, "")
		.replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
		.replace(/[*_~`]/gu, "")
		.replace(/\s+/gu, " ")
		.trim();
}

interface ThinkingSection {
	readonly summary: string;
	readonly detail: string;
}

function findFirstSummary(lines: readonly string[]): { index: number; summary: string } {
	for (let index = 0; index < lines.length; index++) {
		const summary = plainSummary(lines[index]!);
		if (summary) return { index, summary };
	}
	return { index: -1, summary: "" };
}

function extractSectionHeading(line: string): string | undefined {
	const boldHeading = line.match(/^\s*\*\*(.+?)\*\*\s*$/u)?.[1];
	if (boldHeading) return plainSummary(boldHeading);
	const markdownHeading = line.match(/^\s{0,3}#{1,6}\s+(.+?)\s*$/u)?.[1];
	return markdownHeading ? plainSummary(markdownHeading) : undefined;
}

function splitThinkingSections(markdown: string): ThinkingSection[] {
	const normalized = markdown.includes("\r") ? markdown.replace(/\r\n?/gu, "\n") : markdown;
	const lines = normalized.split("\n");
	const first = findFirstSummary(lines);
	if (first.index < 0) return [{ summary: "Thinking...", detail: "" }];

	const sections: ThinkingSection[] = [];
	let summary = first.summary;
	let detail: string[] = [];
	let inFence = false;

	const flush = () => {
		sections.push({ summary, detail: detail.join("\n").trim() });
		detail = [];
	};

	for (let index = first.index + 1; index < lines.length; index++) {
		const line = lines[index]!;
		const fence = /^\s*(```|~~~)/u.test(line);
		if (!inFence) {
			const heading = extractSectionHeading(line);
			if (heading) {
				flush();
				summary = heading;
				continue;
			}
		}
		detail.push(line);
		if (fence) inFence = !inFence;
	}
	flush();
	return sections;
}

function compactDetail(
	detail: string,
	availableWidth: number,
	stylePrefix: (prefix: string) => string,
): string {
	const output: string[] = [];
	let inFence = false;
	for (const logicalLine of detail.replace(/\t/gu, "   ").split("\n")) {
		const fence = /^\s*(```|~~~)/u.test(logicalLine);
		if (!inFence && fence) {
			output.push("", `> ${logicalLine}`);
			inFence = true;
			continue;
		}
		if (inFence) {
			output.push(logicalLine ? `> ${logicalLine}` : ">");
			if (fence) {
				inFence = false;
				output.push("");
			}
			continue;
		}
		if (!logicalLine) {
			output.push(`${stylePrefix("│")}  `);
			continue;
		}
		const wrapped = wrapTextWithAnsi(logicalLine, Math.max(1, availableWidth - 2));
		for (const line of wrapped) {
			output.push(`${stylePrefix("│ ")}${stripTerminalSequences(line)}  `);
		}
	}
	return output.join("\n");
}

function hardBreak(lines: readonly string[]): string {
	return lines.map((line, index) => (index < lines.length - 1 ? `${line}  ` : line)).join("\n");
}

function sectionsHaveDetail(sections: readonly ThinkingSection[]): boolean {
	return sections.some(({ detail }) => detail.length > 0);
}

function resolveControlLines(
	isLastSection: boolean,
	hasDetail: boolean,
	availableWidth: number,
	controls: string | ((hasDetail: boolean) => string | undefined),
	styleControlPrefix: (prefix: string) => string,
): string[] {
	if (!isLastSection) return [];
	const controlText = typeof controls === "function" ? controls(hasDetail) : controls;
	if (!controlText) return [];
	return wrapTextWithAnsi(controlText, Math.max(1, availableWidth - 3)).map((line, index) =>
		index === 0 ? `${styleControlPrefix("└─ ")}${line}` : `   ${line}`,
	);
}

function renderThinkingSections(
	sections: readonly ThinkingSection[],
	view: ThinkingView,
	availableWidth: number,
	options: ThinkingRenderOptions = {},
): string {
	if (view === "hidden") return "Thinking...";
	const controls =
		options.controls ??
		((hasDetail: boolean) => (hasDetail ? "ctrl+t toggle • click to hide" : undefined));
	const styleControlPrefix = options.styleControlPrefix ?? ((prefix: string) => prefix);
	const styleSummary = options.styleSummary ?? ((text: string) => `**${text}**`);
	const styleDetailPrefix = options.styleDetailPrefix ?? ((prefix: string) => prefix);

	return sections
		.map(({ summary, detail }, sectionIndex) => {
			const wrappedTitle = wrapTextWithAnsi(summary, Math.max(1, availableWidth)).map(
				(line, idx) => styleSummary(stripTerminalSequences(line), sectionIndex + idx),
			);
			const title = hardBreak(wrappedTitle);
			const controlLines = resolveControlLines(
				sectionIndex === sections.length - 1,
				sectionsHaveDetail(sections),
				availableWidth,
				controls,
				styleControlPrefix,
			);
			if (view === "detail" && detail) {
				const connector = `${styleDetailPrefix("│")}  `;
				const detailOutput = `${title}  \n${connector}\n${compactDetail(detail, availableWidth, styleDetailPrefix)}`;
				return controlLines.length > 0 ? `${detailOutput}\n${hardBreak(controlLines)}` : detailOutput;
			}
			return hardBreak([title, ...controlLines]);
		})
		.join("\n\n");
}

/**
 * Управляет унаследованным четырёхфазным переключением `Ctrl+T` при `compact-tools.json` `thinking: true`.
 */
export class ThinkingCycleController {
	private context: ExtensionContext | undefined;
	private phase: ThinkingPhase = "summary";
	private unsubscribe: (() => void) | undefined;
	private theme: Theme | undefined;
	private hasToggleableThinking = false;
	private refreshThinking: (() => void) | undefined;

	constructor(pi: ExtensionAPI, enabled: () => boolean = () => true) {
		pi.registerMarkdownTransformer((markdown, context) => {
			if (!enabled() || context.messageType !== "assistant-thinking") return markdown;
			const sections = splitThinkingSections(markdown);
			this.hasToggleableThinking ||= sectionsHaveDetail(sections);
			const theme = this.theme;
			const detailTextPrefix = theme?.getFgAnsi("thinkingText");
			const rail = theme ? chromePainter(theme) : undefined;
			return renderThinkingSections(sections, thinkingViewForPhase(this.phase), context.availableWidth, {
				styleSummary: theme ? (summary) => theme.fg("text", theme.bold(summary)) : undefined,
				styleDetailPrefix:
					rail && detailTextPrefix ? (prefix) => rail(prefix) + detailTextPrefix : undefined,
				controls: theme
					? (hasDetail) =>
							hasDetail
								? theme.fg("dim", `${theme.italic("ctrl+t")} toggle • ${theme.italic("click")} to hide`)
								: undefined
					: undefined,
				styleControlPrefix: rail,
			});
		});
	}

	bind(ctx: ExtensionContext): void {
		this.unsubscribe?.();
		this.context = ctx;
		this.theme = ctx.ui.theme;
		this.hasToggleableThinking = false;
		this.phase = readHostHideThinkingBlock() ? "hidden" : "summary";
		const hiddenLabel = this.theme.fg("text", this.theme.bold("Thinking..."));
		this.refreshThinking = () => ctx.ui.setHiddenThinkingLabel(hiddenLabel);
		this.refreshThinking();
		this.unsubscribe = ctx.ui.onTerminalInput((data) => {
			const input = classifyThinkingToggleInput(data);
			if (input === undefined) return undefined;
			if (input === "release" || input === "repeat") return { consume: true };
			if (!this.hasToggleableThinking) return undefined;
			this.phase = nextThinkingPhase(this.phase);
			if (this.phase === "detail" || this.phase === "summary-after-detail") {
				this.refreshThinking?.();
				return { consume: true };
			}
			return undefined;
		});
	}

	dispose(restoreNative = false): void {
		const context = this.context;
		const unsubscribe = this.unsubscribe;
		this.context = undefined;
		this.unsubscribe = undefined;
		this.refreshThinking = undefined;
		this.hasToggleableThinking = false;
		this.theme = undefined;
		try {
			unsubscribe?.();
		} finally {
			if (restoreNative) context?.ui.setHiddenThinkingLabel();
		}
	}
}
