import * as assert from 'assert';

import { ConversationCondenser } from '../../../llm/context/condenser';
import { ContextManager } from '../../../llm/context/contextManager';
import { countMessageTokens } from '../../../llm/context/tokenCounter';
import type { LlmMessage } from '../../../llm/types';

/**
 * Direct coverage for src/llm/context/condenser.ts.
 *
 * The condenser is the module that keeps a long session affordable: it swaps
 * the older half of the conversation for a short summary so the next request
 * still fits the window. Until this suite existed it was reached only *through*
 * the agent loop — `npm run check:coverage-map` listed it as reachable but
 * never directly imported, so a regression here (dropping the system prompt,
 * losing the recent turns, summarizing a conversation that already fits, or
 * returning something bigger than it was given) had no test that failed on its
 * own.
 */

const SUMMARY_MARKER = '[Conversation Summary]';
const PADDING = 'z'.repeat(200);
/** Must match PRESERVE_RECENT_PAIRS in condenser.ts. */
const RECENT_PAIRS = 5;
const OLD_PAIRS = 7;

function message(role: LlmMessage['role'], text: string): LlmMessage {
  return { role, content: text };
}

/** A system prompt plus `pairs` user/assistant pairs, padded so tokens matter. */
function conversation(pairs: number): LlmMessage[] {
  const messages: LlmMessage[] = [message('system', 'You are ADO Code.')];
  for (let i = 0; i < pairs; i++) {
    messages.push(message('user', `user turn ${i} ${PADDING}`));
    messages.push(message('assistant', `assistant turn ${i} ${PADDING}`));
  }
  return messages;
}

/** Captures every prompt the condenser hands to the summarizer. */
function capturingSummarizer() {
  const prompts: string[] = [];
  const fn = async (text: string): Promise<string> => {
    prompts.push(text);
    return 'short summary';
  };
  return { fn, prompts };
}

suite('ConversationCondenser', () => {
  test('leaves an empty conversation alone and never calls the summarizer', async () => {
    const condenser = new ConversationCondenser(new ContextManager(100000));
    const { fn, prompts } = capturingSummarizer();

    const result = await condenser.condense([], fn);

    assert.deepStrictEqual(result, []);
    assert.strictEqual(prompts.length, 0);
  });

  test('leaves a system-only conversation alone', async () => {
    const condenser = new ConversationCondenser(new ContextManager(100000));
    const { fn, prompts } = capturingSummarizer();
    const messages = [message('system', 'You are ADO Code.')];

    const result = await condenser.condense(messages, fn);

    assert.deepStrictEqual(result, messages);
    assert.strictEqual(prompts.length, 0);
  });

  test('does not summarize when every pair already fits the recent window', async () => {
    const condenser = new ConversationCondenser(new ContextManager(100000));
    const { fn, prompts } = capturingSummarizer();
    const messages = conversation(RECENT_PAIRS - 2);

    const result = await condenser.condense(messages, fn);

    assert.deepStrictEqual(result, messages);
    assert.strictEqual(prompts.length, 0);
  });

  test('keeps the system prompt first and the summary as a user message', async () => {
    const condenser = new ConversationCondenser(new ContextManager(100000));
    const { fn } = capturingSummarizer();
    const messages = conversation(OLD_PAIRS + RECENT_PAIRS);

    const result = await condenser.condense(messages, fn);

    assert.strictEqual(result[0].role, 'system');
    assert.strictEqual(result[0].content, 'You are ADO Code.');
    // A mid-array system message is dropped by the Anthropic providers, so the
    // summary has to ride as a user message.
    assert.strictEqual(result[1].role, 'user');
    assert.ok(
      String(result[1].content).startsWith(SUMMARY_MARKER),
      'summary message must carry the [Conversation Summary] marker',
    );
    assert.ok(String(result[1].content).includes('short summary'));
  });

  test('preserves the most recent pairs verbatim and in order', async () => {
    const condenser = new ConversationCondenser(new ContextManager(100000));
    const { fn } = capturingSummarizer();
    const messages = conversation(OLD_PAIRS + RECENT_PAIRS);

    const result = await condenser.condense(messages, fn);

    const expectedRecent = messages.slice(messages.length - RECENT_PAIRS * 2);
    const keptRecent = result.slice(2);
    assert.strictEqual(keptRecent.length, RECENT_PAIRS * 2);
    assert.deepStrictEqual(keptRecent, expectedRecent);
    assert.strictEqual(result.length, 2 + RECENT_PAIRS * 2);
  });

  test('drops the summarized turns from the result', async () => {
    const condenser = new ConversationCondenser(new ContextManager(100000));
    const { fn } = capturingSummarizer();
    const messages = conversation(OLD_PAIRS + RECENT_PAIRS);

    const result = await condenser.condense(messages, fn);

    const texts = result.map((m) => String(m.content)).join('\n');
    assert.ok(!texts.includes('user turn 0 '), 'oldest user turn must be gone');
    assert.ok(!texts.includes('assistant turn 0 '), 'oldest assistant turn must be gone');
    assert.ok(texts.includes('user turn 11 '), 'last user turn must survive');
  });

  test('returns a smaller conversation than it was given', async () => {
    const condenser = new ConversationCondenser(new ContextManager(100000));
    const { fn } = capturingSummarizer();
    const messages = conversation(OLD_PAIRS + RECENT_PAIRS);

    const before = countMessageTokens(messages);
    const result = await condenser.condense(messages, fn);
    const after = countMessageTokens(result);

    // This is the whole point of the module: condensing must cost less than it
    // saves, otherwise it only makes the prompt longer.
    assert.ok(after < before, `expected condense to shrink the prompt (${before} -> ${after})`);
  });

  test('hands the summarizer the key information it must preserve', async () => {
    const condenser = new ConversationCondenser(new ContextManager(100000));
    const { fn, prompts } = capturingSummarizer();
    const messages = conversation(OLD_PAIRS + RECENT_PAIRS);
    // First (therefore summarized) assistant turn: a decision, a file write and
    // an error, all of which preserveKeyInfo() is supposed to extract.
    messages[2] = message(
      'assistant',
      'I will refactor the loader to stream the archive contents. ' +
        'write_file(src/loader.ts) failed with error: the archive header was truncated unexpectedly',
    );

    await condenser.condense(messages, fn);

    assert.strictEqual(prompts.length, 1, 'the summarizer is called exactly once');
    const prompt = prompts[0];
    assert.ok(prompt.includes('Key information to preserve:'), 'prompt must lead with the key info');
    assert.ok(prompt.includes('File changed: src/loader.ts'), `missing file change in: ${prompt.slice(0, 400)}`);
    assert.ok(/Decision: I will refactor/.test(prompt), 'missing decision in the summarizer prompt');
    assert.ok(/error:/i.test(prompt), 'missing error in the summarizer prompt');
    assert.ok(prompt.includes('Conversation:'), 'prompt must carry the flattened conversation');
  });

  test('works when the conversation has no system prompt', async () => {
    const condenser = new ConversationCondenser(new ContextManager(100000));
    const { fn } = capturingSummarizer();
    const messages = conversation(OLD_PAIRS + RECENT_PAIRS).slice(1);

    const result = await condenser.condense(messages, fn);

    assert.strictEqual(result[0].role, 'user');
    assert.ok(String(result[0].content).startsWith(SUMMARY_MARKER));
    assert.strictEqual(result.length, 1 + RECENT_PAIRS * 2);
    assert.ok(!result.some((m) => m.role === 'system'));
  });

  test('updates the context manager stats with the condensed result', async () => {
    const contextManager = new ContextManager(100000);
    const condenser = new ConversationCondenser(contextManager);
    const { fn } = capturingSummarizer();
    const messages = conversation(OLD_PAIRS + RECENT_PAIRS);

    const result = await condenser.condense(messages, fn);

    assert.strictEqual(contextManager.getUsageStats().used, countMessageTokens(result));
  });

  test('shouldCondense triggers at 75% of the window and not below it', () => {
    const messages = conversation(RECENT_PAIRS);
    const tokens = countMessageTokens(messages);

    // 25% of the window: plenty of room, nothing to condense.
    const roomy = new ConversationCondenser(new ContextManager(tokens * 4));
    assert.strictEqual(roomy.shouldCondense(messages), false, '25% usage must not trigger condensation');

    // 80% of the window: past CONDENSE_THRESHOLD (0.75).
    const tight = new ConversationCondenser(new ContextManager(Math.ceil(tokens / 0.8)));
    assert.strictEqual(tight.shouldCondense(messages), true, '80% usage must trigger condensation');
  });
});
