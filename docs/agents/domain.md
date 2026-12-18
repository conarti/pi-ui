# Domain Docs

Single-context domain documentation layout for `@conarti/pi-ui`:

- **`GLOSSARY.md`** at the repository root defines canonical domain terms and rejected `_Avoid_` synonyms. Read it before naming modules, types, settings, or tests.
- **`docs/adr/`** records narrow, 1–3 paragraph architectural decisions and invariants (`0001-*.md` …). Check ADRs touching the slice before modifying host integration, viewport chrome, overlays, testing harnesses, or module boundaries.

When introducing or reshaping domain concepts or recording a hard-to-reverse architectural trade-off, load the `domain-modeling` skill.
