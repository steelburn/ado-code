# enter.ne1.dev LLM portal

[enter.ne1.dev](https://enter.ne1.dev) is the org's self-service front door for LiteLLM
access: you sign in with your organization credentials and it hands back an
OpenAI-compatible endpoint plus a personal API key, together with your model allow-list
and your spend. Its API reference lives at <https://enter.ne1.dev/api-docs> (machine
version: `/api/docs-json`).

ADO Code talks to that portal only to *provision* itself. Once the key is in place the
chat uses the ordinary `openai` provider against `https://api.ne1.dev/v1` — there is no
separate provider, no second request path, and nothing portal-specific in a chat turn.

## Signing in

Three entry points, one implementation:

- **Setup Wizard** — the sign-in card sits above the *Provider* row on the welcome step.
  Signing in only fills the wizard's own fields (endpoint, key, model); nothing touches
  your settings until you press *Save & Continue*, so the wizard stays the one place where
  an initial configuration is committed.
- **Configuration page** — the same card under *LLM Provider*. It writes the endpoint, key
  and model right away (that page has no Save button to defer to) and tells you what it
  applied.
- **Command palette** — `ADO Code: Sign in to enter.ne1.dev` (`adoCode.enter.signIn`) for
  the same flow without opening a view.

Whichever surface you start from, the steps are the same:

1. asks for your org email and password,
2. fetches the portal's public RSA-OAEP key from `/api/login-key` and sends the password
   as `passwordCipher` (RSA-OAEP + SHA-256, exactly what the portal's own web UI does).
   If the portal publishes no key, it falls back to the documented plaintext field
   rather than failing the sign-in,
3. reads `/api/me/key` and `/api/me/models`,
4. lets you pick a model from your allow-list (or type one that is not listed),
5. writes the four settings the chat already reads:

| Setting | Value from the portal |
| --- | --- |
| `adoCode.llmProvider` | `openai` |
| `adoCode.llmApiUrl` | `/api/me/key` → `endpoint` (e.g. `https://api.ne1.dev/v1`) |
| `adoCode.llmApiKey` | `/api/me/key` → `key` |
| `adoCode.llmModel` | the model you picked |

The values land in the scope that will actually take effect: a workspace override that is
already present is updated in place, otherwise the global (user) settings are written. The
session cookie is the only thing kept beyond the settings — it lives in SecretStorage, and
the password is never stored.

## Reading your spend

`ADO Code: Show enter.ne1.dev Spend` (`adoCode.enter.showUsage`) reads `/api/me/usage`
(default range: the last 30 days) and shows one line — total spend, request count, tokens
and the top models. **Show details** opens the ADO Code output channel with the full
per-day and per-model breakdown.

The sign-in card carries the same readout: **Show spend** / **Refresh spend** prints the
total and the request count inline, so neither the wizard nor the configuration page has
to be left to see it.

## Rotating and signing out

Both actions are also buttons on the card (**Regenerate key**, **Sign out**); they call
exactly the commands below.

- `ADO Code: Regenerate enter.ne1.dev API Key` (`adoCode.enter.regenerateKey`) calls
  `POST /api/session/regenerate`, which revokes the current key immediately, and stores
  the new one in `adoCode.llmApiKey`. Spend is unaffected — the budget lives on the
  LiteLLM user, not on the key.
- `ADO Code: Sign out of enter.ne1.dev` (`adoCode.enter.signOut`) drops the session cookie
  server-side and from SecretStorage. It deliberately leaves `llmApiKey` in place: the
  minted key keeps working, so wiping a working configuration on "sign out" would only
  break the chat.

## Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| `adoCode.enter.portalUrl` | `https://enter.ne1.dev` | Portal origin. Change it for a staging deployment or a self-hosted copy. |

## Failure modes worth knowing

- **Session expired** — every `/api/me/*` call needs the cookie. A `401` deletes the stored
  cookie and offers to sign in again instead of leaving a dead credential behind.
- **Portal unreachable** — requests time out after 15s and are reported as
  `enter.ne1.dev did not answer within 15s` rather than a bare `fetch failed`.
- **Key exists but no models** — the sign-in still writes endpoint and key, so a portal
  whose catalogue endpoint is degraded does not cost you the credentials.
- **`restricted=true`** in `/api/me/models` means the list is your key's allow-list;
  `false` means it is the whole proxy catalogue, so a model may still be refused at
  request time if your allow-list is narrower than the catalogue.

## Implementation map

- `src/portal/EnterPortalClient.ts` — framework-free client (`fetch` injected, no `vscode`
  import): sign-in envelope, cookie capture, key/models/usage/regenerate, and one typed
  `EnterPortalError` for every failure.
- `src/portal/EnterPortalService.ts` — the single stateful layer every surface goes
  through: session cookie and email in SecretStorage, the settings write, model choice,
  spend, rotation and sign-out.
- `src/portal/EnterPortalCommands.ts` — the four palette commands (thin wrappers over the
  service) plus the `adoCode.enter.portalUrl` setting.
- `src/shared/enterPortal.ts` — the `enterPortal` / `enterPortalResult` webview contract;
  `ChatViewProvider.handleEnterPortal()` routes each request into the service and always
  answers with the current status.
- `src/webview-ui/src/components/config/EnterPortalCard.tsx` — the card itself, mounted by
  the Setup Wizard (`surface="wizard"`, reports into the form) and the Configuration page
  (`surface="settings"`, asks the host to apply). Card styling lives in the shared
  `src/webview-ui/src/styles/app.css` so both surfaces get it.
- `src/test/suite/portal/enterPortalClient.test.ts` — tests against a scripted `fetch`,
  including a decrypt-back check of the password envelope.
- `src/test/suite/portal/enterPortalService.test.ts` — secret/settings semantics, stale
  cookie removal, degraded model catalogue.
- `src/test/suite/portal/enterPortalSurfaces.test.ts` — source guards that both surfaces,
  the message plumbing and the card styles stay wired.
