import { LlmMessage, LlmStreamChunk, LlmConfig, LlmProvider, LlmProviderType, LlmTool } from './types';
import type { ModelInfo } from './modelCapabilities';
import { OpenAiProvider } from './providers/openai';
import { AnthropicProvider } from './providers/anthropic';

const providers: Record<LlmProviderType, LlmProvider> = {
  openai: new OpenAiProvider(),
  anthropic: new AnthropicProvider(),
};

export class LlmClient {
  private provider: LlmProvider;

  constructor(private config: LlmConfig) {
    this.provider = providers[config.provider];
    if (!this.provider) {
      throw new Error(`Unknown LLM provider: ${config.provider}`);
    }
  }

  async *streamChat(messages: LlmMessage[], signal?: AbortSignal): AsyncGenerator<LlmStreamChunk> {
    yield* this.provider.streamChat(messages, this.config, signal);
  }

  /**
   * Tool-calling chat (agentic turns). Delegates to the provider's chatWithTools.
   *
   * `options.model` routes THIS call to another model on the same endpoint — used
   * by the review gate when a reviewer model is configured, so the review does
   * not come from the model that wrote the change.
   */
  async chatWithTools(
    messages: LlmMessage[],
    tools: LlmTool[],
    signal?: AbortSignal,
    options?: { model?: string },
  ) {
    if (!this.provider.chatWithTools) {
      throw new Error(`provider ${this.config.provider} does not support tool calling`);
    }
    const config = options?.model ? { ...this.config, model: options.model } : this.config;
    return this.provider.chatWithTools(messages, config, tools, signal);
  }

  /**
   * Best-effort native token count for a conversation. Returns `undefined`
   * when the provider has no native counting (caller falls back to the local
   * heuristic). Failures degrade gracefully to `undefined`.
   */
  async countTokens(messages: LlmMessage[], tools?: import('./types').LlmTool[]): Promise<number | undefined> {
    if (!this.provider.countTokens) return undefined;
    try {
      const n = await this.provider.countTokens(messages, this.config, tools);
      return typeof n === 'number' && n >= 0 ? n : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Model ids (+ capability hints when the gateway exposes them) available at
   * the configured endpoint (setup-wizard model picker). Delegates to the
   * provider's listModels.
   */
  async listModels(): Promise<ModelInfo[]> {
    if (!this.provider.listModels) {
      throw new Error(`provider ${this.config.provider} does not support listing models`);
    }
    return this.provider.listModels(this.config);
  }
}
