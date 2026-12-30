/**
 * The one place the chat message-handler map is assembled.
 *
 * Kept out of ChatViewProvider so a test can build the map with a stub host and
 * assert it covers the wire union — the provider itself needs a VS Code
 * extension context and a webview to exist.
 */
import { agentHandlers } from './agents';
import { chatHandlers } from './chat';
import { configHandlers } from './config';
import { draftHandlers } from './drafts';
import { projectHandlers } from './project';
import { sessionHandlers } from './sessions';
import { skillHandlers } from './skills';
import type { HandlerMap, HostContext } from './types';
import { workItemsHandlers } from './workItems';

/** One handler per `WebviewToExtensionMessage` type, total over the union. */
export function createHandlerMap(host: HostContext): HandlerMap {
  return {
    ...chatHandlers(host),
    ...configHandlers(host),
    ...workItemsHandlers(host),
    ...agentHandlers(host),
    ...draftHandlers(host),
    ...sessionHandlers(host),
    ...skillHandlers(host),
    ...projectHandlers(host),
  };
}
