import type { Theme } from "@earendil-works/pi-coding-agent";
import type { RgbTuple } from "./ansi.ts";

const PILL_FORMATTER_KEY = Symbol.for("conarti.pi-ui.prompt-pill-formatter.v1");

export interface PromptPillDescriptor {
	readonly id: string;
	readonly label: string;
	readonly onClick?: (screenX: number, screenY: number) => void;
	readonly onHover?: (screenX: number, screenY: number) => void;
}

export interface PromptPillFormatContext {
	readonly theme: Theme;
	readonly isLight: boolean;
	readonly surfaceRgb: RgbTuple;
	readonly messageId?: string;
	readonly timestamp?: number | string;
	readonly surface: "transcript" | "sticky";
}

export interface PromptPillFormatResult {
	readonly text: string;
	readonly pills?: readonly PromptPillDescriptor[];
}

export type PromptPillFormatter = (
	rawText: string,
	context: PromptPillFormatContext,
) => string | PromptPillFormatResult;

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

interface FormatterSlot {
	formatter?: PromptPillFormatter;
	reconstructor?: TurnPromptReconstructor;
}

function getFormatterSlot(): FormatterSlot {
	const g = globalThis as Record<symbol, FormatterSlot | undefined>;
	if (!g[PILL_FORMATTER_KEY]) {
		g[PILL_FORMATTER_KEY] = {};
	}
	return g[PILL_FORMATTER_KEY]!;
}

export function registerPromptPillFormatter(formatter: PromptPillFormatter | undefined): () => void {
	const slot = getFormatterSlot();
	slot.formatter = formatter;
	return () => {
		if (slot.formatter === formatter) {
			slot.formatter = undefined;
		}
	};
}

export function getPromptPillFormatter(): PromptPillFormatter | undefined {
	return getFormatterSlot().formatter;
}

export function registerTurnPromptReconstructor(
	reconstructor: TurnPromptReconstructor | undefined,
): void {
	getFormatterSlot().reconstructor = reconstructor;
}

export function reconstructTurnPrompt(
	rawPrompt: string,
	options?: TurnPromptReconstructOptions,
): string {
	const fn = getFormatterSlot().reconstructor;
	return fn ? fn(rawPrompt, options) : rawPrompt;
}
