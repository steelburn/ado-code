import * as vscode from 'vscode';
import { ChatViewProvider } from './webview/ChatViewProvider';
import { createChatEditorSerializer, CHAT_EDITOR_VIEW_TYPE } from './webview/chatEditorSerializer';
import { DRAFT_QUEUE_VIEW_TYPE, createDraftQueueSerializer } from './webview/draftQueueSerializer';

import { DeferredStartup } from './shared/deferredStartup';
import { StatusPanelProvider } from './webview/StatusPanelProvider';
import { WorktreesTreeProvider } from './webview/WorktreesTreeProvider';
import {
  WORKTREE_DIFF_SCHEME,
  WorktreeDiffContentProvider,
} from './git/worktreeDiff';
import { TodoTreeProvider} from './webview/TodoTreeProvider';

import { WorkItemsTreeProvider} from './ado/WorkItemsTreeProvider';
import { createServices, Services } from './services';

import {
  getSettings,
  getActiveOrg,
  llmConfigFromSettings,
  migrateActiveOrgBinding,
  onDidChangeActiveOrg,
} from './config/settings';
import { LlmClient } from './llm/client';

import { WorkItemStatesCache } from './ado/WorkItemStatesCache';

import { hasMergedPullRequest } from './git/mergeCleanup';

import { logger } from './services/logger';
import { registerEnterPortalCommands } from './portal/EnterPortalCommands';

import { beginChangelogAnnouncement, showChangelogPanel } from './changelog/changelogActivation';
import {
  scheduleArtifactPrune,
} from './services/artifacts/ArtifactMaintenance';
import { registerRemoteCommands} from './commands/registerRemoteCommands';
import {
  applyAllWorktreeChanges,
  resolveWorktreeForReview,
  worktreeChangeFromMeta,
} from './commands/worktreeChangeReview';
import { activateSecretStore } from './config/secretActivation';
import { createAgentRunner } from './agents/agentRunWiring';
import { watchConfigChanges } from './config/configSync';
import { registerCommands } from './commands/registerCommands';
import type { CommandDeps } from './commands/deps';
import type { CommandTreeItem, WorktreeMeta } from './commands/treeItem';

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
/** performance.now() origin is the extension-host process start, so this is
 *  the moment the host finished booting and reached our module. */
const moduleLoadAt = performance.now();

export async function activate(context: vscode.ExtensionContext) {
  logger.activate(context);
  const activationT0 = performance.now();

  // Credentials first: hydrate the secret store, then migrate legacy settings.
  const secretsT0 = performance.now();
  const { cache: secretCache, adapter: secretAdapter } = await activateSecretStore(context);
  logger.perf(`activate(step): secrets ${(performance.now() - secretsT0).toFixed(1)}ms, module eval reached at +${moduleLoadAt.toFixed(0)}ms`);

  // Organization identity, once per activation: give every entry an id and write
  // it back, re-key the per-org PATs from label to id, and turn the pre-id
  // workspace binding into the { orgId, project } pair. A binding that names an
  // organization the list no longer has is kept as-is so the user is TOLD it is
  // gone rather than silently re-pointed.
  const migrateT0 = performance.now();
  await migrateActiveOrgBinding(context);
  logger.perf(`activate(step): org migration ${(performance.now() - migrateT0).toFixed(1)}ms`);

  const extensionVersion = context.extension.packageJSON.version as string;
  beginChangelogAnnouncement(context, extensionVersion);

  // Context keys the manifest's viewsWelcome and commandPalette when-clauses
  // read: `adoCode.adoConfigured` decides which work items welcome content
  // shows, and a rebuilt services bundle can flip it either way, so it is
  // re-derived on every rebuild instead of only at activation.
  const syncContextKeys = (): void => {
    const active = getActiveOrg(context, getSettings());
    void vscode.commands.executeCommand(
      'setContext',
      'adoCode.adoConfigured',
      Boolean(active.name && active.project && active.pat),
    );
  };
  syncContextKeys();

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
  // Everything the command modules need from the activation scope. Getters, so a
  // service rebuild (rebuildServices) is seen by an already-registered command.
  const commandDeps = {
    context,
    get services() { return services; },
    setServices: (next: Services) => { services = next; },
    get chatProvider() { return chatProvider; },
    get treeProvider() { return treeProvider; },
    get statusProvider() { return statusProvider; },
    get worktreesProvider() { return worktreesProvider; },
    get todoProvider() { return todoProvider; },
    get statesCache() { return statesCache; },
    get agentRunner() { return agentRunner; },
    get updateTodoBadge() { return updateTodoBadge; },
    get applyAllWorktreeChanges() {
      return (worktreePath: string, mode: 'accept' | 'reject') =>
        applyAllWorktreeChanges(services, worktreesProvider, statusProvider, worktreePath, mode);
    },
    get resolveWorktreeForReview() {
      return (item: CommandTreeItem<WorktreeMeta>, action: 'accept' | 'reject') =>
        resolveWorktreeForReview(services, agentRunner, item, action);
    },
    get worktreeChangeFromMeta() { return worktreeChangeFromMeta; },
    get showChangelogPanel() { return showChangelogPanel; },
    get wireUnderstanding() { return wireUnderstanding; },
  } satisfies CommandDeps;

  context.subscriptions.push(...registerCommands(context, commandDeps));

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
    vscode.window.registerTreeDataProvider('adoCode.worktrees', worktreesProvider)
  );

  // `/new-service` from the palette: same implementation as the slash command
  // and the `add_service` tool, with the two answers it needs collected up
  // front (name + kind) so the write never starts half-configured.

  // Artifact housekeeping: a throttled prune on activation plus the two
  // commands that expose (Show Context Cost) and reclaim (Compact Artifacts)
  // what `.ado-code` accumulates.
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
    todoView.onDidChangeCheckboxState(e => todoProvider.handleCheckboxChange(e.items))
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
  // No placeholder text and no .show() here: the item appears once the chat
  // provider has an actual count, instead of advertising "Tokens: —" from
  // the moment VS Code starts.
  tokenStatusBar.tooltip = 'Token usage in current conversation';
  tokenStatusBar.command = 'adoCode.showTokenUsage';
  context.subscriptions.push(tokenStatusBar);
  // Wire to the chat provider so it can update after each LLM turn
  chatProvider.setTokenStatusBar(tokenStatusBar);

  // Working indicator: status-bar spinner while an LLM turn or agent run is
  // in flight — stays visible when the chat view is hidden/away.
  const workingBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 99);
  context.subscriptions.push(workingBar);
  chatProvider.setWorkingStatusBar(workingBar);

  // Task 4.1: show token usage in the output channel

  treeProvider = new WorkItemsTreeProvider();
  context.subscriptions.push(
    vscode.window.registerTreeDataProvider('adoCode.workItems', treeProvider)
  );

  // Task 17: status-bar branch indicator
  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  statusBar.command = 'adoCode.refreshWorkItems';
  // No .show() and no "(no repo)" placeholder up front: updateBranchStatus()
  // shows the item only once there is a branch to report. The tooltip names
  // the click target instead of claiming a "task branch".

  // Update it whenever the git branch changes (poll on window focus + workspace events)
  async function updateBranchStatus(): Promise<void> {
    const branch = await services.git.getCurrentBranch();
    if (!branch) {
      // Nothing to report — a "(no repo)" badge is noise, not information.
      statusBar.hide();
      return;
    }
    statusBar.text = `$(git-branch) ${branch}`;
    statusBar.tooltip =
      `ADO Code: git branch used for task runs (feature/ADO-<id>)\n${branch}\nClick to refresh the work item list`;
    statusBar.show();
  }

  context.subscriptions.push(
    vscode.window.onDidChangeWindowState(() => updateBranchStatus()),
    vscode.workspace.onDidChangeConfiguration(() => updateBranchStatus())
  );
  void updateBranchStatus();

  // Task 24 (H5): construct AgentRunner AFTER both services and chatProvider
  // exist, then hand it to the provider (which builds the tool executor).
  const agentRunner = createAgentRunner({
    context,
    services,
    chatProvider,
    worktreesProvider,
    treeProvider,
    // The remote console is registered further down; read the handle live.
    broadcast: event => remoteConsole?.broadcast(event),
  });
  chatProvider.setAgentRunner(agentRunner);
  worktreesProvider.setAgentRunner(agentRunner);
  statusProvider.setAgentRunner(agentRunner);

  // Q7: offer to resume interrupted runs (with a session id) after reload.
  const interrupted = agentRunner.listRuns().filter(r => r.status === 'interrupted' && r.sessionId);
  if (interrupted.length > 0) {
    const pick = await vscode.window.showQuickPick(
      interrupted.map(r => ({ label: `Resume ADO-${r.workItemId} (${r.agent})`, description: r.id })),
      { placeHolder: 'An agent run was interrupted by the restart. Resume it?' }
    );
    if (pick) agentRunner.resumeInterrupted(pick.description!, 'Continue where you left off and report status.');
  }

  // ── Remote Agent Oversight: phone console (R-P1-11) ──────────────────────
  const remoteConsole = registerRemoteCommands({ context, chatProvider, secretAdapter, agentRunner });

  // Auto-fetch work items on activation if already configured
  const settings = getSettings();
  const active = getActiveOrg(context, settings);
  if (active.name && active.project && active.pat) {
    chatProvider.refreshWorkItems();
  }

  // ── Status Panel context menu commands ──────────────────────────

  // Memory commands

  // Agent commands

  // Run commands

  // Worktree commands

  // MCP server commands (Status Panel context menu)

  // ── Right-click context menu: send to chat ──────────────────────

  // ── enter.ne1.dev LLM portal: sign in, provision key/endpoint, read spend
  context.subscriptions.push(
    ...registerEnterPortalCommands({
      secrets: secretAdapter,
      logger,
    }),
  );

  // Keep services in sync with settings / workspace changes
  const rebuildServices = (): void => {
    services = createServices(context);
    // Per-org read caches: a rebuilt bundle has a different organization behind
    // it, so nothing keyed on the old one may survive.
    statesCache.clearAll();
    // Re-wire the understanding summarizer for the new services bundle.
    wireUnderstanding(services);
    chatProvider.setServices(services);
    // The rebuilt bundle carries a fresh to-do store — re-point the view.
    todoProvider.setStore(services.todos);
    updateTodoBadge();
    // Re-subscribe memory events to the new service instances
    wireMemoryEvents(services);
    statusProvider.refresh();
    syncContextKeys();
  };

  // Settings and credentials both change the service bundle; the watchers live
  // in src/config/configSync.ts.
  watchConfigChanges({ context, secretCache, chatProvider, statusProvider, rebuildServices });

  // The active organization decides which ADO server the whole extension talks
  // to. `setActiveOrganization()` writes the workspace binding FIRST and fires
  // this event AFTER it, so the rebuild can never observe the previous
  // organization — the reason workspaceState having no change event (which is
  // what settings listeners were standing in for) is no longer a problem.
  context.subscriptions.push(
    onDidChangeActiveOrg(() => {
      rebuildServices();
      chatProvider?.onActiveOrganizationChanged();
    }),
  );

  logger.perf(`startup(activation): services ${servicesMs.toFixed(1)}ms, ready in ${(performance.now() - activationT0).toFixed(1)}ms`);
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

