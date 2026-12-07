import { ClientRequest, IncomingMessage, request as httpRequest } from 'http';
import { RequestOptions, request as httpsRequest } from 'https';
import { isIP } from 'net';
import type { Duplex } from 'stream';

/**
 * Network plumbing shared by the MCP client and its OAuth provider: proxy
 * tunnelling (CONNECT for https, absolute-form for http), extra trust roots for
 * a corporate or tenant CA, and redirect resolution.
 *
 * Node built-ins only — this module must stay safe to bundle into the extension
 * host (no `vscode`, no dependencies).
 */

const DEFAULT_PORT: Record<string, number> = { 'http:': 80, 'https:': 443 };

/** How many 3xx hops an MCP endpoint may take before we give up. */
export const MAX_REDIRECTS = 5;

export interface McpTlsOptions {
  /** PEM strings of additional trusted roots. */
  ca?: string[];
  /** `false` accepts a self-signed server certificate. */
  rejectUnauthorized?: boolean;
}

export interface McpNetOptions extends McpTlsOptions {
  /**
   * Proxy URL (`http://user:pass@host:port`). When omitted the `HTTPS_PROXY` /
   * `HTTP_PROXY` environment variables are used; set `''` to force a direct
   * connection.
   */
  proxy?: string;
  /** Hosts that skip the proxy (`NO_PROXY` syntax). Defaults to `NO_PROXY`. */
  noProxy?: string[];
}

export interface McpRequestInit {
  method: string;
  headers: Record<string, string>;
}

function portOf(url: URL): string {
  return url.port || String(DEFAULT_PORT[url.protocol] ?? '');
}

function tlsOf(net: McpNetOptions): McpTlsOptions {
  const out: McpTlsOptions = {};
  const ca = (net.ca ?? []).filter((entry) => entry.trim().length > 0);
  if (ca.length) out.ca = ca;
  if (net.rejectUnauthorized === false) out.rejectUnauthorized = false;
  return out;
}

function splitHostPort(entry: string): { host: string; port?: string } {
  if (entry.startsWith('[')) {
    const end = entry.indexOf(']');
    if (end !== -1) {
      const rest = entry.slice(end + 1);
      return { host: entry.slice(0, end + 1), port: rest.startsWith(':') ? rest.slice(1) : undefined };
    }
  }
  const colon = entry.lastIndexOf(':');
  if (colon !== -1 && entry.indexOf(':') === colon) {
    return { host: entry.slice(0, colon), port: entry.slice(colon + 1) };
  }
  return { host: entry };
}

function noProxyEntries(net: McpNetOptions): string[] {
  const configured = net.noProxy
    ?.join(',')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (configured?.length) return configured;
  const env = process.env.NO_PROXY ?? process.env.no_proxy ?? '';
  return env.split(',').map((entry) => entry.trim()).filter(Boolean);
}

/** `true` when `target` matches a `NO_PROXY` entry and must bypass the proxy. */
export function bypassesProxy(target: URL, net: McpNetOptions = {}): boolean {
  const entries = noProxyEntries(net);
  if (!entries.length) return false;
  const host = target.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const port = portOf(target);
  for (const raw of entries) {
    if (raw === '*') return true;
    const entry = raw.toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
    if (!entry) continue;
    const { host: entryHost, port: entryPort } = splitHostPort(entry);
    const bare = entryHost.replace(/^\[|\]$/g, '').replace(/^\*?\./, '');
    if (!bare) continue;
    if (entryPort && entryPort !== port) continue;
    if (host === bare || host.endsWith(`.${bare}`)) return true;
  }
  return false;
}

/** Parse a proxy setting, tolerating a missing scheme (`host:8080`). */
function parseProxy(value: string): URL | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
    return url;
  } catch {
    return undefined;
  }
}

/** Loopback targets are never sent to an environment-provided proxy. */
function isLoopback(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return host === 'localhost' || host === '::1' || host === '0.0.0.0' || /^127\./.test(host);
}

/** The proxy to use for `target`, or `undefined` for a direct connection. */
export function proxyFor(target: URL, net: McpNetOptions = {}): URL | undefined {
  const fromConfig = net.proxy !== undefined;
  const explicit = fromConfig
    ? net.proxy ?? ''
    : process.env.HTTPS_PROXY ?? process.env.https_proxy ?? process.env.HTTP_PROXY ?? process.env.http_proxy ?? '';
  const proxy = parseProxy(explicit);
  if (!proxy) return undefined;
  if (!fromConfig && isLoopback(target.hostname)) return undefined;
  if (bypassesProxy(target, net)) return undefined;
  return proxy;
}

function proxyHeaders(proxy: URL): Record<string, string> {
  if (!proxy.username && !proxy.password) return {};
  const credentials = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
  return { 'proxy-authorization': `Basic ${Buffer.from(credentials).toString('base64')}` };
}

function directRequest(target: URL, init: McpRequestInit, net: McpNetOptions): ClientRequest {
  const isHttps = target.protocol === 'https:';
  const requestFn = isHttps ? httpsRequest : httpRequest;
  return requestFn({
    protocol: target.protocol,
    hostname: target.hostname,
    port: portOf(target),
    path: `${target.pathname}${target.search}`,
    method: init.method,
    headers: init.headers,
    ...(isHttps ? tlsOf(net) : {}),
  });
}

/** Plain http through a proxy: the request line carries the absolute URL. */
function absoluteFormRequest(target: URL, init: McpRequestInit, proxy: URL): ClientRequest {
  const requestFn = proxy.protocol === 'https:' ? httpsRequest : httpRequest;
  return requestFn({
    protocol: proxy.protocol,
    hostname: proxy.hostname,
    port: portOf(proxy),
    path: target.toString(),
    method: init.method,
    headers: { ...init.headers, host: target.host, ...proxyHeaders(proxy) },
  });
}

/** https through a proxy: CONNECT a tunnel, then TLS over the tunnel socket. */
function tunnelRequest(
  target: URL,
  init: McpRequestInit,
  proxy: URL,
  net: McpNetOptions,
): Promise<ClientRequest> {
  return new Promise((resolve, reject) => {
    const authority = `${target.hostname}:${portOf(target)}`;
    const connect = httpRequest({
      protocol: proxy.protocol,
      hostname: proxy.hostname,
      port: portOf(proxy),
      method: 'CONNECT',
      path: authority,
      headers: { host: authority, ...proxyHeaders(proxy) },
    });

    connect.on('connect', (res: IncomingMessage, socket: Duplex) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`MCP proxy ${proxy.host} refused CONNECT to ${authority} (HTTP ${res.statusCode})`));
        return;
      }
      // `socket` is accepted by ClientRequest at runtime but is not part of
      // RequestOptions in the Node typings, hence the widening cast.
      const options = {
        method: init.method,
        path: `${target.pathname}${target.search}`,
        headers: { ...init.headers, host: target.host },
        socket,
        agent: false,
        servername: isIP(target.hostname) ? undefined : target.hostname,
        ...tlsOf(net),
      } as RequestOptions & { socket: Duplex };
      resolve(httpsRequest(options as RequestOptions));
    });
    connect.on('error', (err: Error) => {
      reject(new Error(`MCP proxy ${proxy.host} unreachable: ${err.message}`));
    });
    connect.end();
  });
}

/**
 * Create a request for `target`, honouring the proxy and TLS settings. Async
 * because an https request through a proxy needs the CONNECT handshake first —
 * the returned request is ready to have its body written.
 */
export function openRequest(
  target: URL,
  init: McpRequestInit,
  net: McpNetOptions = {},
): Promise<ClientRequest> {
  const proxy = proxyFor(target, net);
  if (!proxy) return Promise.resolve(directRequest(target, init, net));
  if (target.protocol === 'http:') return Promise.resolve(absoluteFormRequest(target, init, proxy));
  return tunnelRequest(target, init, proxy, net);
}

export function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

/**
 * Absolute URL a 3xx points at. The HTTP method and body are always preserved —
 * a JSON-RPC exchange without its payload is worthless, so we deliberately do
 * not downgrade a POST to a GET on 303.
 */
export function resolveRedirect(target: string, location: string, hop: number): string {
  if (hop >= MAX_REDIRECTS) {
    throw new Error(`MCP endpoint redirected more than ${MAX_REDIRECTS} times (last: ${target})`);
  }
  let next: URL;
  try {
    next = new URL(location, target);
  } catch {
    throw new Error(`MCP endpoint redirected to an invalid location: ${location}`);
  }
  if (next.protocol !== 'http:' && next.protocol !== 'https:') {
    throw new Error(`MCP endpoint redirected to unsupported protocol "${next.protocol}"`);
  }
  return next.toString();
}

/** Origin (`scheme://host:port`) of an endpoint, or `''` when unparseable. */
export function originOf(target: string | undefined): string {
  if (!target) return '';
  try {
    return new URL(target).origin;
  } catch {
    return '';
  }
}
