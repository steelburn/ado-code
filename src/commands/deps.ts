import type * as vscode from 'vscode';
import type { Services } from '../services';
import type { ChatViewProvider } from '../webview/ChatViewProvider';
import type { WorkItemsTreeProvider } from '../ado/WorkItemsTreeProvider';
import type { StatusPanelProvider } from '../webview/StatusPanelProvider';
import type { WorktreesTreeProvider } from '../webview/WorktreesTreeProvider';
import type { TodoTreeProvider } from '../webview/TodoTreeProvider';
import type { WorkItemStatesCache } from '../ado/WorkItemStatesCache';
import type { AgentRunner } from '../agents/AgentRunner';
import type { WorktreeChange } from '../shared/worktreeChanges';
import type { CommandTreeItem, WorktreeMeta } from './treeItem';

/**
 * Everything the command modules need from the activation scope.
 *
 * The handlers used to be closures inside `activate()`, so they read the
 * providers, the service container and a handful of activation-local helpers
 * straight out of that scope. They are module-level functions now, so the same
 * values arrive here instead — nothing else about them changed.
 *
 * `services`, the providers and `agentRunner` are live: `rebuildServices()`
 * replaces the container on a credential change, so the object `activate()`
 * builds is a set of getters rather than a snapshot. Reading `deps.services`
 * always yields the current one, exactly like the closure did.
 */
export interface CommandDeps {
  /** The extension context: globalState, workspaceState, subscriptions. */
  readonly context: vscode.ExtensionContext;

  /** The service container. Live — replaced by a credential change. */
  readonly services: Services;

  /**
   * Replace the service container, the way `switchOrganization` does after the
   * active organization changes. Assigning `services` directly is not possible
   * through the getter, so the one handler that rebuilds it goes through here.
   */
  readonly setServices: (next: Services) => void;

  /** Chat webview provider (registered as two view ids). */
  readonly chatProvider: ChatViewProvider;

  /** Work item tree. */
  readonly treeProvider: WorkItemsTreeProvider;

  /** The ADO connection status panel. */
  readonly statusProvider: StatusPanelProvider;

  /** Worktree tree. */
  readonly worktreesProvider: WorktreesTreeProvider;

  /** To-do tree. */
  readonly todoProvider: TodoTreeProvider;

  /** Work item state cache shared by the tree and the detail panel. */
  readonly statesCache: WorkItemStatesCache;

  /** Agent run manager. */
  readonly agentRunner: AgentRunner;

  /** Repaint the to-do badge from the active session. */
  readonly updateTodoBadge: () => void;

  /** Apply the accepted/rejected changes of a worktree, one sweep. */
  readonly applyAllWorktreeChanges: (worktreePath: string, mode: 'accept' | 'reject') => Promise<void>;

  /** The run review payload for the current repository. */
  readonly resolveWorktreeForReview: (
    item: CommandTreeItem<WorktreeMeta>,
    action: 'accept' | 'reject',
  ) => Promise<string | undefined>;

  /** Turn a stored worktree-change payload back into a WorktreeChange. */
  readonly worktreeChangeFromMeta: (meta: WorktreeMeta | undefined) => WorktreeChange | null;

  /** Render the changelog panel. */
  readonly showChangelogPanel: (
    context: vscode.ExtensionContext,
    version: string,
    options?: { firstRun?: boolean },
  ) => void;

  /** Point the understanding index at the current LLM client. */
  readonly wireUnderstanding: (services: Services) => void;
}
