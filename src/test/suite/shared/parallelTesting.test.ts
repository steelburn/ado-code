import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import {
    PARALLEL_TESTING,
    PYTEST_ADDOPTS_LINE,
    parallelServiceFanout,
    parallelTestCommand,
    parallelTestPackages,
    parallelTestingNote,
    parallelTestingRule,
    singleWorkerCommand,
} from '../../../shared/parallelTesting';
import { familyCommands, planCiWorkflow } from '../../../shared/deliveryArtifacts';
import { planMonorepoTree } from '../../../shared/monorepoStacks';
import { scaffoldTestAutomationSuite, TestAutomationOptions } from '../../../shared/testAutomationSuite';
import { planStandardsAgentsMd } from '../../../shared/standardsArtifacts';
import { buildAgentsMdContent } from '../../../webview/agentsMd';
import { makeScratchDir } from '../utils/scratchDir';

const roots: string[] = [];

suiteTeardown(() => {
    for (const root of roots) {
        try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
    }
});

const suiteFiles = (options: TestAutomationOptions = {}): Record<string, string> => {
    const files: Record<string, string> = {};
    for (const file of scaffoldTestAutomationSuite(options).files) {
        files[file.path] = file.content;
    }
    return files;
};

const monoBase = (overrides: Record<string, unknown> = {}) =>
    ({
        projectName: 'demo',
        description: 'Demo',
        version: '0.1.0',
        services: ['orders'],
        gateway: 'gateway',
        broker: 'none',
        sharedPackage: false,
        containerization: true,
        k8s: false,
        ...overrides,
    }) as never;

suite('Parallel testing is the default', () => {
    // ── the policy table ────────────────────────────────────────────────────

    test('a family with a flag gets it exactly once', () => {
        assert.strictEqual(parallelTestCommand('python', 'pytest'), 'pytest -n auto');
        assert.strictEqual(parallelTestCommand('php', 'php artisan test'), 'php artisan test --parallel');
        // Idempotent: an already-parallel command is not doubled up.
        assert.strictEqual(parallelTestCommand('python', 'pytest -n auto'), 'pytest -n auto');
        assert.strictEqual(parallelTestCommand('php', 'php artisan test --parallel'), 'php artisan test --parallel');
    });

    test('runners that already parallelise carry no flag', () => {
        // A flag there would look like the thing doing the work while doing nothing.
        assert.strictEqual(parallelTestCommand('node', 'npm test'), 'npm test');
        assert.strictEqual(parallelTestCommand('dotnet', 'dotnet test'), 'dotnet test');
    });

    test('every flag comes with the package that provides it', () => {
        assert.deepStrictEqual(parallelTestPackages('python'), ['pytest-xdist']);
        assert.deepStrictEqual(parallelTestPackages('php'), ['brianium/paratest']);
        assert.deepStrictEqual(parallelTestPackages('node'), []);
        assert.deepStrictEqual(parallelTestPackages('dotnet'), []);
    });

    test('every family has a documented way back to one worker', () => {
        for (const family of ['node', 'python', 'dotnet', 'php'] as const) {
            assert.ok(singleWorkerCommand(family).length > 0, `${family} has no escape hatch`);
            assert.ok(parallelTestingNote(family).length > 0, `${family} has no note`);
        }
    });

    test('the browser default is parallel in CI too, with an env override', () => {
        assert.strictEqual(PARALLEL_TESTING.browserWorkers, '50%');
        assert.strictEqual(PARALLEL_TESTING.browserWorkersEnv, 'PW_WORKERS');
    });

    test('the fan-out stays one shell line and still reports a failure', () => {
        const line = parallelServiceFanout('services/*/', 'npm test --if-present');
        assert.ok(!line.includes('\n'), 'must stay a single YAML scalar');
        assert.ok(line.includes('xargs -P'), 'fans out across cores');
        // xargs exits 120/123 when a worker fails — the gate stays red.
        assert.ok(!/continue-on-error|\|\|\s*true/.test(line), 'a failing service must fail the gate');
    });

    // ── CI gate ─────────────────────────────────────────────────────────────

    test('the python gate runs pytest in parallel and installs xdist', () => {
        const ci = planCiWorkflow({ family: 'python', services: ['gateway'], k8s: false });
        assert.ok(ci.includes('run: pytest services -q -n auto'));
        assert.ok(ci.includes('pytest-xdist'), 'the flag without its package is a collection error');
    });

    test('the php and node gates fan out one process per service', () => {
        for (const family of ['php', 'node'] as const) {
            const cmds = familyCommands(family).test;
            assert.ok(cmds.some((c) => c.includes('xargs -P')), `${family} still runs services serially`);
        }
        assert.ok(familyCommands('php').test[0].includes('php artisan test --parallel'));
    });

    // ── generated monorepo ──────────────────────────────────────────────────

    test('the python monorepo declares xdist and pins the default in pytest options', () => {
        const tree: Record<string, string> = planMonorepoTree('python', monoBase());
        const pyproject = tree['pyproject.toml'];
        assert.ok(pyproject, 'no root pyproject was planned');
        assert.ok(pyproject.includes('"pytest-xdist'), 'the parallel default has no provider');
        assert.ok(pyproject.includes(PYTEST_ADDOPTS_LINE), 'a bare pytest is still serial');
    });

    test('the php services test with paratest and require it', () => {
        const tree: Record<string, string> = planMonorepoTree('php-laravel', monoBase());
        const manifests = Object.entries(tree).filter(([file]) => file.endsWith('composer.json'));
        assert.ok(manifests.length > 0, 'no composer.json was planned');
        const tested = manifests.filter(([, content]) => content.includes('phpunit/phpunit'));
        assert.ok(tested.length > 0, 'no phpunit service was planned');
        for (const [file, content] of tested) {
            const manifest = JSON.parse(content);
            assert.ok(content.includes('brianium/paratest'), `${file} runs paratest without requiring it`);
            assert.strictEqual(manifest.scripts.test, 'paratest', `${file} still runs phpunit serially`);
        }
    });

    // ── generated suite ─────────────────────────────────────────────────────

    test('the generated playwright config is parallel in CI as well', () => {
        const config = suiteFiles({ e2e: true, api: true })['e2e/playwright.config.ts'];
        assert.ok(config, 'no playwright config was emitted');
        assert.ok(!config.includes('process.env.CI ? 1'), 'CI is still pinned to a single worker');
        assert.ok(config.includes(PARALLEL_TESTING.browserWorkersEnv), 'no worker override is honoured');
        assert.ok(config.includes('fullyParallel: true'));
    });

    test('the generated vitest config states its parallelism instead of relying on it', () => {
        const config = suiteFiles({ e2e: true, api: true })['api/vitest.config.ts'];
        assert.ok(config, 'no vitest config was emitted');
        assert.ok(config.includes('fileParallelism: true'), 'the default is silent and easy to remove');
    });

    // ── what the agent is told ──────────────────────────────────────────────

    test('the standards block names the parallel commands and states the rule', () => {
        const block = planStandardsAgentsMd({
            projectName: 'demo',
            description: 'Demo',
            stack: 'python',
            services: ['gateway', 'orders'],
            gateway: 'gateway',
        } as never);
        assert.ok(block.includes('`pytest -n auto`'), 'the prose still names the serial command');
        assert.ok(block.includes(parallelTestingRule()), 'the rule is missing from the block');
    });

    test('a generated project AGENTS.md carries the rule with its test ladder', () => {
        const root = makeScratchDir('ado-parallel-agentsmd-');
        roots.push(root);
        fs.writeFileSync(
            path.join(root, 'package.json'),
            JSON.stringify({
                name: 'fixture',
                scripts: { test: 'vitest run', 'test:unit': 'vitest run unit', 'test:e2e': 'playwright test' },
            }),
            'utf8',
        );
        const md = buildAgentsMdContent(root);
        assert.ok(md.includes('Tier 1'), 'no test ladder was emitted for this fixture');
        assert.ok(
            md.includes(parallelTestingRule()),
            'the ladder tells the agent how to run tests but not that they are parallel',
        );
    });
});
