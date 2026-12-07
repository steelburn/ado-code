import * as assert from 'assert';
import * as http from 'http';
import { AddressInfo } from 'net';
import { McpClient, MCP_PROTOCOL_VERSION } from '../../../services/mcp/McpClient';
import { bypassesProxy, proxyFor, resolveRedirect } from '../../../services/mcp/McpNet';
import type { McpServerConfig } from '../../../services/mcp/types';

/**
 * Transport hardening: protocol-version negotiation, redirect following,
 * session recovery, DELETE on disconnect, the standalone GET stream and proxy
 * support. Each test drives a real McpClient against a throwaway HTTP server.
 */

interface Recorded {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

type Handler = (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void;

/** Throwaway HTTP server that records every request it sees. */
class TestServer {
  readonly requests: Recorded[] = [];
  baseUrl = '';
  private server!: http.Server;
  private readonly sockets = new Set<import('net').Socket>();

  constructor(private readonly onRequest: Handler) {}

  async start(): Promise<this> {
    this.server = http.createServer((req, res) => {
      let data = '';
      req.setEncoding('utf8');
      req.on('data', (chunk: string) => {
        data += chunk;
      });
      req.on('end', () => {
        this.requests.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: data });
        try {
          this.onRequest(req, res, data);
        } catch {
          if (!res.headersSent) res.writeHead(500).end();
        }
      });
      req.on('error', () => res.destroy());
    });
    this.server.on('connection', (socket) => {
      this.sockets.add(socket);
      socket.on('close', () => this.sockets.delete(socket));
    });
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', () => resolve()));
    this.baseUrl = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  posts(method?: string): Recorded[] {
    return this.requests.filter((entry) => {
      if (entry.method !== 'POST') return false;
      if (!method) return true;
      try {
        return JSON.parse(entry.body).method === method;
      } catch {
        return false;
      }
    });
  }
}

function json(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) });
  res.end(body);
}

/** Minimal Streamable-HTTP MCP responder answering as plain JSON. */
function mcpReply(res: http.ServerResponse, message: any, protocolVersion = MCP_PROTOCOL_VERSION): void {
  if (message.method === 'initialize') {
    json(res, 200, {
      jsonrpc: '2.0',
      id: message.id,
      result: { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1.0.0' } },
    });
    return;
  }
  if (message.method === 'notifications/initialized') {
    res.writeHead(202).end();
    return;
  }
  if (message.method === 'tools/list') {
    json(res, 200, {
      jsonrpc: '2.0',
      id: message.id,
      result: { tools: [{ name: 'echo', description: 'echo', inputSchema: { type: 'object', properties: {} } }] },
    });
    return;
  }
  json(res, 200, { jsonrpc: '2.0', id: message.id, result: {} });
}

async function until(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function config(url: string, extra: Partial<McpServerConfig> = {}): McpServerConfig {
  return { name: 'transport-test', url, timeout: 5000, ...extra };
}

suite('MCP transport hardening', () => {
  test('offers the newest protocol revision and echoes the negotiated one', async () => {
    const server = await new TestServer((_req, res, body) => mcpReply(res, JSON.parse(body), '2024-11-05')).start();
    const client = new McpClient(config(`${server.baseUrl}/mcp`));

    try {
      await client.connect();
      await client.listTools();

      const initialize = server.posts('initialize')[0];
      assert.strictEqual(JSON.parse(initialize.body).params.protocolVersion, MCP_PROTOCOL_VERSION);

      const listTools = server.posts('tools/list')[0];
      assert.strictEqual(listTools.headers['mcp-protocol-version'], '2024-11-05');
    } finally {
      await client.disconnect();
      await server.stop();
    }
  });

  test('falls back to an older revision when the server rejects the newest', async () => {
    const server = await new TestServer((_req, res, body) => {
      const message = JSON.parse(body);
      const offered = message.params?.protocolVersion;
      if (message.method === 'initialize' && offered !== '2024-11-05') {
        json(res, 400, { error: 'unsupported protocol version', offered });
        return;
      }
      mcpReply(res, message, '2024-11-05');
    }).start();
    const client = new McpClient(config(`${server.baseUrl}/mcp`));

    try {
      await client.connect();
      const offered = server.posts('initialize').map((entry) => JSON.parse(entry.body).params.protocolVersion);
      assert.deepStrictEqual(offered, ['2025-06-18', '2025-03-26', '2024-11-05']);
    } finally {
      await client.disconnect();
      await server.stop();
    }
  });

  test('follows a redirect and keeps the JSON-RPC body', async () => {
    const target = await new TestServer((_req, res, body) => mcpReply(res, JSON.parse(body))).start();
    const gateway = await new TestServer((_req, res) => {
      res.writeHead(307, { location: `${target.baseUrl}/mcp` }).end();
    }).start();
    const client = new McpClient(config(`${gateway.baseUrl}/mcp`));

    try {
      await client.connect();
      const tools = await client.listTools();
      assert.strictEqual(tools.length, 1);
      assert.ok(target.posts('initialize').length === 1, 'the redirect target handled initialize');
      assert.strictEqual(JSON.parse(target.posts('initialize')[0].body).jsonrpc, '2.0');
    } finally {
      await client.disconnect();
      await target.stop();
      await gateway.stop();
    }
  });

  test('drops credentials when a redirect crosses origins', async () => {
    const target = await new TestServer((_req, res, body) => mcpReply(res, JSON.parse(body))).start();
    const gateway = await new TestServer((_req, res) => {
      res.writeHead(308, { location: `${target.baseUrl}/mcp` }).end();
    }).start();
    const client = new McpClient(
      config(`${gateway.baseUrl}/mcp`, { headers: { authorization: 'Bearer secret', 'x-tenant': 'acme' } }),
    );

    try {
      await client.connect();
      const initialize = target.posts('initialize')[0];
      assert.strictEqual(initialize.headers['authorization'], undefined);
      assert.strictEqual(initialize.headers['x-tenant'], 'acme');
    } finally {
      await client.disconnect();
      await target.stop();
      await gateway.stop();
    }
  });

  test('re-initializes and replays once when the session is gone (404)', async () => {
    let expireNext = false;
    const server = await new TestServer((_req, res, body) => {
      const message = JSON.parse(body);
      if (message.method === 'tools/list' && expireNext) {
        expireNext = false;
        json(res, 404, { jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'session not found' } });
        return;
      }
      if (message.method === 'initialize') {
        const reply = JSON.stringify({
          jsonrpc: '2.0',
          id: message.id,
          result: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1' } },
        });
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 's1' });
        res.end(reply);
        return;
      }
      mcpReply(res, message);
    }).start();
    const client = new McpClient(config(`${server.baseUrl}/mcp`));

    try {
      await client.connect();
      expireNext = true;
      const tools = await client.listTools();
      assert.strictEqual(tools.length, 1);
      assert.strictEqual(server.posts('initialize').length, 2, 'replayed the handshake');
    } finally {
      await client.disconnect();
      await server.stop();
    }
  });

  test('terminates the session on disconnect', async () => {
    const server = await new TestServer((_req, res, body) => {
      const message = JSON.parse(body);
      if (message.method === 'initialize') {
        const reply = JSON.stringify({
          jsonrpc: '2.0',
          id: message.id,
          result: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1' } },
        });
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 's9' });
        res.end(reply);
        return;
      }
      mcpReply(res, message);
    }).start();
    const client = new McpClient(config(`${server.baseUrl}/mcp`));

    try {
      await client.connect();
      await client.disconnect();
      const deletes = server.requests.filter((entry) => entry.method === 'DELETE');
      assert.strictEqual(deletes.length, 1);
      assert.strictEqual(deletes[0].headers['mcp-session-id'], 's9');
    } finally {
      await server.stop();
    }
  });

  test('subscribes to the standalone GET stream and refuses unsupported sampling', async () => {
    const server = await new TestServer((req, res, body) => {
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        res.write(
          'event: message\ndata: {"jsonrpc":"2.0","id":900,"method":"sampling/createMessage","params":{}}\n\n',
        );
        return;
      }
      mcpReply(res, JSON.parse(body));
    }).start();
    const client = new McpClient(config(`${server.baseUrl}/mcp`));

    try {
      await client.connect();
      await until(() => server.requests.some((entry) => entry.method === 'GET' && entry.url === '/mcp'));
      await until(() => server.requests.some((entry) => entry.method === 'POST' && entry.body.includes('900')));

      const answer = JSON.parse(server.requests.filter((entry) => entry.body.includes('900'))[0].body);
      assert.strictEqual(answer.id, 900);
      assert.strictEqual(answer.error.code, -32601);
    } finally {
      await client.disconnect();
      await server.stop();
    }
  });

  test('reaches an http endpoint through a proxy (absolute-form request)', async () => {
    const proxy = await new TestServer((_req, res, body) => {
      const message = body ? JSON.parse(body) : {};
      mcpReply(res, message);
    }).start();
    const client = new McpClient(config('http://mcp.example.invalid/mcp', { proxy: proxy.baseUrl }));

    try {
      await client.connect();
      const initialize = proxy.posts('initialize')[0];
      assert.strictEqual(initialize.url, 'http://mcp.example.invalid/mcp');
      assert.strictEqual(initialize.headers['host'], 'mcp.example.invalid');
    } finally {
      await client.disconnect();
      await proxy.stop();
    }
  });

  test('honours proxy bypass rules for NO_PROXY hosts', () => {
    assert.strictEqual(bypassesProxy(new URL('http://localhost:8080/mcp'), { noProxy: ['localhost'] }), true);
    assert.strictEqual(bypassesProxy(new URL('http://api.corp.local/mcp'), { noProxy: ['.corp.local'] }), true);
    assert.strictEqual(bypassesProxy(new URL('http://api.corp.local:8443/mcp'), { noProxy: ['api.corp.local:9000'] }), false);
    assert.strictEqual(bypassesProxy(new URL('https://mcp.example.com/mcp'), { noProxy: ['*'] }), true);
    assert.strictEqual(bypassesProxy(new URL('https://mcp.example.com/mcp'), { noProxy: ['other.example.com'] }), false);

    const proxied = proxyFor(new URL('https://mcp.example.com/mcp'), { proxy: 'proxy.corp:3128' });
    assert.strictEqual(proxied?.host, 'proxy.corp:3128');
    assert.strictEqual(proxyFor(new URL('https://mcp.example.com/mcp'), { proxy: '' }), undefined);
    assert.strictEqual(
      proxyFor(new URL('https://mcp.example.com/mcp'), { proxy: 'http://p:1', noProxy: ['mcp.example.com'] }),
      undefined,
    );
  });

  test('a redirect loop is capped instead of spinning', () => {
    assert.throws(() => resolveRedirect('https://a/mcp', 'https://a/mcp', 5), /redirected more than 5 times/);
    assert.strictEqual(resolveRedirect('https://a/mcp', '/next', 0), 'https://a/next');
    assert.throws(() => resolveRedirect('https://a/mcp', 'ftp://a/mcp', 0), /unsupported protocol/);
  });
});
