# `@conarti/pi-ui`

## Non-obvious invariants

- **Host-provided packages**: keep `@earendil-works/pi-ai`, `@earendil-works/pi-agent-core`, `@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui`, and `typebox` in `peerDependencies` (`"*"`) only (locate installed host package roots via `node scripts/resolve-host-pi.mjs --print-dir` / `--print-tui-dir`, or full JSON/version via `node scripts/resolve-host-pi.mjs`). Physical copies in `dependencies` bypass Pi's runtime module mapping and duplicate component classes.
- **Package resource isolation**: `package.json` declares explicit `pi.extensions` and `pi.themes` paths. Keep `pi.skills` unset so project-scoped engineering skills in `.agents/skills/` apply only when working inside this repository.
- **Fullscreen viewport coexistence**: when modifying the session header, `ScrollView` margins, `Sticky Prompt`, scroll indicators, `Outline Rail`, or `Turn` projection, preserve full-width `ScrollView` content with composited chrome (see `docs/adr/0002-composited-viewport-chrome.md`, `src/shared/fullscreen-layout.ts`, `src/shared/host-margins.ts`, `src/shared/turn-session.ts`, and `src/shared/turn-viewport.ts`).
- **Overlays**: route transient `Hover Popup` surfaces through `src/shared/hover-popup.ts` and modal guards through `hasBlockingModalOverlay(tui)` in `src/shared/modal-card.ts` (review rules in `CODING_STANDARDS.md`).
- **Host TUI runtime contracts**: when modifying viewport compositing, transcript render caching, column margins/widgets, wheel routing (`overscroll = "contain"`), mouse selection, inline/thumbnail images, `CustomEditor` frames, prompt/skill text surfaces, `Slot Arbitration`, self-rendered tools (`exposure: "model-only"`), `before_agent_start` prompt sections, `ExtensionRunner` provider capture, busy-turn interrupts, terminal suspend/resume, headless `pi` CLI spawns, or keyboard/pointer modifiers, read `docs/host-tui-contracts.md`.
- **Self-sufficient Subagent ergonomics**: solve `Subagent` delegation ergonomics inside the `subagent` tool, `Agent Profile` model, and `<available_subagents>` catalog guidance rather than patching vendored upstream skills in `.agents/skills/`.
- **Design posture**: English-first (`en`) UI via `src/shared/i18n.ts`; blue-toned palettes without purple or turquoise accents; zero background token spend without explicit user opt-in; keyboard + mouse friendly without Vim mode.
- **Worktrees via Worktrunk (`wt`)**: before the first file edit while on `main`, create a worktree via `wt switch -c <branch> --no-cd --yes` and run all edits, checks, and live Pi previews (`npm run preview:wt -- ...`) inside that worktree instead of editing primary `main` or using raw `git worktree`. When acting from primary `main` on an existing worktree branch, target that worktree and check `<wt>/AGENTS.md` if it diverges from `main`. Hooks in `.config/wt.toml` handle `node_modules/` cloning, lockfile sync, and pre-merge checks; merge branches combining `fix:` with `test:`/`refactor:` commits via `wt merge --no-squash --yes` so `bugfix-lock` evaluates each commit separately, and pass `--no-verify` only when requested.

## Agent skills

### Issue tracker

Issues and specs are tracked in GitHub Issues on `conarti/pi-ui` via `gh` (off-TTY `--comments` omits the body; read with `--json` per `docs/agents/issue-tracker.md`).

### Triage labels

Default five-role vocabulary (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context layout (`GLOSSARY.md` at repo root and `docs/adr/`, created lazily). See `docs/agents/domain.md`.

### Prototyping

UI prototypes target Pi's terminal TUI rather than web routes. When exploring 2+ visual/layout options (spacing, separators, chrome density) or running `/prototype` for UI changes, read `docs/agents/prototyping.md` before modifying production tests.
