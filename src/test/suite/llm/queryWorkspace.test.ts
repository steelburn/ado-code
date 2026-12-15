/**
 * query_workspace — the read-only workspace query script (prototype).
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
import {
  runWorkspaceQuery,
  confineToWorkspace,
  QUERY_WORKSPACE_MAX_RESULT_CHARS,
} from '../../../llm/queryWorkspace';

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
