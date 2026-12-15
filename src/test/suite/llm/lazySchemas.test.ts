/**
 * Lazy (deferred) tool schema loading.
 *
 * The gate is a pure data structure, so most of these tests never build an
 * executor; the last group pins the executor contract: the advertised set
 * narrows, `load_tool_schemas` promotes for the rest of the session, and the
 * gate never changes what gateTool() allows to RUN.
 */

import * as assert from 'assert';
import * as vscode from 'vscode';
import { createToolExecutor } from '../../../llm/tools';
import {
  SchemaGate,
  CORE_DOMAINS,
  DOMAIN_TOOLS,
  LOAD_TOOL_SCHEMAS,
  LOAD_TOOL_SCHEMAS_TOOL,
  domainOf,
  isDomainName,
  knownToolNames,
} from '../../../llm/tools/schemaGate';
import { LlmTool } from '../../../llm/types';

function stubSchemas(): LlmTool[] {
  return knownToolNames().map(name => ({
    name,
    description: `stub ${name}`,
    parameters: { type: 'object', properties: {} },
  }));
}

function names(tools: LlmTool[]): string[] {
  return tools.map(t => t.name);
}

suite('SchemaGate — pure', () => {
  test('core domains are advertised without being loaded', () => {
    const gate = new SchemaGate();
    assert.ok(gate.isAdvertised('read_file'), 'files are core');
    assert.ok(gate.isAdvertised('update_todo_list'), 'the to-do list is core');
    assert.ok(!gate.isAdvertised('build_documentation'), 'docs are deferred');
    assert.ok(!gate.isAdvertised('get_work_items'), 'ADO is deferred');
  });

  test('advertised() keeps catalogue order and drops what is deferred', () => {
    const gate = new SchemaGate();
    const schemas = stubSchemas();
    const advertised = names(gate.advertised(schemas));
    assert.ok(advertised.includes('read_file'));
    assert.ok(!advertised.includes('add_service'));
    // order preserved relative to the catalogue
    const expected = names(schemas).filter(n => gate.isAdvertised(n));
    assert.deepStrictEqual(advertised, expected);
  });

  test('loading a tool name promotes exactly that tool', () => {
    const gate = new SchemaGate();
    const result = gate.load(['build_documentation']);
    assert.deepStrictEqual(result.loaded, ['build_documentation']);
    assert.deepStrictEqual(result.unknown, []);
    assert.ok(gate.isAdvertised('build_documentation'));
    assert.ok(!gate.isAdvertised('list_doc_templates'), 'the rest of the group stays deferred');
  });

  test('loading a domain promotes every tool in it', () => {
    const gate = new SchemaGate();
    const result = gate.load(['ado']);
    assert.deepStrictEqual(result.loaded.slice().sort(), [...DOMAIN_TOOLS.ado].sort());
    for (const tool of DOMAIN_TOOLS.ado) {
      assert.ok(gate.isAdvertised(tool), `${tool} advertised`);
    }
  });

  test('a second load reports alreadyLoaded instead of re-promoting', () => {
    const gate = new SchemaGate();
    gate.load(['docs']);
    const again = gate.load(['docs', 'build_documentation']);
    assert.deepStrictEqual(again.loaded, []);
    assert.ok(again.alreadyLoaded.includes('build_documentation'));
  });

  test('unknown entries are reported, never promoted', () => {
    const gate = new SchemaGate();
    const result = gate.load(['definitely_not_a_tool']);
    assert.deepStrictEqual(result.loaded, []);
    assert.deepStrictEqual(result.unknown, ['definitely_not_a_tool']);
  });

  test('a tool missing from the domain table is never hidden', () => {
    // A future or MCP-added tool must not vanish because the table predates it.
    const gate = new SchemaGate();
    assert.strictEqual(domainOf('some_mcp_tool'), undefined);
    assert.ok(gate.isAdvertised('some_mcp_tool'));
  });

  test('deferredCatalogue groups what is still withheld', () => {
    const gate = new SchemaGate();
    const catalogue = gate.deferredCatalogue(stubSchemas());
    assert.deepStrictEqual(Object.keys(catalogue).sort(), [
      'ado', 'agents', 'checkpoint', 'docs', 'git', 'memory', 'services', 'skills', 'terminal',
    ]);
    assert.deepStrictEqual(catalogue.docs!.slice().sort(), ['build_documentation', 'list_doc_templates']);
    // loading a group removes it from the catalogue
    gate.load(['docs']);
    assert.strictEqual(gate.deferredCatalogue(stubSchemas()).docs, undefined);
  });

  test('initiallyLoaded seeds the promotion set (narrowed executors)', () => {
    const gate = new SchemaGate(CORE_DOMAINS, ['add_service']);
    assert.ok(gate.isAdvertised('add_service'));
    assert.deepStrictEqual(gate.loadedNames(), ['add_service']);
  });

  test('reset() clears promotions', () => {
    const gate = new SchemaGate();
    gate.load(['ado']);
    gate.reset();
    assert.ok(!gate.isAdvertised('get_work_items'));
  });

  test('the meta-tool schema explains the protocol and needs no arguments', () => {
    assert.strictEqual(LOAD_TOOL_SCHEMAS_TOOL.name, LOAD_TOOL_SCHEMAS);
    assert.ok(/next request/i.test(LOAD_TOOL_SCHEMAS_TOOL.description),
      'the description must say a promoted tool appears in the NEXT request');
    assert.ok(/domains/.test(LOAD_TOOL_SCHEMAS_TOOL.description));
    const params = LOAD_TOOL_SCHEMAS_TOOL.parameters as { required?: string[] };
    assert.strictEqual(params.required, undefined, 'both parameters are optional');
  });

  test('domain names and tool names never collide', () => {
    for (const domain of Object.keys(DOMAIN_TOOLS)) {
      assert.ok(isDomainName(domain));
      assert.strictEqual(domainOf(domain), undefined, `${domain} must not also be a tool name`);
    }
  });
});

// ---------------------------------------------------------------------------
// Executor contract
// ---------------------------------------------------------------------------

function stubServices(): any {
  return {
    ado: {
      getWorkItemsAssignedTo: async () => [],
      getWorkItemWithDiscussion: async () => ({ detail: { id: 1, fields: {} }, comments: [] }),
      getWorkItemsByIds: async () => [],
      getComments: async () => [],
      updateWorkItem: async () => ({}),
      addComment: async () => ({ id: 1 }),
    },
    git: {},
    changelog: {},
    skills: { executeSkill: async () => ({ success: true, output: '' }) },
  };
}

function makeExecutor(mode: 'inline' | 'plan' | 'act' | 'yolo' = 'act'): ReturnType<typeof createToolExecutor> {
  const executor = createToolExecutor(
    stubServices(),
    {} as any,
    { onApprove: async () => true, onUpdateState: async () => {}, onDelegate: async () => 'ok' },
  );
  executor.setMode(mode);
  return executor;
}

/** Run `body` with lazy schemas on (the default) and restore the setting. */
async function withLazySchemas(body: () => void | Promise<void>): Promise<void> {
  const config = vscode.workspace.getConfiguration('adoCode');
  await config.update('tools.lazySchemas', true);
  try {
    await body();
  } finally {
    await config.update('tools.lazySchemas', undefined as unknown as boolean);
  }
}

suite('Lazy tool schemas — executor', () => {
  test('only core tools plus the meta-tool are advertised at first', async () => {
    await withLazySchemas(() => {
      const advertised = makeExecutor('act').tools.map(t => t.name);
      assert.ok(advertised.includes('read_file'));
      assert.ok(advertised.includes('update_todo_list'));
      assert.ok(advertised.includes(LOAD_TOOL_SCHEMAS));
      assert.ok(!advertised.includes('build_documentation'));
      assert.ok(!advertised.includes('run_terminal_command'));
    });
  });

  test('load_tool_schemas promotes a tool for the rest of the session', async () => {
    await withLazySchemas(async () => {
      const executor = makeExecutor('act');
      const before = executor.tools.map(t => t.name);
      assert.ok(!before.includes('build_documentation'));

      const raw = await executor.execute(LOAD_TOOL_SCHEMAS, { tools: ['build_documentation'] });
      const result = JSON.parse(raw);
      assert.deepStrictEqual(result.loaded, ['build_documentation']);

      const after = executor.tools.map(t => t.name);
      assert.ok(after.includes('build_documentation'), 'advertised from the next request on');
      // the rest of the docs group is still withheld
      assert.ok(!after.includes('list_doc_templates'));
    });
  });

  test('load_tool_schemas with a domain promotes the whole group', async () => {
    await withLazySchemas(async () => {
      const executor = makeExecutor('act');
      await executor.execute(LOAD_TOOL_SCHEMAS, { domains: ['ado'] });
      const after = executor.tools.map(t => t.name);
      for (const tool of DOMAIN_TOOLS.ado) {
        assert.ok(after.includes(tool), `${tool} advertised`);
      }
    });
  });

  test('load_tool_schemas with no arguments lists what is deferred', async () => {
    await withLazySchemas(async () => {
      const executor = makeExecutor('act');
      const result = JSON.parse(await executor.execute(LOAD_TOOL_SCHEMAS, {}));
      assert.ok(result.deferred, 'a catalogue is returned');
      assert.deepStrictEqual(result.deferred.docs.slice().sort(), ['build_documentation', 'list_doc_templates']);
      assert.ok(Array.isArray(result.promoted));
    });
  });

  test('the gate changes advertisement only — gateTool still blocks', async () => {
    await withLazySchemas(async () => {
      const executor = makeExecutor('plan');
      // Promoting a mutating tool must NOT make it callable in plan mode.
      await executor.execute(LOAD_TOOL_SCHEMAS, { domains: ['ado'] });
      const raw = await executor.execute('update_work_item_state', { id: 1, state: 'Done' });
      const result = JSON.parse(raw);
      assert.ok(result.error, 'plan mode still blocks mutating tools');
      assert.ok(/not read-only and not allowed in plan mode/i.test(result.error));
    });
  });

  test('plan mode still offers load_tool_schemas', async () => {
    await withLazySchemas(() => {
      const advertised = makeExecutor('plan').tools.map(t => t.name);
      assert.ok(advertised.includes(LOAD_TOOL_SCHEMAS));
      assert.ok(advertised.includes('read_file'));
    });
  });

  test('with lazy schemas off every tool is advertised and the meta-tool is gone', async () => {
    const config = vscode.workspace.getConfiguration('adoCode');
    await config.update('tools.lazySchemas', false);
    try {
      const advertised = makeExecutor('act').tools.map(t => t.name);
      assert.ok(advertised.includes('build_documentation'));
      assert.ok(advertised.includes('run_terminal_command'));
      assert.ok(!advertised.includes(LOAD_TOOL_SCHEMAS), 'nothing to load when everything is sent');
      const result = JSON.parse(await makeExecutor('act').execute(LOAD_TOOL_SCHEMAS, { domains: ['docs'] }));
      assert.ok(/lazy tool schemas are off/i.test(result.error));
    } finally {
      await config.update('tools.lazySchemas', undefined as unknown as boolean);
    }
  });

  test('a narrowed executor starts with its allowlist promoted', async () => {
    await withLazySchemas(() => {
      const executor = createToolExecutor(
        stubServices(),
        {} as any,
        { onApprove: async () => true, onUpdateState: async () => {}, allowedTools: ['read_file', 'list_workspace_memory'] },
      );
      const advertised = executor.tools.map(t => t.name);
      assert.ok(advertised.includes('read_file'));
      assert.ok(advertised.includes('list_workspace_memory'), 'the allowlist is advertised even though memory is deferred');
    });
  });
});
