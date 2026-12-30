import * as assert from 'assert';
import { llmApiError } from '../../../llm/providers/apiError';

suite('llmApiError', () => {
  test('explains a LiteLLM model 404', () => {
    const body = '{"error":{"message":"litellm.NotFoundError: AnthropicException - {\\"type\\":\\"not_found_error\\",\\"message\\":\\"model: x/y\\"}","code":"404"}}';
    const message = llmApiError('Anthropic', 404, body, 'x/y').message;
    assert.ok(message.startsWith('Model not found: "x/y"'), message);
  });

  test('explains an OpenAI model_not_found', () => {
    const body = '{"error":{"code":"model_not_found"}}';
    assert.ok(llmApiError('OpenAI', 404, body, 'm').message.startsWith('Model not found'));
  });

  test('keeps a route 404 and other statuses raw', () => {
    assert.strictEqual(llmApiError('OpenAI', 404, '404 page not found', 'm').message, 'OpenAI API error: 404 404 page not found');
    assert.strictEqual(llmApiError('OpenAI', 400, 'model not found', 'm').message, 'OpenAI API error: 400 model not found');
  });
});
