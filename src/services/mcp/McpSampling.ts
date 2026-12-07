import type { LlmMessage } from '../../llm/types';

/**
 * MCP `sampling/createMessage` payload → LlmMessages.
 *
 * Kept free of `vscode` and network imports so it can be unit-tested directly.
 * Non-text content blocks (images, audio, resources) are dropped: the sampling
 * handlers here only forward textual prompts.
 */

function textOf(content: any): string {
  if (typeof content === 'string') return content;
  // A single content block is legal in place of an array.
  if (content && !Array.isArray(content) && typeof content === 'object') {
    return content.type === 'text' && typeof content.text === 'string' ? content.text : '';
  }
  if (!Array.isArray(content)) return '';
  return content
    .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text as string)
    .join('\n');
}

export function toLlmMessages(params: any): LlmMessage[] {
  const messages: LlmMessage[] = [];
  if (typeof params?.systemPrompt === 'string' && params.systemPrompt.trim()) {
    messages.push({ role: 'system', content: params.systemPrompt });
  }
  for (const message of Array.isArray(params?.messages) ? params.messages : []) {
    const role = message?.role === 'assistant' ? 'assistant' : 'user';
    const text = textOf(message?.content);
    if (text) messages.push({ role, content: text });
  }
  return messages;
}
