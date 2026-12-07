import * as assert from 'assert';
import * as http from 'http';
import { AddressInfo } from 'net';
import { McpClient, SseParser } from '../../../services/mcp/McpClient';
import { resolveMcpTransport } from '../../../services/mcp/types';
import type { McpServerConfig } from '../../../services/mcp/types';

interface RecordedRequest {
  method: string;
  url: string;
  authorization?: string;
  sessionId?: string;
  body: any;
}

type Handler = (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  body: string,
  server: http.Server,
) => void;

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

/** Start a throwaway HTTP server on a random port, run `body`, then shut it down. */
async function withServer(
  handler: Handler,
  body: (ctx: { baseUrl: string; requests: RecordedRequest[] }) => Promise<void>,
): Promise<void> {
  const requests: RecordedRequest[] = [];
  const sockets = new Set<import('net').Socket>();

  const server = http.createServer((req, res) => {
    readBody(req)
      .then((raw) => {
        // Only JSON-RPC POSTs are recorded; the client also opens a
        // standalone GET stream and sends DELETE on disconnect.
        if (req.method === 'POST') {
          requests.push({
            method: req.method ?? '',
            url: req.url ?? '',
            authorization: req.headers['authorization'] as string | undefined,
            sessionId: req.headers['mcp-session-id'] as string | undefined,
            body: raw ? JSON.parse(raw) : undefined,
          });
        }
        try {
          handler(req, res, raw, server);
        } catch {
          // A POST-shaped handler cannot answer a GET/DELETE; say so instead
          // of crashing the test process.
          if (!res.headersSent) res.writeHead(405, { allow: 'POST' }).end();
        }
      })
      .catch(() => res.destroy());
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;

  try {
    await body({ baseUrl: `http://127.0.0.1:${port}`, requests });
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function sendJson(res: http.ServerResponse, message: any, headers: Record<string, string> = {}): void {
  res.writeHead(200, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(message));
}

const TOOLS = [
  {
    name: 'echo',
    description: 'Echoes the input back',
    inputSchema: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'] },
  },
  {
    name: 'add',
    description: 'Adds two numbers',
    inputSchema: {
      type: 'object',
      properties: { a: { type: 'number' }, b: { type: 'number' } },
      required: ['a', 'b'],
    },
  },
];

/** A streamable-HTTP MCP server answering every request with a plain JSON body. */
const jsonMcpHandler: Handler = (_req, res, raw) => {
  const msg = JSON.parse(raw);
  switch (msg.method) {
    case 'initialize':
      return sendJson(res, {
        jsonrpc: '2.0',
        id: msg.id,
        result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1.0.0' } },
      }, { 'mcp-session-id': 'sess-1' });
    case 'notifications/initialized':
      res.writeHead(202);
      return res.end();
    case 'tools/list':
      return sendJson(res, { jsonrpc: '2.0', id: msg.id, result: { tools: TOOLS } });
    case 'tools/call':
      return sendJson(res, {
        jsonrpc: '2.0',
        id: msg.id,
        result: { content: [{ type: 'text', text: `echo:${msg.params.arguments.message}` }], isError: false },
      });
    default:
      return sendJson(res, { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Unknown method ${msg.method}` } });
  }
};

function httpConfig(url: string, overrides?: Partial<McpServerConfig>): McpServerConfig {
  return { name: 'remote', url, timeout: 5000, ...overrides };
}

suite('McpClient — transport resolution', () => {
  test('infers stdio from command and http from url', () => {
    assert.strictEqual(resolveMcpTransport({ name: 'a', command: 'node' }), 'stdio');
    assert.strictEqual(resolveMcpTransport({ name: 'b', url: 'https://example.com/mcp' }), 'http');
  });

  test('explicit type wins and aliases are accepted', () => {
    assert.strictEqual(resolveMcpTransport({ name: 'a', url: 'https://x/mcp', type: 'sse' }), 'sse');
    assert.strictEqual(resolveMcpTransport({ name: 'a', url: 'https://x/mcp', type: 'https' as any }), 'http');
    assert.strictEqual(resolveMcpTransport({ name: 'a', command: 'node', type: 'stdio' }), 'stdio');
  });
});

suite('McpClient — Streamable HTTP', () => {
  test('connects, lists tools and calls a tool over https-capable HTTP transport', async () => {
    await withServer(jsonMcpHandler, async ({ baseUrl, requests }) => {
      const client = new McpClient(httpConfig(`${baseUrl}/mcp`));
      assert.strictEqual(client.transport, 'http');

      await client.connect();
      assert.ok(client.isConnected);

      const tools = await client.listTools();
      assert.strictEqual(tools.length, 2);
      assert.strictEqual(tools[0].name, 'echo');

      const result = await client.callTool('echo', { message: 'hello' });
      assert.strictEqual((result.content[0] as any).text, 'echo:hello');

      const llmTools = await client.toLlmTools();
      assert.strictEqual(llmTools[0].name, 'mcp__remote__echo');

      // The session id handed out by initialize is echoed on later requests.
      assert.strictEqual(requests[0].body.method, 'initialize');
      assert.strictEqual(requests[requests.length - 1].sessionId, 'sess-1');

      await client.disconnect();
      assert.ok(!client.isConnected);
    });
  });

  test('sends configured headers with every request', async () => {
    await withServer(jsonMcpHandler, async ({ baseUrl, requests }) => {
      const client = new McpClient(
        httpConfig(`${baseUrl}/mcp`, { headers: { Authorization: 'Bearer test-token' } }),
      );
      await client.connect();
      await client.listTools(); // a fully acknowledged round trip, so the server recorded it
      await client.disconnect();

      assert.ok(requests.length >= 2, `expected at least 2 requests, got ${requests.length}`);
      for (const request of requests) {
        assert.strictEqual(request.authorization, 'Bearer test-token');
      }
    });
  });

  test('accepts a reply framed as an SSE stream', async () => {
    const sseHandler: Handler = (_req, res, raw) => {
      const msg = JSON.parse(raw);
      if (msg.method === 'notifications/initialized') {
        res.writeHead(202);
        return res.end();
      }
      const payload = JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: msg.method === 'initialize' ? { protocolVersion: '2024-11-05', capabilities: {} } : { tools: TOOLS },
      });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(': keep-alive\n\n');
      res.write(`event: message\ndata: ${payload}\n\n`);
      res.end();
    };

    await withServer(sseHandler, async ({ baseUrl }) => {
      const client = new McpClient(httpConfig(`${baseUrl}/mcp`));
      await client.connect();
      const tools = await client.listTools();
      assert.strictEqual(tools.length, 2);
      await client.disconnect();
    });
  });

  test('rejects with the HTTP status and body on an error response', async () => {
    const unauthorized: Handler = (_req, res) => {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end('{"error":"missing token"}');
    };

    await withServer(unauthorized, async ({ baseUrl }) => {
      const client = new McpClient(httpConfig(`${baseUrl}/mcp`));
      await assert.rejects(
        () => client.connect(),
        (err: Error) => {
          assert.ok(/MCP HTTP 401/.test(err.message), `Expected status in message, got: ${err.message}`);
          assert.ok(/missing token/.test(err.message), `Expected body in message, got: ${err.message}`);
          return true;
        },
      );
      await client.disconnect();
    });
  });

  test('times out when the server never answers', async () => {
    const silent: Handler = (req, res, raw, server) => {
      const method = JSON.parse(raw).method;
      if (method === 'initialize') return jsonMcpHandler(req, res, raw, server);
      if (method.startsWith('notifications/')) {
        res.writeHead(202);
        res.end();
        return;
      }
      // Never respond to tools/list — the client has to time out on its own.
    };

    await withServer(silent, async ({ baseUrl }) => {
      const client = new McpClient(httpConfig(`${baseUrl}/mcp`, { timeout: 400 }));
      await client.connect();
      await assert.rejects(
        () => client.listTools(),
        (err: Error) => {
          assert.ok(/timed out/.test(err.message), `Expected timeout, got: ${err.message}`);
          return true;
        },
      );
      await client.disconnect();
    });
  });

  test('uses TLS for an https:// endpoint', async () => {
    await withServer(jsonMcpHandler, async ({ baseUrl }) => {
      // The plain-HTTP mock cannot complete a TLS handshake — the failure proves
      // the https code path was taken instead of silently falling back to http.
      const client = new McpClient(httpConfig(baseUrl.replace('http://', 'https://') + '/mcp', { timeout: 2000 }));
      await assert.rejects(() => client.connect());
      await client.disconnect();
    });
  });
});

suite('McpClient — legacy HTTP+SSE', () => {
  test('connects through the advertised endpoint and exchanges messages', async () => {
    let stream: http.ServerResponse | undefined;
    const answer = (message: any) => {
      stream?.write(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
    };

    const sseHandler: Handler = (req, res, raw) => {
      if (req.method === 'GET') {
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        res.write('event: endpoint\ndata: /messages?sessionId=s1\n\n');
        stream = res;
        return;
      }

      const msg = JSON.parse(raw);
      res.writeHead(202);
      res.end();
      if (msg.method === 'initialize') {
        answer({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: {} } });
      } else if (msg.method === 'tools/list') {
        answer({ jsonrpc: '2.0', id: msg.id, result: { tools: TOOLS } });
      } else if (msg.method === 'tools/call') {
        answer({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'pong' }] } });
      }
    };

    await withServer(sseHandler, async ({ baseUrl }) => {
      const client = new McpClient(httpConfig(`${baseUrl}/sse`, { type: 'sse' }));
      assert.strictEqual(client.transport, 'sse');

      await client.connect();
      assert.ok(client.isConnected);

      const tools = await client.listTools();
      assert.strictEqual(tools.length, 2);

      const result = await client.callTool('echo', { message: 'ping' });
      assert.strictEqual((result.content[0] as any).text, 'pong');

      await client.disconnect();
      assert.ok(!client.isConnected);
    });
  });
});

suite('McpClient — stdio configuration errors', () => {
  test('a server without command or url is rejected with a clear message', async () => {
    const client = new McpClient({ name: 'broken', timeout: 500 });
    await assert.rejects(
      () => client.connect(),
      (err: Error) => {
        assert.ok(/command/.test(err.message), `Expected a command hint, got: ${err.message}`);
        return true;
      },
    );
  });

  test('a remote server without url is rejected with a clear message', async () => {
    const client = new McpClient({ name: 'broken', type: 'http', timeout: 500 });
    await assert.rejects(
      () => client.connect(),
      (err: Error) => {
        assert.ok(/url/.test(err.message), `Expected a url hint, got: ${err.message}`);
        return true;
      },
    );
  });
});

suite('SseParser', () => {
  test('dispatches events across chunk boundaries', () => {
    const parser = new SseParser();
    assert.deepStrictEqual(parser.push('event: message\ndata: {"a"'), []);
    const events = parser.push(':1}\n\n');
    assert.strictEqual(events.length, 1);
    assert.strictEqual(events[0].event, 'message');
    assert.strictEqual(events[0].data, '{"a":1}');
  });

  test('ignores comments and joins multiple data lines', () => {
    const parser = new SseParser();
    const events = parser.push(': heartbeat\r\ndata: line1\r\ndata: line2\r\n\r\n');
    assert.strictEqual(events.length, 1);
    assert.strictEqual(events[0].event, 'message');
    assert.strictEqual(events[0].data, 'line1\nline2');
  });

  test('defaults the event name to "message"', () => {
    const parser = new SseParser();
    const events = parser.push('data: {"jsonrpc":"2.0","id":1}\n\n');
    assert.strictEqual(events[0].event, 'message');
  });
});
