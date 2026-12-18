export function parseMergeConfidenceGrade(text: string): string | null;
export function normalizeBotLogin(login: string): string;
export function classifyBotDeclineReply(
	botBody: string,
): "dismissed_by_bot" | "bot_pushed_back";
export function classifyStatusChecks(contexts?: unknown[]): {
	ci: {
		status: "none" | "running" | "failed" | "success" | "skipped";
		running: Array<{ name: string; status: string; conclusion: string | null }>;
		failed: Array<{ name: string; status: string; conclusion: string | null }>;
		passed: Array<{ name: string; status: string; conclusion: string | null }>;
		skipped: Array<{ name: string; status: string; conclusion: string | null }>;
	};
	botChecks: {
		status: "none" | "running" | "failed" | "success" | "skipped";
		running: Array<{ name: string; status: string; conclusion: string | null }>;
		failed: Array<{ name: string; status: string; conclusion: string | null }>;
		passed: Array<{ name: string; status: string; conclusion: string | null }>;
		skipped: Array<{ name: string; status: string; conclusion: string | null }>;
	};
};
export function hasLogicChangesSince(
	worktree: string,
	sinceSha?: string | null,
	baseRefName?: string,
): boolean;
export function normalizePullRequestPayload(
	prNode: Record<string, unknown>,
	options?: Record<string, unknown>,
): Record<string, unknown>;
