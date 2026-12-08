export function isBugfixCommitSubject(message: string): boolean;
export function hasBugfixCommitsInRange(
	rootDir?: string,
	baseRef?: string,
	headRef?: string,
): boolean;
export function parseBugfixTestDiffViolations(
	diffOutput: string,
	options?: { allowTestEdits?: boolean; allowHarnessEdits?: boolean },
): string[];
export function checkBugfixTestLock(
	rootDir?: string,
	options?: {
		baseRef?: string;
		headRef?: string;
		cached?: boolean;
		allowTestEdits?: boolean;
		allowHarnessEdits?: boolean;
		freezeUnstagedTests?: boolean;
	},
): string[];
export function checkBugfixPrTestLock(
	rootDir?: string,
	options?: {
		baseRef?: string;
		headRef?: string;
		prTitle?: string;
		allowTestEdits?: boolean;
		allowHarnessEdits?: boolean;
	},
): string[];
export function checkBaselineAndAllowlistInvariants(rootDir?: string): string[];
export function checkHostPiVersionParity(options?: {
	installedVersion?: string;
	expectedVersion?: string;
	allowDrift?: boolean;
}): string[];
export function checkRepositoryStandards(rootDir?: string): string[];
