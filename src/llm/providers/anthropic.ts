import { LlmMessage, LlmStreamChunk, LlmConfig, LlmProvider, LlmTool, ToolCall } from '../types';
import type { ContentBlockParam } from '../types';
import { toModelInfo, ModelInfo } from '../modelCapabilities';
import { ADO_CODE_USER_AGENT } from '../../shared/version';
import { llmFetch } from './net';
import { llmApiError } from './apiError';
import { joinBaseUrl, withoutApiVersion } from './baseUrl';

/**
 * Single door for every request this provider makes.
 *
 * Bare `fetch` gave users a literal "fetch failed" with no detail (undici keeps
 * the reason on `error.cause`), no retry and no bounded wait. `llmFetch` fixes
 * all three: headers timeout, transient retry with backoff, described errors.
 */
function providerFetch(url: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  return llmFetch(String(url), { ...init, label: 'Anthropic' });
}

/**
 * Single door for the Anthropic endpoints.
 *
 * Every Anthropic path hangs off `/v1` and the base URL is documented both
 * ways (`https://api.anthropic.com` and `.../v1`), so the version segment is
 * stripped here and re-appended by the caller. `withoutApiVersion` goes through
 * `normalizeBaseUrl`, which also trims whitespace and trailing slashes — the
 * inline `.replace(/\/+$/, '')` this replaced did neither, so a pasted
 * `' https://api.anthropic.com/v1/ '` reached the wire with a space or a doubled
 * slash and came back as a 404 that read like a bad key.
 */
function anthropicUrl(config: LlmConfig, path: string): string {
  return joinBaseUrl(withoutApiVersion(config.apiUrl), path);
}

/** Anthropic request headers — identifies ADO Code in every API request. */
function anthropicHeaders(config: LlmConfig): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    'x-api-key': config.apiKey,
    'anthropic-version': '2023-06-01',
    'User-Agent': ADO_CODE_USER_AGENT,
  };
}

/**
 * Translate generic messages → Anthropic native shapes:
 * - role:'tool' + toolCallId → a `user` message with a tool_result block
 * - role:'assistant' + toolCalls → text + tool_use blocks
 * - Merges consecutive same-role turns (Anthropic 400s on consecutive same-role messages)
 * - Drops a leading assistant-only turn if present (Anthropic requires the first message to be `user`)
 */
export function formatAnthropicMessages(messages: LlmMessage[]): Array<{ role: 'user' | 'assistant'; content: any }> {
  const nonSystemMessages = messages.filter(m => m.role !== 'system');
  const anthropicMessages: Array<{ role: 'user' | 'assistant'; content: any }> = [];
  for (const m of nonSystemMessages) {
    if (m.role === 'tool' && m.toolCallId) {
      const block = { type: 'tool_result', tool_use_id: m.toolCallId, content: m.content };
      const last = anthropicMessages[anthropicMessages.length - 1];
      if (last && last.role === 'user') {
        const existing = typeof last.content === 'string'
          ? [{ type: 'text' as const, text: last.content }]
          : (Array.isArray(last.content) ? last.content : [last.content]);
        last.content = existing.concat([block]);
      } else {
        anthropicMessages.push({ role: 'user', content: [block] });
      }
      continue;
    }
    const role = m.role as 'user' | 'assistant';
    if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
      const content: any[] = typeof m.content === 'string' && m.content
        ? [{ type: 'text', text: m.content }]
        : (Array.isArray(m.content) ? [...m.content] : []);
      for (const tc of m.toolCalls) {
        let input: any = {};
        if (typeof tc.arguments === 'string' && tc.arguments.trim() !== '') {
          try { input = JSON.parse(tc.arguments); } catch { input = {}; }
        }
        content.push({ type: 'tool_use', id: tc.id, name: tc.name, input });
      }
      anthropicMessages.push({ role, content });
      continue;
    }
    const last = anthropicMessages[anthropicMessages.length - 1];
    if (last && last.role === role) {
      if (typeof last.content === 'string' && typeof m.content === 'string') {
        last.content += '\n\n' + m.content;
      } else {
        const lastBlocks = typeof last.content === 'string'
          ? [{ type: 'text' as const, text: last.content }]
          : (Array.isArray(last.content) ? last.content : [last.content]);
        const newBlocks = typeof m.content === 'string'
          ? [{ type: 'text' as const, text: m.content }]
          : (Array.isArray(m.content) ? m.content : [m.content]);
        last.content = [...lastBlocks, ...newBlocks];
      }
    } else {
      anthropicMessages.push({ role, content: m.content });
    }
  }

  while (anthropicMessages.length > 0 && anthropicMessages[0].role === 'assistant') {
    anthropicMessages.shift();
  }

  return anthropicMessages;
}

/**
 * System prompt as a cacheable content block.
 *
 * The system prompt is byte-identical from one iteration of the tool loop to
 * the next as long as nothing per-turn changed — the to-do list, memory and
 * the repository-understanding block are the volatile parts — so the
 * `cache_control` breakpoint lets Anthropic reuse the cached tools + prompt
 * prefix instead of re-billing it on every round-trip; a turn that rewrites
 * one of those sections misses the cache once and repopulates it. Prompts
 * below the model's minimum cacheable size are simply not cached — no error,
 * no downside.
 */
function systemBlocks(
  content: string | ContentBlockParam[]
): Array<{ type: 'text'; text: string; cache_control?: { type: 'ephemeral' } }> {
  if (Array.isArray(content)) {
    // Already blocks — put the breakpoint on the last one so the whole
    // system prompt is the cached prefix.
    const blocks = content as Array<{ type: 'text'; text: string; cache_control?: { type: 'ephemeral' } }>;
    const last = blocks.length - 1;
    if (last >= 0) {
      blocks[last] = { ...blocks[last], cache_control: { type: 'ephemeral' } };
    }
    return blocks;
  }
  return [{ type: 'text', text: content, cache_control: { type: 'ephemeral' } }];
}

export class AnthropicProvider implements LlmProvider {
  async *streamChat(messages: LlmMessage[], config: LlmConfig, signal?: AbortSignal): AsyncGenerator<LlmStreamChunk> {
    // Anthropic uses a separate system prompt, not in messages array
    const systemMessage = messages.find(m => m.role === 'system');
    const nonSystemMessages = messages.filter(m => m.role !== 'system');

    // Convert to Anthropic format; the Messages API REQUIRES strictly
    // alternating user/assistant roles, so merge consecutive same-role turns.
    const anthropicMessages: Array<{ role: 'user' | 'assistant'; content: string | ContentBlockParam[] }> = [];
    for (const m of nonSystemMessages) {
      const role = m.role as 'user' | 'assistant';
      const last = anthropicMessages[anthropicMessages.length - 1];
      if (last && last.role === role) {
        if (typeof last.content === 'string' && typeof m.content === 'string') {
          last.content += '\n\n' + m.content;
        } else {
          const lastBlocks = typeof last.content === 'string'
            ? [{ type: 'text' as const, text: last.content }]
            : last.content;
          const newBlocks = typeof m.content === 'string'
            ? [{ type: 'text' as const, text: m.content }]
            : m.content;
          last.content = [...lastBlocks, ...newBlocks];
        }
      } else {
        anthropicMessages.push({ role, content: m.content });
      }
    }

    const body: Record<string, any> = {
      model: config.model,
      max_tokens: 4096,
      messages: anthropicMessages,
      stream: true,
    };

    if (systemMessage) {
      body.system = systemBlocks(systemMessage.content);
    }

    const response = await providerFetch(anthropicUrl(config, '/v1/messages'), {
      method: 'POST',
      headers: anthropicHeaders(config),
      signal,
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      throw llmApiError('Anthropic', response.status, await response.text(), config.model);
    }

    const reader = response.body?.getReader();
    if (!reader) throw new Error('No response body');

    const decoder = new TextDecoder();
    let buffer = '';
    let inThinkingBlock = false;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const rawLine of lines) {
        const line = rawLine.trim();
        const match = line.match(/^data: ?(.*)$/);
        if (match) {
          const data = match[1];
          if (data === '[DONE]') {
            yield { content: '', done: true };
            return;
          }
          try {
            const parsed = JSON.parse(data);
            if (parsed.type === 'content_block_start') {
              // Claude extended thinking — thinking block started
              if (parsed.content_block?.type === 'thinking') {
                inThinkingBlock = true;
              }
            } else if (parsed.type === 'content_block_stop') {
              inThinkingBlock = false;
            } else if (parsed.type === 'content_block_delta') {
              if (inThinkingBlock && parsed.delta?.type === 'thinking_delta') {
                // Claude extended thinking content
                const thinking = parsed.delta?.thinking || '';
                if (thinking) {
                  yield { content: '', done: false, thinking };
                }
              } else {
                const content = parsed.delta?.text || '';
                if (content) {
                  yield { content, done: false };
                }
              }
            } else if (parsed.type === 'message_stop') {
              yield { content: '', done: true };
              return;
            }
          } catch {
            // Skip malformed JSON
          }
        }
      }
    }
  }

  /** C1: tool-calling round-trip (non-streaming). C-7: merge consecutive tool_result messages. */
  async chatWithTools(messages: LlmMessage[], config: LlmConfig, tools: LlmTool[], signal?: AbortSignal): Promise<{ text: string; toolCalls: ToolCall[]; stopReason?: string }> {
    const systemMessage = messages.find(m => m.role === 'system');
    const anthropicMessages = formatAnthropicMessages(messages);

    const body: Record<string, any> = {
      model: config.model,
      max_tokens: 4096,
      messages: anthropicMessages,
      ...(tools.length > 0 ? { tools: tools.map(t => ({ name: t.name, description: t.description, input_schema: t.parameters })) } : {}),
    };
    if (systemMessage) {
      body.system = systemBlocks(systemMessage.content);
    }

    const response = await providerFetch(anthropicUrl(config, '/v1/messages'), {
      method: 'POST',
      headers: anthropicHeaders(config),
      signal,
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      throw llmApiError('Anthropic', response.status, await response.text(), config.model);
    }

    const parsed = (await response.json()) as any;
    const toolCalls: ToolCall[] = [];
    let text = '';
    for (const block of parsed.content ?? []) {
      if (block.type === 'text') text += block.text ?? '';
      if (block.type === 'tool_use') toolCalls.push({ id: block.id, name: block.name, arguments: block.input });
    }
    // stop_reason 'max_tokens' = output hit the limit; the agentic loop fails
    // every tool call instead of executing possibly truncated args (pi parity).
    return { text, toolCalls, stopReason: parsed.stop_reason ?? undefined };
  }

  async listModels(config: LlmConfig): Promise<ModelInfo[]> {
    return listModelsAnthropic(config);
  }

  /**
   * Native token count via Anthropic's /v1/messages/count_tokens endpoint
   * (free, first-class). Returns `undefined` on any failure so callers fall
   * back to the local heuristic. Counts the system prompt + messages exactly
   * as the API would bill them, including tool calls and results.
   */
  async countTokens(messages: LlmMessage[], config: LlmConfig, tools?: LlmTool[]): Promise<number | undefined> {
    try {
      const systemMessage = messages.find(m => m.role === 'system');
      const convo = formatAnthropicMessages(messages);

      const body: Record<string, any> = { model: config.model, messages: convo };
      if (systemMessage) body.system = systemMessage.content;
      if (tools && tools.length > 0) {
        body.tools = tools.map(t => ({ name: t.name, description: t.description, input_schema: t.parameters }));
      }

      const response = await providerFetch(anthropicUrl(config, '/v1/messages/count_tokens'), {
        method: 'POST',
        headers: anthropicHeaders(config),
        body: JSON.stringify(body),
      });
      if (!response.ok) return undefined;
      const parsed = (await response.json()) as { input_tokens?: number };
      return typeof parsed.input_tokens === 'number' ? parsed.input_tokens : undefined;
    } catch {
      return undefined;
    }
  }
}

/** Model ids (+ capability hints when the gateway exposes them) via Anthropic's GET /v1/models endpoint. */
async function listModelsAnthropic(config: LlmConfig): Promise<ModelInfo[]> {
  const response = await providerFetch(anthropicUrl(config, '/v1/models'), {
    method: 'GET',
    headers: {
      'x-api-key': config.apiKey,
      'anthropic-version': '2023-06-01',
      'User-Agent': ADO_CODE_USER_AGENT,
    },
  });
  if (!response.ok) {
    throw new Error(`Anthropic API error: ${response.status} ${await response.text()}`);
  }
  const parsed = (await response.json()) as { data?: unknown[] };
  return (parsed.data ?? []).map(m => toModelInfo(m)).filter((m): m is ModelInfo => m !== null);
}
