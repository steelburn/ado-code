/**
 * Configuration: reading/writing settings, the setup wizard, mode, ADO validation, projects and models.
 *
 * One entry per `WebviewToExtensionMessage` type in this domain; the provider
 * assembles every module into one total map (see ./types.ts).
 */
import * as vscode from 'vscode';
import { logger } from '../../services/logger';
import {
  getActiveOrg,
  getSettings,
  isUnregisteredSettingError,
  persistSetting,
  readActiveOrgBinding,
  setActiveOrganization,
  setActiveProject,
  updateSettingRespectingScope,
} from '../../config/settings';
import { parseSaveConfigPayload } from '../../shared/configSchema';
import { defineHandlers, type HostContext } from './types';

export function configHandlers(host: HostContext) {
  return defineHandlers({
    // Startup telemetry from the webview — no state, no reply, one log line.
    perfMark: async message => {
      host.reportWebviewPerf(message.name, message.ms);
    },
    getConfig: async _message => {
      // The composer waits for this reply, so log when it arrived and how long
      // answering took: the arrival offset separates queue lag outside the
      // extension host from work this handler actually does.
      const configT0 = performance.now();
      host.postConfig();
      logger.perf(`chat(config): getConfig answered in ${(performance.now() - configT0).toFixed(1)}ms`);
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
      // The organization binding is no longer DERIVED from the settings write.
      // The page names an organization by id (`useOrganization` below), and the
      // project travels in the same object, so editing one can never leave the
      // other pointing at the previous organization. Only a project edit is
      // carried over here, and only when it still belongs to the organization
      // this workspace is bound to — `setActiveProject` ignores a stale one.
      const posted = message.config as Record<string, unknown>;
      if (typeof posted.adoProject === 'string' && posted.adoProject !== prevSettings.adoProject) {
        const binding = readActiveOrgBinding(host._context);
        if (binding) await setActiveProject(host._context, binding.orgId, posted.adoProject);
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
    fetchOrgProjects: async message => {
      // Configuration page rows: the list belongs to the organization the row
      // names, which need not be the one this workspace is bound to.
      try {
        const result = await host.fetchOrgProjects(message);
        host.postMessage({
          type: 'orgProjectList',
          organizationId: message.organizationId,
          projects: result.projects.map(p => ({ id: p.id, name: p.name, state: p.state })),
          cached: result.cached === true,
          elapsedMs: result.elapsedMs,
          ...(result.error ? { error: result.error } : {}),
        });
      } catch (err) {
        host.postMessage({
          type: 'orgProjectList',
          organizationId: message.organizationId,
          projects: [],
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    },
    // One door for "make this organization the active one": the Configuration
    // page, the chat header and the work-items view all send this, and the host
    // writes the binding and fires the rebuild event in the same place.
    useOrganization: async message => {
      const binding = await setActiveOrganization(host._context, message.organizationId);
      if (!binding) {
        host.postMessage({
          type: 'error',
          message: 'That organization is no longer configured — reopen Configuration to refresh the list.',
        });
        return;
      }
      host.postMessage({ type: 'config', config: host._sanitizedConfig() });
      const sc = host._sanitizedConfig();
      if (sc.configured && sc.adoConfigured) await host.refreshWorkItems();
      host.markDirty();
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
      // The list this project came from belongs to ONE organization: a pick
      // naming a different (stale) organization is ignored, never written.
      const active = getActiveOrg(host._context, getSettings());
      if (message.organizationId && active.id && message.organizationId !== active.id) {
        logger.warn(
          `[config] ignoring a project pick for organization "${message.organizationId}" — `
          + `this workspace talks to "${active.id}"`,
        );
        host.postMessage({ type: 'config', config: host._sanitizedConfig() });
        return;
      }
      await updateSettingRespectingScope(vscode.workspace.getConfiguration('adoCode'), 'adoProject', message.projectName);
      // The workspace binding is written as the { orgId, project } PAIR.
      if (active.id) await setActiveProject(host._context, active.id, message.projectName || '');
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
