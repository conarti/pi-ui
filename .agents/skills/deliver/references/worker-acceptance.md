# Background Worker Acceptance Guide (`/deliver`)

Read `/tmp/pi-ui-acceptance-<slug>/spec-brief.md` completely before editing code. Work strictly inside your assigned Worktrunk worktree—leave primary `main` and sibling worktrees untouched.

## 1. Implementation & Mechanical Gates (`Red -> Green`)

1. Read `CODING_STANDARDS.md`, `GLOSSARY.md`, and any ADRs or `docs/host-tui-contracts.md` sections cited in `spec-brief.md`.
2. **Write the failing test first** at the agreed seam (`tests/harness/interactive-harness.ts` `VirtualTerminal` + `fauxProvider` for UI/extension behavior; unit tests strictly for pure combinatorial modules):
   - Run only the targeted test file while iterating: `COLORTERM=truecolor TERM=xterm-256color npx vitest run <test-path>`.
   - **Bugfix lock (`ADR-0009`)**: on `fix:` tasks, add new regression tests without altering or deleting existing lines in `tests/` or touching `tests/harness/` unless `spec-brief.md` explicitly grants `ALLOW_TEST_EDITS=1` / `ALLOW_HARNESS_EDITS=1`. If a clean fix genuinely requires a structural refactor first, commit the pure refactor separately under `refactor(<scope>): ...` and the behavioral fix + new regression test under `fix(<scope>): ...`.
3. Implement the minimal clean change in `src/` preserving all invariants listed in `spec-brief.md`.
4. Run the full repository gate suite before committing:
   - For `fix:` branches/commits: `COLORTERM=truecolor TERM=xterm-256color npm run check:bugfix` (or `npm run check` + `node scripts/check-standards.mjs --bugfix-pr origin/main`).
   - For `feat:` / `refactor:` / `chore:` branches: `COLORTERM=truecolor TERM=xterm-256color npm run check`.

## 2. Capture `proof.md` (`TUI Proof` + `Decisions` + `Checks`)

Write `/tmp/pi-ui-acceptance-<slug>/proof.md` so a human reviewer can verify the change in 20 seconds without reading a 1,000-line diff.

If the slice affects any TUI rendering, layout, chip, overlay, prompt, or status line, capture actual `harness.screen().text()` output (either from your new `InteractiveHarness` test or a temporary gitignored `tests/.scratch/proof-<slug>.test.ts` deleted before commit) across the widths/states required by `spec-brief.md` (typically `80` and `120` columns). For purely non-visual internals (e.g., CLI scripts, AST lint rules, subprocess plumbing), start `## TUI Proof` with `[non-visual slice: <reason>]` followed by deterministic CLI/test output.

Use this exact 4-section Markdown structure (it doubles directly as the GitHub PR body):

```markdown
## Summary

- Closes #<issue> (or concise scope summary when no issue number exists).
- Plain-language `as-is -> to-be` delta in 2–3 bullets.

## TUI Proof

### Before / After (`80` & `120` cols)

```text
<actual harness.screen().text() frames or [non-visual slice: reason] + CLI output>
```

## Decisions

- <Each autonomous choice, edge-case fallback, or naming decision not spelled out verbatim in spec-brief.md, or "- None (followed spec-brief verbatim).">

## Checks

- `COLORTERM=truecolor TERM=xterm-256color npm run check` (pass)
- `node scripts/check-standards.mjs --bugfix-pr origin/main` (pass)
```

Validate your proof and commit gates mechanically before pushing:

```bash
node .agents/skills/deliver/scripts/verify-proof.mjs \
  --dir "/tmp/pi-ui-acceptance-<slug>" \
  --worktree "$PWD" \
  --base origin/main
```

## 3. Commit, Push, and Open/Update GitHub PR

1. Commit cleanly in the worktree using Conventional Commits (`feat(<scope>): ...`, `fix(<scope>): ...`, `refactor(<scope>): ...`) and re-run `verify-proof.mjs` if a new commit was created.
2. Push the worktree branch:
   ```bash
   git push -u origin HEAD
   ```
3. Create (or update) a ready-for-review GitHub PR targeting `main` using `proof.md` as the PR body so external reviewers (Appwrite Reviews / CodeRabbit) and the human see the full summary, TUI proof, and decisions:
   ```bash
   gh pr create --base main --title "<conventional title>" --body-file "/tmp/pi-ui-acceptance-<slug>/proof.md"
   ```
   *(If a PR already exists for the branch, update its body with `gh pr edit <number> --body-file "/tmp/pi-ui-acceptance-<slug>/proof.md"`.)*
4. Return a compact report to the coordinator: PR `#<number>` and URL, HEAD SHA, `verify-proof.mjs` status, and `Decisions`.
