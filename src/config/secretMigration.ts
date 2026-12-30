/**
 * One-time migration: settings.json -> VS Code secret storage.
 *
 * Version 0.8.14 moved `adoCode.adoPat`, `adoCode.llmApiKey` and
 * `organizations[].pat` out of settings and into SecretStorage. A user who
 * upgraded has the credential in settings.json and nothing in the keyring, so
 * activation moves it once, clears the setting in the scope that actually held
 * it, logs one line naming what moved (keys, never values) and tells the user.
 *
 * Two rules that matter:
 *   - Only the scope that HOLDS the value is cleared (`inspect`). A user who set
 *     a value globally and another in the workspace keeps the one we did not
 *     move; we never remove an unrelated scope.
 *   - A value found in workspace (or workspace-folder) settings gets a stronger
 *     notification: that file is committable and may already be in git history,
 *     so "it is safe now" is not the whole story — the user must rotate it.
 *
 * Framework-free (no `vscode` import) so the whole migration can be tested
 * against a fake configuration and a fake secret store.
 */
import { SECRET_KEYS, SECRET_SETTING_KEYS, type SecretCache } from './secretStore';

/** The slice of `vscode.WorkspaceConfiguration` the migration touches. */
export interface MigratableConfig {
  get<T>(key: string, defaultValue?: T): T;
  inspect<T>(key: string): MigratableInspection<T> | undefined;
  update(key: string, value: unknown, target?: unknown): Thenable<void>;
}

export interface MigratableInspection<T> {
  key?: string;
  globalValue?: T;
  workspaceValue?: T;
  workspaceFolderValue?: T;
}

/** `vscode.ConfigurationTarget` values, injected so this module stays vscode-free. */
export interface MigrationTargets {
  global: unknown;
  workspace: unknown;
  workspaceFolder: unknown;
}

export interface MigrationLogger {
  info(message: string): void;
  warn(message: string): void;
}

export interface MigrationResult {
  /** Single-credential setting keys that were moved, e.g. ['adoPat', 'llmApiKey']. */
  movedKeys: string[];
  /** Organization names whose `organizations[i].pat` was moved. */
  movedOrgs: string[];
  /** Moved keys that were found in a workspace-scoped (committable) settings file. */
  workspaceScoped: string[];
  /** Names moved out of the setting, ready for a log line or notification. */
  moved: string[];
}

export interface MigrateLegacySecretsOptions {
  config: MigratableConfig;
  targets: MigrationTargets;
  cache: SecretCache;
  logger?: MigrationLogger;
  /** Surface a message to the user. Injected so this module stays vscode-free. */
  notify?: (message: string, level: 'info' | 'warning') => void;
}

const SCOPES = ['global', 'workspace', 'workspaceFolder'] as const;
type Scope = (typeof SCOPES)[number];

function scopeValue(inspection: MigratableInspection<string>, scope: Scope): string | undefined {
  switch (scope) {
    case 'global':
      return inspection.globalValue;
    case 'workspace':
      return inspection.workspaceValue;
    case 'workspaceFolder':
      return inspection.workspaceFolderValue;
  }
}

function hasScopedValue<T>(inspection: MigratableInspection<T> | undefined): boolean {
  if (!inspection) return false;
  const present = (value: unknown): boolean =>
    value !== undefined && value !== null && !(typeof value === 'string' && value.trim() === '');
  return present(inspection.workspaceFolderValue) || present(inspection.workspaceValue) || present(inspection.globalValue);
}

/** Which scope currently holds `organizations`, preferring the narrowest one. */
function scopeHoldingOrganizations(
  inspection: MigratableInspection<Array<{ pat?: string }>> | undefined
): Scope | undefined {
  if (!inspection) return undefined;
  const withPat = (value: unknown): boolean =>
    Array.isArray(value) && value.some(org => org && typeof org.pat === 'string' && org.pat !== '');
  if (withPat(inspection.workspaceFolderValue)) return 'workspaceFolder';
  if (withPat(inspection.workspaceValue)) return 'workspace';
  if (withPat(inspection.globalValue)) return 'global';
  return undefined;
}

/**
 * Move every credential still sitting in settings into secret storage.
 * Idempotent: a second activation finds nothing to do and says nothing.
 */
export async function migrateLegacySecrets(options: MigrateLegacySecretsOptions): Promise<MigrationResult> {
  const { config, targets, cache, logger, notify } = options;
  const movedKeys: string[] = [];
  const movedOrgs: string[] = [];
  const workspaceScoped: string[] = [];

  for (const settingKey of Object.keys(SECRET_SETTING_KEYS)) {
    const secretKey = SECRET_SETTING_KEYS[settingKey];
    const inspection = config.inspect<string>(settingKey);
    let movedThisKey = false;
    for (const scope of SCOPES) {
      const value = scopeValue(inspection ?? {}, scope);
      if (typeof value !== 'string' || value.trim() === '') continue;
      // Secret storage wins when it already holds a value (the user may have
      // re-authenticated); the setting still gets cleared so the credential
      // does not linger in a file Settings Sync copies around.
      if (!(await cache.refresh(secretKey))) {
        await cache.set(secretKey, value);
      }
      await config.update(settingKey, undefined, targets[scope]);
      movedThisKey = true;
      if (scope !== 'global') workspaceScoped.push(settingKey);
    }
    if (movedThisKey) movedKeys.push(settingKey);
  }

  const orgInspection = config.inspect<Array<{ name: string; url: string; project: string; pat?: string }>>('organizations');
  const orgScope = scopeHoldingOrganizations(orgInspection);
  if (orgScope) {
    const orgs = config.get<Array<{ name: string; url: string; project: string; pat?: string }>>('organizations', []);
    const list = Array.isArray(orgs) ? orgs : [];
    const stripped: Array<{ name: string; url: string; project: string }> = [];
    for (const org of list) {
      if (!org || typeof org !== 'object') continue;
      const pat = typeof org.pat === 'string' ? org.pat : '';
      if (pat) {
        const secretKey = SECRET_KEYS.orgPat(org.name);
        if (!(await cache.refresh(secretKey))) {
          await cache.set(secretKey, pat);
        }
        movedOrgs.push(org.name);
        if (orgScope !== 'global') workspaceScoped.push(`organizations[${org.name}].pat`);
      }
      // `pat` never goes back into settings, whether it was moved now or not.
      stripped.push({ name: org.name, url: org.url, project: org.project });
    }
    if (movedOrgs.length > 0) {
      await config.update('organizations', stripped, targets[orgScope]);
    }
  }

  const moved = [...movedKeys, ...movedOrgs.map(name => `organizations[${name}].pat`)];

  if (moved.length === 0) {
    return { movedKeys, movedOrgs, workspaceScoped, moved };
  }

  // One line, keys only — never a value.
  logger?.info(`moved ${moved.join(', ')} out of settings.json into VS Code secret storage`);

  if (notify) {
    if (workspaceScoped.length > 0) {
      logger?.warn(
        `${workspaceScoped.join(', ')} was stored in a workspace settings file (committable, possibly in git history) — the user was told to rotate it`
      );
      notify(
        `ADO Code moved ${moved.join(', ')} into VS Code secret storage. It was stored in a workspace settings file, which is committable — rotate it, the old value may already be in git history.`,
        'warning'
      );
    } else {
      notify(`ADO Code moved ${moved.join(', ')} out of settings.json into VS Code secret storage.`, 'info');
    }
  }

  return { movedKeys, movedOrgs, workspaceScoped, moved };
}

/** Exported for tests: does this inspection hold a value in any scope? */
export function inspectionHasValue<T>(inspection: MigratableInspection<T> | undefined): boolean {
  return hasScopedValue(inspection);
}
