# Host TUI Runtime Contracts

Verified runtime behaviors in `@earendil-works/pi-tui` and `@earendil-works/pi-coding-agent` that govern `InteractiveMode` renderer resolution, mode switches, viewport compositing, mouse selection, inline images, custom editors, and keyboard input.

## `InteractiveMode` Proxy Reference & Mode-Switch / `/reload` Lifecycle

1. **Proxy vs underlying renderer (`this.ui !== this.renderer`)**:
   - `InteractiveMode` wraps its active renderer (`this.renderer`: `TuiAltScreen` in `fullscreen` mode or `TuiMainScreen` in `regular` mode) inside `this.ui = createInteractiveTuiReference(() => this.renderer)`.
   - Extension UI callbacks (`ctx.ui.custom`, `ctx.ui.setEditorComponent`, `ctx.ui.setHeader`, `ctx.ui.setFooter`) always receive `this.ui` (`Proxy`), whereas `TuiAltScreen.prototype` methods (`compositeScrollToEndIndicator`, `getSelectionColumns`, `applySelection`, `dispatchMouseToLayout`, `handleMouseEvent`) execute with `this === this.renderer` via `Reflect.apply`.
   - Never key `WeakMap` / `WeakSet` registries on `tui` directly or compare `runtime.tui === self` by strict reference. Unwrap `tui` dynamically via `unwrapHostTui(tui)` (`tui.valueOf()`) and compare identities via `isSameHostTui(a, b)` in `src/shared/host-tui-tree.ts`.
   - `createInteractiveTuiReference` traps `get`, `set`, `has`, and `getPrototypeOf`, and omits `defineProperty` / `getOwnPropertyDescriptor`. Only call `Object.defineProperty` on an unwrapped renderer (`self` inside prototype hooks or `unwrapHostTui(tui)`), never on `this.ui`.

2. **Live `fullscreen` <-> `regular` mode transitions (`InteractiveMode.switchTuiMode`)**:
   - Switching TUI mode replaces `this.renderer` in-place (`TuiAltScreen` <-> `TuiMainScreen`) without emitting `session_shutdown` or `session_start`, and switching back to `fullscreen` constructs a brand-new `TuiAltScreen` instance while reusing `this.ui` and `this.fullscreenLayoutRoot`.
   - `InteractiveMode.switchTuiMode` checks `previousUi.hasOverlayEntries` (`overlayStack.length > 0`) before swapping renderers. Dismiss registered transient `nonCapturing: true` `Hover Popup` overlays (`src/shared/hover-popup.ts`, when no blocking `Modal Card` is open) before `switchTuiMode` evaluates `hasOverlayEntries` so hover popups never block TUI mode toggles while blocking `Modal Card` dialogs still guard the switch.
   - `HostRuntimeHandle` (`src/shared/host-runtime.ts`) evaluates `isFullscreen`, `scroll`, `chatContainer`, and `layoutRoot` dynamically against `unwrapHostTui(tui)` and emits `onModeChange` snapshots (re-emitting `1003h` pointer-motion on `regular` -> `fullscreen`). `mountFullscreenViewport` (`src/shared/fullscreen-layout.ts`) subscribes to `onModeChange`, detaching `ViewportChromeCompositor` (disposing `Sticky Prompt` / `Outline Rail`) on `fullscreen` -> `regular` and mounting a fresh `ViewportChromeCompositor` onto the new `TuiAltScreen` on `regular` -> `fullscreen`.

3. **Hot `/reload` lifecycle**:
   - `/reload` emits `session_shutdown({ reason: "reload" })`, reloads extensions, and emits `session_start({ reason: "reload" })` while keeping `this.renderer`, `this.ui`, `this.transcriptScrollView`, and `this.fullscreenLayoutRoot` intact.
   - Prototype patches installed through `hookMethod` hot-swap their handler functions in place without stacking wrappers, and `disposeActiveHostRuntime()` detaches the prior `ViewportChromeCompositor` before the reloaded extension mounts a fresh one.

4. **Terminal suspend/resume (`tui.stop` / `tui.start`) & external editors**:
   - In `fullscreen` mode (`TuiAltScreen.afterTerminalStop`), calling `tui.stop()` without `{ preserveScreen: true }` exits alt-screen (`\x1b[?1049l`) and dumps an un-scrolled `layoutRoot` fragment onto the main screen; in `regular` mode (`TuiMainScreen.beforeTerminalStop`), `{ preserveScreen: true }` skips moving the cursor below `previousLines`. Pass `tui.stop(runtime.isFullscreen ? { preserveScreen: true } : undefined)` in `withSuspendedTerminal` (`src/shared/host-runtime.ts`).
   - Only genuine terminal editors (`vim`, `nvim`, `nano`, `hx`, etc.) share the TTY via `withSuspendedTerminal`; known GUI editors (`code`, `cursor`, `zed`, `subl`, JetBrains IDEs, etc.) must strip blocking wait flags (`--wait`, `-w`, `-W`) and spawn detached with `stdio: "ignore"` (`src/shared/link-targets.ts`, `src/shared/host-os-adapters.ts`) so Pi never leaves alt-screen or blocks while a GUI tab remains open.

## Viewport Compositing, Wheel Routing & Selection Render Order

1. **`TuiAltScreen.doRender()` order & symmetric margin grid**:
   - A fixed 3-row session header (`[blank, content, blank]`) mounts statically at `fullscreenLayoutRoot` index `0` outside `ScrollView` (suppressing the inner `headerContainer` inside `ScrollView.documentContainer`) so `viewportHeight` remains constant during scrolling and `Sticky Prompt` anchors cleanly at `y = 3`.
   - **Suppressed `headerContainer` stale `childLines` (`quietStartup: "header" | false`)**: when `quietStartup !== true`, `InteractiveMode.init()` renders `headerContainer` and caches its `childLines` before `session_start` overrides `headerContainer.render` to return `[]`. Structural walkers (`collectStructuralUserMetrics` in `src/shared/turn-viewport.ts`) must skip zero-height children (`partHeight <= 0`) and anchor nested container spans to the parent's rendered `partHeight` rather than trusting cached `Container.childLines`. Because `InteractiveHarness` defaults to `quietStartup: true`, startup-sensitive viewport regressions must also test `quietStartup: "header"` / `false`.
   - `renderLayoutFrame()` builds the layout tree (`{ root, width, height, lines, primaryScrollView, renderCache }`), where each box node holds `{ component, rect, clip, children, scrollView?, scrollContentLines?, layer }`. Walk `root.children` recursively to locate `node.scrollView === scroll`.
   - Suppress the host's native blocky scrollbar and `Jump to latest message` banner (`over-scrollbar`) so full-bleed cards stay aligned across `x = 2 .. width - 3` via `installHostMargins` (`src/shared/host-margins.ts`; outer frames such as `Composer`, `Tool Calls`, and `Modal Card` span `[2 .. width - 3]`, while inner dialogue prose, right-aligned timestamps on `User Prompt` / `Response Metrics`, and custom `above`/`below` editor widgets align to `[4 .. width - 5]`) without a 1-column jump when scrollback overflows; composite `Outline Rail` inside the right 2-column margin (`width - 2 .. width - 1`) alongside centered `▲`/`▼` scroll indicators.
   - **Unshifted slot-local coordinates & explicit frame geometry**: `ViewportChromeCompositor` always dispatches unshifted slot-local pointer coordinates (`x` in `0 .. width - 1`, `y` in `0 .. visibleHeight - 1`, `height = visibleHeight`) to `Sticky Prompt` (which translates `y + pushOffset` internally), consumes explicit `OutlineRailFrame` (`{ lines, bounds }`) from `Outline Rail`, publishes read-only `ActiveViewportGeometry` (`getActiveViewportGeometry(tui)`) for selection quoting and frame invariants, and owns viewport scroll-anchor preservation (`preserveViewportAnchor`) across `Silent Mode`, `Tool Density` folding, and `Ctrl+O` / `Ctrl+T` relayouts.
   - `compositeScrollToEndIndicator` and `compositeOverlays` execute **before** `applySelection(screen, nextLayout)`.
   - Mask selection cells across composited `Sticky Prompt` rows, the active `Outline Rail` block (`[upY .. downY]` at `width - 2 .. width - 1`), and visible `renderedOverlayLayouts` rects so underlying transcript selections never invert-highlight chrome or `Hover Popup` surfaces.

2. **Wheel routing (`TuiAltScreen.prototype.routeWheel` & `overscroll = "contain"`)**:
   - Dispatch `wheel` events (`event.wheelDelta`) to topmost visible `Modal Card` / scrollable `Hover Popup` overlays, 6-row streaming `Thinking` windows, and overflowed `Composer` drafts before scrolling the primary `ScrollView`.
   - Enforce `overscroll = "contain"` on locally scrollable surfaces: wheel events inside an open scrollable `Hover Popup` scroll the popup without dismissing it or moving the transcript underneath; wheel events outside dismiss transient `Hover Popup`s and scroll the underlying target.

3. **Selection mouse lifecycle & clean copy (`TuiAltScreen.handleMouseEvent`)**:
   - Default `copyOnSelect` to `false`: releasing a drag or multi-click highlights the selection without overwriting the system clipboard and mounts a `[Copy]  [Quote · Alt+Q]` `Hover Popup` (or `✓ Copied · [Quote · Alt+Q]` when `copyOnSelect = true`).
   - Left-button `press` calls `clearTextSelection()` before component `click` handlers fire on release. Consume `press` inside the selection popup (`{ handled: true, render: false }`) and read the snapshotted clean selection text on `click`.
   - `TuiAltScreen` synthesizes a `"click"` event on release **only** when the target component returned handled (`true` / `{ handled: true }`) on `"press"`. Any clickable overlay or `Hover Popup` body that dismisses on `"click"` must consume `"press"` (`true`), or `"click"` never fires and the press falls through to start background text selection.
   - Clean selection extraction skips collapsed `✦ Thought for …`, collapsed `Tool Calls`, and `Response Metrics` (`Worked for …`) rows during multi-block drags, preserves `` `inline code` `` backticks, and unwraps soft terminal line wraps without frame borders or left margin spaces while keeping paragraph breaks and code-block line breaks intact.
   - While `selectionPressActive === true`, pass `drag` and `release` events through `ViewportChromeCompositor` so dragging across `Sticky Prompt` or `Outline Rail` continues auto-scrolling and releases cleanly.

## Inline Terminal Images Under Composited Chrome

- **Kitty (`\x1b_G...\x1b\\`), iTerm2 (`\x1b]1337;File=...\x07`), and half-block thumbnails (`renderImage`)**:
  - Strip inline image sequences on rows fully covered by `Sticky Prompt` before compositing text over them.
  - For multi-row Kitty placements partially covered by `Sticky Prompt`, relocate the placement anchor to the first uncovered row (`stickyBottom`) with adjusted `y` / `h` / `r` crop parameters so uncovered bottom rows remain visible during scrolling.
  - `@earendil-works/pi-tui`'s half-block `▀` fallback emits `\x1b[49m` (default background) on uncovered half-rows; pass elevated `popupSurfaceBg` through `paintThemeSurfaceRow` across every thumbnail row inside popups.

## Custom Composer Frame (`CustomEditor`)

- **Padding and border ownership**:
  - Pin `paddingX = 0` on `CustomEditor` subclasses that draw custom left and right frame borders so `Editor` wrap math matches the inner content width (`width - leftMargin - rightMargin`).
  - Guard minimum wrap width at narrow terminal columns (`maxWidth >= 2`) so wide graphemes never recurse in `Editor.wordWrapLine`.
  - Paint top, side, and bottom borders via internal state rather than relying on `this.borderColor`, because `InteractiveMode.updateEditorBorderColor()` overwrites `editor.borderColor` on thinking-level and mode transitions.

## Multi-Layout Keyboard & Modified Pointer Input

- **Modified link clicks (`Cmd+Click` / `Ctrl+Click`)**:
  - Emit native OSC 8 hyperlinks (`https://...`, `file://...`) when `getCapabilities().hyperlinks` is true, and preserve SGR bit `128` (`event.super`) in `TuiAltScreen.prototype.createMouseEvent`.
  - xterm.js-based hosts (`Herdr`, `VS Code`) encode macOS `Cmd+Click` (`metaKey`) as SGR bit `8` (`event.alt === true`); treat `event.alt || event.ctrl || event.super || event.meta` on link hitboxes as direct open while keeping plain click for `LinkTargetPopup`.

- **Dispatch order**:
  - `ctx.ui.onTerminalInput` listeners run inside `TuiBase.handleTerminalInput` before `CustomEditor.handleInput` (`onExtensionShortcut` -> editor keybindings). Returning `{ data }` rewrites the sequence for all downstream shortcut matchers.
- **Normalization precedence**:
  - Track bracketed paste state (`\x1b[200~` .. `\x1b[201~`) statefully across split chunks and pass paste payloads through untouched.
  - When Kitty CSI-u includes `:baseLayoutKey` (`\x1b[codepoint:shifted:base;modu`), trust `:baseLayoutKey` before consulting macOS `Option`-composed character tables so non-US physical layouts (`Russian`, `RussianWin`, `QWERTZ`) never misroute chords.
  - Rewrite Cyrillic codepoints and `Option`-composed symbols only when modifier bits (`Alt`, `Ctrl`, `Super`), `ESC` prefixes, or registered `alt+<letter>` Option chords apply, preserving plain printable text entry.

## Session queue, prompt text fan-out, renderer ownership, and summary indexing

- **Six host surfaces consume stored/queued user prompt text**: when Pi expands `/skill:<name>` into `<skill name="...">...</skill>` XML or serializes `[Image #N: /path]` and `Prompt Chips`, reconstruct clean pills/text across all six consumers: (1) `UserMessageComponent` (`user-prompt.ts`), (2) `Sticky Prompt` and `Outline Rail` (`turn-session.ts` / `turn-viewport.ts`), (3) `Steer`/`FollowUp` queue strip display and `[Edit · Alt+↑]` / `handleDequeue` editor restore (`mid-turn-queue.ts`), (4) `/tree` (`TreeList.getEntryDisplayText` plus `customType === "skill"` entries), (5) `/fork` (`UserMessageSelectorComponent`) and `/resume` (`SessionSelectorComponent`), and (6) `CustomEditor.addToHistory` / branch draft `setText` (`composer.ts`).
- Pi's `app.message.dequeue` normally joins both queues' texts and drops image attachments. The queue strip intercepts `InteractiveMode.handleDequeue` to restore the first visible item using the same attachment-aware path as its `Edit` action.
- Pi stores the renderer callback on each custom message or entry component. Return a dispatching callback for a contended renderer so an existing component resolves its new owner on rebuild. Do not reinstall singleton factories whose owner and factory are unchanged; Pi's editor setter reconstructs the editor and resets the caret.
- `SessionManager.getEntries()` filters and copies all entries, even if only one was appended. Seed the step-summary index once, then update it after a successful `appendCustomEntry` without fetching the history again.

## Referential Transcript & Config Render Caching (`ADR-0008`)

- **Preserve `Component` and `string[]` reference identity (`===`)**:
  - `@earendil-works/pi-tui`'s `Container.renderChildLines` short-circuits $O(N)$ transcript line-array concatenation only when every child `Component` reference and its returned `string[]` reference stay identical across frames (`docs/adr/0008-referential-transcript-render-caching.md`). When `sameLines` matches by string content after a reference swap, `Container` keeps its prior `previous.parts[i]` reference, so render-cache invariants verify `child.render(w) === child.render(w)` idempotency (`tests/harness/frame-invariants.ts`).
  - Completed transcript components (`ToolGroupController`, `ResponseMetricsRowComponent`, `UserMessageComponent`, `SkillInvocationMessageComponent`, `Markdown.prototype.render`, `ThinkingBlock`) must return cached `Component` and `string[]` references keyed by `(width, theme, hover/copy/expanded, getPiUiConfigVersion(), registry.version)` and treat returned `string[]` arrays as immutable; empty `render()` branches return `EMPTY_RENDER_LINES` (`src/shared/ansi.ts`, enforced by `pi-ui/no-fresh-empty-render-lines`).
  - Host `ToolExecutionComponent.prototype.render` (`renderShell: "self"`) wraps `selfRenderContainer.render(width)` in a fresh `["", ...contentLines]` array each call; `InsetHostComponent` (`src/shared/host-margins.ts`) memoizes the padded `string[]` whenever `selfRenderContainer.render` returns an `===` inner reference.
  - Wrap synchronous TUI render passes in `withPiUiConfigRenderPass` (`src/shared/pi-ui-config.ts`), check `renderPassValidated` inside `loadPiUiUserConfig()` before calling `getAgentDir()` (`process.env.PI_CODING_AGENT_DIR` / `os.homedir()`), and never import `node:fs` inside UI render/component modules.

## Extension lifecycle, self-rendered tools, interrupts, and print CLI

- **Provider registrations flush before `ExtensionRunner.bindCore()`**: `createAgentSessionServices()` calls `resourceLoader.getExtensions()`, registers every queued provider/native-provider/virtual-model on `ModelRuntime`, and clears `runtime.pendingProviderRegistrations`, `pendingNativeProviderRegistrations`, and `pendingVirtualModelRegistrations` before constructing `ExtensionRunner`. Hook both `DefaultResourceLoader.prototype.getExtensions` (keying recorded paths on `result.runtime`) and `ExtensionRunner.prototype.bindCore` inside `src/features/slot-arbitration/runner-adapter.ts` to capture provider-bearing extensions across both `InteractiveMode` and direct `createAgentSession()` runs.
- **Self-rendered custom tools (`renderShell: "self"`)**:
  - Declare `exposure: "model-only"` (enforced by `pi-ui/self-rendered-tool-exposure`) on orchestrating or interactive `renderShell: "self"` tools (such as `subagent` and `ask_user_question`), or `codemode` exposes `tools.<name>` inside its QuickJS sandbox and renders nested calls as flat text instead of mounting `renderCall` / `renderResult`.
  - Exempt custom tools that own their transcript card (such as `subagent`) in both `src/features/tool-calls/row-renderer.ts` (`resolveCustomRow`) and `src/features/tool-calls/group-core.ts` (`resolveToolBucket`), or `tool-calls` wraps them into collapsed single-line rows and folds them into groups.
  - `InsetHostComponent` (`src/shared/host-margins.ts`) automatically applies the symmetric outer canvas margins (`x = 2 .. width - 3`) and forwards mouse coordinates for any `ToolExecutionComponent` whose renderer is not `DensityLiveLines`, so self-rendered cards draw into `0 .. width - 1` without adding outer margins themselves.
  - When `tool.execute()` throws an error, Pi passes an empty object `details: {}` (not `undefined`) to `renderResult`. Validate `result.details` structurally before reading tool-specific fields.
- **Structured `before_agent_start` system-prompt sections**: mutate `event.systemPromptOptions.sections.<tag_name> = body` (without outer `<tag_name>` wrappers) rather than returning `{ systemPrompt }` (`forceSystemPrompt`). Pi wraps each custom section in `<tag_name>...</tag_name>` and diffs `SystemMessage.sections` per `Turn` without invalidating earlier prompt sections.
- **Busy-turn interrupt chord**: `PiUiComposerEditor` maps active-turn interruption to `Ctrl+C` (`\x03`, calling `ctx.abort()`), while `Esc` (`\x1b`) shows the transient `"Press Ctrl+C to stop"` hint (native Pi editor maps `Esc` to `app.interrupt`). Both converge on the tool's `AbortSignal`.
- **Headless print/JSON CLI flags (`pi --mode json -p`)**: `-p` greedily consumes the next argument if it does not start with `-` or `@`, so place `-p` before flags (`--mode json -p --no-session ...`). Even after `--`, Pi still parses leading `@...` positional tokens as file attachments; prefix delegated prompts (e.g. `Task: <prompt>`) after `--`.
- **Headless print/JSON exit lifecycle**: `main()` returns after `runPrintMode()` without calling `process.exit()`, relying on Node's event loop to drain. Any loaded capability extension that leaves a ref'd timer, socket, or stdio child process open keeps the child alive indefinitely after `agent_settled`; `Subagent` runners must observe `agent_settled` and tear down the child process group after a short grace window (and guard `exit`-without-`close` if a grandchild inherited stdout/stderr).

## Composer Autocomplete & Skill Expansion (`Pi 1.8.0`)

- **Inline skill expansion vs `AgentSession._expandSkillCommand`**: `input` extension handlers run before `AgentSession._expandSkillCommand`, which only expands a single position-0 `/skill:<name>` token. Expanding deduplicated inline `/<name>` and `/skill:<name>` tokens inside `input` (`src/features/prompt-chips/session-controller.ts`) bypasses host position-0-only expansion while preserving position-0 command precedence when a slash command shares a skill's name.
- **Skill-aware composer autocomplete (`Editor.prototype.confirmAutocomplete`)**: Pi `1.8.0` exposes `confirmAutocomplete()` on `Editor` (`@earendil-works/pi-tui`) for `Enter` confirmation on `CombinedAutocompleteProvider` popups (`isShowingAutocomplete()`). `PiUiComposerEditor` wraps the provider via `createSkillAwareAutocompleteProvider` (`src/features/chrome/composer-skill-chips.ts`) so skill selections insert an atomic `/name ` `Skill Chip` without submitting the prompt, while position-0 slash commands still delegate to base `confirmAutocomplete()` / submit semantics.
- **Structured `<skills>` system prompt section**: Pi populates `event.systemPromptOptions.sections.skills` before `before_agent_start`. Override or supplement that section in-place (without outer `<skills>` tags) so the model receives `skill` tool guidance alongside available skill entries without breaking prompt-section diffing.
- **Composer `Skill Chip` double-click suppression**: Consume left mouse `press` events that hit a composer `Skill Chip` (in addition to handling `click` to open the `Hover Popup`) so rapid double-clicks on a chip never trigger `TuiAltScreen` drag/word text selection.

## Real `InteractiveMode` Test Harness & Banned Host Fakes (`ADR-0006`)

- **Real-host acquisition & test seam**:
  - `acquireHostRuntime(ctx)` acquires the live host TUI exclusively through Pi's `ctx.ui.custom` contract (no `setHostRuntimeAdapter` test-adapter seam in production code); injectable OS process-edge ports (`HostClipboardProvider`, `HostExternalOpener`) live in `src/shared/host-os-adapters.ts`.
  - UI and extension integration tests boot real `InteractiveMode` + `createAgentSessionRuntime` + `registerFauxProvider` + `VirtualTerminal` (`tests/harness/interactive-harness.ts`, `tuiMode: "fullscreen" | "regular"`) so `this.ui` `Proxy` wrapping, `createChatViewport` hierarchy, `ExtensionRunner` reserved-shortcut filtering, `switchTuiMode`, and `/reload` execute identically to live Pi.
  - When inspecting installed host sources, resolve `@earendil-works/pi-coding-agent` / `@earendil-works/pi-tui` via `node scripts/resolve-host-pi.mjs --print-dir` / `--print-tui-dir` (peer isolation prevents bare `import("@earendil-works/...")` in ad-hoc `node -e` commands), scope API/type greps with `--glob '*.d.ts'` and runtime greps with `--glob '!bundle/**'`, and prefer targeted `rg -n` plus `read` (`offset`/`limit`) over wide `-C 25` greps.
