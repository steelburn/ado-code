/**
 * Settings, connection status, understanding, chat surfaces and the info panels.
 *
 * One entry per command in this domain. The handlers keep the behaviour they had
 * inline in activate(); shared state reaches them through `deps` (see ./deps.ts)
 * instead of a closure over the activation body.
 */
import * as vscode from 'vscode';
import { getSettings, selectActiveOrganization, updateSettingRespectingScope } from '../config/settings';
import { createServices } from '../services';
import { compactArtifactsCommand, showContextCostCommand } from '../services/artifacts/ArtifactMaintenance';
import { logger } from '../services/logger';
import { showTurnOutcomesCommand } from '../services/metrics/turnOutcomeCommand';
import { serviceNameError } from '../shared/serviceScaffold';
import * as fs from 'fs';
import * as path from 'path';
import type { CommandDeps } from './deps';

export function registerConfigCommands(context: vscode.ExtensionContext, commandDeps: CommandDeps): vscode.Disposable[] {
  return [
    vscode.commands.registerCommand('adoCode.refreshStatus', () => handleRefreshStatus(commandDeps)),
    vscode.commands.registerCommand('adoCode.refreshUnderstanding', () => handleRefreshUnderstanding(commandDeps)),
    vscode.commands.registerCommand('adoCode.exportUnderstanding', () => handleExportUnderstanding(commandDeps)),
    vscode.commands.registerCommand('adoCode.addService', () => handleAddService(commandDeps)),
    vscode.commands.registerCommand('adoCode.compactArtifacts', () => compactArtifactsCommand()),
    vscode.commands.registerCommand('adoCode.showContextCost', () => showContextCostCommand()),
    vscode.commands.registerCommand('adoCode.showRunOutcomes', () => showTurnOutcomesCommand(commandDeps.services.outcomes)),
    vscode.commands.registerCommand('adoCode.showTokenUsage', () => handleShowTokenUsage()),
    vscode.commands.registerCommand('adoCode.switchOrganization', () => handleSwitchOrganization(context, commandDeps)),
    vscode.commands.registerCommand('adoCode.chat.focus', () => commandDeps.chatProvider.focus()),
    vscode.commands.registerCommand('adoCode.rerunWizard', () => commandDeps.chatProvider.rerunWizard()),
    vscode.commands.registerCommand('adoCode.openSettings', () => commandDeps.chatProvider.openSettings()),
    vscode.commands.registerCommand('adoCode.moveChatToEditor', () => commandDeps.chatProvider.openChatInEditor()),
    vscode.commands.registerCommand('adoCode.moveChatToSidebar', () => commandDeps.chatProvider.moveChatToSidebar()),
    vscode.commands.registerCommand('adoCode.setMode', () => handleSetMode()),
    vscode.commands.registerCommand('adoCode.cycleMode', () => handleCycleMode(commandDeps)),
    vscode.commands.registerCommand('adoCode.sendSelectionToChat', () => handleSendSelectionToChat(commandDeps)),
    vscode.commands.registerCommand('adoCode.sendFileToChat', (uri: vscode.Uri) => handleSendFileToChat(commandDeps, uri)),
  ];
}

/** adoCode.refreshStatus */
function handleRefreshStatus(commandDeps: CommandDeps) {

  commandDeps.statusProvider.refresh();

}

/** adoCode.refreshUnderstanding */
async function handleRefreshUnderstanding(commandDeps: CommandDeps) {

  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'ADO Code: refreshing repository understanding…' },
    async () => { await commandDeps.services.understanding.refreshNow(); }
  );
  vscode.window.showInformationMessage('ADO Code: repository understanding refreshed.');
  // The refreshed understanding may show AGENTS.md is outdated — offer a sync.
  commandDeps.chatProvider?.notifyUnderstandingRefreshed();

}

/** adoCode.exportUnderstanding */
async function handleExportUnderstanding(commandDeps: CommandDeps) {

  const target = await vscode.window.showOpenDialog({
    canSelectFiles: false,
    canSelectFolders: true,
    canSelectMany: false,
    openLabel: 'Export here',
    title: 'ADO Code: export repository understanding as markdown',
  });
  if (!target || target.length === 0) return;
  try {
    const result = commandDeps.services.understanding.exportMarkdown(target[0].fsPath);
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

}

/** adoCode.addService */
async function handleAddService(commandDeps: CommandDeps) {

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
  const result = commandDeps.services.projectCreation.addService({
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

}

/** adoCode.showTokenUsage */
function handleShowTokenUsage() {

  const channel = logger.getChannel();
  if (channel) {
    channel.appendLine(`[Token Usage] Mode: ${getSettings().mode}`);
    channel.show();
  }

}

/** adoCode.switchOrganization */
async function handleSwitchOrganization(context: vscode.ExtensionContext, commandDeps: CommandDeps) {

  await selectActiveOrganization(context);
  commandDeps.setServices(createServices(context));
  // Re-wire the understanding summarizer — the new services bundle has a
  // fresh (empty) cache.
  commandDeps.wireUnderstanding(commandDeps.services);
  commandDeps.chatProvider.setServices(commandDeps.services);
  // The rebuilt bundle carries a fresh to-do store — re-point the view.
  commandDeps.todoProvider.setStore(commandDeps.services.todos);
  commandDeps.updateTodoBadge();
  commandDeps.statesCache.clearAll();
  await commandDeps.chatProvider.refreshWorkItems();
  vscode.window.showInformationMessage('ADO Code: switched organization.');

}

/** adoCode.setMode */
async function handleSetMode() {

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

}

/** adoCode.cycleMode */
async function handleCycleMode(commandDeps: CommandDeps) {

  const cycle = ['inline', 'plan', 'act'] as const;
  const current = getSettings().mode;
  const idx = cycle.indexOf(current as typeof cycle[number]);
  const next = cycle[(idx + 1) % cycle.length];
  const config = vscode.workspace.getConfiguration('adoCode');
  await updateSettingRespectingScope(config, 'mode', next);
  vscode.window.showInformationMessage(`Mode: ${next}`);
  commandDeps.statusProvider.refreshLight();

}

/** adoCode.sendSelectionToChat */
function handleSendSelectionToChat(commandDeps: CommandDeps) {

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
  commandDeps.chatProvider.sendTextToChat("```\n" + selection + "\n```");

}

/** adoCode.sendFileToChat */
async function handleSendFileToChat(commandDeps: CommandDeps, uri: vscode.Uri) {

  if (!uri) {
    vscode.window.showWarningMessage('ADO Code: No file selected.');
    return;
  }
  try {
    const content = new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
    const fileName = uri.path.split('/').pop() || uri.path;
    commandDeps.chatProvider.sendFileToChat(fileName, content);
  } catch (err) {
    vscode.window.showErrorMessage(`ADO Code: Failed to read file: ${err instanceof Error ? err.message : err}`);
  }

}
