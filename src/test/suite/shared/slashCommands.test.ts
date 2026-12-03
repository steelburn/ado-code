import * as assert from 'assert';
import { SLASH_COMMANDS, availableSlashCommands, parseSlashCommand } from '../../../shared/slashCommands';

/**
 * `/new-service` grows an existing microservices repo, so showing it in a repo
 * that cannot use it is a dead end: the autocomplete would offer a command whose
 * only possible answer is a warning. `availableSlashCommands()` is the single
 * gate — the webview dropdown and `/help` both read it.
 */
suite('slashCommands — microservices gating', () => {
  test('flags /new-service as microservices-only and nothing else', () => {
    const gated = SLASH_COMMANDS.filter(c => c.microservicesOnly).map(c => c.name);
    assert.deepStrictEqual(gated, ['new-service']);
  });

  test('hides /new-service when the workspace context is absent or false', () => {
    for (const ctx of [undefined, {}, { microservices: false }]) {
      const names = availableSlashCommands(ctx).map(c => c.name);
      assert.ok(!names.includes('new-service'), `offered in ${JSON.stringify(ctx)}`);
      assert.strictEqual(names.length, SLASH_COMMANDS.length - 1);
    }
  });

  test('offers /new-service in a microservices repo, in declaration order', () => {
    const all = availableSlashCommands({ microservices: true });
    assert.deepStrictEqual(all.map(c => c.name), SLASH_COMMANDS.map(c => c.name));
    assert.ok(all.some(c => c.name === 'new-service'));
  });

  test('never drops an un-gated command', () => {
    const offered = new Set(availableSlashCommands({ microservices: false }).map(c => c.name));
    for (const cmd of SLASH_COMMANDS.filter(c => !c.microservicesOnly)) {
      assert.ok(offered.has(cmd.name), `dropped ${cmd.name}`);
    }
  });

  // Hiding is an autocomplete decision, not a parser one: a typed command still
  // reaches the host, which explains itself instead of "unknown command".
  test('still parses a typed /new-service outside a microservices repo', () => {
    const parsed = parseSlashCommand('/new-service payments-api --kind api');
    assert.ok(parsed, 'expected a parsed command');
    assert.strictEqual(parsed!.command.name, 'new-service');
    assert.strictEqual(parsed!.args, 'payments-api --kind api');
  });
});
