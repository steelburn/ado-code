/**
 * OAuth 2.1 for the MCP HTTP transports (authorization code + PKCE, RFC 9728
 * protected-resource metadata, RFC 8414 authorization-server metadata,
 * RFC 7591 dynamic client registration, RFC 8252 loopback redirect).
 *
 * The flow, in the order the MCP authorization spec prescribes:
 *
 *   1. request the MCP endpoint → 401 with
 *      `WWW-Authenticate: Bearer resource_metadata="…"` (RFC 9728 §5.1)
 *   2. fetch protected resource metadata → `authorization_servers`, `scope`
 *   3. fetch authorization-server metadata → authorize/token/registration
 *      endpoints
 *   4. register a client dynamically (unless the config pins a client_id)
 *   5. bind a loopback listener on 127.0.0.1, then open the browser at the
 *      authorization endpoint with a PKCE S256 challenge, `state` and the
 *      RFC 8707 `resource` indicator
 *   6. exchange the returned code for tokens, persist them in secret storage,
 *      and send `Authorization: Bearer …` on every subsequent request
 *   7. refresh before expiry, or on a 401, before falling back to a full
 *      interactive sign-in
 *
 * The module deliberately has no `vscode` dependency: storage and UI are
 * injected, which keeps the whole flow testable against a mock authorization
 * server.
 */

import { createHash, randomBytes } from 'crypto';
import { openRequest, type McpNetOptions } from './McpNet';
import type { IncomingHttpHeaders, IncomingMessage } from 'http';
import { createServer, type Server } from 'http';
import type { AddressInfo, Socket } from 'net';

/** Key/value store for tokens and client registrations (VS Code SecretStorage). */
export interface McpAuthStore {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

/** Per-server OAuth options coming from `adoCode.mcp.servers[].oauth`. */
export interface McpOAuthConfig {
  /** Pre-registered client id — skips dynamic client registration. */
  clientId?: string;
  /** Secret for a pre-registered confidential client. */
  clientSecret?: string;
  /** Requested scopes; defaults to the resource metadata `scopes_supported`. */
  scopes?: string | string[];
  /** Fixed loopback port (default: reuse the last one, else an ephemeral port). */
  callbackPort?: number;
  /** Force-disable OAuth for this server (e.g. a private gateway with a static token). */
  disabled?: boolean;
}

/** UI hooks injected by the host so the browser sign-in is visible/cancellable. */
export interface McpOAuthUi {
  /** Open the authorization URL in the user's browser. */
  openBrowser(url: string): Promise<boolean>;
  /** Run the interactive leg inside a cancellable progress notification. */
  progress<T>(title: string, task: (isCancelled: () => boolean) => Promise<T>): Promise<T>;
  /** Non-blocking informational message. */
  info(message: string): void;
}

export type McpOAuthErrorKind =
  | 'discovery'
  | 'registration'
  | 'authorization'
  | 'token'
  | 'timeout'
  | 'cancelled'
  | 'network';

export class McpOAuthError extends Error {
  constructor(
    readonly kind: McpOAuthErrorKind,
    message: string,
    readonly detail?: { status?: number; body?: string; url?: string },
  ) {
    super(message);
    this.name = 'McpOAuthError';
  }
}

export interface McpOAuthOptions {
  serverName: string;
  /** Canonical URL of the MCP endpoint (the OAuth "resource"). */
  resourceUrl: string;
  store: McpAuthStore;
  ui?: McpOAuthUi;
  oauth?: McpOAuthConfig;
  /** Headers from the server config; a static `authorization` header wins. */
  staticHeaders?: Record<string, string>;
  log?: (message: string) => void;
  now?: () => number;
  /** How long to wait for the browser sign-in to come back. */
  interactiveTimeoutMs?: number;
  /** How long a metadata / token HTTP call may take. */
  requestTimeoutMs?: number;
  /** Proxy + TLS settings shared with the MCP client (see McpNet). */
  net?: McpNetOptions;
}

/** Protected-resource metadata (RFC 9728). */
export interface ProtectedResourceMetadata {
  resource?: string;
  authorization_servers?: string[];
  scopes_supported?: string[];
  bearer_methods_supported?: string[];
}

/** Authorization-server metadata (RFC 8414 / OIDC discovery). */
export interface AuthorizationServerMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string;
  scopes_supported?: string[];
  response_types_supported?: string[];
  grant_types_supported?: string[];
  code_challenge_methods_supported?: string[];
  token_endpoint_auth_methods_supported?: string[];
}

interface ClientRegistration {
  issuer: string;
  clientId: string;
  clientSecret?: string;
  tokenEndpointAuthMethod: 'none' | 'client_secret_post' | 'client_secret_basic';
  redirectUri: string;
  scopes: string[];
  server: AuthorizationServerMetadata;
  registeredAt: number;
}

interface StoredTokens {
  accessToken: string;
  refreshToken?: string;
  /** Epoch milliseconds; undefined means "no expiry advertised". */
  expiresAt?: number;
  scope?: string;
  resource: string;
  issuer: string;
}

interface HttpResponse {
  status: number;
  headers: IncomingHttpHeaders;
  text: string;
  json?: any;
}

const DEFAULT_INTERACTIVE_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
/** Renew a little before the server would reject the token. */
const EXPIRY_SKEW_MS = 60_000;

// ── Small exported helpers (pure, unit-tested) ─────────────────────────────

/** base64url without padding, per RFC 7636 / RFC 4648 §5. */
export function base64Url(buffer: Buffer): string {
  return buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export interface PkcePair {
  verifier: string;
  challenge: string;
  method: 'S256';
}

/** RFC 7636 §4.1/4.2 — a 43-char verifier and its S256 challenge. */
export function createPkcePair(): PkcePair {
  const verifier = base64Url(randomBytes(32));
  const challenge = base64Url(createHash('sha256').update(verifier).digest());
  return { verifier, challenge, method: 'S256' };
}

/**
 * Candidate protected-resource-metadata URLs for a resource (RFC 9728 §3.1):
 * the well-known segment is inserted *between* the host and the resource path,
 * and the bare origin form is kept as a fallback for servers registered
 * without a path.
 */
export function protectedResourceMetadataUrls(resourceUrl: string): string[] {
  const url = new URL(resourceUrl);
  const path = url.pathname.replace(/\/+$/, '');
  const urls = [`${url.origin}/.well-known/oauth-protected-resource${path}`];
  if (path) urls.push(`${url.origin}/.well-known/oauth-protected-resource`);
  return dedupe(urls);
}

/** Candidate authorization-server-metadata URLs (RFC 8414 §3.1 + OIDC). */
export function authorizationServerMetadataUrls(issuer: string): string[] {
  const url = new URL(issuer);
  const path = url.pathname.replace(/\/+$/, '');
  const urls = [
    `${url.origin}/.well-known/oauth-authorization-server${path}`,
    `${url.origin}/.well-known/oauth-authorization-server`,
    `${url.origin}/.well-known/openid-configuration${path}`,
    `${url.origin}/.well-known/openid-configuration`,
  ];
  return dedupe(urls);
}

/**
 * Parse a `WWW-Authenticate` challenge into its scheme parameters — enough to
 * pick up `resource_metadata` and `scope` (RFC 6750 §3, RFC 9728 §5.1).
 */
export function parseWwwAuthenticate(header: string | string[] | undefined): Record<string, string> {
  const raw = Array.isArray(header) ? header.join(', ') : header ?? '';
  const params: Record<string, string> = {};
  const matches = raw.matchAll(/([A-Za-z0-9_.*-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^,\s]+))/g);
  for (const match of matches) {
    params[match[1].toLowerCase()] = match[2] !== undefined ? match[2].replace(/\\(.)/g, '$1') : match[3];
  }
  return params;
}

function dedupe(values: string[]): string[] {
  return [...new Set(values)];
}

/** True when a stored token is expired, or close enough that requesting would fail. */
function isExpired(tokens: StoredTokens, now: number): boolean {
  if (!tokens.expiresAt) return false;
  return tokens.expiresAt - EXPIRY_SKEW_MS <= now;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ── The provider ───────────────────────────────────────────────────────────

export class McpOAuth {
  private readonly serverName: string;
  private readonly resourceUrl: string;
  private readonly store: McpAuthStore;
  private readonly ui?: McpOAuthUi;
  private readonly config: McpOAuthConfig;
  private readonly staticHeaders: Record<string, string>;
  private readonly log: (message: string) => void;
  private readonly now: () => number;
  private readonly interactiveTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly net: McpNetOptions;

  private tokens?: StoredTokens;
  private registration?: ClientRegistration;
  private loaded = false;
  /** Current `Authorization` header value, kept in sync with `tokens`. */
  private header?: string;
  /** Single-flight guard: concurrent 401s share one browser sign-in. */
  private pendingAuth?: Promise<StoredTokens>;

  constructor(options: McpOAuthOptions) {
    this.serverName = options.serverName;
    this.resourceUrl = options.resourceUrl;
    this.store = options.store;
    this.ui = options.ui;
    this.config = options.oauth ?? {};
    this.staticHeaders = options.staticHeaders ?? {};
    this.log = options.log ?? (() => undefined);
    this.now = options.now ?? Date.now;
    this.interactiveTimeoutMs = options.interactiveTimeoutMs ?? DEFAULT_INTERACTIVE_TIMEOUT_MS;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.net = options.net ?? {};
  }

  /** True when the user configured their own `authorization` header. */
  get hasStaticAuthorization(): boolean {
    return Object.keys(this.staticHeaders).some((key) => key.toLowerCase() === 'authorization');
  }

  get enabled(): boolean {
    return this.config.disabled !== true && !this.hasStaticAuthorization;
  }

  /** `Authorization: Bearer …` for the next request, once a token is known. */
  get authorizationHeader(): string | undefined {
    return this.header;
  }

  get isSignedIn(): boolean {
    return Boolean(this.header);
  }

  /** Load persisted tokens without touching the network. Safe to call often. */
  async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    const stored = await this.store.get(this.tokensKey());
    if (!stored) return;
    try {
      const parsed = JSON.parse(stored) as StoredTokens;
      if (parsed?.accessToken) {
        this.tokens = parsed;
        // A stored token that is already (nearly) expired is not offered to the
        // server: the 401 that follows starts the refresh path instead.
        this.header = isExpired(parsed, this.now()) ? undefined : `Bearer ${parsed.accessToken}`;
      }
    } catch {
      await this.store.delete(this.tokensKey());
    }
  }

  /**
   * Called after a 401. Refreshes with a stored refresh token when possible and
   * otherwise runs the interactive sign-in.
   */
  async authenticate(challengeHeader?: string): Promise<void> {
    await this.load();
    if (this.tokens && (await this.tryRefresh(this.tokens))) return;

    const tokens = await this.pendingAuthorizationOrStart(challengeHeader);
    this.tokens = tokens;
    this.header = `Bearer ${tokens.accessToken}`;
  }

  /** Drop the tokens (and, optionally, the dynamic client registration). */
  async signOut(options: { forgetClient?: boolean } = {}): Promise<void> {
    this.tokens = undefined;
    this.header = undefined;
    this.loaded = true;
    await this.store.delete(this.tokensKey());
    if (options.forgetClient) {
      this.registration = undefined;
      await this.store.delete(this.clientKey());
    }
    this.log(`MCP "${this.serverName}": signed out`);
  }

  // ── token lifecycle ──────────────────────────────────────────────────────

  /** Refresh in place; returns true on success and never throws. */
  private async tryRefresh(tokens: StoredTokens): Promise<boolean> {
    if (!tokens.refreshToken) return false;
    try {
      const refreshed = await this.refresh(tokens);
      this.tokens = refreshed;
      this.header = `Bearer ${refreshed.accessToken}`;
      return true;
    } catch (err) {
      this.log(`MCP "${this.serverName}": refresh failed — ${errorMessage(err)}`);
      return false;
    }
  }

  private pendingAuthorizationOrStart(challengeHeader?: string): Promise<StoredTokens> {
    if (this.pendingAuth) return this.pendingAuth;
    const run = this.runInteractive(challengeHeader).finally(() => {
      this.pendingAuth = undefined;
    });
    this.pendingAuth = run;
    return run;
  }

  private async refresh(tokens: StoredTokens): Promise<StoredTokens> {
    const registration = await this.resolveRegistration(tokens.issuer, undefined);
    const params: Record<string, string> = {
      grant_type: 'refresh_token',
      refresh_token: tokens.refreshToken as string,
      resource: tokens.resource,
    };
    const res = await this.tokenRequest(registration, params);
    return this.toStoredTokens(res, registration, tokens.resource);
  }

  private toStoredTokens(
    payload: any,
    registration: ClientRegistration,
    resource: string,
  ): StoredTokens {
    const accessToken = payload?.access_token;
    if (!accessToken || typeof accessToken !== 'string') {
      throw new McpOAuthError('token', `MCP "${this.serverName}": token endpoint returned no access_token`);
    }
    const expiresIn = Number(payload.expires_in);
    const tokens: StoredTokens = {
      accessToken,
      refreshToken: typeof payload.refresh_token === 'string' ? payload.refresh_token : undefined,
      expiresAt: Number.isFinite(expiresIn) && expiresIn > 0 ? this.now() + expiresIn * 1000 : undefined,
      scope: typeof payload.scope === 'string' ? payload.scope : undefined,
      resource,
      issuer: registration.issuer,
    };
    return tokens;
  }

  // ── interactive flow ────────────────────────────────────────────────────

  private async runInteractive(challengeHeader?: string): Promise<StoredTokens> {
    await this.loadRegistration();
    const resource = await this.discoverResource(challengeHeader);
    const server = await this.resolveAuthorizationServer(resource.authorizationServers);
    const scopes = this.requestedScopes(resource.scopes);

    const task = async (isCancelled: () => boolean): Promise<StoredTokens> => {
      const callback = await this.startCallbackServer();
      try {
        const redirectUri = `http://127.0.0.1:${callback.port}/callback`;
        const registration = await this.resolveRegistration(server.issuer, redirectUri, server, scopes);
        const { verifier, challenge, method } = createPkcePair();
        const state = base64Url(randomBytes(16));
        const authorizeUrl = buildAuthorizationUrl({
          endpoint: registration.server.authorization_endpoint,
          clientId: registration.clientId,
          redirectUri,
          state,
          challenge,
          method,
          scope: registration.scopes.join(' '),
          resource: resource.resource,
        });

        // Start listening before the browser can possibly reach the callback.
        const codePromise = this.waitForCallback(callback, state, isCancelled);

        this.log(`MCP "${this.serverName}": authorization server ${registration.issuer}`);
        this.ui?.info(`MCP "${this.serverName}": complete the sign-in in your browser.`);
        let opened = false;
        try {
          opened = await (this.ui?.openBrowser(authorizeUrl) ?? Promise.resolve(false));
        } catch {
          opened = false;
        }
        if (!opened) {
          this.ui?.info(
            `MCP "${this.serverName}": open this URL in a browser to sign in — ${authorizeUrl}`,
          );
        }

        const code = await codePromise;
        const res = await this.tokenRequest(registration, {
          grant_type: 'authorization_code',
          code,
          redirect_uri: redirectUri,
          code_verifier: verifier,
          resource: resource.resource,
        });
        const tokens = this.toStoredTokens(res, registration, resource.resource);
        await this.persist(tokens);
        this.ui?.info(`MCP "${this.serverName}": signed in.`);
        return tokens;
      } finally {
        await callback.close();
      }
    };

    const title = `MCP: signing in to "${this.serverName}"`;
    const tokens = this.ui
      ? await this.ui.progress(title, task)
      : await task(() => false);
    return tokens;
  }

  private async persist(tokens: StoredTokens): Promise<void> {
    this.tokens = tokens;
    this.header = `Bearer ${tokens.accessToken}`;
    await this.store.set(this.tokensKey(), JSON.stringify(tokens));
  }

  /** Protected resource metadata, with a 401 challenge preferred over guessing. */
  private async discoverResource(
    challengeHeader?: string,
  ): Promise<{ resource: string; authorizationServers: string[]; scopes: string[] }> {
    const challenge = parseWwwAuthenticate(challengeHeader);
    const fallbackResource = stripHash(this.resourceUrl);
    const candidates: string[] = [];
    if (challenge.resource_metadata && isHttpUrl(challenge.resource_metadata)) {
      candidates.push(challenge.resource_metadata);
    }
    candidates.push(...protectedResourceMetadataUrls(fallbackResource));

    for (const url of dedupe(candidates)) {
      const res = await this.tryJson(url);
      if (!res || res.status !== 200 || !res.json) continue;
      const metadata = res.json as ProtectedResourceMetadata;
      const servers = Array.isArray(metadata.authorization_servers)
        ? metadata.authorization_servers.filter((value) => typeof value === 'string')
        : [];
      if (servers.length === 0) continue;
      return {
        resource: typeof metadata.resource === 'string' ? metadata.resource : fallbackResource,
        authorizationServers: servers,
        scopes: Array.isArray(metadata.scopes_supported) ? metadata.scopes_supported : [],
      };
    }

    // No protected-resource metadata: MCP spec §2.3.1 falls back to treating
    // the endpoint's origin as the authorization server.
    this.log(`MCP "${this.serverName}": no protected resource metadata, using the endpoint origin`);
    return {
      resource: fallbackResource,
      authorizationServers: [new URL(fallbackResource).origin],
      scopes: challenge.scope ? challenge.scope.split(/\s+/).filter(Boolean) : [],
    };
  }

  private async resolveAuthorizationServer(issuers: string[]): Promise<AuthorizationServerMetadata> {
    let lastError: unknown;
    for (const issuer of issuers) {
      for (const url of authorizationServerMetadataUrls(issuer)) {
        const res = await this.tryJson(url);
        if (!res || res.status !== 200 || !res.json) continue;
        const metadata = res.json as AuthorizationServerMetadata;
        if (!metadata.authorization_endpoint || !metadata.token_endpoint) continue;
        return { ...metadata, issuer: metadata.issuer ?? issuer };
      }
      lastError = new McpOAuthError(
        'discovery',
        `MCP "${this.serverName}": no authorization server metadata at ${issuer}`,
      );
    }
    throw (
      lastError ??
      new McpOAuthError('discovery', `MCP "${this.serverName}": the server advertises no authorization server`)
    );
  }

  /** Reuse a persisted registration, re-register when the loopback port moved. */
  private async resolveRegistration(
    issuer: string,
    redirectUri: string | undefined,
    server?: AuthorizationServerMetadata,
    scopes: string[] = [],
  ): Promise<ClientRegistration> {
    if (this.config.clientId) {
      const pinned: ClientRegistration = {
        issuer,
        clientId: this.config.clientId,
        clientSecret: this.config.clientSecret,
        tokenEndpointAuthMethod: this.config.clientSecret ? 'client_secret_basic' : 'none',
        redirectUri: redirectUri ?? this.registration?.redirectUri ?? '',
        scopes: scopes.length > 0 ? scopes : this.registration?.scopes ?? [],
        server: server ?? this.registration?.server ?? (await this.resolveAuthorizationServer([issuer])),
        registeredAt: this.now(),
      };
      this.registration = pinned;
      return pinned;
    }

    await this.loadRegistration();
    const reusable =
      this.registration &&
      this.registration.issuer === issuer &&
      redirectUri !== undefined &&
      this.registration.redirectUri === redirectUri &&
      Boolean(this.registration.server?.token_endpoint);
    if (reusable) return this.registration as ClientRegistration;
    if (!redirectUri) {
      if (this.registration) return this.registration;
      throw new McpOAuthError(
        'registration',
        `MCP "${this.serverName}": no client registration available for ${issuer}`,
      );
    }

    const metadata = server ?? (await this.resolveAuthorizationServer([issuer]));
    const registration = await this.registerClient(metadata, redirectUri, scopes);
    this.registration = registration;
    await this.store.set(this.clientKey(), JSON.stringify(registration));
    return registration;
  }

  private async loadRegistration(): Promise<void> {
    if (this.registration) return;
    const stored = await this.store.get(this.clientKey());
    if (!stored) return;
    try {
      this.registration = JSON.parse(stored) as ClientRegistration;
    } catch {
      await this.store.delete(this.clientKey());
    }
  }

  /** RFC 7591 dynamic client registration. */
  private async registerClient(
    server: AuthorizationServerMetadata,
    redirectUri: string,
    scopes: string[],
  ): Promise<ClientRegistration> {
    if (!server.registration_endpoint) {
      throw new McpOAuthError(
        'registration',
        `MCP "${this.serverName}": ${server.issuer} does not support dynamic client registration — ` +
          'set adoCode.mcp.servers[].oauth.clientId to a pre-registered client',
      );
    }
    const supported = server.token_endpoint_auth_methods_supported ?? [];
    const authMethod: ClientRegistration['tokenEndpointAuthMethod'] = supported.includes('none') || supported.length === 0
      ? 'none'
      : supported.includes('client_secret_basic')
        ? 'client_secret_basic'
        : supported.includes('client_secret_post')
          ? 'client_secret_post'
          : 'none';

    const body: Record<string, unknown> = {
      client_name: `ADO Code (${this.serverName})`,
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: authMethod,
    };
    if (scopes.length > 0) body.scope = scopes.join(' ');
    if (authMethod === 'none') body.application_type = 'native';

    const res = await this.httpJson(server.registration_endpoint, { method: 'POST', json: body });
    const clientId = res.json?.client_id;
    if ((res.status !== 200 && res.status !== 201) || typeof clientId !== 'string') {
      throw new McpOAuthError(
        'registration',
        `MCP "${this.serverName}": dynamic client registration failed (HTTP ${res.status})`,
        { status: res.status, body: res.text.slice(0, 500), url: server.registration_endpoint },
      );
    }

    this.log(`MCP "${this.serverName}": registered client ${clientId} at ${server.issuer}`);
    return {
      issuer: server.issuer,
      clientId,
      clientSecret: typeof res.json.client_secret === 'string' ? res.json.client_secret : undefined,
      tokenEndpointAuthMethod:
        (res.json.token_endpoint_auth_method as ClientRegistration['tokenEndpointAuthMethod']) ?? authMethod,
      redirectUri,
      scopes: typeof res.json.scope === 'string' ? res.json.scope.split(/\s+/).filter(Boolean) : scopes,
      server,
      registeredAt: this.now(),
    };
  }

  private requestedScopes(advertised: string[]): string[] {
    const configured = this.config.scopes;
    if (Array.isArray(configured)) return configured;
    if (typeof configured === 'string') return configured.split(/\s+/).filter(Boolean);
    return advertised;
  }

  /** POST to the token endpoint with the registered client authentication. */
  private async tokenRequest(
    registration: ClientRegistration,
    params: Record<string, string>,
  ): Promise<any> {
    const form = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) form.set(key, value);
    if (registration.tokenEndpointAuthMethod === 'client_secret_post') {
      form.set('client_id', registration.clientId);
      if (registration.clientSecret) form.set('client_secret', registration.clientSecret);
    } else if (registration.tokenEndpointAuthMethod === 'none') {
      form.set('client_id', registration.clientId);
    }

    const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded' };
    if (registration.tokenEndpointAuthMethod === 'client_secret_basic') {
      const raw = `${encodeURIComponent(registration.clientId)}:${encodeURIComponent(registration.clientSecret ?? '')}`;
      headers.authorization = `Basic ${Buffer.from(raw).toString('base64')}`;
    }

    const res = await this.httpJson(registration.server.token_endpoint, {
      method: 'POST',
      body: form.toString(),
      headers,
    });
    if (res.status !== 200 || !res.json?.access_token) {
      const error = typeof res.json?.error === 'string' ? res.json.error : undefined;
      const description = typeof res.json?.error_description === 'string' ? res.json.error_description : undefined;
      throw new McpOAuthError(
        'token',
        `MCP "${this.serverName}": token request failed (HTTP ${res.status}${error ? ` ${error}` : ''}` +
          `${description ? `: ${description}` : ''})`,
        { status: res.status, body: res.text.slice(0, 500), url: registration.server.token_endpoint },
      );
    }
    if (typeof res.json.error === 'string') {
      throw new McpOAuthError(
        'token',
        `MCP "${this.serverName}": ${res.json.error}${res.json.error_description ? ` — ${res.json.error_description}` : ''}`,
        { status: res.status, url: registration.server.token_endpoint },
      );
    }
    return res.json;
  }

  // ── loopback redirect (RFC 8252 §7.3) ───────────────────────────────────

  private async startCallbackServer(): Promise<CallbackListener> {
    const preferred = this.config.callbackPort ?? this.registration?.redirectUri
      ?.match(/:(\d+)\/callback$/)?.[1];
    const ports = preferred ? [Number(preferred), 0] : [0];

    let lastError: unknown;
    for (const port of ports) {
      try {
        return await listenLoopback(port, this.serverName);
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError instanceof McpOAuthError
      ? lastError
      : new McpOAuthError(
          'network',
          `MCP "${this.serverName}": cannot bind a loopback callback listener — ${errorMessage(lastError)}`,
        );
  }

  private waitForCallback(
    callback: CallbackListener,
    state: string,
    isCancelled: () => boolean,
  ): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const started = this.now();
      let settled = false;
      const finish = (err?: Error, code?: string) => {
        if (settled) return;
        settled = true;
        clearInterval(tick);
        callback.onResult = undefined;
        if (err) reject(err);
        else resolve(code as string);
      };

      const tick = setInterval(() => {
        if (isCancelled()) {
          finish(new McpOAuthError('cancelled', `MCP "${this.serverName}": sign-in cancelled`));
        } else if (this.now() - started > this.interactiveTimeoutMs) {
          finish(new McpOAuthError('timeout', `MCP "${this.serverName}": sign-in timed out`));
        }
      }, 250);
      tick.unref?.();

      callback.onResult = (result) => {
        if (result.state !== state) {
          this.log(`MCP "${this.serverName}": ignoring callback with mismatched state`);
          return;
        }
        if (result.error) {
          finish(
            new McpOAuthError(
              'authorization',
              `MCP "${this.serverName}": ${result.error}${result.errorDescription ? ` — ${result.errorDescription}` : ''}`,
            ),
          );
          return;
        }
        if (!result.code) {
          finish(new McpOAuthError('authorization', `MCP "${this.serverName}": no authorization code returned`));
          return;
        }
        finish(undefined, result.code);
      };

      // A redirect that raced ahead of this registration is replayed here.
      if (callback.lastResult) callback.onResult(callback.lastResult);
    });
  }

  // ── HTTP plumbing ───────────────────────────────────────────────────────

  private async tryJson(url: string): Promise<HttpResponse | undefined> {
    try {
      return await this.httpJson(url, { method: 'GET' });
    } catch {
      return undefined;
    }
  }

  private httpJson(
    url: string,
    init: { method: 'GET' | 'POST'; json?: unknown; body?: string; headers?: Record<string, string> },
    redirectsLeft = 3,
  ): Promise<HttpResponse> {
    const headers: Record<string, string> = {
      accept: 'application/json',
      'user-agent': 'ado-code-mcp-oauth',
      ...(init.headers ?? {}),
    };
    let body: string | undefined;
    if (init.json !== undefined) {
      body = JSON.stringify(init.json);
      headers['content-type'] = 'application/json';
    } else if (init.body !== undefined) {
      body = init.body;
    }
    if (body !== undefined) headers['content-length'] = String(Buffer.byteLength(body));

    return new Promise<HttpResponse>((resolve, reject) => {
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        return reject(new McpOAuthError('network', `MCP "${this.serverName}": invalid URL "${url}"`, { url }));
      }
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        return reject(
          new McpOAuthError('network', `MCP "${this.serverName}": unsupported protocol "${parsed.protocol}"`, { url }),
        );
      }

      const onResponse = (res: IncomingMessage) => {
        const status = res.statusCode ?? 0;
        const location = res.headers.location;
        if (status >= 300 && status < 400 && location && redirectsLeft > 0) {
          res.resume();
          const next = new URL(location, parsed).toString();
          return resolve(this.httpJson(next, { method: 'GET', headers: init.headers }, redirectsLeft - 1));
        }
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          text += chunk;
        });
        res.on('end', () => {
          let json: any;
          try {
            json = text ? JSON.parse(text) : undefined;
          } catch {
            json = undefined;
          }
          resolve({ status, headers: res.headers, text, json });
        });
      };

      // Discovery and token requests go through the same proxy/TLS plumbing as
      // the MCP endpoint itself, so a corporate proxy covers the whole flow.
      openRequest(parsed, { method: init.method, headers }, this.net)
        .then((req) => {
          req.on('response', onResponse);
          req.setTimeout(this.requestTimeoutMs, () => {
            req.destroy(new McpOAuthError('timeout', `MCP "${this.serverName}": ${url} timed out`, { url }));
          });
          req.on('error', (err: Error) => {
            reject(
              err instanceof McpOAuthError
                ? err
                : new McpOAuthError('network', `MCP "${this.serverName}": ${url} — ${errorMessage(err)}`, { url }),
            );
          });
          if (body !== undefined) req.write(body);
          req.end();
        })
        .catch((err: unknown) => {
          reject(new McpOAuthError('network', `MCP "${this.serverName}": ${url} — ${errorMessage(err)}`, { url }));
        });
    });
  }

  private tokensKey(): string {
    return `mcp.oauth.tokens.${this.serverName}`;
  }

  private clientKey(): string {
    return `mcp.oauth.client.${this.serverName}`;
  }
}

// ── authorization URL ─────────────────────────────────────────────────────

export function buildAuthorizationUrl(params: {
  endpoint: string;
  clientId: string;
  redirectUri: string;
  state: string;
  challenge: string;
  method: string;
  scope?: string;
  resource?: string;
}): string {
  const url = new URL(params.endpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', params.clientId);
  url.searchParams.set('redirect_uri', params.redirectUri);
  url.searchParams.set('state', params.state);
  url.searchParams.set('code_challenge', params.challenge);
  url.searchParams.set('code_challenge_method', params.method);
  if (params.scope) url.searchParams.set('scope', params.scope);
  // RFC 8707 — binds the issued token to this MCP server (audience).
  if (params.resource) url.searchParams.set('resource', params.resource);
  return url.toString();
}

// ── loopback listener ─────────────────────────────────────────────────────

export interface CallbackResult {
  code?: string;
  state?: string;
  error?: string;
  errorDescription?: string;
}

export interface CallbackListener {
  port: number;
  onResult?: (result: CallbackResult) => void;
  /** The most recent callback, kept so an early redirect cannot be missed. */
  lastResult?: CallbackResult;
  close(): Promise<void>;
}

const CALLBACK_PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>ADO Code</title>
<style>body{font-family:system-ui,sans-serif;margin:4rem auto;max-width:32rem;text-align:center;color:#1f2328}
code{background:#f6f8fa;padding:.15rem .35rem;border-radius:4px}</style></head>
<body><h2>ADO Code</h2><p id="m">Sign-in received. You can close this tab and return to VS Code.</p>
<script>const m=document.getElementById('m');const e=new URLSearchParams(location.search).get('error');
if(e){m.textContent='Sign-in failed: '+e+'. Return to VS Code for details.'}</script></body></html>`;

/** Bind 127.0.0.1:<port> and serve the OAuth redirect on `/callback`. */
export function listenLoopback(port: number, serverName: string): Promise<CallbackListener> {
  return new Promise((resolve, reject) => {
    const sockets = new Set<Socket>();
    const listener: CallbackListener = {
      port: 0,
      close: async () => {
        for (const socket of sockets) socket.destroy();
        sockets.clear();
        await new Promise<void>((done) => server.close(() => done()));
      },
    };

    const server: Server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname !== '/callback') {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('not found');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', connection: 'close' });
      res.end(CALLBACK_PAGE);
      const result: CallbackResult = {
        code: url.searchParams.get('code') ?? undefined,
        state: url.searchParams.get('state') ?? undefined,
        error: url.searchParams.get('error') ?? undefined,
        errorDescription: url.searchParams.get('error_description') ?? undefined,
      };
      listener.lastResult = result;
      listener.onResult?.(result);
    });

    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    server.once('error', (err: NodeJS.ErrnoException) => {
      reject(
        new McpOAuthError(
          'network',
          `MCP "${serverName}": cannot listen on 127.0.0.1:${port} — ${err.message}`,
        ),
      );
    });
    server.listen(port, '127.0.0.1', () => {
      listener.port = (server.address() as AddressInfo).port;
      resolve(listener);
    });
  });
}

function stripHash(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return url;
  }
}

function isHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

/** Default UI: no notification, no browser — used by tests and headless hosts. */
export const silentOAuthUi: McpOAuthUi = {
  openBrowser: async () => false,
  progress: async (_title, task) => task(() => false),
  info: () => undefined,
};
