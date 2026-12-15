import * as assert from 'assert';
import { buildAgentPrompt, wrapMemoryContext, buildChildChecklist, parseDeliveryReport, extractDeliveryReport, extractDelegationSuggestion, formatWorkItemContext } from '../../../llm/prompts';
import { generateSystemPrompt } from '../../../llm/prompts/system';
import { getDefaultMode, getModeBySlug } from '../../../llm/modes';
import { DEFAULT_MODES, getToolsForMode } from '../../../llm/modes';
import { TOOL_GROUP_MAP } from '../../../llm/tools/types';
import { WorkItemContext } from '../../../shared/messages';

const baseItem: WorkItemContext = {
  id: 7,
  title: 'Add feature',
  description: 'desc',
  acceptanceCriteria: 'ac',
  tags: 'web',
  comments: [],
};

suite('Thread-aware prompts', () => {
  test('formatWorkItemContext omits the thread section when comments are empty', () => {
    const prompt = formatWorkItemContext(baseItem);
    assert.ok(!prompt.includes('Discussion thread'));
  });

  test('formatWorkItemContext includes the discussion thread when populated', () => {
    const item = { ...baseItem, comments: [{ author: 'Jane BA', text: 'Please clarify X', date: '2026-08-02' }] };
    const prompt = formatWorkItemContext(item);
    assert.ok(prompt.includes('Discussion thread (latest first)'));
    assert.ok(prompt.includes('Jane BA: Please clarify X'));
  });

  test('thread order is preserved as given (ADO returns newest-first — no reverse)', () => {
    // LIVE-TEST FIX: ADO comments come back NEWEST-FIRST (id 21076637 before
    // 21076636); the prompts must NOT reverse them.
    const item = {
      ...baseItem,
      comments: [
        { author: 'Newer', text: 'second comment', date: '2026-08-02' },
        { author: 'Older', text: 'first comment', date: '2026-08-01' },
      ],
    };
    const cached = formatWorkItemContext(item);
    assert.ok(cached.indexOf('Newer: second comment') < cached.indexOf('Older: first comment'), 'cached work-item context keeps newest-first order');
    const agent = buildAgentPrompt(item, 'feature/ADO-7-add-feature');
    assert.ok(agent.indexOf('Newer: second comment') < agent.indexOf('Older: first comment'), 'agent prompt keeps newest-first order');
  });

  test('buildAgentPrompt includes clarifications for the agent', () => {
    const item = { ...baseItem, comments: [{ author: 'Jane BA', text: 'Use the cancel flow from spec v2', date: '2026-08-02' }] };
    const prompt = buildAgentPrompt(item, 'feature/ADO-7-add-feature');
    assert.ok(prompt.includes('Discussion thread (clarifications, latest first)'));
    assert.ok(prompt.includes('Use the cancel flow from spec v2'));
    assert.ok(prompt.includes('feature/ADO-7-add-feature'));
    assert.ok(prompt.includes('ADO-7'));
  });

  test('buildAgentPrompt without comments has no thread section', () => {
    const prompt = buildAgentPrompt(baseItem, 'feature/ADO-7-add-feature');
    assert.ok(!prompt.includes('Discussion thread'));
  });

  test('buildAgentPrompt includes memory context as instructions when provided', () => {
    const memory = '## User Memories\n\n### instruction\nAlways run the linter after editing';
    const prompt = buildAgentPrompt(baseItem, 'feature/ADO-7-add-feature', undefined, memory);
    assert.ok(prompt.includes('ADO Code Memory (instructions you MUST honor)'));
    assert.ok(prompt.includes('Always run the linter after editing'));
  });

  test('buildAgentPrompt omits the memory section when memory is empty', () => {
    const prompt = buildAgentPrompt(baseItem, 'feature/ADO-7-add-feature', undefined, '  ');
    assert.ok(!prompt.includes('ADO Code Memory'));
  });

  test('wrapMemoryContext frames memory as instructions', () => {
    const wrapped = wrapMemoryContext('do the thing');
    assert.ok(wrapped.includes('## ADO Code Memory'));
    assert.ok(wrapped.includes('do the thing'));
  });

  const worktreeTools = ['commit_worktree', 'push_worktree', 'create_pull_request', 'resolve_pr_conflicts'] as any[];

  test('the system prompt teaches the merge flow incl. conflict resolution', () => {
    const prompt = generateSystemPrompt({
      mode: getDefaultMode(),
      workspacePath: '/workspace',
      os: 'linux',
      availableTools: worktreeTools,
    });
    assert.ok(prompt.includes('commit_worktree(runId)'), 'merge flow present');
    assert.ok(prompt.includes('create_pull_request(runId)'), 'PR step present');
    assert.ok(prompt.includes('resolve_pr_conflicts(runId)'), 'conflict-resolution step present');
    assert.ok(prompt.includes('mergeStatus'), 'LLM told about the mergeStatus field');
    assert.ok(prompt.includes('worktreePath'), 'LLM told the worktree-relative edit path');
  });

  test('a prompt without the worktree tools pays nothing for the merge flow', () => {
    const prompt = generateSystemPrompt({
      mode: getDefaultMode(),
      workspacePath: '/workspace',
      os: 'linux',
      availableTools: ['read_file'] as any[],
    });
    assert.ok(!prompt.includes('## Merging agent work'), 'merge flow gated on the tools');
  });
});

suite('Parent delegation delivery checklist', () => {
  const children = [
    { id: 101, type: 'Task', state: 'To Do', title: 'Write tests' },
    { id: 102, type: 'Task', state: 'To Do', title: 'Wire UI' },
  ];

  test('buildChildChecklist lists every child with its statuses contract', () => {
    const block = buildChildChecklist(children);
    assert.ok(block.includes('#101 [Task] [To Do] — Write tests'));
    assert.ok(block.includes('#102 [Task] [To Do] — Wire UI'));
    assert.ok(block.includes('## Delivery Report'), 'template report heading present');
    assert.ok(block.includes('DONE = fully implemented and verified'), 'statuses explained');
    assert.ok(block.includes('will be closed in ADO automatically'), 'agent told the consequence of DONE');
  });

  test('parseDeliveryReport resolves every listed child, defaulting missing to INCOMPLETE', () => {
    const report = [
      '## Delivery Report',
      '- #101: DONE',
      '- #102: BLOCKED — waiting on API keys',
    ].join('\n');
    const parsed = parseDeliveryReport(report, [101, 102, 103]);
    assert.strictEqual(parsed[101], 'DONE');
    assert.strictEqual(parsed[102], 'BLOCKED');
    assert.strictEqual(parsed[103], 'INCOMPLETE', 'unmentioned child is never assumed done');
  });

  test('parseDeliveryReport is tolerant of case, checkboxes, and emoji markers', () => {
    const report = [
      '- #101: done',
      '- #102: [x] completed',
      '- #103: [ ] not finished',
      '- #104: ✅',
      '- #105: STUCK',
    ].join('\n');
    const parsed = parseDeliveryReport(report, [101, 102, 103, 104, 105]);
    assert.strictEqual(parsed[101], 'DONE');
    assert.strictEqual(parsed[102], 'DONE');
    assert.strictEqual(parsed[103], 'INCOMPLETE');
    assert.strictEqual(parsed[104], 'DONE');
    assert.strictEqual(parsed[105], 'BLOCKED');
  });

  test('parseDeliveryReport treats "NOT DONE" as incomplete, not done', () => {
    const parsed = parseDeliveryReport('- #101: NOT DONE', [101]);
    assert.strictEqual(parsed[101], 'INCOMPLETE');
  });

  test('extractDeliveryReport returns empty when the agent never emitted one', () => {
    assert.strictEqual(extractDeliveryReport('implemented everything, no report'), '');
  });

  test('extractDeliveryReport captures the section up to the next heading', () => {
    const output = [
      'changed 10 files',
      '## Delivery Report',
      '- #101: DONE',
      '- #102: BLOCKED',
      '',
      '## Summary',
      'done',
    ].join('\n');
    const section = extractDeliveryReport(output);
    assert.ok(section.includes('- #101: DONE'));
    assert.ok(section.includes('- #102: BLOCKED'));
    assert.ok(!section.includes('## Summary'), 'section stops at the next heading');
  });
});

suite('generateSystemPrompt (chat system prompt)', () => {
  test('instructs the chat model to honor AGENTS.md when present', () => {
    const prompt = generateSystemPrompt({
      mode: getDefaultMode(),
      workspacePath: '/workspace',
      os: 'linux',
    });
    assert.ok(prompt.includes('AGENTS.md'), 'chat system prompt mentions AGENTS.md');
    assert.ok(prompt.includes('read it and honor it'), 'instructs to read and honor it');
    assert.ok(prompt.includes('workspace root'), 'scoped to the workspace root');
  });

  test('AGENTS.md instruction is conditional (honor when the file exists)', () => {
    const prompt = generateSystemPrompt({
      mode: getDefaultMode(),
      workspacePath: '/workspace',
      os: 'linux',
    });
    assert.ok(/if an `AGENTS\.md` file exists/i.test(prompt), 'conditional on the file existing');
  });

  test('read guidance: structure + docs first, lazy narrow reads (context economy)', () => {
    const prompt = generateSystemPrompt({
      mode: getDefaultMode(),
      workspacePath: '/workspace',
      os: 'linux',
    });
    assert.ok(prompt.includes('directory structure and documentation FIRST'), 'structure-first exploration taught');
    assert.ok(prompt.includes('README.md'), 'doc files named as first reads');
    assert.ok(prompt.includes('list_workspace'), 'layout mapping tool named');
    assert.ok(prompt.includes('startLine/endLine'), 'targeted read_file ranges taught');
    assert.ok(prompt.includes('avoid reading many files'), 'bulk reads discouraged');
  });

  test('buildAgentPrompt tells the agent to study structure/docs before code', () => {
    const prompt = buildAgentPrompt(baseItem, 'feature/ADO-7-add-feature');
    assert.ok(prompt.includes('directory structure and docs first'), 'delegated agents orient on docs before files');
    assert.ok(prompt.includes('read only the files you actually need'), 'lazy reads for delegated agents');
  });
});

suite('System prompt · session to-do list', () => {
  const planMode = { slug: 'plan', name: 'Plan', role: 'Read-only planning, no edits', toolGroups: ['todo', 'read'] as const };
  const inlineMode = { slug: 'inline', name: 'Inline', role: 'Direct code edits with consent', toolGroups: ['todo', 'read', 'write', 'execute'] as const };

  test('the to-do tool is listed in both inline and plan modes', () => {
    for (const mode of [inlineMode, planMode]) {
      const prompt = generateSystemPrompt({
        mode: mode as any,
        workspacePath: '/workspace',
        os: 'linux',
      });
      assert.ok(prompt.includes('update_todo_list'), `${mode.slug} must offer the to-do tool`);
      assert.ok(prompt.includes('read_todo_list'), `${mode.slug} must offer the read tool`);
      assert.ok(prompt.includes('set_goal'), `${mode.slug} must offer the goal tool`);
    }
  });

  test('the goal discipline is taught (set once, keep it stable)', () => {
    const prompt = generateSystemPrompt({
      mode: inlineMode as any,
      workspacePath: '/workspace',
      os: 'linux',
    });
    assert.ok(prompt.includes('record it with `set_goal`'), 'recording the objective is required');
    assert.ok(prompt.includes('stays fixed'), 'the goal must not be rewritten to restate progress');
    assert.ok(prompt.includes('break that goal into steps'), 'the list is framed as steps toward the goal');
  });

  test('the to-do discipline is taught (create, tick immediately, one in progress)', () => {
    const prompt = generateSystemPrompt({
      mode: inlineMode as any,
      workspacePath: '/workspace',
      os: 'linux',
    });
    assert.ok(prompt.includes('BEFORE you start working'), 'planning before acting is required');
    assert.ok(prompt.includes('SAME iteration you finish it'), 'completions must not be batched');
    assert.ok(prompt.includes('ONE item should be `in_progress`'), 'single active item is stated');
  });

  test('the live list is injected only when one exists', () => {
    const without = generateSystemPrompt({
      mode: inlineMode as any,
      workspacePath: '/workspace',
      os: 'linux',
    });
    assert.ok(!without.includes('## Current To-do List'), 'no empty section when there is no list');

    const withList = generateSystemPrompt({
      mode: inlineMode as any,
      workspacePath: '/workspace',
      os: 'linux',
      todos: '## Current To-do List (this session)\n\n- [ ] Ship it\n\nProgress: 0/1 completed.',
    });
    assert.ok(withList.includes('## Current To-do List (this session)'));
    assert.ok(withList.includes('- [ ] Ship it'));
  });
});

suite('generateSystemPrompt - delegation suggestions', () => {
  test('omits the delegation section by default', () => {
    const prompt = generateSystemPrompt({
      mode: getDefaultMode(),
      workspacePath: '/workspace',
      os: 'linux',
    });
    assert.ok(!prompt.includes('SUGGEST_DELEGATION'));
    assert.ok(!prompt.includes('Delegating to external agents'));
  });

  test('includes the delegation section when enabled', () => {
    const prompt = generateSystemPrompt({
      mode: getDefaultMode(),
      workspacePath: '/workspace',
      os: 'linux',
      suggestDelegation: true,
    });
    assert.ok(prompt.includes('## Delegating to external agents'));
    assert.ok(prompt.includes('SUGGEST_DELEGATION'));
  });
});

suite('extractDelegationSuggestion', () => {
  test('returns text unchanged when no block is present', () => {
    const input = 'Here is my answer.';
    const { cleaned, suggestions } = extractDelegationSuggestion(input);
    assert.strictEqual(cleaned, input);
    assert.deepStrictEqual(suggestions, []);
  });

  test('parses a valid block and strips it from the text', () => {
    const input = [
      'This is a big refactor, so I suggest delegating.',
      '',
      '## SUGGEST_DELEGATION',
      '```json',
      '[{ "agent": "codex", "reason": "long refactor", "prompt": "Refactor the module" }]',
      '```',
    ].join('\n');
    const { cleaned, suggestions } = extractDelegationSuggestion(input);
    assert.strictEqual(suggestions.length, 1);
    assert.strictEqual(suggestions[0].agent, 'codex');
    assert.strictEqual(suggestions[0].prompt, 'Refactor the module');
    assert.ok(!cleaned.includes('SUGGEST_DELEGATION'));
    assert.ok(cleaned.includes('delegating'));
  });

  test('leaves malformed JSON untouched (nothing silently swallowed)', () => {
    const input = '## SUGGEST_DELEGATION\n```json\n{ not json }\n```';
    const { cleaned, suggestions } = extractDelegationSuggestion(input);
    assert.deepStrictEqual(suggestions, []);
    assert.strictEqual(cleaned, input);
  });

  test('accepts a single object as well as an array', () => {
    const input = '## SUGGEST_DELEGATION\n```json\n{ "agent": "claude", "prompt": "do it" }\n```';
    const { suggestions } = extractDelegationSuggestion(input);
    assert.strictEqual(suggestions.length, 1);
    assert.strictEqual(suggestions[0].agent, 'claude');
  });

  test('ignores entries missing agent/prompt', () => {
    const input = '## SUGGEST_DELEGATION\n```json\n[{ "reason": "no agent" }]\n```';
    const { cleaned, suggestions } = extractDelegationSuggestion(input);
    assert.deepStrictEqual(suggestions, []);
    assert.strictEqual(cleaned, input);
  });
});

suite('System prompt size budget', () => {
  // The static part of the prompt (no memory, no understanding) is re-sent on
  // EVERY iteration of the tool loop, so it is a per-round-trip cost. This
  // suite is the guard against prompt creep.
  const STATIC_BUDGET = 7200;

  for (const slug of ['inline', 'plan', 'act', 'yolo']) {
    test(`${slug}: the static system prompt stays within the char budget`, () => {
      const prompt = generateSystemPrompt({
        mode: getModeBySlug(slug) ?? getDefaultMode(),
        workspacePath: '/workspace',
        os: 'linux',
        // Worst case: the write-tool and worktree sections are both present.
        availableTools: ['read_file', 'write_to_file', 'commit_worktree', 'run_terminal_command', 'update_todo_list'] as any[],
      });
      assert.ok(
        prompt.length < STATIC_BUDGET,
        `${slug} static prompt is ${prompt.length} chars (budget ${STATIC_BUDGET}) — trim it, do not raise the budget`
      );
    });
  }

  test('the per-turn sections come after the static prefix (cacheable order)', () => {
    const prompt = generateSystemPrompt({
      mode: getDefaultMode(),
      workspacePath: '/workspace',
      os: 'linux',
      availableTools: ['read_file', 'write_to_file'] as any[],
      todos: '## Current To-do List (this session)\n\n- [ ] Ship it',
      memoryPrompt: '## User Memories\n\n- something',
    });
    const lastStatic = prompt.indexOf('## Output Format');
    const firstDynamic = prompt.indexOf('## Current To-do List');
    assert.ok(lastStatic > 0 && firstDynamic > 0, 'both sections present');
    assert.ok(lastStatic < firstDynamic, 'static sections precede the per-turn ones so prefix caching hits');
  });
});

suite('Memory tool wiring', () => {
  test('every writing mode enables the memory group, plan does not', () => {
    for (const mode of DEFAULT_MODES.filter((m) => m.slug !== 'plan')) {
      assert.ok(mode.toolGroups.includes('memory'), `${mode.slug} must expose the memory group`);
    }
    // Memory writes are in MUTATING_TOOLS, which plan mode blocks outright —
    // offering the group there would advertise tools that always error.
    const plan = DEFAULT_MODES.find((m) => m.slug === 'plan');
    assert.ok(plan && !plan.toolGroups.includes('memory'), 'plan must not offer mutating memory tools');
  });

  test('the memory group resolves to all five memory tools, delete included', () => {
    const tools = getToolsForMode(getDefaultMode());
    const expected = [
      'delete_memory',
      'list_workspace_memory',
      'read_workspace_memory',
      'set_memory',
      'write_workspace_memory',
    ];
    for (const name of expected) {
      assert.ok(tools.includes(name as any), `${name} is missing from the default mode`);
    }
    assert.deepStrictEqual([...TOOL_GROUP_MAP.memory].sort(), expected);
  });

  test('the prompt explains when to write and when to delete a memory', () => {
    const prompt = generateSystemPrompt({ mode: getDefaultMode(), workspacePath: '/tmp/ws', os: 'linux' });
    assert.ok(prompt.includes('delete_memory'), 'no guidance on retiring a memory');
    assert.ok(prompt.includes('write_workspace_memory'), 'no user-vs-workspace scope guidance');
    assert.ok(prompt.includes('Memory is for what outlives this task'), 'no memory guidance block');
  });
});

suite('Available Tools list', () => {
  const prompt = generateSystemPrompt({ mode: getDefaultMode(), workspacePath: '/tmp/ws', os: 'linux' } as any);
  const list = prompt.slice(prompt.indexOf('## Available Tools'), prompt.indexOf('## Tool Use Guidelines'));
  const tools = getToolsForMode(getDefaultMode());

  test('lists every tool the mode allows, exactly once each', () => {
    for (const tool of tools) {
      assert.strictEqual(
        list.split(`- **${tool}**`).length - 1,
        1,
        `${tool} must appear exactly once in the list`,
      );
    }
  });

  test('drops a label that only restates the tool name', () => {
    // "read_file — Read file" says the same thing twice; the schema sent in the
    // same request carries the real description, so the label is dead weight.
    assert.ok(list.includes('- **read_file**'), 'read_file is not listed');
    assert.ok(!list.includes('**read_file** —'), 'a restating label must be dropped');
  });

  test('keeps a label that adds a word the name does not have', () => {
    assert.ok(
      list.includes('- **set_memory** — Set user memory'),
      'the user-scope hint must survive the redundancy rule',
    );
  });
});
