# Security Policy

## Supported versions

Only the latest published minor gets fixes. The marketplace build and the
`main` branch are the same code; there are no long-lived release branches.

| Version | Supported |
| --- | --- |
| 0.8.x | yes |
| < 0.8 | no |

## Reporting a vulnerability

Use GitHub's private vulnerability reporting: **Security → Report a
vulnerability** on
[this repository](https://github.com/steelburn/ado-code/security/advisories/new).
That opens a private advisory only the maintainer can read, with a comment
thread and a CVE request form.

Please do not open a public issue for a vulnerability, and please do not paste
a working Azure DevOps personal access token (PAT) into any issue — revoke it in
Azure DevOps first.

Useful in a report: the ADO Code version shown in the Extensions view, the
platform, and what an attacker gains. A proof of concept is welcome but not
required.

Expect an acknowledgement within a week. This is a one-maintainer project with
no bug bounty; fixes are shipped as a normal patch release with a CHANGELOG
entry crediting the report unless you ask otherwise.

## What ADO Code does with your credentials

- **Your ADO PAT and your LLM API key are stored in VS Code's secret storage**
  (`context.secrets` — the OS keyring on Windows/macOS, libsecret or KWallet on
  Linux). They are never written to `settings.json`, never logged, and never
  sent to a webview.
  - A PAT that an older version left in `adoCode.adoPat` or in
    `organizations[].pat` is migrated into secret storage on the first
    activation, and the plain-text copy is deleted from the setting. If the
    value was in a *workspace* `settings.json` (which could have been committed
    or shared), the extension tells you to rotate it — migrating it does not
    un-leak it.
- The PAT is sent only to the Azure DevOps endpoint you configured, as an
  `Authorization` header. It is not sent to your LLM provider: the model sees
  the work item fields the tools return, not the credential.
- **Your code and work item text go to the LLM provider you configured.**
  That is the product, not a bug, but it is the trust boundary that matters
  most: prompts, selected files and tool results leave your machine for that
  endpoint. Pointing `adoCode.llmApiUrl` at a local or self-hosted
  OpenAI-compatible server keeps that traffic on your network.
- **Remote access is off by default.** When you start it, the console server
  binds `127.0.0.1` unless you explicitly set `adoCode.remote.bind` to `all`;
  it exchanges a one-time token for an `HttpOnly; SameSite=Strict` cookie at
  `POST /session` and rejects any request whose `Host` header is not the
  loopback address (DNS-rebinding guard). The token never rides in a URL.
- **Agent CLIs are spawned with argument arrays, never by interpolating text
  into a shell string** — the work item title is attacker-controlled data, so
  it is passed as an argument, not as shell syntax. Which CLIs are allowed is a
  fixed adapter list (`src/agents/adapters/`), and a run that would modify your
  repository asks for consent first (`src/llm/consent.ts`).
- **`query_workspace` runs model-written JavaScript in a child process**, not
  in the extension host. The script gets a read-only API (`grep`, `readFile`,
  `listFiles`) confined to the workspace root; it has no filesystem, module or
  network access, and a timeout kills it.
- **Extension dependencies: none at runtime.** `package.json` has an empty
  `dependencies` block, so the `.vsix` ships no third-party npm code. Anything
  Dependabot reports is dev-time build tooling (webpack, eslint, mocha) and
  never executes inside an installed extension.

## Out of scope

- A leaked PAT that was committed to *your* workspace settings before 0.8.14:
  migration removes it from disk, but treat it as compromised and rotate it.
- Anything an LLM provider does with the prompt you sent it.
- A malicious agent CLI you installed yourself and pointed the extension at.
- Self-XSS in the webviews (pasting a payload into the chat input yourself).
