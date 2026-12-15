# Code Mode — Review and Decision (lazy tool schemas + `query_workspace`)

> **Status: REVIEW COMPLETE — FULL CODE MODE REJECTED, TWO PARTS OF IT SHIPPED.**
> Deferred (lazy) tool schema loading is live behind `adoCode.tools.lazySchemas` (default on):
> **−3,034 tokens on every model round-trip (−52.1 %)**. `query_workspace` — a read-only
> workspace query *script* tool — ships as a regular tool, opt-out via
> `adoCode.tools.queryWorkspace`. The sandboxed "everything is code"
> architecture is **not** adopted; the triggers that would reopen that decision are in §7.
> All numbers in §3 come from `node scripts/measure-tool-schemas.js`, which reads the real
> schema catalogue and the loop's own turn-outcome counters — no estimates.

---

## 1. What "code mode" is

The reference design (Cloudflare's Agents *Code Mode*) replaces a large tool catalogue with
**two** tools:

| Tool | Purpose |
| --- | --- |
| `search` | Query the generated TypeScript types / docs of the target API |
| `execute` | Run a TypeScript program the model wrote inside a sandbox; the program imports the SDK bindings and `return`s a value |

Four claimed wins:

1. **One round-trip for N operations** — loops, filters and conditionals run in code, not in N chat turns.
2. **Tool schemas leave the context** — 2 schemas instead of hundreds, paid on every request.
3. **Intermediate results never enter the context** — only what the program `return`s does.
4. **Types as documentation** — the model discovers the API surface instead of pre-loading it.

And three prerequisites that matter as much as the wins:

- an **enforced** sandbox (isolates, not `node:vm`),
- a **typed, executable** API surface,
- a **permission layer at the binding boundary** — because per-call consent on individual
  tool calls no longer exists once the model writes arbitrary code.

Code mode solves *API-surface scaling*: hundreds of endpoints that are unknown at author time.

---

## 2. ADO Code's actual shape

| Fact | Evidence |
| --- | --- |
| 33 tools before this change (34 with `query_workspace`), all JSON-schema, all advertised per request | `createToolSchemas()` in `src/llm/tools.ts` |
| Round-trip cost is already mitigated **declaratively**: batched params (`get_work_item ids[]`, `read_file paths[]`, `edit_file edits[]`, `run_terminal_command commands[]`), parallel batch execution, and `explore_codebase` — a read-only search subagent that exists to collapse many reads into one call | `canAutoExecute`, `explore_codebase` |
| Safety is **per-call and argument-inspecting**: mode gating (`READ_ONLY_TOOLS` / `MUTATING_TOOLS` / `TODO_TOOLS`), consent prompts, terminal allowlist + argv tokenising, denied-key memory, `capToolResult`, run budget, `reflection.ts`, `reviewGate.ts` (git-diff based) | `src/llm/tools.ts`, `src/llm/agentic.ts` |
| No sandbox primitive existed in the tree | zero `vm` / isolate / Worker usage before this change |
| The static system prompt is capped at 7,200 chars and guarded by a test | `src/test/suite/llm/prompts.test.ts` ("System prompt size budget") |
| The prompt's tool list was itself a cost: 1,216 chars for 30 tools, most labels restating the name (`read_file — Read file`); now 766 chars — `isRedundantLabel()` drops a label whose words are all in the name | `buildToolsSection()` in `src/llm/prompts/system.ts` |

ADO Code has 34 tools across a handful of domains, known at author time. The problem code
mode solves is not the problem ADO Code has — **except** for one of the four wins, which turns
out to be large here: the schema payload (§3).

---

## 3. Baseline measurement

Reproduce with `npm run compile && node scripts/measure-tool-schemas.js` (add `--json` for
machine-readable output). Token counts use the same ~3.5–4 chars/token heuristic as
`src/llm/context/tokenCounter.ts`, so they match what the context manager budgets.

### 3.1 Tool-schema budget (per request, before any change)

| Metric | Value |
| --- | --- |
| Tools advertised per request | 33 (34 after `query_workspace`) |
| Schema payload | 19,032 chars (20,374 after) |
| **Schema tokens per request** | **5,438** (5,822 after) |
| Static system prompt tokens | 1,957 |
| **Schema : static prompt** | **2.78×** (2.97× after) |

The tool schemas — the thing that is *not* deduplicated, *not* cached by ADO Code, and re-sent
whole on every iteration — are **nearly three times the size of the entire static system
prompt**, which is itself defended by a size-budget test. The biggest single schemas are
`build_documentation` (505), `update_todo_list` (439), `search_files` (265), `add_service`
(260), `edit_file` (241), `set_goal` (228), `set_memory` (212).

### 3.2 Round-trips (from `.ado-code/metrics/turn-outcomes.json`)

The loop's own persistent counters — 186 recorded turns:

| Metric | Value |
| --- | --- |
| Turns recorded | 186 (141 completed, 24 iteration limit, 20 error, 1 aborted) |
| Total model round-trips | 7,960 |
| Total tool calls | 9,783 |
| **Round-trips per turn** | **mean 42.8 · median 30 · p75 · p90 100 · max 151** |
| Tool calls per turn | 52.6 |
| Tool calls per round-trip | 1.23 |

The assumption that killed the "round trips are cheap here" argument: a mean turn is **~43
model requests**, each re-sending the whole schema payload.

### 3.3 What that costs

| | Tokens of tool schema per turn |
| --- | --- |
| mean turn (42.8 rt) | **249,157** |
| median turn (30 rt) | 163,140 |
| p90 turn (100 rt) | 543,800 |

**Caveat, stated plainly:** this is token volume, not invoice. The schema block is a stable
prefix, so providers that do prompt caching bill most of it at a discount, and a few
OpenAI-compatible endpoints cache it too. What survives caching is real all the same —
context-window pressure (the schema competes with the actual conversation — see
[docs/ai-engineering/06-context-and-memory-engineering.md](ai-engineering/06-context-and-memory-engineering.md))
and time-to-first-token
on long prefixes. The saving below should be read as *context*, not as a promised 52 % bill cut.

---

## 4. Verdict: full code mode is not worth it here

**What it would not buy**

- **Mutations are the wrong place.** The guarantees ADO Code sells — nothing mutates without
  consent, path confinement, terminal allowlisting, the turn diff reviewed before a clean
  finish — are built on *inspecting the arguments of a tool call*. Model-written code calling
  bindings directly either runs unaudited (destroying the guarantee) or forces gating to be
  re-implemented inside every binding: a new trust boundary inside a VS Code extension host,
  where no security boundary is available in-process. `node:vm` is not a sandbox; a real one
  means a fenced child process with a timeout — heavier on Windows, and against the
  zero-runtime-dependency rule in `AGENTS.md`.
- **Observability would be rebuilt from scratch.** Per-call approval cards, the remote tool
  activity feed, `FILE_MUTATING_TOOLS` in the turn summary — all of it assumes per-call events.
- **Worse failure mode for weaker models.** ADO Code deliberately supports arbitrary
  OpenAI-compatible endpoints, i.e. exactly the model population least able to write correct
  TypeScript in one shot. A broken script costs a round-trip and burns tokens; a bad JSON
  argument costs one validation error the harness corrects.

**What it would buy** — the exploration fan-out ("grep, read, aggregate, return the summary").
That is also the *only* part that can be reproduced without touching the consent model,
because a read-only tool cannot break a mutation guarantee.

So: take the cheap 70 % (§5, §6), skip the sandbox architecture.

---

## 5. Shipped: deferred (lazy) tool schemas

`src/llm/tools/schemaGate.ts`, wired into `filteredTools()` in `src/llm/tools.ts`.

**Design.** Tool schemas are grouped into 11 **domains**. The **core** domains (`files`,
`todo` — including `search_files`, `explore_codebase` and `query_workspace`) are advertised in
full; every other domain is advertised **by name only**: the system prompt still lists each
tool (that is the discovery channel), but its parameter schema is not sent. `load_tool_schemas`
promotes a tool name or a whole domain into the advertised set for the rest of the session.

**Measured effect**

| | Tools in full | Schema tokens / request | vs static prompt |
| --- | --- | --- | --- |
| Before (baseline) | 33 | 5,438 | 2.78× |
| After `query_workspace` added | 34 | 5,822 | 2.97× |
| **With lazy schemas** | **14** | **2,788** | **1.42×** |

**−3,034 tokens per request (−52.1 %)**; withheld: 21 tools / 3,290 tokens across
`ado(5) agents(1) git(4) terminal(1) checkpoint(1) memory(5) skills(1) docs(2) services(1)`.
Per turn, at the measured round-trip counts: **mean 249,157 → 119,314 (−129,842); median
163,140 → 83,640 (−91,020)**.

**Design decisions worth keeping**

- **The gate never changes what may RUN.** `gateTool()` is untouched: promotion makes a tool
  *visible*, never *permitted*. Tested — promoting `ado` in plan mode still gets
  `tool is not read-only and not allowed in plan mode`.
- **An unknown tool is never hidden.** A tool missing from the domain table (a future tool, an
  MCP-added one) is advertised by default, so a stale table cannot silently remove capability.
- **A narrowed executor (subagent) is exempt.** Its allowlist is advertised exactly, with no
  meta-tool — there is nothing else it could ever load.
- **`load_tool_schemas` was added to `READ_ONLY_TOOLS`** so plan mode keeps it.
- **No system-prompt change.** The protocol lives in the meta-tool's own description, which is
  always advertised — the static prompt stays inside its 7,200-char budget instead of being
  trimmed to make room.
- **`adoCode.tools.lazySchemas`** (default `true`) restores the previous behaviour exactly.
  The setting is read when the executor is built, i.e. per chat session.

**The trade, explicitly:** the first use of a deferred tool costs **one extra round-trip**
(load, then call). At 3,034 tokens saved per request and a mean of 42.8 requests per turn, that
trade pays for itself if a turn discovers even **one** deferred tool's schema… and a turn that
discovers none keeps the whole saving. `load_tool_schemas` takes a list, so a whole group is
one round-trip.

---

## 6. Shipped: `query_workspace` (read-only script tool)

`src/llm/queryWorkspace.ts` + the `query_workspace` tool schema in `src/llm/tools.ts`.

The model writes **one** JavaScript program over a three-function read-only API and gets back
only the value it returns:

```js
const { hits } = await grep({ regex: 'TODO', file_pattern: 'src/**/*.ts' });
const byFile = {};
for (const h of hits) { (byFile[h.path] ??= []).push(h.line); }
return Object.entries(byFile).map(([p, l]) => `${p}: ${l.length} hit(s)`);
```

API: `grep({ regex, flags?, path?, file_pattern?, limit? })`, `readFile({ path, startLine?, endLine? })`,
`listFiles({ path?, pattern?, limit? })`, plus `log(...)`. Top-level `await` is allowed; the
program ends with `return <JSON value>`.

**The safety model — the point of the design**

| Layer | What it does |
| --- | --- |
| Sandbox (`node:vm` in a **child process**) | globals are exactly `grep`, `readFile`, `listFiles`, `log` — no `require`, no `process`, no `fs` (asserted by test) |
| **Parent-enforced confinement** | the three functions are **not implemented in the sandbox at all**: they are RPC calls the parent resolves with `confineToWorkspace()`, which refuses anything outside the workspace root and only ever reads |
| Runtime permission model | the child is spawned with `--permission` (Node ≥ 22; `--experimental-permission` on 20), so even a `node:vm` escape finds no filesystem write, no `child_process`, no worker |
| Timeouts | per-call sync timeout plus a hard wall-clock kill of the child (`timeout_ms`, default 15 s) |
| Budgets | 300 RPC calls, 4,000 files / 32 MB scanned per query, 200 KB per read, **8,000-char result cap** |
| Classification | in `READ_ONLY_TOOLS`: auto-runs in act/yolo, allowed in plan mode, no consent prompt |

**Why this keeps the consent model intact:** it cannot mutate anything, so there is no state
to consent to. Every mutation path in ADO Code is still an individually-inspected tool call.
The honest residual risk — a `node:vm` escape is trivially possible — is contained by putting
the filesystem in the *parent*, behind an RPC that is read-only and confined, and by the
permission model; `node:vm` is defence in depth here, not the boundary.

**Scope (deliberately small):** three read primitives, JSON-only return values, no
streaming, no async callbacks. Not advertised outside the core `files` domain; the schema
description teaches the API inline instead of adding a prompt section.

---

## 7. What would reopen the decision

Revisit **full** code mode when either of these becomes true:

1. **Schema tokens pass ~10,000 per request** (the 34-tool catalogue is at 5,822 with
   `query_workspace`; adding MCP/dynamic tools is what would push it) — at that point
   `search` + `execute` over a typed binding is genuinely the better architecture.
2. **ADO Code grows a generic connector surface** (arbitrary OpenAPI/REST targets chosen by
   the user at runtime) where the API is not known at author time.

Two numbers to keep an eye on, both already instrumented
(`.ado-code/metrics/turn-outcomes.json`, `ChatViewProvider.contextOverhead()`):

- **mean round-trips per turn** — today 42.8; the schema saving scales with it linearly.
- **overhead tokens per request** (system + tools) — reported in the diagnostics line at
  `src/webview/ChatViewProvider.ts`.

---

## 8. Files in this change

| File | What |
| --- | --- |
| `src/llm/tools/schemaGate.ts` | domain table, `SchemaGate` (session activation), the `load_tool_schemas` schema |
| `src/llm/tools.ts` | `createToolSchemas()` (catalogue split out of the executor), gate wiring in `filteredTools()`, the two new switch cases, `query_workspace` schema |
| `src/llm/queryWorkspace.ts` | the child-process sandbox, the confined read RPC, timeouts and budgets |
| `src/config/settings.ts`, `package.json` | `adoCode.tools.lazySchemas` (default `true`) |
| `scripts/measure-tool-schemas.js` | the measurement reproduced in §3 and §5 |
| `src/test/suite/llm/lazySchemas.test.ts` | gate unit tests + executor contract (promotion, plan gating, narrowed executors, off-switch) |
| `src/test/suite/llm/queryWorkspace.test.ts` | confinement, sandbox reachability, timeout, caps, error surfacing |
