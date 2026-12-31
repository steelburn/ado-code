/**
 * Credentials at rest — the one place ADO Code's secrets live.
 *
 * The ADO PAT and the LLM API key used to sit in `adoCode.adoPat` /
 * `adoCode.llmApiKey`, ordinary settings: writable into a committable
 * `.vscode/settings.json`, carried by Settings Sync to every machine the user
 * signs into, and readable by any extension. They now live in VS Code's
 * SecretStorage (OS keyring, with whatever fallback VS Code provides), which is
 * what `adoCode.enter.*` and the remote-agent tokens already used.
 *
 * Two shapes, on purpose:
 *   - `SecretCache.get()` is SYNCHRONOUS, because `getSettings()` is synchronous
 *     and is called from code paths that cannot await. The cache is hydrated
 *     once at activation, before any provider, command or webview is registered.
 *   - `adapter()` returns the async `{ get, store, delete }` shape the services
 *     already consume (RemoteTokenStore, EnterPortalService), so they keep
 *     working unchanged — there is one adapter, not three copies of it.
 *
 * Framework-free (no `vscode` import): the storage is injected, so the cache and
 * the migration can be tested against a fake store with no real keyring.
 */

/** The minimal slice of `vscode.SecretStorage` the cache needs. */
export interface SecretStorageLike {
  get(key: string): Thenable<string | undefined>;
  store(key: string, value: string): Thenable<void>;
  delete(key: string): Thenable<void>;
}

/** The async adapter shape the services consume. */
export interface SecretAdapter {
  get(key: string): Promise<string | undefined>;
  store(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

/** SecretStorage keys owned by ADO Code. */
export const SECRET_KEYS = {
  adoPat: 'adoCode.adoPat',
  llmApiKey: 'adoCode.llmApiKey',
  orgPat: (orgName: string): string => `adoCode.orgPat.${orgName}`,
};

/**
 * Settings whose value is a credential. The settings writer refuses these keys:
 * a write here would put the value back into settings.json, which is the whole
 * bug this module exists to fix.
 */
export const SECRET_SETTING_KEYS: Readonly<Record<string, string>> = {
  adoPat: SECRET_KEYS.adoPat,
  llmApiKey: SECRET_KEYS.llmApiKey,
};

export class SecretCache {
  private readonly values = new Map<string, string>();
  private readonly listeners = new Set<(key: string) => void>();

  constructor(private readonly storage: SecretStorageLike) {}

  /**
   * Fired after a secret is stored or deleted. The extension uses it to rebuild
   * its service bundle: a PAT or API key no longer lives in a setting, so the
   * `onDidChangeConfiguration` event that used to signal "credentials changed"
   * never fires for it.
   */
  onDidChange(listener: (key: string) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notifyChanged(key: string): void {
    for (const listener of this.listeners) {
      try {
        listener(key);
      } catch {
        // A listener must never break the credential write.
      }
    }
  }

  /**
   * Load every secret ADO Code knows about: the two single credentials plus one
   * per organization. Called once at activation. A locked keyring or a corrupt
   * store must never stop activation — the key simply reads as unset and the
   * chat view falls back to its "not configured" state.
   *
   * @returns the keys that actually had a value.
   */
  async hydrate(orgNames: string[] = []): Promise<string[]> {
    const keys = [
      SECRET_KEYS.adoPat,
      SECRET_KEYS.llmApiKey,
      ...orgNames.filter(name => typeof name === 'string' && name !== '').map(name => SECRET_KEYS.orgPat(name)),
    ];
    // One round-trip per key, issued together: a keyring read is an IPC call to
    // the main process, and hydration used to await them one after another on
    // the activation path. Order is preserved in the returned key list.
    const values = await Promise.all(
      keys.map(async key => {
        try {
          const value = await this.storage.get(key);
          return typeof value === 'string' && value !== '' ? value : undefined;
        } catch {
          // Keyring unavailable: leave the key unset, keep hydrating the rest.
          return undefined;
        }
      }),
    );
    const hydrated: string[] = [];
    values.forEach((value, i) => {
      if (value !== undefined) {
        this.values.set(keys[i], value);
        hydrated.push(keys[i]);
      }
    });
    return hydrated;
  }

  /** Synchronous read — `getSettings()` must not become async. */
  get(key: string): string | undefined {
    const value = this.values.get(key);
    return value === '' ? undefined : value;
  }

  /**
   * Re-read one key straight from storage, updating the cache.
   *
   * `get()` answers from the in-memory map, which is only filled by `hydrate()`
   * or `set()`. A caller that has not hydrated yet — the legacy-secret
   * migration — would read "unset" and overwrite a credential the user has
   * re-authenticated in the meantime. Only a real storage read can tell.
   */
  async refresh(key: string): Promise<string | undefined> {
    let stored: string | undefined;
    try {
      stored = await this.storage.get(key);
    } catch {
      // Keyring unavailable: report unset rather than failing activation.
      stored = undefined;
    }
    if (typeof stored === 'string' && stored !== '') {
      this.values.set(key, stored);
      return stored;
    }
    this.values.delete(key);
    return undefined;
  }

  /** Write through to secret storage, then the cache. */
  async set(key: string, value: string): Promise<void> {
    if (value === '') {
      await this.delete(key);
      return;
    }
    await this.storage.store(key, value);
    this.values.set(key, value);
    this.notifyChanged(key);
  }

  async delete(key: string): Promise<void> {
    await this.storage.delete(key);
    this.values.delete(key);
    this.notifyChanged(key);
  }

  /**
   * The async `{ get, store, delete }` adapter. `get` falls back to the raw
   * store for keys outside the hydrated set (enter-portal cookie/email, remote
   * agent tokens) so those keep working without being listed here.
   */
  adapter(): SecretAdapter {
    return {
      get: async (key: string): Promise<string | undefined> => {
        const cached = this.get(key);
        if (cached !== undefined) return cached;
        try {
          const value = await this.storage.get(key);
          if (typeof value === 'string' && value !== '') {
            this.values.set(key, value);
            return value;
          }
        } catch {
          // Keyring unavailable — report "no value" rather than throwing into
          // the caller's request path.
        }
        return undefined;
      },
      store: (key: string, value: string): Promise<void> => this.set(key, value),
      delete: (key: string): Promise<void> => this.delete(key),
    };
  }
}

let active: SecretCache | null = null;

/** Install the activation-time cache as the one every reader uses. */
export function setActiveSecretCache(cache: SecretCache | null): void {
  active = cache;
}

export function activeSecretCache(): SecretCache | null {
  return active;
}

/**
 * Synchronous credential read for `getSettings()`. Returns '' when storage is
 * not up yet, which is indistinguishable — and that is correct — from "no
 * credential configured": the UI then asks for one.
 */
export function secretValue(key: string): string {
  return active?.get(key) ?? '';
}

/**
 * The cache, or a clear error. Used by writers that must not silently drop a
 * credential when storage was never hydrated.
 */
export function requireSecretCache(): SecretCache {
  if (!active) {
    throw new Error('ADO Code: secret storage is not initialised — the credential cannot be read or written yet');
  }
  return active;
}

/** Test hook: drop the active cache so module state cannot leak between tests. */
export function resetActiveSecretCache(): void {
  active = null;
}
