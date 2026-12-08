import * as assert from 'assert';
import { RunBudget, describeRunBudgetStop } from '../../../llm/runBudget';

/** A clock we can move by hand — the time ceiling must be testable without sleeping. */
function clock(start = 1_000) {
  let now = start;
  return { now: () => now, advance: (ms: number) => { now += ms; } };
}

suite('RunBudget — per-run cost and time ceiling', () => {
  test('no ceiling configured means the run is never stopped', () => {
    const budget = new RunBudget({});
    budget.charge(5_000_000, 5_000_000);
    assert.strictEqual(budget.enabled, false);
    assert.strictEqual(budget.check(), undefined);
  });

  test('tokens accumulate across round-trips', () => {
    const budget = new RunBudget({ maxTokens: 1_000 });
    budget.charge(400, 100);
    budget.charge(300, 50);
    assert.strictEqual(budget.tokens, 850);
    assert.strictEqual(budget.check(), undefined);
  });

  test('the token ceiling stops the run once it is reached, not only when exceeded', () => {
    const budget = new RunBudget({ maxTokens: 1_000 });
    budget.charge(600, 400);
    assert.deepStrictEqual(budget.check(), { kind: 'tokens', used: 1_000, limit: 1_000 });
  });

  test('the time ceiling reads the injected clock', () => {
    const c = clock();
    const budget = new RunBudget({ maxSeconds: 30 }, c.now);
    assert.strictEqual(budget.check(), undefined);
    c.advance(29_000);
    assert.strictEqual(budget.check(), undefined);
    c.advance(1_000);
    assert.deepStrictEqual(budget.check(), { kind: 'time', used: 30, limit: 30 });
  });

  test('tokens are reported before time when both ceilings were crossed', () => {
    const c = clock();
    const budget = new RunBudget({ maxTokens: 100, maxSeconds: 1 }, c.now);
    budget.charge(100, 0);
    c.advance(5_000);
    assert.strictEqual(budget.check()?.kind, 'tokens');
  });

  test('a malformed ceiling means "off", never a zero budget', () => {
    for (const bad of [-100, Number.NaN, Number.POSITIVE_INFINITY]) {
      const budget = new RunBudget({ maxTokens: bad, maxSeconds: bad });
      assert.strictEqual(budget.enabled, false, `ceiling ${String(bad)} must disable the check`);
      budget.charge(10, 10);
      assert.strictEqual(budget.check(), undefined);
    }
  });

  test('a non-finite or negative charge cannot stop a turn', () => {
    const budget = new RunBudget({ maxTokens: 100 });
    budget.charge(Number.NaN, Number.POSITIVE_INFINITY);
    budget.charge(-50, -50);
    assert.strictEqual(budget.tokens, 0);
    assert.strictEqual(budget.check(), undefined);
  });

  test('snapshot reports what was spent in both currencies', () => {
    const c = clock();
    const budget = new RunBudget({ maxTokens: 1_000, maxSeconds: 60 }, c.now);
    budget.charge(700, 300);
    c.advance(2_450);
    assert.deepStrictEqual(budget.snapshot(), {
      tokens: 1_000,
      seconds: 2.5,
      maxTokens: 1_000,
      maxSeconds: 60,
    });
  });

  test('describeRunBudgetStop names the ceiling and both numbers', () => {
    const tokens = describeRunBudgetStop({ kind: 'tokens', used: 120_000, limit: 100_000 });
    assert.ok(tokens.includes('token ceiling'), tokens);
    assert.ok(tokens.includes('120,000') && tokens.includes('100,000'), tokens);
    const time = describeRunBudgetStop({ kind: 'time', used: 90, limit: 90 });
    assert.ok(time.includes('time ceiling'), time);
    assert.ok(time.includes('90s'), time);
  });
});
