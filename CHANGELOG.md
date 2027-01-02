# Changelog

All notable changes to ADO Code will be documented in this file.

## [Unreleased]

## [0.8.16] - 2027-01-02

### Fixed
- **The webview is reachable by keyboard.** One `:focus-visible` rule in `app.css` is the focus
  indicator now, replacing the 14 blanket `outline: none` resets in `app.css` and `drafts.css` that
  left every `.btn`, the chat composer, the kebab items and the session-history buttons with none at
  all (WCAG 2.4.7). The composer draws its ring from `.input-container:focus-within`, the hover-only
  session-delete button is revealed by `.session-history-item:focus-within`, and `Button.tsx` no
  longer clears its outline inline. Four more resets in the wizard, the skill catalog and the
  settings inputs kept undoing the ring; the settings tag box had no focus cue of its own.
- **The mode switch is a radio group, not four spans.** Chat / Plan / Act / YOLO was four
  `<span onClick>` elements — unreachable by keyboard, with the undocumented `/mode` command as the
  only alternative. `InputBar.tsx` now renders `role="radiogroup"` with one `role="radio"` button
  per mode, `aria-checked`, a roving `tabIndex` and ArrowLeft/ArrowRight handling. The active pill
  also lost its contrast failure: white on `--vscode-focusBorder` measured 3.4:1 on Dark+ and Light+
  and about 2:1 on High Contrast Light at 0.7em, so it uses `--vscode-button-background` and
  `--vscode-button-foreground`.
- **A streaming answer is announced rather than silent.** The message list is a `role="log"` region
  with `aria-live="polite"` and `aria-relevant="additions text"` — the conversation had no live
  region at all. Actions with no visible result (copy a code block, save, delete) go through
  `announce()` in the new `utils/announce.ts`: one shared visually-hidden `role="status"` region,
  cleared before each write so a repeated message is not swallowed.
- **Clearing the chat history asks in the shared dialog.** That confirmation was a hand-rolled
  `.confirm-overlay` div with no `role="dialog"`, no `aria-modal`, no focus trap and no Escape
  handler, next to a `Dialog.tsx` that implemented all of it. The overlay and its CSS are gone and
  the action uses `Dialog`; `Dialog` itself gained `aria-modal`/`aria-labelledby`, moves focus in on
  open, traps Tab and restores focus to the trigger on close.
- **The work-item tree no longer says "assigned" in colour alone** (WCAG 1.4.1). "Me" and "other"
  both used the `account` codicon and differed only by blue against orange; they are `pass-filled`
  and `person` now, so the distinction survives a colour-vision deficiency, a high-contrast theme and
  a screen reader.
- **The kebab menu behaves like a menu.** The trigger advertises `aria-haspopup="menu"` and
  `aria-expanded` and has an accessible name — it was just `⋯`. The panel is `role="menu"` with
  `menuitem` and `separator` children, Escape closes it and returns focus to the trigger,
  ArrowUp/ArrowDown/Home/End move a roving focus, and Tab closes the menu instead of orphaning it.
- **Tooltips describe their trigger and wrap.** `Tooltip.tsx` links its bubble to the trigger with
  `aria-describedby`, and drops `white-space: nowrap` next to `max-width: 300px` in favour of
  `white-space: normal`, so a long hint wraps inside the bubble instead of spilling out of it.
- **The attachment-chip remove button is a real target.** It was 12×12 px — under the 24×24 minimum
  of WCAG 2.2 SC 2.5.8 — and had no accessible name. Both chips now put a 16px glyph inside a 24×24
  hit area with an `aria-label`.
- **Steer / Queue shows up only when there is something to steer.** The row sat above the composer
  permanently, including when nothing was running, in a sidebar that is already narrow. It renders
  only while busy or with a queued message, its options are a `radiogroup` with `aria-checked`
  instead of a `title`-only hover hint, and the queued-message and delegation dismiss buttons gained
  labels and 24×24 targets.

### Changed
- **Icons are inline SVG rather than emoji.** `⚙ ↻ ≡ 🗑️ 🎚️ ↗️ ⚠ 📎` were the icon set: emoji ignore the
  high-contrast theme colours, render differently per platform, and are read out literally by screen
  readers. The new `ui/Icon.tsx` is 60 16×16 glyphs stroked in `currentColor`, named by the JSX-free
  `ui/iconNames.ts` and `aria-hidden` unless given a `label`; the three duplicated emoji maps in the
  skill catalog collapse into `SkillCatalog/categoryIcons.ts`. Two incidental fixes came with it —
  the skill card's name is a real `<button>` (it was a `role="button"` div wrapping the toggle and
  install buttons) and the catalog import spinner actually spins (it rendered `↻` either way).
- **The status bar speaks only when it has something to say.** Its items appeared at activation with
  placeholders (`Tokens: —`), the branch item duplicated VS Code's own git branch indicator and
  described itself as the "current task branch" while showing the current git branch, and the MCP
  item said `1 server(s) connected`. The placeholders are gone, the tooltip names the branch
  convention it actually follows, the token bar stays hidden while the chat is empty, and the count
  is pluralised.
- **Colours and shadows follow the theme.** The running-session badge (`#3fb950`/`#d29922` with a
  hardcoded green or amber tint), the approve and reject button text, the `box-shadow` scrims and the
  selected template row now use `--vscode-testing-iconPassed`,
  `--vscode-editorWarning-foreground`, `--vscode-button-foreground`, `--vscode-widget-shadow` and a
  `color-mix` over `--vscode-focusBorder` instead of literal dark-theme values. `app.css` also
  honours `prefers-reduced-motion: reduce` for its animations and transitions.

## [0.8.15] - 2026-12-31

### Performance
- **The composer no longer waits for the config message.** `App.tsx` returned a startup spinner until
  `config` arrived, and `input-ready` is the `InputBar` mount effect — so a measured
  `chat(config): getConfig answered in 1.3ms` still left the webview's own `config` mark at 905 ms
  (~550 ms after the `bundle` mark) with `input-ready` in the same millisecond. The chat shell now
  renders regardless — every `config` read in it is optional-chained — so the conversation and the
  composer mount at the first paint and the organization/project/model selectors fill in when the
  config message lands. The 3-second `startupSlow` recovery UI (retry the config request, What's
  New, open the log, reload window) survives as a `startup-pending-banner` above the conversation
  instead of replacing the whole view.
  `src/test/suite/shared/startupPerfArtifacts.test.ts` asserts the shell is never gated on
  `!config` and that no bare `config.x` access remains in it.
- **The chat is usable about 1.5 seconds after its HTML is posted: conversation drawn, composer
  accepting keystrokes.**
  Measured in a launched Extension Development Host seeded with a copy of a real profile (20
  sessions, 13.9 MB `workspaceState`, 3.1 MB / 24-file session mirror) and a cold webview code
  cache: HTML posted 8.6 ms after the view resolved, the host's conversation post at 722.9 ms, then
  in-webview `bundle` 651.7 ms, `first-paint` 733.3 ms, `input-ready` 1020.3 ms and `conversation`
  1441.0 ms — **1484 ms** from HTML to a usable input box and **1756 ms** to the conversation
  painted. With a warm cache the same marks read 1587 ms / 1177 ms.
- **That budget starts at the HTML post, not at the reload.** A full window reload of the same
  profile measured **9.3 s** and then **10.6 s** from extension-host process start to a typeable
  composer, of which extension code is ~2.1 s (activation 1208.7 ms, webview script eval plus first
  paint 341.9 ms, composer 563 ms). The rest is VS Code booting the host (3.5 s) and bringing up
  the restored editor-tab webview (3.7 s between `chat(editor): webview html posted` and
  `bundle`), where no extension code runs. More samples are needed before treating that bring-up
  time as a fixed cost.
- **Secret hydration no longer serializes the activation path.** `SecretCache.hydrate()` awaited
  each `secrets.get()` in turn; it now issues them in parallel. Two consecutive reloads of the same
  profile measured the secrets step at 1815.0 ms to 607.3 ms and the whole `activate()` body at
  2003.6 ms to 1208.7 ms.
- **The restored editor-tab chat is on the same timeline as the sidebar view.** `attachEditorPanel()`
  posted its HTML without recording when, so every webview mark reported "-1ms after html". It now
  sets the anchor and logs `chat(editor): webview html posted in Xms`; `activate()` logs an
  `activate(step)` mark for module-eval offset, secrets and org migration, and the `getConfig`
  handler logs `chat(config): getConfig answered in Xms`.
- **Mermaid is no longer parsed at startup.** `src/webview-ui/src/utils/mermaidLazy.ts` puts the
  library behind a dynamic `import()` guarded by the same ` ```mermaid ` predicate the renderer
  uses, so the ~1 MB mermaid + d3 + roughjs graph is its own chunk and no longer blocks the first
  paint of a conversation that contains no diagram. `MessageList`, `MarkdownRenderer` and
  `TaskDetailPanel` now call `renderMermaidBlocks`.
- **The webview's opening messages are no longer dropped.** `resolveWebviewView` registers
  `webview.onDidReceiveMessage` before its first `await` — it used to be the last thing in the
  method, after session I/O and an awaited `restoreActiveWorkItemDetail()` ADO round-trip — so a
  fast webview's `getConfig` / `listSessions` went unhandled and the panel sat on the startup
  spinner. `restoreActiveWorkItemDetail()` is now fire-and-forget.
- **Startup is verifiable from the logs.** The webview reports one-shot `perfMark` milestones
  (`bundle` synchronously at script evaluation, then `first-paint`, `config`, `conversation`,
  `input-ready`, each after a double `requestAnimationFrame` so it marks a painted frame) and the
  host logs them on one timeline with
  its own marks: `chat(paint): input-ready 1020.3ms in webview, 1484ms after html` next to
  `chat(resolve): conversation posted in 722.9ms`. Setting `ADO_CODE_LOG_FILE` mirrors the
  **ADO Code** output channel to a file (`src/services/logger.ts`), which is what makes the timings
  readable from an automated run. `src/test/suite/shared/startupPerfArtifacts.test.ts` guards the
  whole chain (shared message type → webview sender → host handler → `reportWebviewPerf`) and the
  lazy-mermaid imports below, so neither can be dropped silently.
- **A window reload now leaves a timing trace on disk.** `logger.perf()` prefixes every startup
  milestone with the offset since the extension host started and mirrors it to
  `<globalStorage>/startup-perf.log` (the last 60 lines are kept, so a reload can be compared
  against the one before) — the output channel alone is only readable inside the running window,
  and the file sink needs `ADO_CODE_LOG_FILE` set before launch.

### Security
- **An organization is an identity, not a label — no request or write can reach the wrong one.**
  The active organization is now an id, not the `organizations` entry’s display label: an entry
  carries `id` (derived once from its url’s host + path, else the lowercased name, and written
  back), the workspace binding is one object (`adoCode.activeOrgBinding = { orgId, project }`),
  duplicate labels are allowed while duplicate ids are deduped on read, and a binding naming an
  entry that is no longer configured reports that the bound organization is no longer configured
  and resolves no url, instead of 404ing against one built from the dead label
  (`src/config/orgIdentity.ts`). A url is never built from a label: an entry’s own `url` must be
  an absolute http(s) URL, a cloud url comes from the id, `profileBaseUrl` follows the same
  resolution, and the global `adoCode.adoServerUrl` no longer applies to array entries. The global
  PAT pairs only with the host it was entered for — an entry with its own url and no PAT of its
  own reports the missing PAT instead of sending the global token to another server. Organization
  and project resolve as one pair (writing the org resets the project to the new org’s default; a
  `selectProject` for a stale org is refused), `setActiveOrganization` writes the binding before
  firing `onDidChangeActiveOrg` — the single rebuild point for the client, the org+project-keyed
  states cache, the cached display name, the active work item, the tree and the webview config —
  and the AdoClient is resolved per access instead of snapshotted at container build. Every
  persisted work-item reference (session, agent run, draft, tree node, active work item) carries
  its org id behind one guard that refuses a write from another organization, naming both.
- **The ADO PAT and the LLM API key moved to VS Code secret storage.**
  `adoCode.adoPat` and `adoCode.llmApiKey` are now `machine`-scoped placeholders backed by
  `SecretStorage` (`src/config/secretStore.ts`): the token lives in the OS keyring, the setting
  holds an empty string so a settings file can no longer leak it and Settings Sync no longer
  carries it, and the value is never sent to a webview. A pre-existing `settings.json` value is
  migrated once at activation (`src/config/secretMigration.ts`) and removed from the scope that
  held it — a value the user already re-authenticated in the keyring wins over the stale setting,
  and a PAT migrated out of a workspace settings file logs an explicit rotate-it warning. The
  deprecated `adoCode.organizations[].pat` entries become per-organization secrets and are removed
  when an organization is dropped. Credential writes go through one adapter (`persistSetting`),
  so a blank field means "unchanged" for every writer.
- **Markdown → HTML no longer trusts the link target.**
  Both converters (`src/ado/markdownToHtml.ts`, `src/webview/markdown.ts`) now escape `"` and
  `'` in addition to `&`, `<` and `>`, and emit an anchor only when `isSafeLinkTarget`
  (`src/shared/safeLink.ts`) accepts the target — a parsed scheme limited to
  `http:`/`https:`/`mailto:`, so `javascript:`, `vbscript:`, `data:`, protocol-relative and
  attribute-breaking targets render as plain text. A label can no longer break out of its anchor.
- **ADO rich-text field HTML is sanitised by DOMPurify instead of by regex.**
  The hand-rolled sanitiser in `WorkItemDetailPanel` is gone. Field HTML reaches the panel as
  escaped data and the panel's own nonce'd script runs DOMPurify with the shared allowlist
  (`src/shared/sanitizeConfig.ts`) before inserting it, falling back to plain text if the
  sanitiser bundle fails to load. The allowlist — tags, attributes, URI policy, forbidden
  `svg`/`math`/`frame`/`frameset` — is pure data, so a host-side unit test asserts the very
  object the panel uses.
- **Per-render CSP nonces.** `AgentSummaryPanel`, `AgentProgressPanel` and
  `WorkItemDetailPanel` declare `script-src 'nonce-…'` with no `unsafe-inline`, a fresh nonce per
  render, and no remote `img-src` origins.

### Added
- **The status-bar token counter now shows the turn's iteration progress** (`Turns: 3/100`) beside
  the token count. `runAgenticChat` emits `{ iteration, maxIterations }` once per model round-trip —
  before the request, so the count advances while the model is still thinking — and the host renders
  it from that progress callback, so it also tracks a turn whose session is not on screen. The budget
  is `adoCode.act.toolBudget` (`actMaxIterations`), the same limit that ends the loop, and the
  tooltip spells out both numbers.
- **CI on every push and pull request** (`.github/workflows/ci.yml`): typecheck + lint (with a
  self-test asserting that one new warning fails the job), unit tests, webview-bundle freshness,
  and a Windows `.vsix` package + smoke run, alongside the existing version-drift gate.
- **`npm run lint:ratchet`** (`scripts/lint-ratchet.js` + `scripts/lint-baseline.json`) fails when
  a known lint finding grows — per rule, per bucket — and reports when the baseline can be lowered
  further. A pre-push hook runs it. The baseline is 222 `no-explicit-any` in the host, 41 in the
  webview and 11 unused bindings in `.tsx`.
- **Command palette curation.** All 101 contributed commands now have an explicit decision: 32
  always visible, 26 behind a context key, 43 hidden as tree-item-only. `viewsWelcome` added for
  the Work Items view (split on a new `adoCode.adoConfigured` key) and the Worktrees view, and
  `activationEvents` trimmed from 71 entries to the 2 webview panels VS Code cannot infer.
- **Contributor and security documentation**: `CONTRIBUTING.md`, `SECURITY.md`, private
  vulnerability reporting enabled, `.github/dependabot.yml`, `.editorconfig`, `.gitattributes`.
  Branch protection on `main` now requires the CI checks.

### Changed
- **The active organization is named and switchable without the Command Palette.** The chat header
  carries an organization switcher beside the project switcher, the work-items view title bar has a
  switch action, and the Organizations editor marks the active entry, offers "Use in this
  workspace", and shows per entry the id, host, project and whether it has a PAT of its own (and
  refuses to save an entry with no id or an unparseable url). The free-text `adoOrganization` /
  `adoServerUrl` rows are hidden while an `organizations` array is in use (legacy single-org path
  only), the wizard picks the organization from the configured list and reports the host it
  actually contacts, and the quick pick picks by id, marks the current entry and shows the host
  and PAT state. A cancelled pick changes nothing, rebuilds nothing and says nothing.
- **`ChatViewProvider` message handling is a dispatch map.** 68 `switch` arms moved into eight
  domain modules under `src/webview/handlers/` (chat, config, work items, agents, drafts, sessions,
  skills, project) against a total `HandlerMap` type, so a new webview message type without a
  handler is a compile error; the six command-driven types no webview ever posts are an explicit
  `NON_CHAT_MESSAGES` opt-out. `ChatViewProvider.ts` is 1,037 lines shorter.
- **`extension.ts` registers commands from domain modules.** `src/commands/` now holds the work
  item, agent, worktree, memory, to-do, config and remote registrations behind one
  `registerCommands` entry point, with activation concerns split into
  `src/config/configSync.ts`, `src/config/secretActivation.ts`,
  `src/agents/agentRunWiring.ts`, `src/changelog/changelogActivation.ts` and
  `src/commands/worktreeChangeReview.ts`. `extension.ts` went from 2,659 to 491 lines. One secrets
  adapter is the only reader of `context.secrets`, and tree-item arguments are typed
  (`src/commands/treeItem.ts`) rather than `any`.
- **README restructured** from a 41 KB wall into a pitch, a feature table, a quick start and a
  documentation index; the detail moved verbatim into `docs/features.md` and `docs/settings.md`,
  and all 27 documents in `docs/` are now linked (10 were orphaned).
- **ESLint covers `.tsx`** and `no-useless-assignment`, `preserve-caught-error` and
  `@typescript-eslint/no-unused-vars` are errors; the 27 findings those rules surfaced are fixed
  (dead initialisers dropped, four rethrows given a `cause`).

### Fixed
- Work items name their organization wherever they are shown or acted on — tree rows, the detail
  panel tab (`ADO-1234 @ contoso`), the completion toast and the changelog entry — and the
  changelog link is built from the active organization’s resolved base url instead of
  `dev.azure.com/<adoOrganization>`, so a per-org or on-prem url resolves for the reader.
- A credential already stored in the keyring was overwritten by a stale `settings.json` value
  during the one-time migration.
- `escapeHtml` in `src/webview/markdown.ts` did not escape `'`.
- The sanitiser's URI policy had an unescaped `-` inside a character class, which turned it into a
  range and stripped scheme-less relative links.
- A turn the automated diff review sent back for a correction ended on the follow-up alone
  ("fixed the defect…"), describing a correction of a completion the reader never saw. The review
  gate now flags the retracted completion on its progress update, and the final message shows it
  first, with the post-review text below (`composeReviewTurnAnswer` in `src/llm/reviewGate.ts`).
  The retracted text goes through the same fence handling as any other visible answer — its
  `choice` and delegation blocks are stripped rather than shown as raw JSON, and a choice it
  offered is still surfaced as a card.
- **The diff review now covers files a shell command wrote.** It only ever saw the paths an agent
  *file tool* named, so a turn that edited through `run_terminal_command` (this repo's CRLF files
  go through node scripts) reached the reviewer as a partial diff — and with no file tool in the
  turn the gate did not fire at all. The host now snapshots the worktree's dirty paths when the
  turn starts (`captureWorktreeSnapshot` in `src/services/review/turnDiff.ts`, each path stamped
  with its git blob id) and reviews that delta on top of the touched paths, so unrelated
  uncommitted work still stays out of the review.
- **Adding a second organization no longer deletes the first one.** The organization list is the
  only place an organization exists, but the pre-list single-org settings
  (`adoCode.adoOrganization`, `adoServerUrl`, `adoProject`) were never moved into it — and the
  setup wizard could not add one either, it answered a name the list did not have with "not one
  of the configured organizations". So the first save that carried a second organization left the
  original with no entry at all: gone from the list, the picker and every ADO call, while its
  `adoOrganization` string stayed behind in `settings.json`. The legacy organization is now
  adopted into the list once at activation (`adoptLegacyOrganization` in `src/config/settings.ts`),
  read back from that leftover string, and a wizard save adds a new name to the list instead of
  refusing it (`resolveOrAddOrganization`).
- **The Configuration page's Organizations editor was unstyled, and a row could not list its
  own organization's projects.** The editor rendered nine `config-org*` class names that had no
  rule in `components/config/styles.css`, so the cards had no border, the two status spans ran
  together (`host: dev.azure.comPAT: none of its own…`) and the remove button dropped to its own
  line; the rules now live next to the page (a class the editor renders without a rule fails the
  suite). Each row also names an organization that need not be the one this workspace is bound
  to, and `fetchProjects` answered a request with a named organization but no PAT in the message
  from the *bound* organization's client — so the list was either the wrong one or empty. A named
  organization is now resolved on its own (`resolveOrganizationCandidate`, its own PAT first then
  the global one for a cloud host), the rows fetch theirs through `fetchOrgProjects` /
  `orgProjectList` and offer the names in a datalist on the project field, and a failure says why
  it is empty instead of returning `[]`.
- **The header project switcher follows the active organization.** Its fetch was latched to once
  per webview session, so after "Use in this workspace" switched organizations the switcher kept
  the previous organization's projects — and stayed empty for good when the first fetch had
  failed on a missing PAT. The latch is keyed on the active organization id now (`projectsOrgRef`
  in `src/webview-ui/src/App.tsx`).
- **The project list is no longer fetched again for every click.** ADO answers
  `_apis/projects` by walking the whole organization before replying, so the call takes
  seconds even when the organization holds a single project — the round trip itself is
  ~30 ms, the time is ADO's. The list is cached per organization + credential for ten minutes
  (`src/ado/projectCache.ts`): one ADO call per key, concurrent requests share it, a failure is
  never cached, and saving the organization list invalidates it. Opening the Configuration
  page pre-fetches every configured organization (`prefetchOrgProjects`) so the row's button is
  answered at once; an explicit refresh sends `force`, and the row says `projects: cached` or
  `projects: ADO took 2.4 s` so a slow ADO is visible as a slow ADO.

## [0.8.14] - 2026-12-16

### Added
- **Generated projects now test in parallel by default.** One policy table
  (`src/shared/parallelTesting.ts`) drives every artifact: `pytest -n auto` with `pytest-xdist`
  declared, `paratest` for PHP services, `xargs -P "$(nproc)"` fan-out for the multi-service CI
  gates that ran serially, and a Playwright config that is parallel in CI too (`PW_WORKERS`
  overrides, `process.env.CI ? 1` gone). The generated project `AGENTS.md` states the rule —
  order-independent tests, single-worker runs for diagnosis only — so the agent does not
  "fix" flakiness by serialising a suite.
- **The tool catalogue no longer costs ~5.4k tokens on every request.** Only the
  core groups carry their full schema now; the other 11 groups are advertised by
  name and promoted per session by the new `load_tool_schemas` meta-tool. Measured
  on the real catalogue: 33 tools / 5,438 schema tokens per request -> 14 tools /
  2,788 (-52.1%), about 120k schema tokens saved on a mean turn. Mode gating,
  consent and the argument-inspecting `gateTool()` are unchanged — the gate
  changes what is advertised, never what is allowed. Off switch:
  `adoCode.tools.lazySchemas` (default on).
- **`query_workspace` (read-only script tool).** One small program per call —
  `grep`, `readFile`, `listFiles`, `log` — runs in a child process and returns
  only the value it produces, so a fan-out exploration costs one round trip and
  one result instead of N. Filesystem access stays in the extension host behind
  a confined read-only RPC with call/byte budgets, a wall clock and an output
  cap; the script cannot mutate or reach the network, which is why it sits in
  `READ_ONLY_TOOLS` and needs no consent prompt. Off switch:
  `adoCode.tools.queryWorkspace` (default on), which removes the schema, the
  promotion and the executor branch together.
- **`npm run check:coverage-map` — which modules no suite reaches.** The repo
  still carries no coverage tool (zero runtime deps, and a c8 report is a blob of
  text to paste into a chat); reachability is read off the import graph instead.
  187 suites over 193 modules: 168 imported directly, 187 reachable transitively,
  **6 orphans** (`src/extension.ts`, `src/ado/WorkItemStatesCache.ts`,
  `src/git/worktreeDiff.ts`, `src/services/artifacts/ArtifactMaintenance.ts`,
  `src/services/metrics/turnOutcomeCommand.ts`, `src/webview/AgentDetailPanel.ts`)
  — down from 27 by direct import alone. `--strict` exits 1 on any orphan.
- **Direct coverage for the context condenser.** `llm/context/condenser.ts`
  shrinks the conversation to fit the window — the module that keeps a long
  session affordable — and had only indirect cover. 11 tests now assert the
  invariants: an empty or system-only history is returned untouched and never
  summarised, the most recent pairs survive verbatim and in order, the summary
  becomes the first user message with the system prompt still first, the result
  is strictly smaller than what went in, and `shouldCondense` triggers at 75% of
  the window.

### Changed
- **A full test run now finishes inside one tool call: 452s -> 76s.** The suite
  is I/O bound (real git spawns) rather than CPU bound, so `scripts/test.js`
  boots mocha with `--parallel --jobs 4` on a full run. Measured, identical
  3101 passing / 2 pending each time: sequential 452.0s, 4 workers 91.3s (76s
  through the runner), 8 workers 90.4s. Four is the whole win — the residual 90s
  is one long-pole suite. `--jobs N` overrides, `--jobs 1` forces sequential,
  and targeted / `--grep` / `--verbose` runs stay in one process, where extra
  mocha boots cost more than they save. The worker count is derived from the
  spec files behind the glob, not from `files.length` — a full run passes one
  glob, so argv length is 1.
- **`npm run test:changed --precise` keeps only the suites that import the
  changed module.** The default also matches by directory, which over-selects on
  purpose (cheap to run, cheap to read); `--precise` drops the directory
  fallback once an import match exists. A selection covering half the index or
  more now collapses to a full run instead of pretending to be targeted.
- **`npm run test:unit` runs `scripts/test.js --no-compile`.** It used to call
  mocha directly on the compiled output: no `tsc`, so it silently tested stale
  `out/` artifacts, and it bypassed the 12k failure cap and the stub wiring.
- **`src/test/suite/services.lazy.test.ts` moved** to
  `src/test/suite/services/lazy.test.ts` — at the suite root the changed-file
  index matched it on the directory token `suite`.

- `explore_codebase` and `load_tool_schemas` are now registered in the prompt's
  type registries (name union, native args, group map, display names), so the
  system prompt's tool list finally names them.
- **Six tools are visible in the prompt again, and one phantom name is gone.**
  `commit_worktree`, `push_worktree`, `create_pull_request`,
  `resolve_pr_conflicts` and `restore_checkpoint` had no group, so they never
  rendered in "Available Tools"; `execute_command` was grouped and named but is
  not in the catalogue — the tool the loop really runs is `run_terminal_command`.
  All six are registered now (the git/PR tools in `execute`,
  `resolve_pr_conflicts` in `read`, `restore_checkpoint` in `write`), and a new
  test fails on any catalogue ↔ group-map drift in either direction.

- **The "Available Tools" list no longer repeats the tool name.** A display label
  whose words are all already in the name (`read_file — Read file`) is dropped;
  labels that add information (`set_memory — Set user memory`) stay. The list is
  766 chars for 30 tools instead of 1,216 (-450), which is the headroom the
  static 7,200-char budget needs for every tool added later — the budget
  fixture lands at 7,161 after the six newly registered tools pushed it to 7,231.

### Fixed
- **`restore_checkpoint` ran with no approval prompt.** It was in none of the
  consent sets, and `gateTool()` falls through to `{ action: 'run' }` for any
  name outside `MUTATING_TOOLS` — so a tool that rewrites workspace files from
  the checkpoint store executed silently in inline and act mode, and counted as
  safely parallelisable. It is in `MUTATING_TOOLS` now: approval card in inline,
  blocked in plan. `TOOL_CLASSIFICATION` exports the three sets as arrays and
  the new "consent classification" tests assert every registered tool is
  classified exactly once, that no class names a phantom, and that
  `canAutoExecute` returns `false` for it in inline mode.

- **Test debris can no longer reach the repo.** The leftovers of the
  detached-runner experiments (`.tmp-testrun.js`, `.tmp-runsuite.js`,
  `.tmp-hello.js`, `.testrun.log`, `.testrun.pid`) are deleted and `.tmp-*` /
  `.testrun.*` are gitignored, so a stray `git add -A` cannot commit a
  detached-runner script. One such mocha process was still alive from an earlier
  session.
### Documentation
- `docs/codemode-review.md` — how Cloudflare's CodeMode works, the measured
  token and round-trip numbers, and why ADO Code takes the deferred-schema half
  instead of the sandbox.

## [0.8.13] - 2026-12-14

### Added
- **A turn can no longer spend unbounded money or time.** Two optional ceilings
  close the gap the iteration budget leaves open: `adoCode.act.maxRunTokens`
  caps the estimated tokens one turn may spend and `adoCode.act.maxRunSeconds`
  caps its wall clock (both default to 0 = off). Every model round-trip — and
  the review round-trip — is charged, and the ceilings are checked *before* the
  next round-trip, so a turn that crosses one stops immediately and closes with
  a summary of what it did, what it spent and how to resume; sending "continue"
  resumes the work with a fresh budget.
- **The turn-end review is independent of the turn that wrote the diff.** By
  default the reviewer now gets a fresh context holding only the task and the
  diff — not the transcript, not the tool output, not the model's own narration
  — and `adoCode.act.reviewModel` routes that single round-trip to a different
  model on the same endpoint, so the model that wrote the change is not the one
  judging it. `adoCode.act.reviewContext: "conversation"` restores the old replay.
  The review also stops re-sending the conversation it is judging, so it costs
  fewer prompt tokens than before.

### Fixed
- **"Rerun Setup Wizard" is no longer a one-way door.** The wizard *replaces*
  the chat surface, so on an install that was already configured a menu re-run
  had no way back without saving something first. A re-run of a configured
  install now carries `wizardDismissable` and the welcome screen shows *Cancel
  without saving* — closing it returns to the chat on the values the host
  already holds. A first run keeps the mandatory Save: there is no surface to
  go back to.
- **"Save & Continue" can no longer look dead.** The host wrote the wizard's
  settings key by key and re-threw the first rejected write (a stale settings
  manifest, a read-only or untrusted workspace), which skipped the config
  republish and left the button latched on *Saving…* forever. The save is now
  fail-soft, the error line names the keys that did not land, and the webview
  releases its *Saving…* latch on every failure path.
- **A disabled *Save & Continue* says why it is disabled** instead of
  swallowing the click: without an LLM API key the write cannot succeed, and a
  key saved by an earlier install — or on another machine — is never restored
  automatically (the wizard used to show a dead button with no explanation).
- **The wizard scrolls on a short viewport.** Its blocks kept shrinking on a
  laptop screen or a docked panel, pushing *Save & Continue* below the visible
  area with no scrollbar to reach it; they now keep their natural height and
  the pane scrolls as a whole.

## [0.8.12] - 2026-12-07

### Added
- **Questions from the model can take more than one answer.** A `choice` fence may
  now carry `"multiSelect": true` (the `multiple` / `multi` spellings are accepted
  too); the card renders the options as ☐/☑ toggles with a *Send answer (n)* button
  and posts every picked option as ONE follow-up message. Single-select prompts keep
  answering on the first click, and the picked options are sent in the order they
  were offered, not in click order. The remote console's mirrored card takes several
  answers too — its options toggle and its *Send answer (n)* button posts them joined
  with `", "` — so answering from the phone produces the same message the desktop
  card would have sent. The answer cap on the wire was raised from 128 to 400
  characters to hold a joined answer (`MAX_CHOICE_ANSWER_LENGTH`).
- `DraftMarkdown` (sanitized Markdown rendering for draft text) and `DraftEditor`
  (inline draft editor card), with the draft styles moved from inline style objects
  into `src/webview-ui/src/styles/drafts.css`.

### Changed
- **Work Item Drafts is a review UI, not a dump of raw strings.** Each row renders
  the queued description and acceptance criteria as Markdown (`breaks: true`, so the
  line breaks the model wrote survive; GFM `- [ ]` becomes a static ☐/☑), clamps long
  bodies behind *Show all*, and shows type, status, assignee, tags and parent as
  labelled chips instead of one grey run-on line.
- **Editing a draft opens a real editor card.** Labelled fields with live character
  counts and auto-growing textareas, a formatting bar (bold, italic, code, bullet,
  checklist, heading, link — Ctrl+B / Ctrl+I / Ctrl+K), a Write/Preview toggle per
  long field rendered by the same Markdown pipeline, a Reset button, and Ctrl+Enter
  to save / Esc to cancel. Queue actions and the host protocol are unchanged.
- **Draft text renders crisply.** The stylesheet no longer mixes sub-pixel font sizes
  (9.5 / 10.5 / 11.5 / 12.5px), fractional `letter-spacing` on 9-13px micro-labels, or
  translucent text (`opacity`, `color-mix(..., transparent)`). All three make Chromium
  drop LCD subpixel antialiasing and rasterise glyphs between device pixels, which reads
  as a soft, out-of-focus UI on Windows. Sizes are whole pixels now (draft body 11.5 ->
  12px, editor inputs 12 -> 13px, draft title 12.5 -> 14px, field labels 10 -> 11px,
  buttons 11 -> 12px), muted text uses the opaque `--vscode-descriptionForeground` /
  `--vscode-disabledForeground` colours instead of fading a whole element, and `body`
  pins `-webkit-font-smoothing: subpixel-antialiased`.

## [0.8.11] - 2026-12-07

### Added
- **MCP server-initiated requests.** The client now answers what an MCP server asks
  of it instead of refusing everything: `sampling/createMessage` completes the prompt
  with the configured model (opt-in via `adoCode.mcp.sampling.enabled`, plus a
  per-server consent prompt — "Allow once", "Always allow" or "Deny"), `elicitation/create`
  renders one input box or quick pick per `requestedSchema` property and returns
  `accept` / `decline` / `cancel`, and `roots/list` returns the workspace folders as
  `file://` URIs. Only capabilities with a handler are advertised in `initialize`; a
  method without one is still answered `-32601` and a handler failure `-32603`, so a
  server never hangs waiting. Replies travel over the transport's own channel — the
  standalone `GET` stream, a POST response stream, the legacy SSE stream or stdio
  `stdin` — which also covers local servers and `npx mcp-remote` bridges.

### Documentation
- **MCP proxy, custom CA and corporate networks.** Per-server `proxy`, `noProxy`,
  `ca`, `caFile` and `rejectUnauthorized`, how OAuth discovery, registration and token
  requests inherit the same trust and routing, and a troubleshooting table for the
  usual TLS and proxy failures.

## [0.8.10] - 2026-12-07

### Added
- **OAuth 2.1 for MCP servers.** An OAuth-protected endpoint now installs natively —
  no `mcp-remote` bridge and no hand-pasted token. A `401` with a `WWW-Authenticate`
  challenge starts protected-resource discovery (RFC 9728), authorization-server
  metadata lookup (RFC 8414/OIDC), dynamic client registration (RFC 7591) and a PKCE
  authorization-code flow with a loopback redirect (RFC 8252) in the user's browser;
  tokens, kept in VS Code secret storage, are attached as `Authorization: Bearer` and
  refreshed automatically (a refused refresh falls back to the browser). New optional
  `oauth` block (`clientId`, `clientSecret`, `scopes`, `callbackPort`, `disabled`), new
  **ADO Code: Sign Out of MCP Server** command, and the server-details view shows the
  OAuth state. Verified end to end against a mock Streamable-HTTP endpoint that
  challenges, registers, performs the sign-in and issues refreshable tokens.
- **MCP over HTTP/HTTPS.** `adoCode.mcp.servers` entries can now address remote MCP
  servers natively: `{ "name": "remote", "url": "https://mcp.example.com/mcp",
  "headers": { "Authorization": "Bearer …" } }` speaks Streamable HTTP (JSON or
  SSE-framed replies, `Mcp-Session-Id` echoed back, TLS for `https://` endpoints), and
  `"type": "sse"` covers servers that only implement the legacy HTTP+SSE transport.
  `type` is inferred when omitted (a `url` means http, `command` means stdio), local
  stdio servers keep working unchanged, and the settings page editor gained a transport
  selector with URL/Headers fields.

- **MCP transport hardening.** The HTTP transport now negotiates the protocol revision
  (`2025-06-18`, falling back to an older one only when a server rejects it, then sent as
  `MCP-Protocol-Version` on every later request), follows `3xx` hops (max five, method and
  body preserved) while dropping credentials, session id and cookies on a cross-origin
  redirect, recovers a dropped session (`404` → re-initialize and replay once), terminates
  the session with `DELETE` on disconnect, and subscribes to the standalone `GET` stream so
  a server-initiated `sampling` / `elicitation` / `roots/list` request is answered with
  JSON-RPC `-32601` instead of being left to time out. New optional settings:
  `protocolVersion`, `proxy` / `noProxy` (or `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY`;
  `CONNECT`-tunnelled for https, absolute-form for http), `ca` / `caFile` and
  `rejectUnauthorized`. The OAuth discovery and token requests use the same proxy and trust
  roots, so a corporate CA covers the whole sign-in flow.
## [0.8.9] - 2026-12-04

### Added
- **enter.ne1.dev LLM portal integration.** Four commands — `Sign in to enter.ne1.dev`,
  `Show enter.ne1.dev Spend`, `Regenerate enter.ne1.dev API Key`, `Sign out of enter.ne1.dev` — turn the org's LiteLLM self-service portal into the credential source
  for the chat: sign-in sends the password as an RSA-OAEP/SHA-256 `passwordCipher`
  (`/api/login-key`), stores the session cookie in SecretStorage, then provisions
  `adoCode.llmProvider` / `llmApiUrl` / `llmApiKey` / `llmModel` from `/api/me/key` and
  `/api/me/models`. Spend comes from `/api/me/usage`; rotation calls
  `/api/session/regenerate` and rewrites `llmApiKey`. New setting:
  `adoCode.enter.portalUrl`. Sign-in is available from the Setup Wizard (fills the form,
  committed by *Save & Continue*) and from the Configuration page's *LLM Provider* section
  (writes the settings immediately), not only from the palette. See [docs/enter-portal.md](docs/enter-portal.md)
- **`/new-service` now shows up in the chat autocomplete — in microservices repos.** The command
  worked when typed but the webview's mirrored command list never carried it, so it was
  undiscoverable. It is listed there now, and gated: `availableSlashCommands()` in
  `src/shared/slashCommands.ts` drops commands flagged `microservicesOnly` unless the open folder
  is a microservices repo (a `services/` folder with at least one service in it), so an ordinary
  repo never offers a command whose only possible answer is "open a microservices repo first".
  The flag rides in the webview config and is re-broadcast when the workspace folder changes or a
  project is created; `/help` reads the same filter. A typed `/new-service` outside a monorepo
  still gets the explanation instead of "unknown command".

## [0.8.8] - 2026-11-19

### Added
- **The Work Item Drafts page opens itself when there is something to review.** It was
  invisible until the command was run: a queue restored from an earlier window, and a draft an
  agent had just queued, both waited behind a page nobody opened. Activation now opens it when
  the restored queue holds rows that are not `created` yet, and a `create_work_item` draft (or a
  task breakdown) opens it as the row lands. Automatic opens use `preserveFocus`, so the tab
  appears without pulling the keyboard out of the chat; the explicit command still takes focus.
- **The Work Item Drafts page survives a window reload or IDE restart.** The queue already
  persisted in workspaceState, but no `WebviewPanelSerializer` was registered for
  `adoCode.draftQueuePage`, so VS Code dropped the tab on reload and the restored rows had no
  surface until the command was run again. `DraftQueuePage.restore()` re-adopts the panel VS Code
  hands back: same HTML, webview options re-applied (a deserialized panel starts script-less and
  without local roots), wired to the same queue instance the chat provider owns, so the rows that
  survived are on screen. Restoring never steals focus, and a second restore disposes the duplicate
  instead of opening two tabs over one queue.
- **Work item drafting no longer stops the turn: a draft queue with reversible decisions.**
  `create_work_item` used to stage a Markdown preview, open an editor and wait for one
  confirmation card, so a turn that drafted several items could only be reviewed one at a time,
  in generation order. It now appends a `WorkItemDraft` row to a queue (`src/shared/draftQueue.ts`)
  and returns `{ queued: true, draftId }` immediately. Review happens on a dedicated editor
  page (`DraftQueuePage`, command **ADO Code: Show Work Item Drafts**, entry point in the
  **Work Items** view title) instead of inside the chat transcript, so the queue is
  reachable with no chat open and is not lost when the panel is dismissed.
  `DraftQueuePanel`
  accepts, edits, retries or rejects rows in any order, singly or in bulk. Drafting performs no
  ADO call — and neither does accepting. A decision is STAGED (`accepted` / `rejected`, the row
  kept in the list, struck through and still selectable) and `undo` takes it back, so the review
  stays reversible until one explicit `finalize()` commits it: staged rejects are dropped, staged
  accepts run through one serial pump (order-free clicks, one write at a time). `creating` claims
  a row so an in-flight create cannot be edited or rejected. A decided row collapses to Undo only,
  so accept/edit/reject disappear until the decision is taken back. A reload that strands a row
  mid-write restores it as `failed` rather than inviting a duplicate work item. Ancestry is a
  `ParentRef`: flat children of an existing ADO item today, local draft parents behind the same model.
  Duplicate drafts (same type + title + parent) are flagged, never blocked, so a bulk accept
  cannot quietly create the same work item twice; a rejected row is never treated as the original
  a live row collides with. "Clear created" removes completed rows only, keeping failed ones (and
  their errors) in the queue until they are explicitly rejected and finalized. The review header counts `blocked` rows like every other status, so a draft waiting on its parent appears in the "N waiting" tally and in the Finalize total instead of rendering as `NaN`.
- **Draft queue persistence is versioned and self-healing.** workspaceState now holds
  `{ v: 2, drafts: [...] }` rather than a bare array, so a blob written by a different build is
  recognised instead of coerced — a newer schema (`v > 2`) is left untouched and never downgraded
  into rows that look plausible and behave wrongly, while a version 1 bare array still restores and
  is migrated on the next load. Hydration also saves the NORMALISED result (the `creating`→`failed`
  demotion, the `blocked`→`accepted` reset, dropped malformed rows) instead of leaving the raw blob
  on disk for every reload to re-derive — which is what let a stale snapshot survive indefinitely.
- **Row selection survives the reload too.** A checkbox on the Work Item Drafts page is view
  state, so it lives in its own store beside the queue (`adoCode.workItemDraftSelection`, same
  `workspaceState` scope) instead of inside it — a ticked row can never be mistaken for a staged
  decision, and the queue stays correct with no page open. The host attaches it with the queue and
  sends it with every snapshot, so a reload lands on the rows you had ticked rather than an empty
  selection; a hand-edited or truncated blob degrades to "nothing ticked" (strings only, deduped,
  capped at 500) instead of wedging the page.
- Application security (ZEN `CON-05`), the last unmet runtime clause. The node stack emits
  `packages/shared/src/auth.ts` + `secrets.ts`: JWT verification on `node:crypto`, an algorithm
  allowlist applied *before* the signature, a `kid` keyring with JWKS refresh and a rollover window,
  and secrets that refuse to boot on a missing or placeholder value. The gateway validates and stamps
  the identity; every service verifies the stamp and fails closed. `python`, `dotnet` and
  `php-laravel` monorepos get the equivalent guard in their own standard library
  (`securityEdgeGuards.ts`) over the same canonical message, constant-time comparison included.
  `.env.example` stays empty, compose fails loudly when the secret is unset, and the k8s Secret
  keeps `stringData: {}`.

- **The standard becomes citable: `ADR-###` decision records and a `ZEN-STD-*` compliance matrix.**
  `src/shared/documentation/zenTraceability.ts` renders the clause catalogue into matrix rows, so
  `doc-writer` now emits `01-design/adr/README.md` (the decision log, with a generated deviations
  table), `01-design/adr/template.md`, a seeded `ADR-001-monorepo-as-default.md` recording why the
  monorepo is the default, and `05-traceability/zen-standards-compliance.md` (runtime and delivery
  matrices, deviations, citable ids). Every clause id must name an evidence artefact, and
  `Not scaffolded` is a first-class status so a Python service never claims the TypeScript
  resilience kit. The RTM deliberately keeps its `REQ-ID` contract; clauses trace through the new
  matrix to the tester project reports.
- **The handbook itself ships with the generator: a `zen-microservices` preset and a
  standards `AGENTS.md`.** `src/shared/wizardPresets.ts` adds one preset per catalogue stack
  (`node-ts` is the default) that turns the gates, the shared package, the broker and k8s on, so
  one click yields every artifact above with zero manual steps; `resolvePreset()` throws on an
  unknown preset, an option the template does not render, or a stack outside the catalogue,
  because a silently dropped typo produces a tree nobody chose.
  `src/shared/standardsArtifacts.ts` writes the scaffolded repo's `AGENTS.md` with the clause
  ids an agent can be held to — `ZEN-STD-REPO-01`, `ZEN-STD-CON-01`…`06`,
  `ZEN-STD-CI-01`…`07` — inside a `<!-- zen-standards:begin -->` block that is deliberately
  *not* ADO Code's own managed markers, since the understanding sync would rewrite those. Each
  rule is paired with the artifact that satisfies it in that stack, and the per-stack
  `satisfies` lists leave out `CON-06` outside Node and `CON-06` outside Node rather than
  claim coverage the stack does not have. `/new-service` appends the new service to the
  managed block and preserves the prose around it.

- **Delivery gates (ZEN §4.3):** generated projects now ship five blocking CI gates (`GATE-01`…`GATE-05`: lint/typecheck, gitleaks + Semgrep, tests + contract lint + 80 % coverage, image build + Trivy scan, approved deploy), a `docker-compose.databases.yml` overlay with one database per service, and Kubernetes manifests with ConfigMap/Secret, resource limits, a non-root read-only container and observability-path probes — emitted for all four monorepo stacks.

- **Scaffolded projects are contract-first.** Every generated service ships machine-readable
  contracts under `contracts/`, planned by `src/shared/contractArtifacts.ts` and emitted by the
  monorepo writer, all three stack tree planners and `/new-service`: `contracts/openapi/
  <service>.v1.yaml` (OpenAPI 3.1.0 over `/api/v1/<resource>`, with `ApiError` and
  `HealthResponse` components) for services that serve HTTP, and
  `contracts/events/envelope.v1.json` plus one JSON Schema 2020-12 file per published event.
  Each event schema is self-contained — it restates the envelope and pins `eventType` with
  `const` — because cross-file `$ref` resolves differently in every validator. `/new-service`
  stamps the new service's contract and reports a collision instead of overwriting a contract
  that already exists.
- **`/api/v1` is the only route prefix** in generated services: the Node service, the gateway,
  the Python app, the .NET `MapGet` routes and Laravel's `apiPrefix` all mount under it.
- `contracts/README.md` documents the layout and how the files are produced.
- **Every generated service logs JSON, exposes `/metrics` and propagates a correlation id.**
  `src/shared/observabilityArtifacts.ts` emits the `packages/shared/src` modules the services
  actually run: `logger.ts` (one JSON object per line on stdout, `LOG_LEVEL` threshold, `child()`
  bindings, `Error` → name/message/stack, and a fallback so a log call can never throw),
  `metrics.ts` (zero-dependency Prometheus exposition with escaped labels, `+Inf` bucket and sorted,
  newline-terminated output), `correlation.ts` (`X-Correlation-ID` reused when sane and minted only
  when absent, bounded to 128 chars, echoed on the response and forwarded upstream) and
  `lifecycle.ts` (`installGracefulShutdown()`: withdraw readiness → drain in-flight requests →
  `onDrain()` for broker handles → force-exit on timeout, idempotent across SIGTERM and SIGINT).
- **Liveness and readiness are separate endpoints.** Node, .NET, Python and Laravel services now
  serve `/healthz/live`, `/healthz/ready` and `/metrics`; readiness can answer 503 while liveness
  keeps answering, which is what stops a draining pod from being restarted or from holding traffic.

- **Outbound calls get timeouts, jittered backoff, a circuit breaker and idempotency keys.**
  `src/shared/resilienceArtifacts.ts` emits `packages/shared/src/resilience.ts`: `withTimeout()`
  (a bounded wait that aborts the signal it hands you, so a timed-out call stops consuming the
  socket), `retry()`/`backoffDelay()` (bounded attempts with full jitter — 2500 ms default
  timeout, 3 attempts, retrying only 5xx/network/timeout, never a 4xx), `CircuitBreaker` (per
  dependency, `closed` → `open` → `half-open` with one trial request) and `IdempotencyGuard` (one
  effect per `Idempotency-Key`: replays the stored reply, rejects a key reused with a different
  payload fingerprint, and lets a concurrent duplicate await the in-flight call). The gateway
  enforces `Idempotency-Key` on writes, wraps each upstream call in `withTimeout()` and trips a
  breaker per route; the `ARCHITECTURE.md` resilience rules are generated from
  `RESILIENCE_RULES`, one row per rule naming an exported symbol.

### Changed

- **Every scaffolded container is pinned, non-root and health-checked.** Generated Dockerfiles
  now pin a full base-image version (`node:20.18.0-alpine3.20`, `python:3.12.7-slim`,
  `php:8.3.13-cli`, `dotnet/sdk:8.0.403`, …) instead of a drifting minor tag, end in a non-root
  `USER`, and carry a `HEALTHCHECK` that probes the port the service actually listens on —
  `wget` on Alpine, `urllib`/`php -r` on the slim Debian images, which ship neither `curl` nor
  `wget`. `src/shared/containerHardening.ts` is the single source of truth (`BASE_IMAGES`,
  `hardeningLines()`), so the pins and the probes cannot drift apart again.
- **Python and PHP services build multi-stage**, keeping the toolchain and the pip/composer
  caches out of the runtime layer.
- **Static and React targets serve from `nginx-unprivileged` on port 8080** instead of
  `nginx:alpine` on port 80. The old pair only worked because the container was root — an
  unprivileged process cannot bind a privileged port.

### Fixed
- **`gate-test` no longer goes red on a freshly scaffolded python repo.** Only the coverage step
  carried the `hashFiles` guard, so a brand-new python monorepo ran `pytest services -q` with
  nothing to collect — and pytest exits 5 on an empty run, so the repo failed its own first push
  for the wrong reason. The other stacks were green only by accident: `node --test`,
  `dotnet test --no-build` and `artisan test` all report success with nothing to run. The test
  step and the coverage step now share one guard built from `TEST_FILE_GLOBS`, so an empty
  scaffold skips both while a real test file (`services/<x>/tests/test_fail.py`) still runs and
  still fails the job. `docs/project-scaffolding.md` and the golden tree fixture follow.
- **Remote Access: a decision taken on the phone is no longer refused.** The approval cards
  built their buttons by concatenating a raw attribute fragment and escaping the whole fragment,
  so `data-value="update"` shipped as `data-value=&quot;update&quot;` and the browser read it back
  as `"update"`, quotes included. The host compares the posted value with the pending option list
  exactly, so *every* remote decision — the AGENTS.md sync prompt, every in-chat confirmation and
  each consent button — came back as 400 `unknown option value` and the console reported *VS Code
  refused that decision*. `decisionButton()` now takes its attributes as name → value pairs and
  escapes each value, which also restores the `data-kind` / `data-approved` / `data-scope` reads the
  consent path switches on. Covered by rendering the page's own builder in `remoteConsole.test.ts`.
- **Remote Access: the phone thread is markdown, and no longer mixes in the agent reasoning.**
  An agentic iteration narrates itself before it calls a tool, and those frames were mirrored
  into the transcript, so a pre-tool sentence like *let me check the file* ran straight into the
  answer that followed and read as part of it. `TranscriptMirror.noteAssistant()` now takes
  `{ thinking: true }` — forwarded by `ChatViewProvider.mirrorTranscript()` — and drops those
  frames: the phone mirrors answers, not traces. The thread also collapsed every answer into one
  paragraph of raw markdown. The page ships no dependencies, so `consolePage.ts` gained md-lite,
  a delimited renderer that keeps a single line break, starts a paragraph on a blank line and
  turns a pipe table into a real table (alignment honoured, wide rows scrolling inside their own
  box) — plus fenced code, headings, lists, quotes and inline emphasis, each leaf escaped before
  it is emitted. A run card's live delta is rendered by the same block instead of a `<pre>` of
  raw text, so an external agent streaming a table or a list shows as one (its box keeps its own
  height cap and scroll). New `consoleMarkdown` suite extracts and runs the block; the
  `remoteConsole` escaping scan now skips it and allowlists `renderMarkdown` as an escaping path.
- **Remote Access: a reply typed on the phone is acknowledged, not waited on.** `POST /chat`
  awaited the entire agentic turn, so the request stayed open for minutes — past the point where
  the edge in front of a tunnel gives up (Cloudflare answers 524 after ~100 s). That is why a
  message the machine had already received *and answered* came back to the phone as "send failed",
  with the send button spinning for the length of the turn. `remoteSendMessage` now races the turn
  against a 1.5 s window (`REMOTE_CHAT_ACK_GRACE_MS` / `settlesWithin` in `remoteProtocol.ts`): a
  fast refusal still returns its real 409/500 reason, anything slower is accepted with
  `202 { accepted: true, running: true }` and its output arrives over SSE as before. The console
  bounds its own wait (`CHAT_CONFIRM_TIMEOUT_MS` + `AbortController`) and reports a send that gets
  no answer at all as *unconfirmed* rather than refused, so it neither refills the composer nor
  invites a second POST.

- **The CI contract gate no longer skips itself.** `gate-test` was guarded by
  `hashFiles('contracts/openapi.yaml')` and linted the same literal, but the planner emits
  `contracts/openapi/<service>.v1.yaml` — a guard that never matches skips the step instead of
  failing it, so the gate was green without linting a contract. Both the guard and the Redocly
  target now come from `openApiGlob()` / `eventSchemaGlob()` in `contractArtifacts.ts`, with two
  tests that assert the glob matches what the planner writes.

- **Generated PHP, Python and .NET services shipped without a start command.** The monorepo
  writer's PHP and Python Dockerfiles had no `CMD` at all, and the .NET one lost its
  `ENTRYPOINT` in the multi-stage rewrite, so `docker run` on them exited immediately. Each now
  starts its own server.
- **`node-ts`/`node-js` Dockerfiles declare `CMD ["node", "dist/index.js"]`** rather than
  inheriting a base-image command that Alpine's `node` image does not have.
- **The static-site Dockerfile states `USER 101`.** The image already ran unprivileged; the
  Dockerfile now says so, so a scanner or a later edit cannot silently flip it back to root.
- **The VSIX no longer ships the `tmp/` working directory.** `.vscodeignore` excluded `tmp-*`
  and `tmp-*/**` but not `tmp/`, so any patch script left in `tmp/` during a build was packaged
  into the extension. The published 0.8.7 build carries two harmless dev scripts
  (`tmp/pack.js`, `tmp/verify-vsix.js`); Marketplace and Open VSX versions are immutable, so the
  exclusion lands in 0.8.8.
- **The gateway minted a second correlation id when a client sent none.** It called
  `correlationHeaders(req)`, which re-resolved the id and produced a fresh UUID — breaking the trace
  at the one hop meant to stitch it. `correlationHeaders(req, resolvedId?)` now forwards the id that
  `attachCorrelationId` already resolved.
- **`/healthz/live?x=1` fell through to 404.** Generated routers matched the raw `req.url`; both the
  service and the gateway now match on the query-stripped path.
- **Readiness was a constant on .NET, Python and Laravel.** Liveness and readiness returned the same
  body, so the split was cosmetic: .NET now flips a flag from `Lifetime.ApplicationStopping`, and
  Python/PHP consult an `APP_DRAINING` marker (Python also `/tmp/app-draining`).
- **`/metrics` output was not exposition-clean**: the body had no trailing newline and `_sum` leaked
  float noise (`1.5000000000000002`). Both fixed, and the serializer emits labels sorted so the body
  is diff-stable.

### Work items closed

- Closed [ADO-28025](https://dev.azure.com/zencomputersystems/Internal%20-%20ADO%20Code/_workitems/edit/28025): gate-test fails on a fresh python scaffold — pytest exits 5 when no tests are collected (2026-11-18) — `feat/work-item-draft-queue @ f1b187c`
- Closed [ADO-28007](https://dev.azure.com/zencomputersystems/Internal%20-%20ADO%20Code/_workitems/edit/28007): Breakdown schema — localId / parentLocalId so the model can express nesting (2026-11-18) — `feat/work-item-draft-queue @ 8d8dfcb`
- Closed [ADO-28009](https://dev.azure.com/zencomputersystems/Internal%20-%20ADO%20Code/_workitems/edit/28009): Validate the ADO type hierarchy before accept, not during bulk create (2026-11-18) — `feat/work-item-draft-queue @ 8d8dfcb`
- Closed [ADO-28008](https://dev.azure.com/zencomputersystems/Internal%20-%20ADO%20Code/_workitems/edit/28008): Reject and reparent rules for nested drafts (2026-11-18) — `feat/work-item-draft-queue @ 8d8dfcb`
- Closed [ADO-28006](https://dev.azure.com/zencomputersystems/Internal%20-%20ADO%20Code/_workitems/edit/28006): Case B — nested draft parents: blocked state and dependency-ordered pump (2026-11-18) — `feat/work-item-draft-queue @ 8d8dfcb`
- Closed [ADO-28010](https://dev.azure.com/zencomputersystems/Internal%20-%20ADO%20Code/_workitems/edit/28010): Persist the draft queue across window reloads (2026-11-18) — `feat/work-item-draft-queue @ 8d8dfcb`

## [0.8.7] - 2026-11-17

### Added

- **`/new-service`, `Add Service` and the `add_service` tool.** One implementation appends a
  single service to an existing microservices repo: it detects the stack from
  `.ado-project.json` (or by sniffing `services/*`), validates the name, picks the next free
  port, writes the per-stack service body and patches `docker-compose.yml`, `.env.example`,
  the README service table, the architecture doc and the CI matrix — append-only, so a file it
  cannot parse is reported instead of reformatted. `--kind worker` is honoured only on stacks
  that own a worker command (Laravel's `artisan queue:work` counts, .NET is refused rather than
  given a portless container), `--dry-run` previews the exact patches, and the LLM tool is in
  `MUTATING_TOOLS` so it raises the approval card like every other write.
- **Forced "Clean Up After Merge" when the merge state cannot be verified.** When the ADO pull-request lookup fails *and* the branch is not merged into the base locally (a squash-merge looks unmerged to `git branch --merged`), the cleanup command no longer dead-ends: it warns with the ADO error and offers **Force Clean Up**, which removes the worktree and deletes the branch with `git branch -D`. The override is honoured only when the guard could not be evaluated — an explicit "not merged" answer from ADO still refuses, so an open pull request can never be force-deleted.

### Fixed

- **A .NET monorepo no longer ships a Node `.gitignore`, and no template falls back to one.**
  The ignore writers were keyed by free-form strings with a `|| 'node_modules/'` default: the
  per-stack monorepo writer passed `dotnet-webapi` — a template id that is not an ignore label —
  and the standalone test-automation template matched nothing at all, so both silently received
  the Node body. The label space is a typed union with an exhaustive body map in
  `src/shared/gitignoreTemplates.ts` now, so an unknown label is a compile error and there is no
  default body left to write.
- **"Clean Up After Merge" no longer dies on an ADO 401.** The post-merge cleanup action (Worktrees context menu and the auto-offer) required an ADO pull-request lookup to succeed, so a worktree unrelated to any work item — or a machine with a missing/expired `adoCode.adoPat`, or an org that does not host the repo — failed the whole action with `ADO API error: 401`. The lookup is advisory now: when it fails, the verdict falls back to the local merged state (`git branch --merged` via the new `GitService.isBranchMerged`), the ADO error is reported in the result message, and cleanup is refused only when the branch genuinely is not merged.

## [0.8.6] - 2026-11-16

### Added

- **The Worktrees view now lists every changed file of a run.** Each worktree gets a `Changes:` group holding what its branch carries against the merge base plus anything still uncommitted, marked added/modified/deleted/untracked and `uncommitted` when the agent has not committed it yet.
- **Changed files are reviewable from the tree itself.** Clicking a file opens a diff against the merge base; right-click offers **Accept** (write it onto this workspace) and **Reject** (revert it inside the worktree), and **Accept All** / **Reject All** on the worktree node or on its `Changes:` group reviews a whole run behind one confirmation prompt.
- **Bulk Accept warns before clobbering.** A target path that is already dirty in this workspace — a local edit, or a file an earlier accept from a different worktree wrote — is named in the confirmation prompt instead of silently losing the later run, which is what accepting two runs onto one workspace otherwise does.
- **Commands invoked from the Command Palette no longer do nothing.** The node-bound Accept All / Reject All fall back to the worktree picker when there is no tree node, and the per-file commands say what to right-click instead of returning silently.
- **Rejecting a committed file reverts it in the worktree instead of only on disk.** The revert is recorded as a path-scoped `reject: <file>` commit, so a pull request from that branch cannot carry the discarded file into main and unrelated pending edits stay staged as they were.
- **Bulk review is reachable from the Worktrees view title.** New Accept All / Reject All title buttons first ask which worktree to apply them to, listing targets with the most changes first, so a whole run can be reviewed without opening its context menu — and they stay hidden while there is no worktree to review.
- **Review actions report what they did.** Accept All / Reject All answer with a summary (files applied, how many overwrote existing workspace changes, how many failed, plus a Copy File List action) instead of a five-second status-bar blip, and the tree is reloaded before the message appears, so the per-file state the user reads matches the outcome.
- **Accepted files are marked in the tree.** A file this workspace already holds byte-for-byte shows `· ✓ applied`, derived from a content comparison rather than a stored flag, so a file edited after an accept loses the marker and a repeat accept is recognised as a no-op.
- **The `Changes:` summary separates what is still uncommitted from what you already accepted.** It reads e.g. `3 files · 2 uncommitted · 1 applied` and the worktree row shows `2/3 applied`, so accepting a run visibly drains its review backlog instead of leaving the line unchanged. `uncommitted` deliberately does not move: accept leaves the worktree untouched, so its branch can still carry the file into the pull request.
- **The scaffolder now resolves an architecture, not just a template.** `src/shared/architectureStyles.ts` (layered / modular-monolith / microservices) and `src/shared/scaffoldContext.ts` resolve the layout, the docker requirement and the gateway into one `ScaffoldContext` that the layout writers, the ignore-file writers and the dependency planner all read — so "a database or broker needs compose, compose needs docker" is decided once, and an explicit `docker: false` is dropped with a warning instead of emitting a compose file with nothing to build.
- **`monorepo-microservices` is assembled from a plan.** The writer was decomposed into root / service-body / compose emitters fed by one `MonorepoPlan`, so the root files, every service body and the compose file cannot disagree; two golden fixtures pin the emitted tree byte for byte.
- **The dependency plan says when it could not plan.** `ProjectDependencyPlan.advisories` reports an unknown template id or an option the template cannot honour, and the `testAutomation` option adds that suite's toolchain to the plan — Node/npm joins even a Python or .NET project, because the suite is TypeScript.
- **A generator for the `test-automation` suite.** `src/shared/testAutomationSuite.ts` emits a runnable Playwright + Vitest + k6 suite (sample tests, test data, reporting wiring, optional CI workflow, README) for either the `test-automation` template or an app template's `tests/` folder. It is wired to the wizard in this release: the standalone template writes it at the project root and an app template's `testAutomation` group writes it under `tests/`.
- **Plan docs for the remaining phases.** `docs/project-scaffolding.md` and `docs/test-automation.md` record the architecture/scaffolding design, the decisions behind it and what is implemented versus queued.
- **The New Project wizard offers an Architecture select.** The five stack templates (Node.js TypeScript and JavaScript, Python, Laravel, .NET Web API) render Layered / Modular monolith / Microservices with human labels, defaulting to Layered. Every stack template with a monorepo writer builds its own layout (see below); the frontend-only stacks say so in a warning instead of quietly scaffolding the layered layout.
- **The wizard now renders option labels and honours conditional visibility.** A select shows its own labels rather than raw ids, and an option whose `showWhen` is false is hidden — the test-automation `reporting` choice no longer appears while every suite is switched off.
- **The generated test-automation suite is wired into the templates.** A standalone **Test Automation Suite** template (category Testing & QA) writes the suite at the project root, and the `testAutomation` option group on the five stack templates writes it under `tests/`, so an app and its suite are scaffolded together. Suite ignore lines are merged into the existing `.gitignore` and the Playwright browser download comes back as a post-create step.

- **Monorepo (Microservices) is no longer Node-only.** The project type gained a **Stack** select — Node.js TypeScript, .NET, Laravel, Python — and each stack is scaffolded with its own native tooling: a `.sln` plus one ASP.NET Core project per service, Composer path repositories with one Laravel app per service, or a `uv` workspace of FastAPI services. The Node-only options (npm/pnpm/yarn workspaces, ESLint + Prettier) hide for the other stacks, and a monorepo that is *not* Node no longer ships a `package.json`.
- **A stack template that picks `microservices` builds its own monorepo.** `dotnet-webapi`, `php-laravel`, `python` and `node-js` used to warn and fall back to the layered layout; they now emit the monorepo for their own stack, because the template fixes the stack even though the request carries no stack option. The warning is left for frontend-only stacks, and it names the stacks that do have a writer.
- **Every project type promotes containerization.** The Docker toggle defaults on wherever a container makes sense (Node, Python, PHP, .NET, React, Next.js — `node-ts` and `dotnet-webapi` defaulted off before), and a single `applyContainerization` step writes `Dockerfile`, `.dockerignore` and `docker-compose.yml` for any template whose own writer did not already emit a tailored one. Mobile apps, documentation sets and the empty template stay uncontainerized on purpose.
- **NATS joins the monorepo brokers.** The wizard has always offered it, but only RabbitMQ, Kafka and Redis produced a broker service — a NATS choice silently generated a compose file with no broker in it.

### Fixed

- **The Test Automation Suite template shows a real icon.** Its card rendered the literal text `$(beaker)` — codicon syntax that only VS Code tree views and quick picks resolve, while the wizard is a webview that prints the string as-is. It now carries an emoji like every other template, and a catalogue test fails on any future `$(` icon so the mistake cannot ship again.

## [0.8.5] - 2026-11-13

### Added

- **`explore_codebase` — an in-process, read-only search subagent.**
- **Three `AGENTS.md` invariants are now tests.** `specInvariants.test.ts` pins zero runtime dependencies (including optional/peer), exactly one non-test `generateSystemPrompt()` call site, and an `api-version` allowlist …
- **Review gate before a clean finish — the harness can now see a turn that ends wrong.** A tool-call-free reply used to be accepted on trust.
- **Reflection turn at a loop halt — the loop can now recover instead of confessing.**
- **Turn outcome counters — the first feedback loop on model behaviour.**
- **The memory tools are now actually available to the model, and it can withdraw an entry it wrote.**
- **Memory digests are ordered newest-first, so the budget drops the oldest entries instead of the newest.**

### Fixed

- **The Setup Wizard opened to a blank page (0.8.4 regression).**
- **The Setup Wizard no longer opens in both areas when the chat lives in an editor tab.**
- **`signals.iterations` was never incremented.** The turn-outcome counters and the reflection digest reported 0 iterations for every turn that finished normally; only the limit path filled the field.

## [0.8.4] - 2026-11-05

### Added

- **What's New is reachable from the first second of activation, including a fresh install.**

### Changed

- **The system prompt is ~20% smaller, its dead policy text is live again, and the static prefix is now cacheable.**
- **The repository-understanding block is capped per part instead of wholesale.**
- **A size-budget test guards the prompt against creep.**
- **A turn that runs out of iterations now leaves the goal and to-do list in a state the next turn can resume from.**
- **The setup wizard no longer asks for an Azure DevOps project — it tells you whether the ADO configuration actually works.**
- **The chat's three verbosity knobs are now one dial — in Configuration and in the kebab menu.**

### Fixed

- **The Setup Wizard remembers your settings when you re-open it.**
- **"Extension loading" no longer leaves you staring at a bare spinner.**
- **A decision raised by a running turn no longer lands in whichever chat you happen to be looking at.**
- **A finished turn no longer keeps claiming it is still "Working…".**
- **The /new-project dependency check no longer needs a VS Code restart.**
- **The remote tunnel check now finds a cloudflared installed after launch.**
- **Agent detection and agent runs use that same fresh PATH.**

## [0.8.3] - 2026-10-30

### Added

- **The remote console is now a single-page app, opened by the QR code.**
- **Choice cards answered on either surface now close on both.**
- **The project wizard now checks dependencies before it scaffolds.**
- **Guidance when the host cannot comply on its own.** Installing a runtime or an SDK needs elevation, a licence or a multi-GB download, so ADO Code never attempts it: a missing tool shows its paste-ready per-OS command …
- **Autonomous half of the check.** What the host *can* fulfil itself — project packages (`npm install`, `pip install -r requirements.txt`, `composer install`, `dotnet restore`, `flutter pub get`) — rides a …
- **Tool approvals are answerable from the phone.** The remote console now renders the consent and confirmation cards the desktop chat shows — **Allow once / Allow for session / Always / Deny**, or one button per option …
- **`/new-project` now scaffolds mobile apps and monorepo microservices.** Thirteen templates instead of nine.
- **Remote oversight shows the job that is still progressing when the phone joins.**
- **The "Working now" card: oversight follows the built-in chat turn too.**
- **The conversation itself is mirrored to the console — and can be continued from the phone.**
- **The session plan — goal and to-do list — is on the console too.**
- **The Remote Oversight console gained a Goal view and a Files view.**
- **Tool calls now show up in Remote Oversight.** The console mirrored the conversation and the approvals, which left a hole: a call that needed no consent …
- **Inlined under the answer that made them, in the Thread view.**

### Changed

- **Verification is now cheap by default: the test suite runs headless, and the Electron host is opt-in.**
- **`npm run test:changed` runs only the suites a diff touches.**
- **`npm run test:host` keeps the real VS Code host available**
- `tsc` now runs with `incremental: true`, cutting a repeat compile from ~16s to ~3s.
- **The dependency step now walks you through Flutter *and* its Dart SDK, following the official install docs.**
- **The Flutter steps were re-reviewed line by line against docs.flutter.dev/tools/vs-code.**
- **The console opens on the newest message, pins the reply box and makes Send hard to miss.**
- **The Remote Access panel can now turn remote access off, and re-pick its settings.**
- **The remote console's bottom tabs are readable.** Labels were 14px at 62% opacity over an already-muted colour - roughly 4:1 contrast on a phone held at arm's length - and the selected state was …
- **The empty Runs view explains itself.** "Nothing running right now" read as a defect.
- **Tiered testing is now the default ADO Code writes into AGENTS.md.**

### Removed

- **Obsolete plan and promo documents.** `docs/` no longer carries executed implementation plans: `remote-agent-oversight-plan.md` (superseded by `docs/remote.md`, which documents the shipped console) …

### Fixed

- **`npm run lint` is green again — the six pre-existing errors, none of them behavioural.**
- **A new objective now retires the old goal instead of renaming it, so one chat can no longer accumulate a fifty-step pile.**
- **The item cap prunes instead of silently swallowing new steps.**
- **The tool descriptions and system prompt now state the consequence of the merge semantics.**
- **A tunnel QR no longer scans to a link without its session token.**
- **A phone reload no longer answers "This link is missing its access token".**
- **A cloudflared tunnel no longer answers `{"error":"forbidden host"}`.**
- **The Electron test harness no longer exits 1 having reported no tests at all.**
- **A message typed on the phone ran the turn but left no bubble in the desktop chat.**
- **Choice blocks carried no options on the console.** The mirror re-parsed the *answer text* for a `choice` fence, so a choice that reached the desktop as a `choicePrompt` frame — or came from a numbered list or the …
- **A network hiccup no longer ends a turn with "fetch failed".**
- **A trailing slash in `adoCode.llmApiUrl` no longer turns every request into a 404.**
- **The What's New panel no longer truncates every changelog entry after its first line.**
- **A restored chat no longer empties itself a moment after it appears on screen.**
- **The chat reopens on the session you were last in, even after VS Code is killed.**
- **An answered choice card no longer returns as live "waiting for input" on the phone.**
- **Answering a question on the phone now closes the option card in VS Code.**

## [0.8.2] - 2026-10-29

### Added

- **Remote Agent Oversight is now reachable from the Configuration page.**

### Fixed

- **The Configuration page no longer dies on the first setting VS Code refuses.**
- **The Remote Access status-bar toggle explains a stale window instead of failing.**

## [0.8.1] - 2026-10-28

### Added

- **Remote Agent Oversight** — a phone-sized console that mirrors agent runs off this machine.
- **Remote console transport** — loopback HTTP server with an SSE stream, a 256-bit token in `SecretStorage` traded once via `POST /session` for an `HttpOnly` cookie, and a `Host` guard that rejects rebinding-style …
- Six `machine`-scoped settings (`adoCode.remote.enabled|bind|port|tunnel|tunnelCommand|` `tunnelUrlPattern`) plus `extensionKind: workspace`, since the console is a service on the machine that runs the …

### Notes

- Remote access is **off by default** and binds to loopback only. The `adoCode.remote.*` settings are `machine`-scoped, so enabling it on one machine does not follow a synced settings profile onto …

## [0.8.0] - 2026-10-28

### Added

- **Documentation projects for business analysts, technical writers and testers**
- **KRiSA (government) governance mode** — `governance: KRiSA (Government)` turns on a 26-artefact catalogue (`src/shared/documentation/krisa.ts`), a per-role compliance matrix, `TERHAD`/`RESTRICTED` classification, and …
- **Export to Word, Excel and PNG from the chat panel** — an export bar appears for documentation projects with Word / Registers / Diagram actions.
- **Source-inputs tree** — each documentation project gets `inputs/<doc-type>/` folders plus an `inputs/source-register.csv` (Received, Triaged, Incorporated) so meeting notes, transcripts and sketch scans are traceable to …
- **Tool calls can be shown or hidden straight from the chat** — hiding them used to mean a trip to Settings.
- **Generated artifacts are collected and their context cost is visible**
- **Context budgets across every artifact ADO Code generates**
- **The repository-understanding cache is indexed in JSON and maintains itself**
- **Memory injected into a prompt is budgeted, and oversized writes are refused**
- **Documentation projects can be scaffolded from chat**

### Fixed

- **Exported Mermaid diagrams lost their labels** — mermaid 12.1.0 honours only root-level `htmlLabels`, so `flowchart.htmlLabels:false` in `EXPORT_INIT_DIRECTIVE` was silently ignored and every exported diagram carried …
- **A new documentation project pointed at folders that did not exist**
- **"Export diagram" always failed** — `normaliseExportRequest` required `diagramLine` for `diagram-png`, but the export bar cannot know a fence's line number without parsing the whole document, so every real export was …
- **A to-do update replaced the list instead of editing it**
- **Work-item creation fails when the user may not create tags**
- **"Latest answer" pins the chat to the bottom instead of jumping once**
- **A chat message survives an abrupt shutdown (laptop power-off, sleep, host kill)**

## [0.7.5] - 2026-10-16

### Added

- **Agent delegation works without an ADO work item or a selected project**
- **Work-item-less delegation is complete (AD-04/AD-05/AD-06)**

### Fixed

- **Concurrent delegations for one work item no longer collide on a branch, and an oversized prompt no longer kills the run**
- **Concurrent prompt-only delegations no longer share a git branch**
- **A work-item-less run no longer leaks the missing work item into the completion UI**
- **A work-item id mentioned anywhere in the CHANGELOG no longer suppresses that item’s completion entry**
- **The CHANGELOG entry written when a work item is closed no longer carries the wrong title or a misleading branch pointer**
- **The task branch created on a one-click agent handoff is no longer slugged from the previously active work item**

## [0.7.4] - 2026-10-13

### Added

- **The chat reopens in the Editor Area after an IDE restart**

### Changed

- **`set_goal` and `update_todo_list` no longer consume the agentic iteration budget**
- **Marketplace categories** — `categories` changed from `["Other"]` to `["AI", "Azure"]`, so the extension is listed under the AI and Azure sections of the VS Code Marketplace and Open VSX instead of only the catch-all …
- **Marketplace keywords** — a `keywords` list (`azure devops`, `work items`, `ai`, `ai coding assistant`, `agentic`, `llm`, `openai`, `anthropic`, `mcp`, `model context protocol`) was added so the extension surfaces for …

### Fixed

- **The new-project wizard scaffolds into a blank folder instead of nesting a project directory inside it**
- **Refreshing the ADO project list can no longer hang on "Fetching projects…"**

## [0.7.3] - 2026-10-08

### Fixed

- **The packaged `.vsix` no longer contains `.env`** — the gitignored `.env` (registry publish tokens) was excluded by `.gitignore` but missing from `.vscodeignore`, and vsce packages from `.vscodeignore`, so `0.7.2` …

## [0.7.2] - 2026-10-08

### Fixed

- **`create_work_item` no longer reports a phantom "cancelled by user" when the AI batches draft creation**
- **A message typed while a tool is running now interrupts that tool instead of waiting for it**
- **A long tool command no longer pushes the approval card's buttons (and the input bar) off-screen**
- **Agent worktree creation is now Windows-safe** — `GitService.createWorktree` created its base directory by spawning the `mkdir` binary with -p…
- **Headless `vscode` stub: `ThemeIcon` now retains its `ThemeColor`**
- **Moving the chat into the Editor Area no longer drops an open in-chat prompt**
- **Webview unit suites are green again — the `ChatViewProvider` tests were failing on an incomplete mock**
- **Webview tree and mermaid suites are green again — the headless `vscode` stub now models `TreeItem`, `ThemeIcon` and `MarkdownString` for real**
- **`createNewSession()` can no longer mint two sessions with the same id**
- **`npm test` no longer dies before it starts when the shell already lives inside Electron**
- **The Electron harness's Windows temp-directory cleanup no longer stalls or leaks**
- **The consent-gate suite no longer runs real `git` mutations against the repository**

### Maintenance

- **Removed two redundant config tests**
- **Licensing metadata added — the project is now MIT** — It was publicly distributed (GitHub plus Marketplace `.vsix`) with no `LICENSE`, no `package.json` `"license"` field and no README licence…
- **Removed `src/llm/providers/BaseProvider.ts`** — Its two strict-mode tool-schema helpers (`convertToolsForOpenAI`, `convertToolSchemaForOpenAI`) were verbatim Roo-Code code with no…
- **Reworded the last Roo-Code attribution comments** — the three file headers in `src/llm/tools/types.ts`, `src/llm/modes.ts` and src/llm/prompts/system.ts…
- **Regenerated the tracked webview bundle** — (`webview-ui-dist/webview.js`, committed build output) — so the artifact matches the reworded CSS
- The one live export of that module, the `ContentBlockText` / `ContentBlockImage` / `ContentBlockParam` types, moved to `src/llm/types.ts`
- **Packaging: `.github/**` and `.husky/**` are now excluded from the `.vsix`**
- **Open VSX publishing is now scripted — `npm run publish:open-vsx`**
- **The marketplace icon is a real PNG again** — `resources/icon.png` was a JPEG (JFIF) renamed to `.png` — 428 KB of mislabelled image that VS Code and Open VSX both advertise as a PNG

## [0.7.1] - 2026-10-05

### Performance

- **Activation no longer loads the whole extension graph, or builds services it may never use**

### Bug Fixes

- **A chat could mint a brand-new session id on every request**
- **Outbound User-Agent reported a version that never shipped**
- **Version drift is now blocked in CI, not just by local hooks**

## [0.7.0] - 2026-10-01

### New Features

- **Queue vs. steer for mid-run input** — (`adoCode.chat.inputWhileBusy`, default `steer`) — choose what happens when you type while the AI is working
- **AI delegation suggestions** — (`adoCode.chat.suggestDelegation`, default on) — the assistant can recommend handing a coding task to an installed external agent, and the chat renders a compact suggestion card…
- **Chat density modes** — (`adoCode.chat.density`, default `comfortable`) — an explicit three-way control over the chat's per-turn detail
- **`View Archived Goals` affordance in the To-do view**

### Improvements

- **Steering is non-destructive** — steering a running turn no longer aborts it
- **Chat-area declutter — readability first** — long, tool-heavy turns no longer bury the answer under execution chrome
- **Session-scoped To-do view** — the view now renders only the **active chat session's** goal and steps, so switching sessions resets the panel to that session's list…
- **Superseded goals are archived, not discarded** — when a new goal & to-do list is created for a session after the previous goal was fully completed…
- **Archive lifecycle** — deleting a chat session removes its archive too (`removeSession`); the plain To-do `Clear` intentionally keeps the archive…
- **One error banner, everywhere** — the Configuration page carried its own error banner *and* auto-dismiss timer — a second implementation of the chat view’s banner…

### Fixes

- **Switching sessions no longer aborts a running turn**
- **Warned before a background run is stopped**
- **`/remember` now actually remembers** — it previously wrote to a workspace-keyed notes store nothing ever read, so remembered notes never reached the model
- **Session name updates as soon as the topic is known**
- **Running badge in the session list** — a session that is still generating — including one still working in the background after you switched away…
- **Enter works mid-turn, multi-line input stays readable, history stops auto-jumping** — three chat-view UX fixes
- **Configuration page surfaces every contributed setting**
- **Catalog-drift guardrail** — a new unit test (`configCatalog.test.ts`) fails the build whenever a contributed `adoCode.*` setting is not surfaced in the Configuration…

### Tests

- New `shared/sessionRun` suite: turn/session visibility (live output only ever reaches the session that owns the run)…
- New `shared/sessionRun` `sessionRunInfo` cases: idle returns no badge, the on-screen session's run is reported as foreground…
- New `runAgenticChat` steering suite: a steered message lands on the *next* iteration (not the current one)…
- New `shared/toolActivity` and `shared/attachments` suites: folding consecutive tool calls into activity rows (`Ran N tools` labels + name…
- New `shared/turnSummary` suite: count-based turn metrics (tool calls, reasoning blocks…
- New `shared/chatNavigation` suite: the jump-to-latest visibility rule (thresholds, short content…
- New `shared/chatDensity` suite: mode normalization (whitespace/casing tolerance, unknown-value fallback to `comfortable`)…
- New `shared/transientStatus` suite: the status-line headline derivation (activity precedence, reasoning-aware `Working…`/Reasoning……
- New/updated `TodoStore` and `TodoTreeProvider` suites: archive-on-supersede, incomplete goals not archived, per-session archives…

### Internal

- **Single source for the model-capability heuristic** — the vision/tool inference logic was duplicated between the extension host (`src/llm/modelCapabilities.ts`) and the Configuration page…
- **Webview re-exports shared host types** — the hand-mirrored `AgentName`/`AgentCapability`/`AgentRun` and `Skill*` type copies in `src/webview-ui/src/types.ts` are now re-exported…
- **Configuration page split into focused modules**
- **Data-driven setting rendering; derived Advanced count** — the Configuration page's ~65-line setting.type === … ?
- **`saveConfig` payload is validated; the settings map is typed**
- **One source for the webview ↔ host message contract**
- **Configuration page styles are co-located**
- **Configuration contract hardening (R-series)** — three latent couplings in the Configuration UI were removed

## [0.6.7] - 2026-09-30

### New Features

- **Session To-do list and goal** — (`To-do` view + `set_goal` / `update_todo_list` tools)

### Improvements

- **Workspace memory entries are readable and openable from the status panel**
- **Thinking & Tools record now survives a session reload**
- **Tool cards: completed calls never render as "running"**
- **Reasoning can no longer be prepended to an answer**
- **A streamed reasoning delta can no longer absorb the start of an answer**
- **Live turn header no longer repeats the block label**
- **Tests** — new suite for turn-trace persistence (capping, re-persist stability, restore round-trip, repeated-answer pairing)

## [0.6.6] - 2026-09-26

### Improvements

- **Per-org PAT support** — `adoCode.organizations` entries now accept an optional `pat?` field — a per-organization Personal Access Token that overrides the global…
- **Windows-safe temp-directory cleanup (`cleanTempDir`)**
- **Claude adapter Windows shim resolution** — Added `resolveBin(name)` helper to `ClaudeAdapter` that walks `PATH` and prefers `claude.cmd` (npm shim) over `claude.exe` over the bare…
- **Release notes moved out of README** — The `## Release Notes` section in `README.md` has been replaced with a link to CHANGELOG.md…
- **Token counting & context budgeting overhaul**
- **Dedicated workspace `delete_file` tool**
- **Quote-aware shell operator sanitization**
- **Windows `cmd.exe` builtin command routing**
- **Degenerate tool loop detection & circuit breaker**
- **Regex parsing with inline flags & `flags` parameter in `search_files`**
- **Collapsible, dismissible, and session-isolated confirmation cards**
- **Batch `read_file` via `paths` & elevated 400-line window**
- **Turn-scoped file read cache**
- **`list_workspace` file size details**
- **Header menus and commands**
- **Move chat into Editor Area & return to sidebar**
- **Interactive Mermaid chart rendering**
- **Export & copy Mermaid charts as SVG**
- **Extension branding and Activity Bar icons**
- **Unattached project option & standalone mode**

## [0.6.5] - 2026-09-08

### Improvements

- **Every LLM request carries a user-agent**
- **"Review Task Detail" is now an AI review** — Right-click a work item → Review Task Detail no longer only opens the detail — it binds the item to the chat and hands it to the AI…
- **One work item per session** — Sessions now remember which ADO work items they processed and show them as #chips in the session-history dropdown
- **Work-item hover shows the ID** — Work-item tree tooltips now open with `#<id> · <title>` in addition to the existing type/state/assignment details
- **Command palette refreshed**
- **Auto-approve harmless commands runs instantly**
- **Iteration budget defaults to 100** — `adoCode.act.toolBudget` (Iteration budget) now defaults to 100 with the recommendation "100+"…
- **Model pickers are dropdowns in Configuration → Advanced**
- **Token counting includes tool + image content** — The local heuristic counter now charges for every block actually passed to the LLM — tool-call argument JSON on assistant messages…
- **YOLO still asks before pushing** — Pushing code to the remote repository — the `push_worktree` tool OR a terminal `git push` — now requires approval even in YOLO mode

## [0.6.4] - 2026-09-08

### Improvements

- **Maxed-out turns conclude in the chat instead of erroring**
- **Iteration counts stay model round-trips, not tool calls**
- **Structure-first, read-lazy project study** — To save context and turns when exploring an unfamiliar codebase, the model is now guided to orient on directory structure and doc files…
- **AGENTS.md keeps itself current** — AGENTS.md is now a managed file kept in sync with the repository understanding (`.ado-code/understanding/`) instead of a one-shot template
- **Mixed-batch tool calls stay parallel**
- **Batch work-item reads**
- **Batch terminal commands**
- **Wizards take over the sidebar**
- **"Configuration…" opens the in-app Configuration page**
- **Agentic turns leave an ordered record that stays visible after the loop ends**
- **Chat splits into two sides** — AI answers stay on the left; your messages move to the right as a compact bubble — button-colored…
- **No more (AI)/(You) label circles** — The little avatar circles carrying the speaker label next to each message are removed
- **Chat turns always conclude** — A turn that ends right after tool work with no closing text (or a provider returning an empty final) previously vanished from the thread…
- **Delegated runs keep the chat alive and conclude in place**
- **Chat sessions no longer interfere with each other** — A chat turn is now bound to the session that started it — it reads/writes only that session's buffer and only posts progress while…
- **Streamed answers are buffered and flushed safely** — Partial replies stream in the live bubble and materialize as a single normal message at completion…
- **Every timeout shows a countdown with a named post-timeout action**
- **Prompt timeouts pause while you're away** — A pending consent/confirmation card no longer ticks down while you're not looking at it
- **Top-of-panel error banners auto-dismiss** — Host errors (ADO/LLM fetch and save failures) shown in the banner at the top of the chat panel now disappear on their own after 8 seconds…
- **Agent detection matches what your terminal can run**

### Fixed

- **Configuration-page PAT/org/project saves now take effect**

## [0.6.3] - 2026-08-28

### Improvements

- **New Project wizard creates projects anywhere** — The wizard previously always failed with "No target path specified" — the webview sent an empty target folder for the host to resolve…
- **Empty-workspace prompt opens the full wizard** — The "Create New Project" offer shown in an empty folder used an old limited inline flow (6 templates, no options, no review)…
- **Wizard template defaults apply even when you skip the options step**
- **Wizard git branch name is honored** — The "Initial Branch Name" field was collected but ignored — `git init` used whatever your machine's default branch happens to be
- **ADO integration creates the work item** — The ADO Integration step collected work-item type and area path but did nothing with them
- **Wizard errors are visible again** — Create failures used the global error banner, which sits behind the wizard's full-screen overlay…
- **Scaffolded projects are more solid** — Laravel scaffolds now include the missing `bootstrap/app.php` (artisan couldn't run) and emit valid PHP namespaces…
- **Project-name validation** — Empty or path-traversing project names are rejected up front with a clear message instead of writing outside the target folder

### Fixed

- **24 new tests covering every project type** — Each of the 9 templates (Node TS/JS, Python, PHP Laravel/plain, .NET Web API/Console, React, Next.js, Empty) is now exercised end-to-end…

## [0.6.2] - 2026-08-25

### Improvements

- **Images inside work items are now retrieved and displayed**
- **Work Items view shows assignment at a glance** — Each item is now marked with an assignment cue — a **blue person** = assigned to you, an **orange person** = assigned to someone else…

### Fixed

- **Numbered task lists are now posted to ADO**
- **Numbered/bulleted sub-items inside task descriptions no longer lost**
- **Changelog comments posted to ADO are now cleanly formatted**
- **Created work items render their descriptions correctly in ADO**

## [0.6.1] - 2026-08-23

### Improvements

- **Cached repository + work-item understanding** — ADO Code now keeps a durable, fingerprinted understanding of the active repository and the selected ADO work item…
- **DeepSeek Harness as a delegation agent** — `dsh` is now a first-class external agent — detected via `dsh --version`, delegatable from chat, `/delegate`, the work-item context menu…
- **Proper tree structure for the Work Items tree** — The tree now renders the real ADO hierarchy instead of flat roots
- **Merged Work Items view with mode toggle** — My Work Items, All Work Items, and Unassigned Work Items are now ONE tree view ("Work Items") with a **visible mode header row** at the top…
- **Parallel tool execution (pi parity)** — Independent tool calls in a single model turn now run concurrently instead of one-after-another…
- **Per-file mutation queue** — Parallel batches that edit the SAME file are serialized (read-modify-write can't interleave)…
- **Truncated-response guard** — When the model hits its output token limit (`length`/`max_tokens`), tool calls are NOT executed — arguments may be truncated mid-JSON…
- **Batched edits**
- **`search_files` grep tool is now real** — Previously advertised in the prompt but unimplemented, it now greps the workspace with a JS regex — `path:line` hits…
- **`execute_skill` tool works again** — The system prompt told the model to call `execute_skill`, but the executor couldn't run it — every attempt errored as "unknown tool"
- **External skill registries** — Browse and install community skills from remote TSV registries (`slug<TAB>url<TAB>description`)
- **Smarter prompt guidance** — The system prompt now tells the model to issue independent tool calls in the same request (so the parallel loop is actually used) and…
- **Live agent progress in the editor** — Agent delegation progress can now be moved to the editor area
- **Parent delegation completes child items** — Delegating a parent work item (Story, Feature, Epic) now covers its **whole descendant subtree** — children, grandchildren, and beyond…
- **Main-model choice offers (zero extra cost)** — When the model's answer ends by offering you a choice ("Should I … or …?"), it now appends a fenced ` ```choice block with 2–6 short…
- **Active editor context auto-injected per turn** — The file you're editing is now automatically included in each chat turn's context, so the assistant sees the code you're actually working…
- **Slimmer session persistence** — Sessions now persist only the last 25 complete user/assistant message pairs (plus the leading condensation/truncation marker) instead…
- **AGENTS.md honored in chat** — The chat system prompt now instructs the model to read and honor an `AGENTS.md` at the workspace root when present…
- **Iteration budget clarified**
- **Provider-native token counting refined** — Native counting is now forced ON for Anthropic (its `/count_tokens` endpoint is free) and stays opt-in for OpenAI-compatible gateways via…

### Fixed

- **Tolerant `System.Parent` parsing**
- **Conversation summaries silently dropped on Anthropic**
- **Laravel scaffold generated broken PHP** — The `artisan` and `routes/web.php` templates used `\C`/`\$` escapes that JavaScript template literals silently collapse…
- **Security: dompurify bumped to 3.4.14** — in the webview bundle (fixes the flagged moderate vulnerability)
- **dsh delegation for existing users** — Users whose stored `adoCode.agents.enabled` predates DeepSeek Harness (the previous default list) silently lost dsh…

### Changed

- **Tree diagnostics in Output → ADO Code**
- **Single tool implementation path** — Removed the legacy Roo-Code-style layer (`BaseTool`, `ToolRegistry`, the `definitions/` schemas, and the five per-tool classes)…
- **Docs updated** — `docs/playbooks/add-tool.md` rewritten for the single-path architecture, `docs/chat-token-optimization.md` refreshed with the new…
- **Lint-clean + dead code removed**
- **Test runner env hook**

## [0.5.9] - 2026-08-21

### Improvements

- **Live thinking + tool progress in chat** — While the AI works, the chat window now streams its reasoning into a 💭 Thinking block and shows every tool call as a live card…
- **Permanent tool-call record** — When the turn finishes, the tool cards are merged into the assistant message above the answer as collapsible blocks…
- **Hide tool calls in chat** — New `adoCode.chat.showToolCalls` setting (default on, in Configuration → Chat) hides the tool cards — tools still run normally…
- **Show AI thinking is now enforced** — The existing `adoCode.chat.showThinking` toggle (Configuration → Chat) previously had no effect — thinking text was always displayed
- **Wildcard permissions** — Two ways to grant broader permission "to a certain extent"
- **Wildcard-aware session approvals** — "Allow for Session" choices also honor patterns, so approving `git *` once covers every git command for the rest of the session
- **Token consumption optimization for the agentic loop**
- **Provider-native token counting**
- **Accurate token budget** — context truncation/condensing and the status bar now account for the system prompt + tool schemas that ride along with every request…

### Changed

- **Reorganized Configuration UI**
- **Advanced Configuration is now a real category** — The Advanced toggle (in the sidebar) gates a dedicated **Advanced** category that bundles the per-mode model selection…

## [0.5.8] - 2026-08-15

### Improvements

- **Skill Catalog UI overhaul** — Redesigned with pill-style category filters, search with icon and clear button, accent stripes on cards…
- **Activity indicator in chat** — Shows a spinner + text banner while executing skills ("Executing skill: Code Review…") or generating tasks ("Generating tasks…")…
- **Instant chat refresh** — Session switches and history restores now jump straight to the latest message instead of scrolling from top to bottom
- **Skill persistence** — Imported skills now survive VS Code restarts — full skill data is stored in globalState, not just IDs
- **Fixed "Execute in Chat"** — Previously sent the skill prompt to the extension but never injected it into the chat…

### Features

- **Skill import from local files** — Import skills from .json files, SKILL.md files (YAML frontmatter + markdown body), or .tar.gz/.tgz/.zip archives containing skill packages
- **Expanded builtin skills** — 4 new builtin skills — Deployment Checklist, Database Schema Review, Accessibility Audit (now 10 total across 10 categories)
- **Local skill import button** — "+" Import button in the Skill Catalog toolbar opens a file picker supporting all skill formats
- **Send Selection to Chat** — Right-click any selected text in the editor → "ADO Code: Send Selection to Chat" inserts it as a fenced code block in the chat draft…
- **Send File to Chat** — Right-click a file in the Explorer → "ADO Code: Send File to Chat" attaches it as a chip above the input bar with full content ready to send
- **Delete All Sessions** — New `/clear-sessions` slash command + "🗑️ Delete All Sessions" button in the session history dropdown and kebab menu…
- **Confirmation cards for destructive operations** — Single session delete and delete-all now show in-chat confirmation cards instead of silently executing
- **Categorized `/help`** — The help output is now grouped into Work Items, Chat, AI, and Other sections with a tip about autocomplete

### Fixed

- **Configuration settings not persisting** — Advanced Configuration toggle, consent auto-approve settings, agent auto-review, chat show-thinking, per-mode model config…
- **Missing VS Code settings declarations** — Added `adoCode.consent.harmlessAutoApprove`, adoCode.consent.harmlessAutoApproveSeconds…

## [0.5.7] - 2026-08-09

### Features

- **Task draft editor**
- **YOLO mode** — New fully-autonomous mode that auto-approves every tool including shell commands — no consent prompts, no allowlist
- **Consent auto-approve timer** — Harmless (read-only) terminal commands (git status/diff/log, npm test, ls, cat, etc.) show a countdown timer on the consent card…
- **Show AI thinking** — Models that return thinking/reasoning tokens (o1/o3 reasoning_content, Claude extended thinking) now display their internal reasoning in…
- **Improved context size detection** — Content-aware token counting (code ~3.5 chars/token, prose ~4.5) replaces naive char/4 estimation…
- **Dynamic context window from API** — Context window size is now auto-detected from the `/models` endpoint — Ollama `meta.n_ctx`, OpenRouter `context_length`, and other providers
- **Context management** — Priority-based conversation truncation replaces naive 20-turn cutoff; real token counter replaces rough char/4 estimation…
- **Mode-aware system prompt** — Dynamic prompt generation includes mode-specific role, available tools, tool guidelines, environment context, and memory injection
- **Tool budget configurable** — Max tool calls per act-mode turn now adjustable in the Configuration page (recommended: 15-30) with min/max constraints
- **MCP server management** — Right-click MCP servers in the Status Panel to disconnect, reconnect, or view details
- **Mode quick-cycle** — Right-click the Mode item in the Status Panel to cycle through inline/plan/act
- **Worktree batch cleanup** — Remove All Completed action on the Worktrees root node
- **Agent run history**
- **Agent details panel** — Right-click agent in Status Panel to view name, binary, version, supported modes, and CLI arguments
- **Memory search** — QuickPick fuzzy search across all user and workspace memory entries
- **Memory import/export** — Export memories to JSON; import with merge or replace option
- **Keyboard shortcuts** — Ctrl+Shift+M cycle mode, Ctrl+Shift+/ search memories, Ctrl+Alt+R refresh status
- **Worktree diff viewer** — Show Changes opens VS Code diff editor for worktree files
- **Agent auto-review** — Git diff automatically reviewed by LLM on agent completion with merge recommendation
- **Work item filtering** — Filter Work Items tree by state, type, or text search with smart parent visibility
- **Changelog on update** — After a version change, a one-time notification offers to show the new version's changelog in a styled webview panel
- **Generate tasks from user story** — New `create_work_item` LLM tool creates ADO work items; `/generate-tasks` slash command and context menu action trigger the AI to analyze…
- **Agent progress in chat** — Agent delegation now shows start/completion messages in the chat thread alongside the streaming output panel
- **Merge-flow guardrails round 2** — Committing a FAILED agent run is refused unless the assistant explicitly passes `allowFailed` (after reviewing)…
- **Child task delegation** — When delegating a work item to an agent (via `delegate_to_agent` tool or `/delegate` slash command)…
- **Clean Up After Merge** — New context-menu action on the Worktrees view and auto-offer after a merged PR — removes the run's worktree and deletes its branch…
- **Capability overrides**
- **Live model capabilities** — Detection is now three layers — user override > live gateway data > name heuristic
- Removed redundant "Select Work Item" context menu entry (was duplicated across two menu groups)
- **Protected PR targets** — `adoCode.git.protectedBranches` (default `["main", "master"]`) — `create_pull_request` refuses to open a PR against a protected base…

### Bug Fixes

- **Choice-card answers went stale** — Clicking an option on an AI-posed question posted `sendMessage`, which the host silently dropped…
- **"spawn git ENOENT" on legacy worktrees** — Commit & Push / Clean Up After Merge failed on worktrees created by older versions (`run-run-…` directories)…
- **Pre-commit hook git env var pollution**

## [0.5.6] - 2026-08-06

### Features

- **Dedicated Worktrees view** — New sidebar tree showing every agent worktree with per-worktree details — run status (color-coded), agent, work item, dirty/clean files…
- **Reopen agent output** — Closed summary panels are no longer lost — finished runs get a "↗ Reopen" button and a "Reopen output" link in the chat panel…
- **Memory-driven agent hooks** — Workspace memory keys `agent.before` and `agent.after` hold shell commands that run around every agent invocation…
- **Model capability checking** — The extension infers the active model's capabilities (`vision`, `tool calling`) from its id
- **Model list retrieval in Configuration**
- **`.ado-code` auto-ignore** — The workspace data directory (memory, checkpoints, agent runs) is now offered to be added to `.gitignore` and `.dockerignore` when missing…
- **AI merge flow** — The assistant can now execute the whole merge flow for a finished agent run itself via three new tools…
- **Worktree merge guardrails** — `delegate()` refuses a second concurrent run on the same work item (both would share a branch) and warns when an existing branch is behind…
- **Working indicator** — A status-bar spinner (`$(sync~spin) Working…`) shows while any LLM turn or agent run is in flight — host-side…
- **Background processing survives view changes** — Closing/hiding the chat panel no longer force-denies pending consent mid-turn — the LLM loop keeps running host-side…
- **AI choice detection (LLM-assisted)**
- **Sessions auto-create** — The first chat message now creates a session (named from the message) — no more "No sessions yet" for users who never clicked New Session…
- **Full Configuration page coverage** — Every contributed setting now round-trips through the page — including a structured **Organizations** editor (name/URL/project)…

### Improvements

- **Branch names use the ADO subject**
- **Tree view title bars cleaned up**
- **Worktree directories named after the run** — Directories under `.ado-code/worktrees/` are now exactly the run id (no `run-run-…` double prefix)…
- **Consent deny-once per command** — After one consent denial in a turn, only the SAME tool (or exact terminal command) is auto-denied for the rest of the turn…
- **"Allow for Session" for every tool** — All mutating tools now offer it on the consent card (was terminal-only); approvals skip the prompt and are cleared when the chat is cleared…

### Bug Fixes

- **Dismissed agent runs no longer reappear** — Dismissing a finished run is now persisted host-side, so panel remounts, re-focus, and extension reloads keep it dismissed
- **Duplicate agent summary panels** — Reopening a summary while its panel is still open revealed a second panel — it now reveals and refreshes the existing one
- **Worktree branch labels were commit hashes** — `git worktree list --porcelain` puts the branch on a `branch` line — the parser read the bare `HEAD` hash…
- **"No sessions yet" despite chatting** — The first message now auto-creates a session — previously conversations were never persisted (and the history list stayed empty) until…
- **Configuration page could wipe MCP servers** — `mcp.servers` was missing from the settings payload, so the page loaded it empty and Save overwrote real server configs with []…
- **Derived values written to settings** — The model-capabilities payload was being saved back as a junk `adoCode.modelCapabilities` setting — derived values are excluded from saves

## [0.5.5] - 2026-08-06

### Features

- **Git worktree isolation for concurrent agents** — Each agent run now gets its own isolated git worktree under `.ado-code/worktrees/`, preventing branch conflicts and file corruption when…
- **Multi-agent output panels** — Multiple agent runs now display as separate collapsible panels in the chat, each with independent streaming output and a close button…
- **Agent summary in formatted webview panel** — Agent completion summaries now open in a styled HTML panel (like WorkItemDetailPanel) instead of a raw markdown preview, with metadata…
- **Status Panel context menus** — Right-click actions on Status Panel items
- **Work item selection highlighting** — Selected work items now show a green check icon with "◀ active" badge in the tree view
- **Deselect Work Item** — New command to release the active work item selection (title bar button + context menu)
- **AI choice prompt detection** — When the AI asks the user to choose between options, the response is parsed and displayed as an inline confirmation card with clickable…
- **Reassign Work Item** — Fixed missing context menu entry for reassigning work items to other team members

### Improvements

- **Universal ADO API fallback** — All ADO REST API calls now try the GA version (7.1) first and automatically retry with preview (7.1-preview.4) if the org hasn't rolled out…
- **Status Panel live updates** — Memory changes now trigger debounced tree refreshes; configuration changes are categorized to avoid unnecessary agent re-detection
- **Worktree listing in Status Panel** — Active agent worktrees are displayed in the Status Panel with branch names and run IDs

### Bug Fixes

- **Reassign Work Item 400 error** — Fixed API version mismatch — PATCH endpoint now uses correct preview version with automatic fallback
- **Single agent output overwrite** — Fixed issue where only one agent's output was visible when multiple agents ran concurrently
- **Agent summary cluttering chat** — Agent summaries no longer append to chat panel output — they open in a dedicated editor panel

## [0.5.4] - 2026-08-05

### Bug Fixes

- **Slash commands no longer leave chat stuck at "Thinking"**
- **Task detail panel persists across panel collapse/reopen**
- **Task detail panel no longer blocks chat input** — Detail panel is now constrained to 40vh max with internal scrolling, so the chat input is always accessible
- **Removed dead AgentBar dropdown** — The agent selection dropdown in the chat was never wired to anything — agent delegation happens via context menu or `/delegate` command
- **Secondary side bar support** — Fixed container ID conflict and registered views so all panels (Chat, Work Items, Status) can be moved to the secondary side bar via…
- **STATUS tree shows agents after load** — Agent list in the Status tree view now appears correctly — the tree refreshes after async agent detection completes
- **Pi agent now receives project context** — Agent delegation injects AGENTS.md content into the prompt, so Pi (which doesn't auto-read project files) understands the codebase structure
- **AGENTS.md generation prompt** — When opening a workspace without AGENTS.md, users are prompted to auto-generate it with detected build commands, project structure…
- **Git init prompt** — Non-git workspaces are detected on load and users are offered to run `git init` with confirmation
- **Empty workspace project scaffolding** — Empty directories trigger a setup wizard — choose project type (Node.js TS/JS, Python, PHP/Laravel, .NET C#), enter name…
- **Workspace-to-ADO project binding** — `.ado-code/config.json` ties the workspace to a specific ADO project/org

### Improvements

- **"Start Task" confirmation and detail panel** — Clicking the rocket icon on a work item now shows an in-chat confirmation card, changes ADO status to "Active", creates a feature branch…
- **In-chat confirmation cards**
- **MCP Servers in Configuration page**
- **Hierarchical work item trees** — My Work Items and Unassigned Work Items now show parent-child hierarchy (Epic → Feature → User Story → Task) matching the ADO structure…
- **Full detail view in editor** — Right-click any work item → "Show Full Details" opens a formatted detail panel in the main editor area with metadata, description…
- **Slash command descriptions now include parameter hints**
- **Status panel only shows installed agents** — Non-installed agents are hidden from the Status tree view — no more "not found" clutter
- **AGENTS.md check on new sessions** — Opening a workspace without AGENTS.md prompts the user to generate it with detected project structure

## [0.5.2] - 2026-08-04

### Improvements

- **Tag/chip input for array settings** — Configuration page array fields (Terminal allowlist, Enabled agents) now use a visual tag/chip interface…

### Bug Fixes

- **Secondary Side Bar support** — Added `secondaryBar` views container registration so ADO Code views can be moved to the Secondary Side Bar via right-click context menu

## [0.5.1] - 2026-08-04

### Features

- **Terminal command permission prompts**: Non-allowlisted terminal commands now show a 4-option permission dialog instead of a hard block
  - **Allow Once** — execute this command one time
  - **Allow for Session** — execute and auto-approve this exact command for the rest of the session
  - **Allow Permanently** — execute and add the command to the permanent allow list (`adoCode.act.terminalAllowlist`)
  - **Deny**
  - Works in both `act` and `inline` modes
  - Session approvals reset when chat is cleared or a new session starts

## [0.5.0] - 2026-08-04

### Features

- **Vision / Image Support**: Paste images directly into the chat — the AI assistant can now see and discuss screenshots, diagrams, error messages, and design references
  - Clipboard paste (Ctrl+V) captures images as base64 data URLs
  - Images are sent as native content blocks to Anthropic and OpenAI APIs
  - Anthropic: image blocks passed through to the Messages API natively
  - OpenAI: converted to `image_url` format for Chat Completions API
  - Session persistence stores text summaries when images are present

## [0.4.3] - 2026-08-04

### Bug Fixes

- **Blank webview fix**: Consolidated `acquireVsCodeApi()` into a single shared module (`src/webview-ui/src/vscode.ts`) — multiple calls crashed React before mount
- Session initialization wrapped in try-catch so migration errors never break the webview

## [0.4.2] - 2026-08-04

### Session History

- **Per-project sessions**: Chat sessions are now stored per workspace + ADO project, with the ability to switch between older sessions
- **Session dropdown**: New 🕐 session history dropdown in the chat header — click to switch, double-click to rename, × to delete
- **New Session button**: Create a fresh session from the dropdown
- **Auto-naming**: Sessions are automatically named from the first user message
- **Legacy migration**: Existing single-conversation history is auto-migrated to the session format

### In-webview Configuration Page

- **Full settings page**: New Configuration page accessible from the kebab menu (⋯ → Configuration) — shows all 9 setting categories …
- **Live editing**: Toggle booleans, select enums, edit strings — all changes apply to VS Code settings on save
- **Replaces VS Code settings**: "Configuration..." now opens the in-webview page instead of VS Code settings UI

### Slash Command Parameters

- Slash command autocomplete dropdown now shows usage/parameters for commands that accept them (e.g. `/status <state>`, `/mode [mode]`, `/assign <person>`)

### Refresh to Kebab Menu

- Moved "Refresh Work Items" button from the chat header into the kebab menu (⋯) to reduce header clutter
- ProjectSwitcher's own refresh button unchanged (refreshes the project list, not work items)

### New Settings

- `adoCode.sessions.maxPerProject`: Maximum number of sessions to keep per project (default: 20, auto-pruned)

### Bug Fixes

- Fixed `persistConversation` test — updated to match new session-based persistence format

## [0.4.1] - 2026-08-04

### Feature Visibility Overhaul

- **Output Channel**: New "ADO Code" output channel for structured logging across all subsystems (MCP, memory, checkpoints, context, agents)
- **Status Panel**: New sidebar tree view showing mode, memory counts, MCP servers, and agent status at a glance
- **Memory Browser**: Commands to view, edit, and clear user/workspace memory from the command palette (Show Memory, Edit Memory Entry, Clear All Memory, Show Workspace Memory)
- **Token Usage Indicator**: Status bar item showing approximate token usage during conversations
- **Stop Button**: Red stop button appears during LLM streaming to cancel generation mid-response
- **Set Mode Command**: QuickPick to switch between Inline/Plan/Act modes from command palette
- **Checkpoint Browser**: List and restore checkpoints from command palette (List Checkpoints)

### MCP Integration Fix

- MCP servers now connect on extension activation (was silently broken — `connectAll()` was never called)

### Bug Fixes

- Fixed slash command autocomplete: arrow-key navigation now correctly selects the highlighted command (was a stale closure bug in `handleKeyDown` dependency array)

### Cleanup

- Removed unused extended modes (code/architect/ask/debug) — only inline/plan/act are wired

## [0.4.0] - 2026-08-04

### Agent Reference Files

- AGENTS.md: universal agent reference for coding assistants (Claude Code, Codex, Cursor, etc.)
- Cross-platform structure analysis script (Node.js, runs on Windows/Linux/macOS)
- Pre-commit quality gate script (compile + test)
- 6 playbooks for common tasks (add tool, adapter, message, MCP, memory guides)

### User Memory System

- Persistent per-user preferences stored in VS Code globalState
- Categories: preference, instruction, correction, context
- set_memory tool for AI to learn from conversations
- Auto-injected into LLM system prompt

### Workspace Memory System

- Per-project conventions stored in .ado-code/memory/*.md
- Files: conventions, architecture, gotchas, custom
- read/write/list_workspace_memory tools for LLM
- Git-committable for team sharing

### Slash Commands

- 12 commands: /status, /comment, /pick, /assign, /clear, /mode, /undo, /help, /delegate, /resume, /remember, /forget
- Autocomplete dropdown when typing /
- Keyboard navigation (arrows + enter)

### UI Improvements

- Direct mode selection: click Chat/Plan/Act directly (no cycling)
- Refresh icon in chat header for quick work item refresh
- Hover effects on mode toggle options

### Quality Gates

- husky + lint-staged pre-commit hooks
- Auto-run compile + test before every commit

## [0.3.0] - 2026-08-04

### Checkpoint System

- File-level checkpoint service for saving/restoring workspace files before AI edits
- Auto-save checkpoint before mutating tool calls
- restore_checkpoint tool for the LLM to undo file changes

### MCP Integration

- MCP client for connecting to external tool servers via JSON-RPC over stdio
- McpManager for managing multiple server connections
- Tools exposed as mcp__<server>__<tool> in the agentic loop

### ADO API Version Update

- Updated all Azure DevOps REST API calls to version 7.1 GA
- Comments API updated from 6.0 to 7.1-preview.4

## [0.2.0] - 2026-08-04

### Phase 1: Core Architecture

- BaseTool abstract class with typed parameters, execution lifecycle, and error handling
- BaseProvider interface for LLM provider abstraction
- ToolRegistry for dynamic tool registration and discovery
- ContextProxy for workspace-safe context passing

### Phase 2: Tool Implementations

- ReadTool, SearchTool, EditTool, ExecuteTool, ListTool

### Phase 2: Provider Abstraction

- OpenAI v2 provider with streaming support
- Anthropic v2 provider with streaming support

### Phase 2: Modes System

- Code mode: streaming with inline tool calls
- Architect mode: read-only tools, produces implementation plans
- Ask mode: conversational, no tools
- Debug mode: diagnostic-focused with verbose output

### Phase 2: Context Management

- Token counter, context manager, condenser

### Phase 2: UI Components

- Button, Tooltip, Dialog, Toggle, Badge, Card component library
- Enhanced MessageList with markdown rendering and tool call cards
- Enhanced InputBar with @file mention, image paste, and message history

### Security

- Workspace boundary validation on all file tools
- Platform-safe process kill for WSL/Windows environments

## [0.1.3] - 2026-07-15

### Added

- Agent delegation with Claude, Codex, OpenCode, Hermes, and other agents
- Task detail review and clarification workflow
- Consent card for inline-mode mutating tools
- Project switcher in chat header
- CHANGELOG auto-update on task completion
