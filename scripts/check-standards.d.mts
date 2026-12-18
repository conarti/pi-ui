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
export interface ReviewedPullRequestCheckSnapshot {
	number: number;
	state: string;
	isDraft?: boolean;
	headRefOid?: string;
	checks?: Array<{
		name: string;
		isRunning: boolean;
		isFailed: boolean;
		isSuccess?: boolean;
		isSkipped?: boolean;
		isBot?: boolean;
	}>;
	unresolvedThreadCount?: number;
	hasSubstantiveBotReview?: boolean;
	hasMoreChecks?: boolean;
	hasMoreReviewThreads?: boolean;
}
export function selectBestPullRequestNode<
	T extends { state?: string; headRefOid?: string },
>(nodes: T[], headSha?: string): T | null;
export function readCliFlagValue(args: string[], flag: string): string | undefined;
export function checkReviewedPullRequestGate(
	rootDir?: string,
	options?: {
		targetBranch?: string;
		branch?: string;
		headSha?: string;
		allowDirectMerge?: boolean;
		requireBotCheck?: boolean;
		requiredCiCheck?: string;
		pullRequest?: ReviewedPullRequestCheckSnapshot | null;
	},
): string[];
export function checkRepositoryStandards(rootDir?: string): string[];
