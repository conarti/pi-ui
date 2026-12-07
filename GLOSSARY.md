# `@conarti/pi-ui`

Interactive terminal UI package for Pi: structured transcript cards, turn navigation, session execution modes, line-commentable plan review, modal dialogs, and blue-toned themes.

## Language

### Modes & Planning

**Session Mode**:
The active tool-governance posture of a session: `Always-approve` (default, runs tool calls without interactive prompts unless blocked by a deny rule), `Plan` (allows writing only the session `Plan` file while blocking other file edits until `Plan Approval`), or `Auto` (automatically runs safe local edits and reviewed commands while surfacing risky or protected calls in a `Permission Prompt`).
_Avoid_: Code mode, Auto-Safe, Ask mode, sandbox state

**Permission Prompt**:
The interactive approval surface raised when `Auto` mode or a permission rule holds a tool call, offering one-off approval, scoped per-project `Always allow` / `Never allow` grants, inline rejection notes back to the model, or switching to `Always-approve`.
_Avoid_: Auto-Safe confirmation, alert dialog

**Plan**:
The session-scoped Markdown proposal authored during `Plan` mode before implementation begins, capturing context, recommended approach, critical files, reusable utilities, and verification steps.
_Avoid_: Chat checklist, todo list, step widget

**Plan Approval**:
The interactive review view opened when the agent proposes exiting `Plan` mode, where the user reads the `Plan`, attaches line or range comments, writes revision notes, approves implementation, or abandons planning.
_Avoid_: Plan Studio, plan editor, comment popup

**Shell Effect**:
The classification of a shell command as strictly read-only versus potentially mutating (accounting for redirections, opaque subshells, mutating flags, package scripts, and code interpreters), shared between execution guards and tool-call summaries.
_Avoid_: Destructive regex, command whitelist

### Transcript & Viewport

**Turn**:
A single user prompt in the active session branch together with the response exchange that follows it, indexed sequentially even when older prompts are compacted out of the live transcript.
_Avoid_: Step, entry, message row

**Sticky Prompt**:
The active `Turn`'s user prompt card pinned at the top edge of the transcript viewport while its exchange is in view, displaced upward when the next `Turn`'s prompt reaches it.
_Avoid_: Pinned header, prompt banner, sticky toolbar

**Outline Rail**:
The narrow right-margin navigation strip displaying `Turn` ticks, scroll-jump arrows, and a `Hover Popup` preview in place of a blocky transcript scrollbar.
_Avoid_: Timeline gutter, minimap, custom scrollbar

**Prompt Chip**:
An atomic inline pill representing an attached image, pasted text block, or quoted passage inside the composer draft and the submitted user prompt card.
_Avoid_: Attachment path, paste marker, quote widget

**Skill Chip**:
An atomic inline clickable pill representing an invoked skill across the composer draft, queued and submitted user prompt surfaces, `Sticky Prompt`, and agent skill-invocation rows in the transcript, opening its skill document in a `Hover Popup`.
_Avoid_: Skill badge, skill invocation banner, raw skill XML

**Prompt Suggestion**:
A dimmed predicted follow-up reply shown inside an empty composer draft after an assistant response completes, ready to accept into the draft or dismiss.
_Avoid_: Next prompt, ghost text, inline autocomplete

**Tool Density**:
The transcript verbosity preset (`Balanced` by default, `Compact`, `Grouped`, `Diff Focus`, or `Detailed`) governing how read/search explorations, file diffs, and command outputs fold or stay visible inline.
_Avoid_: Tool theme, compact mode, vendor style

**Response Metrics**:
The quiet summary row beneath each assistant step and turn reply showing time to the first provider event (`ttft`, starred as `ttft*` when that instant is not the first token), end-to-end step throughput (`tok/s`), and total turn duration (`Worked for …` on final steps), opening session usage statistics on click. When consecutive tool steps fold into a collapsed group, intermediate step rows fold with them and only the last displayable step row surfaces beneath the group.
_Avoid_: Stamp footer, step timer, token footer

**Silent Mode**:
The toggleable transcript posture (`/silent`, `ctrl+'`) that hides intermediate assistant steps, thinking blocks, tool-call rows, and transient status notices so only user prompts and final assistant replies remain visible, showing a quiet breathing bar under the active prompt while working.
_Avoid_: Quiet mode, answer-only view, zen mode

### Overlays

**Modal Card**:
A framed, focus-capturing dialog centered over the viewport (Command Palette, `Settings Modal`, `Context Inspector`, permission prompt) that blocks other modal dialogs until closed.
_Avoid_: Popup, toast, inline widget

**Settings Modal**:
The categorized, type-to-filter `Modal Card` for inspecting, live-previewing, toggling, and resetting host and interface preferences in one place.
_Avoid_: Config file editor, raw selector

**Context Inspector**:
The three-tab `Modal Card` (`Context usage`, `Session usage`, and `Session info`) presenting active context window breakdown, per-turn token/latency/cost telemetry, and session metadata.
_Avoid_: Stats popup, raw token dump

**Hover Popup**:
A transient, non-capturing overlay anchored near a hovered element or text selection (such as the `Outline Rail` preview, `Prompt Chip` preview, or selection quote action) that never steals input focus or blocks a `Modal Card`.
_Avoid_: Modal, dialog

### Chrome & Appearance

**Shortcuts Bar**:
The optional single-line context-sensitive hint strip beneath the composer or an active blocking card displaying non-obvious keyboard shortcuts and clickable actions for the current focus state.
_Avoid_: Footer bar, keybind legend, static help row

**Status Bar**:
The bottom session strip showing workspace path, git branch, active turn timer, context window usage, model, thinking level, and filtered extension badges.
_Avoid_: Powerline widget, statusline plugin

**Appearance Mode**:
Whether the interface follows the operating system's light and dark appearance automatically using a configured theme pair (`Auto`) or stays pinned to a single theme.
_Avoid_: Terminal palette sync, dark-mode hack

### Extensions

**Slot Arbitration**:
The user-governed choice of which extension owns a contended host UI capability (such as header, footer, composer, working indicator, command, shortcut, or renderer) when `@conarti/pi-ui` and a third-party extension register for the same slot.
_Avoid_: Plugin blocklist, extension conflict hack, last-writer-wins

### Delegation

**Subagent**:
An isolated child agent run delegated by the main session with a clean context window, an optional `Agent Profile`, and its own resolved model, thinking level, and permitted tool set, returning a condensed result synchronously to the calling `Turn` or asynchronously to the parent session when launched in the background or automatically detached after exceeding the configured foreground wait threshold.
_Avoid_: Worker thread, side chat, swarm member, background daemon

**Agent Profile**:
A named role definition specifying a `Subagent`'s purpose, behavioral instructions, default launch posture (synchronous foreground or detached background), default model and thinking preferences, and allowed tools.
_Avoid_: Persona, custom mode, prompt template, agent plugin

