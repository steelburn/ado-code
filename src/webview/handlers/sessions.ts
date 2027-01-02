/**
 * Chat session lifecycle: list, switch, create, rename, delete.
 *
 * One entry per `WebviewToExtensionMessage` type in this domain; the provider
 * assembles every module into one total map (see ./types.ts).
 */
import { ConfirmationOption } from '../../llm/confirmation';
import { clearSessionAutoApprovals } from '../../llm/tool-approval-ui';
import { defineHandlers, type HostContext } from './types';

export function sessionHandlers(host: HostContext) {
  return defineHandlers({
    listSessions: async _message => {
      host.sendSessionList();
      const activeId = host.getActiveSessionId();
      if (activeId) {
        await host.loadSession(activeId);
      }
      if (host.activeWorkItem) {
        void host.restoreActiveWorkItemDetail();
      }
      return;
    },
    switchSession: async message => {
      // Switching sessions DETACHES the in-flight turn instead of aborting
      // it: the run keeps streaming into ITS OWN session buffer (the
      // post-gate hides it while that session is off-screen) and persists
      // when it finishes, so switching back shows the live/completed
      // thread. Agent runs are separate and continue unaffected.
      await host.loadSession(message.sessionId);
      // Re-arm the spinner when we switched BACK to a session whose turn
      // is still running in the background — its live stream resumes.
      host.postMessage({ type: 'loading', loading: host.isSessionRunning(message.sessionId) });
    },
    newSession: async _message => {
      // Same rule as switching: an in-flight turn keeps running in the
      // background while the fresh session is displayed.
      await host.createNewSession();
    },
    renameSession: async message => {
      const allSessions = host.getSessions();
      const target = allSessions.find(s => s.id === message.sessionId);
      if (target) {
        target.name = message.name;
        await host.saveSessions(allSessions);
        // Keep the to-do list's stored session name in step with the chat.
        host.services.todos.rename(message.sessionId, message.name);
        host.sendSessionList();
      }
      return;
    },
    deleteSession: async message => {
      // Ask for confirmation before deleting the session
      const delSession = host.getSessions().find(s => s.id === message.sessionId);
      const delConfirmOptions: ConfirmationOption[] = [
        { label: '🗑️ Delete Session', value: 'confirm', isDangerous: true },
        { label: '❌ Cancel', value: 'cancel' },
      ];
      const delDecision = await host.requestConfirmation(
        'Delete Session',
        `Delete "${delSession?.name ?? 'host session'}"? This cannot be undone.`,
        delConfirmOptions,
      );
      if (delDecision !== 'confirm') return;
      // A running turn for the deleted session has nowhere left to
      // persist — stop it so its late chunks can't post into a thread
      // whose session no longer exists.
      if (host.runningTurnSession === message.sessionId) host.stopRunningTurn();
      host.conversationBySession.delete(message.sessionId);
      const updatedSessions = host.getSessions().filter(s => s.id !== message.sessionId);
      await host.saveSessions(updatedSessions);
      // The session is gone — its to-do list AND its archived goals go
      // with it (a plain to-do "Clear" keeps the archive).
      host.services.todos.removeSession(message.sessionId);
      // If we deleted the active session, switch to the last remaining one
      if (host.getActiveSessionId() === message.sessionId) {
        const fallback = updatedSessions[updatedSessions.length - 1];
        if (fallback) {
          await host.loadSession(fallback.id);
        } else {
          await host.setActiveSessionId('');
          host.conversation = [];
          host.syncTodoSession();
          host.postMessage({ type: 'historyRestored', messages: [] });
        }
      }
      host.sendSessionList();
      return;
    },
    clearAllSessions: async _message => {
      // Ask for confirmation before wiping all sessions
      const confirmOptions: ConfirmationOption[] = [
        { label: '🗑️ Delete All Sessions', value: 'confirm', isDangerous: true },
        { label: '❌ Cancel', value: 'cancel' },
      ];
      const decision = await host.requestConfirmation(
        'Delete All Sessions',
        'This will permanently delete all chat sessions. This cannot be undone.',
        confirmOptions,
      );
      if (decision !== 'confirm') return;
      // Abort any in-flight LLM stream and clear pending approvals
      host.llmAbort?.abort();
      host.consentBroker.rejectAll();
      host.confirmBroker.rejectAll();
      clearSessionAutoApprovals();
      // Wipe all sessions
      await host.saveSessions([]);
      await host.setActiveSessionId('');
      host.conversation = [];
      host.conversationBySession.clear();
      // …and every to-do list, which belongs to a session.
      host.services.todos.removeAll();
      host.syncTodoSession();
      host.postMessage({ type: 'historyRestored', messages: [] });
      host.postMessage({ type: 'loading', loading: false });
      host.sendSessionList();
      host.markDirty();
      return;
    },
  });
}
