import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { ChatViewProvider } from './webview/ChatViewProvider';
import { createChatEditorSerializer, CHAT_EDITOR_VIEW_TYPE } from './webview/chatEditorSerializer';
import { DRAFT_QUEUE_VIEW_TYPE, createDraftQueueSerializer } from './webview/draftQueueSerializer';
import { WORK_ITEMS_MODES } from './shared/workItemsMode';
import { defaultRunCommitMessage, runAdoRef } from './shared/delegationPlan';
import { DeferredStartup } from './shared/deferredStartup';
import { StatusPanelProvider } from './webview/StatusPanelProvider';
import { WorktreesTreeProvider } from './webview/WorktreesTreeProvider';
import { pickWorktreeForReview } from './webview/worktreePicker';
import {
  WORKTREE_DIFF_SCHEME,
  WORKTREE_WORKING_REF,
  WorktreeDiffContentProvider,
  worktreeRefUri,
} from './git/worktreeDiff';
import {
  WorktreeChange,
  describeOverwriteWarning,
  detectWorkspaceOverwrites,
} from './shared/worktreeChanges';
import { TodoTreeProvider, TodoItemNode, TodoSessionNode } from './webview/TodoTreeProvider';
import { WorkItemDetailPanel } from './webview/WorkItemDetailPanel';
import { AgentSummaryPanel } from './webview/AgentSummaryPanel';
import { AgentProgressPanel, agentDisplayName } from './webview/AgentProgressPanel';
import { AgentDetailPanel } from './webview/AgentDetailPanel';
import { WorkItemsTreeProvider, WorkItemNode } from './ado/WorkItemsTreeProvider';
import { createServices, Services } from './services';
import { resolveMcpTransport } from './services/mcp/types';
import { selectActiveOrganization, getSettings, getActiveOrg, llmConfigFromSettings, updateSettingRespectingScope, isUnregisteredSettingError } from './config/settings';
import { LlmClient } from './llm/client';
import { llmFetch } from './llm/providers/net';
import { joinBaseUrl } from './llm/providers/baseUrl';
import { describeFetchFailure } from './shared/netErrors';
import { WorkItemStatesCache } from './ado/WorkItemStatesCache';
import { GitService } from './git/GitService';
import { cleanupMergedRun, hasMergedPullRequest } from './git/mergeCleanup';
import { gitErrorMessage } from './git/gitError';
import { AgentRunner } from './agents/AgentRunner';
import { AgentRun } from './agents/types';
import { RemoteControl, type RemoteSettings, type StatusBarLike } from './remote/RemoteControl';
import { RemoteTokenStore } from './remote/remoteToken';
import { QR_PANEL_TITLE, RemoteQrPanel } from './remote/RemoteQrPanel';
import { RemoteServer } from './remote/RemoteServer';
import { RemoteTunnel } from './remote/RemoteTunnel';
import { CONSOLE_HTML } from './remote/consolePage';
import { resolveRemoteUrl } from './remote/remoteUrl';
import { isOnPath, sharedShellEnv } from './shared/shellEnv';
import { serviceNameError } from './shared/serviceScaffold';
import { logger } from './services/logger';
import { registerEnterPortalCommands } from './portal/EnterPortalCommands';
import { showTurnOutcomesCommand } from './services/metrics/turnOutcomeCommand';
import {
  changelogAnnouncement,
  changelogNotificationText,
  changelogPanelHtml,
  changelogSectionFor,
  readChangelog,
} from './changelog/startupChangelog';
import {
  compactArtifactsCommand,
  scheduleArtifactPrune,
  showContextCostCommand,
} from './services/artifacts/ArtifactMaintenance';

let chatProvider: ChatViewProvider;
let treeProvider: WorkItemsTreeProvider;

// H-10 fix: activate is async — the Q7 resume QuickPick (Task 24) awaits it,
// and VS Code supports returning a Promise from activate().

/**
 * Wire the LLM summarizer into the repository-understanding cache (fresh
 * client from current settings — same pattern as ChatViewProvider.llmClient)
 * so cached repo facts are ready for the first chat turn. The refresh itself
 * is deferred off the activation path by the caller (see DeferredStartup), so
 * wiring the summarizer here stays cheap.
 */
function wireUnderstanding(services: Services): void {
  services.understanding.setSummarizer(async (text) => {
    const client = new LlmClient(llmConfigFromSettings());
    let result = '';
    for await (const chunk of client.streamChat([
      { role: 'user', content: text },
    ])) {
      result += chunk.content;
    }
    return result;
  });
}
export async function activate(context: vscode.ExtensionContext) {
  logger.activate(context);
  const activationT0 = performance.now();

  // ── Changelog first, and never on the critical path ──────────────
  // The What's New surfaces are registered before anything else can stall or
  // throw: they are the only UI that is useful *while* the extension is still
  // coming up, so a first-run user whose chat view sits on its spinner can
  // open them and see that ADO Code did load. Nothing in here awaits — neither
  // the notification (which only settles when the user reacts) nor the version
  // write — so this can never hold activation hostage.
  const extensionVersion = context.extension.packageJSON.version as string;
  beginChangelogAnnouncement(context, extensionVersion);

  let services = createServices(context);
  const servicesMs = performance.now() - activationT0;
  // Repository understanding: wire the LLM summarizer eagerly (cheap); the
  // fingerprint-checked refresh runs deferred below, never on the activation
  // critical path.
  wireUnderstanding(services);

  // Deferred startup (P2): I/O and subprocess work that must not block the
  // first render — refreshing the repository-understanding cache and spawning
  // MCP server processes. Both drain on the next macrotask, after activate()
  // returns; each task is isolated so one failure cannot abort the rest.
  const deferredStartup = new DeferredStartup({
    log: (message) => logger.info(message),
  });
  deferredStartup.register('understanding.ensureFresh', async () => {
    try {
      await services.understanding.ensureFresh();
    } catch (err) {
      logger.debug('Understanding: initial refresh failed', err);
    }
  });
  deferredStartup.register('mcp.connectAll', () => services.mcp.connectAll());
  deferredStartup.start();
  // Per-project cache of work-item-type states — fetched once per project,
  // refreshable via the state picker's "Refresh states from ADO" entry.
  // The lazy getter re-reads `services` so an org switch picks up the new
  // AdoClient without rebuilding the cache.
  const statesCache = new WorkItemStatesCache(() => services.ado);
  chatProvider = new ChatViewProvider(
    context.extensionUri,
    services,
    context,
    (items, currentUser) => {
      // Push the signed-in user first so the tree color-codes assignment
      // (mine = blue, someone else's = orange, unassigned = grey circle).
      treeProvider?.setCurrentUser(currentUser ?? '');
      treeProvider?.refresh(items);
    }
  );
  // Review queue survives a reload: hydrate now, save on every change (28010).
  chatProvider.attachDraftQueuePersistence(context.workspaceState);

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      ChatViewProvider.viewType,
      chatProvider
    ),
    // Secondary side bar: same chat provider, different view ID
    vscode.window.registerWebviewViewProvider(
      'adoCode.chatSecondary',
      chatProvider
    )
  );

  // Session state also has to survive a teardown that never reaches deactivate()
  // (crash, killed window, laptop powering off): register the pre-shutdown hooks.
  context.subscriptions.push(...chatProvider.registerSaveStateFlush());

  // Restore the Work Item Drafts page after a window reload or IDE restart. Same
  // rule as the chat tab above: an editor webview tab is only revived when its
  // view type has a registered serializer. Must stay synchronous inside activate()
  // — VS Code calls deserializeWebviewPanel as soon as activation resolves.
  context.subscriptions.push(
    vscode.window.registerWebviewPanelSerializer(
      DRAFT_QUEUE_VIEW_TYPE,
      createDraftQueueSerializer(chatProvider),
    ),
  );

  // Restore the editor-area chat tab ("ADO Code Chat") after a window reload or
  // IDE restart. VS Code only revives webview editor tabs whose view type has a
  // registered serializer, so registering here is what keeps the tab alive.
  context.subscriptions.push(
    vscode.window.registerWebviewPanelSerializer(
      CHAT_EDITOR_VIEW_TYPE,
      createChatEditorSerializer(chatProvider)
    )
  );

  // Open the Work Item Drafts page by itself, without taking the keyboard, in
  // the two cases where queued rows would otherwise stay invisible: a queue
  // restored from an earlier window that still holds undecided rows, and a draft
  // an agent queues while the page is closed. Nothing here awaits and the reveal
  // is guarded, so a webview hiccup cannot take activation or a tool call down.
  const autoOpenWorkItemDrafts = (): void => {
    try {
      chatProvider.revealWorkItemDrafts({ preserveFocus: true });
    } catch {
      // No webview available (headless host, disposed panel) — the command still works.
    }
  };
  context.subscriptions.push(chatProvider.onDidDraftWorkItem(autoOpenWorkItemDrafts));
  if (chatProvider.hasPendingWorkItemDrafts()) {
    // Deferred: creating a webview is not worth delaying activation for.
    setTimeout(autoOpenWorkItemDrafts, 0);
  }

  // Status Panel: tree view showing mode, memory, MCP, and agent status.
  const statusProvider = new StatusPanelProvider(services);
  context.subscriptions.push(
    vscode.window.registerTreeDataProvider('adoCode.status', statusProvider)
  );
  context.subscriptions.push(
    vscode.commands.registerCommand('adoCode.refreshStatus', () => {
      statusProvider.refresh();
    }),
    vscode.commands.registerCommand('adoCode.refreshUnderstanding', async () => {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'ADO Code: refreshing repository understanding…' },
        async () => { await services.understanding.refreshNow(); }
      );
      vscode.window.showInformationMessage('ADO Code: repository understanding refreshed.');
      // The refreshed understanding may show AGENTS.md is outdated — offer a sync.
      chatProvider?.notifyUnderstandingRefreshed();
    }),
    vscode.commands.registerCommand('adoCode.exportUnderstanding', async () => {
      const target = await vscode.window.showOpenDialog({
        canSelectFiles: false,
        canSelectFolders: true,
        canSelectMany: false,
        openLabel: 'Export here',
        title: 'ADO Code: export repository understanding as markdown',
      });
      if (!target || target.length === 0) return;
      try {
        const result = services.understanding.exportMarkdown(target[0].fsPath);
        const open = await vscode.window.showInformationMessage(
          `ADO Code: exported ${result.files.length} cached entr${result.files.length === 1 ? 'y' : 'ies'} to ${result.dir}.`,
          'Open manifest',
        );
        if (open === 'Open manifest') {
          await vscode.window.showTextDocument(vscode.Uri.file(result.manifestPath));
        }
      } catch (err) {
        logger.warn('exportUnderstanding failed', err);
        vscode.window.showErrorMessage(`ADO Code: export failed — ${err instanceof Error ? err.message : String(err)}`);
      }
    }),
  );

  // Worktrees Panel: dedicated view of agent worktrees with per-worktree
  // details (run status, dirty files, last commit, ahead/behind).
  // Virtual documents behind the worktree diff editor: one side is a file at
  // a git ref (merge base / worktree working tree), so added and deleted
  // files diff too.
  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(
      WORKTREE_DIFF_SCHEME,
      new WorktreeDiffContentProvider(services.git)
    )
  );

  const worktreesProvider = new WorktreesTreeProvider(services);
  // View-title review buttons (Accept All / Reject All from a worktree) are
  // gated on this key: on an empty tree the picker could only report that there
  // is nothing to review, so the buttons stay hidden.
  const setWorktreeReviewContext = (count: number): void => {
    void vscode.commands.executeCommand('setContext', 'adoCode.worktrees.hasWorktrees', count > 0);
  };
  worktreesProvider.onWorktreeCountChanged = setWorktreeReviewContext;
  // Sync with whatever the constructor's own reload already found (it can land
  // before the hook above is assigned).
  setWorktreeReviewContext(worktreesProvider.getWorktreeCount());
  context.subscriptions.push(
    vscode.window.registerTreeDataProvider('adoCode.worktrees', worktreesProvider),
    vscode.commands.registerCommand('adoCode.refreshWorktrees', () => {
      worktreesProvider.refresh();
    }),
    vscode.commands.registerCommand('adoCode.worktreesRemoveAllCompleted', async () => {
      const removed = await worktreesProvider.removeAllCompleted();
      if (removed === 0) {
        vscode.window.showInformationMessage('ADO Code: no completed worktrees to remove.');
      } else {
        vscode.window.showInformationMessage(`ADO Code: removed ${removed} completed worktree(s).`);
      }
    })
  );

  // `/new-service` from the palette: same implementation as the slash command
  // and the `add_service` tool, with the two answers it needs collected up
  // front (name + kind) so the write never starts half-configured.
  context.subscriptions.push(
    vscode.commands.registerCommand('adoCode.addService', async () => {
      const root = vscode.workspace.workspaceFolders?.[0];
      if (!root) {
        vscode.window.showWarningMessage('ADO Code: open the microservices repo first — this command grows an existing one.');
        return;
      }
      // Live-validate against the service folders that already exist, so a
      // duplicate name is rejected before anything is written.
      const existingServices = (): string[] => {
        try {
          return fs
            .readdirSync(path.join(root.uri.fsPath, 'services'), { withFileTypes: true })
            .filter(entry => entry.isDirectory())
            .map(entry => entry.name);
        } catch {
          return [];
        }
      };
      const name = await vscode.window.showInputBox({
        title: 'Add a service',
        prompt: 'kebab-case service name (e.g. orders-api)',
        placeHolder: 'orders-api',
        validateInput: value => serviceNameError(value.trim(), existingServices()),
      });
      if (!name) {
        return;
      }
      const kindPick = await vscode.window.showQuickPick(
        [
          { label: 'api', description: 'Serves HTTP and publishes a port' },
          { label: 'worker', description: 'Consumes the broker, publishes no port' },
        ],
        { title: `Add ${name.trim()}`, placeHolder: 'Service kind' }
      );
      if (!kindPick) {
        return;
      }
      const result = services.projectCreation.addService({
        workspaceRoot: root.uri.fsPath,
        name: name.trim(),
        kind: kindPick.label === 'worker' ? 'worker' : 'api',
      });
      if (!result.ok) {
        vscode.window.showWarningMessage(`ADO Code: could not add the service — ${result.error}`);
        return;
      }
      const open = 'Open the folder';
      const choice = await vscode.window.showInformationMessage(
        `ADO Code: added ${result.service} (${result.kind}${result.port ? `, port ${result.port}` : ''}) — ${
          result.written?.length ?? 0
        } new file(s), ${result.patched?.length ?? 0} extended.`,
        ...(result.warnings ?? []).slice(0, 1),
        open
      );
      if (choice === open) {
        void vscode.commands.executeCommand(
          'vscode.openFolder',
          vscode.Uri.file(path.join(root.uri.fsPath, 'services', result.service ?? ''))
        );
      }
    })
  );

  // Artifact housekeeping: a throttled prune on activation plus the two
  // commands that expose (Show Context Cost) and reclaim (Compact Artifacts)
  // what `.ado-code` accumulates.
  context.subscriptions.push(
    vscode.commands.registerCommand('adoCode.compactArtifacts', () => compactArtifactsCommand()),
    vscode.commands.registerCommand('adoCode.showContextCost', () => showContextCostCommand()),
    vscode.commands.registerCommand('adoCode.showRunOutcomes', () => showTurnOutcomesCommand(services.outcomes)),
  );
  scheduleArtifactPrune();

  // To-do Panel: the AI-generated task ledger for each chat session. Items
  // arrive from the `update_todo_list` tool and are ticked off as the harness
  // completes them; the user can also tick, add and remove items by hand.
  const todoProvider = new TodoTreeProvider(services.todos);
  const todoView = vscode.window.createTreeView('adoCode.todos', {
    treeDataProvider: todoProvider,
    showCollapseAll: true,
  });
  /** Outstanding-item badge on the activity bar, for the ACTIVE chat session. */
  const updateTodoBadge = () => {
    const activeId = services.todos.getActiveSessionId();
    const summary = activeId ? services.todos.summary(activeId) : null;
    const remaining = summary ? summary.total - summary.completed : 0;
    todoView.badge = remaining > 0
      ? { value: remaining, tooltip: `${remaining} to-do item(s) remaining in this session` }
      : undefined;
  };
  services.todos.onDidChange(updateTodoBadge);
  updateTodoBadge();
  // Context key driving the archive-view toggle's label/icon in the toolbar.
  void vscode.commands.executeCommand('setContext', 'adoCode.todos.archiveMode', false);
  context.subscriptions.push(
    todoView,
    todoProvider,
    todoView.onDidChangeCheckboxState(e => todoProvider.handleCheckboxChange(e.items)),
    vscode.commands.registerCommand('adoCode.todos.refresh', () => todoProvider.refresh()),
    // Toggle between the live list and the session's archived (superseded) goals.
    // Two commands, one per direction, so the toolbar can swap label + icon via
    // the `adoCode.todos.archiveMode` context key.
    vscode.commands.registerCommand('adoCode.todos.showArchive', () => {
      todoProvider.setArchiveView(true);
      void vscode.commands.executeCommand('setContext', 'adoCode.todos.archiveMode', true);
    }),
    vscode.commands.registerCommand('adoCode.todos.hideArchive', () => {
      todoProvider.setArchiveView(false);
      void vscode.commands.executeCommand('setContext', 'adoCode.todos.archiveMode', false);
    }),
    vscode.commands.registerCommand('adoCode.todos.addItem', async (node?: TodoSessionNode) => {
      const sessionId = node?.sessionId ?? services.todos.getActiveSessionId();
      if (!sessionId) {
        vscode.window.showInformationMessage('ADO Code: open a chat session first — to-do lists are per session.');
        return;
      }
      const content = await vscode.window.showInputBox({
        prompt: 'New to-do item',
        placeHolder: 'e.g. Add the TodoStore service',
        ignoreFocusOut: true,
      });
      if (!content || !content.trim()) return;
      services.todos.addItem(sessionId, content, node?.summary.sessionName);
    }),
    vscode.commands.registerCommand('adoCode.todos.removeItem', (node: TodoItemNode) => {
      if (!(node instanceof TodoItemNode)) return;
      todoProvider.removeItem(node);
    }),
    vscode.commands.registerCommand('adoCode.todos.markPending', (node: TodoItemNode) => {
      if (!(node instanceof TodoItemNode)) return;
      todoProvider.setStatus(node, 'pending');
    }),
    vscode.commands.registerCommand('adoCode.todos.markCompleted', (node: TodoItemNode) => {
      if (!(node instanceof TodoItemNode)) return;
      todoProvider.setStatus(node, 'completed');
    }),
    vscode.commands.registerCommand('adoCode.todos.setGoal', async (node?: TodoSessionNode) => {
      const sessionId = node?.sessionId ?? services.todos.getActiveSessionId();
      if (!sessionId) {
        vscode.window.showInformationMessage('ADO Code: open a chat session first — goals are per session.');
        return;
      }
      const current = services.todos.summary(sessionId)?.goal?.text ?? '';
      const edited = await vscode.window.showInputBox({
        prompt: 'Goal for this chat session',
        value: current,
        placeHolder: 'e.g. Ship the session to-do list feature',
        ignoreFocusOut: true,
      });
      if (edited === undefined) return; // cancelled
      const sessionName = node?.summary.sessionName;
      if (!edited.trim()) {
        services.todos.clearGoal(sessionId);
        vscode.window.showInformationMessage('ADO Code: session goal cleared.');
        return;
      }
      services.todos.setGoal(sessionId, edited, 'user', sessionName);
      vscode.window.showInformationMessage(`ADO Code: goal set — ${edited.trim()}`);
    }),
    vscode.commands.registerCommand('adoCode.todos.clearGoal', (node?: TodoSessionNode) => {
      const sessionId = node?.sessionId ?? services.todos.getActiveSessionId();
      if (!sessionId) return;
      if (!services.todos.summary(sessionId)?.goal) {
        vscode.window.showInformationMessage('ADO Code: this session has no goal.');
        return;
      }
      services.todos.clearGoal(sessionId);
      vscode.window.showInformationMessage('ADO Code: session goal cleared.');
    }),
    vscode.commands.registerCommand('adoCode.todos.clear', async (node?: TodoSessionNode) => {
      const sessionId = node?.sessionId ?? services.todos.getActiveSessionId();
      if (!sessionId) {
        vscode.window.showInformationMessage('ADO Code: nothing to clear for this session.');
        return;
      }
      const summary = services.todos.summary(sessionId);
      if (!summary) {
        vscode.window.showInformationMessage('ADO Code: nothing to clear for this session.');
        return;
      }
      const pick = await vscode.window.showWarningMessage(
        `Delete the goal and to-do list for "${summary.sessionName}"?`,
        { modal: true },
        'Delete'
      );
      if (pick !== 'Delete') return;
      services.todos.remove(sessionId);
    })
  );

  // Post-merge cleanup auto-offer (round-2 guardrail Task 3): when the
  // Worktrees view reloads and a finished run's branch has a completed +
  // merged PR on ADO, offer "Clean Up After Merge" (remove worktree +
  // delete branch). Throttled per run so a refresh storm never hammers ADO.
  const cleanupOfferAt = new Map<string, number>();
  const CLEANUP_OFFER_COOLDOWN_MS = 10 * 60 * 1000; // re-offer once per 10 min
  worktreesProvider.onReloaded = (entries) => {
    void (async () => {
      try {
        const project = getActiveOrg(context, getSettings()).project;
        const now = Date.now();
        for (const e of entries) {
          const run = e.run;
          // Only finished runs with a branch can have a merged PR worth
          // offering cleanup for.
          if (!run?.branch || run.status === 'running') continue;
          const last = cleanupOfferAt.get(run.id) ?? 0;
          if (now - last < CLEANUP_OFFER_COOLDOWN_MS) continue;
          cleanupOfferAt.set(run.id, now);
          const merged = await hasMergedPullRequest(run, project, {
            git: services.git,
            ado: services.ado,
            getRun: (id) => agentRunner.listRuns().find(r => r.id === id),
          });
          if (!merged) continue;
          const pick = await vscode.window.showInformationMessage(
            `ADO Code: PR for ${run.branch} was merged — clean up the worktree?`,
            'Clean Up After Merge', 'Later'
          );
          if (pick === 'Clean Up After Merge') {
            await vscode.commands.executeCommand('adoCode.cleanupWorktree', { meta: { runId: run.id, branch: run.branch } });
          }
        }
      } catch (err) {
        logger.error('Worktrees: post-merge cleanup offer failed', err);
      }
    })();
  };

  // Wire memory change events → debounced status refresh (no shell calls).
  // Disposables are tracked so they can be torn down on service rebuild.
  let memorySubscriptions: vscode.Disposable[] = [];
  function wireMemoryEvents(svc: Services): void {
    for (const d of memorySubscriptions) d.dispose();
    memorySubscriptions = [
      svc.memory.onDidChange(() => statusProvider.debouncedRefresh()),
      svc.workspaceMemory.onDidChange(() => statusProvider.debouncedRefresh()),
    ];
  }
  wireMemoryEvents(services);

  // Task 4.1: token usage status bar (right-aligned, shows approximate token count)
  const tokenStatusBar = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Right,
    100
  );
  tokenStatusBar.text = '$(pulse) Tokens: —';
  tokenStatusBar.tooltip = 'Token usage in current conversation';
  tokenStatusBar.command = 'adoCode.showTokenUsage';
  tokenStatusBar.show();
  context.subscriptions.push(tokenStatusBar);
  // Wire to the chat provider so it can update after each LLM turn
  chatProvider.setTokenStatusBar(tokenStatusBar);

  // Working indicator: status-bar spinner while an LLM turn or agent run is
  // in flight — stays visible when the chat view is hidden/away.
  const workingBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 99);
  context.subscriptions.push(workingBar);
  chatProvider.setWorkingStatusBar(workingBar);

  // Task 4.1: show token usage in the output channel
  context.subscriptions.push(
    vscode.commands.registerCommand('adoCode.showTokenUsage', () => {
      const channel = logger.getChannel();
      if (channel) {
        channel.appendLine(`[Token Usage] Mode: ${getSettings().mode}`);
        channel.show();
      }
    })
  );

  treeProvider = new WorkItemsTreeProvider();
  context.subscriptions.push(
    vscode.window.registerTreeDataProvider('adoCode.workItems', treeProvider)
  );

  // The merged Work Items view shows ONE dataset at a time; the toolbar
  // toggle (adoCode.workItemsToggleMode) switches between My / All /
  // Unassigned. Context menus gate per ITEM (assigned vs unassigned), so
  // Take Ownership etc. work in every mode.
  context.subscriptions.push(
    vscode.commands.registerCommand('adoCode.workItemsToggleMode', async () => {
      const current = chatProvider.getWorkItemsMode();
      const pick = await vscode.window.showQuickPick(
        WORK_ITEMS_MODES.map(m => ({
          label: m.label,
          description: m.value === current ? '● current' : m.description,
        })),
        { placeHolder: 'Work Items view' }
      );
      if (!pick) return; // cancelled
      const mode = WORK_ITEMS_MODES.find(m => m.label === pick.label);
      if (mode) {
        // Update the header row immediately, then refetch the dataset.
        treeProvider.setMode(mode.value);
        await chatProvider.setWorkItemsMode(mode.value);
      }
    })
  );

  // Register command to refresh work items
  context.subscriptions.push(
    vscode.commands.registerCommand('adoCode.refreshWorkItems', () => {
      chatProvider.refreshWorkItems();
    })
  );

  // ── Work Item Filters ──────────────────────────────────────────────
  context.subscriptions.push(
    vscode.commands.registerCommand('adoCode.workItemsFilter', async () => {
      // Gather all work items from the provider's internal list via a
      // temporary snapshot. We call refresh with the same data to get
      // a fresh snapshot — the provider stores them internally.
      // Instead, we peek at what's available by reading the unfiltered
      // count from the tree. Since the provider doesn't expose the raw
      // array, we temporarily clear filters to collect unique values.
      const hasFilters = treeProvider.hasActiveFilters();
      if (hasFilters) {
        treeProvider.clearFilters();
      }

      // We need the full item list. Ask chatProvider to re-fetch,
      // which will call treeProvider.refresh() and populate it.
      // Instead, use a simpler approach: capture items via refreshWorkItems
      // and read unique values after it settles. But that's async.
      // Best approach: add a method to get unique values.
      // For now, we'll use a helper that reads from the provider.
      const allItems = treeProvider.getUniqueFilterValues();

      if (allItems.length === 0) {
        vscode.window.showInformationMessage('ADO Code: No work items loaded. Refresh first.');
        return;
      }

      // Collect unique states and types
      const allStates = [...new Set(allItems.map(i => i.state))].sort();
      const allTypes = [...new Set(allItems.map(i => i.workItemType))].sort();

      // Step 1: Pick states
      const stateItems: vscode.QuickPickItem[] = [
        { label: '$(check) All States', description: 'Show all states (clear filter)' },
        ...allStates.map(s => ({
          label: s,
          picked: treeProvider.getActiveFilters().states.length === 0 ||
                  treeProvider.getActiveFilters().states.includes(s),
        })),
      ];
      const pickedStates = await vscode.window.showQuickPick(stateItems, {
        placeHolder: 'Select work item states to show',
        canPickMany: true,
        matchOnDescription: true,
      });
      if (pickedStates === undefined) return; // cancelled

      // Step 2: Pick types
      const typeItems: vscode.QuickPickItem[] = [
        { label: '$(check) All Types', description: 'Show all types (clear filter)' },
        ...allTypes.map(t => ({
          label: t,
          picked: treeProvider.getActiveFilters().types.length === 0 ||
                  treeProvider.getActiveFilters().types.includes(t),
        })),
      ];
      const pickedTypes = await vscode.window.showQuickPick(typeItems, {
        placeHolder: 'Select work item types to show',
        canPickMany: true,
        matchOnDescription: true,
      });
      if (pickedTypes === undefined) return; // cancelled

      // Apply state filter
      const hasAllStates = pickedStates.some(p => p.label === '$(check) All States');
      const selectedStates = hasAllStates
        ? []
        : pickedStates.map(p => p.label).filter(l => l !== '$(check) All States');
      treeProvider.setFilterState(selectedStates);

      // Apply type filter
      const hasAllTypes = pickedTypes.some(p => p.label === '$(check) All Types');
      const selectedTypes = hasAllTypes
        ? []
        : pickedTypes.map(p => p.label).filter(l => l !== '$(check) All Types');
      treeProvider.setFilterType(selectedTypes);

      // Show info
      const total = allItems.length;
      const showing = treeProvider.getVisibleCount();
      if (treeProvider.hasActiveFilters()) {
        vscode.window.showInformationMessage(
          `ADO Code: Showing ${showing} of ${total} work items (filtered)`
        );
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('adoCode.workItemsSearch', async () => {
      const text = await vscode.window.showInputBox({
        prompt: 'Filter work items by title',
        placeHolder: 'Type to search work item titles...',
        value: treeProvider.getActiveFilters().text,
      });
      if (text === undefined) return; // cancelled

      treeProvider.setFilterText(text);

      if (text.length > 0) {
        const allItems = treeProvider.getUniqueFilterValues();
        const total = allItems.length;
        const showing = treeProvider.getVisibleCount();
        vscode.window.showInformationMessage(
          `ADO Code: Showing ${showing} of ${total} work items matching "${text}"`
        );
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('adoCode.workItemsClearFilters', () => {
      treeProvider.clearFilters();
      vscode.window.showInformationMessage('ADO Code: all work item filters cleared.');
    })
  );

  // Task 9: tree-item commands (node-first signature — H4). The methods they
  // dispatch to land in Task 10 (startTask) and Task 13 (selectWorkItem).
  context.subscriptions.push(
    vscode.commands.registerCommand('adoCode.selectWorkItem', (node: WorkItemNode) => {
      chatProvider.selectWorkItem(node.workItemId);
      // Highlight the selected item in the tree
      treeProvider.setSelected(node.workItemId);
      // Show the title-bar + context-menu "Deselect Work Item" affordances
      // only while a selection exists (keeps the cramped view title bar clean).
      void vscode.commands.executeCommand('setContext', 'adoCode.workItemSelected', true);
    }),
    vscode.commands.registerCommand('adoCode.unselectWorkItem', () => {
      chatProvider.clearActiveWorkItem();
      treeProvider.setSelected(undefined);
      void vscode.commands.executeCommand('setContext', 'adoCode.workItemSelected', false);
      vscode.window.showInformationMessage('ADO Code: work item deselected.');
    }),
    vscode.commands.registerCommand('adoCode.startTask', (node: WorkItemNode) => {
      chatProvider.startTask(node.workItemId, node.workItemTitle);
    }),
    vscode.commands.registerCommand('adoCode.generateTasks', (node: WorkItemNode) => {
      // First select the work item so the AI has context, then inject the
      // generate-tasks prompt into the chat.
      chatProvider.selectWorkItem(node.workItemId);
      treeProvider.setSelected(node.workItemId);
      void vscode.commands.executeCommand('setContext', 'adoCode.workItemSelected', true);
      const msg = `Generate child tasks for the active user story: #${node.workItemId} — "${node.workItemTitle}". Read the user story details (description, acceptance criteria) using get_work_item. Break it down into actionable child work items (Tasks, Bugs, etc.).

IMPORTANT: Do NOT use the create_work_item tool. Instead, output a JSON block under a "## PROPOSED_TASKS" heading with all proposed tasks. Format:
## PROPOSED_TASKS
\`\`\`json
[
  {
    "localId": "t1",
    "workItemType": "Task",
    "title": "Task title",
    "description": "Detailed description",
    "acceptanceCriteria": "Criteria",
    "assignedTo": "",
    "tags": ""
  },
  {
    "localId": "t2",
    "parentLocalId": "t1",
    "workItemType": "Task",
    "title": "A subtask of t1",
    "description": "Only if the work genuinely nests",
    "acceptanceCriteria": "Criteria",
    "assignedTo": "",
    "tags": ""
  }
]
\`\`\`

First analyze the user story and explain your breakdown reasoning, then output the PROPOSED_TASKS JSON block. Every entry MUST carry a unique localId. Set parentLocalId to another entry localId ONLY when that item is a genuine child of it; entries with no parentLocalId become direct children of the active user story. Keep the breakdown flat unless nesting is meaningful — the user reviews every row.

The user will review and select which tasks to create.`;
      chatProvider.injectChatMessage(msg);
    })
  );

  // C10 fix: register the org-switch command (Q1) — rebuild services and the
  // provider so the AdoClient is recreated against the new org.
  context.subscriptions.push(
    vscode.commands.registerCommand('adoCode.switchOrganization', async () => {
      await selectActiveOrganization(context);
      services = createServices(context);
      // Re-wire the understanding summarizer — the new services bundle has a
      // fresh (empty) cache.
      wireUnderstanding(services);
      chatProvider.setServices(services);
      // The rebuilt bundle carries a fresh to-do store — re-point the view.
      todoProvider.setStore(services.todos);
      updateTodoBadge();
      statesCache.clearAll();
      await chatProvider.refreshWorkItems();
      vscode.window.showInformationMessage('ADO Code: switched organization.');
    })
  );

  // Generate Commit Message: staged-diff → LLM → clipboard
  context.subscriptions.push(
    vscode.commands.registerCommand('adoCode.generateCommitMessage', async () => {
      const workspaceFolders = vscode.workspace.workspaceFolders;
      if (!workspaceFolders) {
        vscode.window.showErrorMessage('ADO Code: No workspace open');
        return;
      }
      const rootPath = workspaceFolders[0].uri.fsPath;
      const git = new GitService(rootPath);

      const hasStaged = await git.hasStagedChanges();
      if (!hasStaged) {
        vscode.window.showWarningMessage('ADO Code: No staged changes. Stage files first.');
        return;
      }

      const diff = await git.getStagedDiff();
      if (!diff) {
        vscode.window.showWarningMessage('ADO Code: Could not read staged diff.');
        return;
      }

      await vscode.window.withProgress({
        location: vscode.ProgressLocation.SourceControl,
        title: 'Generating commit message...',
        cancellable: false,
      }, async () => {
        const settings = getSettings();
        const apiUrl = settings.llmApiUrl || 'https://api.openai.com/v1';
        const apiKey = settings.llmApiKey;
        const model = settings.llmModel || 'gpt-4o';

        if (!apiKey) {
          vscode.window.showErrorMessage('ADO Code: No API key configured. Set llmApiKey in settings.');
          return;
        }

        const prompt = `Generate a concise git commit message for the following staged changes.

Rules:
- Use conventional commits format: type(scope): description
- Types: feat, fix, docs, style, refactor, test, chore, perf, ci, build
- Keep the subject line under 72 characters
- Use imperative mood ("add feature" not "added feature")
- Don't include a body unless the changes are complex
- Focus on WHAT changed and WHY, not HOW

Staged changes:
${diff.substring(0, 8000)}

Generate ONLY the commit message, nothing else.`;

        try {
          const response = await llmFetch(joinBaseUrl(apiUrl, '/chat/completions'), {
            label: 'OpenAI',
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${apiKey}`,
            },
            body: JSON.stringify({
              model,
              messages: [{ role: 'user', content: prompt }],
              max_tokens: 200,
              temperature: 0.3,
            }),
          });

          if (!response.ok) {
            throw new Error(`API error: ${response.status}`);
          }

          const data: any = await response.json();
          const message = data.choices?.[0]?.message?.content?.trim();

          if (message) {
            await vscode.env.clipboard.writeText(message);
            vscode.window.showInformationMessage(`ADO Code: Commit message copied to clipboard: ${message}`);
          }
        } catch (err) {
          // undici reports every network failure as a bare "fetch failed" and
          // hides the reason on `error.cause` — describe it; other errors (HTTP
          // status, bad JSON) keep their own message.
          const reason =
            err instanceof Error && !/^fetch failed$/i.test(err.message)
              ? err.message
              : describeFetchFailure(err, { label: 'OpenAI', url: joinBaseUrl(apiUrl, '/chat/completions') }).message;
          vscode.window.showErrorMessage(`ADO Code: Failed to generate commit message: ${reason}`);
        }
      });
    })
  );

  // Task 17: chat focus command (keybinding target)
  context.subscriptions.push(
    vscode.commands.registerCommand('adoCode.chat.focus', () => chatProvider.focus()),
    vscode.commands.registerCommand('adoCode.rerunWizard', () => chatProvider.rerunWizard()),
    vscode.commands.registerCommand('adoCode.openSettings', () => chatProvider.openSettings()),
    vscode.commands.registerCommand('adoCode.moveChatToEditor', () => chatProvider.openChatInEditor()),
    vscode.commands.registerCommand('adoCode.moveChatToSidebar', () => chatProvider.moveChatToSidebar()),
    vscode.commands.registerCommand('adoCode.showWorkItemDrafts', () => chatProvider.revealWorkItemDrafts())
  );

  // ── Task 3.1+3.2: memory commands ────────────────────────────────
  context.subscriptions.push(
    vscode.commands.registerCommand('adoCode.showMemory', () => {
      const entries = services.memory.getAll();
      if (entries.length === 0) {
        vscode.window.showInformationMessage('No user memory entries stored.');
        return;
      }
      const items = entries.map(e => ({
        label: e.key,
        description: `[${e.category}]`,
        detail: e.content,
      }));
      vscode.window.showQuickPick(items, {
        placeHolder: 'Select a memory entry to view',
        matchOnDescription: true,
        matchOnDetail: true,
      });
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('adoCode.editMemory', async () => {
      const entries = services.memory.getAll();
      if (entries.length === 0) {
        vscode.window.showInformationMessage('No user memory entries to edit.');
        return;
      }
      const items = entries.map(e => ({
        label: e.key,
        description: `[${e.category}]`,
        entry: e,
      }));
      const picked = await vscode.window.showQuickPick(items, {
        placeHolder: 'Select a memory entry to edit',
      });
      if (!picked) return;
      const newContent = await vscode.window.showInputBox({
        prompt: `Edit memory "${picked.entry.key}"`,
        value: picked.entry.content,
      });
      if (newContent !== undefined) {
        services.memory.set(picked.entry.key, picked.entry.category, newContent);
        vscode.window.showInformationMessage(`Memory "${picked.entry.key}" updated.`);
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('adoCode.clearMemory', async () => {
      const confirm = await vscode.window.showWarningMessage(
        'Clear all user memory entries?',
        { modal: true },
        'Clear'
      );
      if (confirm === 'Clear') {
        services.memory.clear();
        vscode.window.showInformationMessage('All user memory cleared.');
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('adoCode.showWorkspaceMemory', () => {
      const keys = services.workspaceMemory.list();
      if (keys.length === 0) {
        vscode.window.showInformationMessage('No workspace memory entries.');
        return;
      }
      const items = keys.map(key => ({
        label: key,
        detail: services.workspaceMemory.read(key) ?? '',
      }));
      vscode.window.showQuickPick(items, {
        placeHolder: 'Select a workspace memory entry to view',
      });
    })
  );

  // ── Memory Search: QuickPick to search/filter all memory entries ──
  context.subscriptions.push(
    vscode.commands.registerCommand('adoCode.memorySearch', async () => {
      const items: (vscode.QuickPickItem & { detail?: string })[] = [];

      // User memories
      for (const entry of services.memory.getAll()) {
        items.push({
          label: `[${entry.category}] ${entry.key}`,
          description: entry.content.substring(0, 80),
          detail: entry.content,
        });
      }

      // Workspace memories
      for (const key of services.workspaceMemory.list()) {
        const content = services.workspaceMemory.read(key) ?? '';
        items.push({
          label: `[workspace] ${key}`,
          description: content.substring(0, 80),
          detail: content,
        });
      }

      if (items.length === 0) {
        vscode.window.showInformationMessage('No memory entries stored.');
        return;
      }

      const picked = await vscode.window.showQuickPick(items, {
        placeHolder: 'Search memories...',
        matchOnDescription: true,
        matchOnDetail: true,
      });

      if (picked?.detail) {
        vscode.window.showInformationMessage(picked.detail, { modal: true });
      }
    })
  );

  // ── Memory Import/Export ──────────────────────────────────────────
  context.subscriptions.push(
    vscode.commands.registerCommand('adoCode.memoryExport', async () => {
      // Gather all user memories
      const userEntries = services.memory.getAll();

      // Gather all workspace memories
      const workspaceKeys = services.workspaceMemory.list();
      const workspaceEntries: Record<string, string> = {};
      for (const key of workspaceKeys) {
        const value = services.workspaceMemory.read(key);
        if (value !== null) {
          workspaceEntries[key] = value;
        }
      }

      const exportData = {
        version: 1,
        exportedAt: new Date().toISOString(),
        userMemory: userEntries,
        workspaceMemory: workspaceEntries,
      };

      // Show save dialog
      const uri = await vscode.window.showSaveDialog({
        defaultUri: vscode.Uri.file('ado-code-memory.json'),
        filters: { 'JSON': ['json'] },
      });

      if (!uri) return; // cancelled

      try {
        const json = JSON.stringify(exportData, null, 2);
        fs.writeFileSync(uri.fsPath, json, 'utf8');
        vscode.window.showInformationMessage(
          `Exported ${userEntries.length} user + ${workspaceKeys.length} workspace memories`
        );
      } catch (err) {
        vscode.window.showErrorMessage(
          `Failed to export memories: ${err instanceof Error ? err.message : err}`
        );
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('adoCode.memoryImport', async () => {
      // Show open dialog
      const uris = await vscode.window.showOpenDialog({
        filters: { 'JSON': ['json'] },
        canSelectFiles: true,
        canSelectMany: false,
      });

      if (!uris || uris.length === 0) return; // cancelled

      const filePath = uris[0].fsPath;

      // Read and parse the JSON file
      let data: any;
      try {
        const content = fs.readFileSync(filePath, 'utf8');
        data = JSON.parse(content);
      } catch (err) {
        vscode.window.showErrorMessage(
          `Failed to read JSON file: ${err instanceof Error ? err.message : err}`
        );
        return;
      }

      // Validate structure
      if (!data.version || (!data.userMemory && !data.workspaceMemory)) {
        vscode.window.showErrorMessage(
          'Invalid memory file: missing version or memory data'
        );
        return;
      }

      // Choose import mode
      const importMode = await vscode.window.showQuickPick(
        [
          { label: 'Merge', description: 'Keep existing memories, add/update from file' },
          { label: 'Replace', description: 'Clear existing memories first, then import' },
        ],
        { placeHolder: 'How should memories be imported?' }
      );

      if (!importMode) return; // cancelled

      // If replace mode, clear existing memories first
      if (importMode.label === 'Replace') {
        services.memory.clear();
      }

      // Import user memories
      let userImported = 0;
      if (Array.isArray(data.userMemory)) {
        for (const entry of data.userMemory) {
          if (entry.key && entry.category && entry.content) {
            services.memory.set(entry.key, entry.category, entry.content);
            userImported++;
          }
        }
      }

      // Import workspace memories
      let wsImported = 0;
      if (data.workspaceMemory && typeof data.workspaceMemory === 'object') {
        for (const [key, value] of Object.entries(data.workspaceMemory)) {
          if (typeof value === 'string') {
            services.workspaceMemory.write(key, value);
            wsImported++;
          }
        }
      }

      // Refresh status panel
      statusProvider.refreshLight();

      vscode.window.showInformationMessage(
        `Imported ${userImported} user + ${wsImported} workspace memories`
      );
    })
  );

  // ── Task 5.1: setMode command ────────────────────────────────────
  context.subscriptions.push(
    vscode.commands.registerCommand('adoCode.setMode', async () => {
      const modes = [
        { label: 'Inline', value: 'inline', description: 'Direct code edits with consent' },
        { label: 'Plan', value: 'plan', description: 'Read-only planning, no edits' },
        { label: 'Act', value: 'act', description: 'Full auto-approve mode' },
      ];
      const picked = await vscode.window.showQuickPick(modes, {
        placeHolder: 'Select a mode',
      });
      if (picked) {
        const config = vscode.workspace.getConfiguration('adoCode');
        await updateSettingRespectingScope(config, 'mode', picked.value);
        vscode.window.showInformationMessage(`Mode set to ${picked.label}`);
      }
    })
  );

  // ── Cycle Mode: right-click on Status Mode item ─────────────────
  context.subscriptions.push(
    vscode.commands.registerCommand('adoCode.cycleMode', async () => {
      const cycle = ['inline', 'plan', 'act'] as const;
      const current = getSettings().mode;
      const idx = cycle.indexOf(current as typeof cycle[number]);
      const next = cycle[(idx + 1) % cycle.length];
      const config = vscode.workspace.getConfiguration('adoCode');
      await updateSettingRespectingScope(config, 'mode', next);
      vscode.window.showInformationMessage(`Mode: ${next}`);
      statusProvider.refreshLight();
    })
  );

  // ── Task 6.1: listCheckpoints command ────────────────────────────
  context.subscriptions.push(
    vscode.commands.registerCommand('adoCode.listCheckpoints', async () => {
      const taskId = await vscode.window.showInputBox({
        prompt: 'Enter task ID to list checkpoints for',
        placeHolder: 'task-id',
      });
      if (!taskId) return;
      const checkpoints = services.checkpoints.listCheckpoints(taskId);
      if (checkpoints.length === 0) {
        vscode.window.showInformationMessage('No checkpoints found for this task.');
        return;
      }
      const items = checkpoints.map(cp => ({
        label: cp.id,
        description: `${Object.keys(cp.files).length} files`,
        detail: new Date(cp.timestamp).toLocaleString(),
        checkpoint: cp,
      }));
      const picked = await vscode.window.showQuickPick(items, {
        placeHolder: 'Select a checkpoint to restore',
      });
      if (!picked) return;
      const confirm = await vscode.window.showWarningMessage(
        `Restore checkpoint ${picked.checkpoint.id}? This will overwrite current files.`,
        { modal: true },
        'Restore'
      );
      if (confirm === 'Restore') {
        const restored = services.checkpoints.restore(picked.checkpoint.id, taskId);
        vscode.window.showInformationMessage(`Restored ${restored.length} files from checkpoint.`);
      }
    })
  );

  // Task 25: delegate / assign-to-agent commands (context menu on work item nodes)
  context.subscriptions.push(
    vscode.commands.registerCommand('adoCode.delegateToAgent', async (node?: WorkItemNode) => {
      // AD-05: from a work-item node the historic flow is unchanged; invoked
      // from the Command Palette (no node) it starts a prompt-only delegation.
      if (node) {
        await chatProvider.startTaskWithAgent(node.workItemId, undefined);
        return;
      }
      const requireWorkItem = vscode.workspace.getConfiguration('adoCode').get<boolean>('agents.requireWorkItem', false);
      if (requireWorkItem) {
        vscode.window.showWarningMessage('ADO Code: select a work item first (adoCode.agents.requireWorkItem is enabled).');
        return;
      }
      const prompt = await vscode.window.showInputBox({
        prompt: 'Describe the task for the external agent (no ADO work item required)',
        placeHolder: 'e.g. Fix the failing login tests',
        ignoreFocusOut: true,
      });
      if (!prompt || !prompt.trim()) return;
      chatProvider.focus();
      try {
        await chatProvider.delegateToAgent(prompt.trim());
      } catch (err) {
        vscode.window.showErrorMessage(`ADO Code: delegation failed — ${err instanceof Error ? err.message : err}`);
      }
    }),
    vscode.commands.registerCommand('adoCode.startTaskWithAgent', async (node?: WorkItemNode) => {
      if (!node) return;
      // QuickPick of installed agents, then hand off
      const installed = await services.agents.getInstalled();
      if (installed.length === 0) {
        vscode.window.showWarningMessage('ADO Code: no external agent CLIs installed (claude, codex, opencode, hermes, pi, openclaw, aider, gemini, cursor-agent, dsh).');
        return;
      }
      const pick = await vscode.window.showQuickPick(
        installed.map(a => ({ label: `${a.displayName} (${a.name})`, description: a.version })),
        { placeHolder: 'Which agent should implement this task?' }
      );
      if (!pick) return;
      const agentName = installed.find(a => `${a.displayName} (${a.name})` === pick.label)?.name;
      await chatProvider.startTaskWithAgent(node.workItemId, agentName);
    })
  );

  // Task 28: review/clarification commands (context menu on work item nodes)
  context.subscriptions.push(
    vscode.commands.registerCommand('adoCode.reviewTaskDetail', (node: WorkItemNode) => chatProvider.reviewTaskDetail(node.workItemId)),
    vscode.commands.registerCommand('adoCode.requestClarification', async (node: WorkItemNode) => {
      const question = await vscode.window.showInputBox({
        prompt: `Clarification request for ADO-${node.workItemId}: what detail do you need?`,
        placeHolder: 'e.g. What is the expected behavior when the user cancels?',
        ignoreFocusOut: true,
      });
      if (question) await chatProvider.requestClarification(node.workItemId, question);
    }),
    vscode.commands.registerCommand('adoCode.checkTaskReplies', (node: WorkItemNode) => chatProvider.checkTaskReplies(node.workItemId)),
    vscode.commands.registerCommand('adoCode.showWorkItemDetail', (node: WorkItemNode) => {
      WorkItemDetailPanel.show(context, services.ado, node.workItemId);
    })
  );

  // Change Item Status: fetch the item TYPE's states from ADO (cached once per
  // project), pick one, PATCH the work item, then refresh the tree.
  context.subscriptions.push(
    vscode.commands.registerCommand('adoCode.changeWorkItemState', async (node?: WorkItemNode) => {
      if (!node) return;
      const active = getActiveOrg(context, getSettings());
      if (!active.name || !active.project || !active.pat) {
        vscode.window.showWarningMessage('ADO Code: configure organization, project and PAT first.');
        return;
      }
      try {
        for (;;) {
          const states = await statesCache.getStates(active.project, node.workItemType);
          const refreshEntry: vscode.QuickPickItem = {
            label: '$(refresh) Refresh states from ADO',
            description: 're-fetch from the server (clears the per-project cache)',
          };
          const pick = await vscode.window.showQuickPick(
            [
              ...states.map(s => ({
                label: s,
                description: s === node.state ? '✓ current' : undefined,
              })),
              refreshEntry,
            ],
            { placeHolder: `Set state for #${node.workItemId} (${node.workItemType}) — currently ${node.state}` }
          );
          if (!pick) return; // cancelled
          if (pick === refreshEntry) {
            statesCache.refresh(active.project, node.workItemType);
            continue;
          }
          if (pick.label === node.state) {
            vscode.window.showInformationMessage(`ADO Code: #${node.workItemId} is already in '${node.state}'.`);
            return;
          }
          await services.ado.updateWorkItem(active.project, node.workItemId, [
            { op: 'add', path: '/fields/System.State', value: pick.label },
          ]);
          vscode.window.showInformationMessage(`ADO Code: #${node.workItemId} → ${pick.label}`);
          await chatProvider.refreshWorkItems();
          return;
        }
      } catch (err) {
        vscode.window.showErrorMessage(`ADO Code: failed to change state for #${node.workItemId}: ${err instanceof Error ? err.message : err}`);
      }
    })
  );

  // Take Ownership (Unassigned items, any mode): assign the item to the
  // authenticated user, then refresh the tree (in Unassigned mode it moves
  // out of the pool; in All mode it just gains an assignee).
  context.subscriptions.push(
    vscode.commands.registerCommand('adoCode.takeOwnership', async (node?: WorkItemNode) => {
      if (!node) return;
      const active = getActiveOrg(context, getSettings());
      if (!active.name || !active.project || !active.pat) {
        vscode.window.showWarningMessage('ADO Code: configure organization, project and PAT first.');
        return;
      }
      try {
        const me = await services.ado.getMe();
        await services.ado.updateWorkItem(active.project, node.workItemId, [
          { op: 'add', path: '/fields/System.AssignedTo', value: me.emailAddress },
        ]);
        vscode.window.showInformationMessage(`ADO Code: #${node.workItemId} assigned to ${me.displayName} (you).`);
        await chatProvider.refreshWorkItems();
      } catch (err) {
        vscode.window.showErrorMessage(`ADO Code: failed to take ownership of #${node.workItemId}: ${err instanceof Error ? err.message : err}`);
      }
    })
  );

  // Reassign To… (any mode): pick a project member, reassign, refresh.
  context.subscriptions.push(
    vscode.commands.registerCommand('adoCode.reassignWorkItem', async (node?: WorkItemNode) => {
      if (!node) return;
      const active = getActiveOrg(context, getSettings());
      if (!active.name || !active.project || !active.pat) {
        vscode.window.showWarningMessage('ADO Code: configure organization, project and PAT first.');
        return;
      }
      try {
        const members = await services.ado.getProjectTeamMembers(active.project);
        if (members.length === 0) {
          vscode.window.showWarningMessage(`ADO Code: no team members found for project '${active.project}'.`);
          return;
        }
        const pick = await vscode.window.showQuickPick(
          members.map(m => ({ label: m.displayName, description: m.uniqueName })),
          { placeHolder: `Reassign #${node.workItemId} (${node.workItemType}) to…` }
        );
        if (!pick) return; // cancelled
        const member = members.find(m => m.uniqueName === pick.description)!;
        await services.ado.updateWorkItem(active.project, node.workItemId, [
          { op: 'add', path: '/fields/System.AssignedTo', value: member.uniqueName },
        ]);
        vscode.window.showInformationMessage(`ADO Code: #${node.workItemId} → ${member.displayName}`);
        await chatProvider.refreshWorkItems();
      } catch (err) {
        vscode.window.showErrorMessage(`ADO Code: failed to reassign #${node.workItemId}: ${err instanceof Error ? err.message : err}`);
      }
    })
  );

  // Task 17: status-bar branch indicator
  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  statusBar.command = 'adoCode.refreshWorkItems';
  statusBar.tooltip = 'ADO Code: current task branch';
  statusBar.show();

  // Update it whenever the git branch changes (poll on window focus + workspace events)
  async function updateBranchStatus(): Promise<void> {
    const branch = await services.git.getCurrentBranch();
    statusBar.text = branch ? `$(git-branch) ${branch}` : '$(git-branch) (no repo)';
  }

  context.subscriptions.push(
    vscode.window.onDidChangeWindowState(() => updateBranchStatus()),
    vscode.workspace.onDidChangeConfiguration(() => updateBranchStatus())
  );
  void updateBranchStatus();

  // Task 24 (H5): construct AgentRunner AFTER both services and chatProvider
  // exist, then hand it to the provider (which builds the tool executor).
  // Last observed status per run id — drives the working indicator on
  // transitions (running → spin, terminal → stop) without reacting to every
  // streamed chunk.
  const agentRunStatus = new Map<string, string>();
  // Runs whose live progress panel was auto-opened (progressView = 'editor') —
  // open ONCE per run so a user-closed panel does not keep popping back.
  const autoOpenedProgress = new Set<string>();
  // Remote console (R-P1-11): the agent-run callbacks below mirror the stream to
// connected phones. The control plane is constructed after this point, so the
// callbacks only read it once a run actually streams (no TDZ risk).
const agentRunner = new AgentRunner(
    services.agents,
    services.git,
    {
      onStatus: (run, delta) => {
          remoteControl.broadcast({ type: 'agentStatus', run, delta });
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
          remoteControl.broadcast({ type: 'agentResult', run, summary });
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
      load: () => context.workspaceState.get<import('./agents/types').AgentRun[]>('adoCode.agentRuns', []),
      saveDismissed: ids => context.workspaceState.update('adoCode.dismissedAgentRuns', ids),
      loadDismissed: () => context.workspaceState.get<string[]>('adoCode.dismissedAgentRuns', []),
    },
    // Memory-driven pre/post agent hooks (workspace memory `agent.before` /
    // `agent.after`) — run shell commands around each agent invocation.
    services.workspaceMemory
  );
  chatProvider.setAgentRunner(agentRunner);
  worktreesProvider.setAgentRunner(agentRunner);
  statusProvider.setAgentRunner(agentRunner);

// ── Remote Agent Oversight: phone console (R-P1-11) ────────────────────────
// One control plane owns status bar, server, tunnel and QR panel; this block
// only supplies the VS Code surfaces it depends on. Nothing here may throw
// into activation — a missing tunnel binary must only disable that option.
let remoteServer: RemoteServer | undefined;
const remoteTokens = new RemoteTokenStore({
    // `vscode.SecretStorage` hands back Thenables; the store contract wants Promises.
    get: async key => context.secrets.get(key),
    store: async (key, value) => context.secrets.store(key, value),
    delete: async key => context.secrets.delete(key),
  });

function readRemoteSettings(): RemoteSettings {
  const config = vscode.workspace.getConfiguration('adoCode');
  return {
    enabled: config.get<boolean>('remote.enabled', false),
    bind: config.get<'loopback' | 'all'>('remote.bind', 'loopback'),
    port: config.get<number>('remote.port', 0),
    tunnel: config.get<'none' | 'cloudflared' | 'custom'>('remote.tunnel', 'none'),
    tunnelCommand: config.get<string>('remote.tunnelCommand', ''),
    tunnelUrlPattern: config.get<string>('remote.tunnelUrlPattern', ''),
  };
}

/** First non-internal IPv4 address; only advertised when bind === 'all'. */
function lanAddress(): string | undefined {
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal) {
        return entry.address;
      }
    }
  }
  return undefined;
}

/** One fresh shell-env lookup per 15 s, shared by the tunnel probe, its launch and the agent probes. */
const shellEnvCache = sharedShellEnv;

/**
 * Probe PATH for an executable without spawning it — against the PATH a *new*
 * process would get, so a cloudflared installed after VS Code started (or one
 * living in a registry / managed-shim directory) is found without a reload.
 */
async function onPath(bin: string): Promise<boolean> {
  const env = (await shellEnvCache.get()) ?? process.env;
  return isOnPath(env, bin);
}

const remoteQrPanel = new RemoteQrPanel({
  createPanel: () =>
    vscode.window.createWebviewPanel(
      'adoCode.remoteQr',
      QR_PANEL_TITLE,
      { viewColumn: vscode.ViewColumn.Active, preserveFocus: false },
      {
        // Static markup only, but the tunnel call to action is a command link.
        enableScripts: false,
        enableCommandUris: true,
        retainContextWhenHidden: false,
        localResourceRoots: [],
      }
    ),
});

const remoteControl = new RemoteControl({
  tokens: remoteTokens,
  readSettings: readRemoteSettings,
  writeEnabled: async enabled => {
    try {
      await vscode.workspace
        .getConfiguration('adoCode')
        .update('remote.enabled', enabled, vscode.ConfigurationTarget.Global);
    } catch (err) {
      // A window that stayed open across an extension update keeps the OLD
      // configuration registry, so VS Code rejects the write with “Unable to
      // write to User Settings because adoCode.remote.enabled is not a
      // registered configuration.” Nothing but a reload can fix that, so say
      // so instead of letting the raw error escape the toggle command.
      if (!isUnregisteredSettingError(err)) {
        throw err;
      }
      const pick = await vscode.window.showWarningMessage(
        'Remote oversight is not available in this window yet — reload the window to pick up the updated settings.',
        'Reload Window',
      );
      if (pick === 'Reload Window') {
        await vscode.commands.executeCommand('workbench.action.reloadWindow');
      }
    }
  },
  onDidChangeConfiguration: listener => {
    const sub = vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('adoCode.remote')) {
        listener();
      }
    });
    return { dispose: () => sub.dispose() };
  },
  createStatusBarItem: () =>
    vscode.window.createStatusBarItem(
      vscode.StatusBarAlignment.Right,
      98
    ) as unknown as StatusBarLike,
  registerCommand: (id, handler) => vscode.commands.registerCommand(id, handler),
  setContext: async (key, value) => {
    await vscode.commands.executeCommand('setContext', key, value);
  },
  resolveUrl: (port, token, tunnelUrl) => {
    const settings = readRemoteSettings();
    return resolveRemoteUrl(port, token, {
      uiKind: vscode.env.uiKind,
      asExternalUri: async url =>
        (await vscode.env.asExternalUri(vscode.Uri.parse(url))).toString(true),
      remoteName: vscode.env.remoteName,
      tunnelUrl,
      bind: settings.bind,
      lanAddress: settings.bind === 'all' ? lanAddress() : undefined,
    });
  },
  serverFactory: ({ verifyToken }) => {
    const settings = readRemoteSettings();
    remoteServer = new RemoteServer({
      verifyToken,
      port: settings.port,
      bind: settings.bind,
      lanAddress: settings.bind === 'all' ? lanAddress() : undefined,
      page: () => CONSOLE_HTML,
      // Remote approvals: the console answers the same brokers the cards do.
      onConsent: payload => chatProvider.handleRemoteConsent(payload),
      onConfirm: payload => chatProvider.handleRemoteConfirmation(payload),
      pendingApprovals: () => chatProvider.pendingApprovals(),
      // Remote oversight: jobs that are progressing right now. A run in flight
      // emits nothing until its next chunk, so a phone that joins (or reloads)
      // mid-job would otherwise show an idle console while the machine works.
      runSnapshot: () =>
        agentRunner
          .listRuns()
          .filter(run => run.status === 'running')
          .map(run => ({
            id: run.id,
            status: run.status,
            agent: run.agent,
            title: run.title,
            workItemId: run.workItemId,
            branch: run.branch,
            startedAt: run.startedAt,
          })),
      // The built-in loop's turn is not an AgentRun, so the console needs its
      // own replay handle for "the machine is working right now".
      turnSnapshot: () => chatProvider.activeTurnSnapshot(),
      // The conversation itself. A phone that opens mid-thread (or wakes after
      // the screen slept) replays the transcript the webview is showing — the
      // choice block included — and can answer it from here.
      transcriptSnapshot: () => chatProvider.transcriptSnapshot(),
      // The agent's tool calls. Approvals cover the calls that stop to ask; this
      // covers the rest, so the phone shows activity during a consent-free turn.
      toolSnapshot: () => chatProvider.toolActivitySnapshot(),
      // The plan — session goal plus to-do list. Pushed on every change, but
      // a console connecting later has missed those events.
      planSnapshot: () => chatProvider.planSnapshot(),
      // What the agent actually touched: derived from the same tool calls, so a
      // consent-free edit shows up here too.
      filesSnapshot: () => chatProvider.changedFilesSnapshot(),
      // The answered choice id travels with the text: it is what lets the host
      // close the DESKTOP card the phone just answered, instead of guessing
      // from a pending id the new turn may already have moved.
      onChat: (text, choiceRequestId) => chatProvider.remoteSendMessage(text, choiceRequestId),
      logger,
    });
    return remoteServer;
  },
  tunnelFactory: handlers => {
    const settings = readRemoteSettings();
    return new RemoteTunnel({
      // 'none' never reaches the factory: the control plane gates on availability.
      provider: settings.tunnel === 'none' ? 'cloudflared' : settings.tunnel,
      port: remoteServer?.port ?? settings.port,
      customCommand: settings.tunnelCommand,
      urlPattern: settings.tunnelUrlPattern,
      // The same fresh PATH the availability check just used, so a cloudflared
      // that only a *new* process sees still launches.
      env: shellEnvCache.peek(),
      onUrl: handlers.onUrl,
      onError: handlers.onError,
      onExit: handlers.onExit,
    });
  },
  tunnelAvailable: async provider => {
    if (provider === 'none') {
      return false;
    }
    if (provider === 'custom') {
      if (readRemoteSettings().tunnelCommand.trim().length === 0) {
        return false;
      }
      // Warm the same cache the launch reads: a custom command resolves on
      // the PATH too, and it gets the fresh block when the tunnel spawns.
      await shellEnvCache.get();
      return true;
    }
    return onPath('cloudflared');
  },
  showQuickPick: async (items, options) =>
    vscode.window.showQuickPick(items, { placeHolder: options.placeHolder }),
  notify: (message: string, kind?: 'info' | 'warn' | 'error') => {
    if (kind === 'error') {
      void vscode.window.showErrorMessage(message);
    } else if (kind === 'warn') {
      void vscode.window.showWarningMessage(message);
    } else {
      void vscode.window.showInformationMessage(message);
    }
  },
  copyToClipboard: async (text: string) => {
    await vscode.env.clipboard.writeText(text);
  },
  showQrPanel: payload => remoteQrPanel.show(payload),
  hideQrPanel: () => remoteQrPanel.dispose(),
  createTooltip: markdown => new vscode.MarkdownString(markdown),
  logger,
});

// Mirror every approval card raised in the chat to the mobile console, so the
// same decision can be taken from the phone; the answer lands in the same
// brokers (handleRemoteConsent / handleRemoteConfirmation).
chatProvider.setRemoteBridge(event => remoteControl?.broadcast(event));
remoteControl.activate();
context.subscriptions.push(remoteControl, { dispose: () => remoteQrPanel.dispose() });

  // Q7: offer to resume interrupted runs (with a session id) after reload.
  const interrupted = agentRunner.listRuns().filter(r => r.status === 'interrupted' && r.sessionId);
  if (interrupted.length > 0) {
    const pick = await vscode.window.showQuickPick(
      interrupted.map(r => ({ label: `Resume ADO-${r.workItemId} (${r.agent})`, description: r.id })),
      { placeHolder: 'An agent run was interrupted by the restart. Resume it?' }
    );
    if (pick) agentRunner.resumeInterrupted(pick.description!, 'Continue where you left off and report status.');
  }

  // Auto-fetch work items on activation if already configured
  const settings = getSettings();
  const active = getActiveOrg(context, settings);
  if (active.name && active.project && active.pat) {
    chatProvider.refreshWorkItems();
  }

  // ── Status Panel context menu commands ──────────────────────────

  // Memory commands
  context.subscriptions.push(
    vscode.commands.registerCommand('adoCode.deleteMemory', (item: any) => {
      const meta = item?.meta;
      if (!meta) return;
      if (meta.source === 'user') {
        services.memory.delete(meta.key);
        vscode.window.showInformationMessage(`ADO Code: deleted user memory "${meta.key}".`);
      } else {
        services.workspaceMemory.delete(meta.key);
        vscode.window.showInformationMessage(`ADO Code: deleted workspace memory "${meta.key}".`);
      }
      statusProvider.refreshLight();
    }),
    vscode.commands.registerCommand('adoCode.moveToWorkspaceMemory', (item: any) => {
      const meta = item?.meta;
      if (!meta || meta.source !== 'user') return;
      services.workspaceMemory.write(meta.key, meta.content);
      services.memory.delete(meta.key);
      vscode.window.showInformationMessage(`ADO Code: moved "${meta.key}" to workspace memory.`);
      statusProvider.refreshLight();
    }),
    vscode.commands.registerCommand('adoCode.moveToUserMemory', (item: any) => {
      const meta = item?.meta;
      if (!meta || meta.source !== 'workspace') return;
      const content = services.workspaceMemory.read(meta.key);
      if (content) {
        services.memory.set(meta.key, 'context', content);
        services.workspaceMemory.delete(meta.key);
        vscode.window.showInformationMessage(`ADO Code: moved "${meta.key}" to user memory.`);
        statusProvider.refreshLight();
      }
    }),
    vscode.commands.registerCommand('adoCode.openWorkspaceMemory', async (item: any) => {
      const meta = item?.meta;
      if (!meta || meta.source !== 'workspace') return;
      const filePath: string = meta.filePath ?? services.workspaceMemory.getFilePath(meta.key);
      if (!fs.existsSync(filePath)) {
        vscode.window.showWarningMessage(`ADO Code: workspace memory "${meta.key}" file is missing.`);
        statusProvider.refreshLight();
        return;
      }
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
      await vscode.window.showTextDocument(doc, { preview: false });
    }),
    vscode.commands.registerCommand('adoCode.previewWorkspaceMemory', async (item: any) => {
      const meta = item?.meta;
      if (!meta || meta.source !== 'workspace') return;
      const filePath: string = meta.filePath ?? services.workspaceMemory.getFilePath(meta.key);
      if (!fs.existsSync(filePath)) {
        vscode.window.showWarningMessage(`ADO Code: workspace memory "${meta.key}" file is missing.`);
        statusProvider.refreshLight();
        return;
      }
      await vscode.commands.executeCommand('markdown.showPreview', vscode.Uri.file(filePath));
    }),
    vscode.commands.registerCommand('adoCode.copyWorkspaceMemory', (item: any) => {
      const meta = item?.meta;
      if (!meta || meta.source !== 'workspace') return;
      const content = meta.content ?? services.workspaceMemory.read(meta.key) ?? '';
      void vscode.env.clipboard.writeText(content);
      vscode.window.showInformationMessage(`ADO Code: copied workspace memory "${meta.key}".`);
    })
  );

  // Agent commands
  context.subscriptions.push(
    vscode.commands.registerCommand('adoCode.openAgentInTerminal', (item: any) => {
      const meta = item?.meta;
      if (!meta) return;
      const projectRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '';
      const terminal = vscode.window.createTerminal({
        name: `${meta.displayName} (${projectRoot})`,
        cwd: projectRoot,
      });
      terminal.show();
      // Type the agent command so user can add their prompt
      terminal.sendText(`${meta.name} `, false);
    }),
    vscode.commands.registerCommand('adoCode.copyAgentName', (item: any) => {
      const meta = item?.meta;
      if (!meta) return;
      vscode.env.clipboard.writeText(meta.name);
      vscode.window.showInformationMessage(`ADO Code: copied "${meta.name}" to clipboard.`);
    }),
    vscode.commands.registerCommand('adoCode.agentViewDetail', (item: any) => {
      const meta = item?.meta;
      if (!meta?.name) return;
      const agentName = meta.name as import('./agents/types').AgentName;
      services.agents.detect().then(capabilities => {
        const capability = capabilities.find(c => c.name === agentName);
        if (capability) {
          AgentDetailPanel.show(agentName, capability);
        } else {
          vscode.window.showWarningMessage(`ADO Code: agent "${agentName}" not found.`);
        }
      });
    })
  );

  // Run commands
  context.subscriptions.push(
    vscode.commands.registerCommand('adoCode.runViewSummary', (item: any) => {
      const meta = item?.meta;
      if (!meta) return;
      const summary = meta.summary;
      if (summary) {
        vscode.window.showInformationMessage(`Summary: ${summary}`);
      } else {
        vscode.window.showInformationMessage('No summary available');
      }
    }),
    vscode.commands.registerCommand('adoCode.runOpenWorktree', (item: any) => {
      const meta = item?.meta;
      if (!meta?.worktreePath) return;
      vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(meta.worktreePath), false);
    }),
    vscode.commands.registerCommand('adoCode.runCopyId', (item: any) => {
      const meta = item?.meta;
      if (!meta) return;
      vscode.env.clipboard.writeText(meta.runId);
      vscode.window.showInformationMessage(`ADO Code: copied run ID "${meta.runId}" to clipboard.`);
    })
  );

  // Worktree commands
  context.subscriptions.push(
    vscode.commands.registerCommand('adoCode.openWorktreeInTerminal', (item: any) => {
      const meta = item?.meta;
      if (!meta?.path) return;
      const terminal = vscode.window.createTerminal({
        name: `Worktree: ${meta.branch}`,
        cwd: meta.path,
      });
      terminal.show();
    }),
    vscode.commands.registerCommand('adoCode.openWorktreeInExplorer', (item: any) => {
      const meta = item?.meta;
      if (!meta?.path) return;
      vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(meta.path), false);
    }),
    vscode.commands.registerCommand('adoCode.commitWorktree', async (item: any) => {
      const meta = item?.meta;
      if (!meta?.runId) return;
      const run = agentRunner.listRuns().find(r => r.id === meta.runId);
      // AD-04: prompt-only runs get a work-item-free commit message.
      const msg = defaultRunCommitMessage(run ?? {});
      try {
        const commit = await services.git.commitWorktreeChanges(meta.runId, msg);
        if (!commit.committed) {
          vscode.window.showInformationMessage(`ADO Code: nothing to commit in ${meta.branch} (worktree is clean).`);
          return;
        }
        const push = await services.git.pushWorktreeBranch(meta.runId);
        if (!push.pushed) {
          vscode.window.showWarningMessage(`ADO Code: committed ${commit.hash ?? ''} but push failed — ${push.reason}`);
          return;
        }
        vscode.window.showInformationMessage(
          `ADO Code: committed ${commit.hash ?? ''} and pushed ${push.branch} → origin.`
        );
      } catch (err) {
        vscode.window.showErrorMessage(`ADO Code: commit/push failed — ${gitErrorMessage(err, services.git.resolveWorktreePath(meta.runId))}`);
      } finally {
        worktreesProvider.refresh();
      }
    }),
    vscode.commands.registerCommand('adoCode.removeWorktree', async (item: any) => {
      const meta = item?.meta;
      if (!meta?.runId) return;
      // Guardrail: removing a worktree with uncommitted changes discards the
      // agent's work. Offer Commit & Push first; only remove anyway on
      // explicit choice; delete the branch afterwards only if it was merged.
      let dirty = false;
      try {
        dirty = (await services.git.getWorktreeInfoForRun(meta.runId)).dirty;
      } catch {
        // Worktree may not exist as a git worktree — fall through.
      }
      if (dirty) {
        const pick = await vscode.window.showWarningMessage(
          `Worktree ${meta.branch} has UNCOMMITTED changes — removing it will discard them.`,
          'Commit & Push, then Remove', 'Remove Anyway', 'Cancel'
        );
        if (!pick || pick === 'Cancel') return;
        if (pick === 'Commit & Push, then Remove') {
          const run = agentRunner.listRuns().find(r => r.id === meta.runId);
          const msg = defaultRunCommitMessage(run ?? {});
          try {
            const commit = await services.git.commitWorktreeChanges(meta.runId, msg);
            if (commit.committed) {
              await services.git.pushWorktreeBranch(meta.runId);
            }
          } catch (err) {
            vscode.window.showErrorMessage(`ADO Code: commit/push before remove failed — ${gitErrorMessage(err, services.git.resolveWorktreePath(meta.runId))}`);
            return;
          }
        }
      }
      await services.git.removeWorktree(meta.runId);
      // Branch cleanup: only when fully merged into the base (safe).
      const deleted = await services.git.deleteBranchIfMerged(meta.branch);
      vscode.window.showInformationMessage(
        `ADO Code: worktree ${meta.branch} removed.${deleted ? ' Merged branch deleted.' : ' Branch kept (not merged).'}`
      );
      statusProvider.refreshLight();
      worktreesProvider.refresh();
    }),
    // Post-merge cleanup: remove the worktree + delete the branch when the
    // run's PR was completed and merged on ADO. Invoked from the Worktrees
    // view context menu ("Clean Up After Merge") and the auto-offer below.
    vscode.commands.registerCommand('adoCode.cleanupWorktree', async (item: any) => {
      const meta = item?.meta;
      if (!meta?.runId) return;
      try {
        const project = getActiveOrg(context, getSettings()).project;
        const deps = {
          git: services.git,
          ado: services.ado,
          getRun: (id: string) => agentRunner.listRuns().find(r => r.id === id),
        };
        let result = await cleanupMergedRun(meta.runId, project, deps);
        // ADO is advisory here: a 401/404 from the PR lookup is reported,
        // never fatal — the local merged state decides (see mergeCleanup.ts).
        let prNote = result.prCheckError
          ? ` ADO could not confirm the PR (${result.prCheckError}) — used the local merge check.`
          : '';
        // ...but when NEITHER source can vouch for the merge (ADO unreachable
        // AND the branch is not locally merged — e.g. a squash-merge), offer an
        // explicit override instead of dead-ending the cleanup.
        if (!result.cleaned && result.prCheckError) {
          const pick = await vscode.window.showWarningMessage(
            `ADO Code: the merge state of ${meta.branch ?? 'this branch'} could not be verified.`,
            {
              modal: true,
              detail: `${result.prCheckError}\n\n${result.reason ?? ''}\n\nForcing the cleanup removes the worktree and DELETES the branch (git branch -D). Commits that were not merged anywhere else are lost.`,
            },
            'Force Clean Up',
            'Cancel'
          );
          if (pick !== 'Force Clean Up') {
            vscode.window.showInformationMessage(`ADO Code: cleanup cancelled — ${result.reason}`);
            return;
          }
          result = await cleanupMergedRun(meta.runId, project, deps, { force: true });
          if (result.forced) prNote = ' Forced — the merge state could not be verified.';
        }
        if (!result.cleaned) {
          vscode.window.showInformationMessage(`ADO Code: nothing to clean up — ${result.reason}`);
          return;
        }
        vscode.window.showInformationMessage(
          `ADO Code: worktree ${meta.branch ?? ''} removed.${result.branchDeleted ? (result.forced ? ' Branch force-deleted (merge unverified).' : ' Merged branch deleted.') : ' Branch kept (not merged).'}${prNote}`
        );
      } catch (err) {
        vscode.window.showErrorMessage(`ADO Code: cleanup failed — ${gitErrorMessage(err, services.git.resolveWorktreePath(meta.runId))}`);
      } finally {
        statusProvider.refreshLight();
        worktreesProvider.refresh();
      }
    }),
    // Re-open the agent summary editor panel for a finished run (e.g. from
    // the Worktrees view context menu after the panel was closed).
    vscode.commands.registerCommand('adoCode.showAgentOutput', (item: any) => {
      const runId = typeof item === 'string' ? item : item?.meta?.runId ?? item?.runId;
      const run = agentRunner.listRuns().find(r => r.id === runId);
      if (!run) {
        vscode.window.showInformationMessage('ADO Code: agent run not found.');
        return;
      }
      if (!run.summary) {
        vscode.window.showInformationMessage('ADO Code: no summary captured for this run.');
        return;
      }
      AgentSummaryPanel.show(context, run, run.summary);
    }),
    // Open the LIVE progress panel in the editor area — from the palette
    // (QuickPick of active + recent runs) or with an explicit run id / item
    // (context menus). Works for running runs (streaming view) and finished
    // runs (summary inside the same panel).
    vscode.commands.registerCommand('adoCode.openAgentProgress', async (item?: any) => {
      let runId = typeof item === 'string' ? item : item?.meta?.runId ?? item?.runId;
      if (!runId) {
        const runs = agentRunner.listRuns().sort((a, b) => {
          if (a.status === 'running' && b.status !== 'running') return -1;
          if (b.status === 'running' && a.status !== 'running') return 1;
          return new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime();
        });
        if (runs.length === 0) {
          vscode.window.showInformationMessage('ADO Code: no agent runs yet — delegate a work item first.');
          return;
        }
        const pick = await vscode.window.showQuickPick(
          runs.map(r => ({
            label: `🤖 ${agentDisplayName(r.agent)} — ${runAdoRef(r.workItemId) || 'no work item'} (${r.status})`,
            description: r.branch ?? '',
            detail: r.id,
          })),
          { placeHolder: 'Select an agent run to open its live progress panel' }
        );
        if (!pick) return;
        runId = pick.detail;
      }
      const run = agentRunner.listRuns().find(r => r.id === runId);
      if (!run) {
        vscode.window.showInformationMessage('ADO Code: agent run not found.');
        return;
      }
      AgentProgressPanel.show(context, run, agentRunner.getRunOutput(run.id));
    })
  );

  // Worktree Show Changes: open VS Code diff editor for changed files
  context.subscriptions.push(
    vscode.commands.registerCommand('adoCode.worktreeShowChanges', async (item: any) => {
      const meta = item?.meta;
      const worktreePath = meta?.path ?? meta?.worktreePath;
      if (!worktreePath) {
        vscode.window.showWarningMessage('ADO Code: no worktree path available for this item.');
        return;
      }

      const workspaceRoot = services.git.workspaceRoot;
      if (!workspaceRoot) {
        vscode.window.showWarningMessage('ADO Code: no workspace root available.');
        return;
      }

      try {
        // Get changed files in the worktree (uncommitted + untracked)
        const statusOutput = await services.git.gitInWorktree(worktreePath, [
          'status', '--porcelain', '--no-renames',
        ]);
        if (!statusOutput.trim()) {
          vscode.window.showInformationMessage('ADO Code: no changes in this worktree.');
          return;
        }

        // Parse porcelain status: "XY filename" (2-char status + space + path)
        const files: Array<{ status: string; filePath: string }> = [];
        for (const line of statusOutput.split('\n')) {
          if (!line.trim()) continue;
          const status = line.substring(0, 2).trim();
          const filePath = line.substring(3).trim();
          if (filePath && !filePath.endsWith('/')) {
            files.push({ status, filePath });
          }
        }

        if (files.length === 0) {
          vscode.window.showInformationMessage('ADO Code: no changes in this worktree.');
          return;
        }

        // For a single file, open diff directly
        if (files.length === 1) {
          const f = files[0];
          const baseUri = vscode.Uri.file(path.join(workspaceRoot, f.filePath));
          const worktreeUri = vscode.Uri.file(path.join(worktreePath, f.filePath));
          const title = `${f.filePath} — worktree changes`;
          if (f.status === 'A') {
            // New file: show empty vs worktree
            await vscode.commands.executeCommand('vscode.diff', vscode.Uri.file(''), worktreeUri, title);
          } else {
            await vscode.commands.executeCommand('vscode.diff', baseUri, worktreeUri, title);
          }
          return;
        }

        // Multiple files: show QuickPick to select which file to diff
        const items: (vscode.QuickPickItem & { filePath: string; status: string })[] = files.map(f => {
          const statusLabel = f.status === 'A' ? '+ Added' :
            f.status === 'D' ? '- Deleted' :
            f.status === 'M' ? '~ Modified' :
            f.status === '??' ? '? Untracked' :
            f.status;
          return {
            label: f.filePath,
            description: statusLabel,
            filePath: f.filePath,
            status: f.status,
          };
        });

        const picked = await vscode.window.showQuickPick(items, {
          placeHolder: `${files.length} file(s) changed — pick a file to diff`,
          matchOnDescription: true,
        });

        if (!picked) return;

        const baseUri = vscode.Uri.file(path.join(workspaceRoot, picked.filePath));
        const worktreeUri = vscode.Uri.file(path.join(worktreePath, picked.filePath));
        const title = `${picked.filePath} — worktree changes`;
        if (picked.status === 'A') {
          await vscode.commands.executeCommand('vscode.diff', vscode.Uri.file(''), worktreeUri, title);
        } else {
          await vscode.commands.executeCommand('vscode.diff', baseUri, worktreeUri, title);
        }
      } catch (err) {
        vscode.window.showErrorMessage(
          `ADO Code: failed to show worktree changes — ${err instanceof Error ? err.message : err}`
        );
      }
    })
  );

  // Worktree change review: a changed file opens its diff on click; Accept
  // applies the worktree version onto this workspace, Reject discards the
  // change inside the worktree.
  const worktreeChangeFromMeta = (meta: any): WorktreeChange | null => {
    if (!meta?.path || !meta?.filePath) return null;
    return {
      path: String(meta.filePath),
      status: (meta.status ?? 'M') as WorktreeChange['status'],
      pending: !!meta.pending,
    };
  };

  /**
   * Target worktree for a review action: the node the command was invoked
   * on, or — when it came from the Command Palette, where there is no node —
   * the worktree picker. An undefined result means the user cancelled.
   */
  const resolveWorktreeForReview = async (
    item: any,
    action: 'accept' | 'reject'
  ): Promise<string | undefined> => {
    const explicit = item?.meta?.path;
    if (explicit) return String(explicit);
    return pickWorktreeForReview(services, agentRunner, action);
  };

  const applyAllWorktreeChanges = async (worktreePath: string, mode: 'accept' | 'reject') => {
    let set: { base: string; changes: WorktreeChange[] };
    try {
      set = await services.git.listWorktreeChanges(worktreePath);
    } catch (err) {
      vscode.window.showErrorMessage(
        `ADO Code: could not read worktree changes — ${err instanceof Error ? err.message : err}`
      );
      return;
    }
    if (!set.changes.length) {
      vscode.window.showInformationMessage('ADO Code: this worktree has no changes.');
      return;
    }
    const verb = mode === 'accept' ? 'Accept' : 'Reject';
    // A path already dirty here — local edits, or a file an earlier accept
    // from another worktree wrote — will be clobbered. Say so before asking.
    const overwrites =
      mode === 'accept'
        ? detectWorkspaceOverwrites(
            set.changes,
            await services.git.listWorkspaceDirtyPaths()
          )
        : [];
    const overwriteNote = describeOverwriteWarning(overwrites);
    const detail =
      mode === 'accept'
        ? `${set.changes.length} file(s) will be written onto this workspace from the worktree.${
            overwriteNote ? `\n\n${overwriteNote}` : ''
          }`
        : `${set.changes.length} file(s) will be discarded inside the worktree${
            set.base ? ' (reverted to the merge base)' : ''
          }.`;
    const pick = await vscode.window.showWarningMessage(
      `${verb} all changes? ${detail}`,
      { modal: true },
      verb
    );
    if (pick !== verb) return;
    try {
      const result =
        mode === 'accept'
          ? await services.git.acceptWorktreeChanges(worktreePath, set.changes)
          : await services.git.rejectWorktreeChanges(worktreePath, set.changes, set.base);
      const done =
        `${result.applied.length}/${set.changes.length} file(s) ` +
        (mode === 'accept' ? 'applied to the workspace' : 'rejected in the worktree');
      // Await the reload: the tree must already carry the new per-file state
      // (applied markers, pruned list, worktree dirty flag) when the user
      // reads the outcome, otherwise the view looks unchanged.
      await worktreesProvider.refresh();
      statusProvider.refreshLight();
      const notes: string[] = [];
      if (overwrites.length) notes.push(`${overwrites.length} overwritten`);
      if (result.failed.length) notes.push(`${result.failed.length} failed`);
      const summary =
        `ADO Code: ${done}` + (notes.length ? ` (${notes.join(', ')})` : '') + '.';
      if (result.failed.length) {
        const first = result.failed
          .slice(0, 3)
          .map((f) => `${f.path} (${f.error})`)
          .join(', ');
        vscode.window.showWarningMessage(`${summary} ${first}`);
      } else {
        const pick = await vscode.window.showInformationMessage(
          summary,
          'Copy File List'
        );
        if (pick === 'Copy File List') {
          await vscode.env.clipboard.writeText(result.applied.join('\n'));
        }
      }
    } catch (err) {
      vscode.window.showErrorMessage(
        `ADO Code: ${verb.toLowerCase()} all failed — ${err instanceof Error ? err.message : err}`
      );
    }
  };

  context.subscriptions.push(
    vscode.commands.registerCommand('adoCode.worktreeOpenFileDiff', async (item: any) => {
      const meta = item?.meta;
      if (!meta?.path || !meta?.filePath) {
        vscode.window.showWarningMessage(
          'ADO Code: open a file from a worktree\'s Changes list to diff it.'
        );
        return;
      }
      const worktreePath = String(meta.path);
      const relPath = String(meta.filePath);
      const base = String(meta.base ?? '');
      const onDisk = path.join(worktreePath, relPath);
      const refSide = worktreeRefUri(
        worktreePath,
        base || WORKTREE_WORKING_REF,
        relPath
      );
      const right = fs.existsSync(onDisk)
        ? vscode.Uri.file(onDisk)
        : worktreeRefUri(worktreePath, WORKTREE_WORKING_REF, relPath);
      const title =
        `${relPath}${base ? ` (${base.slice(0, 7)} ↔ worktree)` : ' (worktree)'}`;
      await vscode.commands.executeCommand('vscode.diff', refSide, right, title, {
        preview: true,
      });
    }),
    vscode.commands.registerCommand('adoCode.worktreeAcceptFile', async (item: any) => {
      const meta = item?.meta;
      const change = worktreeChangeFromMeta(meta);
      if (!change) {
        vscode.window.showWarningMessage(
          'ADO Code: right-click a file under a worktree\'s Changes list to accept it.'
        );
        return;
      }
      try {
        await services.git.acceptWorktreeFile(String(meta.path), change);
        await worktreesProvider.refresh();
        vscode.window.showInformationMessage(
          `ADO Code: applied ${change.path} to this workspace.`
        );
      } catch (err) {
        vscode.window.showErrorMessage(
          `ADO Code: could not accept ${change.path} — ${
            err instanceof Error ? err.message : err
          }`
        );
      }
    }),
    vscode.commands.registerCommand('adoCode.worktreeRejectFile', async (item: any) => {
      const meta = item?.meta;
      const change = worktreeChangeFromMeta(meta);
      if (!change) {
        vscode.window.showWarningMessage(
          'ADO Code: right-click a file under a worktree\'s Changes list to reject it.'
        );
        return;
      }
      if (change.pending) {
        // Uncommitted work has no history to recover from — confirm first.
        const pick = await vscode.window.showWarningMessage(
          `Discard the uncommitted change to ${change.path} in this worktree?` +
            ' The agent edits are not recoverable.',
          { modal: true },
          'Reject Change'
        );
        if (pick !== 'Reject Change') return;
      }
      try {
        await services.git.rejectWorktreeFile(
          String(meta.path),
          change,
          String(meta.base ?? '')
        );
        await worktreesProvider.refresh();
        vscode.window.showInformationMessage(
          `ADO Code: rejected ${change.path} in the worktree.`
        );
      } catch (err) {
        vscode.window.showErrorMessage(
          `ADO Code: could not reject ${change.path} — ${
            err instanceof Error ? err.message : err
          }`
        );
      }
    }),
    vscode.commands.registerCommand('adoCode.worktreeAcceptAllPick', async () => {
      const target = await pickWorktreeForReview(services, agentRunner, 'accept');
      if (target) await applyAllWorktreeChanges(target, 'accept');
    }),
    vscode.commands.registerCommand('adoCode.worktreeRejectAllPick', async () => {
      const target = await pickWorktreeForReview(services, agentRunner, 'reject');
      if (target) await applyAllWorktreeChanges(target, 'reject');
    }),
    vscode.commands.registerCommand('adoCode.worktreeAcceptAllChanges', async (item: any) => {
      const target = await resolveWorktreeForReview(item, 'accept');
      if (target) await applyAllWorktreeChanges(target, 'accept');
    }),
    vscode.commands.registerCommand('adoCode.worktreeRejectAllChanges', async (item: any) => {
      const target = await resolveWorktreeForReview(item, 'reject');
      if (target) await applyAllWorktreeChanges(target, 'reject');
    })
  );

  // MCP server commands (Status Panel context menu)
  context.subscriptions.push(
    vscode.commands.registerCommand('adoCode.mcpDisconnect', async (item: any) => {
      const meta = item?.meta;
      if (!meta?.name) return;
      const disconnected = await services.mcp.disconnectServer(meta.name);
      if (disconnected) {
        vscode.window.showInformationMessage(`ADO Code: disconnected from MCP server "${meta.name}".`);
      } else {
        vscode.window.showWarningMessage(`ADO Code: MCP server "${meta.name}" not found.`);
      }
      statusProvider.refreshLight();
    }),
    vscode.commands.registerCommand('adoCode.mcpReconnect', async (item: any) => {
      const meta = item?.meta;
      if (!meta?.name) return;
      vscode.window.showInformationMessage(`ADO Code: reconnecting to MCP server "${meta.name}"...`);
      const success = await services.mcp.reconnectServer(meta.name);
      if (success) {
        vscode.window.showInformationMessage(`ADO Code: reconnected to MCP server "${meta.name}".`);
      } else {
        vscode.window.showErrorMessage(`ADO Code: failed to reconnect to MCP server "${meta.name}".`);
      }
      statusProvider.refreshLight();
    }),
    vscode.commands.registerCommand('adoCode.mcpSignOut', async (item: any) => {
      const meta = item?.meta;
      if (!meta?.name) return;
      await services.mcp.signOut(meta.name);
      vscode.window.showInformationMessage(
        `ADO Code: signed out of MCP server "${meta.name}". The next connect asks for sign-in again.`,
      );
    }),
    vscode.commands.registerCommand('adoCode.mcpViewDetails', async (item: any) => {
      const meta = item?.meta;
      if (!meta?.name) return;
      const config = services.mcp.getServerConfig(meta.name);
      if (!config) {
        vscode.window.showWarningMessage(`ADO Code: no configuration found for MCP server "${meta.name}".`);
        return;
      }
      const transport = resolveMcpTransport(config);
      const signedIn = transport === 'stdio' ? false : await services.mcp.isSignedIn(config.name);
      const details = [
        `Name: ${config.name}`,
        `Transport: ${transport}`,
        ...(transport === 'stdio'
          ? [
              `Command: ${config.command ?? '(none)'}`,
              `Args: ${(config.args ?? []).join(' ') || '(none)'}`,
            ]
          : [
              `URL: ${config.url ?? '(none)'}`,
              `Headers: ${Object.keys(config.headers ?? {}).join(', ') || '(none)'}`,
              `OAuth: ${
                config.oauth?.disabled
                  ? 'disabled'
                  : config.oauth?.clientId
                    ? `client_id ${config.oauth.clientId}`
                    : signedIn
                      ? 'signed in (bearer token in secret storage)'
                      : 'browser sign-in on first 401'
              }`,
              `Protocol: ${config.protocolVersion ?? 'negotiated (newest revision first)'}`,
              `Proxy: ${config.proxy === '' ? 'direct' : config.proxy ?? 'environment (HTTPS_PROXY / NO_PROXY)'}`,
              `TLS: ${config.rejectUnauthorized === false ? 'certificate verification off' : (config.ca?.length ?? 0) > 0 || config.caFile ? 'extra trust roots' : 'system roots'}`,
            ]),
        `Timeout: ${config.timeout ?? 30000}ms`,
        config.env ? `Env: ${Object.keys(config.env).join(', ')}` : 'Env: (none)',
      ].join('\n');
      vscode.window.showInformationMessage(details, { modal: true });
    })
  );

  // ── Right-click context menu: send to chat ──────────────────────
  context.subscriptions.push(
    vscode.commands.registerCommand('adoCode.sendSelectionToChat', () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        vscode.window.showWarningMessage('ADO Code: No active editor.');
        return;
      }
      const selection = editor.document.getText(editor.selection);
      if (!selection) {
        vscode.window.showWarningMessage('ADO Code: No text selected.');
        return;
      }
      chatProvider.sendTextToChat("```\n" + selection + "\n```");
    }),
    vscode.commands.registerCommand('adoCode.sendFileToChat', async (uri: vscode.Uri) => {
      if (!uri) {
        vscode.window.showWarningMessage('ADO Code: No file selected.');
        return;
      }
      try {
        const content = new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
        const fileName = uri.path.split('/').pop() || uri.path;
        chatProvider.sendFileToChat(fileName, content);
      } catch (err) {
        vscode.window.showErrorMessage(`ADO Code: Failed to read file: ${err instanceof Error ? err.message : err}`);
      }
    })
  );

  // ── enter.ne1.dev LLM portal: sign in, provision key/endpoint, read spend
  context.subscriptions.push(
    ...registerEnterPortalCommands({
      secrets: {
        get: async key => context.secrets.get(key),
        store: async (key, value) => {
          await context.secrets.store(key, value);
        },
        delete: async key => {
          await context.secrets.delete(key);
        },
      },
      logger,
    }),
  );

  // Keep services in sync with settings / workspace changes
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
          services = createServices(context);
          // Re-wire the understanding summarizer for the new services bundle.
          wireUnderstanding(services);
          chatProvider.setServices(services);
          // The rebuilt bundle carries a fresh to-do store — re-point the view.
          todoProvider.setStore(services.todos);
          updateTodoBadge();
          // Re-subscribe memory events to the new service instances
          wireMemoryEvents(services);
          statusProvider.refresh();
        } else {
          statusProvider.debouncedRefresh();
        }
        // Recommendation 2: Always broadcast updated configuration to webview
        chatProvider?.postConfig();
      }
    })
  );

  logger.info(`startup(activation): services ${servicesMs.toFixed(1)}ms, ready in ${(performance.now() - activationT0).toFixed(1)}ms`);
}

/** Notification button that opens the What's New panel. */
const SHOW_CHANGELOG_ACTION = "Show What's New";

/** The single What's New panel, reused when it is already open. */
let changelogPanel: vscode.WebviewPanel | undefined;

/**
 * Register the changelog surfaces and announce the current version.
 *
 * Called from the first lines of `activate()`, before services exist:
 * `adoCode.showChangelog` and `adoCode.showLog` must be callable even when a
 * later registration or a service throws, because they are how a user stuck on
 * "extension loading" finds out what is happening. Both the announcement and
 * the version write are fire-and-forget, so activation never waits on a human.
 */
function beginChangelogAnnouncement(context: vscode.ExtensionContext, version: string): void {
  context.subscriptions.push(
    vscode.commands.registerCommand('adoCode.showChangelog', () =>
      showChangelogPanel(context, version, { firstRun: false })
    ),
    vscode.commands.registerCommand('adoCode.showLog', () => logger.getChannel()?.show(true))
  );

  let lastSeenVersion = '';
  try {
    lastSeenVersion = context.globalState.get<string>('adoCode.lastSeenVersion', '');
  } catch (err) {
    logger.warn('changelog: lastSeenVersion is unreadable, announcing anyway', String(err));
  }

  const kind = changelogAnnouncement(lastSeenVersion, version);
  if (!kind) return;

  // Mark the version seen when it is ANNOUNCED, not when the panel is opened:
  // a user who ignores the notification must not be told again every window.
  void Promise.resolve(context.globalState.update('adoCode.lastSeenVersion', version)).then(
    undefined,
    (err) => logger.warn('changelog: could not record lastSeenVersion', String(err))
  );

  void vscode.window
    .showInformationMessage(changelogNotificationText(kind, version), SHOW_CHANGELOG_ACTION)
    .then(
      (action) => {
        if (action === SHOW_CHANGELOG_ACTION) {
          showChangelogPanel(context, version, { firstRun: kind === 'first-run' });
        }
      },
      (err) => logger.warn('changelog: announcement failed', String(err))
    );
}

/**
 * Open (or reveal) the standalone What's New panel.
 *
 * Deliberately independent of `services`: it reads CHANGELOG.md from the
 * extension folder and renders it, so it works before ADO, the LLM and the
 * chat webview are ready.
 */
function showChangelogPanel(
  context: vscode.ExtensionContext,
  version: string,
  options: { firstRun?: boolean } = {}
): void {
  const changelog = readChangelog(context.extensionPath);
  if (!changelog) {
    void vscode.window.showWarningMessage('ADO Code: no CHANGELOG.md is bundled with this build.');
    return;
  }
  const section = changelogSectionFor(changelog, version);
  if (!section) {
    void vscode.window.showWarningMessage('ADO Code: no changelog section to show for this build.');
    return;
  }

  if (changelogPanel) {
    changelogPanel.reveal(vscode.ViewColumn.One);
    return;
  }

  const panel = vscode.window.createWebviewPanel(
    'adoCodeChangelog',
    `ADO Code ${version} — What's New`,
    vscode.ViewColumn.One,
    { enableScripts: false, retainContextWhenHidden: true }
  );
  panel.webview.html = changelogPanelHtml(version, section, { firstRun: options.firstRun });
  panel.onDidDispose(() => { changelogPanel = undefined; });
  changelogPanel = panel;
}

/**
 * Upper bound on how long the deactivate flush may hold up shutdown. The durable
 * mirror write inside `flushPendingWrites()` is synchronous and already on disk by
 * the time the promise is returned, so this only caps the queued Memento writes.
 */
const DEACTIVATE_FLUSH_TIMEOUT_MS = 1500;

/**
 * Flush in-memory session state before the extension host goes away.
 *
 * A turn that is still streaming lives only in memory — its messages reach the
 * `workspaceState` transcript well after the model round returns — so without this
 * a shutdown (lid closed, machine killed) mid-turn loses the message the user just
 * sent. `flushPendingWrites()` mirrors the live transcripts synchronously and then
 * drains the queued writes; the timeout keeps a stuck write from delaying exit.
 */
export function deactivate(): Thenable<void> | undefined {
  const flush = chatProvider?.flushPendingWrites();
  if (!flush) return undefined;
  return Promise.race([
    flush.catch((err: unknown) => {
      logger.warn(`Session flush on deactivate failed: ${err instanceof Error ? err.message : String(err)}`);
    }),
    new Promise<void>(resolve => {
      setTimeout(resolve, DEACTIVATE_FLUSH_TIMEOUT_MS).unref();
    }),
  ]);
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
