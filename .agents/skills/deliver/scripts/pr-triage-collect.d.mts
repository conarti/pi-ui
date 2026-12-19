export function parseMergeConfidenceGrade(text: string): string | null;
export function normalizeBotLogin(login: string): string;
export function classifyBotDeclineReply(
	botBody: string,
): "dismissed_by_bot" | "bot_transient_error" | "bot_pushed_back";
export function declineAndVerifyThread(
	options: {
		prNumber: number;
		threadId: string;
		commentId: number;
		body: string;
		worktree?: string;
		waitReplySec?: number;
		pollSec?: number;
	},
	deps?: {
		resolveOwnerRepo?: (cwd: string) => { owner: string; repo: string };
		fetchSingleThread?: (threadId: string, cwd: string) => Record<string, unknown> | null;
		postThreadReply?: (
			owner: string,
			repo: string,
			prNumber: number,
			commentId: number,
			body: string,
			cwd: string,
		) => { id?: number; created_at?: string };
		resolveThreadById?: (threadId: string, cwd: string) => unknown;
		sleep?: (ms: number) => Promise<void>;
	},
): Promise<{
	outcome:
		| "dismissed_by_bot"
		| "bot_transient_error"
		| "bot_pushed_back"
		| "no_bot_reply_timeout"
		| "resolved_non_bot";
	resolved: boolean;
	replyCommentId: number;
	botAuthor?: string;
	botReply: string | null;
	hint?: string;
}>;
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
