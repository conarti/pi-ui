# Issue tracker: GitHub

Issues and specs for `conarti/pi-ui` live in GitHub Issues. Use `gh` for all issue and pull request operations.

## Conventions

- **Read an issue**: `gh issue view <number> --json number,title,body,labels,comments` (off a TTY, `--comments` prints only comments without the body, so always pass `--json`). For long bodies, query `number,title,labels,body` alone first to avoid output truncation.
- **List issues**: `gh issue list --state open --json number,title,labels --jq '[.[] | {number, title, labels: [.labels[].name]}]'` (add `--label ready-for-agent` when picking queued tasks).
- **Create an issue**: `gh issue create --title "..." --body "..."` (verify `gh repo view --json nameWithOwner` points to `conarti/pi-ui` before the first write in a session).
- **Sub-issues & blocking edges**: link child slices via `gh issue create --parent <parent>` / `gh issue edit <parent> --add-sub-issue <child>` and native blockers via `--blocked-by <n>` / `--add-blocked-by <blocker>` (`gh` 2.94+). Check open blockers via `gh api repos/conarti/pi-ui/issues/<n> --jq .issue_dependencies_summary.blocked_by`.
- **Delivering via PR (`/deliver`)**: close issues through a GitHub pull request targeting `main` (`Closes #<number>` in the PR body), attaching `VirtualTerminal` TUI proof (`Before / After`), autonomous `Decisions`, and green `Checks`. Run acceptance and external review bot triage through `subagent` `agent: "pr-triage"` (`.pi/agents/pr-triage.md`, up to `2` auto-fix rounds `0/2`), leaving final merge approval to the user unless requested.
- **Direct issue close** (non-code tasks): post the comment with `gh issue comment <number> --body "..."`, then `gh issue close <number>`.
