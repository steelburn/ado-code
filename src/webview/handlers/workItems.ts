/**
 * The ADO work item tree.
 *
 * One entry per `WebviewToExtensionMessage` type in this domain; the provider
 * assembles every module into one total map (see ./types.ts).
 */
import { defineHandlers, type HostContext } from './types';

export function workItemsHandlers(host: HostContext) {
  return defineHandlers({
    fetchWorkItems: async _message => {
      await host.refreshWorkItems();
    },
  });
}
