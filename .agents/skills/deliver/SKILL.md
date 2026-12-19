---
name: deliver
description: Coordinate two-touchpoint HITL delivery for pi-ui issues and features via a 1-screen brief, isolated background worker with VirtualTerminal proof, and bounded PR triage.
disable-model-invocation: true
---

# Two-Touchpoint Delivery (`/deliver`)

Act as a **thin coordinator**: gather ground truth, agree on a 1-screen brief, delegate implementation and PR verification to isolated subagents, and return a 5–7 line acceptance summary.

- Keep `src/` and `tests/` edits, full test runs, and PR updates inside background `agent: "worker"` runs in isolated Worktrunk worktrees—never code in the coordinator context.
- Delegate changes to `.pi/**`, `.agents/skills/**`, or `AGENTS.md` with `thinking: "high"`.
- If a `worker` stops at `max-turns`, launch a continuation `worker` in the same worktree pointing to the same `spec-brief.md` and remaining items rather than finishing edits inline.
- Store run state in `/tmp/pi-ui-acceptance-<slug>/`, never inside repository files. For a queue of `2+` issues, maintain one ephemeral `/tmp/pi-ui-batch-<run-id>.md` (`issue | branch/worktree | PR | stage | blocker` + `Decisions`), re-verify live `git`/`gh` ground truth after `/compact`, isolate blocked tasks without infinite retries, and delete the batch file once complete.

## Step 1. Ground Truth & 1-Screen Pre-flight Brief (Touchpoint #1)

1. **Gather primary context** in parallel:
   - Fetch target GitHub issue(s) via `gh issue view <n> --json number,title,body,labels,comments` (if no target was given, list open `ready-for-agent` issues via `docs/agents/issue-tracker.md` and check open blockers).
   - Read `GLOSSARY.md`, ADRs touching the slice (`docs/adr/`), `docs/host-tui-contracts.md` (when touching viewport compositing, margins, wheel/mouse, `CustomEditor`, chips, overlays, subagents, or host lifecycle), and the concrete target modules in `src/` and `tests/`.
2. **Present a 1-screen Pre-flight Brief in Russian** (keeping exact file paths, code identifiers, commands, and canonical `GLOSSARY.md` terms in English):
   - **Goal (`as-is -> to-be`) & commit prefix**: plain-language behavioral delta and Conventional Commit type (`feat`, `fix`, `refactor`; note `ADR-0009` existing-test lock whenever `fix:` applies).
   - **Route** (Risk × Observability):
     - *Route A — Live TUI Prototype*: when 2+ layout/density/interaction options compete without an agreed target, propose `/prototype` (`docs/agents/prototyping.md`, `PI_UI_PROTO_VARIANT=A|B|C` via `npm run preview:wt`) first.
     - *Route B — Autonomous Worker + PR Triage*: when behavior and contracts are well-defined.
   - **Scope anchor & preserved invariants**: exact `src/` and `tests/` paths to touch, plus adjacent invariants that must stay intact (full-width `ScrollView` compositing, `hasBlockingModalOverlay(tui)` hover guards, peer-only `@earendil-works/*` / `typebox`, canonical `GLOSSARY.md` naming).
   - **Test seam & TUI Proof**: target `InteractiveHarness` suite (`tests/harness/interactive-harness.ts`, `ADR-0006`) or pure unit test, plus which `harness.screen().text()` states (`80` / `120` cols, dark/light theme) will be captured into `proof.md`.
   - **Open forks**: include *only* genuine product or contract conflicts with trade-offs. Skip `ask_user_question` when requirements are unambiguous.
3. **Completion criterion**: stop here with zero worktree, branch, file, or GitHub mutations until the user approves the brief.

## Step 2. Worktree, `spec-brief.md`, and Background `worker`

Once the user approves Route B:

1. **Create an isolated Worktrunk worktree** from `main`:
   ```bash
   wt switch -c <type>/<slug> --no-cd --yes
   ```
   Resolve its filesystem path via `wt list` (typically `../.worktrees/pi-ui/<branch-slug>`). For wide work spanning `20+` files, slice vertically by domain boundary (e.g., shared TUI primitive PR first, feature consumers second) or `5–7` files per worker pass.
2. **Write `/tmp/pi-ui-acceptance-<slug>/spec-brief.md`** containing:
   - Issue number/title, target branch, worktree path, and commit prefix (`feat` / `fix` / `refactor`);
   - Exact target files, reference patterns in neighboring slices, and **Preserved Invariants** that fixes must not disturb;
   - Agreed test seam (`Red -> Green` steps) and required `TUI Proof` screen states (`80` / `120` cols, or `[non-visual slice: <reason>]` for pure non-UI modules).
3. **Dispatch detached `worker`**:
   - Call `subagent` with `agent: "worker"`, `cwd: "<worktree-path>"`, `run_in_background: true` (keep default profile model per session rules).
   - Instruct the worker to read `/tmp/pi-ui-acceptance-<slug>/spec-brief.md` and `.agents/skills/deliver/references/worker-acceptance.md`, execute `Red -> Green`, generate and verify `/tmp/pi-ui-acceptance-<slug>/proof.md` via `node .agents/skills/deliver/scripts/verify-proof.mjs --dir /tmp/pi-ui-acceptance-<slug> --worktree "<worktree-path>"`, push the branch, and open/update the GitHub PR.
   - End the current turn immediately without polling `status`—Pi wakes the session on completion.

## Step 3. PR Triage (`0/2`) & Final Summary (Touchpoint #2)

1. **Run isolated `pr-triage`**:
   - Launch `subagent` with `agent: "pr-triage"`, `cwd: "<worktree-path>"`, `run_in_background: true`, passing PR `#<number>`, issue `#<issue>`, `/tmp/pi-ui-acceptance-<slug>`, and fix-round counter `0/2`. End the turn and await completion.
2. **Bounded fix loop (`max 2 rounds`) & conditional bot re-review**:
   - On `NEEDS_FIX (round N/2)` (while completed fix rounds `< 2`), pass the verified `FIX` items together with the slice's **Preserved Invariants** to `agent: "worker"` in the same worktree (`Red -> Green` for behavioral bugs, updated `proof.md` if output changed, `git push`), then re-run `pr-triage` with `N+1/2`.
   - Trigger follow-up bot re-reviews (`@coderabbitai review` via `pr-triage-collect.mjs --round <N>`) conditionally—only when runtime or gate code changed (including conflict resolution on `rebase`); skip extra bot runs on cosmetic `proof.md`/PR-body/doc edits, clean conflict-free rebases, and at ceiling `2/2`.
   - After `2` fix rounds, stop auto-iterating and surface any remaining item under `AUTHOR_DECISION`.
3. **Deliver a 5–7 line summary to the user in Russian** (keeping exact technical identifiers, paths, and check statuses intact):
   - Issue & PR URL (`branch`, commit SHA);
   - GitHub CI status + external review bot verdict (Appwrite Reviews grade/verdict and/or CodeRabbit status) + `pr-triage` outcome;
   - Key `TUI Proof` delta (`Before -> After`);
   - Autonomous `Decisions` made by the worker (for 15-second human approval/override);
   - Any open `AUTHOR_DECISION` items (or `none — ready to merge`).
   Leave final landing (`wt merge --no-commit --no-rebase --yes`, then pushing `main` and deleting the remote branch per `AGENTS.md`, or `gh pr merge`) and worktree cleanup (`wt remove <branch>`) to explicit user confirmation unless pre-authorized.
