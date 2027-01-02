/**
 * The work item tree, the detail panel and state transitions.
 *
 * One entry per command in this domain. The handlers keep the behaviour they had
 * inline in activate(); shared state reaches them through `deps` (see ./deps.ts)
 * instead of a closure over the activation body.
 */
import * as vscode from 'vscode';
import { WorkItemNode } from '../ado/WorkItemsTreeProvider';
import { ActiveOrg, foreignWorkItemMessage, getActiveOrg, getSettings, setActiveOrganization } from '../config/settings';
import { WORK_ITEMS_MODES } from '../shared/workItemsMode';
import { WorkItemDetailPanel } from '../webview/WorkItemDetailPanel';
import type { CommandDeps } from './deps';

export function registerWorkItemCommands(context: vscode.ExtensionContext, commandDeps: CommandDeps): vscode.Disposable[] {
  return [
    vscode.commands.registerCommand('adoCode.workItemsToggleMode', () => handleWorkItemsToggleMode(commandDeps)),
    vscode.commands.registerCommand('adoCode.refreshWorkItems', () => handleRefreshWorkItems(commandDeps)),
    vscode.commands.registerCommand('adoCode.workItemsFilter', () => handleWorkItemsFilter(commandDeps)),
    vscode.commands.registerCommand('adoCode.workItemsSearch', () => handleWorkItemsSearch(commandDeps)),
    vscode.commands.registerCommand('adoCode.workItemsClearFilters', () => handleWorkItemsClearFilters(commandDeps)),
    vscode.commands.registerCommand('adoCode.selectWorkItem', (node: WorkItemNode) => handleSelectWorkItem(commandDeps, node)),
    vscode.commands.registerCommand('adoCode.unselectWorkItem', () => handleUnselectWorkItem(commandDeps)),
    vscode.commands.registerCommand('adoCode.startTask', (node: WorkItemNode) => handleStartTask(commandDeps, node)),
    vscode.commands.registerCommand('adoCode.generateTasks', (node: WorkItemNode) => handleGenerateTasks(commandDeps, node)),
    vscode.commands.registerCommand('adoCode.showWorkItemDrafts', () => commandDeps.chatProvider.revealWorkItemDrafts()),
    vscode.commands.registerCommand('adoCode.reviewTaskDetail', (node: WorkItemNode) => commandDeps.chatProvider.reviewTaskDetail(node.workItemId)),
    vscode.commands.registerCommand('adoCode.requestClarification', (node: WorkItemNode) => handleRequestClarification(commandDeps, node)),
    vscode.commands.registerCommand('adoCode.checkTaskReplies', (node: WorkItemNode) => commandDeps.chatProvider.checkTaskReplies(node.workItemId)),
    vscode.commands.registerCommand('adoCode.showWorkItemDetail', (node: WorkItemNode) => handleShowWorkItemDetail(context, commandDeps, node)),
    vscode.commands.registerCommand('adoCode.changeWorkItemState', (node?: WorkItemNode) => handleChangeWorkItemState(context, commandDeps, node)),
    vscode.commands.registerCommand('adoCode.takeOwnership', (node?: WorkItemNode) => handleTakeOwnership(context, commandDeps, node)),
    vscode.commands.registerCommand('adoCode.reassignWorkItem', (node?: WorkItemNode) => handleReassignWorkItem(context, commandDeps, node)),
  ];
}

/** adoCode.workItemsToggleMode */
async function handleWorkItemsToggleMode(commandDeps: CommandDeps) {

  const current = commandDeps.chatProvider.getWorkItemsMode();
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
    commandDeps.treeProvider.setMode(mode.value);
    await commandDeps.chatProvider.setWorkItemsMode(mode.value);
  }

}

/** adoCode.refreshWorkItems */
function handleRefreshWorkItems(commandDeps: CommandDeps) {

  commandDeps.chatProvider.refreshWorkItems();

}

/** adoCode.workItemsFilter */
async function handleWorkItemsFilter(commandDeps: CommandDeps) {

  // Gather all work items from the provider's internal list via a
  // temporary snapshot. We call refresh with the same data to get
  // a fresh snapshot — the provider stores them internally.
  // Instead, we peek at what's available by reading the unfiltered
  // count from the tree. Since the provider doesn't expose the raw
  // array, we temporarily clear filters to collect unique values.
  const hasFilters = commandDeps.treeProvider.hasActiveFilters();
  if (hasFilters) {
    commandDeps.treeProvider.clearFilters();
  }

  // We need the full item list. Ask chatProvider to re-fetch,
  // which will call treeProvider.refresh() and populate it.
  // Instead, use a simpler approach: capture items via refreshWorkItems
  // and read unique values after it settles. But that's async.
  // Best approach: add a method to get unique values.
  // For now, we'll use a helper that reads from the provider.
  const allItems = commandDeps.treeProvider.getUniqueFilterValues();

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
      picked: commandDeps.treeProvider.getActiveFilters().states.length === 0 ||
              commandDeps.treeProvider.getActiveFilters().states.includes(s),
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
      picked: commandDeps.treeProvider.getActiveFilters().types.length === 0 ||
              commandDeps.treeProvider.getActiveFilters().types.includes(t),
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
  commandDeps.treeProvider.setFilterState(selectedStates);

  // Apply type filter
  const hasAllTypes = pickedTypes.some(p => p.label === '$(check) All Types');
  const selectedTypes = hasAllTypes
    ? []
    : pickedTypes.map(p => p.label).filter(l => l !== '$(check) All Types');
  commandDeps.treeProvider.setFilterType(selectedTypes);

  // Show info
  const total = allItems.length;
  const showing = commandDeps.treeProvider.getVisibleCount();
  if (commandDeps.treeProvider.hasActiveFilters()) {
    vscode.window.showInformationMessage(
      `ADO Code: Showing ${showing} of ${total} work items (filtered)`
    );
  }

}

/** adoCode.workItemsSearch */
async function handleWorkItemsSearch(commandDeps: CommandDeps) {

  const text = await vscode.window.showInputBox({
    prompt: 'Filter work items by title',
    placeHolder: 'Type to search work item titles...',
    value: commandDeps.treeProvider.getActiveFilters().text,
  });
  if (text === undefined) return; // cancelled

  commandDeps.treeProvider.setFilterText(text);

  if (text.length > 0) {
    const allItems = commandDeps.treeProvider.getUniqueFilterValues();
    const total = allItems.length;
    const showing = commandDeps.treeProvider.getVisibleCount();
    vscode.window.showInformationMessage(
      `ADO Code: Showing ${showing} of ${total} work items matching "${text}"`
    );
  }

}

/** adoCode.workItemsClearFilters */
function handleWorkItemsClearFilters(commandDeps: CommandDeps) {

  commandDeps.treeProvider.clearFilters();
  vscode.window.showInformationMessage('ADO Code: all work item filters cleared.');

}

/** adoCode.selectWorkItem */
function handleSelectWorkItem(commandDeps: CommandDeps, node: WorkItemNode) {

  commandDeps.chatProvider.selectWorkItem(node.workItemId);
  // Highlight the selected item in the tree
  commandDeps.treeProvider.setSelected(node.workItemId);
  // Show the title-bar + context-menu "Deselect Work Item" affordances
  // only while a selection exists (keeps the cramped view title bar clean).
  void vscode.commands.executeCommand('setContext', 'adoCode.workItemSelected', true);

}

/** adoCode.unselectWorkItem */
function handleUnselectWorkItem(commandDeps: CommandDeps) {

  commandDeps.chatProvider.clearActiveWorkItem();
  commandDeps.treeProvider.setSelected(undefined);
  void vscode.commands.executeCommand('setContext', 'adoCode.workItemSelected', false);
  vscode.window.showInformationMessage('ADO Code: work item deselected.');

}

/** adoCode.startTask */
function handleStartTask(commandDeps: CommandDeps, node: WorkItemNode) {

  commandDeps.chatProvider.startTask(node.workItemId, node.workItemTitle);

}

/** adoCode.generateTasks */
function handleGenerateTasks(commandDeps: CommandDeps, node: WorkItemNode) {

        // First select the work item so the AI has context, then inject the
        // generate-tasks prompt into the chat.
        commandDeps.chatProvider.selectWorkItem(node.workItemId);
        commandDeps.treeProvider.setSelected(node.workItemId);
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
        commandDeps.chatProvider.injectChatMessage(msg);

}

/** adoCode.requestClarification */
async function handleRequestClarification(commandDeps: CommandDeps, node: WorkItemNode) {

  const question = await vscode.window.showInputBox({
    prompt: `Clarification request for ADO-${node.workItemId}: what detail do you need?`,
    placeHolder: 'e.g. What is the expected behavior when the user cancels?',
    ignoreFocusOut: true,
  });
  if (question) await commandDeps.chatProvider.requestClarification(node.workItemId, question);

}

/**
 * The cross-organization guard for a tree-node command.
 *
 * The node carries the organization its work item was read from. A write for a
 * DIFFERENT organization is refused — naming the work item and both
 * organizations, with an offer to switch back — instead of landing on whatever
 * organization happens to be active. Returns the usable active org, or null.
 */
function usableOrgForNode(context: vscode.ExtensionContext, node: WorkItemNode): ActiveOrg | null {
  const active = getActiveOrg(context, getSettings());
  if (!active.name || !active.project || !active.pat) {
    vscode.window.showWarningMessage(active.error
      ? `ADO Code: ${active.error}`
      : 'ADO Code: configure organization, project and PAT first.');
    return null;
  }
  const refusal = foreignWorkItemMessage(node, active, node.workItemId);
  if (refusal) {
    const back = node.orgName || node.orgId;
    void vscode.window.showWarningMessage(`ADO Code: refused — ${refusal}`, `Switch to ${back}`)
      .then(async (pick) => {
        if (pick === `Switch to ${back}`) await setActiveOrganization(context, node.orgId);
      });
    return null;
  }
  return active;
}

/** adoCode.showWorkItemDetail */
function handleShowWorkItemDetail(context: vscode.ExtensionContext, commandDeps: CommandDeps, node: WorkItemNode) {

  WorkItemDetailPanel.show(context, commandDeps.services.ado, node.workItemId, {
    orgId: node.orgId,
    orgName: node.orgName,
  });

}

/** adoCode.changeWorkItemState */
async function handleChangeWorkItemState(context: vscode.ExtensionContext, commandDeps: CommandDeps, node?: WorkItemNode) {

  if (!node) return;
  const active = usableOrgForNode(context, node);
  if (!active) return;
  try {
    for (;;) {
      const states = await commandDeps.statesCache.getStates(active.project, node.workItemType);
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
        commandDeps.statesCache.refresh(active.project, node.workItemType);
        continue;
      }
      if (pick.label === node.state) {
        vscode.window.showInformationMessage(`ADO Code: #${node.workItemId} is already in '${node.state}'.`);
        return;
      }
      await commandDeps.services.ado.updateWorkItem(active.project, node.workItemId, [
        { op: 'add', path: '/fields/System.State', value: pick.label },
      ]);
      vscode.window.showInformationMessage(`ADO Code: #${node.workItemId} → ${pick.label}`);
      await commandDeps.chatProvider.refreshWorkItems();
      return;
    }
  } catch (err) {
    vscode.window.showErrorMessage(`ADO Code: failed to change state for #${node.workItemId}: ${err instanceof Error ? err.message : err}`);
  }

}

/** adoCode.takeOwnership */
async function handleTakeOwnership(context: vscode.ExtensionContext, commandDeps: CommandDeps, node?: WorkItemNode) {

  if (!node) return;
  const active = usableOrgForNode(context, node);
  if (!active) return;
  try {
    const me = await commandDeps.services.ado.getMe();
    await commandDeps.services.ado.updateWorkItem(active.project, node.workItemId, [
      { op: 'add', path: '/fields/System.AssignedTo', value: me.emailAddress },
    ]);
    vscode.window.showInformationMessage(`ADO Code: #${node.workItemId} assigned to ${me.displayName} (you).`);
    await commandDeps.chatProvider.refreshWorkItems();
  } catch (err) {
    vscode.window.showErrorMessage(`ADO Code: failed to take ownership of #${node.workItemId}: ${err instanceof Error ? err.message : err}`);
  }

}

/** adoCode.reassignWorkItem */
async function handleReassignWorkItem(context: vscode.ExtensionContext, commandDeps: CommandDeps, node?: WorkItemNode) {

  if (!node) return;
  const active = usableOrgForNode(context, node);
  if (!active) return;
  try {
    const members = await commandDeps.services.ado.getProjectTeamMembers(active.project);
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
    await commandDeps.services.ado.updateWorkItem(active.project, node.workItemId, [
      { op: 'add', path: '/fields/System.AssignedTo', value: member.uniqueName },
    ]);
    vscode.window.showInformationMessage(`ADO Code: #${node.workItemId} → ${member.displayName}`);
    await commandDeps.chatProvider.refreshWorkItems();
  } catch (err) {
    vscode.window.showErrorMessage(`ADO Code: failed to reassign #${node.workItemId}: ${err instanceof Error ? err.message : err}`);
  }

}
