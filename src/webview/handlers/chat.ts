/**
 * Conversation turns: sending, steering, stopping, consent cards, and the editor surfaces.
 *
 * One entry per `WebviewToExtensionMessage` type in this domain; the provider
 * assembles every module into one total map (see ./types.ts).
 */
import * as vscode from 'vscode';
import { clearSessionAutoApprovals } from '../../llm/tool-approval-ui';
import { foreignRunningTurn } from '../../shared/sessionRun';
import { logger } from '../../services/logger';
import { defineHandlers, type HostContext } from './types';

export function chatHandlers(host: HostContext) {
  return defineHandlers({
    userMessage: async message => {
      host.touchIdle();
      await host.handleUserMessage(message.content, message.images);
    },
    steerMessage: async message => {
      // Steer mode: the user typed while a turn was running. Do NOT start
      // a new turn (that would abort the in-flight run); buffer the text so
      // the active agentic loop injects it on its NEXT iteration.
      // Steer text is only ever meant for the run on screen — a run in
      // another session must never receive it.
      if (foreignRunningTurn(host.runningTurnSession, host.getActiveSessionId())) {
        return;
      }
      host.touchIdle();
      host.pendingSteer.push(message.content);
      // Interrupt-on-message: cancel any tool currently in flight so the
      // steer is injected promptly (next iteration) rather than after a
      // long-running command finishes. The turn itself is NOT aborted.
      host.interruptRunningTool();
      host.postMessage({ type: 'steeringQueued', content: message.content });
    },
    sendMessage: async message => {
      // Choice-card answers (AI asked a question, user picked an option)
      // arrive here — same turn path as a typed message. Without host
      // case the message was silently dropped and the chat went stale
      // (spinner on, no LLM turn ever started).
      host.touchIdle();
      if (typeof message.choiceRequestId === 'string' && message.choiceRequestId) {
        // The desktop answered a mirrored card: close it on the phone
        // too, or the console keeps offering an answer already given.
        host.resolveChoiceCard(message.choiceRequestId, message.content, 'host');
      }
      await host.handleUserMessage(message.content);
    },
    clearConversation: async _message => {
      // Full reset: abort any in-flight LLM stream and clear the loading
      // state too — a stuck spinner must not leave the input bar dead
      // after clearing. Any pending consent prompt is denied as well.
      host.llmAbort?.abort();
      // Interrupt-on-message: a new turn supersedes any tool still in flight from
      // the previous one — cancel it so a blocking command does not linger.
      host.toolInterrupt?.abort();
      host.consentBroker.rejectAll();
      host.confirmBroker.rejectAll();
      // "Allow for Session" approvals are scoped to host chat — a
      // cleared chat must not keep auto-approving tools.
      clearSessionAutoApprovals();
      host.conversation = [];
      const clearedSessionId = host.getActiveSessionId();
      if (clearedSessionId) host.conversationBySession.set(clearedSessionId, host.conversation);
      host.resetConversationCaches();
      // An explicit clear is the ONE write allowed to empty a transcript.
      host.allowEmptyPersist = true;
      try {
        await host.persistConversation();
      } finally {
        host.allowEmptyPersist = false;
      }
      host.postMessage({ type: 'historyRestored', messages: [] });
      host.postMessage({ type: 'loading', loading: false });
      host.markDirty();
      return;
    },
    stopGeneration: async _message => {
      // Abort any in-flight LLM stream and deny pending consent prompts
      // so the agentic loop can finish instead of blocking on a missed
      // prompt. The loading spinner is cleared immediately.
      host.llmAbort?.abort();
      host.consentBroker.rejectAll();
      host.confirmBroker.rejectAll();
      host.postMessage({ type: 'loading', loading: false });
      logger.info('Chat: generation stopped by user');
    },
    recordTurnTrace: async message => {
      // The turn finished; the webview hands back the Thinking/Tools
      // record it rendered (only the webview knows the chronological
      // interleaving). Capped on entry so a verbose turn can never bloat
      // workspaceState.
      await host.recordTurnTrace(message.entries, message.content);
    },
    reviewTaskDetail: async message => {
      await host.reviewTaskDetail(message.workItemId);
    },
    requestClarification: async message => {
      try {
        await host.requestClarification(message.workItemId, message.question, message.mentionCreator);
      } catch (err) {
        host.postMessage({ type: 'error', message: `Failed to post clarification: ${err instanceof Error ? err.message : err}` });
      }
    },
    checkTaskReplies: async message => {
      try {
        await host.checkTaskReplies(message.workItemId);
      } catch (err) {
        host.postMessage({ type: 'error', message: `Failed to check replies: ${err instanceof Error ? err.message : err}` });
      }
    },
    getEditorContext: async _message => {
      host.postMessage({ type: 'editorContext', text: host.buildEditorContext() ?? '' });
    },
    pickFiles: async _message => {
      await host.pickFilesForChat();
    },
    searchFiles: async message => {
      const query = message.query.toLowerCase();
      const workspaceFolders = vscode.workspace.workspaceFolders;
      if (!workspaceFolders) {
        host.postMessage({ type: 'fileSearchResults', results: [] });
        return;
      }
      const files = await vscode.workspace.findFiles('**/*', '**/node_modules/**', 200);
      const results = files
        .map(uri => {
          const relativePath = vscode.workspace.asRelativePath(uri, false);
          const name = relativePath.split('/').pop() || '';
          return { path: relativePath, name };
        })
        .filter(f => f.name.toLowerCase().includes(query) || f.path.toLowerCase().includes(query))
        .slice(0, 10);
      host.postMessage({ type: 'fileSearchResults', results });
      return;
    },
    consentResponse: async message => {
      host.applyConsentScope(message.approved ? message.scope : undefined);
      host.consentBroker.resolve(message.requestId, message.approved);
      host.broadcastResolved(message.requestId, message.approved ? 'approved' : 'denied', 'host');
      return;
    },
    confirmationResponse: async message => {
      host.confirmBroker.resolve(message.requestId, message.value);
      host.broadcastResolved(message.requestId, 'approved', 'host');
      return;
    },
    moveChatToEditor: async _message => {
      await host.openChatInEditor();
    },
    moveChatToSidebar: async _message => {
      host.moveChatToSidebar();
    },
  });
}
