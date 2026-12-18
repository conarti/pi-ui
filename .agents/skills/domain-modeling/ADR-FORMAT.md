# ADR Format

ADRs live in `docs/adr/` with 4-digit sequential numbering (`0001-slug.md`, `0002-slug.md`, …; scan `docs/adr/` for the highest number and increment by one).

## Template

Keep ADRs narrow and free of ceremonial headings—1 to 3 dense paragraphs (see `docs/adr/0008-*.md` through `docs/adr/0012-*.md`):

```md
# {Specific decision and invariant title}

{Paragraph 1 — concrete problem/failure mode and why the naive approach breaks in Pi's host TUI runtime.}

{Paragraph 2 — exact architectural decision, boundary/mechanical enforcement, and deliberate trade-offs.}
```

Add optional subsections (`Considered Options`, `Consequences`, or `Status: superseded by ADR-NNNN`) only when omitting them would lose non-obvious context.

## Bar for recording an ADR

Record an ADR only when a decision is **hard to reverse**, **surprising without context** (prevents future agents or maintainers from "fixing" a deliberate constraint), and **the outcome of a real trade-off** (such as host peer resolution, composited viewport chrome, real `InteractiveHarness` testing, or bugfix test locks).
