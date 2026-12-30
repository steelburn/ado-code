import * as assert from 'assert';
import { ProjectListCache, projectCacheKey, PROJECT_CACHE_TTL_MS } from '../../../ado/projectCache';
import type { AdoProject } from '../../../ado/types';

function project(name: string): AdoProject {
  return { id: `id-${name}`, name, state: 'wellFormed', url: `https://dev.azure.com/contoso/_apis/projects/${name}` };
}

// `_apis/projects` is a slow server-side walk over a list that barely changes,
// so the Configuration page asks once per organization + credential and never
// twice at the same time.
suite('ProjectListCache', () => {
  test('the first request asks ADO, the second is answered from memory', async () => {
    const cache = new ProjectListCache();
    let calls = 0;
    const list = async () => {
      calls++;
      return [project('ePOS')];
    };
    const first = await cache.run('org|pat', list);
    const second = await cache.run('org|pat', list);
    assert.strictEqual(calls, 1, 'ADO is asked once');
    assert.strictEqual(first.cached, false);
    assert.strictEqual(second.cached, true);
    assert.deepStrictEqual(second.projects, first.projects);
  });

  test('force re-asks ADO — that is the row refresh', async () => {
    const cache = new ProjectListCache();
    let calls = 0;
    const list = async () => {
      calls++;
      return [project(`P${calls}`)];
    };
    await cache.run('org|pat', list);
    const refreshed = await cache.run('org|pat', list, { force: true });
    assert.strictEqual(calls, 2);
    assert.strictEqual(refreshed.cached, false);
    assert.strictEqual(refreshed.projects[0].name, 'P2');
  });

  test('the elapsed time of the ADO call travels with the list', async () => {
    const cache = new ProjectListCache();
    const result = await cache.run('org|pat', async () => [project('ePOS')]);
    assert.ok(result.elapsedMs >= 0, 'the row can show how long ADO took');
    const cached = await cache.run('org|pat', async () => []);
    assert.strictEqual(cached.elapsedMs, result.elapsedMs, 'a cache hit reports the call it came from');
  });

  test('a failure is not cached, so the next request retries', async () => {
    const cache = new ProjectListCache();
    let calls = 0;
    await assert.rejects(() =>
      cache.run('org|pat', async () => {
        calls++;
        throw new Error('ADO API error: 401');
      }),
    );
    const retry = await cache.run('org|pat', async () => {
      calls++;
      return [project('ePOS')];
    });
    assert.strictEqual(calls, 2);
    assert.strictEqual(retry.projects.length, 1);
  });

  test('two concurrent requests share one ADO call', async () => {
    const cache = new ProjectListCache();
    let calls = 0;
    let release: (projects: AdoProject[]) => void = () => undefined;
    const slow = () =>
      new Promise<AdoProject[]>(resolve => {
        calls++;
        release = resolve;
      });
    const a = cache.run('org|pat', slow);
    const b = cache.run('org|pat', slow);
    release([project('ePOS')]);
    const [ra, rb] = await Promise.all([a, b]);
    assert.strictEqual(calls, 1, 'one in-flight request per key');
    assert.deepStrictEqual(ra.projects, rb.projects);
    assert.strictEqual(rb.cached, true, 'the second caller waited on the first');
  });

  test('a list older than the TTL is fetched again', async () => {
    const cache = new ProjectListCache();
    cache.set('org|pat', [project('ePOS')], 0, Date.now() - PROJECT_CACHE_TTL_MS - 1);
    assert.strictEqual(cache.get('org|pat'), undefined);
    let calls = 0;
    await cache.run('org|pat', async () => {
      calls++;
      return [project('ePOS')];
    });
    assert.strictEqual(calls, 1);
  });

  test('the key separates organizations and credentials, not spelling', () => {
    assert.strictEqual(projectCacheKey('dev.azure.com/Contoso', 'PAT-A'), projectCacheKey(' DEV.AZURE.COM/CONTOSO ', 'PAT-A'));
    assert.notStrictEqual(projectCacheKey('dev.azure.com/contoso', 'PAT-A'), projectCacheKey('dev.azure.com/contoso', 'PAT-B'));
    assert.ok(!projectCacheKey('dev.azure.com/contoso', 'PAT-A').includes('PAT-A'), 'the secret is not part of the key');
  });

  test('invalidate drops one organization or everything', () => {
    const cache = new ProjectListCache();
    const a = projectCacheKey('dev.azure.com/contoso', 'PAT');
    const b = projectCacheKey('dev.azure.com/contoso', 'OTHER-PAT');
    const c = projectCacheKey('dev.azure.com/fabrikam', 'PAT');
    cache.set(a, [project('A')]);
    cache.set(b, [project('B')]);
    cache.set(c, [project('C')]);
    cache.invalidate('dev.azure.com/contoso');
    assert.strictEqual(cache.get(a), undefined);
    assert.strictEqual(cache.get(b), undefined, 'every credential of that organization goes');
    assert.ok(cache.get(c), 'the other organization keeps its list');
    cache.invalidate();
    assert.strictEqual(cache.size, 0);
  });
});
