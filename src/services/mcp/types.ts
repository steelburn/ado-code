import type { McpOAuthConfig } from './McpAuth';

export type McpTransportType = 'stdio' | 'http' | 'sse';

export interface McpServerConfig {
  name: string;
  /**
   * Transport kind. When omitted it is inferred: a `url` means 'http',
   * otherwise 'stdio'. Accepted aliases: 'https' / 'streamable-http' → 'http'.
   * - stdio: spawn `command`, JSON-RPC over stdin/stdout (local server)
   * - http:  Streamable HTTP — POST JSON-RPC to `url`, reply as JSON or SSE
   * - sse:   legacy HTTP+SSE — GET `url` for the event stream, POST to the
   *          endpoint the server advertises in its `endpoint` event
   */
  type?: McpTransportType;
  /** Executable for the stdio transport. */
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  /** Endpoint for the http/sse transports, e.g. https://mcp.example.com/mcp */
  url?: string;
  /** Extra HTTP headers for the http/sse transports, e.g. { Authorization: 'Bearer …' } */
  headers?: Record<string, string>;
  /**
   * OAuth 2.1 options for an OAuth-protected http/sse endpoint. When omitted the
   * client signs in on demand: a 401 with a `WWW-Authenticate` challenge starts
   * protected-resource discovery → dynamic client registration → PKCE sign-in in
   * the browser, and the tokens are kept in secret storage. A static
   * `headers.Authorization` takes precedence and disables the flow.
   */
  oauth?: McpOAuthConfig;
  /**
   * Protocol revision override, e.g. '2025-06-18'. When omitted the client
   * negotiates: it offers the newest revision it speaks and falls back to an
   * older one if the server rejects it. The negotiated value is then sent as
   * the `MCP-Protocol-Version` header.
   */
  protocolVersion?: string;
  /**
   * Proxy URL for the http/sse transports (`http://user:pass@host:8080`).
   * https endpoints are reached through a CONNECT tunnel, plain http endpoints
   * through an absolute-form request. When omitted `HTTPS_PROXY` / `HTTP_PROXY`
   * are honoured; set '' to force a direct connection.
   */
  proxy?: string;
  /** Hosts that bypass the proxy (`NO_PROXY` syntax). Defaults to the `NO_PROXY` env var. */
  noProxy?: string[];
  /** Additional trusted roots as PEM strings, for a corporate or tenant CA. */
  ca?: string[];
  /** PEM file with additional trusted roots; relative paths resolve against the workspace root. */
  caFile?: string;
  /** Set false to accept a self-signed server certificate (development only). */
  rejectUnauthorized?: boolean;
  timeout?: number; // ms, default 30000
}

/** Resolve the effective transport of a server config (explicit `type` wins over inference). */
export function resolveMcpTransport(config: McpServerConfig): McpTransportType {
  const declared = (config.type ?? '').toString().trim().toLowerCase();
  if (declared === 'stdio' || declared === 'http' || declared === 'sse') {
    return declared;
  }
  if (declared === 'https' || declared === 'streamable-http' || declared === 'streamablehttp') {
    return 'http';
  }
  if (declared === 'http+sse' || declared === 'sse-http') {
    return 'sse';
  }
  return config.url ? 'http' : 'stdio';
}

export interface McpToolInfo {
  name: string;
  description: string;
  inputSchema: Record<string, any>; // JSON Schema
}

export interface McpToolCallResult {
  content: Array<
    { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }
  >;
  isError?: boolean;
}

// JSON-RPC types for internal use
/**
 * A JSON-RPC request the MCP server sends to the client (sampling, elicitation,
 * roots/list, …). Handled by the host — see {@link McpHostHandlers}.
 */
export interface McpServerRequest {
  /** Server name from `adoCode.mcp.servers`. */
  server: string;
  /** `sampling/createMessage`, `elicitation/create`, `roots/list`, … */
  method: string;
  /** Raw `params` of the server request. */
  params: any;
}

/**
 * Client-side capabilities. Only a method whose handler is present is
 * advertised during `initialize`, so a server is never told this client can do
 * something it cannot.
 */
export interface McpHostHandlers {
  /** `sampling/createMessage` — ask the configured model to complete a prompt. */
  sampling?(request: McpServerRequest): Promise<any>;
  /** Gate for {@link sampling}: a false return keeps the capability unadvertised. */
  samplingEnabled?(): boolean;
  /** `elicitation/create` — ask the user for structured input. */
  elicit?(request: McpServerRequest): Promise<any>;
  /** `roots/list` — the folders this client exposes to the server. */
  roots?(request: McpServerRequest): Promise<any>;
}

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: number;
  method: string;
  params?: any;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: number;
  result?: any;
  error?: { code: number; message: string; data?: any };
}
