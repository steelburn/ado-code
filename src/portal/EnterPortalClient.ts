/**
 * Client for the enter.ne1.dev LLM access portal (a LiteLLM self-service front door).
 *
 * The portal is NOT an LLM API: it hands out the credentials and the endpoint
 * that the OpenAI-compatible provider then talks to. This file therefore only
 * covers the portal's own JSON API (`/api/session`, `/api/me/key`,
 * `/api/me/models`, `/api/me/usage`), never a chat request.
 *
 * Two properties matter more than the happy path here:
 *  - the password must not travel in clear text. `/api/login-key` publishes an
 *    RSA public key and `passwordCipher` is the RSA-OAEP(SHA-256) envelope the
 *    portal's own web UI uses. We encrypt and fall back to plaintext only when
 *    the key endpoint itself is unreachable (the portal still documents that
 *    mode), so a portal with the envelope disabled keeps working.
 *  - the session lives in a cookie, which `fetch` does not persist for us (the
 *    extension host is not a browser jar). Cookies are captured from
 *    `set-cookie` and handed back to callers, who store them.
 *
 * The client is framework-free (no `vscode` import) with `fetch` injected, so
 * the whole surface is unit-testable without an extension host.
 */
import * as crypto from 'crypto';

/** Public origin of the portal; override with `adoCode.enter.portalUrl`. */
export const DEFAULT_PORTAL_URL = 'https://enter.ne1.dev';

/** Minimal `fetch` shape, injected so tests need no network. */
export type PortalFetch = (url: string, init?: RequestInit) => Promise<Response>;

export type PortalErrorCode = 'timeout' | 'network' | 'http' | 'auth' | 'parse';

/** Every failure the portal can produce, in one type the UI can format. */
export class EnterPortalError extends Error {
  constructor(
    message: string,
    readonly code: PortalErrorCode = 'http',
    readonly status?: number,
  ) {
    super(message);
    this.name = 'EnterPortalError';
  }
}

export interface EnterPortalUser {
  email: string | null;
  name: string | null;
}

export interface EnterPortalKeyInfo {
  email: string;
  key: string;
  /** Ready-to-use OpenAI-compatible base URL, e.g. `https://api.ne1.dev/v1`. */
  endpoint: string;
  proxyBaseUrl: string;
  expiresAt: string | null;
}

export interface EnterPortalModels {
  models: string[];
  /** true = the list is the key's allow-list, false = the whole proxy catalogue. */
  restricted: boolean;
  endpoint: string;
}

export interface EnterPortalUsagePoint {
  date: string;
  spend: number;
  totalTokens: number;
  totalRequests: number;
}

export interface EnterPortalModelSpend {
  model: string;
  spend: number;
  totalTokens: number;
  requestCount: number;
}

export interface EnterPortalUsage {
  email: string;
  startDate: string;
  endDate: string;
  totalSpend: number;
  daily: EnterPortalUsagePoint[];
  byModel: EnterPortalModelSpend[];
}

export interface EnterPortalSignInResult {
  /** `cookie` header value to reuse for the session endpoints. */
  cookie: string;
  user: EnterPortalUser;
  /** created | regenerated | retrieved — what the portal did with the key. */
  outcome: string | null;
  /** False when the envelope key was unavailable and the password went plain. */
  encrypted: boolean;
}

export interface EnterPortalOptions {
  baseUrl?: string;
  fetch?: PortalFetch;
  /** Per-request ceiling; the portal is behind the office network / a VPN. */
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 15_000;

export class EnterPortalClient {
  private readonly baseUrl: string;
  private readonly doFetch: PortalFetch;
  private readonly timeoutMs: number;

  constructor(options: EnterPortalOptions = {}) {
    this.baseUrl = normalizePortalUrl(options.baseUrl ?? DEFAULT_PORTAL_URL);
    this.doFetch = options.fetch ?? ((url, init) => fetch(url, init));
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /** Absolute URL for a portal path — the UI links to `humanDocs` etc. from it. */
  url(path: string): string {
    return `${this.baseUrl}${path.startsWith('/') ? path : `/${path}`}`;
  }

  /** Public RSA-OAEP key used to envelope the password. */
  async loginKey(): Promise<string> {
    const body = await this.json<{ publicKeyPem?: string }>('/api/login-key');
    const pem = body.publicKeyPem;
    if (!pem || typeof pem !== 'string') {
      throw new EnterPortalError('The portal did not return a login key.', 'parse');
    }
    return pem;
  }

  /**
   * RSA-OAEP with SHA-256, base64 — the envelope the portal's web UI produces
   * with `crypto.subtle.encrypt({ name: 'RSA-OAEP' }, key, password)`.
   */
  static encryptPassword(publicKeyPem: string, password: string): string {
    return crypto
      .publicEncrypt(
        { key: publicKeyPem, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
        Buffer.from(password, 'utf8'),
      )
      .toString('base64');
  }

  /**
   * Sign in with org credentials and get the session cookie back.
   *
   * The envelope is attempted first; if the portal has no login key (older
   * deployment, or `/api/login-key` blocked by a proxy) the plaintext mode the
   * API documents is used instead rather than failing the whole sign-in.
   */
  async signIn(email: string, password: string): Promise<EnterPortalSignInResult> {
    let encrypted: boolean;
    let body: Record<string, string> = { email, password };
    try {
      const pem = await this.loginKey();
      body = { email, passwordCipher: EnterPortalClient.encryptPassword(pem, password) };
      encrypted = true;
    } catch {
      encrypted = false;
    }

    const response = await this.request('/api/session', { method: 'POST', body });
    const payload = await readJson<{ email?: string | null; name?: string | null; outcome?: string }>(response);
    const cookie = cookieHeader(cookiesFrom(response));
    if (!cookie) {
      throw new EnterPortalError('The portal accepted the sign-in but sent no session cookie.', 'parse');
    }
    return {
      cookie,
      user: { email: payload.email ?? email, name: payload.name ?? null },
      outcome: payload.outcome ?? null,
      encrypted,
    };
  }

  /** Current session identity, or null when the cookie is stale/absent. */
  async session(cookie: string | undefined): Promise<EnterPortalUser | null> {
    if (!cookie) {
      return null;
    }
    const response = await this.request('/api/session', { method: 'GET', cookie }).catch(err => {
      if (err instanceof EnterPortalError && err.status === 401) {
        return undefined;
      }
      throw err;
    });
    if (!response) {
      return null;
    }
    const payload = await readJson<{ email?: string | null; name?: string | null }>(response);
    if (!payload.email && !payload.name) {
      return null;
    }
    return { email: payload.email ?? null, name: payload.name ?? null };
  }

  /** Drop the cookie server-side. The minted key is untouched. */
  async signOut(cookie: string | undefined): Promise<void> {
    if (!cookie) {
      return;
    }
    await this.request('/api/session', { method: 'DELETE', cookie }).catch(() => undefined);
  }

  /** The stored LiteLLM key plus the endpoint it belongs to. */
  async key(cookie: string | undefined): Promise<EnterPortalKeyInfo> {
    const payload = await this.json<Partial<EnterPortalKeyInfo>>('/api/me/key', { cookie });
    if (!payload.key || !payload.endpoint) {
      throw new EnterPortalError('The portal returned no API key. Sign in again.', 'parse');
    }
    return {
      email: payload.email ?? '',
      key: payload.key,
      endpoint: payload.endpoint,
      proxyBaseUrl: payload.proxyBaseUrl ?? payload.endpoint.replace(/\/v1\/?$/, ''),
      expiresAt: payload.expiresAt ?? null,
    };
  }

  /** Models the key may call. `restricted=false` means the whole catalogue. */
  async models(cookie: string | undefined): Promise<EnterPortalModels> {
    const payload = await this.json<Partial<EnterPortalModels>>('/api/me/models', { cookie });
    return {
      models: Array.isArray(payload.models) ? payload.models.filter(m => typeof m === 'string') : [],
      restricted: payload.restricted === true,
      endpoint: payload.endpoint ?? '',
    };
  }

  /** Spend for a range; the portal defaults to the last 30 days. */
  async usage(cookie: string | undefined, range: { startDate?: string; endDate?: string } = {}): Promise<EnterPortalUsage> {
    const query = new URLSearchParams();
    if (range.startDate) {
      query.set('start_date', range.startDate);
    }
    if (range.endDate) {
      query.set('end_date', range.endDate);
    }
    const suffix = query.toString() ? `?${query.toString()}` : '';
    const payload = await this.json<Partial<EnterPortalUsage>>(`/api/me/usage${suffix}`, { cookie });
    return {
      email: payload.email ?? '',
      startDate: payload.startDate ?? '',
      endDate: payload.endDate ?? '',
      totalSpend: toNumber(payload.totalSpend),
      daily: Array.isArray(payload.daily)
        ? payload.daily.map(d => ({
            date: String(d?.date ?? ''),
            spend: toNumber(d?.spend),
            totalTokens: toNumber(d?.totalTokens),
            totalRequests: toNumber(d?.totalRequests),
          }))
        : [],
      byModel: Array.isArray(payload.byModel)
        ? payload.byModel.map(m => ({
            model: String(m?.model ?? ''),
            spend: toNumber(m?.spend),
            totalTokens: toNumber(m?.totalTokens),
            requestCount: toNumber(m?.requestCount),
          }))
        : [],
    };
  }

  /** Revoke the current key and mint a replacement (user-initiated rotation). */
  async regenerate(cookie: string | undefined): Promise<{ key: string; expiresAt: string | null }> {
    const payload = await this.json<{ key?: string; expiresAt?: string | null }>('/api/session/regenerate', {
      method: 'POST',
      cookie,
    });
    if (!payload.key) {
      throw new EnterPortalError('The portal did not return a new key.', 'parse');
    }
    return { key: payload.key, expiresAt: payload.expiresAt ?? null };
  }

  private async json<T>(path: string, options: { method?: string; cookie?: string; body?: unknown } = {}): Promise<T> {
    const response = await this.request(path, options);
    return readJson<T>(response);
  }

  private async request(
    path: string,
    options: { method?: string; cookie?: string; body?: unknown } = {},
  ): Promise<Response> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    if (options.cookie) {
      headers.Cookie = options.cookie;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    if (typeof (timer as { unref?: () => void }).unref === 'function') {
      (timer as { unref: () => void }).unref();
    }

    let response: Response;
    try {
      response = await this.doFetch(this.url(path), {
        method: options.method ?? 'GET',
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal: controller.signal,
        // The session is a cookie, so a redirect must not silently drop the body.
        redirect: 'follow',
      });
    } catch (err) {
      if (controller.signal.aborted) {
        throw new EnterPortalError(`enter.ne1.dev did not answer within ${Math.round(this.timeoutMs / 1000)}s.`, 'timeout');
      }
      throw new EnterPortalError(`Could not reach enter.ne1.dev: ${describe(err)}`, 'network');
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      throw new EnterPortalError(await errorMessage(response), response.status === 401 || response.status === 403 ? 'auth' : 'http', response.status);
    }
    return response;
  }
}

/** `https://enter.ne1.dev/` and `enter.ne1.dev` both mean the same origin. */
export function normalizePortalUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) {
    return DEFAULT_PORTAL_URL;
  }
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

/** `set-cookie` is one header per cookie in Node; keep only `name=value` pairs. */
function cookiesFrom(response: Response): string[] {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] };
  const raw = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [];
  const list = raw.length > 0 ? raw : [headers.get('set-cookie') ?? ''].filter(Boolean);
  return list.map(entry => String(entry).split(';')[0].trim()).filter(entry => entry.includes('='));
}

function cookieHeader(pairs: string[]): string {
  return pairs.join('; ');
}

async function readJson<T>(response: Response): Promise<T> {
  const text = await response.text();
  if (!text.trim()) {
    return {} as T;
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new EnterPortalError('enter.ne1.dev returned a response that is not JSON.', 'parse');
  }
}

/** The portal answers `{ error: "..." }`; fall back to the status text. */
async function errorMessage(response: Response): Promise<string> {
  const text = await response.text().catch(() => '');
  if (text.trim()) {
    try {
      const parsed = JSON.parse(text) as { error?: unknown; message?: unknown };
      const message = typeof parsed.error === 'string' ? parsed.error : typeof parsed.message === 'string' ? parsed.message : '';
      if (message) {
        return message;
      }
    } catch {
      // Not JSON — a proxy error page, most likely. Fall through to the snippet.
    }
    const snippet = text.replace(/\s+/g, ' ').trim().slice(0, 200);
    if (snippet) {
      return `${response.status} ${response.statusText}: ${snippet}`;
    }
  }
  return `${response.status} ${response.statusText || 'request failed'}`;
}

function toNumber(value: unknown): number {
  const n = typeof value === 'string' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) ? n : 0;
}

function describe(err: unknown): string {
  if (err instanceof Error) {
    const cause = (err as { cause?: unknown }).cause;
    if (cause instanceof Error && cause.message) {
      return `${err.message} (${cause.message})`;
    }
    return err.message;
  }
  return String(err);
}
