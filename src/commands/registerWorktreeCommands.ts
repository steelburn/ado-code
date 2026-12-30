/**
 * Worktrees, their pending changes, commits and checkpoints.
 *
 * One entry per command in this domain. The handlers keep the behaviour they had
 * inline in activate(); shared state reaches them through `deps` (see ./deps.ts)
 * instead of a closure over the activation body.
 */
import * as vscode from 'vscode';
import { getActiveOrg, getSettings } from '../config/settings';
import { gitErrorMessage } from '../git/gitError';
import { GitService } from '../git/GitService';
import { cleanupMergedRun } from '../git/mergeCleanup';
import { WORKTREE_WORKING_REF, worktreeRefUri } from '../git/worktreeDiff';
import { joinBaseUrl } from '../llm/providers/baseUrl';
import { llmFetch } from '../llm/providers/net';
import { defaultRunCommitMessage } from '../shared/delegationPlan';
import { describeFetchFailure } from '../shared/netErrors';
import { pickWorktreeForReview } from '../webview/worktreePicker';
import * as fs from 'fs';
import * as path from 'path';
import type { CommandDeps } from './deps';
import type { CommandTreeItem, WorktreeMeta } from './treeItem';

export function registerWorktreeCommands(context: vscode.ExtensionContext, commandDeps: CommandDeps): vscode.Disposable[] {
  return [
    vscode.commands.registerCommand('adoCode.refreshWorktrees', () => handleRefreshWorktrees(commandDeps)),
    vscode.commands.registerCommand('adoCode.worktreesRemoveAllCompleted', () => handleWorktreesRemoveAllCompleted(commandDeps)),
    vscode.commands.registerCommand('adoCode.generateCommitMessage', () => handleGenerateCommitMessage()),
    vscode.commands.registerCommand('adoCode.listCheckpoints', () => handleListCheckpoints(commandDeps)),
    vscode.commands.registerCommand('adoCode.runOpenWorktree', (item: CommandTreeItem<WorktreeMeta>) => handleRunOpenWorktree(item)),
    vscode.commands.registerCommand('adoCode.openWorktreeInTerminal', (item: CommandTreeItem<WorktreeMeta>) => handleOpenWorktreeInTerminal(item)),
    vscode.commands.registerCommand('adoCode.openWorktreeInExplorer', (item: CommandTreeItem<WorktreeMeta>) => handleOpenWorktreeInExplorer(item)),
    vscode.commands.registerCommand('adoCode.commitWorktree', (item: CommandTreeItem<WorktreeMeta>) => handleCommitWorktree(commandDeps, item)),
    vscode.commands.registerCommand('adoCode.removeWorktree', (item: CommandTreeItem<WorktreeMeta>) => handleRemoveWorktree(commandDeps, item)),
    vscode.commands.registerCommand('adoCode.cleanupWorktree', (item: CommandTreeItem<WorktreeMeta>) => handleCleanupWorktree(context, commandDeps, item)),
    vscode.commands.registerCommand('adoCode.worktreeShowChanges', (item: CommandTreeItem<WorktreeMeta>) => handleWorktreeShowChanges(commandDeps, item)),
    vscode.commands.registerCommand('adoCode.worktreeOpenFileDiff', (item: CommandTreeItem<WorktreeMeta>) => handleWorktreeOpenFileDiff(item)),
    vscode.commands.registerCommand('adoCode.worktreeAcceptFile', (item: CommandTreeItem<WorktreeMeta>) => handleWorktreeAcceptFile(commandDeps, item)),
    vscode.commands.registerCommand('adoCode.worktreeRejectFile', (item: CommandTreeItem<WorktreeMeta>) => handleWorktreeRejectFile(commandDeps, item)),
    vscode.commands.registerCommand('adoCode.worktreeAcceptAllPick', () => handleWorktreeAcceptAllPick(commandDeps)),
    vscode.commands.registerCommand('adoCode.worktreeRejectAllPick', () => handleWorktreeRejectAllPick(commandDeps)),
    vscode.commands.registerCommand('adoCode.worktreeAcceptAllChanges', (item: CommandTreeItem<WorktreeMeta>) => handleWorktreeAcceptAllChanges(commandDeps, item)),
    vscode.commands.registerCommand('adoCode.worktreeRejectAllChanges', (item: CommandTreeItem<WorktreeMeta>) => handleWorktreeRejectAllChanges(commandDeps, item)),
  ];
}

/** adoCode.refreshWorktrees */
function handleRefreshWorktrees(commandDeps: CommandDeps) {

  commandDeps.worktreesProvider.refresh();

}

/** adoCode.worktreesRemoveAllCompleted */
async function handleWorktreesRemoveAllCompleted(commandDeps: CommandDeps) {

  const removed = await commandDeps.worktreesProvider.removeAllCompleted();
  if (removed === 0) {
    vscode.window.showInformationMessage('ADO Code: no completed worktrees to remove.');
  } else {
    vscode.window.showInformationMessage(`ADO Code: removed ${removed} completed worktree(s).`);
  }

}

/** adoCode.generateCommitMessage */
async function handleGenerateCommitMessage() {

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
            vscode.window.showErrorMessage('ADO Code: No API key configured. Enter it on the Configuration page (it is stored in VS Code secret storage).');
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

}

/** adoCode.listCheckpoints */
async function handleListCheckpoints(commandDeps: CommandDeps) {

  const taskId = await vscode.window.showInputBox({
    prompt: 'Enter task ID to list checkpoints for',
    placeHolder: 'task-id',
  });
  if (!taskId) return;
  const checkpoints = commandDeps.services.checkpoints.listCheckpoints(taskId);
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
    const restored = commandDeps.services.checkpoints.restore(picked.checkpoint.id, taskId);
    vscode.window.showInformationMessage(`Restored ${restored.length} files from checkpoint.`);
  }

}

/** adoCode.runOpenWorktree */
function handleRunOpenWorktree(item: CommandTreeItem<WorktreeMeta>) {

  const meta = item?.meta;
  if (!meta?.worktreePath) return;
  vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(meta.worktreePath), false);

}

/** adoCode.openWorktreeInTerminal */
function handleOpenWorktreeInTerminal(item: CommandTreeItem<WorktreeMeta>) {

  const meta = item?.meta;
  if (!meta?.path) return;
  const terminal = vscode.window.createTerminal({
    name: `Worktree: ${meta.branch}`,
    cwd: meta.path,
  });
  terminal.show();

}

/** adoCode.openWorktreeInExplorer */
function handleOpenWorktreeInExplorer(item: CommandTreeItem<WorktreeMeta>) {

  const meta = item?.meta;
  if (!meta?.path) return;
  vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(meta.path), false);

}

/** adoCode.commitWorktree */
async function handleCommitWorktree(commandDeps: CommandDeps, item: CommandTreeItem<WorktreeMeta>) {

  const meta = item?.meta;
  if (!meta?.runId) return;
  const run = commandDeps.agentRunner.listRuns().find(r => r.id === meta.runId);
  // AD-04: prompt-only runs get a work-item-free commit message.
  const msg = defaultRunCommitMessage(run ?? {});
  try {
    const commit = await commandDeps.services.git.commitWorktreeChanges(meta.runId, msg);
    if (!commit.committed) {
      vscode.window.showInformationMessage(`ADO Code: nothing to commit in ${meta.branch} (worktree is clean).`);
      return;
    }
    const push = await commandDeps.services.git.pushWorktreeBranch(meta.runId);
    if (!push.pushed) {
      vscode.window.showWarningMessage(`ADO Code: committed ${commit.hash ?? ''} but push failed — ${push.reason}`);
      return;
    }
    vscode.window.showInformationMessage(
      `ADO Code: committed ${commit.hash ?? ''} and pushed ${push.branch} → origin.`
    );
  } catch (err) {
    vscode.window.showErrorMessage(`ADO Code: commit/push failed — ${gitErrorMessage(err, commandDeps.services.git.resolveWorktreePath(meta.runId))}`);
  } finally {
    commandDeps.worktreesProvider.refresh();
  }

}

/** adoCode.removeWorktree */
async function handleRemoveWorktree(commandDeps: CommandDeps, item: CommandTreeItem<WorktreeMeta>) {

  const meta = item?.meta;
  if (!meta?.runId) return;
  // Guardrail: removing a worktree with uncommitted changes discards the
  // agent's work. Offer Commit & Push first; only remove anyway on
  // explicit choice; delete the branch afterwards only if it was merged.
  let dirty = false;
  try {
    dirty = (await commandDeps.services.git.getWorktreeInfoForRun(meta.runId)).dirty;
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
      const run = commandDeps.agentRunner.listRuns().find(r => r.id === meta.runId);
      const msg = defaultRunCommitMessage(run ?? {});
      try {
        const commit = await commandDeps.services.git.commitWorktreeChanges(meta.runId, msg);
        if (commit.committed) {
          await commandDeps.services.git.pushWorktreeBranch(meta.runId);
        }
      } catch (err) {
        vscode.window.showErrorMessage(`ADO Code: commit/push before remove failed — ${gitErrorMessage(err, commandDeps.services.git.resolveWorktreePath(meta.runId))}`);
        return;
      }
    }
  }
  await commandDeps.services.git.removeWorktree(meta.runId);
  // Branch cleanup: only when fully merged into the base (safe).
  const deleted = await commandDeps.services.git.deleteBranchIfMerged(meta.branch ?? '');
  vscode.window.showInformationMessage(
    `ADO Code: worktree ${meta.branch} removed.${deleted ? ' Merged branch deleted.' : ' Branch kept (not merged).'}`
  );
  commandDeps.statusProvider.refreshLight();
  commandDeps.worktreesProvider.refresh();

}

/** adoCode.cleanupWorktree */
async function handleCleanupWorktree(context: vscode.ExtensionContext, commandDeps: CommandDeps, item: CommandTreeItem<WorktreeMeta>) {

  const meta = item?.meta;
  if (!meta?.runId) return;
  try {
    const project = getActiveOrg(context, getSettings()).project;
    const deps = {
      git: commandDeps.services.git,
      ado: commandDeps.services.ado,
      getRun: (id: string) => commandDeps.agentRunner.listRuns().find(r => r.id === id),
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
    vscode.window.showErrorMessage(`ADO Code: cleanup failed — ${gitErrorMessage(err, commandDeps.services.git.resolveWorktreePath(meta.runId))}`);
  } finally {
    commandDeps.statusProvider.refreshLight();
    commandDeps.worktreesProvider.refresh();
  }

}

/** adoCode.worktreeShowChanges */
async function handleWorktreeShowChanges(commandDeps: CommandDeps, item: CommandTreeItem<WorktreeMeta>) {

  const meta = item?.meta;
  const worktreePath = meta?.path ?? meta?.worktreePath;
  if (!worktreePath) {
    vscode.window.showWarningMessage('ADO Code: no worktree path available for this item.');
    return;
  }

  const workspaceRoot = commandDeps.services.git.workspaceRoot;
  if (!workspaceRoot) {
    vscode.window.showWarningMessage('ADO Code: no workspace root available.');
    return;
  }

  try {
    // Get changed files in the worktree (uncommitted + untracked)
    const statusOutput = await commandDeps.services.git.gitInWorktree(worktreePath, [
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

}

/** adoCode.worktreeOpenFileDiff */
async function handleWorktreeOpenFileDiff(item: CommandTreeItem<WorktreeMeta>) {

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

}

/** adoCode.worktreeAcceptFile */
async function handleWorktreeAcceptFile(commandDeps: CommandDeps, item: CommandTreeItem<WorktreeMeta>) {

  const meta = item?.meta;
  if (!meta) return;
  const change = commandDeps.worktreeChangeFromMeta(meta);
  if (!change) {
    vscode.window.showWarningMessage(
      'ADO Code: right-click a file under a worktree\'s Changes list to accept it.'
    );
    return;
  }
  try {
    await commandDeps.services.git.acceptWorktreeFile(String(meta.path), change);
    await commandDeps.worktreesProvider.refresh();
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

}

/** adoCode.worktreeRejectFile */
async function handleWorktreeRejectFile(commandDeps: CommandDeps, item: CommandTreeItem<WorktreeMeta>) {

  const meta = item?.meta;
  if (!meta) return;
  const change = commandDeps.worktreeChangeFromMeta(meta);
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
    await commandDeps.services.git.rejectWorktreeFile(
      String(meta.path),
      change,
      String(meta.base ?? '')
    );
    await commandDeps.worktreesProvider.refresh();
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

}

/** adoCode.worktreeAcceptAllPick */
async function handleWorktreeAcceptAllPick(commandDeps: CommandDeps) {

  const target = await pickWorktreeForReview(commandDeps.services, commandDeps.agentRunner, 'accept');
  if (target) await commandDeps.applyAllWorktreeChanges(target, 'accept');

}

/** adoCode.worktreeRejectAllPick */
async function handleWorktreeRejectAllPick(commandDeps: CommandDeps) {

  const target = await pickWorktreeForReview(commandDeps.services, commandDeps.agentRunner, 'reject');
  if (target) await commandDeps.applyAllWorktreeChanges(target, 'reject');

}

/** adoCode.worktreeAcceptAllChanges */
async function handleWorktreeAcceptAllChanges(commandDeps: CommandDeps, item: CommandTreeItem<WorktreeMeta>) {

  const target = await commandDeps.resolveWorktreeForReview(item, 'accept');
  if (target) await commandDeps.applyAllWorktreeChanges(target, 'accept');

}

/** adoCode.worktreeRejectAllChanges */
async function handleWorktreeRejectAllChanges(commandDeps: CommandDeps, item: CommandTreeItem<WorktreeMeta>) {

  const target = await commandDeps.resolveWorktreeForReview(item, 'reject');
  if (target) await commandDeps.applyAllWorktreeChanges(target, 'reject');

}
