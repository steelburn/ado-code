# 07 — Tool-Use & Model Routing

**Grades: tool-use A− / routing B− ↑**

Two things that are usually conflated under "function calling". ADO Code's tool
surface is product-grade; its provider layer is broad but is not *routing* in any
decision-making sense.

## Tool-use engineering — A−

### Surface

Around 30 tool definitions in `src/llm/tools.ts` with declared parameter types
(`src/llm/tools/types.ts`), grouped so modes can gate them
([02](02-agentic-engineering.md)). The surface covers file read/write/edit,
search, terminal, git/PR lifecycle, ADO work items, memory, skills, docs
templates, delegation and MCP.

### Batched shapes

Almost every tool that can be called repeatedly accepts an array instead of
forcing repeated round-trips:

| Tool | Batch parameter |
| --- | --- |
| `read_file` | `paths` (up to 10) |
| `get_work_item` | `ids` (up to 20) |
| `edit_file` | `edits` (several disjoint edits, applied in order) |
| `run_terminal_command` | `commands` (each still checked for shell operators) |
| `search_files` | `file_pattern` / `path` / `limit` |

This is the highest-value tool-design decision in the project: **the shape of the
tool API determines how many round-trips a task costs**, and round-trips are the
budget ([04](04-loop-engineering.md)). A tool that only accepts one file per call
forces N iterations for one logical step; the array form makes the batch the
model's natural unit. Per-tool limits (10 files, 20 ids) stop one call from
becoming an unbounded fan-out.

`edit_file`'s `edits` array deserves separate credit: it removes a whole class of
model error, because related edits applied in one call cannot interleave with
their own intermediate state. It also removes the most common cause of double
round-trips ("oops, wrong anchor" then "now the other spot").

### Error contract

Tool errors return JSON `{ error: string }` and never throw (`AGENTS.md`). The
model receives a structured, quotable failure it can act on, rather than an
exception that ends the turn. Every tool is therefore *recoverable by
construction* — the loop stays in control rather than unwinding.

### Consent classes, and tool visibility as a user setting

Consent is per tool class ([03](03-harness-engineering.md)), and whether tool
calls are *rendered* in chat is a single persisted setting
(`adoCode.chat.showToolCalls`) with the host echoing state and the webview gating
every tool-card path on one derived prop. That is a small thing done right: the
toggle has one source of truth, so the transcript cannot disagree with itself
### Deferred consent: the draft review queue

A single mutating tool can invert the usual consent shape. `create_work_item`
used to be *inline* consent — stage a Markdown preview, post a confirmation
card, await that one decision — which serialised an entire turn: n drafted
items meant n blocking review steps in generation order, and the host needed a
`SerialQueue` purely to keep the single staging slot sane.

It is now *deferred* consent. `create_work_item` appends a `WorkItemDraft` row
to a queue (`src/shared/draftQueue.ts`) and returns `{ queued: true, draftId }`
immediately. Review happens on a dedicated editor page
(`src/webview/draftQueuePage.ts`), opened from the **Work Items** view title —
not inside the chat transcript, so the queue is reachable with no chat open and
is never lost to a dismissed panel. It also **opens itself** in the two cases
where rows would otherwise stay invisible: on activation, when the restored queue
still holds rows that are not `created`, and the moment a draft is queued
(`hasPendingWorkItemDrafts()` / `onDidDraftWorkItem`, wired in `activate()`).
Automatic opens pass `preserveFocus`, so the tab appears without pulling the
keyboard out of the editor; the command path still focuses it. Rows are accepted
or rejected in any order, singly or in bulk. Five properties make that work:

- **Drafting is side-effect free.** No editor, no await, no ADO call — so
  several calls in one agentic iteration cannot block each other.
- **Execution is serialised; decisions are not.** Every accept goes through one
  internal `SerialQueue`: clicks are order-free, but ADO writes happen one at a
  time, because parallel creates earn a rate-limit storm and a half-finished
  batch.
- **`creating` is a claim.** While a row is mid-write, edits and rejects are
  refused, so a title cannot change under an in-flight create. A reload that
  strands a row in `creating` restores it as `failed` ("check ADO before
  retrying") rather than `pending` — the write may have landed, and inviting a
  retry would duplicate a work item.
- **Decisions are staged, not final.** Accept and reject only *stage* a
  decision: a rejected row stays in the list until the queue is finalized, and
  an accepted row can still be reverted while it is mid-flight. One explicit
  `finalize()` step is the only place rows are dropped, so a stray click in a
  review UI never destroys a draft.

- **The queue outlives the window.** It is stored in `workspaceState` (per
  folder, not per machine) as a versioned envelope `{ v: 2, drafts }`: a blob
  written by a newer build is recognised and left untouched rather than
  downgraded into rows that look plausible, and a version 1 bare array is
  migrated on load. Hydration then persists the *normalised* result — the
  `creating`→`failed` demotion, the `blocked`→`accepted` reset, dropped
  malformed rows — so storage converges instead of every reload re-deriving
  the same demotions from a blob that never changed.

Ancestry is a `ParentRef`: `{ kind: 'ado', id }` for a parent that already
exists, `{ kind: 'draft', id }` for one that is still a row. Today only the
first is reachable — `generate-tasks` and `create_work_item` both attach flat
children to the active work item, whose ADO id is already known, so accept
order stays completely free. The second is the hook for nested drafts (a child
waits on its parent's `createdWorkItemId`) and is deliberately unimplemented
until the tool schema can express local nesting.

The general lesson: when a tool's approval is expensive but its *effects* are
independent, do not make the model wait. Queue the intent and let the user
front-load the decisions.

### Gaps

- **No bounded retry-with-feedback.** A malformed `apply_diff` returns the error
  to the model, which may or may not adapt; there is no harness-level "retry this
  exact call once with the error attached, then give up" policy.
- **No per-tool success metrics.** Which tools fail most often is currently
  unknown — and unmeasurable without the eval harness in
  [08](08-eval-and-observability.md).
- **No dynamic tool loading.** All in-mode tools are described in every turn.
  With 30 tools that is real prompt cost; a retrieval step ("load file tools
  only") would be cheaper for narrow tasks but is not done.

## Model routing — B− ↑

### What exists

Multiple providers behind one client (`src/llm/providers/openai.ts`,
`anthropic.ts`), base-URL normalisation (`baseUrl.ts`) so OpenAI-compatible
gateways and Anthropic-compatible endpoints both work, shared HTTP handling
(`net.ts`), and `modelCapabilities.ts` for per-model facts — including live
context-window discovery.

That is **provider support**: many endpoints, one interface, correct
normalisation. It is genuinely harder than it looks, and the base-URL work is
what lets users point at any gateway.

### What routing means, and what is missing

| Routing capability | Status |
| --- | --- |
| Choose provider per conversation | yes (user setting) |
| Choose model per *role* | **partly** — the turn-end reviewer can be a different model (`adoCode.act.reviewModel`); condensation, summarisation and tool-arg repair still use the main model |
| Cost- or latency-aware selection | no — but per-turn spend is now *measured* (`src/llm/runBudget.ts`), which is the input such a choice would need |
| Mid-run failover on provider error | no — a dead provider fails the turn |
| Automatic downgrade near context limits | no |
| Per-model prompt adaptation | no ([01](01-prompt-engineering.md)) |

The most concrete miss is still **cheap-model offloading**, but it is no longer
entirely unclaimed. `condenser.ts` rewrites conversation history and the
understanding digest is generated by an LLM — both summarisation tasks where a
small fast model is usually indistinguishable and an order of magnitude
cheaper — and the 0.8.13 review gate is the first place the project actually
offloads: `fresh` review mode is a self-contained call holding the task and the
diff, so it can be pointed at `adoCode.act.reviewModel` without the reviewer
losing anything it needs. The mechanism exists and one role uses it; the
summarisation roles were simply not migrated, and still nothing *chooses* a
model — the user types one in.

## Why these two grades

Tool-use is A− because the *interface design* is better than the tooling most
agents ship: batched shapes aligned to the iteration budget, structured errors,
consent classes, MCP bridging, and a single-source-of-truth visibility toggle. It
stops short of A on the absence of feedback loops around failure.

Above the line: routing is B− rather than C+ because it has acquired the two
ingredients it lacked — a place to switch (a role-scoped model setting) and a
cost signal to switch against (per-turn estimated tokens and seconds, charged
by `runBudget.ts`). Below it: the switch is a setting, not a decision. Nothing
in the runtime picks a model by task, downgrades near a limit, or fails over
when a provider dies.
