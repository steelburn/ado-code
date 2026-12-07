# Playbook: Adding an MCP Server

How to add a Model Context Protocol (MCP) server to ADO Code.

## Overview

MCP servers provide additional tools to the LLM via the standard MCP
protocol. ADO Code manages multiple MCP server connections through
`McpManager`, which discovers tools and routes calls using the naming
convention: `mcp__<serverName>__<toolName>`.

## Option A: Via VS Code Settings (Recommended)

The simplest way — add the server to `settings.json`:

```json
{
  "adoCode.mcp.servers": [
    {
      "name": "my-server",
      "command": "node",
      "args": ["path/to/my-mcp-server.js"],
      "env": {
        "API_KEY": "..."
      },
      "timeout": 30000
    }
  ]
}
```

### Transports

| `type` | What it does | Required fields |
| --- | --- | --- |
| `stdio` (default when `command` is set) | Spawns a local process and speaks JSON-RPC over stdin/stdout | `command`, optional `args` / `env` |
| `http` (default when `url` is set) | Streamable HTTP — one POST per JSON-RPC message, reply as JSON or SSE; `https://` endpoints use TLS automatically | `url`, optional `headers` |
| `sse` | Legacy HTTP+SSE — a long-lived event stream plus POSTs to the endpoint the server advertises | `url`, optional `headers` |

### Remote server over HTTP/HTTPS

Remote MCP servers need no bridge process. Point the entry at the endpoint and
add whatever auth headers the server expects:

```json
{
  "adoCode.mcp.servers": [
    {
      "name": "remote",
      "url": "https://mcp.example.com/mcp",
      "headers": {
        "Authorization": "Bearer <token>"
      },
      "timeout": 30000
    }
  ]
}
```

Set `"type": "sse"` for servers that only implement the older HTTP+SSE transport, and
`"type": "stdio"` to force a local process even when a `url` is present. The settings
page editor offers the same three transports.

### OAuth-protected server (OAuth 2.1)

Servers that issue no static token — OutSystems MCP and anything else built on the
MCP authorization spec — work natively. Do **not** paste a token or add a bridge:

```json
{
  "adoCode.mcp.servers": [
    { "name": "outsystems", "url": "https://<my-tenant>/mcp", "type": "http" }
  ]
}
```

The first request answers `401` with a `WWW-Authenticate` challenge, and the client
then runs the whole flow by itself:

1. **Discovery** — protected-resource metadata (RFC 9728) from the challenge's
   `resource_metadata` URL, else `/.well-known/oauth-protected-resource<path>` on the
   endpoint origin; when the server publishes none, the endpoint origin is used as the
   authorization server.
2. **AS metadata** — RFC 8414 / OIDC discovery for the authorize, token and (optional)
   registration endpoints.
3. **Dynamic registration** (RFC 7591) — registers as a native client whose only
   redirect URI is a loopback listener on `http://127.0.0.1:<port>/callback`
   (RFC 8252). The loopback port is bound *before* registration, so the registered URI
   is exact.
4. **PKCE sign-in** — the browser opens at the authorization endpoint with an S256
   challenge over a fresh verifier, a `state` nonce and the RFC 8707 `resource`
   indicator; the callback is validated against `state` before the code is used.
5. **Token exchange** — the code is exchanged at the token endpoint (client auth per the
   registered `token_endpoint_auth_method`), and the tokens go into VS Code **secret
   storage**, not into settings.
6. **Refresh** — expiring tokens are refreshed with the refresh token; a `401` triggers
   a refresh first, and only a refused refresh falls back to the browser.

Registration and tokens survive a reload, so the browser is needed once per server. The
sign-in runs in a cancellable progress notification (5-minute limit).

Optional `oauth` overrides:

| Field | Use it when |
| --- | --- |
| `clientId` / `clientSecret` | The server has no dynamic registration and hands you a client |
| `scopes` | You want a subset of the advertised `scopes_supported` |
| `callbackPort` | Only one loopback port is allowed through a firewall |
| `disabled` | You authenticate with a static `headers.Authorization` instead |

A static `headers.Authorization` always wins — it is sent verbatim and disables the
flow. Sign out with **ADO Code: Sign Out of MCP Server** (Status Panel context menu or
command palette): the tokens are deleted, the client registration is kept.

If the flow cannot start, the error names the missing piece — most often
`no dynamic client registration`, which means the server expects a pre-registered
`oauth.clientId`.

### Protocol version, redirects, sessions, proxy

The HTTP transport also covers the details a tenanted enterprise endpoint runs into:

| Behaviour | Detail |
| --- | --- |
| Protocol negotiation | The client offers the newest revision it speaks (`2025-06-18`) and falls back to `2025-03-26` / `2024-11-05` only when the server rejects it. Whatever the server answers is sent as `MCP-Protocol-Version` on every later request. Pin it with `protocolVersion`. |
| Redirects | `301/302/303/307/308` are followed (max 5 hops, method and body preserved). `Authorization`, the session id and cookies are dropped when a hop crosses origins. |
| Session recovery | A `404` on a request that carried a session id means the server forgot the session: the client re-initializes and replays the request once. |
| Session teardown | `disconnect()` sends `DELETE` with the session id so the server can release the session. |
| Server-initiated requests | The client subscribes to the standalone `GET` event stream and answers `sampling` / `elicitation` / `roots/list` through the host — see [Server-initiated requests](#server-initiated-requests). A method with no host handler is answered `-32601` rather than dropped. |
| Proxy | `proxy` (or `HTTPS_PROXY` / `HTTP_PROXY`) plus `noProxy` (`NO_PROXY`). https endpoints are tunnelled with `CONNECT`, plain http is sent in absolute form. Loopback hosts are never proxied unless `proxy` is set explicitly. |
| Custom CA | `ca` (PEM strings) or `caFile` (a PEM file, relative to the workspace root); `rejectUnauthorized: false` accepts a self-signed development endpoint. The OAuth discovery and token requests use the same settings. |

```json
{
  "adoCode.mcp.servers": [
    {
      "name": "tenant",
      "url": "https://tenant.internal/mcp",
      "proxy": "http://proxy.corp:8080",
      "noProxy": ["localhost", ".svc.cluster.local"],
      "caFile": "certs/corp-root.pem"
    }
  ]
}
```

### Proxy, custom CA and corporate networks

Per-server settings, so a tenanted endpoint behind a proxy and a public one can
coexist in the same list:

| Setting | Purpose |
| --- | --- |
| `proxy` | Proxy URL. Falls back to `HTTPS_PROXY` / `HTTP_PROXY`; an empty string forces a direct connection even when the environment sets one. |
| `noProxy` | Bypass list in `NO_PROXY` syntax (`localhost`, `.corp.example`, `10.0.0.0/8`). Loopback and `NO_PROXY` matches connect directly. |
| `ca` | Extra trusted roots as PEM strings. |
| `caFile` | PEM bundle on disk, resolved against the first workspace folder. |
| `rejectUnauthorized` | `false` accepts a self-signed or otherwise unverifiable certificate — development endpoints only. |

- HTTPS endpoints are tunnelled through the proxy with `CONNECT`; plain-`http` endpoints are sent to it in absolute form.
- Proxy credentials go in the URL and must be percent-encoded: `http://user:p%40ss@proxy.corp:8080`.
- OAuth discovery, registration and token requests use the same TLS and proxy settings as the endpoint, so trust and routing are configured once per server.
- Redirect hops keep them; a hop that crosses origins drops `Authorization`, the session id and cookies.

**Troubleshooting**

| Symptom | Cause |
| --- | --- |
| `UNABLE_TO_VERIFY_LEAF_SIGNATURE` / `SELF_SIGNED_CERT_IN_CHAIN` | Corporate root missing — add `caFile` (or `ca`). |
| `ETIMEDOUT` although the host works in a browser | The proxy is required but unset — set `proxy` or `HTTPS_PROXY`. |
| `407 Proxy Authentication Required` | Credentials missing, or not percent-encoded in `proxy`. |
| `ECONNREFUSED 127.0.0.1:*` after configuring a proxy | A local MCP proxy is itself being proxied — add its host to `noProxy`; loopback is direct unless `proxy` is set explicitly. |

### Server-initiated requests

MCP is bidirectional: a server may ask the client to do something. The client
subscribes to the standalone `GET` stream (Streamable HTTP) or answers on `stdin`
(stdio) and routes three methods to the host:

| Method | What ADO Code does |
| --- | --- |
| `sampling/createMessage` | Completes the prompt with the configured model and returns the text. **Opt-in**: `adoCode.mcp.sampling.enabled` (default `false`), plus one consent prompt per server per session — "Allow once" / `Always allow` / "Deny". A refusal is reported to the server as a JSON-RPC error, not silently dropped. |
| `elicitation/create` | Shows the server's message, then one input box (string / number / integer) or quick pick (enum / boolean) per `requestedSchema` property. Returns `{ "action": "accept", "content": { … } }`, `{ "action": "decline" }` when you decline the prompt, or `{ "action": "cancel" }` when you escape out of a required field. |
| `roots/list` | Returns the workspace folders as `file://` URIs, so a server can scope itself to the open project. |

Only a capability with a handler behind it is advertised in `initialize`, so a
server is never told this client can do something it cannot:

```json
// defaults: sampling off, no server has been granted yet
{ "capabilities": { "elicitation": {}, "roots": { "listChanged": false } } }
```

Capabilities are negotiated at handshake time, so turning sampling on takes
effect on the next connection — run `ADO Code: Reconnect MCP Server` (or
reload the window) after changing the setting.
### Config schema

```typescript
// src/services/mcp/types.ts
export interface McpServerConfig {
  name: string        // unique server name (used in tool prefix)
  type?: 'stdio' | 'http' | 'sse'   // inferred: url → http, command → stdio
  command?: string    // binary to run (e.g. "node", "npx", "python")
  args?: string[]     // command-line arguments
  env?: Record<string, string>      // environment variables
  url?: string        // http/sse endpoint
  headers?: Record<string, string>  // extra HTTP headers (e.g. Authorization)
  oauth?: McpOAuthConfig            // clientId / clientSecret / scopes / callbackPort / disabled
  protocolVersion?: string          // pin the MCP revision; default: negotiate (newest first)
  proxy?: string                    // proxy url; "" forces a direct connection
  noProxy?: string[]                // proxy bypass list (NO_PROXY syntax)
  ca?: string[]                     // extra trusted roots as PEM strings
  caFile?: string                   // PEM file, relative to the workspace root
  rejectUnauthorized?: boolean      // false = accept a self-signed certificate
  timeout?: number    // per-request timeout in ms (default: 30000)
}
```

### How it works

1. `McpManager.connectAll()` reads `adoCode.mcp.servers` from settings
2. For each config it connects via `McpClient` — the process is spawned for `stdio`,
   JSON-RPC is POSTed to `url` for `http`/`sse`
3. The client performs the MCP handshake (`initialize` → `tools/list`)
4. Tools are prefixed as `mcp__<server>__<tool>` and added to the LLM
5. Tool calls are routed back to the correct server

### Verify connection

1. Open the ADO Code panel
2. Run the "List MCP Servers" command (or check the status indicator)
3. Your server should appear as connected
4. Tools will be available to the LLM automatically

## Option B: Programmatically via McpManager

For tighter integration or dynamic server management:

```typescript
import { McpManager } from './services/mcp/McpManager'

// In your initialization code:
const mcpManager = new McpManager(context)

// Add a server programmatically:
await mcpManager.connectServer({
  name: 'my-server',
  command: 'node',
  args: ['server.js'],
})

// Get all available tools:
const tools = await mcpManager.getAllTools()
// Returns: [{ name: 'mcp__my-server__toolName', description: '...', ... }]

// Call a tool:
const result = await mcpManager.callTool('mcp__my-server__toolName', {
  arg1: 'value',
})

// Check server status:
const servers = mcpManager.getConnectedServers()
// Returns: ['my-server']

// Answer server-initiated requests (sampling / elicitation / roots). Without
// this the client advertises no such capability and replies -32601.
mcpManager.setHost({
  sampling: async ({ params }) => ({ role: 'assistant', content: { type: 'text', text: '…' } }),
  elicit: async () => ({ action: 'decline' }),
  roots: async () => ({ roots: [{ uri: 'file:///repo', name: 'repo' }] }),
})
```

`setHost` applies to clients created afterwards — an already connected server
keeps the capabilities it negotiated until it reconnects.

## Option C: Creating Your Own MCP Server

### Minimal MCP server (Node.js/TypeScript)

```typescript
// my-mcp-server.ts
import { Server } from '@modelcontextprotocol/sdk/server'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio'

const server = new Server(
  { name: 'my-mcp-server', version: '1.0.0' },
  { capabilities: { tools: {} } },
)

// List available tools
server.setRequestHandler('tools/list', async () => ({
  tools: [
    {
      name: 'my_tool',
      description: 'Does something useful',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'The query' },
        },
        required: ['query'],
      },
    },
  ],
}))

// Handle tool calls
server.setRequestHandler('tools/call', async (request) => {
  const { name, arguments: args } = request.params

  if (name === 'my_tool') {
    return {
      content: [{ type: 'text', text: `Result for: ${args.query}` }],
    }
  }

  return {
    content: [{ type: 'text', text: `Unknown tool: ${name}` }],
    isError: true,
  }
})

// Start the server
const transport = new StdioServerTransport()
await server.connect(transport)
```

### Package.json

```json
{
  "name": "my-mcp-server",
  "version": "1.0.0",
  "dependencies": {
    "@modelcontextprotocol/sdk": "^1.0.0"
  },
  "bin": {
    "my-mcp-server": "./dist/server.js"
  }
}
```

### Register in ADO Code

```json
{
  "adoCode.mcp.servers": [
    {
      "name": "my-custom",
      "command": "npx",
      "args": ["my-mcp-server"]
    }
  ]
}
```

## How MCP Tools Appear to the LLM

The LLM sees MCP tools with the `mcp__<server>__<tool>` naming convention:

```json
{
  "name": "mcp__my-server__my_tool",
  "description": "Does something useful",
  "parameters": {
    "type": "object",
    "properties": {
      "query": { "type": "string", "description": "The query" }
    },
    "required": ["query"]
  }
}
```

## MCP Tool Routing

When the LLM calls an MCP tool, the ToolExecutor routes it:

```typescript
// In src/llm/tools.ts:
default:
  if (name.startsWith('mcp__')) {
    return await services.mcp.callTool(name, args)
  }
  return JSON.stringify({ error: `unknown tool: ${name}` })
```

The `McpManager.callTool()` parses the prefixed name and dispatches
to the correct server.

## Pitfalls

- **Name collisions**: Server names must be unique. Two servers with
  the same name will overwrite each other.
- **Timeout**: Default connection timeout is 30s. Slow-starting servers
  may need a higher `timeout` value.
- **Binary availability**: The server binary must be in PATH or use
  an absolute path. `npx` is handy for npm packages.
- **Tool name prefix**: Always use `mcp__<server>__<tool>` format.
  The `McpManager.isMcpTool()` check looks for the `mcp__` prefix.
- **Error handling**: MCP tool errors are returned as JSON text, not
  exceptions — this keeps the agentic loop alive.
- **Corporate proxy**: `HTTPS_PROXY` / `HTTP_PROXY` in the extension host environment
  applies to every MCP endpoint and to the OAuth flow. A proxy that terminates TLS
  needs its root in `ca` / `caFile`.

## File Checklist

| File | Action |
|------|--------|
| `settings.json` | Add `adoCode.mcp.servers` entry |
| (External) Your MCP server | Create/deploy |
| `src/services/mcp/McpManager.ts` | Read (for understanding) |
| `src/services/mcp/McpClient.ts` | Read (for understanding) |
