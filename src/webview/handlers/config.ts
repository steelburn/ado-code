/**
 * Configuration: reading/writing settings, the setup wizard, mode, ADO validation, projects and models.
 *
 * One entry per `WebviewToExtensionMessage` type in this domain; the provider
 * assembles every module into one total map (see ./types.ts).
 */
import * as vscode from 'vscode';
import { getSettings, isUnregisteredSettingError, persistSetting, updateSettingRespectingScope } from '../../config/settings';
import { parseSaveConfigPayload } from '../../shared/configSchema';
import { defineHandlers, type HostContext } from './types';

export function configHandlers(host: HostContext) {
  return defineHandlers({
    getConfig: async _message => {
      host.postConfig();
      if (host._editorPanel) {
        host._view?.webview.postMessage({ type: 'chatMovedToEditor', inEditor: true });
      }
    },
    getFullConfig: async _message => {
      host.postMessage({ type: 'fullConfig', config: host._allSettings() });
    },
    enterPortal: async message => {
      await host.handleEnterPortal(message);
    },
    saveConfig: async message => {
      // Apply each setting to VS Code configuration. Per-key try/catch:
      // one invalid/undeclared value must never abort the loop and
      // silently drop the remaining keys (a rejected update on an early
      // key used to prevent adoPat — and everything after it — from ever
      // being written, while the page still showed "✓ Saved").
      const cfg = vscode.workspace.getConfiguration('adoCode');
      // Previous settings — used below to detect which fields the page
      // actually changed (the page echoes the GLOBAL values, which may
      // differ from host workspace's deliberate per-workspace override).
      const prevSettings = getSettings();
      // Failures are COLLECTED, not fatal: a key VS Code refuses must never
      // drop the remaining keys on the floor (the per-key try/catch below
      // only helps if the loop keeps going after a rejection).
      const saveFailures: string[] = [];
      let staleManifest = false;
      // Stage 4: validate the payload before writing. Unknown keys and
      // non-JSON values are reported and skipped — never aborting, per the
      // per-key rule above. `modelCapabilities` is a derived value and is
      // dropped silently by design.
      const parsed = parseSaveConfigPayload(message.config);
      if (!parsed.ok) {
        host.postMessage({ type: 'error', message: `Failed to save: ${parsed.reason}` });
        return;
      }
      for (const { key, reason } of parsed.ignored) {
        if (key === 'modelCapabilities') continue;
        console.warn(`[ado-code] saveConfig ignored "${key}" (${reason})`);
      }
      for (const [key, value] of parsed.entries) {
        try {
          await persistSetting(cfg, key, value);
        } catch (err) {
          saveFailures.push(`"${key}": ${err instanceof Error ? err.message : String(err)}`);
          if (isUnregisteredSettingError(err)) staleManifest = true;
        }
      }
      if (saveFailures.length > 0) {
        const [first, ...rest] = saveFailures;
        const more = rest.length > 0 ? ` (+${rest.length} more setting${rest.length === 1 ? '' : 's'})` : '';
        host.postMessage({ type: 'error', message: `Failed to save ${first}${more}` });
        // "…is not a registered configuration" is not a value problem: the
        // window's settings registry predates the running bundle (an update
        // was installed while host window stayed open). No retry can fix it —
        // only re-reading the manifest can — so offer the reload.
        if (staleManifest) {
          await host.offerReloadForStaleSettings();
        }
        return;
      }
      // Keep the workspaceState active-org/project bindings in sync for
      // fields the page actually edited: getActiveOrg consults them FIRST,
      // so a stale binding (or one left from a wizard save that stored '')
      // would otherwise shadow the settings just written and ADO would
      // keep resolving the old org/project. Non-empty wins; clearing the
      // field clears the binding so the settings default applies.
      const posted = message.config as Record<string, unknown>;
      if (typeof posted.adoOrganization === 'string' && posted.adoOrganization !== prevSettings.adoOrganization) {
        await host._context.workspaceState.update('adoCode.activeOrgName', posted.adoOrganization || undefined);
      }
      if (typeof posted.adoProject === 'string' && posted.adoProject !== prevSettings.adoProject) {
        await host._context.workspaceState.update('adoCode.activeProject', posted.adoProject || undefined);
      }
      const sc = host._sanitizedConfig();
      host.postMessage({ type: 'config', config: sc });
      host.markDirty();
      if (sc.configured && sc.adoConfigured) {
        await host.refreshWorkItems();
      }
      return;
    },
    updateConfig: async message => {
      await host.applyConfigUpdate(message.config);
      const sc = host._sanitizedConfig();
      host.postMessage({ type: 'config', config: sc });
      host.markDirty();
      // Auto-fetch work items after config save if the LLM AND ADO are
      // configured — with ADO skipped, there is nothing to fetch and
      // refreshWorkItems would only warn about missing credentials.
      if (sc.configured && sc.adoConfigured) {
        await host.refreshWorkItems();
      }
    },
    pickMode: async _message => {
      await host.pickMode();
    },
    rerunWizard: async _message => {
      // Force the welcome screen back for a re-run, but remember whether
      // the install was actually configured: whoever opened host from the
      // menu must be able to close it again without saving. A first run
      // has nothing to fall back to, so there the wizard stays modal.
      const beforeRerun = host._sanitizedConfig();
      host.postMessage({
        type: 'config',
        config: { ...beforeRerun, configured: false, wizardDismissable: Boolean(beforeRerun.configured) },
      });
      return;
    },
    showChangelog: async _message => {
      await vscode.commands.executeCommand('adoCode.showChangelog');
    },
    openLog: async _message => {
      await vscode.commands.executeCommand('adoCode.showLog');
    },
    reloadWindow: async _message => {
      await vscode.commands.executeCommand('workbench.action.reloadWindow');
    },
    openSettings: async _message => {
      // The chat kebab "Configuration…" opens the IN-WEBVIEW
      // Configuration page (the full-page wizard) — posting back to the
      // webview lets it maximize itself (sibling views collapse via the
      // webview's maximizeWizard message).
      host.postMessage({ type: 'openSettings' });
    },
    showRemoteQr: async _message => {
      // Configuration → Remote Oversight: reuse the command so the QR
      // panel, URL resolution and "not enabled" guidance stay in one place.
      await vscode.commands.executeCommand('adoCode.remote.showQr');
    },
    copyRemoteUrl: async _message => {
      await vscode.commands.executeCommand('adoCode.remote.copyUrl');
    },
    maximizeWizard: async message => {
      // A full-page wizard opened/closed in the chat webview — collapse
      // the sibling views so the wizard gets the whole container, and
      // pause/resume prompt timeouts while the wizard hides them.
      host.wizardOpen = Boolean((message as { active?: boolean }).active);
      void host.setWizardFocus(host.wizardOpen);
      host.updatePromptPause();
    },
    cycleMode: async _message => {
      const modes = ['inline', 'plan', 'act', 'yolo'] as const;
      const current = getSettings().mode;
      const next = modes[(modes.indexOf(current) + 1) % modes.length];
      if (next === 'yolo' && !await host.confirmYoloMode()) return;
      await updateSettingRespectingScope(vscode.workspace.getConfiguration('adoCode'), 'mode', next);
      host.executor?.setMode(next);
      host.postMessage({ type: 'modeChanged', mode: next });
      return;
    },
    selectMode: async message => {
      const selected = message.mode;
      if (selected === 'yolo' && !await host.confirmYoloMode()) return;
      await updateSettingRespectingScope(vscode.workspace.getConfiguration('adoCode'), 'mode', selected);
      host.executor?.setMode(selected);
      host.postMessage({ type: 'modeChanged', mode: selected });
      host.markDirty();
      return;
    },
    validateAdo: async message => {
      // The wizard asks for org + PAT only — the project is chosen per chat
      // session from the header switcher — so host probe answers "is the ADO
      // configuration usable" and nothing else.
      host.postMessage({ type: 'adoValidation', ...await host.validateAdo(message) });
      return;
    },
    fetchProjects: async message => {
      try {
        const projects = await host.fetchProjects(message);
        host.postMessage({
          type: 'projectList',
          projects: projects.map(p => ({ id: p.id, name: p.name, state: p.state })),
        });
      } catch (err) {
        host.postMessage({ type: 'error', message: `Failed to fetch projects: ${err instanceof Error ? err.message : err}` });
      }
      return;
    },
    fetchModels: async message => {
      try {
        const models = await host.fetchModels(message);
        host.postMessage({ type: 'modelList', models });
      } catch (err) {
        host.postMessage({ type: 'error', message: `Failed to fetch models: ${err instanceof Error ? err.message : err}` });
      }
      return;
    },
    selectProject: async message => {
      await updateSettingRespectingScope(vscode.workspace.getConfiguration('adoCode'), 'adoProject', message.projectName);
      // Keep workspaceState in sync: getActiveOrg (used by
      // refreshWorkItems) reads 'adoCode.activeProject' from
      // workspaceState FIRST — after the org-switcher command has run,
      // a stale stored value would silently override the setting.
      await host._context.workspaceState.update('adoCode.activeProject', message.projectName || undefined);
      host.postMessage({ type: 'config', config: host._sanitizedConfig() });
      // Re-check workspace binding after project switch
      const root = host.services.git.workspaceRoot;
      if (root) host.checkProjectBinding(root);
      // Auto-refresh work items with new project (or clear if none)
      if (message.projectName) {
        await host.refreshWorkItems();
      } else {
        host.postMessage({ type: 'workItems', items: [] });
        host.onItemsFetched?.([], '');
      }
      host.markDirty();
      return;
    },
  });
}
