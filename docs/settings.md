# Settings reference

Every `adoCode.*` setting with its default, scope and purpose.

The **Configuration page** (Command Palette → `ADO Code: Configuration…`, or the gear
in the ADO Code sidebar) is the friendlier front end: it groups the same settings
into sidebar categories, each with a setting-count badge. `settings.json` remains
the source of truth — the page writes to it through `persistSetting()`, which is
also the only writer that knows a credential belongs in SecretStorage (see
[Security](#security) below).

## Configuration page categories


Configure in VS Code settings under `adoCode.*`. The **Configuration page** organizes these into sidebar categories, each with a setting-count badge:

- **Connection** — Azure DevOps + LLM Provider
- **AI & Modes** — Mode, Act Mode, Chat, Sessions
- **Permissions** — Consent
- **Workflow** — Git, Changelog, Work Items, Workspace
- **Integrations** — Agents + MCP Servers
- **Advanced** — gated by the Advanced Configuration toggle; holds per-mode model selection, capability overrides, choice detection model, and native token counting (toggling it on jumps straight there)

The **Advanced Configuration** toggle in the sidebar enables the Advanced category for per-mode model selection and reasoning effort tuning.

| Setting | Description |
|---------|-------------|
| `adoCode.organizations` | The **only** list of ADO organizations the extension uses: array of `{ id, name, url, project, pat? }`. `id` is the stable key (derived once from the url’s host + path, else the lowercased `name`, and written back); labels may repeat, ids may not. `url` must be an absolute http(s) URL — a cloud entry without one builds its url from the `id`. `pat` is a keyring secret, never a settings value |
| `adoCode.adoOrganization` | Legacy single-org path: the ADO organization — used **only** while no `organizations` array is configured (the Configuration page hides it otherwise) |
| `adoCode.adoProject` | Active Azure DevOps project name (empty for standalone / no project) — with an array, the project comes from the workspace binding, not from here |
| `adoCode.adoServerUrl` | Optional on-prem ADO Server (TFS) base URL — empty = cloud. Legacy single-org path only: it never applies to an `organizations` entry |
| `adoCode.adoPat` | Personal Access Token (keyring) — pairs only with the legacy path and with cloud entries on `dev.azure.com`; an `organizations` entry with its own url needs a PAT of its own |
| `adoCode.ado.clarificationState` | State set when clarification is requested |
| `adoCode.ado.warnOnSparseTask` | Warn before starting tasks with no description/AC |
| `adoCode.llmProvider` | `openai` (default) or `anthropic` |
| `adoCode.llmApiUrl` | LLM API endpoint |
| `adoCode.llmApiKey` | LLM API key |
| `adoCode.llmModel` | LLM model name (used for all modes in Express mode) |
| `adoCode.llm.choiceDetectionModel` | Optional cheaper model for AI choice-prompt detection (empty = main model, `off` = regex-only) |
| `adoCode.llm.capabilityOverrides` | Per-model capability overrides (array of `{ model, vision?, tools? }`) — beats auto-detection |
| `adoCode.advancedConfig` | Enable Advanced Configuration mode for per-mode model selection (default `false`) |
| `adoCode.llm.modeConfigs` | Per-mode model overrides in Advanced mode: `{ "inline": { "model": "gpt-4o" }, "act": { "model": "o3" } }` |
| `adoCode.llm.modeReasoningEffort` | Per-mode reasoning effort for reasoning models: `{ "inline": "low", "act": "high" }` — values: `low`, `medium`, `high` |
| `adoCode.llm.useNativeTokenCounting` | Use provider-native token counting (Anthropic count_tokens; OpenAI-compatible usage.prompt_tokens) for status-bar accuracy (default `true`) |
| `adoCode.mode` | Tool-use mode: `inline`, `plan`, `act`, or `yolo` |
| `adoCode.act.toolBudget` | Max agentic loop iterations per chat turn (default `100`, recommended `100+` for large repositories; each iteration = one model round-trip that may run several tool calls in parallel) |
| `adoCode.act.terminalAllowlist` | Allowed command prefixes in act mode |
| `adoCode.act.reviewContext` | What the turn-end review of the diff sees: `fresh` (default — the task and the diff only) or `conversation` (replay the whole turn) |
| `adoCode.act.reviewModel` | Model that answers the turn-end review; empty = the model that ran the turn (same endpoint and API key) |
| `adoCode.act.maxRunTokens` | Ceiling on the estimated tokens one chat turn may spend; `0` = no ceiling. A turn that crosses it stops before its next model round-trip and closes with a summary |
| `adoCode.act.maxRunSeconds` | Ceiling on the wall-clock seconds one chat turn may run; `0` = no ceiling |
| `adoCode.consent.harmlessAutoApprove` | Auto-approve harmless (read-only) terminal commands immediately — no consent card, no countdown (default `false`) |
| `adoCode.consent.autoApproveTools` | Tool names or glob patterns (`read_*`, `get_*`, `edit_file`) that skip the consent prompt in inline/act modes (default `[]`) |
| `adoCode.yolo.pushApproval` | Require approval before pushing to the remote repo (`push_worktree` / `git push`) even in YOLO mode (default `true`) |
| `adoCode.chat.showThinking` | Show the model's thinking/reasoning text while it processes (default `true`) |
| `adoCode.chat.showToolCalls` | Show live tool-call cards in the chat while the AI works — the chat's ⋮ menu flips the same setting without opening Configuration (default `true`; off shows only a pulsing "…" indicator) |
| `adoCode.chat.density` | Chat rendering density: `comfortable` (default — everything shown), `compact` (tighter spacing), or `answers-only` (folds activity rows, reasoning, attachments, and chrome behind "Show details") |
| `adoCode.chat.inputWhileBusy` | What happens when you type while the AI is working: `steer` (default — inject into the running turn's next iteration) or `queue` (hold as a numbered pending chip, sent when the turn finishes) |
| `adoCode.chat.suggestDelegation` | Let the assistant suggest delegating suitable (large, self-contained) work to an installed external agent via a compact action card (default `true`) |
| `adoCode.git.requireGitRepo` | Block task pickup outside a git repo |
| `adoCode.git.createBranchOnTaskStart` | Auto-create `feature/ADO-<id>-<slug>` branch |
| `adoCode.git.requireCleanTree` | Warn on branch switch with uncommitted changes |
| `adoCode.git.prOnCompletion` | Offer to push + create a PR via `gh` on task done |
| `adoCode.git.protectedBranches` | Branches `create_pull_request` refuses to target (default `["main", "master"]`) |
| `adoCode.changelog.enabled` | Update CHANGELOG.md on task completion |
| `adoCode.changelog.autoCommit` | Commit CHANGELOG.md automatically |
| `adoCode.changelog.postToAdo` | Post the changelog entry as an ADO comment |
| `adoCode.ignore.dotAdoCode` | Offer to add `.ado-code` to `.gitignore`/`.dockerignore` (default `true`) |
| `adoCode.sessions.maxPerProject` | Max chat sessions kept per workspace + project |
| `adoCode.memory.maxTotalChars` | Total characters of user + workspace memory injected into one prompt (default `4000`); anything beyond the budget is dropped and reported on one pointer line |
| `adoCode.memory.maxEntries` | Max memory entries rendered in the injected digest (default `25`); leftovers become "plus N more entries — call `list_workspace_memory`" |
| `adoCode.memory.maxCharsPerEntry` | Max characters for a single memory entry (default `400`), at injection and on write; `write_workspace_memory` / `set_memory` calls above it are rejected with a clear error |
| `adoCode.agents.enabled` | Which external agents may be delegated to |
| `adoCode.agents.verifyCommand` | Shell command run after an agent finishes |
| `adoCode.agents.autoSelect` | Default agent when none is specified |
| `adoCode.agents.autoReview` | Auto-review agent changes via LLM when a run completes (default `true`) |
| `adoCode.agents.autoCompleteChildren` | After a delegated parent run succeeds, auto-complete its children in ADO: children marked DONE in the agent's Delivery Report transition to their terminal state (Task/Bug → Closed, Story/Feature/Epic → Resolved), and the parent closes when all open children are done (default `false`; off = report + comment only) |
| `adoCode.agents.requireWorkItem` | Require an active ADO work item before delegating — `true` restores the legacy "select a work item first" guard, `false` (default) allows a prompt-only run with no work item and no project selected |
| `adoCode.mcp.servers` | MCP server configurations — array of `{ name, type?, command?, args?, env?, url?, headers?, oauth?, proxy?, noProxy?, ca?, caFile?, rejectUnauthorized?, timeout? }`; `command` for stdio servers, `url` (http/https, or `type: "sse"`) for remote ones | |
| `adoCode.mcp.sampling.enabled` | Let MCP servers ask the configured model to complete a prompt (`sampling`); off by default, one consent prompt per server per session · `false` | |
| `adoCode.skillRegistryUrls` | Extra skill registry URLs to browse in the Skill Catalog (TSV format: `slug<TAB>url<TAB>description`); the built-in UI Skills registry is always included |
| `adoCode.understanding.maxEntries` | Max cached work items kept in `.ado-code/understanding/` (default `300`); beyond the cap the least-recently-used entries are evicted, while `repo.md` and `knowledge.md` are always kept |
| `adoCode.skills.maxInjectedChars` | How much of one SKILL.md may be injected into the prompt (default `4000`); over the cap the skill injects its head plus an outline of the remaining sections and the sub-files it references |

## Organizations and the active binding

`adoCode.organizations` is the only list of organizations the extension will use.
`adoCode.adoOrganization` / `adoCode.adoServerUrl` survive as the legacy single-org
path for a settings file with no array, and nothing else — the Configuration page
hides those two rows as soon as an array exists.

- **Identity.** An entry is keyed by `id`, derived once and written back: the url’s
  host + path (lowercased) when `url` is set, else the trimmed lowercased `name`.
  `name` is a label — it may be edited and may repeat. Duplicate ids are deduped on
  read with one log line; duplicate labels are allowed and both stay reachable.
- **The binding.** One workspace-scoped object, `adoCode.activeOrgBinding =
  { orgId, project }`, so a half-updated organization/project pair is not
  representable. Writing an organization resets the project to the new org’s
  default; a project pick naming a stale org is ignored and logged.
- **A dead binding.** A binding whose `orgId` is no longer in the array is not an
  organization: `getActiveOrg` reports the "bound org is gone" state and resolves no
  url and no PAT, so the tree and chat say the organization this workspace was bound
  to is no longer configured instead of 404ing against a url built from the dead
  label. One log line per activation. A legacy `adoCode.activeOrgName` binding is
  migrated to `activeOrgId` once and the old key cleared.
- **The url.** An entry’s own `url` is used trimmed and must be an absolute http(s)
  URL — anything else is refused at read time with a clear message. An entry without
  one builds the cloud url from the **id**, never from the label, and
  `adoServerUrl` never applies to it.
- **The PAT.** An entry’s own PAT wins (keyring, keyed by id). The global
  `adoCode.adoPat` pairs with the legacy path and with cloud entries on
  `dev.azure.com` only: an entry with its own url and no PAT of its own is a
  configuration error naming the organization, and no request is made.
- **Switching.** `setActiveOrganization` writes the binding and then fires
  `onDidChangeActiveOrg`; that event is the single rebuild point — AdoClient (now
  resolved per access, not a container-build snapshot), the org+project-keyed state
  cache, the cached display name, the active work item, the work-items tree and the
  webview config. It is reachable from the chat-header switcher, the work-items view
  title bar, the Organizations editor’s "Use in this workspace" and the Command
  Palette. A cancelled pick changes nothing and says nothing.
- **Work-item references.** Sessions, agent runs, drafts, tree nodes and the active
  work item carry the org id they came from. A write aimed at a work item of another
  organization is refused, naming the work item and both organizations, with an offer
  to switch back.
- **Project lists.** They are per organization. The Configuration page's row asks for its
  own organization's projects by id (`fetchOrgProjects` → `orgProjectList`) and offers the
  retrieved names on the project field, and the header switcher's list follows the workspace
  binding — switching re-fetches it (`projectsOrgRef` in the webview), so the switcher never
  shows the previous organization's projects. A request that names an organization is
  resolved on its own (its own PAT first, then the global one for a cloud host), so a row
  lists a project without the webview ever holding a credential; a failure says why it is
  empty (no PAT, no url) instead of returning `[]`.
- **Project lists are cached.** ADO answers `_apis/projects` by walking the whole
  organization before replying — seconds, even when the organization holds a single
  project — and the list barely changes, so the call is made once per organization +
  credential and remembered for ten minutes (`src/ado/projectCache.ts`; the key folds in a
  fingerprint of the PAT, since a different token can see a different set of projects).
  Opening the Configuration page starts the call (`prefetchOrgProjects`) instead of the
  click on a row, concurrent requests for the same key share one call, and a failed call is
  never cached. The button re-asks ADO explicitly (`force`), and the row reports where the
  list came from — `projects: cached` or `projects: ADO took 2.4 s` — so a slow ADO reads as
  a slow ADO rather than a stuck UI. Saving the organization list invalidates the cache,
  because a url or PAT edit changes what was cached for it.

## Where credentials live

`adoCode.adoPat` and `adoCode.llmApiKey` are **machine-scoped** and stored in the
VS Code **SecretStorage** keyring, not in `settings.json`. An existing value in
`settings.json` is migrated into the keyring once, at activation, and removed from
the file. Per-organization PATs are keyed by the organization **id**
(`adoCode.orgPat.<id>`), so renaming an organization keeps its PAT and two
organizations never share one; entries stored under the old name key are
re-keyed to the id once at activation.

Because the keyring is machine-scoped, a synced `settings.json` no longer carries
a credential to another machine. Supply the PAT once per machine:

- `ADO Code: Rerun Setup Wizard` — asks for the organization, the PAT and the model, and writes the PAT to the keyring (the Configuration page Connection category does the same)
- `ADO Code: Sign in to enter.ne1.dev` — fills endpoint, key and model from your
  portal key ([docs/enter-portal.md](enter-portal.md))

## Security

- Credentials never reach the webview: the settings payload the chat UI receives
  omits both secret keys, so no secret is echoed back to a panel.
- The setting is declared `scope: machine`, so a workspace `settings.json` cannot
  set (or override) a credential.
- See [SECURITY.md](../SECURITY.md) for the reporting process and the remote-access
  boundary.
