# `GLOSSARY.md` Format

## Structure

```md
# `@conarti/pi-ui`

{One-sentence description of the package scope.}

## Language

### {Cluster Heading}

**Sticky Prompt**:
The active `Turn`'s user prompt card pinned at the top edge of the transcript viewport while its exchange is in view, displaced upward when the next `Turn`'s prompt reaches it.
_Avoid_: Pinned header, prompt banner, sticky toolbar
```

## Rules

- **Be opinionated**: pick one canonical term and list rejected synonyms (including external product names) under `_Avoid_`.
- **Keep definitions tight**: 1–2 sentences defining what the concept *is* in the user/domain model, free of file paths or implementation details.
- **Domain-specific only**: include concepts specific to `@conarti/pi-ui` (modes, viewport chrome, overlays, subagent profiles); omit generic programming or TypeScript terms.
- **Group into natural clusters** (`Modes & Planning`, `Transcript & Viewport`, `Overlays`, `Delegation`, etc.).
