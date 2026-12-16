/**
 * Parallel testing is the default for every project ADO Code generates.
 *
 * Why one module instead of a flag per template: the parallel flag and the
 * package that provides it must never drift apart. `pytest -n auto` without
 * `pytest-xdist` is a collection error, not a slow run, so the command, its
 * prerequisite and the way back all live in the same table here — and every
 * artifact derives from it: monorepo stack descriptors, the CI gate commands,
 * the standards block, the generated project AGENTS.md and the standalone
 * test-automation suite.
 *
 * The policy:
 *  - Suites are parallel *internally*, at the runner's own worker count. Only
 *    one suite runs at a time per terminal: fanning out across suites on top of
 *    the runner's workers oversubscribes the cores and buys nothing.
 *  - Tests therefore have to be order-independent: no shared mutable fixture,
 *    no fixed port, no test that only passes because another one ran first.
 *  - A single-worker flag is a diagnosis, never a committed default. A test that
 *    only passes serially shares state — fix the test, not the runner.
 *  - Browser suites use half the cores (Playwright's own default) because each
 *    worker owns a browser; `PW_WORKERS` overrides it, in CI as well.
 */

export type TestFamily = 'node' | 'python' | 'dotnet' | 'php';

/** Knobs the generated configs and docs quote. */
export const PARALLEL_TESTING = {
    /** Workers a browser suite gets by default — half the cores. */
    browserWorkers: '50%',
    /** Env override the generated Playwright config honours. */
    browserWorkersEnv: 'PW_WORKERS',
} as const;

/**
 * The flag that turns a family's test command parallel, when the runner does
 * not already do it on its own.
 *
 * `node` (vitest/jest/node:test) parallelises files out of the box, and xUnit
 * parallelises collections inside an assembly, so those families carry no flag:
 * a flag there would be decoration that reads like the thing doing the work.
 */
const PARALLEL_FLAG: Record<TestFamily, string> = {
    node: '',
    python: '-n auto',
    dotnet: '',
    php: '--parallel',
};

/** The package without which the flag above is an unknown option. */
const PARALLEL_PACKAGE: Partial<Record<TestFamily, string>> = {
    python: 'pytest-xdist',
    php: 'brianium/paratest',
};

/** How a family gets back to a single worker — debugging only. */
const SINGLE_WORKER: Record<TestFamily, string> = {
    node: '--maxWorkers=1',
    python: '-n 0',
    dotnet: '-m:1',
    php: 'drop --parallel',
};

// ---------------------------------------------------------------------------
// commands
// ---------------------------------------------------------------------------

/**
 * The parallel form of a test command.
 *
 * Idempotent: a command that already carries the flag comes back untouched, so
 * a caller may pass either a base command or an already-parallel one.
 */
export function parallelTestCommand(family: TestFamily, base: string): string {
    const flag = PARALLEL_FLAG[family];
    if (!flag || base.includes(flag)) {
        return base;
    }
    return `${base} ${flag}`;
}

/** Dev dependencies that must be declared for {@link parallelTestCommand} to run. */
export function parallelTestPackages(family: TestFamily): readonly string[] {
    const pkg = PARALLEL_PACKAGE[family];
    return pkg ? [pkg] : [];
}

/** The single-worker escape hatch for a family — for a diagnostic run only. */
export function singleWorkerCommand(family: TestFamily): string {
    return SINGLE_WORKER[family];
}

/**
 * Fan one command out over every matching directory, across all cores.
 *
 * Used by the CI gate for monorepos, where one test runner per service is the
 * only parallelism available: npm workspaces run sequentially, and a shell `for`
 * loop serialises a six-service repo down to its slowest service times six.
 * `xargs` still exits non-zero when any worker fails, so the gate stays red.
 */
export function parallelServiceFanout(pattern: string, command: string): string {
    return `printf '%s\\n' ${pattern} | xargs -P "$(nproc)" -I{} sh -c 'cd "{}" && ${command}'`;
}

// ---------------------------------------------------------------------------
// generated docs
// ---------------------------------------------------------------------------

/**
 * The rule a generated project (or its AGENTS.md) states about parallelism.
 *
 * Kept to one line on purpose: it lands in the managed block of AGENTS.md,
 * which has a 4,000-character budget the whole file has to fit into.
 */
export function parallelTestingRule(): string {
    return (
        'Tests run in parallel by default — keep them order-independent ' +
        '(own fixture, no fixed port, no order dependence). A single-worker run ' +
        'is diagnosis only: fix the shared state, do not commit the flag.'
    );
}

/** Why a family's default is what it is — one clause for the generated docs. */
export function parallelTestingNote(family: TestFamily): string {
    switch (family) {
        case 'python':
            return `pytest-xdist, one worker per core (${SINGLE_WORKER.python} to diagnose)`;
        case 'php':
            return `paratest, one process per core (${SINGLE_WORKER.php} to diagnose)`;
        case 'dotnet':
            return 'xUnit parallelises collections in-process; assemblies run in order';
        default:
            return `the runner parallelises files by default (${SINGLE_WORKER.node} to diagnose)`;
    }
}

/** The `pytest.ini_options` line that makes a bare `pytest` parallel. */
export const PYTEST_ADDOPTS_LINE = 'addopts = "-n auto"';
