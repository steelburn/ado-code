import * as assert from 'assert';
import * as vscode from 'vscode';
import {
  SecretCache,
  SECRET_KEYS,
  SECRET_SETTING_KEYS,
  type SecretStorageLike,
  setActiveSecretCache,
  resetActiveSecretCache,
  secretValue,
} from '../../../config/secretStore';
import { migrateLegacySecrets } from '../../../config/secretMigration';
import {
  getSettings,
  persistSetting,
  updateSettingRespectingScope,
} from '../../../config/settings';

// H1 — credentials at rest.
//
// The migration and the cache are framework-free on purpose: everything they
// touch (secret storage, the configuration object, the two logger sinks) is
// injected, so the tests run against fakes with no keyring and no VS Code.
//
// The behaviour being pinned down is the one a user notices after upgrading:
// the PAT is in settings.json before activation, in the keyring after it, and
// gone from settings.json the moment it is safely stored.

const ctx = { global: 'Global', workspace: 'Workspace', workspaceFolder: 'WorkspaceFolder' } as const;
type Scope = keyof typeof ctx;

class FakeStorage implements SecretStorageLike {
  readonly data = new Map<string, string>();
  /** Number of store() calls — proves a re-run does not rewrite what is there. */
  writes = 0;
  constructor(initial: Record<string, string> = {}) {
    for (const [k, v] of Object.entries(initial)) this.data.set(k, v);
  }
  async get(key: string): Promise<string | undefined> { return this.data.get(key); }
  async store(key: string, value: string): Promise<void> { this.writes++; this.data.set(key, value); }
  async delete(key: string): Promise<void> { this.data.delete(key); }
}

interface Bag { [key: string]: unknown }

/** A WorkspaceConfiguration stand-in: one bag per scope, like the real thing. */
/** `ConfigurationTarget` is a numeric enum in the stub; accept either form. */
const SCOPE_BY_TARGET: Record<number, Scope> = { 1: 'global', 2: 'workspace', 3: 'workspaceFolder' };

function targetScope(target: string | number | undefined): Scope {
  if (typeof target === 'number') return SCOPE_BY_TARGET[target] ?? 'global';
  return (Object.keys(ctx) as Scope[]).find(s => ctx[s] === target) ?? 'global';
}

class FakeConfig {
  readonly bags: Record<Scope, Bag> = { global: {}, workspace: {}, workspaceFolder: {} };
  readonly updates: Array<{ key: string; value: unknown; target: string }> = [];
  inspect(key: string): vscode.WorkspaceConfiguration['inspect'] extends never ? never : unknown {
    const bag = (scope: Scope) => this.bags[scope][key];
    return {
      key,
      globalValue: bag('global'),
      workspaceValue: bag('workspace'),
      workspaceFolderValue: bag('workspaceFolder'),
    };
  }
  get(key: string, defaultValue?: unknown): unknown {
    for (const scope of ['workspaceFolder', 'workspace', 'global'] as Scope[]) {
      const v = this.bags[scope][key];
      if (v !== undefined) return v;
    }
    return defaultValue;
  }
  async update(key: string, value: unknown, target?: string | number): Promise<void> {
    const scope = targetScope(target);
    this.updates.push({ key, value, target: ctx[scope] });
    if (value === undefined) delete this.bags[scope][key];
    else this.bags[scope][key] = value;
  }
}

function migrationFixture(initial: { global?: Bag; workspace?: Bag; secrets?: Record<string, string> }) {
  const config = new FakeConfig();
  Object.assign(config.bags.global, initial.global ?? {});
  Object.assign(config.bags.workspace, initial.workspace ?? {});
  const storage = new FakeStorage(initial.secrets ?? {});
  const cache = new SecretCache(storage);
  const info: string[] = [];
  const warn: string[] = [];
  const notified: Array<{ message: string; level: string }> = [];
  const run = () => migrateLegacySecrets({
    config: config as unknown as vscode.WorkspaceConfiguration,
    targets: ctx as unknown as Record<Scope, vscode.ConfigurationTarget>,
    cache,
    logger: { info: (m: string) => info.push(m), warn: (m: string) => warn.push(m) },
    notify: (message: string, level: 'info' | 'warning') => notified.push({ message, level }),
  });
  return { config, storage, cache, info, warn, notified, run };
}

suite('H1 — credentials in SecretStorage', () => {
  suite('SecretCache', () => {
    test('hydrate pulls the configured keys and get() stays synchronous', async () => {
      const storage = new FakeStorage({ [SECRET_KEYS.adoPat]: 'pat-1', [SECRET_KEYS.llmApiKey]: 'key-1' });
      const cache = new SecretCache(storage);
      const hydrated = await cache.hydrate([]);
      assert.deepStrictEqual(hydrated.sort(), [SECRET_KEYS.adoPat, SECRET_KEYS.llmApiKey].sort());
      assert.strictEqual(cache.get(SECRET_KEYS.adoPat), 'pat-1');
      assert.strictEqual(cache.get(SECRET_KEYS.llmApiKey), 'key-1');
    });

    test('hydrate also loads the per-organization PAT keys', async () => {
      const storage = new FakeStorage({ [SECRET_KEYS.orgPat('contoso')]: 'org-pat' });
      const cache = new SecretCache(storage);
      await cache.hydrate(['contoso', 'fabrikam']);
      assert.strictEqual(cache.get(SECRET_KEYS.orgPat('contoso')), 'org-pat');
      assert.strictEqual(cache.get(SECRET_KEYS.orgPat('fabrikam')), undefined);
    });

    test('an empty stored value reads as unset, not as an empty credential', async () => {
      const storage = new FakeStorage({ [SECRET_KEYS.adoPat]: '' });
      const cache = new SecretCache(storage);
      await cache.hydrate([]);
      assert.strictEqual(cache.get(SECRET_KEYS.adoPat), undefined);
    });

    test('set() writes through to storage and updates the cache', async () => {
      const storage = new FakeStorage();
      const cache = new SecretCache(storage);
      await cache.set(SECRET_KEYS.llmApiKey, 'fresh');
      assert.strictEqual(storage.data.get(SECRET_KEYS.llmApiKey), 'fresh');
      assert.strictEqual(cache.get(SECRET_KEYS.llmApiKey), 'fresh');
    });

    test('delete() clears both sides', async () => {
      const storage = new FakeStorage({ [SECRET_KEYS.adoPat]: 'pat-1' });
      const cache = new SecretCache(storage);
      await cache.hydrate([]);
      await cache.delete(SECRET_KEYS.adoPat);
      assert.strictEqual(cache.get(SECRET_KEYS.adoPat), undefined);
      assert.strictEqual(storage.data.has(SECRET_KEYS.adoPat), false);
    });

    test('adapter() is the { get, store, delete } shape the services consume', async () => {
      const storage = new FakeStorage({ [SECRET_KEYS.adoPat]: 'pat-1' });
      const cache = new SecretCache(storage);
      await cache.hydrate([]);
      const adapter = cache.adapter();
      assert.strictEqual(await adapter.get(SECRET_KEYS.adoPat), 'pat-1');
      await adapter.store('other.key', 'v');
      assert.strictEqual(storage.data.get('other.key'), 'v');
      await adapter.delete('other.key');
      assert.strictEqual(storage.data.has('other.key'), false);
    });

    test('every credential key is declared machine-scoped and vice versa', () => {
      const keys = Object.keys(SECRET_SETTING_KEYS).sort();
      assert.deepStrictEqual(keys, ['adoPat', 'llmApiKey'].sort());
      assert.ok(SECRET_KEYS.adoPat && SECRET_KEYS.llmApiKey);
    });
  });

  suite('one-time migration from settings.json', () => {
    test('a global PAT moves into the keyring and leaves settings.json', async () => {
      const f = migrationFixture({ global: { adoPat: 'secret-pat' } });
      await f.run();

      assert.strictEqual(f.storage.data.get(SECRET_KEYS.adoPat), 'secret-pat');
      assert.strictEqual(f.config.bags.global.adoPat, undefined, 'settings.json still holds the PAT');
      assert.deepStrictEqual(f.config.updates.map(u => [u.key, u.value]),
        [['adoPat', undefined]], 'the clear must be written to the scope that held it');
      assert.strictEqual(f.config.updates[0].target, 'Global');
    });

    test('a workspace-scoped PAT is cleared where it was found and warned about', async () => {
      const f = migrationFixture({ workspace: { adoPat: 'committed-pat' } });
      await f.run();

      assert.strictEqual(f.storage.data.get(SECRET_KEYS.adoPat), 'committed-pat');
      assert.strictEqual(f.config.bags.workspace.adoPat, undefined);
      assert.strictEqual(f.config.updates[0].target, 'Workspace');
      // A credential in a committable file has been on disk / possibly in git:
      // the user is told to rotate it, not just that it moved.
      assert.ok(f.notified.some(n => n.level === 'warning' && /rotat/i.test(n.message)),
        `expected a rotate warning, got: ${JSON.stringify(f.notified)}`);
    });

    test('the log line names the setting, never the value', async () => {
      const f = migrationFixture({ global: { adoPat: 'super-secret-value', llmApiKey: 'another-secret' } });
      await f.run();

      const logged = [...f.info, ...f.warn, ...f.notified.map(n => n.message)].join('\n');
      assert.ok(logged.includes('adoPat'), 'expected the migrated key to be named');
      assert.ok(!logged.includes('super-secret-value'), 'the PAT value must never be logged');
      assert.ok(!logged.includes('another-secret'), 'the API key value must never be logged');
    });

    test('organizations[].pat moves to per-organization keys and is stripped', async () => {
      const orgs = [
        { name: 'contoso', url: 'https://dev.azure.com/contoso', pat: 'pat-a' },
        { name: 'fabrikam', url: 'https://dev.azure.com/fabrikam', pat: 'pat-b' },
      ];
      const f = migrationFixture({ global: { organizations: orgs } });
      await f.run();

      assert.strictEqual(f.storage.data.get(SECRET_KEYS.orgPat('contoso')), 'pat-a');
      assert.strictEqual(f.storage.data.get(SECRET_KEYS.orgPat('fabrikam')), 'pat-b');
      const written = f.config.bags.global.organizations as Array<Record<string, unknown>>;
      assert.ok(written && written.length === 2, 'organizations must survive the strip');
      assert.ok(written.every(o => o.pat === undefined), 'the pat field stayed behind');
      assert.strictEqual(written[0].name, 'contoso');
    });

    test('a second run is a no-op', async () => {
      const f = migrationFixture({ global: { adoPat: 'secret-pat' } });
      await f.run();
      const writesAfterFirst = f.storage.writes;

      await f.run();
      assert.strictEqual(f.storage.writes, writesAfterFirst, 'the keyring was rewritten');
      assert.strictEqual(f.config.updates.length, 1, 'the setting was cleared twice');
    });

    test('an existing keyring value is not overwritten by the legacy setting', async () => {
      // The keyring is authoritative: a value already there is newer than a
      // settings.json left over from 0.8.13.
      const f = migrationFixture({
        global: { adoPat: 'stale-pat' },
        secrets: { [SECRET_KEYS.adoPat]: 'current-pat' },
      });
      await f.run();

      assert.strictEqual(f.storage.data.get(SECRET_KEYS.adoPat), 'current-pat');
      assert.strictEqual(f.config.bags.global.adoPat, undefined, 'the stale setting should still be cleared');
    });

    test('a blank legacy value is ignored, not migrated', async () => {
      const f = migrationFixture({ global: { adoPat: '   ' } });
      await f.run();
      assert.strictEqual(f.storage.data.has(SECRET_KEYS.adoPat), false);
    });
  });

  suite('the writer refuses to put a credential back in settings', () => {
    test('updateSettingRespectingScope throws for both secret keys', async () => {
      const config = new FakeConfig() as unknown as vscode.WorkspaceConfiguration;
      for (const key of ['adoPat', 'llmApiKey']) {
        await assert.rejects(
          () => updateSettingRespectingScope(config, key, 'value'),
          /SecretStorage/,
          `${key} was written through the normal settings path`,
        );
      }
    });

    test('a normal setting still writes at the scope that already holds it', async () => {
      const raw = new FakeConfig();
      raw.bags.workspace.llmModel = 'old-model';
      await updateSettingRespectingScope(raw as unknown as vscode.WorkspaceConfiguration, 'llmModel', 'new-model');
      assert.strictEqual(raw.updates.length, 1);
      assert.strictEqual(raw.updates[0].target, 'Workspace');
    });

    test('persistSetting sends a credential to the keyring and never updates settings', async () => {
      const storage = new FakeStorage();
      const cache = new SecretCache(storage);
      setActiveSecretCache(cache);
      try {
        const config = new FakeConfig();
        await persistSetting(config as unknown as vscode.WorkspaceConfiguration, 'adoPat', 'new-pat');
        assert.strictEqual(storage.data.get(SECRET_KEYS.adoPat), 'new-pat');
        assert.deepStrictEqual(config.updates, [], 'a credential must not reach settings.json');
      } finally {
        resetActiveSecretCache();
      }
    });

    test('a blank credential means "unchanged", not "delete"', async () => {
      const storage = new FakeStorage();
      const cache = new SecretCache(storage);
      setActiveSecretCache(cache);
      try {
        await cache.set(SECRET_KEYS.llmApiKey, 'existing');
        const config = new FakeConfig();
        // The settings payload the webview round-trips has no secret in it, so
        // an empty string must not wipe the stored one.
        await persistSetting(config as unknown as vscode.WorkspaceConfiguration, 'llmApiKey', '');
        assert.strictEqual(storage.data.get(SECRET_KEYS.llmApiKey), 'existing');
      } finally {
        resetActiveSecretCache();
      }
    });
  });

  suite('getSettings reads the cache', () => {
    test('adoPat and llmApiKey come from the cache, organization PATs with them', async () => {
      // A per-org secret is keyed by the organization ID (findings 1+3): a label
      // may be edited or may repeat, so it cannot be the keyring key.
      const orgId = 'dev.azure.com/contoso';
      const storage = new FakeStorage({
        [SECRET_KEYS.adoPat]: 'cached-pat',
        [SECRET_KEYS.llmApiKey]: 'cached-key',
        [SECRET_KEYS.orgPat(orgId)]: 'org-pat',
      });
      const cache = new SecretCache(storage);
      await cache.hydrate([orgId]);
      setActiveSecretCache(cache);
      // The organization list itself still lives in settings — only its PAT
      // moved to the keyring — so the stub's configuration has to carry it.
      const adoConfig = vscode.workspace.getConfiguration('adoCode');
      await adoConfig.update('organizations', [
        { id: orgId, name: 'contoso', url: 'https://dev.azure.com/contoso', project: 'Contoso' },
      ], vscode.ConfigurationTarget.Global);
      try {
        const settings = getSettings();
        assert.strictEqual(settings.adoPat, 'cached-pat');
        assert.strictEqual(settings.llmApiKey, 'cached-key');
        const contoso = settings.organizations.find(o => o.id === orgId);
        assert.ok(contoso, 'contoso missing from settings.organizations');
        assert.strictEqual(contoso.pat, 'org-pat');
      } finally {
        await adoConfig.update('organizations', undefined, vscode.ConfigurationTarget.Global);
        resetActiveSecretCache();
      }
    });

    test('with no cache the credentials read as empty, not as a crash', () => {
      resetActiveSecretCache();
      assert.strictEqual(secretValue(SECRET_KEYS.adoPat), '');
    });
  });
});
