---
name: retro
description: Noise-filtered session retrospective or targeted slice audit grounded in session JSONL facts, mechanical gates, and Guild materials.
disable-model-invocation: true
---

# Session Retrospective & Targeted Slice Audit (`/retro`)

Stay **strictly read-only** until the user explicitly selects items from your report. Once approved:
- route `src/`, `src/shared/`, `tests/harness/`, `oxlint.config.ts`, or `scripts/` changes through an isolated `wt` worktree (`agent: "worker"`);
- delegate changes to `.pi/**`, `.agents/skills/**`, or `AGENTS.md` with `thinking: "high"`.

## Steps

1. **Load agent-writing discipline**: read `.agents/skills/writing-for-agents/SKILL.md`.
2. **Collect objective facts**:
   - **Targeted slice audit** (when an argument names a module/feature, e.g. `/retro src/features/composer` or `/retro overlays`): skip the clean-session early exit and audit that slice directly under **Code & Environment Cross-Check** below, then continue to Steps 3–4.
   - **Session retrospective** (no slice argument): run the streaming JSONL collector first (pass `--transcript <path>` if `CONTEXT_SUMMARY` provides a pre-compaction transcript path):
     ```bash
     node .agents/skills/retro/scripts/collect-retro-facts.mjs
     ```
     Evaluate facts across three axes:
     1. **Human interruptions & acceptance returns**: defects, UX regressions, or scope drift caught by the human after `READY` or mid-session interventions (`flaggedUserMessages`).
     2. **Subagent economy & failures**: `max-turns`, `failed`, `>100-turns` runs, or repeated `NEEDS_FIX` rounds.
     3. **Gate gaps or noise**: CI failures after local checks, real bugs caught by external review bots (`FIX`), or existing checks (`npm run check`, `check:bugfix`, `verify-proof.mjs`) that were skipped.

     If the session ran cleanly with zero returns and zero subagent blowups (and no target slice was requested), reply in Russian: *"Сессия прошла чисто — правки кода или процесса не требуются."* and stop.

   - **Code & Environment Cross-Check** (mandatory for targeted audits and every confirmed failure/return):
     - search `src/features/**` and `src/shared/**` via `rg` to count how many modules repeat the same fragile pattern or manual boilerplate (`3+` occurrences -> Level 1 candidate for a shared primitive + migrating existing call sites);
     - inspect `baselines/complexity-ratchet.json`, `baselines/oxlint-allowlists.json`, `scripts/oxlint-pi-ui-plugin.mjs`, `scripts/check-standards.mjs`, and `tests/harness/frame-invariants.ts` to check whether a mechanical rule or frame invariant already partially exists or can replace prose rules.
3. **Cross-check non-trivial process or architecture forks against the Guild vault** (when `/Users/macbook/Documents/obsidian/Гильдия` exists on disk): delegate a single read-only lookup to `subagent` `agent: "explorer"` (`thinking: "medium"`):
   - read `/Users/macbook/Documents/obsidian/Гильдия/00. Карта тем.md`, check `Транскрипты/_Входящие/`, and search `Дайджесты чатов/`;
   - read 1–3 primary sources in full and return exact `file://` links and `[MM:SS]` timestamps.
4. **Classify candidates down the Priority Ladder, filter noise, and output three concise blocks in Russian** (keeping technical identifiers, file paths, and commands intact):
   - **Diagnosis (3–5 lines)**: where human attention, time, or tokens were actually lost (anchored to specific runs, interruptions, or `rg` counts) and why the wrong path was shorter than the right path.
   - **Do (1–3 high-ROI items)**: ladder tier (`Level 1 / 2 / 3`), exact change (shared API/default + migrating poisoned examples, repo static gate/frame invariant, or workflow pointer), target files, and Guild citation (`file://` + `[MM:SS]` when consulted). Explicitly mark stale `.pi`/skill rules and `no-ops` for **deletion** whenever Level 1 or Level 2 closes the root cause.
   - **Skip (filtered noise)**: symptoms deliberately left without new rules and which Noise Filter criterion eliminated them.

## Solution Priority Ladder (Root Cause -> Symptom)

Evaluate every candidate top-down; drop to a lower tier only when higher tiers cannot express the invariant:

1. **Level 1 — Code, `src/shared/*` primitives/defaults, and purging "poisoned examples" (highest leverage)**: fix misleading component/helper defaults by the principle of least surprise or extract a composable TUI primitive (only when `rg` confirms `3+` occurrences, avoiding multi-flag config monoliths) **and** migrate existing bad examples in `src/` so agents stop copying them. Ship `src/shared/*` refactors in a dedicated controlled commit/PR with tests.
2. **Level 2 — Repository static gate or frame invariant (`scripts/oxlint-pi-ui-plugin.mjs`, `oxlint.config.ts`, `scripts/check-standards.mjs`, `tests/harness/frame-invariants.ts`, TypeScript types)**: when an invariant cannot be made unrepresentable in types/APIs, enforce it deterministically at `error` level inside the repository for every human and agent.
3. **Level 3 — `.pi/*` / `.agents/skills/*` / `AGENTS.md` pointers (last resort)**: strictly for workflow orchestration and genuine judgment forks. Edit an existing skill instead of creating a new one, never dump findings into auto-memory, and prune superseded rules (`spring cleaning`) as soon as Level 1 or Level 2 lands.

## Noise Filter

Move any candidate to **Skip** if it triggers any criterion below:

- **One-off miss (*overfitting*)**: narrow single-surface slip (`1` column off, single typo, isolated condition) that has not recurred across tasks and is obvious in a 15-second `TUI Proof` check. Never add a prose ban to `AGENTS.md` or skills for yesterday's one-off bug.
- **Prose instead of mechanics**: if a violation can be caught by a type, AST lint rule, `check-standards.mjs` assertion, `frame-invariants.ts` check, or `verify-proof.mjs`, build the mechanical check rather than writing a paragraph.
- **Premature abstraction or config monolith**: do not extract into `src/shared/` until `rg` proves `3+` real occurrences across slices, and reject boolean-flag monoliths in favor of narrow helpers.
- **Inflating the subagent chain**: do not invent extra critic subagents or bloat `pr-triage` with heavy checks when a deterministic script in `worker` or a 20-second look at `TUI Proof` solves it.
