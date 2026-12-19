---
name: diagnosing-bugs
description: Diagnosis loop for hard bugs and performance regressions. Use when the user says "diagnose"/"debug this", or reports something broken/throwing/failing/slow.
---

# Diagnosing Bugs

A discipline for hard bugs. Skip phases only when explicitly justified.

When exploring the codebase, read `GLOSSARY.md` (if it exists) to get a clear mental model of the relevant modules, and check ADRs in the area you're touching. Write all user-facing updates, Phase 3 ranked hypotheses, guardrail checkpoints, and summaries in Russian (preserving technical identifiers, file paths, and CLI commands), while keeping code comments, commit messages, and `proof.md` / PR bodies in English.

## Redact

This skill has you show commands, outputs and captured artifacts. **Redact every secret first**: write `<REDACTED>` in its place. Build loops against env vars, so the credential stays in the environment rather than in what you show. Captured artifacts carry auth headers: quote only the lines that carry the signal.

If the redacted output is not enough to diagnose the bug, say so and ask the user.

## Phase 1: Build a feedback loop

**This is the skill.** Everything else is mechanical. If you have a **tight** pass/fail signal for the bug (one that goes red on _this_ bug), you will find the cause; bisection, hypothesis-testing, and instrumentation all just consume it. If you don't have one, no amount of staring at code will save you.

Spend disproportionate effort here. **Be aggressive. Be creative. Refuse to give up.**

### Ways to construct one, in roughly this order

1. **Failing integration or unit test** at the real seam (`npx vitest run <file>`): `InteractiveHarness` (`VirtualTerminal` + `fauxProvider` in `tests/harness/interactive-harness.ts`, `ADR-0006`) for TUI/extension behavior, or a unit test for a pure combinatorial module.
2. **Scratch Vitest harness.** Drop a temporary repro under gitignored `tests/.scratch/<name>.test.ts` and run `npx vitest run tests/.scratch/<name>.test.ts` with the project's real host aliases. Emit scratch benchmark numbers via `process.stderr.write(...)` (Vitest captures `console.log` on passing runs), and anchor committed perf regression tests in `tests/` on deterministic call or property-read counters rather than tight wall-clock `ms` budgets that inflate under parallel worker contention.
3. **Replay a captured trace.** Replay a real session JSONL slice (`~/.pi/agent/sessions/...`), provider event stream, or terminal key/mouse sequence through the target path in isolation.
4. **Standalone CLI / headless `pi` invocation** with fixture flags (`pi --no-extensions -e ./src/index.ts ...`), diffing stdout or screen output against a known-good snapshot.
5. **Property / fuzz loop.** For "sometimes wrong output" (wrapping, ANSI slicing, scroll math), run 1000 randomized widths/inputs and assert invariants.
6. **Bisection harness.** When a regression appeared between two commits, automate the check for `git bisect run`.
7. **Differential loop.** Run the same input against two host/theme states and diff `harness.screen().text()`.
8. **HITL bash script.** Last resort when only a live terminal emulator reproduces a host quirk: drive the human via `scripts/hitl-loop.template.sh` so captured output feeds back deterministically.

Build the right feedback loop, and the bug is 90% fixed.

### Tighten the loop

Treat the loop as a product. Once you have _a_ loop, **tighten** it:

- Can I make it faster? (Cache setup, skip unrelated init, narrow the test scope.)
- Can I make the signal sharper? (Assert on the specific symptom, not "didn't crash".)
- Can I make it more deterministic? (Pin time, seed RNG, isolate filesystem, freeze network.)

A 30-second flaky loop is barely better than no loop; a 2-second deterministic one is tight, a debugging superpower.

### Non-deterministic bugs

The goal is not a clean repro but a **higher reproduction rate**. Loop the trigger 100×, parallelise, add stress, narrow timing windows, inject sleeps. A 50%-flake bug is debuggable; 1% is not, so keep raising the rate until it's debuggable.

### When you genuinely cannot build a loop

Stop and say so explicitly. List what you tried. Ask the user for: (a) access to whatever environment reproduces it, (b) a redacted captured artifact (HAR file, log dump, core dump, screen recording with timestamps), or (c) permission to add temporary production instrumentation. Do **not** proceed to hypothesise without a loop.

### Completion criterion: a tight loop that goes red

Phase 1 is done when the loop is **tight** and **red-capable**: you can name **one command** (a script path, a test invocation, a curl) that you have **already run at least once** (show the invocation and its output, redacted), and that is:

- [ ] **Red-capable**: it drives the actual bug code path and asserts the **user's exact symptom**, so it can go red on this bug and green once fixed. Not "runs without erroring"; it must be able to _catch this specific bug_.
- [ ] **Deterministic**: same verdict every run (flaky bugs: a pinned, high reproduction rate, per above).
- [ ] **Fast**: seconds, not minutes.
- [ ] **Agent-runnable**: you can run it unattended; a human in the loop only via `scripts/hitl-loop.template.sh`.

If you catch yourself reading code to build a theory before this command exists, **stop: jumping straight to a hypothesis is the exact failure this skill prevents.** No red-capable command, no Phase 2.

## Phase 2: Reproduce + minimise

Run the loop. Watch it go red as the bug appears.

Confirm:

- [ ] The loop produces the failure mode the **user** described, not a different failure that happens to be nearby. Wrong bug = wrong fix.
- [ ] The failure is reproducible across multiple runs (or, for non-deterministic bugs, reproducible at a high enough rate to debug against).
- [ ] You have captured the exact symptom (error message, wrong output, slow timing) so later phases can verify the fix actually addresses it.

### Minimise

Once it's red, shrink the repro to the **smallest scenario that still goes red**. Cut inputs, callers, config, data, and steps **one at a time**, re-running the loop after each cut, and keep only what's load-bearing for the failure.

Why bother: a minimal repro shrinks the hypothesis space in Phase 3 (fewer moving parts left to suspect) and becomes the clean regression test in Phase 5.

Done when **every remaining element is load-bearing**: removing any one of them makes the loop go green.

Do not proceed until you have reproduced **and** minimised.

## Phase 3: Hypothesise

Generate **3–5 ranked hypotheses** before testing any of them. Single-hypothesis generation anchors on the first plausible idea.

Each hypothesis must be **falsifiable**: state the prediction it makes.

> Format: "If <X> is the cause, then <changing Y> will make the bug disappear / <changing Z> will make it worse."

If you cannot state the prediction, the hypothesis is a vibe: discard or sharpen it.

**Show the ranked list to the user before testing.** They often have domain knowledge that re-ranks instantly ("we just deployed a change to #3"), or know hypotheses they've already ruled out. Cheap checkpoint, big time saver. Don't block on it; proceed with your ranking if the user is AFK.

## Phase 4: Instrument

Each probe must map to a specific prediction from Phase 3. **Change one variable at a time.**

Tool preference:

1. **Debugger / REPL inspection** if the env supports it. One breakpoint beats ten logs.
2. **Targeted logs** at the boundaries that distinguish hypotheses.
3. Never "log everything and grep".

**Tag every debug log** with a unique prefix, e.g. `[DEBUG-a4f2]`. Cleanup at the end becomes a single grep. Untagged logs survive; tagged logs die.

**Perf branch.** For performance regressions, logs are usually wrong. Instead: establish a baseline measurement (timing harness, `performance.now()`, profiler, query plan), then bisect. Measure first, fix second.

## Phase 5: Fix + regression test

Write the regression test **before the fix**, but only if there is a **correct seam** for it.

A correct seam is one where the test exercises the **real bug pattern** as it occurs at the call site. If the only available seam is too shallow (single-caller test when the bug needs multiple callers, unit test that can't replicate the chain that triggered the bug), a regression test there gives false confidence.

**If no correct seam exists, that itself is the finding.** Note it. The codebase architecture is preventing the bug from being locked down. Flag this for the next phase.

If a correct seam exists:

0. If currently on `main`, create an isolated Worktrunk worktree first (`wt switch -c fix/<slug> --no-cd --yes`) and perform all edits and checks inside that worktree.
1. Turn the minimised repro into a failing test at that seam (add a new test without altering or deleting existing lines in `tests/` or touching `tests/harness/` without explicit user approval, per `docs/adr/0009-frame-invariants-and-bugfix-test-lock.md`).
2. Watch it fail. If you forced the red by mutating code or a fixture, `diff` against a pristine copy to prove the mutation landed before you trust it.
3. Check sibling variants and surfaces (for example, all chip kinds or all viewport surfaces sharing the contract) so the fix addresses the pattern rather than a single symptom, then apply the fix. If 2-3 fix attempts fail or break existing tests, revert `src/` edits (`git checkout -- src/`), keep the failing regression test, and stop to re-evaluate hypotheses with the user.
4. Watch it pass and run `npm run check:bugfix` (if configured in `package.json`) to verify existing tests stayed intact.
5. **Post-fix simplify & slop pass** (before wrapping up, while tests are green): inspect your own `git diff` and check for:
   - dead helpers, tokens, imports, or superseded branches that should be removed now that the fix landed;
   - new monkey-patches (`hookMethod`), `Symbol.for` registries, duck-typed casts into host internals, or extra boolean flags that could be avoided by simplifying an existing seam;
   - repeat-touch hotspot check: run `git log -n 10 --oneline -- <touched-slice>`; if this is the 2nd+ `fix:` in the same feature slice recently, surface that hotspot to the user in Phase 6 and suggest a targeted `/retro <slice>` audit + separate `refactor:` pass rather than stacking more patches.
6. Re-run the Phase 1 feedback loop against the original (un-minimised) scenario.

## Phase 6: Cleanup & PR Triage

Required before proposing a merge into `main`:

- [ ] Original repro no longer reproduces (re-run the Phase 1 loop)
- [ ] Regression test passes and `npm run check:bugfix` succeeds (or absence of seam is documented)
- [ ] Post-fix simplify pass completed: dead code removed, any new `hookMethod`/host-internal cast or repeated-hotspot (`2+` recent `fix:` in the same slice) reported explicitly to the user
- [ ] All `[DEBUG-...]` instrumentation and temporary `tests/.scratch/*` files removed
- [ ] Confirmed root-cause hypothesis stated in the commit and PR summary
- [ ] Systemic guardrail checkpoint (never applied silently, and asked **before** offering any merge): state in 1–2 sentences whether this bug class can be caught globally by a frame invariant in `tests/harness/frame-invariants.ts` (`ADR-0009`) or an AST/boundary rule in `oxlint.config.ts` (`ADR-0010`), and confirm whether to include it on the branch before opening the PR (when an approved guardrail commit touches `tests/harness/` on a `fix:`-titled PR, commit it separately as `test(harness): ...` and attach `--label allow-harness-edits` on the PR)
- [ ] PR + external review bots + `pr-triage` (`0/2`) completed: write `/tmp/pi-ui-acceptance-<slug>/{spec-brief.md,proof.md}` (validated with `node .agents/skills/deliver/scripts/verify-proof.mjs --dir /tmp/pi-ui-acceptance-<slug> --worktree "$PWD"`), `git push -u origin HEAD`, open/update the GitHub PR (`gh pr create --base main --body-file ...`), and run `subagent` `agent: "pr-triage"` (`0/2`). Surface any `AUTHOR_DECISION` items to the user first; offer to land into `main` (`wt merge --no-commit --no-rebase --yes`, then push `main` and delete the remote branch per `AGENTS.md`) **only after** `pr-triage` settles with `READY`
