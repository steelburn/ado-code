import * as vscode from 'vscode';
import type { Services } from '../services';
import {
  detectWorkspaceOverwrites,
  describeOverwriteWarning,
  type WorktreeChange,
} from '../shared/worktreeChanges';
import { pickWorktreeForReview } from '../webview/worktreePicker';
import type { AgentRunner } from '../agents/AgentRunner';
import type { WorktreesTreeProvider } from '../webview/WorktreesTreeProvider';
import type { StatusPanelProvider } from '../webview/StatusPanelProvider';
import type { CommandTreeItem, WorktreeMeta } from './treeItem';

/**
 * Worktree change review helpers shared by the worktree tree view and the
 * worktree-changes webview: how a change is built from view metadata, which
 * worktree an action targets, and how "accept/reject all" is applied.
 *
 * `services` is a parameter rather than a captured value: rebuildServices()
 * swaps the bundle, so the caller passes the live one on every call.
 */

  // Worktree Show Changes: open VS Code diff editor for changed files

  // Worktree change review: a changed file opens its diff on click; Accept
  // applies the worktree version onto this workspace, Reject discards the
  // change inside the worktree.
export const worktreeChangeFromMeta = (meta: WorktreeMeta | undefined): WorktreeChange | null => {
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
export const resolveWorktreeForReview = async (
    services: Services,
    agentRunner: AgentRunner | undefined,
    item: CommandTreeItem<WorktreeMeta>,
    action: 'accept' | 'reject'
  ): Promise<string | undefined> => {
    const explicit = item?.meta?.path;
    if (explicit) return String(explicit);
    return pickWorktreeForReview(services, agentRunner, action);
  };

export const applyAllWorktreeChanges = async (
  services: Services,
  worktreesProvider: WorktreesTreeProvider,
  statusProvider: StatusPanelProvider,
  worktreePath: string,
  mode: 'accept' | 'reject'
) => {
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
