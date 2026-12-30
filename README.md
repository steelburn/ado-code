# ADO Code

**Azure DevOps work items, an AI coding agent and its review workflow in one VS Code sidebar.**

ADO Code reads your Azure DevOps work item tree and turns a work item into work: the chat
assistant plans against the work item, the agent edits files in a git worktree, and you accept
or reject the result file by file. It talks to any OpenAI- or Anthropic-compatible endpoint,
keeps credentials in the VS Code keyring instead of `settings.json`, and ships with zero runtime
dependencies.

## What you get

| Area | What it does | Detail |
|---|---|---|
| **Work items** | Your Azure DevOps tree in one view — My Work Items / All Work Items / Unassigned — rendered as a real Epic → Feature → Story → Task hierarchy, with state changes, ownership, replies and drafts | [Feature reference](docs/features.md#feature-catalogue) |
| **Chat assistant** | Multi-mode agent chat over your workspace, with sessions, checkpoints, context-cost and token-usage reporting, and a to-do list the model maintains | [Feature reference](docs/features.md) |
| **Worktree agents** | Delegate a task to an agent that works in its own git worktree; review every changed file and accept or reject it individually | [Feature reference](docs/features.md#agent-worktrees) |
| **Memory** | User memory that follows you across workspaces and project memory kept out of git | [user memory](docs/playbooks/user-memory.md) · [workspace memory](docs/playbooks/workspace-memory.md) |
| **Remote oversight** | Read-only web console, tunnel, QR sign-in and token rotation for watching an agent run from another device | [remote.md](docs/remote.md) |
| **enter.ne1.dev portal** | One command stores endpoint, API key and model from a portal key; spend is readable on demand | [enter-portal.md](docs/enter-portal.md) |
| **Project scaffolding** | Generate a new project — stack, tests, CI, docs — from a specification | [project-scaffolding.md](docs/project-scaffolding.md) |
| **Test automation** | Run, diagnose and repair test suites from the chat, in parallel by default | [test-automation.md](docs/test-automation.md) |
| **Documentation projects** | Build and maintain a documentation set from templates | [documentation-projects.md](docs/documentation-projects.md) |
| **MCP & tools** | Connect MCP servers (OAuth included) and expose workspace-scoped tools to the model | [playbook](docs/playbooks/add-mcp-server.md) |
| **Code-mode review** | Review generated code with a coding model before it lands | [codemode-review.md](docs/codemode-review.md) |
| **Settings** | ~150 `adoCode.*` settings, grouped by category in the Configuration page | [settings.md](docs/settings.md) |

## Quick start

1. **Install** ADO Code from the Marketplace (VS Code 1.85+, Node 18+, a git-enabled workspace).
2. **Sign in to Azure DevOps** — run `ADO Code: Rerun Setup Wizard` and paste a Personal Access
   Token with the `vso.work_write` scope. The PAT is stored in the OS keyring, machine-scoped;
   it is never written to `settings.json` and never sent to the chat webview.
3. **Configure a model** — the same wizard takes an OpenAI- or Anthropic-compatible endpoint, API
   key and model name. The API key goes into the keyring as well. With a portal account,
   `ADO Code: Sign in to enter.ne1.dev` fills all three in one step.
4. **Pick a work item** from the ADO Code icon in the Activity Bar, then open the chat and ask
   for what you want. Anything you want to change afterwards is in `ADO Code: Configuration…`.

## Security

- **Credentials live in the OS keyring.** `adoCode.adoPat` and `adoCode.llmApiKey` are
  `scope: machine` and are stored in VS Code's SecretStorage. A pre-existing value in
  `settings.json` is migrated into the keyring once, at activation, and removed from the file —
  so a synced settings file no longer carries a credential to another machine. Per-organization
  PATs are stored under per-organization secret keys.
- **Secrets never reach a webview.** The settings payload handed to the chat UI omits both
  secret keys.
- **Generated content is sanitised, not trusted.** Rich-text work item HTML is filtered in the
  webview with DOMPurify against a fixed allowlist; markdown links are scheme-checked before
  they become anchors; every panel renders under a nonce-based CSP with no `unsafe-inline`.
- **File access is workspace-confined**, and child processes are spawned by argv, never through
  a shell.
- The reporting process, the supported versions and the remote-access boundary are in
  [SECURITY.md](SECURITY.md).

## Documentation

| Document | Contents |
|---|---|
| [Feature reference](docs/features.md) | Every capability in long form |
| [Settings reference](docs/settings.md) | All `adoCode.*` settings, the Configuration page, where credentials live |
| [Remote oversight](docs/remote.md) | Console, tunnel, QR sign-in, token rotation |
| [enter.ne1.dev portal](docs/enter-portal.md) | Portal sign-in and spend reporting |
| [Project scaffolding](docs/project-scaffolding.md) · [Test automation](docs/test-automation.md) | The two generators |
| [Documentation projects](docs/documentation-projects.md) | Role-based documentation projects (doc-ba, doc-writer, doc-tester) and the export flow |
| [Code-mode review](docs/codemode-review.md) | Code-mode review: measured tool-schema budget, lazy schema loading (`adoCode.tools.lazySchemas`), the read-only `query_workspace` script tool |
| [Zen handbook review](docs/zen-handbook-review.md) | The handbook review workflow |
| [User memory](docs/playbooks/user-memory.md) · [workspace memory](docs/playbooks/workspace-memory.md) | Memory model and playbooks |
| [Playbooks](docs/playbooks/) | [add a tool](docs/playbooks/add-tool.md) · [add a message type](docs/playbooks/add-message-type.md) · [add an agent adapter](docs/playbooks/add-agent-adapter.md) · [add an MCP server](docs/playbooks/add-mcp-server.md) · [release version bump](docs/playbooks/release-version-bump.md) |
| [AI engineering series](docs/ai-engineering/README.md) | AI-engineering maturity assessment: prompt, agentic, harness, loop, graph, context, memory, tool-use, routing and eval — graded, with file evidence and a ranked roadmap |
| [CONTRIBUTING.md](CONTRIBUTING.md) · [AGENTS.md](AGENTS.md) | How to contribute; the repository's own conventions |
| [CHANGELOG.md](CHANGELOG.md) | Full version history |

## Requirements

- VS Code 1.85.0+
- Node.js 18+
- A git-enabled workspace folder
- An Azure DevOps PAT with the `vso.work_write` scope
- An LLM API key (OpenAI-compatible or Anthropic-compatible)

## License

MIT License — see [LICENSE](LICENSE).
