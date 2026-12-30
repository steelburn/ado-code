import * as vscode from 'vscode';
import { SECRET_KEYS, type SecretCache } from './secretStore';
import type { ChatViewProvider } from '../webview/ChatViewProvider';
import type { StatusPanelProvider } from '../webview/StatusPanelProvider';

/** What the change watchers need from the activation scope. */
export interface ConfigSyncDeps {
  context: vscode.ExtensionContext;
  secretCache: SecretCache;
  chatProvider: ChatViewProvider;
  statusProvider: StatusPanelProvider;
  /** Rebuild the service bundle and re-detect agents. */
  rebuildServices: () => void;
}

/**
 * Keep the service bundle, the providers and the webviews in sync with settings
 * and with the credential store. A credential is no longer a setting, so
 * `onDidChangeConfiguration` never fires when one changes — the secret store
 * reports it instead.
 */
export function watchConfigChanges(deps: ConfigSyncDeps): void {
  const { context, secretCache, chatProvider, statusProvider, rebuildServices } = deps;

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('adoCode')) {
        // Only rebuild services (and re-detect agents) when ADO/org/PAT
        // or agent-relevant config changes. Mode-only changes are debounced.
        const rebuildKeys = [
          'adoCode.organizations',
          'adoCode.adoOrganization',
          'adoCode.adoProject',
          'adoCode.adoPat',
          'adoCode.adoServerUrl',
          'adoCode.mcp.servers',
          'adoCode.agents',
        ];
        const needsRebuild = rebuildKeys.some(k => e.affectsConfiguration(k));
        if (needsRebuild) {
          rebuildServices();
        } else {
          statusProvider.debouncedRefresh();
        }
        // Recommendation 2: Always broadcast updated configuration to webview
        chatProvider?.postConfig();
      }
    })
  );

  // A credential is no longer a setting, so `onDidChangeConfiguration` never
  // fires when one changes: the secret store reports it instead. The AdoClient
  // caches the PAT it was built with, so an ADO credential change rebuilds the
  // service bundle; the LLM key is read per request, so a config republish is
  // enough there.
  context.subscriptions.push({
    dispose: secretCache.onDidChange(key => {
      if (key === SECRET_KEYS.adoPat || key.startsWith('adoCode.orgPat.')) {
        rebuildServices();
      }
      chatProvider?.postConfig();
    }),
  });
}
