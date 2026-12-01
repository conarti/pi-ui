export interface TestAntiMockViolation {
	line: number;
	message: string;
}

export function findSingleLineCommentLines(sourceText: string): number[];
export function findDisallowedCloseGlyphLines(sourceText: string): number[];
export function findTestAntiMockViolations(
	sourceText: string,
	options?: { isPureUnit?: boolean },
): TestAntiMockViolation[];
export function validateCommitMessage(rawMessage: string): string[];
export function parseBugfixTestDiffViolations(
	diffOutput: string,
	options?: { allowTestEdits?: boolean; allowHarnessEdits?: boolean },
): string[];
export function checkBugfixTestLock(
	rootDir?: string,
	options?: {
		baseRef?: string;
		allowTestEdits?: boolean;
		allowHarnessEdits?: boolean;
		freezeUnstagedTests?: boolean;
	},
): string[];
export const COMPLEXITY_RATCHET_CEILINGS: {
	readonly maxCatchBlocks: number;
	readonly maxEmptyCatchBlocks: number;
	readonly maxUnsafeCasts: number;
};
export function checkComplexityRatchet(rootDir?: string): string[];
export function checkRepositoryStandards(rootDir?: string): string[];
