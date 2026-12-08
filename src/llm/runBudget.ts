/**
 * Per-run cost and time ceiling for one agentic turn (AI-engineering roadmap #3).
 *
 * Iterations are capped (`act.toolBudget`) — money and wall-clock time were not.
 * A model that keeps calling tools *inside* its iteration budget can therefore
 * spend an unbounded amount of tokens, and a turn with slow tool calls can run
 * for an unbounded time. This class is the accounting half of that fix: the loop
 * charges every round-trip and then asks whether a ceiling has been crossed.
 *
 * The token count is an ESTIMATE, deliberately. The streaming providers do not
 * return per-response `usage`, and `tokenCounter` already prices a message array
 * for the context budget with the same heuristic — good enough to stop a runaway
 * run, and never used for billing. Time is plain wall clock for the run.
 *
 * A ceiling of zero (or an absent limit) means "no ceiling", so the feature is
 * opt-in and a default install behaves exactly as it did before.
 */

export type RunBudgetStopKind = 'tokens' | 'time';

/** Configured ceilings. Zero / negative / non-finite values mean "off". */
export interface RunBudgetLimits {
  maxTokens?: number;
  maxSeconds?: number;
}

/** The FIRST ceiling a run crossed. */
export interface RunBudgetStop {
  kind: RunBudgetStopKind;
  /** Tokens (kind 'tokens') or seconds, one decimal (kind 'time'). */
  used: number;
  limit: number;
}

export interface RunBudgetSnapshot {
  tokens: number;
  seconds: number;
  maxTokens: number;
  maxSeconds: number;
}

const OFF = 0;

/** Normalize a configured ceiling — anything unusable means "off", never "zero budget". */
function ceiling(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return OFF;
  }
  return value;
}

export class RunBudget {
  readonly maxTokens: number;
  readonly maxSeconds: number;
  private tokensUsed = 0;
  private readonly startedAt: number;

  /** `now` is injectable so the time ceiling is testable without sleeping. */
  constructor(limits: RunBudgetLimits = {}, private readonly now: () => number = Date.now) {
    this.maxTokens = ceiling(limits.maxTokens);
    this.maxSeconds = ceiling(limits.maxSeconds);
    this.startedAt = now();
  }

  /** True when at least one ceiling is configured. */
  get enabled(): boolean {
    return this.maxTokens > OFF || this.maxSeconds > OFF;
  }

  get tokens(): number {
    return this.tokensUsed;
  }

  get seconds(): number {
    return Math.max(0, (this.now() - this.startedAt) / 1000);
  }

  /**
   * Add what one round-trip cost. Negative or non-finite amounts are ignored so
   * a broken estimate can never stop a turn that is doing real work.
   */
  charge(inputTokens: number, outputTokens: number): void {
    const input = Number.isFinite(inputTokens) ? inputTokens : 0;
    const output = Number.isFinite(outputTokens) ? outputTokens : 0;
    const amount = input + output;
    if (amount > 0) {
      this.tokensUsed += Math.round(amount);
    }
  }

  /**
   * The ceiling this run has crossed, or undefined. Tokens are checked before
   * time: when both are crossed the token blow-out is the costlier failure and
   * the one worth naming in the conclusion.
   */
  check(): RunBudgetStop | undefined {
    if (this.maxTokens > OFF && this.tokensUsed >= this.maxTokens) {
      return { kind: 'tokens', used: this.tokensUsed, limit: this.maxTokens };
    }
    if (this.maxSeconds > OFF && this.seconds >= this.maxSeconds) {
      return { kind: 'time', used: Math.round(this.seconds * 10) / 10, limit: this.maxSeconds };
    }
    return undefined;
  }

  snapshot(): RunBudgetSnapshot {
    return {
      tokens: this.tokensUsed,
      seconds: Math.round(this.seconds * 10) / 10,
      maxTokens: this.maxTokens,
      maxSeconds: this.maxSeconds,
    };
  }
}

/** Human phrasing of a stop, for the turn's concluding message. */
export function describeRunBudgetStop(stop: RunBudgetStop): string {
  if (stop.kind === 'tokens') {
    return `the per-turn token ceiling (${stop.used.toLocaleString('en-US')} of ${stop.limit.toLocaleString('en-US')} estimated tokens)`;
  }
  return `the per-turn time ceiling (${stop.used}s of ${stop.limit}s)`;
}
