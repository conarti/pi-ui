---
name: domain-modeling
description: Build and sharpen the project's domain model. Use when discussing codebase terminology, writing or editing GLOSSARY.md, or recording or editing an ADR in docs/adr/.
---

# Domain Modeling

Actively sharpen `@conarti/pi-ui`'s domain model as you design: challenge overloaded terms, stress-test boundaries against concrete TUI scenarios, and record terminology or non-obvious architectural trade-offs concisely without filler. (Merely reading `GLOSSARY.md` for vocabulary is a baseline habit; invoke this skill when changing the model itself.)

## Layout

Single-context repository layout:

```text
/
├── GLOSSARY.md
├── docs/adr/
│   └── NNNN-short-slug.md
└── src/
```

## Discipline

- **Challenge against `GLOSSARY.md`**: when a prompt, type, or module name conflicts with `GLOSSARY.md` (or leaks external product names into internal identifiers, violating `CODING_STANDARDS.md`), surface the conflict immediately and ask which canonical term wins.
- **Sharpen fuzzy language**: when a term blurs two distinct concepts (e.g., `Modal Card` vs `Hover Popup`, `Turn` vs assistant step, `Prompt Chip` vs `Skill Chip`), propose precise canonical terms and `_Avoid_` aliases.
- **Stress-test with concrete TUI scenarios**: probe edge cases across viewport widths, scroll positions, `Silent Mode`, overlay precedence, and session compaction.
- **Cross-reference with `src/`**: verify claims about current behavior against the code before locking terms or decisions.
- **Update `GLOSSARY.md` inline**: capture resolved terms immediately using [GLOSSARY-FORMAT.md](./GLOSSARY-FORMAT.md). Keep `GLOSSARY.md` strictly conceptual—no file paths, implementation mechanics, or specs.
- **Offer ADRs sparingly**: create an ADR under `docs/adr/` using [ADR-FORMAT.md](./ADR-FORMAT.md) only when all three hold:
  1. **Hard to reverse**: changing direction later carries real structural cost.
  2. **Surprising without context**: a future reader or agent would try to "simplify" or undo a deliberate constraint.
  3. **Genuine trade-off**: credible alternatives existed and were rejected for specific reasons.
