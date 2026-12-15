/**
 * query_workspace — the read-only workspace query script tool.
 *
 * These tests exercise the real spawn path: the sandbox runs in a child
 * process and every filesystem access is an RPC the PARENT resolves inside the
 * workspace root. That boundary is the security claim, so it is what is tested:
 * the script cannot reach a filesystem, cannot escape the root, cannot run
 * forever, and cannot flood the context.
 */

import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  runWorkspaceQuery,
  confineToWorkspace,
  QUERY_WORKSPACE_MAX_RESULT_CHARS,
  QUERY_WORKSPACE_TOOL_NAME,
} from '../../../llm/queryWorkspace';
import { createToolExecutor, createToolSchemas } from '../../../llm/tools';
import { domainOf, CORE_DOMAINS } from '../../../llm/tools/schemaGate';

function makeWorkspace(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ado-code-qw-'));
  fs.mkdirSync(path.join(root, 'src', 'deep'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'a.ts'), 'const a = 1;\n// TODO: first\nconst b = 2;\n');
  fs.writeFileSync(path.join(root, 'src', 'deep', 'b.ts'), 'export const c = 3;\n// TODO: second\n');
  fs.writeFileSync(path.join(root, 'notes.md'), 'TODO: write docs\n');
  fs.writeFileSync(path.join(root, 'binary.bin'), Buffer.from([0, 1, 2, 3, 0, 255, 254]));
  return root;
}

suite('query_workspace — path confinement (parent side)', () => {
  test('a path inside the workspace resolves', () => {
    const root = path.resolve('/ws');
    assert.strictEqual(confineToWorkspace(root, 'src/a.ts'), path.join(root, 'src', 'a.ts'));
    assert.strictEqual(confineToWorkspace(root, ''), root);
    assert.strictEqual(confineToWorkspace(root, undefined), root);
  });

  test('a path outside the workspace is refused', () => {
    const root = path.resolve('/ws');
    assert.strictEqual(confineToWorkspace(root, '../secrets.txt'), null);
    assert.strictEqual(confineToWorkspace(root, '/etc/passwd'), null);
    assert.strictEqual(confineToWorkspace(root, 'src/../../outside'), null);
  });

  test('a non-string path is refused', () => {
    const root = path.resolve('/ws');
    assert.strictEqual(confineToWorkspace(root, 42), null);
    assert.strictEqual(confineToWorkspace(root, { path: 'a' }), null);
  });
});

suite('query_workspace — the sandbox', () => {
  test('returns the value the script returns', async () => {
    const root = makeWorkspace();
    const result = await runWorkspaceQuery({
      workspaceRoot: root,
      script: 'const files = await listFiles({ pattern: "**/*.ts" }); return files.files;',
    });
    assert.strictEqual(result.ok, true);
    assert.deepStrictEqual(result.value, ['src/a.ts', 'src/deep/b.ts']);
  });

  test('grep fans out in ONE call and the script aggregates it', async () => {
    const root = makeWorkspace();
    const result = await runWorkspaceQuery({
      workspaceRoot: root,
      script: [
        'const { hits } = await grep({ regex: "TODO", flags: "i" });',
        'const byFile = {};',
        'for (const h of hits) { byFile[h.path] = (byFile[h.path] || 0) + 1; }',
        'return byFile;',
      ].join('\n'),
    });
    assert.strictEqual(result.ok, true);
    assert.deepStrictEqual(result.value, { 'notes.md': 1, 'src/a.ts': 1, 'src/deep/b.ts': 1 });
    assert.strictEqual(result.stats.filesScanned, 3, 'the binary file is skipped');
  });

  test('readFile honours a line range', async () => {
    const root = makeWorkspace();
    const result = await runWorkspaceQuery({
      workspaceRoot: root,
      script: 'return await readFile({ path: "src/a.ts", startLine: 2, endLine: 2 });',
    });
    assert.strictEqual(result.ok, true);
    assert.strictEqual((result.value as { text: string }).text, '// TODO: first');
  });

  test('the sandbox has no require, no process and no filesystem', async () => {
    const root = makeWorkspace();
    const result = await runWorkspaceQuery({
      workspaceRoot: root,
      script: 'return { req: typeof require, proc: typeof process, glob: typeof globalThis.process };',
    });
    assert.strictEqual(result.ok, true);
    assert.deepStrictEqual(result.value, { req: 'undefined', proc: 'undefined', glob: 'undefined' });
  });

  test('a path outside the workspace is refused by the parent', async () => {
    const root = makeWorkspace();
    const result = await runWorkspaceQuery({
      workspaceRoot: root,
      script: 'return await readFile({ path: "../../../etc/passwd" });',
    });
    assert.strictEqual(result.ok, false);
    assert.ok(/outside the workspace/i.test(result.error ?? ''));
  });

  test('a throwing script is reported, not crashed', async () => {
    const root = makeWorkspace();
    const result = await runWorkspaceQuery({ workspaceRoot: root, script: 'throw new Error("boom");' });
    assert.strictEqual(result.ok, false);
    assert.ok(/boom/.test(result.error ?? ''));
    assert.ok(/"ok":false/.test(result.text));
  });

  test('a script that never finishes is killed at the timeout', async () => {
    const root = makeWorkspace();
    const result = await runWorkspaceQuery({ workspaceRoot: root, script: 'while (true) {}', timeoutMs: 1_200 });
    assert.strictEqual(result.ok, false);
    assert.ok(/timed out/i.test(result.error ?? ''));
  });

  test('a non-JSON return value is reported', async () => {
    const root = makeWorkspace();
    const result = await runWorkspaceQuery({ workspaceRoot: root, script: 'return 1n;' });
    assert.strictEqual(result.ok, false);
    assert.ok(/JSON-serializable/i.test(result.error ?? ''));
  });

  test('a circular return value is reported', async () => {
    const root = makeWorkspace();
    const result = await runWorkspaceQuery({
      workspaceRoot: root,
      script: 'const a = {}; a.self = a; return a;',
    });
    assert.strictEqual(result.ok, false);
    assert.ok(/JSON-serializable/i.test(result.error ?? ''));
  });

  test('a huge result is capped', async () => {
    const root = makeWorkspace();
    const result = await runWorkspaceQuery({
      workspaceRoot: root,
      script: 'return "x".repeat(200000);',
      maxResultChars: 500,
    });
    assert.strictEqual(result.ok, true);
    assert.ok(result.text.length < 1200, `capped (${result.text.length} chars)`);
    assert.ok(/truncated/.test(result.text));
  });

  test('the default cap keeps a result inside the tool-output budget', async () => {
    const root = makeWorkspace();
    const result = await runWorkspaceQuery({ workspaceRoot: root, script: 'return "y".repeat(100000);' });
    assert.ok(result.text.length <= QUERY_WORKSPACE_MAX_RESULT_CHARS + 200, `capped (${result.text.length})`);
  });

  test('log() output comes back with the value', async () => {
    const root = makeWorkspace();
    const result = await runWorkspaceQuery({
      workspaceRoot: root,
      script: 'log("scanned", 3, { a: 1 }); console.log("second"); return 42;',
    });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.value, 42);
    assert.deepStrictEqual(result.logs, ['scanned 3 {"a":1}', 'second']);
  });

  test('a bad regex is reported as a tool error, not a crash', async () => {
    const root = makeWorkspace();
    const result = await runWorkspaceQuery({
      workspaceRoot: root,
      script: 'return await grep({ regex: "([a-" });',
    });
    assert.strictEqual(result.ok, false);
    assert.ok(/bad regex/i.test(result.error ?? ''));
  });

  test('reads and bytes are counted so the cost is visible', async () => {
    const root = makeWorkspace();
    const result = await runWorkspaceQuery({
      workspaceRoot: root,
      script: 'await listFiles({}); const r = await readFile({ path: "notes.md" }); return r.text.length;',
    });
    assert.ok(result.stats.rpcCalls >= 2);
    assert.ok(result.stats.bytesScanned > 0);
    assert.ok(result.stats.elapsedMs >= 0);
  });
});


// ---------------------------------------------------------------------------
// Tool contract — registration, advertisement, setting and executor wiring.
// The suites above prove the sandbox boundary; these prove the tool around it.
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

/** Point the (stubbed) workspace at `root` for the duration of `body`. */
async function withWorkspaceRoot(root: string | undefined, body: () => Promise<void>): Promise<void> {
  const workspace = vscode.workspace as unknown as { workspaceFolders?: unknown };
  const previous = workspace.workspaceFolders;
  workspace.workspaceFolders = root === undefined
    ? undefined
    : [{ uri: vscode.Uri.file(root), name: 'ws', index: 0 }];
  try {
    await body();
  } finally {
    workspace.workspaceFolders = previous;
  }
}

/** Set `tools.<flag>` for the duration of `body`, then clear it again. */
async function withToolSetting(flag: string, value: boolean, body: () => Promise<void>): Promise<void> {
  const config = vscode.workspace.getConfiguration('adoCode');
  await config.update(flag, value);
  try {
    await body();
  } finally {
    await config.update(flag, undefined as unknown as boolean);
  }
}

function makeExecutor(
  mode: 'inline' | 'plan' | 'act' = 'act',
  hooks: { onApprove?: () => Promise<boolean> } = {},
): ReturnType<typeof createToolExecutor> {
  const executor = createToolExecutor(stubServices(), {} as any, {
    onApprove: hooks.onApprove ?? (async () => true),
    onUpdateState: async () => {},
    onDelegate: async () => 'ok',
  });
  executor.setMode(mode);
  return executor;
}

suite('query_workspace — tool contract', () => {
  let root: string;
  setup(() => { root = makeWorkspace(); });
  teardown(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ } });

  test('is registered in the catalogue and requires a script', () => {
    const tool = createToolSchemas().find(t => t.name === QUERY_WORKSPACE_TOOL_NAME);
    assert.ok(tool, 'query_workspace must be advertised in the tool catalogue');
    const params = tool!.parameters as { required?: string[]; properties?: Record<string, unknown> };
    assert.deepStrictEqual(params.required, ['script']);
    assert.ok(params.properties && 'timeout_ms' in params.properties, 'timeout_ms is tunable');
    assert.ok(/read-only/i.test(tool!.description), 'the description must state that it cannot mutate');
    assert.ok(/confined to the workspace/i.test(tool!.description));
  });

  test('lives in the core files domain, so lazy schemas never defer it', () => {
    assert.strictEqual(domainOf(QUERY_WORKSPACE_TOOL_NAME), 'files');
    assert.ok(CORE_DOMAINS.includes('files' as never), 'files is a core domain');
  });

  test('the executor runs the program and returns { ok, value, logs }', async () => {
    await withWorkspaceRoot(root, async () => {
      const raw = await makeExecutor().execute(QUERY_WORKSPACE_TOOL_NAME, {
        script: 'const { hits } = await grep({ regex: "TODO" }); return { files: hits.map(h => h.path).sort() };',
      });
      const parsed = JSON.parse(raw);
      assert.strictEqual(parsed.ok, true);
      assert.deepStrictEqual(parsed.value.files, ['notes.md', 'src/a.ts', 'src/deep/b.ts']);
      assert.ok(Array.isArray(parsed.logs));
    });
  });

  test('a missing or blank script is a JSON error, never a throw', async () => {
    await withWorkspaceRoot(root, async () => {
      const executor = makeExecutor();
      for (const args of [{}, { script: '   ' }, { script: 42 }]) {
        const parsed = JSON.parse(await executor.execute(QUERY_WORKSPACE_TOOL_NAME, args as any));
        assert.strictEqual(parsed.error, 'script is required');
      }
    });
  });

  test('no workspace folder open is reported as an error', async () => {
    await withWorkspaceRoot(undefined, async () => {
      const parsed = JSON.parse(await makeExecutor().execute(QUERY_WORKSPACE_TOOL_NAME, { script: 'return 1;' }));
      assert.strictEqual(parsed.error, 'no workspace folder is open');
    });
  });

  test('a runaway program is killed and reported, not hung', async () => {
    await withWorkspaceRoot(root, async () => {
      const parsed = JSON.parse(await makeExecutor().execute(QUERY_WORKSPACE_TOOL_NAME, {
        script: 'while (true) {}',
        timeout_ms: 400,
      }));
      assert.strictEqual(parsed.ok, false);
      assert.ok(/timed out/i.test(String(parsed.error)), `expected a timeout, got: ${parsed.error}`);
    });
  });

  test('a huge return value is capped before it reaches the model', async () => {
    await withWorkspaceRoot(root, async () => {
      const raw = await makeExecutor().execute(QUERY_WORKSPACE_TOOL_NAME, {
        script: `return "x".repeat(${QUERY_WORKSPACE_MAX_RESULT_CHARS * 3});`,
      });
      assert.ok(raw.length <= QUERY_WORKSPACE_MAX_RESULT_CHARS + 500,
        `result was not capped: ${raw.length} chars`);
    });
  });

  test('plan mode runs it without a consent prompt (it is read-only)', async () => {
    await withWorkspaceRoot(root, async () => {
      let asked = 0;
      const executor = makeExecutor('plan', { onApprove: async () => { asked++; return true; } });
      const parsed = JSON.parse(await executor.execute(QUERY_WORKSPACE_TOOL_NAME, { script: 'return 1;' }));
      assert.strictEqual(parsed.ok, true);
      assert.strictEqual(asked, 0, 'a read-only script must not raise a consent card');
    });
  });

  test('adoCode.tools.queryWorkspace = false removes it everywhere', async () => {
    await withWorkspaceRoot(root, async () => {
      await withToolSetting('tools.queryWorkspace', false, async () => {
        const executor = makeExecutor();
        assert.ok(!executor.tools.map(t => t.name).includes(QUERY_WORKSPACE_TOOL_NAME),
          'a disabled tool must not be advertised');
        const parsed = JSON.parse(await executor.execute(QUERY_WORKSPACE_TOOL_NAME, { script: 'return 1;' }));
        assert.ok(/disabled/i.test(String(parsed.error)), `expected a disabled error, got: ${parsed.error}`);
      });
    });
  });

  test('with the setting on (the default) the tool is advertised', () => {
    const executor = makeExecutor();
    assert.ok(executor.tools.map(t => t.name).includes(QUERY_WORKSPACE_TOOL_NAME));
  });
});
