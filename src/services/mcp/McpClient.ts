import { ChildProcess, spawn } from 'child_process';
import { ClientRequest, IncomingMessage } from 'http';
import {
  isRedirectStatus,
  openRequest,
  originOf,
  resolveRedirect,
  type McpNetOptions,
} from './McpNet';
import type {
  McpServerConfig,
  McpHostHandlers,
  McpServerRequest,
  McpToolInfo,
  McpToolCallResult,
  McpTransportType,
  JsonRpcRequest,
  JsonRpcResponse,
} from './types';
import { resolveMcpTransport } from './types';
import type { LlmTool } from '../../llm/types';
import type { McpOAuth } from './McpAuth';

/** Newest Streamable-HTTP revision this client speaks. */
export const MCP_PROTOCOL_VERSION = '2025-06-18';

/** Revisions offered newest-first when a server rejects the preferred one. */
const PROTOCOL_VERSIONS = [MCP_PROTOCOL_VERSION, '2025-03-26', '2024-11-05'];

/** stdio keeps the long-proven handshake revision. */
const STDIO_PROTOCOL_VERSION = '2024-11-05';

/** Standalone GET stream reconnect attempts before we stop asking. */
const SERVER_STREAM_ATTEMPTS = 3;

/** One parsed Server-Sent Event. */
export interface SseEvent {
  event: string;
  data: string;
}

/**
 * Minimal Server-Sent Events parser: feed raw chunks in, get the events the
 * chunk completed. A blank line dispatches the accumulated `event`/`data`
 * fields, `:`-lines are comments (used as heartbeats by most servers).
 */
export class SseParser {
  private buffer = '';
  private event = '';
  private data: string[] = [];

  push(chunk: string): SseEvent[] {
    this.buffer += chunk;
    const events: SseEvent[] = [];
    let newline = this.buffer.indexOf('\n');
    while (newline >= 0) {
      const rawLine = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;

      if (line === '') {
        if (this.data.length > 0) {
          events.push({ event: this.event || 'message', data: this.data.join('\n') });
        }
        this.event = '';
        this.data = [];
      } else if (!line.startsWith(':')) {
        const colon = line.indexOf(':');
        const field = colon === -1 ? line : line.slice(0, colon);
        let value = colon === -1 ? '' : line.slice(colon + 1);
        if (value.startsWith(' ')) value = value.slice(1);
        if (field === 'event') this.event = value;
        else if (field === 'data') this.data.push(value);
      }

      newline = this.buffer.indexOf('\n');
    }
    return events;
  }
}

interface PendingEntry {
  resolve: (v: any) => void;
  reject: (e: Error) => void;
}

/**
 * MCP client over three transports:
 * - stdio:  spawn a local server, JSON-RPC lines over stdin/stdout
 * - http:   Streamable HTTP — one POST per JSON-RPC message to `url`, the
 *           reply comes back as JSON or as an SSE stream (https supported)
 * - sse:    legacy HTTP+SSE — long-lived GET event stream plus POSTs to the
 *           endpoint advertised by the server's `endpoint` event
 */
export class McpClient {
  private process: ChildProcess | null = null;
  private requestId = 0;
  private pending = new Map<number, PendingEntry>();
  private buffer = '';
  private connected = false;

  /** http transport: session id echoed back from the initialize exchange. */
  private sessionId?: string;
  /** sse transport: endpoint advertised by the server's `endpoint` event. */
  private messagesUrl?: string;
  private endpointWaiter?: { resolve: () => void; reject: (e: Error) => void };
  private stream?: IncomingMessage;

  /** Negotiated protocol revision, echoed as `MCP-Protocol-Version`. */
  private protocolVersion?: string;
  /** http: one session re-init per request, so recovery cannot loop. */
  private sessionRetried = false;
  /** http: the standalone GET stream a server uses for server-initiated messages. */
  private serverStream?: IncomingMessage;
  private serverStreamRetry?: NodeJS.Timeout;
  private serverStreamAttempts = 0;
  /** Set by disconnect(), so background reconnects stop. */
  private closing = false;

  /** OAuth 2.1 provider for an OAuth-protected http/sse endpoint. */
  private readonly auth?: McpOAuth;
  /** Client-side capabilities (sampling, elicitation, roots) the host serves. */
  private readonly host?: McpHostHandlers;
  /** Guards the single sign-in retry per request, so a 401 loop cannot spin. */
  private authRetried = false;

  constructor(
    private config: McpServerConfig,
    options: { auth?: McpOAuth; host?: McpHostHandlers } = {},
  ) {
    this.auth = options.auth;
    this.host = options.host;
  }

  get isConnected(): boolean { return this.connected; }
  get serverName(): string { return this.config.name; }
  get transport(): McpTransportType { return resolveMcpTransport(this.config); }

  async connect(): Promise<void> {
    this.closing = false;
    if (this.transport === 'stdio') await this.connectStdio();
    else await this.connectHttp();

    await this.handshake();
    this.connected = true;

    if (this.transport === 'http') this.openServerStream();
  }

  /**
   * initialize → notifications/initialized. The revision is negotiated: the
   * newest revision we speak is offered first and an older one is retried only
   * when the server rejects it; whatever the server answers is what the
   * `MCP-Protocol-Version` header carries from then on.
   */
  private async handshake(): Promise<void> {
    let lastError: unknown;
    for (const version of this.protocolCandidates()) {
      try {
        const result = await this.send('initialize', {
          protocolVersion: version,
          capabilities: this.clientCapabilities(),
          clientInfo: { name: 'ado-code', version: '0.2.0' },
        });
        this.protocolVersion = typeof result?.protocolVersion === 'string' ? result.protocolVersion : version;
        lastError = undefined;
        break;
      } catch (err) {
        lastError = err;
        if (!isVersionMismatch(err)) throw err;
      }
    }
    if (lastError) throw lastError;

    await this.send('notifications/initialized', {});
    this.serverStreamAttempts = 0;
  }

  /** Revisions to offer, newest first. stdio keeps the proven handshake. */
  private protocolCandidates(): string[] {
    if (this.config.protocolVersion) return [this.config.protocolVersion];
    return this.transport === 'stdio' ? [STDIO_PROTOCOL_VERSION] : PROTOCOL_VERSIONS;
  }

  private async connectStdio(): Promise<void> {
    const command = this.config.command;
    if (!command) {
      throw new Error(`MCP server "${this.config.name}": "command" is required for the stdio transport`);
    }

    this.process = spawn(command, this.config.args ?? [], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...this.config.env },
    });

    this.process.stdout?.on('data', (data: Buffer) => this.onData(data));
    this.process.stderr?.on('data', () => { /* drained: stderr is not part of the protocol */ });

    this.process.on('error', (err) => {
      this.rejectAll(err);
    });

    this.process.on('exit', () => {
      this.connected = false;
      this.rejectAll(new Error('MCP server process exited'));
    });
  }

  private async connectHttp(): Promise<void> {
    const url = this.config.url;
    if (!url) {
      throw new Error(`MCP server "${this.config.name}": "url" is required for the ${this.transport} transport`);
    }
    if (this.transport === 'sse') await this.withAuth(() => this.openEventStream(url));
  }

  async listTools(): Promise<McpToolInfo[]> {
    const result = await this.send('tools/list');
    return (result as any)?.tools ?? [];
  }

  async callTool(name: string, args: Record<string, any>): Promise<McpToolCallResult> {
    const result = await this.send('tools/call', { name, arguments: args });
    return result as McpToolCallResult;
  }

  async toLlmTools(): Promise<LlmTool[]> {
    const tools = await this.listTools();
    return tools.map((t) => ({
      name: `mcp__${this.config.name}__${t.name}`,
      description: t.description,
      parameters: {
        type: 'object' as const,
        properties: t.inputSchema.properties ?? {},
        required: t.inputSchema.required ?? [],
      },
    }));
  }

  async disconnect(): Promise<void> {
    this.closing = true;
    this.connected = false;
    if (this.serverStreamRetry) {
      clearTimeout(this.serverStreamRetry);
      this.serverStreamRetry = undefined;
    }
    if (this.serverStream) {
      this.serverStream.destroy();
      this.serverStream = undefined;
    }
    await this.closeSession();
    if (this.process) {
      this.process.kill();
      this.process = null;
    }
    if (this.stream) {
      this.stream.destroy();
      this.stream = undefined;
    }

    const waiter = this.endpointWaiter;
    this.endpointWaiter = undefined;
    waiter?.reject(new Error('MCP client not connected'));

    this.messagesUrl = undefined;
    this.sessionId = undefined;
    this.rejectAll(new Error('MCP client not connected'));
  }

  // Allow injecting a writable stream for testing
  _setStdin(stream: NodeJS.WritableStream): void {
    if (this.process) {
      this.process.stdin = stream as any;
    }
  }

  private send(method: string, params?: any): Promise<any> {
    const isNotification = method.startsWith('notifications/');
    const id = ++this.requestId;
    const timeout = this.config.timeout ?? 30000;

    const request: JsonRpcRequest = {
      jsonrpc: '2.0',
      id,
      method,
      ...(isNotification || params === undefined ? {} : { params }),
    };

    if (this.transport !== 'stdio') {
      return this.sendOverHttp(request, isNotification, timeout);
    }

    return new Promise((resolve, reject) => {
      if (!this.process?.stdin) {
        return reject(new Error('MCP client not connected'));
      }

      // For notifications (methods starting with 'notifications/'), don't wait for a response
      if (isNotification) {
        this.process.stdin.write(JSON.stringify(request) + '\n');
        return resolve(undefined);
      }

      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request timed out after ${timeout}ms: ${method}`));
      }, timeout);

      this.pending.set(id, {
        resolve: (v: any) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e: Error) => {
          clearTimeout(timer);
          reject(e);
        },
      });

      this.process.stdin.write(JSON.stringify(request) + '\n');
    });
  }

  // ── HTTP / HTTPS transports ────────────────────────────────────────────

  private async sendOverHttp(request: JsonRpcRequest, isNotification: boolean, timeout: number): Promise<any> {
    return this.withAuth(() => this.withSession(() => this.sendOverHttpOnce(request, isNotification, timeout)));
  }

  /**
   * Session recovery: a 404 on a request that carried a session id means the
   * server dropped the session (restart, expiry, load balancer). Re-run the
   * handshake and replay the request exactly once.
   */
  private async withSession<T>(run: () => Promise<T>): Promise<T> {
    if (this.transport !== 'http') return run();
    try {
      const value = await run();
      this.sessionRetried = false;
      return value;
    } catch (err) {
      if (!isSessionExpired(err) || this.sessionRetried || this.closing) throw err;
      this.sessionRetried = true;
      await this.reinitialize();
      return run();
    }
  }

  /** Re-handshake after the server forgot our session. */
  private async reinitialize(): Promise<void> {
    this.sessionId = undefined;
    await this.handshake();
    this.openServerStream();
  }

  /**
   * OAuth 2.1 retry wrapper: send the request, and when the endpoint answers 401
   * with an auth challenge, obtain a token (refresh first, interactive sign-in
   * otherwise) and replay the request exactly once.
   */
  private async withAuth<T>(run: () => Promise<T>): Promise<T> {
    const auth = this.auth;
    if (!auth || !auth.enabled) return run();
    await auth.load();

    try {
      const value = await run();
      this.authRetried = false;
      return value;
    } catch (err) {
      if (!isUnauthorized(err) || this.authRetried) throw err;
      this.authRetried = true;
      try {
        await auth.authenticate(challengeOf(err));
      } catch (authErr) {
        throw new Error(
          `MCP server "${this.config.name}": sign-in failed — ${(authErr as Error).message}`,
          { cause: authErr },
        );
      }
      return await run();
    }
  }

  private async sendOverHttpOnce(request: JsonRpcRequest, isNotification: boolean, timeout: number): Promise<any> {
    const body = JSON.stringify(request);

    if (this.transport === 'sse') {
      // The reply arrives asynchronously on the long-lived event stream, so the
      // pending entry has to exist before the POST is issued.
      const target = this.messagesUrl;
      if (!target) throw new Error('MCP client not connected');

      if (isNotification) {
        await this.postNotification(target, body, timeout);
        return undefined;
      }

      const reply = new Promise<any>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(request.id);
          reject(new Error(`MCP request timed out after ${timeout}ms: ${request.method}`));
        }, timeout);
        this.pending.set(request.id, {
          resolve: (v: any) => {
            clearTimeout(timer);
            resolve(v);
          },
          reject: (e: Error) => {
            clearTimeout(timer);
            reject(e);
          },
        });
      });

      try {
        await this.postMessage(target, body, timeout);
      } catch (err) {
        const entry = this.pending.get(request.id);
        this.pending.delete(request.id);
        entry?.reject(err as Error);
      }
      return reply;
    }

    // Streamable HTTP: the POST response carries the JSON-RPC reply.
    const target = this.config.url!;
    if (isNotification) {
      // Servers acknowledge notifications with 202 — never stall the handshake on it.
      await this.postNotification(target, body, timeout);
      return undefined;
    }

    const res = await this.startRequest(target, 'POST', body, timeout);
    const sessionId = res.headers['mcp-session-id'];
    if (typeof sessionId === 'string' && sessionId) this.sessionId = sessionId;

    const status = res.statusCode ?? 0;
    if (status >= 400) throw await httpError(res);

    return this.readReply(res, request.id, timeout, request.method);
  }

  private async postMessage(target: string, body: string, timeout: number): Promise<void> {
    const res = await this.startRequest(target, 'POST', body, timeout);
    const status = res.statusCode ?? 0;
    if (status >= 400) throw await httpError(res);
    res.resume();
  }

  /** Open the long-lived SSE stream and wait for the advertised POST endpoint. */
  private async openEventStream(url: string): Promise<void> {
    const timeout = this.config.timeout ?? 30000;
    const res = await this.startRequest(url, 'GET', undefined, timeout);
    const status = res.statusCode ?? 0;
    if (status >= 400) throw await httpError(res);

    this.stream = res;
    res.setEncoding('utf8');

    const parser = new SseParser();
    res.on('data', (chunk: string) => {
      for (const event of parser.push(chunk)) this.onSseEvent(event);
    });
    res.on('error', (err: Error) => this.rejectAll(err));

    const ready = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`MCP SSE server did not advertise a message endpoint within ${timeout}ms`));
      }, timeout);
      this.endpointWaiter = {
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (e: Error) => {
          clearTimeout(timer);
          reject(e);
        },
      };
    });

    res.on('end', () => {
      const waiter = this.endpointWaiter;
      this.endpointWaiter = undefined;
      waiter?.reject(new Error('MCP SSE stream closed before advertising a message endpoint'));
      if (this.connected) {
        this.connected = false;
        this.rejectAll(new Error('MCP SSE stream closed'));
      }
    });

    await ready;
  }

  private onSseEvent(event: SseEvent): void {
    if (event.event === 'endpoint') {
      try {
        this.messagesUrl = new URL(event.data.trim(), this.config.url).toString();
      } catch {
        const waiter = this.endpointWaiter;
        this.endpointWaiter = undefined;
        waiter?.reject(new Error(`MCP SSE server advertised an invalid endpoint: ${event.data}`));
        return;
      }
      const waiter = this.endpointWaiter;
      this.endpointWaiter = undefined;
      waiter?.resolve();
      return;
    }

    if (event.event !== 'message') return;

    let message: JsonRpcResponse;
    try {
      message = JSON.parse(event.data);
    } catch {
      return; // heartbeat or non-JSON payload
    }

    const request = message as JsonRpcResponse & { method?: string; params?: any };
    if (typeof request.method === 'string' && request.id !== undefined) {
      void this.answerServerRequest(request.id, request.method, request.params);
      return;
    }

    const entry = this.pending.get(message.id);
    if (!entry) return;
    this.pending.delete(message.id);
    if (message.error) entry.reject(new Error(message.error.message));
    else entry.resolve(message.result);
  }

  /** Read a Streamable HTTP reply — plain JSON body or SSE framed messages. */
  private readReply(res: IncomingMessage, id: number, timeout: number, method: string): Promise<any> {
    return new Promise<any>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        finish(new Error(`MCP request timed out after ${timeout}ms: ${method}`));
      }, timeout);
      const finish = (err: Error | null, value?: any) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        res.destroy();
        if (err) reject(err);
        else resolve(value);
      };

      const dispatch = (message: any) => {
        if (!message || typeof message !== 'object') return;
        if (typeof message.method === 'string' && message.id !== undefined) {
          void this.answerServerRequest(message.id, message.method, message.params);
          return;
        }
        if (message.id !== id) return;
        if (message.error) finish(new Error(message.error.message ?? 'MCP error'));
        else finish(null, message.result);
      };

      res.setEncoding('utf8');
      const contentType = String(res.headers['content-type'] ?? '').toLowerCase();

      if (contentType.includes('text/event-stream')) {
        const parser = new SseParser();
        res.on('data', (chunk: string) => {
          for (const event of parser.push(chunk)) {
            if (event.event !== 'message') continue;
            try {
              dispatch(JSON.parse(event.data));
            } catch {
              // keep-alive / non-JSON payload
            }
          }
        });
        res.on('end', () => finish(new Error(`MCP server closed the stream without replying to request ${id}`)));
      } else {
        let body = '';
        res.on('data', (chunk: string) => {
          body += chunk;
        });
        res.on('end', () => {
          const trimmed = body.trim();
          if (!trimmed) {
            finish(new Error(`MCP server returned an empty reply to request ${id}`));
            return;
          }
          try {
            dispatch(JSON.parse(trimmed));
          } catch {
            finish(new Error(`MCP server returned invalid JSON: ${trimmed.slice(0, 200)}`));
          }
        });
      }

      res.on('error', (err: Error) => finish(err));
    });
  }

  private async buildRequest(
    target: string,
    method: string,
    body: string | undefined,
    timeout: number,
  ): Promise<ClientRequest> {
    let url: URL;
    try {
      url = new URL(target);
    } catch {
      throw new Error(`MCP server "${this.config.name}": invalid url "${target}"`);
    }

    const isHttps = url.protocol === 'https:';
    if (!isHttps && url.protocol !== 'http:') {
      throw new Error(
        `MCP server "${this.config.name}": unsupported protocol "${url.protocol}" — use http:// or https://`,
      );
    }

    const headers = this.buildHeaders(body !== undefined, target);
    if (body !== undefined) headers['content-length'] = String(Buffer.byteLength(body));

    const req = await openRequest(url, { method, headers }, this.netOptions());

    if (timeout > 0) {
      req.setTimeout(timeout, () => {
        req.destroy(new Error(`MCP request timed out after ${timeout}ms`));
      });
    }
    return req;
  }

  /** Proxy + TLS settings from the server config. */
  private netOptions(): McpNetOptions {
    return {
      proxy: this.config.proxy,
      noProxy: this.config.noProxy,
      ca: this.config.ca,
      rejectUnauthorized: this.config.rejectUnauthorized,
    };
  }

  /** Send one JSON-RPC message and wait for the response headers (a single hop). */
  private startRequestOnce(
    target: string,
    method: string,
    body: string | undefined,
    timeout: number,
  ): Promise<IncomingMessage> {
    return this.buildRequest(target, method, body, timeout).then(
      (req) =>
        new Promise<IncomingMessage>((resolve, reject) => {
          req.on('error', reject);
          req.on('response', (res: IncomingMessage) => resolve(res));
          if (body !== undefined) req.write(body);
          req.end();
        }),
    );
  }

  /**
   * Send a JSON-RPC message, following 3xx hops first — a tenanted endpoint
   * commonly redirects `http → https` or to its canonical host. The method and
   * body are preserved and cross-origin hops drop our credentials (see
   * `buildHeaders`).
   */
  private async startRequest(
    target: string,
    method: string,
    body: string | undefined,
    timeout: number,
  ): Promise<IncomingMessage> {
    let current = target;
    for (let hop = 0; ; hop += 1) {
      const res = await this.startRequestOnce(current, method, body, timeout);
      const status = res.statusCode ?? 0;
      if (!isRedirectStatus(status)) return res;
      const location = res.headers.location;
      res.resume(); // drain the redirect body so its socket is released
      if (!location) return res;
      current = resolveRedirect(current, location, hop);
    }
  }

  /**
   * Send a JSON-RPC notification. A server acknowledges it with 202, but the ack
   * is optional — resolve once the bytes are on the wire so a silent server
   * cannot stall the initialize handshake.
   */
  private async postNotification(
    target: string,
    body: string,
    timeout: number,
  ): Promise<void> {
    const req = await this.buildRequest(target, 'POST', body, timeout);
    return new Promise<void>((resolve, reject) => {
      req.on('error', reject);
      req.on('response', (res: IncomingMessage) => res.resume());
      req.on('finish', () => resolve());
      req.write(body);
      req.end();
    });
  }

  private buildHeaders(hasBody: boolean, target?: string): Record<string, string> {
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(this.config.headers ?? {})) {
      headers[key.toLowerCase()] = value;
    }
    headers['accept'] = headers['accept'] ?? 'application/json, text/event-stream';
    if (hasBody) headers['content-type'] = headers['content-type'] ?? 'application/json';
    if (this.sessionId) headers['mcp-session-id'] = this.sessionId;
    if (this.protocolVersion) headers['mcp-protocol-version'] = this.protocolVersion;
    const bearer = this.auth?.authorizationHeader;
    if (bearer && !headers['authorization']) headers['authorization'] = bearer;
    // A redirect must never carry our credentials to a different host.
    const origin = originOf(this.config.url);
    if (target && origin && originOf(target) !== origin) {
      delete headers['authorization'];
      delete headers['mcp-session-id'];
      delete headers['cookie'];
    }
    return headers;
  }

  /**
   * Streamable HTTP: subscribe to the standalone GET stream on which a server
   * sends the requests it initiates (sampling, elicitation, roots/list). A
   * capability this client does not implement is answered with -32601 instead of
   * being left to time out, and a server that does not offer the stream
   * (404/405) simply ends it here.
   */
  private openServerStream(): void {
    const target = this.config.url;
    if (this.transport !== 'http' || this.closing || !target) return;
    if (this.serverStreamRetry) {
      clearTimeout(this.serverStreamRetry);
      this.serverStreamRetry = undefined;
    }
    if (this.serverStream) {
      this.serverStream.destroy();
      this.serverStream = undefined;
    }

    this.startRequest(target, 'GET', undefined, 0)
      .then((res) => {
        if ((res.statusCode ?? 0) !== 200) {
          res.resume();
          return;
        }
        this.serverStream = res;
        const parser = new SseParser();
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          if (this.closing) return;
          for (const event of parser.push(chunk)) this.onServerStreamEvent(event);
        });
        res.on('end', () => {
          if (this.serverStream === res) this.serverStream = undefined;
          this.scheduleServerStreamRetry();
        });
        res.on('error', () => {
          if (this.serverStream === res) this.serverStream = undefined;
        });
      })
      .catch(() => this.scheduleServerStreamRetry());
  }

  /** Re-open a dropped standalone stream a bounded number of times. */
  private scheduleServerStreamRetry(): void {
    if (this.closing || this.transport !== 'http') return;
    if (this.serverStreamAttempts >= SERVER_STREAM_ATTEMPTS) return;
    this.serverStreamAttempts += 1;
    const delay = 1000 * this.serverStreamAttempts;
    this.serverStreamRetry = setTimeout(() => {
      this.serverStreamRetry = undefined;
      this.openServerStream();
    }, delay);
    this.serverStreamRetry.unref();
  }

  private onServerStreamEvent(event: SseEvent): void {
    if (event.event !== 'message' || !event.data) return;
    let message: { id?: number | string; method?: string; result?: any; error?: { message: string } };
    try {
      message = JSON.parse(event.data);
    } catch {
      return; // heartbeat or non-JSON payload
    }

    if (typeof message.method === 'string' && message.id !== undefined) {
      void this.answerServerRequest(message.id, message.method, (message as any).params);
      return;
    }

    const response = message as JsonRpcResponse;
    if (typeof response.id === 'number') {
      const entry = this.pending.get(response.id);
      if (!entry) return;
      this.pending.delete(response.id);
      if (response.error) entry.reject(new Error(response.error.message));
      else entry.resolve(response.result);
    }
  }

  /**
   * Client capabilities advertised during `initialize`: only what a host
   * handler can actually serve, so a server is never told this client can do
   * something it cannot.
   */
  private clientCapabilities(): Record<string, any> {
    const capabilities: Record<string, any> = {};
    if (this.host?.sampling && this.host.samplingEnabled?.() !== false) {
      capabilities.sampling = {};
    }
    if (this.host?.elicit) capabilities.elicitation = {};
    if (this.host?.roots) capabilities.roots = { listChanged: false };
    return capabilities;
  }

  /**
   * Answer a server-initiated request through the host handler for its method.
   * A method without a handler (or a capability the host does not offer) is
   * answered with -32601, and a handler that throws with -32603 — the server
   * always gets a reply instead of waiting for the stream to close.
   */
  private async answerServerRequest(id: number | string, method: string, params?: any): Promise<void> {
    const handler =
      method === 'sampling/createMessage' ? this.host?.sampling
        : method === 'elicitation/create' ? this.host?.elicit
          : method === 'roots/list' ? this.host?.roots
            : undefined;

    let body: string;
    if (!handler) {
      body = JSON.stringify({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not supported by this client: ${method}` },
      });
    } else {
      const request: McpServerRequest = { server: this.config.name, method, params: params ?? {} };
      try {
        const result = await handler(request);
        body = JSON.stringify({ jsonrpc: '2.0', id, result });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        body = JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32603, message } });
      }
    }

    await this.replyToServer(body);
  }

  /** Send a server-bound message back over the transport's own channel. */
  private async replyToServer(body: string): Promise<void> {
    if (this.transport === 'stdio') {
      if (this.process?.stdin && !this.process.stdin.destroyed) {
        this.process.stdin.write(body + '\n');
      }
      return;
    }
    const target = this.transport === 'sse' ? this.messagesUrl : this.config.url;
    if (!target) return;
    void this.postNotification(target, body, 15000).catch(() => undefined);
  }

  /**
   * Terminate a Streamable-HTTP session so the server can release it. Best
   * effort: a server without DELETE support answers 405 and that is fine.
   */
  private async closeSession(): Promise<void> {
    const target = this.config.url;
    const sessionId = this.sessionId;
    if (this.transport !== 'http' || !target || !sessionId) return;
    try {
      const res = await this.startRequest(target, 'DELETE', undefined, 2000);
      res.resume();
    } catch {
      // the session is gone either way
    }
  }

  private onData(data: Buffer): void {
    this.buffer += data.toString();
    const lines = this.buffer.split('\n');
    // Keep the last (potentially incomplete) line in the buffer
    this.buffer = lines.pop() ?? '';

    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const response: JsonRpcResponse & { method?: string; params?: any } = JSON.parse(line);
        // A server-initiated request (sampling, elicitation, roots) carries a
        // method; its reply goes back out on stdin below.
        if (typeof response.method === 'string' && response.id !== undefined) {
          void this.answerServerRequest(response.id as any, response.method, response.params);
          continue;
        }
        const pending = this.pending.get(response.id);
        if (pending) {
          this.pending.delete(response.id);
          if (response.error) {
            pending.reject(new Error(response.error.message));
          } else {
            pending.resolve(response.result);
          }
        }
      } catch {
        // Ignore non-JSON output (server logging on stdout)
      }
    }
  }

  private rejectAll(err: Error): void {
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      entry.reject(err);
    }
  }
}

/** Turn a failed HTTP response into an Error that carries status and body. */
async function httpError(res: IncomingMessage): Promise<Error> {
  let detail = '';
  try {
    res.setEncoding('utf8');
    for await (const chunk of res) detail += chunk;
    detail = detail.trim();
  } catch {
    // body unavailable
  }
  const status = res.statusCode ?? 0;
  const reason = res.statusMessage ? ` ${res.statusMessage}` : '';
  const error = new Error(
    `MCP HTTP ${status}${reason}${detail ? `: ${detail.slice(0, 500)}` : ''}`,
  ) as McpHttpError;
  error.status = status;
  error.headers = res.headers;
  error.body = detail;
  return error;
}

/** An Error raised from a failed MCP HTTP response, carrying the response bits. */
export interface McpHttpError extends Error {
  status?: number;
  headers?: import('http').IncomingHttpHeaders;
  body?: string;
}

function isUnauthorized(err: unknown): boolean {
  return (err as McpHttpError | undefined)?.status === 401;
}

/**
 * A 404 for a request that carried a session id: the server forgot the session.
 * Without a session id a 404 is a plain "wrong endpoint" and must not trigger a
 * handshake.
 */
function isSessionExpired(err: unknown): boolean {
  return (err as McpHttpError | undefined)?.status === 404;
}

/** The server rejected the protocol revision we offered — try an older one. */
function isVersionMismatch(err: unknown): boolean {
  const http = err as McpHttpError | undefined;
  if (http?.status !== 400 && http?.status !== 406 && http?.status !== 426) return false;
  const text = `${http.body ?? (err instanceof Error ? err.message : '')}`.toLowerCase();
  return /protocol|version|unsupported|not supported|unrecognized/.test(text);
}

/** `WWW-Authenticate` from a 401 response — the OAuth discovery hint. */
function challengeOf(err: unknown): string | undefined {
  const value = (err as McpHttpError | undefined)?.headers?.['www-authenticate'];
  return Array.isArray(value) ? value.join(', ') : value;
}
