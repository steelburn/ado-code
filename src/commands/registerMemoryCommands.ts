/**
 * User, workspace and session memory.
 *
 * One entry per command in this domain. The handlers keep the behaviour they had
 * inline in activate(); shared state reaches them through `deps` (see ./deps.ts)
 * instead of a closure over the activation body.
 */
import * as vscode from 'vscode';
import * as fs from 'fs';
import type { CommandDeps } from './deps';
import type { CommandTreeItem, MemoryMeta } from './treeItem';

export function registerMemoryCommands(context: vscode.ExtensionContext, commandDeps: CommandDeps): vscode.Disposable[] {
  void context;
  return [
    vscode.commands.registerCommand('adoCode.showMemory', () => handleShowMemory(commandDeps)),
    vscode.commands.registerCommand('adoCode.editMemory', () => handleEditMemory(commandDeps)),
    vscode.commands.registerCommand('adoCode.clearMemory', () => handleClearMemory(commandDeps)),
    vscode.commands.registerCommand('adoCode.showWorkspaceMemory', () => handleShowWorkspaceMemory(commandDeps)),
    vscode.commands.registerCommand('adoCode.memorySearch', () => handleMemorySearch(commandDeps)),
    vscode.commands.registerCommand('adoCode.memoryExport', () => handleMemoryExport(commandDeps)),
    vscode.commands.registerCommand('adoCode.memoryImport', () => handleMemoryImport(commandDeps)),
    vscode.commands.registerCommand('adoCode.deleteMemory', (item: CommandTreeItem<MemoryMeta>) => handleDeleteMemory(commandDeps, item)),
    vscode.commands.registerCommand('adoCode.moveToWorkspaceMemory', (item: CommandTreeItem<MemoryMeta>) => handleMoveToWorkspaceMemory(commandDeps, item)),
    vscode.commands.registerCommand('adoCode.moveToUserMemory', (item: CommandTreeItem<MemoryMeta>) => handleMoveToUserMemory(commandDeps, item)),
    vscode.commands.registerCommand('adoCode.openWorkspaceMemory', (item: CommandTreeItem<MemoryMeta>) => handleOpenWorkspaceMemory(commandDeps, item)),
    vscode.commands.registerCommand('adoCode.previewWorkspaceMemory', (item: CommandTreeItem<MemoryMeta>) => handlePreviewWorkspaceMemory(commandDeps, item)),
    vscode.commands.registerCommand('adoCode.copyWorkspaceMemory', (item: CommandTreeItem<MemoryMeta>) => handleCopyWorkspaceMemory(commandDeps, item)),
  ];
}

/** adoCode.showMemory */
function handleShowMemory(commandDeps: CommandDeps) {

  const entries = commandDeps.services.memory.getAll();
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

}

/** adoCode.editMemory */
async function handleEditMemory(commandDeps: CommandDeps) {

  const entries = commandDeps.services.memory.getAll();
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
    commandDeps.services.memory.set(picked.entry.key, picked.entry.category, newContent);
    vscode.window.showInformationMessage(`Memory "${picked.entry.key}" updated.`);
  }

}

/** adoCode.clearMemory */
async function handleClearMemory(commandDeps: CommandDeps) {

  const confirm = await vscode.window.showWarningMessage(
    'Clear all user memory entries?',
    { modal: true },
    'Clear'
  );
  if (confirm === 'Clear') {
    commandDeps.services.memory.clear();
    vscode.window.showInformationMessage('All user memory cleared.');
  }

}

/** adoCode.showWorkspaceMemory */
function handleShowWorkspaceMemory(commandDeps: CommandDeps) {

  const keys = commandDeps.services.workspaceMemory.list();
  if (keys.length === 0) {
    vscode.window.showInformationMessage('No workspace memory entries.');
    return;
  }
  const items = keys.map(key => ({
    label: key,
    detail: commandDeps.services.workspaceMemory.read(key) ?? '',
  }));
  vscode.window.showQuickPick(items, {
    placeHolder: 'Select a workspace memory entry to view',
  });

}

/** adoCode.memorySearch */
async function handleMemorySearch(commandDeps: CommandDeps) {

  const items: (vscode.QuickPickItem & { detail?: string })[] = [];

  // User memories
  for (const entry of commandDeps.services.memory.getAll()) {
    items.push({
      label: `[${entry.category}] ${entry.key}`,
      description: entry.content.substring(0, 80),
      detail: entry.content,
    });
  }

  // Workspace memories
  for (const key of commandDeps.services.workspaceMemory.list()) {
    const content = commandDeps.services.workspaceMemory.read(key) ?? '';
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

}

/** adoCode.memoryExport */
async function handleMemoryExport(commandDeps: CommandDeps) {

  // Gather all user memories
  const userEntries = commandDeps.services.memory.getAll();

  // Gather all workspace memories
  const workspaceKeys = commandDeps.services.workspaceMemory.list();
  const workspaceEntries: Record<string, string> = {};
  for (const key of workspaceKeys) {
    const value = commandDeps.services.workspaceMemory.read(key);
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

}

/** adoCode.memoryImport */
async function handleMemoryImport(commandDeps: CommandDeps) {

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
    commandDeps.services.memory.clear();
  }

  // Import user memories
  let userImported = 0;
  if (Array.isArray(data.userMemory)) {
    for (const entry of data.userMemory) {
      if (entry.key && entry.category && entry.content) {
        commandDeps.services.memory.set(entry.key, entry.category, entry.content);
        userImported++;
      }
    }
  }

  // Import workspace memories
  let wsImported = 0;
  if (data.workspaceMemory && typeof data.workspaceMemory === 'object') {
    for (const [key, value] of Object.entries(data.workspaceMemory)) {
      if (typeof value === 'string') {
        commandDeps.services.workspaceMemory.write(key, value);
        wsImported++;
      }
    }
  }

  // Refresh status panel
  commandDeps.statusProvider.refreshLight();

  vscode.window.showInformationMessage(
    `Imported ${userImported} user + ${wsImported} workspace memories`
  );

}

/** adoCode.deleteMemory */
function handleDeleteMemory(commandDeps: CommandDeps, item: CommandTreeItem<MemoryMeta>) {

  const meta = item?.meta;
  if (!meta) return;
  if (meta.source === 'user') {
    commandDeps.services.memory.delete(meta.key);
    vscode.window.showInformationMessage(`ADO Code: deleted user memory "${meta.key}".`);
  } else {
    commandDeps.services.workspaceMemory.delete(meta.key);
    vscode.window.showInformationMessage(`ADO Code: deleted workspace memory "${meta.key}".`);
  }
  commandDeps.statusProvider.refreshLight();

}

/** adoCode.moveToWorkspaceMemory */
function handleMoveToWorkspaceMemory(commandDeps: CommandDeps, item: CommandTreeItem<MemoryMeta>) {

  const meta = item?.meta;
  if (!meta || meta.source !== 'user') return;
  commandDeps.services.workspaceMemory.write(meta.key, meta.content ?? '');
  commandDeps.services.memory.delete(meta.key);
  vscode.window.showInformationMessage(`ADO Code: moved "${meta.key}" to workspace memory.`);
  commandDeps.statusProvider.refreshLight();

}

/** adoCode.moveToUserMemory */
function handleMoveToUserMemory(commandDeps: CommandDeps, item: CommandTreeItem<MemoryMeta>) {

  const meta = item?.meta;
  if (!meta || meta.source !== 'workspace') return;
  const content = commandDeps.services.workspaceMemory.read(meta.key);
  if (content) {
    commandDeps.services.memory.set(meta.key, 'context', content);
    commandDeps.services.workspaceMemory.delete(meta.key);
    vscode.window.showInformationMessage(`ADO Code: moved "${meta.key}" to user memory.`);
    commandDeps.statusProvider.refreshLight();
  }

}

/** adoCode.openWorkspaceMemory */
async function handleOpenWorkspaceMemory(commandDeps: CommandDeps, item: CommandTreeItem<MemoryMeta>) {

  const meta = item?.meta;
  if (!meta || meta.source !== 'workspace') return;
  const filePath: string = meta.filePath ?? commandDeps.services.workspaceMemory.getFilePath(meta.key);
  if (!fs.existsSync(filePath)) {
    vscode.window.showWarningMessage(`ADO Code: workspace memory "${meta.key}" file is missing.`);
    commandDeps.statusProvider.refreshLight();
    return;
  }
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
  await vscode.window.showTextDocument(doc, { preview: false });

}

/** adoCode.previewWorkspaceMemory */
async function handlePreviewWorkspaceMemory(commandDeps: CommandDeps, item: CommandTreeItem<MemoryMeta>) {

  const meta = item?.meta;
  if (!meta || meta.source !== 'workspace') return;
  const filePath: string = meta.filePath ?? commandDeps.services.workspaceMemory.getFilePath(meta.key);
  if (!fs.existsSync(filePath)) {
    vscode.window.showWarningMessage(`ADO Code: workspace memory "${meta.key}" file is missing.`);
    commandDeps.statusProvider.refreshLight();
    return;
  }
  await vscode.commands.executeCommand('markdown.showPreview', vscode.Uri.file(filePath));

}

/** adoCode.copyWorkspaceMemory */
function handleCopyWorkspaceMemory(commandDeps: CommandDeps, item: CommandTreeItem<MemoryMeta>) {

  const meta = item?.meta;
  if (!meta || meta.source !== 'workspace') return;
  const content = meta.content ?? commandDeps.services.workspaceMemory.read(meta.key) ?? '';
  void vscode.env.clipboard.writeText(content);
  vscode.window.showInformationMessage(`ADO Code: copied workspace memory "${meta.key}".`);

}
