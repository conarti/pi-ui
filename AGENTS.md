# `@conarti/pi-ui`

## Non-obvious invariants

- **Host-provided packages**: keep `@earendil-works/pi-ai`, `@earendil-works/pi-agent-core`, `@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui`, and `typebox` in `peerDependencies` (`"*"`) only (locate installed host package roots via `node scripts/resolve-host-pi.mjs --print-dir` / `--print-tui-dir`, or full JSON/version via `node scripts/resolve-host-pi.mjs`). Physical copies in `dependencies` bypass Pi's runtime module mapping and duplicate component classes.
- **Package resource isolation**: `package.json` declares explicit `pi.extensions` and `pi.themes` paths. Keep `pi.skills` unset so project-scoped engineering skills in `.agents/skills/` apply only when working inside this repository.
- **Fullscreen viewport coexistence**: when modifying the session header, `ScrollView` margins, `Sticky Prompt`, scroll indicators, `Outline Rail`, or `Turn` projection, preserve full-width `ScrollView` content with composited chrome (see `docs/adr/0002-composited-viewport-chrome.md`, `src/shared/fullscreen-layout.ts`, `src/shared/host-margins.ts`, `src/shared/turn-session.ts`, and `src/shared/turn-viewport.ts`).
- **Overlays**: route transient `Hover Popup` surfaces through `src/shared/hover-popup.ts` and modal guards through `hasBlockingModalOverlay(tui)` in `src/shared/modal-card.ts` (review rules in `CODING_STANDARDS.md`).
- **Host TUI runtime contracts**: when modifying viewport compositing, transcript render caching, column margins/widgets, wheel routing (`overscroll = "contain"`), mouse selection, inline/thumbnail images, `CustomEditor` frames, prompt/skill text surfaces, `Slot Arbitration`, self-rendered tools (`exposure: "model-only"`), `before_agent_start` prompt sections, `ExtensionRunner` provider capture, busy-turn interrupts, terminal suspend/resume, headless `pi` CLI spawns, or keyboard/pointer modifiers, read `docs/host-tui-contracts.md`.
- **Self-sufficient Subagent ergonomics**: solve `Subagent` delegation ergonomics inside the `subagent` tool, `Agent Profile` model, and `<available_subagents>` catalog guidance rather than patching vendored upstream skills in `.agents/skills/`.
- **Design posture**: English-first (`en`) UI via `src/shared/i18n.ts`; blue-toned palettes without purple or turquoise accents; zero background token spend without explicit user opt-in; keyboard + mouse friendly without Vim mode.
- **Developer communication language (`ru` chat & plans / `en` code & public artifacts)**: write all developer-facing responses in **Russian**—including chat replies, `Plan` mode plans (`Plan Approval`), `/deliver` Pre-flight Briefs and Touchpoint #2 summaries, `ask_user_question` questionnaires, `/retro` reports, `/diagnosing-bugs` hypotheses/updates, and subagent completion reports—keeping code identifiers, file paths, CLI commands, and canonical `GLOSSARY.md` terms in their original technical form. Keep shipped TUI strings (`src/shared/i18n.ts`), code and `src/`/`tests/` block comments (`pi-ui/comment-discipline`), Conventional Commits, `proof.md` / GitHub Issue & PR bodies, and external review-bot thread replies (`decline-thread` / `resolve-fixed`) in **English**.
- **Worktrees & PR-first landing (`wt` + `pr-triage`)**: before the first file edit while on `main`, create a worktree via `wt switch -c <branch> --no-cd --yes` and run all edits, checks, and live Pi previews (`npm run preview:wt -- ...`) inside that worktree instead of editing primary `main` or using raw `git worktree`. When acting from primary `main` on an existing worktree branch, target that worktree and check `<wt>/AGENTS.md` if it diverges from `main`. Land every worktree branch (whether started via `/deliver`, `/diagnosing-bugs`, `/tdd`, or direct chat) through a GitHub PR before proposing or running a merge into `main`: write `/tmp/pi-ui-acceptance-<slug>/{spec-brief.md,proof.md}` (`node .agents/skills/deliver/scripts/verify-proof.mjs --dir ...`), push and open the PR (`gh pr create --base main --body-file ...`), and run `subagent` `agent: "pr-triage"` (`0/2` fix cap against CI + Appwrite Reviews / CodeRabbit). Once `pr-triage` settles with `READY` (enforced by `--require-reviewed-pr` in `.config/wt.toml`), land in one sequence: first run `git fetch origin main`; if `origin/main` advanced, rebase the worktree branch onto `origin/main`, fast-forward local `main` to `origin/main` (e.g. `git branch -f main origin/main` or `git pull --ff-only` on primary `main`), push, and re-run `pr-triage` first (Worktrunk's default squash/rebase rewrites `HEAD` before `[pre-merge]`); then run `wt merge --no-commit --no-rebase --yes`, and from primary `main` run `git push origin main && git push origin --delete <branch>` so GitHub marks the PR `MERGED` (pass `ALLOW_DIRECT_MERGE=1` or `--no-verify` only when explicitly requested by the user).

## Agent skills

### HITL delivery & PR triage (`/deliver`, `pr-triage`, `/retro`)

- **Two-touchpoint delivery (`/deliver`)**: coordinate multi-file features, `ready-for-agent` issues, and PR runs via `.agents/skills/deliver/SKILL.md` (`.pi/prompts/deliver.md`): present a 1-screen pre-flight brief with exact file paths, preserved invariants, and `InteractiveHarness` proof plan; after user approval, delegate execution to background `agent: "worker"` in an isolated `wt` worktree with `/tmp/pi-ui-acceptance-<slug>/spec-brief.md` and `proof.md` (`Before / After` `harness.screen().text()` frames + autonomous `Decisions`).
- **PR acceptance & bot triage (`pr-triage`)**: evaluate open GitHub PRs, CI status, and external AI review threads (Appwrite Reviews / CodeRabbit) via `subagent` with `agent: "pr-triage"` (`.pi/agents/pr-triage.md`), passing PR `#<number>`, issue ref, worktree path, `/tmp/pi-ui-acceptance-<slug>`, and fix-round counter (`0/2` initially, max `2` `NEEDS_FIX -> worker -> pr-triage` rounds before escalating to `AUTHOR_DECISION`). Evaluate new bot findings after `git rebase` or major rewrites in full rather than auto-muting them; request follow-up bot re-reviews (`rerequest-bots` / `@coderabbitai review`) after `Fix` (`round < 2`) or `rebase` conditionally—only when runtime/gate code changed (including merge-conflict resolution), skipping extra bot passes on cosmetic `proof.md`/doc edits, clean conflict-free rebases, and at ceiling `2/2`. Always pass preserved slice invariants alongside behavioral `FIX` items (`Red -> Green`).
- **Retrospective & module audit (`/retro`)**: run noise-filtered session retrospectives or targeted slice audits via `.agents/skills/retro/SKILL.md` (`.pi/prompts/retro.md`).

### Issue tracker

Issues and specs are tracked in GitHub Issues on `conarti/pi-ui` via `gh` (off-TTY `--comments` omits the body; read with `--json` per `docs/agents/issue-tracker.md`).

### Triage labels

Default five-role vocabulary (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context layout (`GLOSSARY.md` at repo root and `docs/adr/`, created lazily). See `docs/agents/domain.md`.

### Prototyping

UI prototypes target Pi's terminal TUI rather than web routes. When exploring 2+ visual/layout options (spacing, separators, chrome density) or running `/prototype` for UI changes, read `docs/agents/prototyping.md` before modifying production tests.
