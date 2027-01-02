import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { createHandlerMap } from '../../../webview/handlers';
import { NON_CHAT_MESSAGES, type HostContext } from '../../../webview/handlers/types';

// L1 — the chat message dispatch table.
//
// The switch that used to live in `handleWebviewMessage` is a map now, and the
// map is typed total over `WebviewToExtensionMessage`, so forgetting a handler
// is a compile error. What the compiler cannot see is the source of truth: the
// union in messages.ts. These tests read it and check the map against it, so a
// message type added on the wire with no handler — or a `NON_CHAT_MESSAGES`
// entry that is in fact handled — fails here as well.

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const MESSAGES_TS = path.join(REPO_ROOT, 'src', 'shared', 'messages.ts');

/** Every `type: '…'` literal in the `WebviewToExtensionMessage` union. */
function declaredMessageTypes(): string[] {
  const lines = fs.readFileSync(MESSAGES_TS, 'utf8').split(/\r?\n/);
  const start = lines.findIndex(l => /^export type WebviewToExtensionMessage\b/.test(l));
  assert.ok(start >= 0, 'WebviewToExtensionMessage is not declared in messages.ts');
  let end = start + 1;
  while (end < lines.length && !/^export /.test(lines[end])) end++;
  const block = lines.slice(start, end);
  const joined = block.join(' ');
  const found = [...joined.matchAll(/type:\s*'([^']+)'/g)].map(m => m[1]);
  assert.ok(found.length > 0, 'no message types parsed out of the union');

  // Some arms are a bare type name declared in a sibling module
  // (`| EnterPortalRequestMessage`) rather than an inline object literal.
  for (const line of block) {
    const ref = /^\s*\|\s*([A-Z][A-Za-z0-9]*)\s*;?\s*$/.exec(line);
    if (!ref) continue;
    found.push(...literalsOfType(ref[1]));
  }
  return [...new Set(found)];
}

/** Resolve a referenced arm: the `type: '…'` literal of a named type in src/shared. */
function literalsOfType(name: string): string[] {
  const dir = path.join(REPO_ROOT, 'src', 'shared');
  for (const file of fs.readdirSync(dir)) {
    if (!file.endsWith('.ts')) continue;
    const source = fs.readFileSync(path.join(dir, file), 'utf8');
    const at = source.search(new RegExp(`export (?:interface|type) ${name}\\b`));
    if (at < 0) continue;
    // The declaration's own `type:` is the first one in its body — the next
    // `export` starts the sibling message, which has a literal of its own.
    const rest = source.slice(at);
    const nextExport = rest.slice(1).search(/^export /m);
    const body = nextExport < 0 ? rest : rest.slice(0, nextExport + 1);
    const literal = /type:\s*'([^']+)'/.exec(body);
    assert.ok(literal, `${name} in ${file} declares no type literal`);
    return [literal![1]];
  }
  assert.fail(`union arm ${name} is not declared under src/shared`);
}

suite('L1 — chat message handlers', () => {
  // The handlers only touch the host when they run, so an empty object is
  // enough to build the map.
  const map = createHandlerMap({} as HostContext);
  const handled = Object.keys(map);
  const declared = declaredMessageTypes();
  const optedOut = [...NON_CHAT_MESSAGES] as string[];

  test('every handler is a function, and no key is registered twice', () => {
    for (const [key, handler] of Object.entries(map)) {
      assert.strictEqual(typeof handler, 'function', `${key} is not a function`);
    }
    assert.strictEqual(new Set(handled).size, handled.length, 'duplicate handler keys');
  });

  test('every wire type is either handled or explicitly opted out', () => {
    const missing = declared.filter(t => !handled.includes(t) && !optedOut.includes(t));
    assert.deepStrictEqual(missing, [], `message types with no handler: ${missing.join(', ')}`);
  });

  test('no handler exists for a type that was opted out, or for a type that is not on the wire', () => {
    const overlap = handled.filter(t => optedOut.includes(t));
    assert.deepStrictEqual(overlap, [], `handled but listed in NON_CHAT_MESSAGES: ${overlap.join(', ')}`);

    const stale = handled.filter(t => !declared.includes(t));
    assert.deepStrictEqual(stale, [], `handlers for types that are not in the union: ${stale.join(', ')}`);
  });

  test('the split between chat and non-chat messages is complete and has no duplicates', () => {
    assert.strictEqual(new Set(optedOut).size, optedOut.length, 'duplicate NON_CHAT_MESSAGES entry');
    const covered = [...new Set([...handled, ...optedOut])].sort();
    assert.deepStrictEqual(covered, [...new Set(declared)].sort());
  });
});
