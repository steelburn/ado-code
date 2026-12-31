/**
 * The message-handler contract.
 *
 * `HandlerMap` is TOTAL over `WebviewToExtensionMessage`: one handler per wire
 * type. The map is assembled once in ChatViewProvider from the domain modules
 * in this folder, so a message type added to messages.ts without a handler is a
 * compile error at that assembly — not a silent no-op at runtime.
 */
import type { WebviewToExtensionMessage } from '../../shared/messages';
import type { ChatViewProvider } from '../ChatViewProvider';

export type WebviewMessage = WebviewToExtensionMessage;
export type WebviewMessageType = WebviewMessage['type'];

/** The handler for one wire type, its parameter narrowed to that union member. */
export type HandlerFor<K extends WebviewMessageType> =
  (message: Extract<WebviewMessage, { type: K }>) => Promise<void> | void;

/**
 * Union members the chat webview never receives, and which therefore have no
 * handler here: the draft queue page owns its two messages, and the other four
 * are driven by commands (`provider.selectWorkItem(...)`) rather than by a
 * webview. Listing them is the explicit opt-out from the exhaustive map —
 * adding a message type still fails the build unless it is handled or added
 * here on purpose.
 */
export const NON_CHAT_MESSAGES = [
  'selectWorkItem',
  'startTask',
  'updateWorkItem',
  'addComment',
  'draftQueueGet',
  'draftQueueSelection',
] as const satisfies readonly WebviewMessageType[];

/** The wire types that reach the chat webview. */
export type ChatMessageType = Exclude<WebviewMessageType, (typeof NON_CHAT_MESSAGES)[number]>;

export type HandlerMap = { [K in ChatMessageType]: HandlerFor<K> };

/**
 * Identity helper whose constraint gives a module's object literal its
 * contextual types: `message` is narrowed per entry without a single annotation
 * on the call site, and the return type stays the precise literal type so the
 * provider's assembly can be checked for completeness.
 */
export function defineHandlers<T extends Partial<HandlerMap>>(handlers: T): T {
  return handlers;
}

/**
 * Route one message to its handler. The lookup is safe because the map is
 * total; the casts only re-attach the discriminant the index signature lost.
 */
export function dispatchMessage(map: HandlerMap, message: WebviewMessage): Promise<void> | void {
  const handler = map[message.type as ChatMessageType] as HandlerFor<typeof message.type> | undefined;
  if (!handler) return;  // a message that belongs to another surface
  return handler(message as Extract<WebviewMessage, { type: typeof message.type }>);
}

/**
 * The provider members the handlers may touch — the whole contract and nothing
 * implicit. Handlers receive a `HostContext`, never the provider itself, so a
 * test can drive them with a stub instead of a webview.
 */
export const HOST_MEMBERS = [
  '_allSettings',
  '_context',
  '_editorPanel',
  '_sanitizedConfig',
  '_view',
  'activeWorkItem',
  'agentRunner',
  'allowEmptyPersist',
  'applyConfigUpdate',
  'applyConsentScope',
  'broadcastResolved',
  'buildEditorContext',
  'checkProjectBinding',
  'checkTaskReplies',
  'confirmBroker',
  'confirmYoloMode',
  'consentBroker',
  'conversation',
  'conversationBySession',
  'createNewSession',
  'delegateToAgent',
  'executor',
  'fetchModels',
  'fetchProjects',
  'fetchOrgProjects',
  'getActiveSessionId',
  'getSessions',
  'handleAgentMessage',
  'handleEnterPortal',
  'handleUserMessage',
  'interruptRunningTool',
  'isSessionRunning',
  'llmAbort',
  'loadSession',
  'markDirty',
  'moveChatToSidebar',
  'offerReloadForStaleSettings',
  'onItemsFetched',
  'openChatInEditor',
  'pendingSteer',
  'persistConversation',
  'pickFilesForChat',
  'pickMode',
  'postConfig',
  'postMessage',
  'recordTurnTrace',
  'refreshWorkItems',
  'requestClarification',
  'requestConfirmation',
  'resetConversationCaches',
  'resolveChoiceCard',
  'restoreActiveWorkItemDetail',
  'reviewTaskDetail',
  'runningTurnSession',
  'saveSessions',
  'sendSessionList',
  'services',
  'setActiveSessionId',
  'setWizardFocus',
  'stopRunningTurn',
  'syncTodoSession',
  'toolInterrupt',
  'touchIdle',
  'updatePromptPause',
  'reportWebviewPerf',
  'validateAdo',
  'wizardOpen',
  'workItemDrafts',
] as const;

export type HostContext = Pick<ChatViewProvider, (typeof HOST_MEMBERS)[number]>;
