/**
 * Delegated agent runs: start, follow up, cancel, progress and run lists.
 *
 * One entry per `WebviewToExtensionMessage` type in this domain; the provider
 * assembles every module into one total map (see ./types.ts).
 */
import * as vscode from 'vscode';
import { updateSettingRespectingScope } from '../../config/settings';
import { AgentProgressPanel } from '../AgentProgressPanel';
import { AgentSummaryPanel } from '../AgentSummaryPanel';
import { defineHandlers, type HostContext } from './types';

export function agentHandlers(host: HostContext) {
  return defineHandlers({
    delegateToAgent: async message => {
      await host.delegateToAgent(message.prompt, message.agent);
    },
    agentFollowUp: async message => {
      // Empty runId from the webview means "most recent run".
      let runId = message.runId;
      if (!runId) {
        const runs = host.agentRunner?.listRuns() ?? [];
        const last = runs[runs.length - 1];
        if (!last) return;
        runId = last.id;
      }
      await host.agentRunner?.followUp(runId, message.prompt);
      return;
    },
    agentCancel: async message => {
      host.agentRunner?.cancel(message.runId);
    },
    dismissAgentRun: async message => {
      // Persist the dismissal so a later re-hydration (panel remount,
      // extension reload) does not re-show the finished run.
      host.agentRunner?.dismiss(message.runId);
    },
    reopenAgentOutput: async message => {
      // Re-open the summary editor panel for a finished run (the user may
      // have closed it; the summary is persisted on the run record).
      const run = host.agentRunner?.listRuns().find(r => r.id === message.runId);
      if (run?.summary) {
        AgentSummaryPanel.show(host._context, run, run.summary);
      }
      return;
    },
    openAgentProgress: async message => {
      // Open the LIVE progress panel in the editor area — works for running
      // runs (streaming view) AND finished runs (summary inside the panel).
      const run = host.agentRunner?.listRuns().find(r => r.id === message.runId);
      if (run) {
        AgentProgressPanel.show(host._context, run, host.agentRunner?.getRunOutput(run.id));
      }
      return;
    },
    listAgents: async _message => {
      const agents = await host.services.agents.detect();
      host.postMessage({ type: 'agentList', agents });
      // Auto-select agent if only one installed, or prompt for default if multiple
      const installed = agents.filter(a => a.installed);
      const cfg = vscode.workspace.getConfiguration('adoCode');
      const currentDefault = cfg.get<string>('agents.autoSelect', '');
      if (installed.length === 1 && !currentDefault) {
        // Only one agent installed — auto-select it
        await updateSettingRespectingScope(cfg, 'agents.autoSelect', installed[0].name);
      } else if (installed.length > 1 && !currentDefault) {
        // Multiple agents, no default set — prompt user
        const pick = await host.requestConfirmation(
          'Default Agent',
          'Multiple agents installed. Select a default for delegation:',
          [
            ...installed.map(a => ({ label: a.displayName, value: a.name })),
            { label: 'Skip', value: '', isDangerous: true },
          ]
        );
        if (pick) {
          await updateSettingRespectingScope(cfg, 'agents.autoSelect', pick);
        }
      }
      return;
    },
    listAgentRuns: async _message => {
      const all = host.agentRunner?.listRuns() ?? [];
      // Dismissed runs stay hidden across re-hydration (panel remount, reload).
      const visible = all.filter(r => !host.agentRunner?.isDismissed(r.id));
      // Only send running + recently finished (last 5 completed)
      const active = visible.filter(r => r.status === 'running');
      const recent = visible
        .filter(r => r.status !== 'running')
        .sort((a, b) => (b.finishedAt ?? '').localeCompare(a.finishedAt ?? ''))
        .slice(0, 5);
      host.postMessage({ type: 'agentRunsList', runs: [...active, ...recent] });
      return;
    },
  });
}
