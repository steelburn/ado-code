import * as assert from 'assert';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AddressInfo } from 'net';
import { McpClient, MCP_PROTOCOL_VERSION } from '../../../services/mcp/McpClient';
import type { McpHostHandlers, McpServerConfig } from '../../../services/mcp/types';

/**
 * Server→client requests: capability advertisement and the sampling /
 * elicitation / roots handlers. Each test drives a real McpClient against a
 * throwaway Streamable-HTTP server.
 */

interface Recorded {
  method: string;
  url: string;
  body: string;
}

/** Streamable-HTTP server that can also push server-initiated requests. */
class TestServer {
  readonly requests: Recorded[] = [];
  baseUrl = '';
  capabilities: any;
  private server!: http.Server;
  private stream?: http.ServerResponse;
  private readonly sockets = new Set<import('net').Socket>();

  async start(): Promise<this> {
    this.server = http.createServer((req, res) => {
      let data = '';
      req.setEncoding('utf8');
      req.on('data', (chunk: string) => {
        data += chunk;
      });
      req.on('end', () => {
        this.requests.push({ method: req.method ?? '', url: req.url ?? '', body: data });
        this.handle(req, res, data);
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

  private handle(req: http.IncomingMessage, res: http.ServerResponse, body: string): void {
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write(': stream open\n\n');
      this.stream = res;
      return;
    }
    if (req.method === 'DELETE') {
      res.writeHead(200).end();
      return;
    }

    let message: any = {};
    try {
      message = JSON.parse(body);
    } catch {
      res.writeHead(400).end();
      return;
    }

    // A reply to a server-initiated request: no method, has an id.
    if (!message.method) {
      res.writeHead(202).end();
      return;
    }

    if (message.method === 'initialize') {
      this.capabilities = message.params?.capabilities;
      const payload = JSON.stringify({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: 'mock', version: '1.0.0' },
        },
      });
      res.writeHead(200, {
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(payload)),
        'mcp-session-id': 'srv-1',
      });
      res.end(payload);
      return;
    }

    res.writeHead(202).end();
  }

  /** Push a request to the client over the standalone GET stream. */
  push(id: string | number, method: string, params: any): void {
    assert.ok(this.stream, 'the client has not opened the GET stream yet');
    this.stream!.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n\n`);
  }

  /** Every reply the client posted back to a server-initiated request. */
  replies(): any[] {
    return this.requests
      .filter((entry) => entry.method === 'POST')
      .map((entry) => {
        try {
          return JSON.parse(entry.body);
        } catch {
          return undefined;
        }
      })
      .filter((message) => message && !message.method && message.id !== undefined);
  }

  async stop(): Promise<void> {
    this.stream?.end();
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

async function until(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function config(url: string): McpServerConfig {
  return { name: 'host-test', url, timeout: 5000 };
}

function host(overrides: Partial<McpHostHandlers> = {}): McpHostHandlers {
  return {
    sampling: async () => ({ model: 'mock', role: 'assistant', content: { type: 'text', text: 'hi' } }),
    elicit: async () => ({ action: 'accept', content: { name: 'ok' } }),
    roots: async () => ({ roots: [{ uri: 'file:///repo', name: 'repo' }] }),
    ...overrides,
  };
}

suite('MCP server-initiated requests', () => {
  test('advertises sampling, elicitation and roots when the host serves them', async () => {
    const server = await new TestServer().start();
    const client = new McpClient(config(server.baseUrl), { host: host() });
    try {
      await client.connect();
      await until(() => server.capabilities !== undefined);
      assert.deepStrictEqual(server.capabilities, {
        sampling: {},
        elicitation: {},
        roots: { listChanged: false },
      });
    } finally {
      await client.disconnect();
      await server.stop();
    }
  });

  test('advertises nothing without host handlers', async () => {
    const server = await new TestServer().start();
    const client = new McpClient(config(server.baseUrl));
    try {
      await client.connect();
      await until(() => server.capabilities !== undefined);
      assert.deepStrictEqual(server.capabilities, {});
    } finally {
      await client.disconnect();
      await server.stop();
    }
  });

  test('keeps sampling unadvertised while the setting is off', async () => {
    const server = await new TestServer().start();
    const client = new McpClient(config(server.baseUrl), {
      host: host({ samplingEnabled: () => false }),
    });
    try {
      await client.connect();
      await until(() => server.capabilities !== undefined);
      assert.strictEqual(server.capabilities?.sampling, undefined);
      assert.deepStrictEqual(server.capabilities?.roots, { listChanged: false });
    } finally {
      await client.disconnect();
      await server.stop();
    }
  });

  test('answers a sampling request with the handler result', async () => {
    const server = await new TestServer().start();
    let seen: any;
    const client = new McpClient(config(server.baseUrl), {
      host: host({
        sampling: async (request) => {
          seen = request;
          return { model: 'mock-model', role: 'assistant', content: { type: 'text', text: 'sampled' } };
        },
      }),
    });
    try {
      await client.connect();
      await until(() => server.requests.some((entry) => entry.method === 'GET'));
      server.push('srv-1', 'sampling/createMessage', {
        messages: [{ role: 'user', content: { type: 'text', text: 'ping' } }],
        maxTokens: 16,
      });

      await until(() => server.replies().length > 0);
      const reply = server.replies()[0];
      assert.strictEqual(reply.id, 'srv-1');
      assert.deepStrictEqual(reply.result, {
        model: 'mock-model',
        role: 'assistant',
        content: { type: 'text', text: 'sampled' },
      });
      assert.strictEqual(seen.server, 'host-test');
      assert.strictEqual(seen.method, 'sampling/createMessage');
      assert.strictEqual(seen.params.messages[0].content.text, 'ping');
    } finally {
      await client.disconnect();
      await server.stop();
    }
  });

  test('answers elicitation and roots requests', async () => {
    const server = await new TestServer().start();
    const client = new McpClient(config(server.baseUrl), { host: host() });
    try {
      await client.connect();
      await until(() => server.requests.some((entry) => entry.method === 'GET'));
      server.push(7, 'elicitation/create', { message: 'name?', requestedSchema: { type: 'object' } });
      server.push('roots-1', 'roots/list', {});

      await until(() => server.replies().length >= 2);
      const replies = new Map(server.replies().map((reply) => [reply.id, reply]));
      assert.deepStrictEqual(replies.get(7)?.result, { action: 'accept', content: { name: 'ok' } });
      assert.deepStrictEqual(replies.get('roots-1')?.result, {
        roots: [{ uri: 'file:///repo', name: 'repo' }],
      });
    } finally {
      await client.disconnect();
      await server.stop();
    }
  });

  test('refuses a method the client does not implement with -32601', async () => {
    const server = await new TestServer().start();
    const client = new McpClient(config(server.baseUrl), { host: host({ elicit: undefined }) });
    try {
      await client.connect();
      await until(() => server.requests.some((entry) => entry.method === 'GET'));
      server.push('srv-2', 'elicitation/create', { message: 'name?' });

      await until(() => server.replies().length > 0);
      const reply = server.replies()[0];
      assert.strictEqual(reply.id, 'srv-2');
      assert.strictEqual(reply.error?.code, -32601);
    } finally {
      await client.disconnect();
      await server.stop();
    }
  });

  test('reports a handler failure as -32603 instead of hanging the server', async () => {
    const server = await new TestServer().start();
    const client = new McpClient(config(server.baseUrl), {
      host: host({
        sampling: async () => {
          throw new Error('the user declined the sampling request');
        },
      }),
    });
    try {
      await client.connect();
      await until(() => server.requests.some((entry) => entry.method === 'GET'));
      server.push('srv-3', 'sampling/createMessage', { messages: [] });

      await until(() => server.replies().length > 0);
      const reply = server.replies()[0];
      assert.strictEqual(reply.error?.code, -32603);
      assert.match(reply.error.message, /declined the sampling request/);
    } finally {
      await client.disconnect();
      await server.stop();
    }
  });
});

suite('MCP sampling message mapping', () => {
  test('maps MCP content blocks and a system prompt to LlmMessages', async () => {
    const { toLlmMessages } = await import('../../../services/mcp/McpSampling');
    const messages = toLlmMessages({
      systemPrompt: 'be brief',
      messages: [
        { role: 'user', content: { type: 'text', text: 'one' } },
        { role: 'assistant', content: [{ type: 'image', data: 'x' }, { type: 'text', text: 'two' }] },
        { role: 'user', content: 'three' },
        { role: 'user', content: { type: 'image', data: 'ignored' } },
      ],
    });
    assert.deepStrictEqual(messages, [
      { role: 'system', content: 'be brief' },
      { role: 'user', content: 'one' },
      { role: 'assistant', content: 'two' },
      { role: 'user', content: 'three' },
    ]);
  });
});

suite('MCP server-initiated requests over stdio', () => {
  test('answers a roots request on stdin for a local server', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-host-'));
    const script = path.join(dir, 'server.js');
    const out = path.join(dir, 'reply.json');
    // Minimal stdio server: answers initialize, then asks for roots itself and
    // records the reply the client posts back on stdin.
    fs.writeFileSync(script, `
const readline = require('readline');
const fs = require('fs');
const out = process.argv[2];
const rl = readline.createInterface({ input: process.stdin, terminal: false });
let asked = false;
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {
      protocolVersion: '2025-06-18', capabilities: { tools: {} },
      serverInfo: { name: 'stdio-mock', version: '1.0.0' },
    } }) + '\\n');
    return;
  }
  if (msg.method === 'notifications/initialized' && !asked) {
    asked = true;
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 'stdio-1', method: 'roots/list', params: {} }) + '\\n');
    return;
  }
  if (!msg.method && msg.id === 'stdio-1') {
    fs.writeFileSync(out, JSON.stringify(msg));
  }
});
`);

    const client = new McpClient(
      { name: 'stdio-host', command: process.execPath, args: [script, out], timeout: 5000 },
      { host: host({ roots: async () => ({ roots: [{ uri: 'file:///local', name: 'local' }] }) }) },
    );
    try {
      await client.connect();
      await until(() => fs.existsSync(out), 8000);
      const reply = JSON.parse(fs.readFileSync(out, 'utf8'));
      assert.strictEqual(reply.id, 'stdio-1');
      assert.deepStrictEqual(reply.result, { roots: [{ uri: 'file:///local', name: 'local' }] });
    } finally {
      await client.disconnect();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
