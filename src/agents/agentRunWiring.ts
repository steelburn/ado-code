import * as vscode from 'vscode';
import { AgentRunner } from './AgentRunner';
import type { AgentRun } from './types';
import type { Services } from '../services';
import type { ChatViewProvider } from '../webview/ChatViewProvider';
import type { WorktreesTreeProvider } from '../webview/WorktreesTreeProvider';
import type { RemoteDownstreamEvent } from '../shared/remoteProtocol';
import { AgentProgressPanel } from '../webview/AgentProgressPanel';
import { AgentSummaryPanel } from '../webview/AgentSummaryPanel';
import type { WorkItemsTreeProvider } from '../ado/WorkItemsTreeProvider';

/**
 * Everything the run wiring needs from the activation scope. `broadcast` is a
 * function rather than the console handle because the remote console is
 * registered after the runner: the closure reads it live.
 */
export interface AgentRunWiringDeps {
  context: vscode.ExtensionContext;
  services: Services;
  chatProvider: ChatViewProvider;
  worktreesProvider: WorktreesTreeProvider;
  treeProvider: WorkItemsTreeProvider;
  broadcast: (event: RemoteDownstreamEvent) => void;
}

/**
 * Build the AgentRunner once services and the chat provider exist, with its
 * status/result callbacks already wired to the chat view, the run tree and the
 * phone console.
 */
export function createAgentRunner(deps: AgentRunWiringDeps): AgentRunner {
  const { context, services, chatProvider, worktreesProvider, treeProvider, broadcast } = deps;

  // Task 24 (H5): construct AgentRunner AFTER both services and chatProvider
  // exist, then hand it to the provider (which builds the tool executor).
  // Last observed status per run id — drives the working indicator on
  // transitions (running → spin, terminal → stop) without reacting to every
  // streamed chunk.
  const agentRunStatus = new Map<string, string>();
  // Runs whose live progress panel was auto-opened (progressView = 'editor') —
  // open ONCE per run so a user-closed panel does not keep popping back.
  const autoOpenedProgress = new Set<string>();
const agentRunner = new AgentRunner(
    services.agents,
    services.git,
    {
      onStatus: (run, delta) => {
          broadcast({ type: 'agentStatus', run, delta });
        chatProvider.postMessage({ type: 'agentStatus', run, delta });
        // Live in-thread run card for chat-originated runs (throttled) — the
        // chat never looks finished while the delegated agent is still working.
        chatProvider.notifyAgentRunProgress(run);
        // Update tree view with agent status
        if (run.workItemId) {
          treeProvider.updateAgentStatus(run.workItemId, run.agent, run.status);
        }
        // Working indicator: only on status TRANSITIONS (onStatus also fires
        // per streamed chunk) — running → spin, terminal → stop.
        const prevStatus = agentRunStatus.get(run.id);
        if (prevStatus !== run.status) {
          agentRunStatus.set(run.id, run.status);
          chatProvider.setWorking(run.status === 'running');
        }
        // Worktrees view: reload only when the run status actually changes
        // (start / cancel / complete) — cheap guard per streamed chunk.
        worktreesProvider.refreshIfChanged(run);
        // Live editor progress panel: stream every chunk into the open panel
        // (cheap no-op when closed). With adoCode.agents.progressView='editor'
        // auto-open the panel once per run so progress is visible outside the
        // chat sidebar; a user-closed panel does not pop back (autoOpened set).
        try {
          AgentProgressPanel.update(run, delta);
          const progressView = vscode.workspace.getConfiguration('adoCode').get<string>('agents.progressView', 'chat');
          if (progressView === 'editor' && run.status === 'running' && !autoOpenedProgress.has(run.id)) {
            autoOpenedProgress.add(run.id);
            AgentProgressPanel.show(context, run, agentRunner.getRunOutput(run.id));
          }
        } catch {
          // Panel failures must never break the run stream.
        }
      },
      onComplete: (run, summary) => {
          broadcast({ type: 'agentResult', run, summary });
        // Conclude the in-thread run card with the outcome and persist it into
        // the delegating chat session's history.
        chatProvider.notifyAgentRunComplete(run, summary);
        chatProvider.postMessage({ type: 'agentResult', run, summary });
        // Clear agent status from tree view
        if (run.workItemId) {
          treeProvider.updateAgentStatus(run.workItemId, run.agent, 'completed');
        }
        // Editor-area result display: when a LIVE progress panel is open for
        // this run (auto-opened in 'editor' mode or opened manually from the
        // chat panel / command), the summary renders inside that panel. In
        // 'chat' mode (or when the live panel was never opened) show the
        // static summary panel as before.
        try {
          if (AgentProgressPanel.has(run.id)) {
            AgentProgressPanel.complete(run, summary);
          } else {
            const progressView = vscode.workspace.getConfiguration('adoCode').get<string>('agents.progressView', 'chat');
            if (progressView !== 'editor') {
              void openSummaryInEditor(context, run, summary);
            }
          }
        } catch {
          // Panel failures must never break the completion flow.
        }
        // Terminal status → stop the working indicator (covers cancel paths
        // where no onStatus transition was observed).
        const prevStatus = agentRunStatus.get(run.id);
        if (prevStatus !== run.status) {
          agentRunStatus.set(run.id, run.status);
          chatProvider.setWorking(run.status === 'running');
        }
        worktreesProvider.refreshIfChanged(run);
        // Auto-review: stream an LLM code review for succeeded runs.
        if (run.status === 'succeeded') {
          void chatProvider.reviewAgentRun(run);
        }
        // Parent delegation: sync child completion (post-run ADO transitions).
        // Fire-and-forget — a sync failure must never break the completion flow.
        void chatProvider.syncDelegatedChildren(run).catch(() => {});
      },
    },
    {
      save: runs => context.workspaceState.update('adoCode.agentRuns', runs),
      load: () => context.workspaceState.get<import('../agents/types').AgentRun[]>('adoCode.agentRuns', []),
      saveDismissed: ids => context.workspaceState.update('adoCode.dismissedAgentRuns', ids),
      loadDismissed: () => context.workspaceState.get<string[]>('adoCode.dismissedAgentRuns', []),
    },
    // Memory-driven pre/post agent hooks (workspace memory `agent.before` /
    // `agent.after`) — run shell commands around each agent invocation.
    services.workspaceMemory
  );

  return agentRunner;
}

/**
 * Open the agent's summary in a formatted webview panel in the editor area
 * (beside the active editor), rendered as a nicely formatted HTML page.
 */
async function openSummaryInEditor(
  ctx: vscode.ExtensionContext, run: AgentRun, summary: string
): Promise<void> {
  AgentSummaryPanel.show(ctx, run, summary);
}
