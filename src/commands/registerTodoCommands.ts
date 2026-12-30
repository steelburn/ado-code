/**
 * The to-do list and its goal / archive controls.
 *
 * One entry per command in this domain. The handlers keep the behaviour they had
 * inline in activate(); shared state reaches them through `deps` (see ./deps.ts)
 * instead of a closure over the activation body.
 */
import * as vscode from 'vscode';
import { TodoItemNode, TodoSessionNode } from '../webview/TodoTreeProvider';
import type { CommandDeps } from './deps';

export function registerTodoCommands(context: vscode.ExtensionContext, commandDeps: CommandDeps): vscode.Disposable[] {
  void context;
  return [
    vscode.commands.registerCommand('adoCode.todos.refresh', () => commandDeps.todoProvider.refresh()),
    vscode.commands.registerCommand('adoCode.todos.showArchive', () => handleTodosShowArchive(commandDeps)),
    vscode.commands.registerCommand('adoCode.todos.hideArchive', () => handleTodosHideArchive(commandDeps)),
    vscode.commands.registerCommand('adoCode.todos.addItem', (node?: TodoSessionNode) => handleTodosAddItem(commandDeps, node)),
    vscode.commands.registerCommand('adoCode.todos.removeItem', (node: TodoItemNode) => handleTodosRemoveItem(commandDeps, node)),
    vscode.commands.registerCommand('adoCode.todos.markPending', (node: TodoItemNode) => handleTodosMarkPending(commandDeps, node)),
    vscode.commands.registerCommand('adoCode.todos.markCompleted', (node: TodoItemNode) => handleTodosMarkCompleted(commandDeps, node)),
    vscode.commands.registerCommand('adoCode.todos.setGoal', (node?: TodoSessionNode) => handleTodosSetGoal(commandDeps, node)),
    vscode.commands.registerCommand('adoCode.todos.clearGoal', (node?: TodoSessionNode) => handleTodosClearGoal(commandDeps, node)),
    vscode.commands.registerCommand('adoCode.todos.clear', (node?: TodoSessionNode) => handleTodosClear(commandDeps, node)),
  ];
}

/** adoCode.todos.showArchive */
function handleTodosShowArchive(commandDeps: CommandDeps) {

  commandDeps.todoProvider.setArchiveView(true);
  void vscode.commands.executeCommand('setContext', 'adoCode.todos.archiveMode', true);

}

/** adoCode.todos.hideArchive */
function handleTodosHideArchive(commandDeps: CommandDeps) {

  commandDeps.todoProvider.setArchiveView(false);
  void vscode.commands.executeCommand('setContext', 'adoCode.todos.archiveMode', false);

}

/** adoCode.todos.addItem */
async function handleTodosAddItem(commandDeps: CommandDeps, node?: TodoSessionNode) {

  const sessionId = node?.sessionId ?? commandDeps.services.todos.getActiveSessionId();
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
  commandDeps.services.todos.addItem(sessionId, content, node?.summary.sessionName);

}

/** adoCode.todos.removeItem */
function handleTodosRemoveItem(commandDeps: CommandDeps, node: TodoItemNode) {

  if (!(node instanceof TodoItemNode)) return;
  commandDeps.todoProvider.removeItem(node);

}

/** adoCode.todos.markPending */
function handleTodosMarkPending(commandDeps: CommandDeps, node: TodoItemNode) {

  if (!(node instanceof TodoItemNode)) return;
  commandDeps.todoProvider.setStatus(node, 'pending');

}

/** adoCode.todos.markCompleted */
function handleTodosMarkCompleted(commandDeps: CommandDeps, node: TodoItemNode) {

  if (!(node instanceof TodoItemNode)) return;
  commandDeps.todoProvider.setStatus(node, 'completed');

}

/** adoCode.todos.setGoal */
async function handleTodosSetGoal(commandDeps: CommandDeps, node?: TodoSessionNode) {

  const sessionId = node?.sessionId ?? commandDeps.services.todos.getActiveSessionId();
  if (!sessionId) {
    vscode.window.showInformationMessage('ADO Code: open a chat session first — goals are per session.');
    return;
  }
  const current = commandDeps.services.todos.summary(sessionId)?.goal?.text ?? '';
  const edited = await vscode.window.showInputBox({
    prompt: 'Goal for this chat session',
    value: current,
    placeHolder: 'e.g. Ship the session to-do list feature',
    ignoreFocusOut: true,
  });
  if (edited === undefined) return; // cancelled
  const sessionName = node?.summary.sessionName;
  if (!edited.trim()) {
    commandDeps.services.todos.clearGoal(sessionId);
    vscode.window.showInformationMessage('ADO Code: session goal cleared.');
    return;
  }
  commandDeps.services.todos.setGoal(sessionId, edited, 'user', sessionName);
  vscode.window.showInformationMessage(`ADO Code: goal set — ${edited.trim()}`);

}

/** adoCode.todos.clearGoal */
function handleTodosClearGoal(commandDeps: CommandDeps, node?: TodoSessionNode) {

  const sessionId = node?.sessionId ?? commandDeps.services.todos.getActiveSessionId();
  if (!sessionId) return;
  if (!commandDeps.services.todos.summary(sessionId)?.goal) {
    vscode.window.showInformationMessage('ADO Code: this session has no goal.');
    return;
  }
  commandDeps.services.todos.clearGoal(sessionId);
  vscode.window.showInformationMessage('ADO Code: session goal cleared.');

}

/** adoCode.todos.clear */
async function handleTodosClear(commandDeps: CommandDeps, node?: TodoSessionNode) {

  const sessionId = node?.sessionId ?? commandDeps.services.todos.getActiveSessionId();
  if (!sessionId) {
    vscode.window.showInformationMessage('ADO Code: nothing to clear for this session.');
    return;
  }
  const summary = commandDeps.services.todos.summary(sessionId);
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
  commandDeps.services.todos.remove(sessionId);

}
