/**
 * Agent runs, their progress panels and the MCP server surface.
 *
 * One entry per command in this domain. The handlers keep the behaviour they had
 * inline in activate(); shared state reaches them through `deps` (see ./deps.ts)
 * instead of a closure over the activation body.
 */
import * as vscode from 'vscode';
import { WorkItemNode } from '../ado/WorkItemsTreeProvider';
import { resolveMcpTransport } from '../services/mcp/types';
import { runAdoRef } from '../shared/delegationPlan';
import { AgentDetailPanel } from '../webview/AgentDetailPanel';
import { agentDisplayName, AgentProgressPanel } from '../webview/AgentProgressPanel';
import { AgentSummaryPanel } from '../webview/AgentSummaryPanel';
import type { CommandDeps } from './deps';
import type { AgentCommandArg, CommandTreeItem, AgentMeta } from './treeItem';

export function registerAgentCommands(context: vscode.ExtensionContext, commandDeps: CommandDeps): vscode.Disposable[] {
  return [
    vscode.commands.registerCommand('adoCode.delegateToAgent', (node?: WorkItemNode) => handleDelegateToAgent(commandDeps, node)),
    vscode.commands.registerCommand('adoCode.startTaskWithAgent', (node?: WorkItemNode) => handleStartTaskWithAgent(commandDeps, node)),
    vscode.commands.registerCommand('adoCode.openAgentInTerminal', (item: CommandTreeItem<AgentMeta>) => handleOpenAgentInTerminal(item)),
    vscode.commands.registerCommand('adoCode.copyAgentName', (item: CommandTreeItem<AgentMeta>) => handleCopyAgentName(item)),
    vscode.commands.registerCommand('adoCode.agentViewDetail', (item: CommandTreeItem<AgentMeta>) => handleAgentViewDetail(commandDeps, item)),
    vscode.commands.registerCommand('adoCode.runViewSummary', (item: CommandTreeItem<AgentMeta>) => handleRunViewSummary(item)),
    vscode.commands.registerCommand('adoCode.runCopyId', (item: CommandTreeItem<AgentMeta>) => handleRunCopyId(item)),
    vscode.commands.registerCommand('adoCode.showAgentOutput', (item: AgentCommandArg) => handleShowAgentOutput(context, commandDeps, item)),
    vscode.commands.registerCommand('adoCode.openAgentProgress', (item?: AgentCommandArg) => handleOpenAgentProgress(context, commandDeps, item)),
    vscode.commands.registerCommand('adoCode.mcpDisconnect', (item: CommandTreeItem<AgentMeta>) => handleMcpDisconnect(commandDeps, item)),
    vscode.commands.registerCommand('adoCode.mcpReconnect', (item: CommandTreeItem<AgentMeta>) => handleMcpReconnect(commandDeps, item)),
    vscode.commands.registerCommand('adoCode.mcpSignOut', (item: CommandTreeItem<AgentMeta>) => handleMcpSignOut(commandDeps, item)),
    vscode.commands.registerCommand('adoCode.mcpViewDetails', (item: CommandTreeItem<AgentMeta>) => handleMcpViewDetails(commandDeps, item)),
  ];
}

/** adoCode.delegateToAgent */
async function handleDelegateToAgent(commandDeps: CommandDeps, node?: WorkItemNode) {

  // AD-05: from a work-item node the historic flow is unchanged; invoked
  // from the Command Palette (no node) it starts a prompt-only delegation.
  if (node) {
    await commandDeps.chatProvider.startTaskWithAgent(node.workItemId, undefined);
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
  commandDeps.chatProvider.focus();
  try {
    await commandDeps.chatProvider.delegateToAgent(prompt.trim());
  } catch (err) {
    vscode.window.showErrorMessage(`ADO Code: delegation failed — ${err instanceof Error ? err.message : err}`);
  }

}

/** adoCode.startTaskWithAgent */
async function handleStartTaskWithAgent(commandDeps: CommandDeps, node?: WorkItemNode) {

  if (!node) return;
  // QuickPick of installed agents, then hand off
  const installed = await commandDeps.services.agents.getInstalled();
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
  await commandDeps.chatProvider.startTaskWithAgent(node.workItemId, agentName);

}

/** adoCode.openAgentInTerminal */
function handleOpenAgentInTerminal(item: CommandTreeItem<AgentMeta>) {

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

}

/** adoCode.copyAgentName */
function handleCopyAgentName(item: CommandTreeItem<AgentMeta>) {

  const meta = item?.meta;
  if (!meta?.name) return;
  vscode.env.clipboard.writeText(meta.name);
  vscode.window.showInformationMessage(`ADO Code: copied "${meta.name}" to clipboard.`);

}

/** adoCode.agentViewDetail */
function handleAgentViewDetail(commandDeps: CommandDeps, item: CommandTreeItem<AgentMeta>) {

  const meta = item?.meta;
  if (!meta?.name) return;
  const agentName = meta.name as import('../agents/types').AgentName;
  commandDeps.services.agents.detect().then(capabilities => {
    const capability = capabilities.find(c => c.name === agentName);
    if (capability) {
      AgentDetailPanel.show(agentName, capability);
    } else {
      vscode.window.showWarningMessage(`ADO Code: agent "${agentName}" not found.`);
    }
  });

}

/** adoCode.runViewSummary */
function handleRunViewSummary(item: CommandTreeItem<AgentMeta>) {

  const meta = item?.meta;
  if (!meta) return;
  const summary = meta.summary;
  if (summary) {
    vscode.window.showInformationMessage(`Summary: ${summary}`);
  } else {
    vscode.window.showInformationMessage('No summary available');
  }

}

/** adoCode.runCopyId */
function handleRunCopyId(item: CommandTreeItem<AgentMeta>) {

  const meta = item?.meta;
  if (!meta?.runId) return;
  vscode.env.clipboard.writeText(meta.runId);
  vscode.window.showInformationMessage(`ADO Code: copied run ID "${meta.runId}" to clipboard.`);

}

/** adoCode.showAgentOutput */
function handleShowAgentOutput(context: vscode.ExtensionContext, commandDeps: CommandDeps, item: AgentCommandArg) {

  const runId = typeof item === 'string' ? item : item?.meta?.runId ?? item?.runId;
  const run = commandDeps.agentRunner.listRuns().find(r => r.id === runId);
  if (!run) {
    vscode.window.showInformationMessage('ADO Code: agent run not found.');
    return;
  }
  if (!run.summary) {
    vscode.window.showInformationMessage('ADO Code: no summary captured for this run.');
    return;
  }
  AgentSummaryPanel.show(context, run, run.summary);

}

/** adoCode.openAgentProgress */
async function handleOpenAgentProgress(context: vscode.ExtensionContext, commandDeps: CommandDeps, item?: AgentCommandArg) {

  let runId = typeof item === 'string' ? item : item?.meta?.runId ?? item?.runId;
  if (!runId) {
    const runs = commandDeps.agentRunner.listRuns().sort((a, b) => {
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
  const run = commandDeps.agentRunner.listRuns().find(r => r.id === runId);
  if (!run) {
    vscode.window.showInformationMessage('ADO Code: agent run not found.');
    return;
  }
  AgentProgressPanel.show(context, run, commandDeps.agentRunner.getRunOutput(run.id));

}

/** adoCode.mcpDisconnect */
async function handleMcpDisconnect(commandDeps: CommandDeps, item: CommandTreeItem<AgentMeta>) {

  const meta = item?.meta;
  if (!meta?.name) return;
  const disconnected = await commandDeps.services.mcp.disconnectServer(meta.name);
  if (disconnected) {
    vscode.window.showInformationMessage(`ADO Code: disconnected from MCP server "${meta.name}".`);
  } else {
    vscode.window.showWarningMessage(`ADO Code: MCP server "${meta.name}" not found.`);
  }
  commandDeps.statusProvider.refreshLight();

}

/** adoCode.mcpReconnect */
async function handleMcpReconnect(commandDeps: CommandDeps, item: CommandTreeItem<AgentMeta>) {

  const meta = item?.meta;
  if (!meta?.name) return;
  vscode.window.showInformationMessage(`ADO Code: reconnecting to MCP server "${meta.name}"...`);
  const success = await commandDeps.services.mcp.reconnectServer(meta.name);
  if (success) {
    vscode.window.showInformationMessage(`ADO Code: reconnected to MCP server "${meta.name}".`);
  } else {
    vscode.window.showErrorMessage(`ADO Code: failed to reconnect to MCP server "${meta.name}".`);
  }
  commandDeps.statusProvider.refreshLight();

}

/** adoCode.mcpSignOut */
async function handleMcpSignOut(commandDeps: CommandDeps, item: CommandTreeItem<AgentMeta>) {

  const meta = item?.meta;
  if (!meta?.name) return;
  await commandDeps.services.mcp.signOut(meta.name);
  vscode.window.showInformationMessage(
    `ADO Code: signed out of MCP server "${meta.name}". The next connect asks for sign-in again.`,
  );

}

/** adoCode.mcpViewDetails */
async function handleMcpViewDetails(commandDeps: CommandDeps, item: CommandTreeItem<AgentMeta>) {

  const meta = item?.meta;
  if (!meta?.name) return;
  const config = commandDeps.services.mcp.getServerConfig(meta.name);
  if (!config) {
    vscode.window.showWarningMessage(`ADO Code: no configuration found for MCP server "${meta.name}".`);
    return;
  }
  const transport = resolveMcpTransport(config);
  const signedIn = transport === 'stdio' ? false : await commandDeps.services.mcp.isSignedIn(config.name);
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

}
