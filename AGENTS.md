# AGENTS.md — ADO Code

<!-- ado-code:managed -->
## What This Is
AI coding assistant with Azure DevOps integration

## Build & Test
- Tier 1 — every edit: `npm run compile` (seconds, and a handful of lines of output)
- Tier 2 — while iterating (default): `npm run test:changed` (seconds, and only the suites you broke print anything)
- Tier 3 — before commit: `npm test` (minutes, and the whole reporter output is billed to the user)
- Tier 4 — on request only: `npm run test:host` (minutes or more, and the loudest output of all: GUI, browser or host download)
- Default: run the cheapest tier that can fail because of your change; escalate one tier at a time and name the tier you ran.
- Testing is billed to the user in tokens: quote only the failing test and the head of its error, prefer one file or a `--grep <name>` filter over the whole suite, and never paste a full test log.
- A red run already names the failing tests: read that block instead of re-running the suite to see the failure.
- `npm run build:all` — Full build
- `npm run lint` — Linting (host .ts + the .tsx webview sources; report only, exits 0)
- `npm run lint:ratchet` — the lint gate: compares each rule's warning count with `scripts/lint-baseline.json` (split prod / webview / test) and fails when one goes up. A PR that raises a count edits the baseline in the same PR, which makes the increase visible in review.

## Project Structure
- `dist/` — project directory
- `docs/` — supporting docs; known example: docs/enter-portal.md
- `out/` — project directory
- `resources/` — project directory
- `scripts/` — build, version, test, packaging, and publishing scripts
- `src/` — extension source; includes src/llm/prompts/system.ts and a separate src/webview-ui/ referenced by build scripts
- `webview-ui-dist/` — project directory

## Documentation Conventions
- Extend an existing document instead of adding a per-step or per-turn .md file.
- Record progress in the chat or the work item, never in a new markdown file.
- One new doc per change, and only when documentation was requested.
- Reference `.ado-code/understanding/` and this file instead of duplicating them.
- Do not add files under `.ado-code/`; that tree is garbage-collected.

## Repository Understanding
> Digest of the ADO Code repository-understanding cache; refreshed automatically
> as the repository changes and via "ADO Code: Refresh Repository Understanding".
> The managed sections above and this digest are rewritten when ADO Code syncs
> AGENTS.md — everything outside the managed block is preserved.

# Repository Understanding: `ado-code`

### 1. Layout and documentation

Top level shown:

- `src/` — extension source; includes `src/llm/prompts/system.ts` and a separate `src/webview-ui/` referenced by build scripts.
- `docs/` — supporting docs; known example: `docs/enter-portal.md`.
- `scripts/` — build, version, test, packaging, and publishing scripts.
- `resources/`, `.github/` — resources and repository automation.
- Root: `README.md`, `AGENTS.md`, `CHANGELOG.md`, `package.json`, `tsconfig.json`, `eslint.config.mjs`, `.env`, `.vscodeignore`, `.gitignore`, and packaged `.vsix` files.

_…digest cut at 600 characters._
> Full map: `.ado-code/understanding/repo.md` — read the line ranges you need instead of copying it here.
<!-- ado-code:managed-end -->

## Conventions
- TypeScript strict mode, ES modules → CommonJS
- Zero runtime dependencies (devDependencies only)
- No external UI libraries (VS Code CSS variables)
- Workspace-relative paths (path confinement enforced)
- ADO API: api-version=7.1 (GA) or 7.1-preview.4 (comments)
- Tool errors return JSON { error: string }, never throw
- Docs budget: extend an existing document; never a .md per step or per turn
- System prompt: `generateSystemPrompt()` in `src/llm/prompts/system.ts` is the only builder — static sections first, per-turn sections (to-do, skills, user/workspace memory, understanding, custom instructions) last so provider prefix caching hits. A size-budget test caps the static prompt at 7,200 chars; the understanding block is capped per part (repo 4,500 / work item 2,500 / knowledge 1,500, 8,000 total). Never add a second injection point
- Progress lives in the chat and the work item, not in a new markdown file
- Reference .ado-code/understanding/ and AGENTS.md; do not duplicate them
- Keep `docs/` to live references (`remote.md`, `documentation-projects.md`, `playbooks/`); an executed plan ends up in CHANGELOG.md, the code and the work item, never in a plan file
- Do not add ad-hoc files under .ado-code/ (it is garbage-collected) — the one exception is .ado-code/test-scratch, the suites' throwaway root (gitignored, wiped by every Electron run)

## Verification — test tiers
Cheap by default; the Electron host is the exception, not the routine gate.
- every edit: `npm run compile` (~3s, incremental)
- while iterating: `npm run test:changed` — only the suites the diff touches (`--dry-run` lists them, `--grep <name>` narrows further)
  - add `--precise` (`npm run test:precise`) to keep only suites that actually *import* a changed module; the default also matches by directory, which over-selects on purpose (cheap to run, cheap to read)
  - a selection covering half the index or more collapses to the full suite instead of pretending to be targeted
- before commit: `npm test` — all 187 suites headlessly under scripts/vscode-stub.js: 3101 tests, ONE line of output when green, failure block capped at 12k chars. A full run fans out to 4 mocha workers by default (~91s vs 452s sequential; `--jobs N` overrides, `--jobs 1` for sequential). Targeted, `--grep` and `--verbose` runs stay in one process, where extra boots cost more than they save
  - Parallel testing is the default for every project ADO Code generates: the policy table is `src/shared/parallelTesting.ts` (`parallelTestCommand`, `parallelTestPackages`, `parallelServiceFanout`). A family's parallel flag and the package providing it are declared together — change the table, never a template, and never emit the flag without its package
- after adding or removing source modules: `npm run check:coverage-map` — lists the modules under src/ that no suite reaches (`--strict` exits 1 on any orphan). No coverage tool in this repo: reachability is read off the import graph, so the answer stays a few lines instead of a report
- before a PR, or where the real vscode API is the thing under test: `npm run test:host` (minutes, GUI, very noisy). The stub is permissive, so this is the only check that catches a vacuous pass — which is why it stays available, not why it stays routine.
- after packaging, before shipping a .vsix: `npm run smoke:vsix` — payload assertions take ~1s; the default also boots the *extracted artifact* in a real host (~2.5 min) to check it activates, registers the portal commands and ships its webview bundle. `--no-host` for the cheap pass, `--keep` to inspect the temp extraction.
- A red run prints the failing tests only. Read that block; do not re-run the whole suite to "see" a failure.
- Global blast radius (package.json, tsconfig.json, scripts/, src/shared/, src/webview-ui/, src/test/) always escalates `--changed` to the full suite — by design, not a bug

## What NOT to Do
- Do not add runtime dependencies without approval
- Do not use any types where avoidable
- Do not skip approval hook for mutating tools in inline mode
- Do not use preview API versions where GA exists
- Do not commit without `npm run compile` and `npm test` green (see Verification — test tiers)
