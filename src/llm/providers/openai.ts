import { LlmMessage, LlmStreamChunk, LlmConfig, LlmProvider, LlmTool, ToolCall } from '../types';
import type { ContentBlockParam } from '../types';
import { toModelInfo, ModelInfo } from '../modelCapabilities';
import { ADO_CODE_USER_AGENT } from '../../shared/version';
import { llmFetch } from './net';
import { llmApiError } from './apiError';
import { joinBaseUrl } from './baseUrl';

/**
 * Single door for every request this provider makes.
 *
 * Bare `fetch` gave users a literal "fetch failed" with no detail (undici keeps
 * the reason on `error.cause`), no retry and no bounded wait. `llmFetch` fixes
 * all three: headers timeout, transient retry with backoff, described errors.
 */
function providerFetch(url: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  return llmFetch(String(url), { ...init, label: 'OpenAI' });
}

/** Headers shared by every OpenAI-compatible request — identifies ADO Code. */
function baseHeaders(config: LlmConfig): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${config.apiKey}`,
    'User-Agent': ADO_CODE_USER_AGENT,
  };
}

/**
 * `<apiUrl>/chat/completions`, with the configured base URL normalised.
 *
 * Joining the raw setting produced `.../v1//chat/completions` whenever the user
 * left a trailing slash in `adoCode.llmApiUrl`, and the gateway answered 404.
 */
function completionsUrl(config: LlmConfig): string {
  return joinBaseUrl(config.apiUrl, '/chat/completions');
}

export class OpenAiProvider implements LlmProvider {
  async *streamChat(messages: LlmMessage[], config: LlmConfig, signal?: AbortSignal): AsyncGenerator<LlmStreamChunk> {
    const openaiMessages = messages
      .filter(m => m.role !== 'tool')
      .map(m => ({ role: m.role, content: convertContent(m.content) }));

    const response = await providerFetch(completionsUrl(config), {
      method: 'POST',
      headers: baseHeaders(config),
      signal,
      body: JSON.stringify({
        model: config.model,
        messages: openaiMessages,
        stream: true,
        // Add reasoning_effort for reasoning models (o1, o3, o4-mini, etc.)
        ...(config.reasoningEffort ? { reasoning_effort: config.reasoningEffort } : {}),
      }),
    });

    if (!response.ok) {
      throw llmApiError('OpenAI', response.status, await response.text(), config.model);
    }

    const reader = response.body?.getReader();
    if (!reader) throw new Error('No response body');

    const decoder = new TextDecoder();
    let buffer = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const rawLine of lines) {
        // Robust SSE: trim CRLF and match `data:` with optional space
        // (Azure OpenAI sends `data:{...}` with no space).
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
            const content = parsed.choices?.[0]?.delta?.content || '';
            if (content) {
              yield { content, done: false };
            }
            // Reasoning/thinking content (o1, o3, and other reasoning models)
            const reasoning = parsed.choices?.[0]?.delta?.reasoning_content || '';
            if (reasoning) {
              yield { content: '', done: false, thinking: reasoning };
            }
          } catch {
            // Skip malformed JSON
          }
        }
      }
    }
  }

  /** C1: tool-calling round-trip (non-streaming — simplest correct shape). */
  async chatWithTools(messages: LlmMessage[], config: LlmConfig, tools: LlmTool[], signal?: AbortSignal): Promise<{ text: string; toolCalls: ToolCall[]; stopReason?: string }> {
    // Translate generic messages → OpenAI native shapes:
    // - role:'tool' + toolCallId → { role:'tool', tool_call_id, content }
    // - role:'assistant' + toolCalls → tool_calls array (arguments as JSON string)
    const nativeMessages = messages.map(m => {
      if (m.role === 'tool' && m.toolCallId) {
        return { role: 'tool', tool_call_id: m.toolCallId, content: m.content };
      }
      if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
        return {
          role: 'assistant',
          content: convertContent(m.content),
          tool_calls: m.toolCalls.map(tc => ({
            id: tc.id,
            type: 'function',
            function: { name: tc.name, arguments: tc.arguments },
          })),
        };
      }
      return { role: m.role, content: convertContent(m.content) };
    });

    const response = await providerFetch(completionsUrl(config), {
      method: 'POST',
      headers: baseHeaders(config),
      signal,
      body: JSON.stringify({
        model: config.model,
        messages: nativeMessages,
        ...(tools.length > 0 ? { tools: tools.map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } })) } : {}),
        stream: false,
      }),
    });

    if (!response.ok) {
      throw llmApiError('OpenAI', response.status, await response.text(), config.model);
    }

    const parsed = (await response.json()) as any;
    const message = parsed.choices?.[0]?.message;
    const text = message?.content || '';
    const toolCalls: ToolCall[] = (message?.tool_calls ?? []).map((tc: any) => ({
      id: tc.id,
      name: tc.function?.name,
      // Defensive: some gateways emit `arguments: ""` (empty string) at the
      // token limit — JSON.parse('') throws. Fall back to {} for anything
      // unparseable.
      arguments: parseToolArguments(tc.function?.arguments),
    }));
    // finish_reason 'length' = the response hit the output token limit; the
    // agentic loop fails every tool call instead of executing possibly
    // truncated arguments (pi parity).
    return { text, toolCalls, stopReason: parsed.choices?.[0]?.finish_reason ?? undefined };
  }

  async listModels(config: LlmConfig): Promise<ModelInfo[]> {
    return listModelsOpenAi(config);
  }

  /**
   * Native token count for OpenAI-compatible endpoints.
   *
   * OpenAI has NO free count endpoint (unlike Anthropic), so this uses the
   * provider's own tokenizer via a minimal `max_tokens: 1` completion and
   * reads `usage.prompt_tokens`. Returns `undefined` on any failure/absence
   * of usage so callers fall back to the local heuristic. Because this costs
   * a (tiny) model call, the HOST throttles it and uses it only for display /
   * periodic calibration — never on hot paths.
   */
  async countTokens(messages: LlmMessage[], config: LlmConfig, tools?: LlmTool[]): Promise<number | undefined> {
    try {
      // Reasoning models (o1, o3, etc.) reject max_tokens: 1 and require large reasoning token minimums.
      // Degrade gracefully to local heuristic.
      if (/^(o1|o3|o4)/i.test(config.model)) {
        return undefined;
      }

      const nativeMessages = messages.map(m => {
        if (m.role === 'tool' && m.toolCallId) {
          return { role: 'tool', tool_call_id: m.toolCallId, content: m.content };
        }
        if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
          return {
            role: 'assistant',
            content: convertContent(m.content),
            tool_calls: m.toolCalls.map(tc => ({
              id: tc.id,
              type: 'function',
              function: { name: tc.name, arguments: tc.arguments },
            })),
          };
        }
        return { role: m.role, content: convertContent(m.content) };
      });

      const body: Record<string, any> = {
        model: config.model,
        messages: nativeMessages,
        max_tokens: 1,
        // Non-streaming so the completion returns synchronous usage.
        stream: false,
      };

      if (tools && tools.length > 0) {
        body.tools = tools.map(t => ({
          type: 'function',
          function: { name: t.name, description: t.description, parameters: t.parameters },
        }));
      }

      const response = await providerFetch(completionsUrl(config), {
        method: 'POST',
        headers: baseHeaders(config),
        body: JSON.stringify(body),
      });
      if (!response.ok) return undefined;
      const parsed = (await response.json()) as any;
      const promptTokens = parsed?.usage?.prompt_tokens;
      return typeof promptTokens === 'number' && promptTokens >= 0 ? promptTokens : undefined;
    } catch {
      return undefined;
    }
  }
}

/** Robust tool-arguments parse: empty/unparseable → {} instead of throwing. */
function parseToolArguments(raw: unknown): Record<string, any> {
  if (typeof raw !== 'string' || raw.trim() === '') return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/** Convert ContentBlockParam[] to OpenAI content format (string or array of parts). */
function convertContent(
  content: string | ContentBlockParam[],
): string | Array<{ type: string; text?: string; image_url?: { url: string } }> {
  if (typeof content === 'string') {
    return content;
  }
  const parts: Array<{ type: string; text?: string; image_url?: { url: string } }> = [];
  for (const block of content) {
    if (block.type === 'text') {
      parts.push({ type: 'text', text: block.text });
    } else if (block.type === 'image') {
      const { source } = block;
      let url: string | undefined;
      if (source.type === 'base64' && source.data) {
        url = `data:${source.media_type};base64,${source.data}`;
      } else if (source.type === 'url' && source.url) {
        url = source.url;
      }
      if (url) {
        parts.push({ type: 'image_url', image_url: { url } });
      }
    }
  }
  // If only text parts, collapse to string for simpler API calls
  if (parts.every(p => p.type === 'text')) {
    return parts.map(p => p.text).join('\n');
  }
  return parts;
}

/** Model ids (+ capability hints when the gateway exposes them) via the standard OpenAI-compatible GET /models endpoint. */
export async function listModelsOpenAi(config: LlmConfig): Promise<ModelInfo[]> {
  const response = await providerFetch(joinBaseUrl(config.apiUrl, '/models'), {
    method: 'GET',
    headers: {
      'Authorization': `Bearer ${config.apiKey}`,
      'User-Agent': ADO_CODE_USER_AGENT,
    },
  });
  if (!response.ok) {
    throw new Error(`OpenAI API error: ${response.status} ${await response.text()}`);
  }
  const parsed = (await response.json()) as { data?: unknown[] };
  return (parsed.data ?? []).map(m => toModelInfo(m)).filter((m): m is ModelInfo => m !== null);
}
