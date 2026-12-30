/**
 * The work item draft queue (staged accept/reject/undo).
 *
 * One entry per `WebviewToExtensionMessage` type in this domain; the provider
 * assembles every module into one total map (see ./types.ts).
 */
import { defineHandlers, type HostContext } from './types';

export function draftHandlers(host: HostContext) {
  return defineHandlers({
    draftQueueUpdate: async message => {
      host.workItemDrafts.update(message.id, message.patch);
    },
    draftQueueAction: async message => {
      // accept/reject only STAGE a decision (see WorkItemDraftQueue), so
      // both are reversible through 'undo' until 'finalize' commits them.
      if (message.action === 'accept' || message.action === 'retry') {
        host.workItemDrafts.accept(message.ids);
      } else if (message.action === 'reject') {
        host.workItemDrafts.reject(message.ids);
      } else if (message.action === 'undo') {
        host.workItemDrafts.undo(message.ids);
      } else if (message.action === 'finalize') {
        host.workItemDrafts.finalize();
      } else {
        host.workItemDrafts.clearCreated();
      }
    },
  });
}
