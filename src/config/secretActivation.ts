import * as vscode from 'vscode';
import { SecretCache, type SecretAdapter, setActiveSecretCache, activeSecretCache } from './secretStore';
import { migrateLegacySecrets } from './secretMigration';
import { getSettings } from './settings';
import { deriveOrgId } from './orgIdentity';
import { logger } from '../services/logger';

/**
 * Bring the credential store up before anything else reads a credential.
 *
 * `getSettings()` is synchronous and reads the ADO PAT / LLM API key from this
 * cache, so it has to be live before the first provider, command or webview
 * exists. A locked keyring must not stop activation: hydrate leaves the keys
 * unset and the chat view falls back to its "not configured" state.
 *
 * 0.8.14 moved the PAT, the API key and `organizations[].pat` out of settings:
 * a legacy value is moved once, the scope that held it is cleared and the user
 * is told.
 */
export async function activateSecretStore(context: vscode.ExtensionContext): Promise<{
  cache: SecretCache;
  /** The one secrets adapter the whole activation shares. */
  adapter: SecretAdapter;
}> {
  const cache = new SecretCache(context.secrets);
  setActiveSecretCache(cache);
  const adapter = cache.adapter();
  try {
    // Per-org PATs are keyed by the organization ID, never by its label. An
    // organization that existed before ids carries its PAT under its label, so
    // both keys are hydrated here and migrateActiveOrgBinding() moves the label
    // key onto the id (then deletes it) before anything reads a PAT by id.
    const orgs = getSettings().organizations;
    await cache.hydrate([...new Set([...orgs.map(org => org.id ?? deriveOrgId(org)), ...orgs.map(org => org.name)])]);
  } catch (err) {
    logger.warn('secret storage unavailable: credentials read as unset', err);
  }
  try {
    await migrateLegacySecrets({
      config: vscode.workspace.getConfiguration('adoCode'),
      targets: {
        global: vscode.ConfigurationTarget.Global,
        workspace: vscode.ConfigurationTarget.Workspace,
        workspaceFolder: vscode.ConfigurationTarget.WorkspaceFolder,
      },
      cache,
      logger: { info: message => logger.info(message), warn: message => logger.warn(message) },
      notify: (message, level) => {
        if (level === 'warning') void vscode.window.showWarningMessage(message);
        else void vscode.window.showInformationMessage(message);
      },
    });
  } catch (err) {
    logger.warn('credential migration from settings.json failed', err);
  }
  return { cache, adapter };
}

/**
 * The shared secrets adapter for code reached through the service container
 * rather than a provider. Returns the activation-time cache when it is live and
 * otherwise wraps the raw SecretStorage — that fallback exists for unit tests
 * and the startup bench, which build services without activating.
 */
export function sharedSecrets(context: vscode.ExtensionContext): SecretAdapter {
  return (activeSecretCache() ?? new SecretCache(context.secrets)).adapter();
}
