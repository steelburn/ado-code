import * as assert from 'assert';
import { createHash } from 'crypto';
import * as http from 'http';
import { AddressInfo, Socket } from 'net';
import { McpClient } from '../../../services/mcp/McpClient';
import type { McpServerConfig } from '../../../services/mcp/types';
import {
  McpOAuth,
  McpOAuthError,
  authorizationServerMetadataUrls,
  base64Url,
  buildAuthorizationUrl,
  createPkcePair,
  parseWwwAuthenticate,
  protectedResourceMetadataUrls,
  type McpAuthStore,
  type McpOAuthUi,
} from '../../../services/mcp/McpAuth';

// ── fixtures ──────────────────────────────────────────────────────────────

function memoryStore(): McpAuthStore & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    get: async (key) => data.get(key),
    set: async (key, value) => {
      data.set(key, value);
    },
    delete: async (key) => {
      data.delete(key);
    },
  };
}

interface RegisteredCode {
  challenge: string;
  redirectUri: string;
  clientId: string;
}

interface AuthServer {
  baseUrl: string;
  registrations: number;
  authorizations: number;
  tokenGrants: string[];
  /** `Authorization` header seen by the protected MCP endpoint. */
  bearerSeen: string[];
  codes: Map<string, RegisteredCode>;
  /** Make the currently issued access tokens stop working (401 → refresh path). */
  invalidateTokens(): void;
  close(): Promise<void>;
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      data += chunk;
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function json(res: http.ServerResponse, status: number, payload: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(payload));
}

/**
 * A mock OAuth 2.1 authorization server *and* the protected MCP endpoint behind
 * it: PRM metadata, AS metadata, dynamic registration, an authorize endpoint
 * that really validates PKCE, a token endpoint with the refresh grant, and a
 * `/mcp` endpoint that answers 401 with a `WWW-Authenticate` challenge until a
 * valid bearer token arrives.
 */
async function startAuthServer(
  options: { protectedResourceMetadata?: boolean; registrationEndpoint?: boolean } = {},
): Promise<AuthServer> {
  const codes = new Map<string, RegisteredCode>();
  const validTokens = new Set<string>();
  const refreshTokens = new Map<string, number>();
  const issuedClients = new Set<string>();
  let registrationCount = 0;
  let authorizationCount = 0;
  const tokenGrants: string[] = [];
  const bearerSeen: string[] = [];
  let tokenSerial = 0;
  const sockets = new Set<Socket>();

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');

    void readBody(req).then((raw) => {
      // ── protected resource metadata ────────────────────────────────────
      if (req.method === 'GET' && url.pathname === '/.well-known/oauth-protected-resource/mcp') {
        if (options.protectedResourceMetadata === false) {
          res.writeHead(404).end();
          return;
        }
        json(res, 200, {
          resource: `${baseUrl}/mcp`,
          authorization_servers: [baseUrl],
          scopes_supported: ['mcp.read', 'mcp.write'],
          bearer_methods_supported: ['header'],
        });
        return;
      }

      // ── authorization server metadata ──────────────────────────────────
      if (req.method === 'GET' && url.pathname === '/.well-known/oauth-authorization-server') {
        json(res, 200, {
          issuer: baseUrl,
          authorization_endpoint: `${baseUrl}/authorize`,
          token_endpoint: `${baseUrl}/token`,
          registration_endpoint: options.registrationEndpoint === false ? undefined : `${baseUrl}/register`,
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none'],
          scopes_supported: ['mcp.read', 'mcp.write'],
        });
        return;
      }

      // ── dynamic client registration (RFC 7591) ─────────────────────────
      if (req.method === 'POST' && url.pathname === '/register') {
        registrationCount += 1;
        const body = raw ? JSON.parse(raw) : {};
        const redirectUris: string[] = body.redirect_uris ?? [];
        if (!Array.isArray(redirectUris) || redirectUris.length !== 1) {
          json(res, 400, { error: 'invalid_redirect_uri' });
          return;
        }
        if (!redirectUris[0].startsWith('http://127.0.0.1:')) {
          json(res, 400, { error: 'invalid_redirect_uri' });
          return;
        }
        const clientId = `client-${registrationCount}`;
        issuedClients.add(clientId);
        json(res, 201, {
          client_id: clientId,
          client_id_issued_at: Math.floor(Date.now() / 1000),
          redirect_uris: redirectUris,
          token_endpoint_auth_method: 'none',
          grant_types: body.grant_types,
          scope: body.scope,
        });
        return;
      }

      // ── authorization endpoint ─────────────────────────────────────────
      if (req.method === 'GET' && url.pathname === '/authorize') {
        const clientId = url.searchParams.get('client_id') ?? '';
        const redirectUri = url.searchParams.get('redirect_uri') ?? '';
        const challenge = url.searchParams.get('code_challenge') ?? '';
        const method = url.searchParams.get('code_challenge_method') ?? '';
        const state = url.searchParams.get('state') ?? '';
        if (!issuedClients.has(clientId) || !redirectUri) {
          // Real authorization servers bounce the error back to the client.
          if (redirectUri) {
            const failure = new URL(redirectUri);
            failure.searchParams.set('error', 'invalid_client');
            failure.searchParams.set('error_description', 'unregistered client');
            failure.searchParams.set('state', state);
            res.writeHead(302, { location: failure.toString() }).end();
            return;
          }
          res.writeHead(400).end('invalid_client');
          return;
        }
        if (url.searchParams.get('response_type') !== 'code' || method !== 'S256' || !challenge) {
          res.writeHead(400).end('pkce_required');
          return;
        }
        if (url.searchParams.get('resource') !== `${baseUrl}/mcp`) {
          res.writeHead(400).end('resource_indicator_required');
          return;
        }
        authorizationCount += 1;
        const code = `code-${authorizationCount}`;
        codes.set(code, { challenge, redirectUri, clientId });
        const location = new URL(redirectUri);
        location.searchParams.set('code', code);
        location.searchParams.set('state', state);
        res.writeHead(302, { location: location.toString() }).end();
        return;
      }

      // ── token endpoint ─────────────────────────────────────────────────
      if (req.method === 'POST' && url.pathname === '/token') {
        const form = new URLSearchParams(raw);
        const grant = form.get('grant_type') ?? '';
        tokenGrants.push(grant);

        if (grant === 'authorization_code') {
          const code = codes.get(form.get('code') ?? '');
          if (!code) {
            json(res, 400, { error: 'invalid_grant', error_description: 'unknown code' });
            return;
          }
          const verifier = form.get('code_verifier') ?? '';
          const computed = base64Url(createHash('sha256').update(verifier).digest());
          if (computed !== code.challenge) {
            json(res, 400, { error: 'invalid_grant', error_description: 'pkce mismatch' });
            return;
          }
          if (form.get('redirect_uri') !== code.redirectUri) {
            json(res, 400, { error: 'invalid_grant', error_description: 'redirect_uri mismatch' });
            return;
          }
          codes.delete(form.get('code') ?? '');
          tokenSerial += 1;
          const accessToken = `at-${tokenSerial}`;
          validTokens.add(accessToken);
          refreshTokens.set(`rt-${tokenSerial}`, tokenSerial);
          json(res, 200, {
            access_token: accessToken,
            refresh_token: `rt-${tokenSerial}`,
            token_type: 'Bearer',
            expires_in: 3600,
            scope: 'mcp.read',
          });
          return;
        }

        if (grant === 'refresh_token') {
          const refresh = form.get('refresh_token') ?? '';
          if (!refreshTokens.has(refresh)) {
            json(res, 400, { error: 'invalid_grant' });
            return;
          }
          tokenSerial += 1;
          const accessToken = `at-${tokenSerial}`;
          validTokens.add(accessToken);
          json(res, 200, {
            access_token: accessToken,
            refresh_token: refresh,
            token_type: 'Bearer',
            expires_in: 3600,
          });
          return;
        }

        json(res, 400, { error: 'unsupported_grant_type' });
        return;
      }

      // ── protected MCP endpoint ─────────────────────────────────────────
      if (url.pathname === '/mcp') {
        const header = String(req.headers.authorization ?? '');
        bearerSeen.push(header);
        const token = header.replace(/^Bearer\s+/i, '');
        if (!validTokens.has(token)) {
          res
            .writeHead(401, {
              'content-type': 'application/json',
              'www-authenticate': `Bearer realm="mcp", resource_metadata="${baseUrl}/.well-known/oauth-protected-resource/mcp", scope="mcp.read"`,
            })
            .end(JSON.stringify({ error: 'invalid_token' }));
          return;
        }
        if (req.method === 'DELETE') {
          res.writeHead(204).end();
          return;
        }
        const message = raw ? JSON.parse(raw) : {};
        if (message.id === undefined) {
          res.writeHead(202).end();
          return;
        }
        if (message.method === 'initialize') {
          json(
            res,
            200,
            {
              jsonrpc: '2.0',
              id: message.id,
              result: {
                protocolVersion: '2024-11-05',
                capabilities: { tools: {} },
                serverInfo: { name: 'outsystems-mock', version: '1.0.0' },
              },
            },
            { 'mcp-session-id': 'session-1' },
          );
          return;
        }
        if (message.method === 'tools/list') {
          json(res, 200, {
            jsonrpc: '2.0',
            id: message.id,
            result: {
              tools: [{ name: 'ping', description: 'Ping', inputSchema: { type: 'object', properties: {} } }],
            },
          });
          return;
        }
        json(res, 200, { jsonrpc: '2.0', id: message.id, result: {} });
        return;
      }

      res.writeHead(404).end();
    });
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    baseUrl,
    get registrations() {
      return registrationCount;
    },
    get authorizations() {
      return authorizationCount;
    },
    tokenGrants,
    bearerSeen,
    codes,
    invalidateTokens: () => validTokens.clear(),
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** A browser stand-in: follow the authorize redirect into the loopback listener. */
function browserUi(seen: string[], rewrite?: (url: string) => string): McpOAuthUi {
  return {
    openBrowser: async (url) => {
      seen.push(url);
      const target = rewrite ? rewrite(url) : url;
      void visit(target);
      return true;
    },
    progress: async (_title, task) => task(() => false),
    info: () => undefined,
  };
}

function visit(url: string, hops = 5): Promise<void> {
  return new Promise<void>((resolve) => {
    const req = http.get(url, (res) => {
      const status = res.statusCode ?? 0;
      const location = res.headers.location;
      res.resume();
      if (status >= 300 && status < 400 && location && hops > 0) {
        visit(new URL(location, url).toString(), hops - 1).then(resolve, () => resolve());
        return;
      }
      res.on('end', () => resolve());
      if (res.readableEnded) resolve();
    });
    req.on('error', () => resolve());
  });
}

function oauthFor(
  server: AuthServer,
  store: McpAuthStore,
  extra: { clientId?: string; scopes?: string[]; disabled?: boolean } = {},
  ui?: McpOAuthUi,
): McpOAuth {
  return new McpOAuth({
    serverName: 'outsystems',
    resourceUrl: `${server.baseUrl}/mcp`,
    store,
    ui: ui ?? browserUi([]),
    oauth: extra,
    log: () => undefined,
    interactiveTimeoutMs: 8000,
  });
}

function configFor(server: AuthServer, oauth?: McpServerConfig['oauth']): McpServerConfig {
  return { name: 'outsystems', url: `${server.baseUrl}/mcp`, type: 'http', timeout: 5000, oauth };
}

// ── pure helpers ──────────────────────────────────────────────────────────

suite('MCP OAuth helpers', () => {
  test('parseWwwAuthenticate extracts resource_metadata and scope', () => {
    const params = parseWwwAuthenticate(
      'Bearer realm="mcp", resource_metadata="https://h/.well-known/oauth-protected-resource/mcp", scope="a b"',
    );
    assert.strictEqual(params.resource_metadata, 'https://h/.well-known/oauth-protected-resource/mcp');
    assert.strictEqual(params.scope, 'a b');
  });

  test('protectedResourceMetadataUrls inserts the well-known segment before the path', () => {
    const urls = protectedResourceMetadataUrls('https://h.example/mcp');
    assert.deepStrictEqual(urls, [
      'https://h.example/.well-known/oauth-protected-resource/mcp',
      'https://h.example/.well-known/oauth-protected-resource',
    ]);
  });

  test('authorizationServerMetadataUrls covers RFC 8414 and OIDC discovery', () => {
    const urls = authorizationServerMetadataUrls('https://h.example/auth');
    assert.ok(urls.includes('https://h.example/.well-known/oauth-authorization-server/auth'));
    assert.ok(urls.includes('https://h.example/.well-known/oauth-authorization-server'));
    assert.ok(urls.includes('https://h.example/.well-known/openid-configuration/auth'));
  });

  test('createPkcePair produces an S256 challenge over a 43-char verifier', () => {
    const { verifier, challenge, method } = createPkcePair();
    assert.strictEqual(method, 'S256');
    assert.strictEqual(verifier.length, 43);
    assert.strictEqual(challenge, base64Url(createHash('sha256').update(verifier).digest()));
    assert.notStrictEqual(createPkcePair().verifier, verifier);
  });

  test('buildAuthorizationUrl carries PKCE, state and the RFC 8707 resource', () => {
    const url = new URL(
      buildAuthorizationUrl({
        endpoint: 'https://as.example/authorize',
        clientId: 'client-1',
        redirectUri: 'http://127.0.0.1:1234/callback',
        state: 'st',
        challenge: 'ch',
        method: 'S256',
        scope: 'mcp.read',
        resource: 'https://h.example/mcp',
      }),
    );
    assert.strictEqual(url.searchParams.get('response_type'), 'code');
    assert.strictEqual(url.searchParams.get('code_challenge_method'), 'S256');
    assert.strictEqual(url.searchParams.get('state'), 'st');
    assert.strictEqual(url.searchParams.get('resource'), 'https://h.example/mcp');
    assert.strictEqual(url.searchParams.get('scope'), 'mcp.read');
  });
});

// ── end to end against the mock authorization server ──────────────────────

suite('MCP OAuth 2.1 flow', () => {
  test('a 401 challenge drives discovery → registration → PKCE → bearer token', async () => {
    const server = await startAuthServer();
    try {
      const store = memoryStore();
      const seen: string[] = [];
      const auth = oauthFor(server, store, {}, browserUi(seen));
      const client = new McpClient(configFor(server), { auth });

      await client.connect();

      assert.strictEqual(server.registrations, 1, 'one dynamic client registration');
      assert.strictEqual(server.authorizations, 1, 'one browser authorization');
      assert.strictEqual(server.tokenGrants[0], 'authorization_code');
      assert.strictEqual(server.tokenGrants.at(-1), 'authorization_code');
      assert.ok(auth.isSignedIn, 'a token is loaded after sign-in');

      const tools = await client.listTools();
      assert.deepStrictEqual(
        tools.map((tool) => tool.name),
        ['ping'],
      );
      assert.ok(
        server.bearerSeen.some((header) => header === 'Bearer at-1'),
        `expected a bearer token, saw ${JSON.stringify(server.bearerSeen)}`,
      );

      const authorizeUrl = new URL(seen[0]);
      assert.strictEqual(authorizeUrl.searchParams.get('redirect_uri')?.startsWith('http://127.0.0.1:'), true);
      assert.strictEqual(authorizeUrl.searchParams.get('code_challenge_method'), 'S256');
      assert.strictEqual(authorizeUrl.searchParams.get('resource'), `${server.baseUrl}/mcp`);

      await client.disconnect();
    } finally {
      await server.close();
    }
  });

  test('tokens and the client registration persist, so a fresh session skips the browser', async () => {
    const server = await startAuthServer();
    try {
      const store = memoryStore();
      const first = new McpClient(configFor(server), { auth: oauthFor(server, store, {}, browserUi([])) });
      await first.connect();
      await first.disconnect();
      assert.strictEqual(server.registrations, 1);

      const seen: string[] = [];
      const second = new McpClient(configFor(server), { auth: oauthFor(server, store, {}, browserUi(seen)) });
      await second.connect();
      assert.strictEqual(server.authorizations, 1, 'no second browser sign-in');
      assert.strictEqual(seen.length, 0, 'the browser was not opened again');
      assert.strictEqual(server.registrations, 1, 'the stored registration was reused');
      await second.disconnect();
    } finally {
      await server.close();
    }
  });

  test('a 401 with an expired token refreshes instead of re-running the browser flow', async () => {
    const server = await startAuthServer();
    try {
      const store = memoryStore();
      const auth = oauthFor(server, store);
      const client = new McpClient(configFor(server), { auth });
      await client.connect();
      assert.strictEqual(server.authorizations, 1);

      server.invalidateTokens();
      const tools = await client.listTools();

      assert.deepStrictEqual(
        tools.map((tool) => tool.name),
        ['ping'],
      );
      assert.strictEqual(server.tokenGrants.at(-1), 'refresh_token');
      assert.strictEqual(server.authorizations, 1, 'still a single browser sign-in');
      assert.ok(
        server.bearerSeen.some((header) => header === 'Bearer at-2'),
        `expected the refreshed token, saw ${JSON.stringify(server.bearerSeen)}`,
      );
      await client.disconnect();
    } finally {
      await server.close();
    }
  });

  test('a fresh session with only a refresh token reuses the stored registration', async () => {
    const server = await startAuthServer();
    try {
      const store = memoryStore();
      const first = new McpClient(configFor(server), { auth: oauthFor(server, store) });
      await first.connect();
      await first.disconnect();

      // Simulate an expired access token: keep the refresh token, drop the rest.
      const key = 'mcp.oauth.tokens.outsystems';
      const stored = JSON.parse(store.data.get(key) as string);
      store.data.set(key, JSON.stringify({ ...stored, expiresAt: Date.now() - 1000 }));
      server.invalidateTokens();

      const seen: string[] = [];
      const second = new McpClient(configFor(server), { auth: oauthFor(server, store, {}, browserUi(seen)) });
      await second.connect();

      assert.strictEqual(seen.length, 0, 'no browser round-trip');
      assert.strictEqual(server.registrations, 1);
      assert.ok(server.tokenGrants.includes('refresh_token'));
      await second.disconnect();
    } finally {
      await server.close();
    }
  });

  test('a callback with a mismatched state is ignored, the real one still completes', async () => {
    const server = await startAuthServer();
    try {
      const store = memoryStore();
      const ui = browserUi([], (url) => {
        // A forged redirect_uri that lands on the loopback listener with a
        // different state, followed by the genuine one.
        const forged = new URL(url);
        const callback = new URL(forged.searchParams.get('redirect_uri') as string);
        callback.searchParams.set('code', 'attacker-code');
        callback.searchParams.set('state', 'not-the-state');
        void visit(callback.toString());
        return url;
      });
      const auth = oauthFor(server, store, {}, ui);
      const client = new McpClient(configFor(server), { auth });
      await client.connect();
      assert.strictEqual(server.authorizations, 1);
      assert.ok(auth.isSignedIn);
      await client.disconnect();
    } finally {
      await server.close();
    }
  });

  test('falls back to the endpoint origin when the server has no resource metadata', async () => {
    const server = await startAuthServer({ protectedResourceMetadata: false });
    try {
      const store = memoryStore();
      const seen: string[] = [];
      const client = new McpClient(configFor(server), { auth: oauthFor(server, store, {}, browserUi(seen)) });

      // The mock AS metadata lives on the endpoint origin, so the RFC 9728
      // fallback (origin as authorization server) still completes the flow.
      await client.connect();
      assert.strictEqual(server.registrations, 1, 'discovery found the authorization server');
      assert.strictEqual(seen.length, 1, 'the browser flow ran once');
      await client.disconnect();
    } finally {
      await server.close();
    }
  });

  test('signOut clears the stored tokens', async () => {
    const server = await startAuthServer();
    try {
      const store = memoryStore();
      const auth = oauthFor(server, store);
      const client = new McpClient(configFor(server), { auth });
      await client.connect();
      assert.ok(store.data.has('mcp.oauth.tokens.outsystems'));

      await auth.signOut();
      assert.strictEqual(auth.isSignedIn, false);
      assert.strictEqual(store.data.has('mcp.oauth.tokens.outsystems'), false);
      assert.ok(store.data.has('mcp.oauth.client.outsystems'), 'the registration is kept');
      await client.disconnect();
    } finally {
      await server.close();
    }
  });

  test('a pre-registered clientId skips dynamic registration', async () => {
    const server = await startAuthServer();
    try {
      // The mock only accepts client ids it issued, so the pinned id is
      // rejected — the point is that no registration call was made.
      const store = memoryStore();
      const auth = oauthFor(server, store, { clientId: 'pre-registered' });
      await assert.rejects(
        () => auth.authenticate(),
        (err: Error) => /invalid_client/.test(err.message),
      );
      assert.strictEqual(server.registrations, 0, 'no dynamic registration attempted');
    } finally {
      await server.close();
    }
  });

  test('a static Authorization header disables the OAuth flow', async () => {
    const server = await startAuthServer();
    try {
      const config: McpServerConfig = {
        ...configFor(server),
        headers: { Authorization: 'Bearer not-a-token' },
      };
      const store = memoryStore();
      const auth = new McpOAuth({
        serverName: 'outsystems',
        resourceUrl: `${server.baseUrl}/mcp`,
        store,
        ui: browserUi([]),
        staticHeaders: config.headers,
        interactiveTimeoutMs: 2000,
      });
      const client = new McpClient(config, { auth });

      assert.strictEqual(auth.enabled, false, 'a static header wins over the flow');
      await assert.rejects(
        () => client.connect(),
        (err: Error) => /MCP HTTP 401/.test(err.message),
        'the static token is used verbatim, no sign-in is attempted',
      );
      assert.strictEqual(server.registrations, 0);
    } finally {
      await server.close();
    }
  });

  test('a server without a registration endpoint and no clientId reports a clear error', async () => {
    const server = await startAuthServer({ registrationEndpoint: false });
    try {
      const store = memoryStore();
      const auth = oauthFor(server, store);
      await assert.rejects(
        () => auth.authenticate(),
        (err: Error) =>
          err instanceof McpOAuthError &&
          err.kind === 'registration' &&
          /dynamic client registration/.test(err.message),
      );
    } finally {
      await server.close();
    }
  });
});
