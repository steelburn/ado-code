import * as vscode from 'vscode';
import { McpClient } from './McpClient';
import type { McpHostHandlers, McpServerConfig } from './types';
import { resolveMcpTransport } from './types';
import type { LlmTool } from '../../llm/types';
import { logger } from '../logger';
import { McpOAuth, type McpAuthStore, type McpOAuthUi } from './McpAuth';
import type { McpNetOptions } from './McpNet';
import * as fs from 'fs';
import * as path from 'path';

/**
 * Manages multiple MCP server connections and dispatches tool calls
 * to the appropriate server. Tool names use the format:
 *   mcp__<serverName>__<toolName>
 */
export class McpManager {
  private clients = new Map<string, McpClient>();
  /** Shared lazy-connect attempt so on-demand callers never double-connect. */
  private connectPromise?: Promise<void>;

  /** OAuth 2.1 providers, one per OAuth-capable server, kept for sign-out. */
  private readonly auth = new Map<string, McpOAuth>();
  private readonly store: McpAuthStore;
  private readonly authUi: McpOAuthUi;

  /**
   * Client-side capabilities (sampling, elicitation, roots) handed to every
   * client this manager builds. Unset means this client advertises nothing.
   */
  private host?: McpHostHandlers;

  constructor(context: vscode.ExtensionContext) {
    this.store = {
      get: async (key) => context.secrets.get(key),
      set: async (key, value) => context.secrets.store(key, value),
      delete: async (key) => context.secrets.delete(key),
    };
    this.authUi = {
      openBrowser: async (url) => {
        try {
          return await vscode.env.openExternal(vscode.Uri.parse(url));
        } catch (err) {
          logger.error('MCP: could not open the sign-in URL', err);
          return false;
        }
      },
      progress: async (title, task) =>
        vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title, cancellable: true },
          (_progress, token) => task(() => token.isCancellationRequested),
        ),
      info: (message) => {
        logger.info(message);
        void vscode.window.showInformationMessage(message);
      },
    };
  }

  /**
   * Build a client, attaching an OAuth 2.1 provider for http/sse servers. The
   * provider is inert when the config pins a static Authorization header.
   */
  private createClient(input: McpServerConfig): McpClient {
    const config = this.resolveTls(input);
    if (resolveMcpTransport(config) === 'stdio' || !config.url) {
      return new McpClient(config, { host: this.host });
    }
    return new McpClient(config, { auth: this.authFor(config), host: this.host });
  }

  /**
   * Register the handlers for server-initiated requests. Applies to clients
   * created afterwards; a capability a connected server never saw has to wait
   * for a reconnect before it is advertised.
   */
  setHost(host: McpHostHandlers | undefined): void {
    this.host = host;
  }

  /**
   * Fold a `caFile` into `ca` so an endpoint and its OAuth provider trust the
   * same roots. Relative paths resolve against the first workspace folder.
   */
  private resolveTls(config: McpServerConfig): McpServerConfig {
    if (!config.caFile) return config;
    const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '';
    const file = path.isAbsolute(config.caFile) ? config.caFile : path.join(root, config.caFile);
    try {
      const pem = fs.readFileSync(file, 'utf8');
      return { ...config, ca: [...(config.ca ?? []), pem] };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.warn(`MCP "${config.name}": could not read caFile ${file}: ${message}`);
      return config;
    }
  }

  /** Proxy + TLS settings handed to the client and to its OAuth provider. */
  private netOptions(config: McpServerConfig): McpNetOptions {
    return {
      proxy: config.proxy,
      noProxy: config.noProxy,
      ca: config.ca,
      rejectUnauthorized: config.rejectUnauthorized,
    };
  }

  /** One shared OAuth provider per server, so concurrent 401s share one sign-in. */
  private authFor(config: McpServerConfig): McpOAuth {
    const existing = this.auth.get(config.name);
    if (existing) return existing;
    const provider = new McpOAuth({
      serverName: config.name,
      resourceUrl: config.url as string,
      store: this.store,
      ui: this.authUi,
      oauth: config.oauth,
      staticHeaders: config.headers,
      net: this.netOptions(this.resolveTls(config)),
      log: (message) => logger.info(message),
    });
    this.auth.set(config.name, provider);
    return provider;
  }

  /** True when the server has an OAuth session (a bearer token is loaded). */
  async isSignedIn(name: string): Promise<boolean> {
    const config = this.getServerConfig(name);
    if (!config?.url) return false;
    const provider = this.authFor(config);
    await provider.load();
    return provider.isSignedIn;
  }

  /** Forget the OAuth session of a server and drop its connection. */
  async signOut(name: string): Promise<void> {
    const config = this.getServerConfig(name);
    if (!config) return;
    const provider = this.authFor(config);
    await provider.signOut({ forgetClient: false });
    const client = this.clients.get(name);
    if (client) {
      await client.disconnect();
      this.clients.delete(name);
    }
    this.connectPromise = undefined;
  }

  /** Load server configs from VS Code settings and connect to all enabled servers. */
  async connectAll(): Promise<void> {
    logger.info('MCP: connecting all servers...');
    const configs = vscode.workspace.getConfiguration('adoCode').get<McpServerConfig[]>('mcp.servers', []);
    for (const config of configs) {
      if (!config.name) continue;
      if (!config.command && !config.url) {
        logger.info('MCP: skipping ' + config.name + ' — it has neither "command" nor "url"');
        continue;
      }
      logger.info('MCP: connecting to ' + config.name + ' (' + resolveMcpTransport(config) + ')...');
      const client = this.createClient(config);
      try {
        await client.connect();
        const tools = await client.toLlmTools();
        logger.info('MCP: connected to ' + config.name + ' (' + tools.length + ' tools)');
        this.clients.set(config.name, client);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`[McpManager] Failed to connect to ${config.name}: ${message}`);
        logger.error(`MCP: failed to connect to ${config.name}: ${message}`);
        if (/sign-in|401|unauthori[sz]ed/i.test(message)) {
          void vscode.window.showWarningMessage(`MCP "${config.name}": ${message}`);
        }
      }
    }
    logger.info('MCP: all servers connected');
  }

  /**
   * Connect lazily, once. Startup defers `connectAll()` off the activation
   * path (see DeferredStartup); any caller that needs MCP tools before the
   * deferred drain completes calls this, and concurrent callers share one
   * attempt.
   */
  ensureConnected(): Promise<void> {
    if (!this.connectPromise) {
      this.connectPromise = this.connectAll().catch((err) => {
        logger.error('MCP: connectAll failed', err);
      });
    }
    return this.connectPromise;
  }

  /** Disconnect all servers. */
  async disconnectAll(): Promise<void> {
    logger.info('MCP: disconnecting all servers...');
    for (const client of this.clients.values()) {
      await client.disconnect();
    }
    this.clients.clear();
    this.connectPromise = undefined;
  }

  /** Get all tools from all connected MCP servers, with mcp__<server>__<tool> prefix. */
  async getAllTools(): Promise<LlmTool[]> {
    await this.ensureConnected();
    const tools: LlmTool[] = [];
    for (const client of this.clients.values()) {
      if (client.isConnected) {
        tools.push(...await client.toLlmTools());
      }
    }
    return tools;
  }

  /** Call a tool on the appropriate MCP server. Tool name format: mcp__<server>__<tool> */
  async callTool(prefixedName: string, args: Record<string, any>): Promise<string> {
    logger.debug('MCP: callTool ' + prefixedName);
    await this.ensureConnected();
    const parts = prefixedName.split('__');
    if (parts.length < 3 || parts[0] !== 'mcp') {
      return JSON.stringify({ error: `invalid MCP tool name: ${prefixedName}` });
    }
    const serverName = parts[1];
    const toolName = parts.slice(2).join('__');
    const client = this.clients.get(serverName);
    if (!client || !client.isConnected) {
      return JSON.stringify({ error: `MCP server '${serverName}' not connected` });
    }
    const result = await client.callTool(toolName, args);
    // Extract text content from result
    const textParts = result.content.filter((c: any) => c.type === 'text').map((c: any) => c.text);
    return textParts.join('\n') || JSON.stringify(result);
  }

  /** Check if a tool name belongs to an MCP server. */
  isMcpTool(name: string): boolean {
    return name.startsWith('mcp__');
  }

  /** Get list of connected server names. */
  getConnectedServers(): string[] {
    return Array.from(this.clients.entries())
      .filter(([, c]) => c.isConnected)
      .map(([name]) => name);
  }

  /** Disconnect a specific server by name. Returns true if found and disconnected. */
  async disconnectServer(name: string): Promise<boolean> {
    const client = this.clients.get(name);
    if (!client) return false;
    await client.disconnect();
    this.clients.delete(name);
    return true;
  }

  /** Reconnect a specific server by name using its original config from VS Code settings. */
  async reconnectServer(name: string): Promise<boolean> {
    const config = this.getServerConfig(name);
    if (!config) return false;
    // Disconnect existing client if any
    const existing = this.clients.get(name);
    if (existing) {
      await existing.disconnect();
    }
    const client = this.createClient(config);
    try {
      await client.connect();
      const tools = await client.toLlmTools();
      logger.info('MCP: reconnected to ' + name + ' (' + tools.length + ' tools)');
      this.clients.set(name, client);
      return true;
    } catch (err) {
      console.error(`[McpManager] Failed to reconnect to ${name}: ${err instanceof Error ? err.message : err}`);
      this.clients.delete(name);
      return false;
    }
  }

  /** Look up the original config for a named server from VS Code settings. */
  getServerConfig(name: string): McpServerConfig | undefined {
    const configs = vscode.workspace.getConfiguration('adoCode').get<McpServerConfig[]>('mcp.servers', []);
    return configs.find(c => c.name === name);
  }
}
