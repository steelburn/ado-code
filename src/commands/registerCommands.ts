import type * as vscode from 'vscode';
import type { CommandDeps } from './deps';
import { registerWorkItemCommands } from './registerWorkItemCommands';
import { registerAgentCommands } from './registerAgentCommands';
import { registerWorktreeCommands } from './registerWorktreeCommands';
import { registerMemoryCommands } from './registerMemoryCommands';
import { registerTodoCommands } from './registerTodoCommands';
import { registerConfigCommands } from './registerConfigCommands';

/**
 * Register every command that lives in `src/commands/`, in one call.
 *
 * The eight domain modules are the taxonomy the command palette already shows:
 * work items, agents, worktrees, memory, to-dos and configuration, plus the
 * remote-oversight and enter.ne1.dev portal commands. Those last two own their
 * own registration (RemoteControl and registerEnterPortalCommands) and are
 * still wired from activate(), where the objects they belong to are built.
 */
export function registerCommands(context: vscode.ExtensionContext, deps: CommandDeps): vscode.Disposable[] {
  return [
    ...registerWorkItemCommands(context, deps),
    ...registerAgentCommands(context, deps),
    ...registerWorktreeCommands(context, deps),
    ...registerMemoryCommands(context, deps),
    ...registerTodoCommands(context, deps),
    ...registerConfigCommands(context, deps),
  ];
}
