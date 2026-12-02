# Coding Standards

Review-stage conventions for `@conarti/pi-ui`. Mechanical invariants (AST complexity and module boundaries via `oxlint` + `eslint-plugin-boundaries`, dead-code elimination via `knip`, zero-new-clones duplication baseline via `jscpd` (`.jscpd.json` + `.jscpd.semantic.json`), commit formatting via `commitlint`, host peer isolation via `scripts/check-standards.mjs`, and TypeScript types) are enforced automatically by `npm run check`.

## Domain Naming

- Name internal files, classes, types, state properties, and configuration presets after the canonical terms defined in [GLOSSARY.md](GLOSSARY.md).
- Keep external product names out of internal module filenames and canonical union types even when an issue or spec references an external TUI for visual comparison, unless a type explicitly models cross-harness filesystem compatibility layers (such as `.claude/agents` profile discovery). Preserve legacy serialized config keys only inside narrow migration parsers when backward compatibility requires it.

## Comments

- Write comments in English using block syntax (`/* ... */` or `/** ... */`).
- Reserve comments for non-obvious invariants, host-runtime quirks, and protocol edge cases ("why"). Let clear function, variable, and test names express "what" without step-by-step narration comments inside test bodies.

## Overlays & Modal Guards

- Guard every transient `nonCapturing: true` `Hover Popup` (`Outline Rail` preview, composer and sent-card `Prompt Chip` previews, mouse-selection quote popup) with `hasBlockingModalOverlay(tui)` from `src/shared/modal-card.ts` so both overlay `Modal Card` dialogs and non-overlay blocking views (`ask_user` questionnaires) suppress hover popups consistently.
- Dismiss transient `Hover Popup` overlays immediately on `Esc`, viewport scroll (`scrollTo`, `scrollBy`, `scrollToStart`, `scrollToEnd`, wheel), pointer leave, and session shutdown.

## Module Boundaries & Theme Discipline

- Expose explicit public methods on custom TUI components (such as coordinate or hit-test helpers on `PiUiComposerEditor`) rather than reading inherited private `Editor` fields from feature modules.
- When an edit pushes a module over `eslint/max-lines`, split along a cohesive responsibility boundary instead of collapsing line breaks or formatting to barely fit at the line cap.
- Derive surface, border, pill, and animation colors from adaptive light/dark blue-slate theme tokens and RGB helpers, supporting both `truecolor` and `256color` terminals without purple or magenta accents.

## Real-Host Integration Testing (`ADR-0006`)

- Boot Pi's real `InteractiveMode`, `createAgentSessionRuntime`, real package themes (`midnight-cobalt` / `one-blue-light`), and `registerFauxProvider` via `tests/harness/interactive-harness.ts` for all UI and extension integration suites, substituting only process-edge ports (`VirtualTerminal`, `fauxProvider` streams, per-test temp `cwd`/`agentDir`, and `HostClipboardProvider`).
- Drive UI interactions through outer terminal/session inputs (keyboard sequences, bracketed pastes, SGR mouse sequences, slash commands) and assert on parsed `TerminalScreen` snapshots (`harness.screen()`) and public session/disk state. Reserve direct unit tests (`loadPackageThemes()` when a `Theme` is needed) strictly for pure combinatorial modules.
