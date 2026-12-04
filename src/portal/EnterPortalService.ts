/**
 * enter.ne1.dev provisioning, shared by the command palette and the webview.
 *
 * The three surfaces (palette commands, Setup Wizard, Configuration page) must
 * behave identically — same secret keys, same settings writes, same failure
 * wording — so the logic lives here once and each surface only decides how to
 * ask for input and how to render the answer.
 *
 * Framework-free on purpose (no `vscode` import): secrets, settings and the
 * logger are injected, which keeps this unit-testable without an extension host.
 */
import {
  DEFAULT_PORTAL_URL,
  EnterPortalClient,
  EnterPortalError,
  type EnterPortalKeyInfo,
  type EnterPortalUsage,
  type PortalFetch,
} from './EnterPortalClient';
import type {
  EnterPortalCredentials,
  EnterPortalStatus,
  EnterPortalUsageSummary,
} from '../shared/enterPortal';

/** SecretStorage keys owned by this integration. */
export const ENTER_SECRET_COOKIE = 'adoCode.enter.sessionCookie';
export const ENTER_SECRET_EMAIL = 'adoCode.enter.email';
export const ENTER_SECRET_NAME = 'adoCode.enter.name';

/** The chat settings a successful sign-in provisions. */
export const ENTER_SETTING_KEYS = {
  provider: 'llmProvider',
  apiUrl: 'llmApiUrl',
  apiKey: 'llmApiKey',
  model: 'llmModel',
} as const;

export interface EnterSecrets {
  get(key: string): Promise<string | undefined>;
  store(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface EnterLogSink {
  info(message: string, data?: unknown): void;
  warn(message: string, data?: unknown): void;
  error(message: string, data?: unknown): void;
}

/**
 * The settings port. `write` must pick the scope that is not shadowed — the
 * host passes the same scope-aware writer the Configuration page uses.
 */
export interface EnterSettingsPort {
  read(key: string, fallback: string): string;
  write(key: string, value: string): Promise<void>;
}

export interface EnterPortalServiceDeps {
  secrets: EnterSecrets;
  logger: EnterLogSink;
  settings: EnterSettingsPort;
  /** `adoCode.enter.portalUrl`, normalised. */
  portalBaseUrl: () => string;
  /** Injected for tests; the real one is `fetch`. */
  fetch?: PortalFetch;
}

export interface EnterSignInOutcome {
  credentials: EnterPortalCredentials;
  /** created | regenerated | retrieved — what the portal did with the key. */
  outcome: string | null;
  /** False when the portal published no envelope key and the password went plain. */
  encrypted: boolean;
}

export class EnterPortalService {
  private readonly deps: EnterPortalServiceDeps;

  constructor(deps: EnterPortalServiceDeps) {
    this.deps = deps;
  }

  /** Fresh client per call so a changed `portalUrl` is honoured immediately. */
  client(): EnterPortalClient {
    return new EnterPortalClient({ baseUrl: this.portalBaseUrl(), fetch: this.deps.fetch });
  }

  portalBaseUrl(): string {
    return (this.deps.portalBaseUrl() || '').trim() || DEFAULT_PORTAL_URL;
  }

  /**
   * Cheap local status: whether a session cookie is stored. It deliberately does
   * not hit the network — the UI asks for this on every mount, and the portal is
   * behind the office network. A stale cookie is caught by the next real call.
   */
  async status(): Promise<EnterPortalStatus> {
    const [cookie, email, name] = await Promise.all([
      this.deps.secrets.get(ENTER_SECRET_COOKIE),
      this.deps.secrets.get(ENTER_SECRET_EMAIL),
      this.deps.secrets.get(ENTER_SECRET_NAME),
    ]);
    return {
      connected: Boolean(cookie),
      email: email ?? null,
      name: name ?? null,
      portalUrl: this.portalBaseUrl(),
    };
  }

  /**
   * Sign in, remember the session, and read the provisioned credentials.
   *
   * The cookie is stored before the key is read: if `/api/me/key` fails the user
   * is still signed in and a retry does not have to ask for the password again.
   */
  async signIn(email: string, password: string): Promise<EnterSignInOutcome> {
    const portal = this.client();
    const session = await portal.signIn(email.trim(), password);
    await this.deps.secrets.store(ENTER_SECRET_COOKIE, session.cookie);
    if (email.trim()) {
      await this.deps.secrets.store(ENTER_SECRET_EMAIL, email.trim());
    }
    if (session.user.name) {
      await this.deps.secrets.store(ENTER_SECRET_NAME, session.user.name);
    }

    const keyInfo = await portal.key(session.cookie);
    // A degraded catalogue endpoint must not cost the user their credentials.
    const catalogue = await portal.models(session.cookie).catch(() => ({
      models: [] as string[],
      restricted: false,
      endpoint: '',
    }));

    this.deps.logger.info('enter.ne1.dev sign-in', {
      email: keyInfo.email || email.trim(),
      outcome: session.outcome,
      endpoint: keyInfo.endpoint,
      models: catalogue.models.length,
      encrypted: session.encrypted,
    });

    return { credentials: toCredentials(keyInfo, session.user.email ?? email.trim(), catalogue), outcome: session.outcome, encrypted: session.encrypted };
  }

  /** Write the provisioned values where the chat reads them. */
  async applyCredentials(credentials: EnterPortalCredentials, model?: string): Promise<void> {
    await this.deps.settings.write(ENTER_SETTING_KEYS.provider, 'openai');
    await this.deps.settings.write(ENTER_SETTING_KEYS.apiUrl, credentials.endpoint);
    await this.deps.settings.write(ENTER_SETTING_KEYS.apiKey, credentials.key);
    if (model) {
      await this.deps.settings.write(ENTER_SETTING_KEYS.model, model);
    }
  }

  /** Current model from settings; the UI offers it as the default choice. */
  currentModel(): string {
    return this.deps.settings.read(ENTER_SETTING_KEYS.model, '');
  }

  /**
   * Drop the session server-side (best effort) and locally.
   *
   * The minted API key is deliberately left in the settings: it keeps working
   * server-side, so wiping a working configuration on "sign out" would only
   * break the chat for no security gain.
   */
  async signOut(): Promise<void> {
    const cookie = await this.deps.secrets.get(ENTER_SECRET_COOKIE);
    if (cookie) {
      await this.client().signOut(cookie).catch(() => undefined);
    }
    await this.clearSession();
  }

  /** Forget the stored session without touching the server. */
  async clearSession(): Promise<void> {
    await this.deps.secrets.delete(ENTER_SECRET_COOKIE);
    await this.deps.secrets.delete(ENTER_SECRET_NAME);
    // The email is kept: it is not a credential and it pre-fills the next sign-in.
  }

  /** Spend for a range (portal default: the last 30 days). */
  async usage(range: { startDate?: string; endDate?: string } = {}): Promise<EnterPortalUsageSummary> {
    const cookie = await this.requireCookie();
    const usage = await this.client()
      .usage(cookie, range)
      .catch(async err => {
        await this.dropIfUnauthorized(err);
        throw err;
      });
    return toUsageSummary(usage);
  }

  /** Rotate the key: the old one stops working immediately. */
  async regenerate(): Promise<{ key: string; expiresAt: string | null }> {
    const cookie = await this.requireCookie();
    const rotated = await this.client()
      .regenerate(cookie)
      .catch(async err => {
        await this.dropIfUnauthorized(err);
        throw err;
      });
    await this.deps.settings.write(ENTER_SETTING_KEYS.apiKey, rotated.key);
    this.deps.logger.info('enter.ne1.dev key regenerated', { expiresAt: rotated.expiresAt });
    return rotated;
  }

  private async requireCookie(): Promise<string> {
    const cookie = await this.deps.secrets.get(ENTER_SECRET_COOKIE);
    if (!cookie) {
      throw new EnterPortalError('Not signed in to enter.ne1.dev.', 'auth', 401);
    }
    return cookie;
  }

  /**
   * A 401/403 means the stored cookie is dead. Deleting it here is what stops
   * every later call from re-failing with the same stale credential.
   */
  private async dropIfUnauthorized(err: unknown): Promise<void> {
    if (err instanceof EnterPortalError && err.code === 'auth') {
      await this.clearSession();
    }
  }
}

/**
 * Which model to store when the Configuration page signs in.
 *
 * The configured model is kept only if the portal actually offers it: storing
 * a model the key cannot call would turn the next chat message into a 404 that
 * reads like a broken key. With no catalogue (degraded portal) the configured
 * model is the only sensible answer.
 */
export function pickAppliedModel(configured: string | undefined, models: string[]): string | undefined {
  if (configured && models.includes(configured)) {
    return configured;
  }
  if (models.length > 0) {
    return models[0];
  }
  return configured || undefined;
}
/** One error string for every surface — the portal messages are already user-facing. */
export function describeEnterPortalError(err: unknown): string {
  if (err instanceof EnterPortalError) {
    return err.message;
  }
  return err instanceof Error ? err.message : String(err);
}

function toCredentials(
  keyInfo: EnterPortalKeyInfo,
  email: string,
  catalogue: { models: string[]; restricted: boolean },
): EnterPortalCredentials {
  return {
    email: keyInfo.email || email,
    endpoint: keyInfo.endpoint,
    key: keyInfo.key,
    expiresAt: keyInfo.expiresAt,
    models: catalogue.models,
    restricted: catalogue.restricted,
  };
}

/** Narrow the client's rich usage shape to what the UI renders. */
export function toUsageSummary(usage: EnterPortalUsage): EnterPortalUsageSummary {
  return {
    email: usage.email,
    startDate: usage.startDate,
    endDate: usage.endDate,
    totalSpend: usage.totalSpend,
    daily: usage.daily.map(d => ({
      date: d.date,
      spend: d.spend,
      totalTokens: d.totalTokens,
      totalRequests: d.totalRequests,
    })),
    byModel: usage.byModel.map(m => ({
      model: m.model,
      spend: m.spend,
      totalTokens: m.totalTokens,
      requestCount: m.requestCount,
    })),
  };
}
