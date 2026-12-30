# Contributing to ADO Code

ADO Code is a VS Code extension: Azure DevOps work items in a tree view, an LLM
chat assistant that can act on them, and an optional remote console. It ships
with **zero runtime dependencies** — `dependencies` in `package.json` is empty
and must stay empty; everything in `devDependencies` is build- and test-time.

## Quick start

```sh
git clone https://github.com/steelburn/ado-code.git
cd ado-code
npm install          # devDependencies only, no runtime deps
npm run build:all    # tsc + esbuild host bundle + webview bundle
```

Then open the folder in VS Code and press **F5** for an Extension Development
Host. While working:

| Command | What it does |
| --- | --- |
| `npm run watch` | `tsc -watch` for the extension host |
| `npm run watch:bundle` | esbuild the host bundle on save |
| `npm run watch:webview` | rebuild `src/webview-ui` on save |

`npm run package:vsix` builds the `.vsix` the marketplaces receive, and
`npm run smoke:vsix` installs that `.vsix` into a throwaway VS Code and asserts
the extension activates. CI runs both.

## Tests: four tiers

Cheap by default; the Electron host is the exception, not the routine gate.

| Tier | When | Command | Cost |
| --- | --- | --- | --- |
| 1 | every edit | `npm run compile` | seconds, a handful of lines |
| 2 | while iterating (default) | `npm run test:changed` | seconds; only the suites your diff touches print |
| 3 | before you push | `npm test` | minutes; the whole reporter output is billed to the reader |
| 4 | on request only | `npm run test:host` | a real VS Code download and launch |

`npm run test:precise` narrows tier 2 to suites that actually *import* a changed
module — the default over-selects on purpose, because running a few extra cheap
suites is cheaper than reasoning about which one you broke. `--dry-run` lists
the selection without running it, `--grep <name>` narrows it further. Run the
full suite when you touched something cross-cutting (`src/shared/`, the tool
registry, the message protocol) or when a reviewer asks.

`npm run check:coverage-map` reports which source modules have no suite behind
them — use it to find the gap rather than to boss the diff around.

## Lint: the ratchet

`npm run lint` runs ESLint over `src/**/*.ts` and `src/webview-ui/src/**/*.tsx`.
`npm run lint:ratchet` compares the current per-rule violation counts with
`scripts/lint-baseline.json`:

- **more** violations than the baseline → exit 1 (the count is printed with the
  worst files, so you know where to look),
- **fewer** → exit 0 with a reminder to lower the baseline in the same PR,
- `eslint --quiet` on `*.ts`/`*.tsx` runs in the pre-commit hook (errors only),
  and `.husky/pre-push` runs the full ratchet.

The baseline only ever moves down. Adding an `any` is fine if you also delete
one; adding one without deleting one fails the gate.

## The committed webview bundle

`webview-ui-dist/` is **checked in** — the extension host loads the bundle from
disk, so it has to be in the `.vsix`. That means:

> Any change under `src/webview-ui/` must be followed by
> `npm run build:webview` and a commit of the rebuilt `webview-ui-dist/`.

CI enforces it: the "webview bundle" job rebuilds and fails if the committed
bundle differs (`npm run check:webview-bundle`). Never hand-edit anything in
`webview-ui-dist/`.

## Versioning

The version bump ritual is written down in
[docs/playbooks/release-version-bump.md](docs/playbooks/release-version-bump.md).
The one rule that is machine-checked: `package.json` and `src/shared/version.ts`
must agree — `npm run check:version` fails otherwise, and the "check:version"
job runs it on every push and pull request. Bump both, add the CHANGELOG entry,
and let the release commit be `chore(release): <version>` (see
`git log --oneline` for the pattern).

## Pull requests

`main` is protected: the required checks are **typecheck + lint**, **test**,
**webview bundle**, **vsix package + smoke** and **check:version**. A pull
request with a red or missing check cannot be merged, and neither can a direct
push that skips them.

- One topic per PR; a bug fix and a refactor are two PRs.
- Conventional Commits for the title and the squashed history:
  `fix(llm): …`, `feat(ado): …`, `docs: …`, `chore(deps): …`.
- Merges into `main` are merge commits (`gh pr merge <n> --merge`), not squash
  or rebase.
- Say *why* in the description, and link the work item or issue it closes.

## Line endings

The repository stores LF (see `.gitattributes`; `.editorconfig` asks editors for
the same). On Windows, set:

```sh
git config core.autocrlf input
```

— `input`, not `true`: `true` rewrites the working tree to CRLF and every
commit then carries a whole-file diff.

## Adding code

Read [AGENTS.md](AGENTS.md) first — it is the short form of this file plus the
invariants that hold across the codebase. The ones a newcomer trips over:

- TypeScript strict mode; no new `any` (the lint ratchet counts them).
- No external UI library in the webview — VS Code CSS variables only.
- A tool never throws: errors come back as `{ error: string }`.
- Workspace paths are confined to the workspace root.
- ADO API calls use `api-version=7.1` (GA) or `7.1-preview.4` for comments.
- New documentation extends an existing document in `docs/`; it does not add a
  new `.md` per change.

## Writing down a finding

A review finding is recorded as a **self-contained prompt**, not as a transcript
of the conversation that found it: the defect, the evidence (`file:line` or a
reproduced payload), the rule that makes it a defect, and the acceptance
criteria a fix has to meet — enough that someone who never read the thread can
act on it. The two review passes kept in the repository are
[docs/codemode-review.md](docs/codemode-review.md) and
[docs/zen-handbook-review.md](docs/zen-handbook-review.md); the working prompts
live in `.local/ado-code-prompts/`, which git ignores.

## Security

Do not open a public issue for a vulnerability — see [SECURITY.md](SECURITY.md).
