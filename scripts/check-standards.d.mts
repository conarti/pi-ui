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
export function checkRepositoryStandards(rootDir?: string): string[];
