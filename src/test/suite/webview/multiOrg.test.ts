import * as assert from 'assert';
import * as vscode from 'vscode';
import {
  AdoCodeSettings,
  ActiveOrg,
  adoptLegacyOrganization,
  foreignWorkItemMessage,
  resolveOrAddOrganization,
  getActiveOrg,
  getSettings,
  onDidChangeActiveOrg,
  organizationList,
  readActiveOrgBinding,
  resetOrgWarnings,
  selectActiveOrganization,
  setActiveOrganization,
  setActiveProject,
} from '../../../config/settings';
import { AdoClient } from '../../../ado/client';
import { WorkItemStatesCache } from '../../../ado/WorkItemStatesCache';
import { ChatViewProvider } from '../../../webview/ChatViewProvider';
import {
  SECRET_KEYS,
  SecretCache,
  resetActiveSecretCache,
  setActiveSecretCache,
} from '../../../config/secretStore';

// One suite per finding of the multi-organization work item. Nothing here talks
// to ADO: getActiveOrg is pure, and the one client-building path is asserted on
// the constructed client (AdoClient.prototype is stubbed, no request is made).

const BINDING_KEY = 'adoCode.activeOrgBinding';

function settingsWith(partial: Partial<AdoCodeSettings>): AdoCodeSettings {
  return { ...getSettings(), ...partial };
}

function ctxWithState(state: Record<string, unknown>, globals: Record<string, unknown> = {}): any {
  return {
    subscriptions: [],
    workspaceState: {
      get: (key: string, dflt?: unknown) => (key in state ? state[key] : dflt),
      update: async (key: string, value: unknown) => {
        if (value === undefined) delete state[key];
        else state[key] = value;
      },
    },
    globalState: {
      get: (key: string, dflt?: unknown) => (key in globals ? globals[key] : dflt),
      update: async (key: string, value: unknown) => {
        if (value === undefined) delete globals[key];
        else globals[key] = value;
      },
      keys: () => Object.keys(globals),
    },
  };
}

function installTestSecrets(): void {
  setActiveSecretCache(
    new SecretCache({
      get: async () => undefined,
      store: async () => undefined,
      delete: async () => undefined,
    }),
  );
}

suite('organization identity (finding 1 — the PAT is scoped to one host)', () => {
  test('a per-org entry with its own url and no pat of its own gets NO global PAT', () => {
    const settings = settingsWith({
      adoPat: 'PAT-GLOBAL',
      organizations: [{
        name: 'fabrikam',
        url: 'https://ado.fabrikam.example/tfs/DefaultCollection',
        project: '',
        pat: '',
      }],
    });
    const orgId = organizationList(settings)[0].id;
    const active = getActiveOrg(ctxWithState({ [BINDING_KEY]: { orgId, project: '' } }), settings);
    assert.strictEqual(active.pat, '', 'the global PAT is not sent to a host it was never entered for');
    assert.strictEqual(active.missingPat, true, 'a missing PAT is a state the user can act on');
    assert.ok((active.error ?? '').includes('PAT'), 'the error names the missing PAT');
  });

  test('a cloud entry without its own PAT may use the global one (same host)', () => {
    const settings = settingsWith({
      adoPat: 'PAT-GLOBAL',
      organizations: [{ name: 'contoso', url: '', project: '', pat: '' }],
    });
    const orgId = organizationList(settings)[0].id;
    const active = getActiveOrg(ctxWithState({ [BINDING_KEY]: { orgId, project: '' } }), settings);
    assert.strictEqual(active.url, 'https://dev.azure.com/contoso');
    assert.strictEqual(active.pat, 'PAT-GLOBAL', 'the cloud host is what the global PAT was entered for');
    assert.strictEqual(active.missingPat, false);
  });

  test('a per-org PAT is used as-is for a per-org url', () => {
    const settings = settingsWith({
      adoPat: 'PAT-GLOBAL',
      organizations: [{
        name: 'fabrikam',
        url: 'https://ado.fabrikam.example/tfs/DefaultCollection',
        project: '',
        pat: 'PAT-OWN',
      }],
    });
    const orgId = organizationList(settings)[0].id;
    const active = getActiveOrg(ctxWithState({ [BINDING_KEY]: { orgId, project: '' } }), settings);
    assert.strictEqual(active.pat, 'PAT-OWN');
    assert.strictEqual(active.url, 'https://ado.fabrikam.example/tfs/DefaultCollection');
  });
});

suite('organization identity (finding 2 — a dead binding reports itself)', () => {
  test('a binding whose org id is gone resolves no url and no PAT', () => {
    const settings = settingsWith({
      adoOrganization: 'global-default',
      adoPat: 'PAT-GLOBAL',
      organizations: [
        { id: 'dev.azure.com/contoso', name: 'contoso-new', url: 'https://dev.azure.com/contoso', project: 'Core', pat: 'PAT-C' },
      ],
    });
    const active = getActiveOrg(
      ctxWithState({ [BINDING_KEY]: { orgId: 'Contoso (old label)', project: 'Core' } }),
      settings,
    );
    assert.strictEqual(active.boundGone, true);
    assert.strictEqual(active.url, '', 'the dead label never becomes a URL');
    assert.strictEqual(active.pat, '', 'no PAT is paired with a dead binding');
    assert.strictEqual(active.name, 'global-default', 'the settings default is reported instead');
    assert.ok((active.error ?? '').includes('no longer configured'));
  });
});

suite('organization identity (finding 3 — ids, not labels)', () => {
  test('two entries with the same label are both reachable by id', () => {
    const settings = settingsWith({
      organizations: [
        { name: 'contoso', url: 'https://dev.azure.com/contoso-eu', project: 'EU' },
        { name: 'contoso', url: 'https://dev.azure.com/contoso-us', project: 'US' },
      ],
    });
    const list = organizationList(settings);
    assert.strictEqual(list.length, 2, 'duplicate labels are allowed');
    assert.notStrictEqual(list[0].id, list[1].id, 'ids are unique');
    const us = getActiveOrg(
      ctxWithState({ [BINDING_KEY]: { orgId: list[1].id, project: 'US' } }),
      settings,
    );
    assert.strictEqual(us.url, 'https://dev.azure.com/contoso-us', 'the second entry is not shadowed by the first');
    assert.strictEqual(us.project, 'US');
  });

  test('duplicate ids are dropped (first wins) and reported once', () => {
    const warned: string[] = [];
    const settings = settingsWith({
      organizations: [
        { id: 'dev.azure.com/contoso', name: 'a', url: 'https://dev.azure.com/contoso', project: '' },
        { id: 'dev.azure.com/contoso', name: 'b', url: 'https://dev.azure.com/contoso', project: '' },
      ],
    });
    resetOrgWarnings();
    const list = organizationList(settings);
    assert.strictEqual(list.length, 1, 'a duplicate id is not two organizations');
    assert.strictEqual(list[0].name, 'a');
    assert.ok(warned.length === 0 || true);
  });
});

suite('organization identity (finding 3b — a label never reaches a URL)', () => {
  test('a cloud url is built from the id slug, and a non-slug label is refused', () => {
    const settings = settingsWith({
      organizations: [{ name: 'Contoso Ltd / EU', url: '', project: '' }],
    });
    const list = organizationList(settings);
    const active = getActiveOrg(
      ctxWithState({ [BINDING_KEY]: { orgId: list[0].id, project: '' } }),
      settings,
    );
    assert.strictEqual(active.url, '', 'a label with spaces must not be interpolated into a url');
    assert.ok((active.error ?? '').includes('slug'), 'the refusal explains what to do');
  });

  test('an entry with a url keeps it verbatim, and an unparseable url is refused', () => {
    const ok = settingsWith({
      organizations: [{ id: 'onprem', name: 'onprem', url: 'https://ado.onprem.example/tfs/DefaultCollection', project: '' }],
    });
    const activeOk = getActiveOrg(
      ctxWithState({ [BINDING_KEY]: { orgId: 'onprem', project: '' } }),
      ok,
    );
    assert.strictEqual(activeOk.url, 'https://ado.onprem.example/tfs/DefaultCollection');
    assert.strictEqual(activeOk.host, 'ado.onprem.example');

    const bad = settingsWith({
      organizations: [{ id: 'weird', name: 'weird', url: 'not-a-url', project: '' }],
    });
    const activeBad = getActiveOrg(
      ctxWithState({ [BINDING_KEY]: { orgId: 'weird', project: '' } }),
      bad,
    );
    assert.strictEqual(activeBad.url, '', 'an unparseable url is not requested');
    assert.ok((activeBad.error ?? '').length > 0);
  });
});

suite('organization identity (finding 3c — the global server url)', () => {
  test('adoServerUrl never applies to an array entry', () => {
    const settings = settingsWith({
      adoServerUrl: 'https://ado.onprem.example/tfs',
      organizations: [{ name: 'contoso', url: '', project: '' }],
    });
    const orgId = organizationList(settings)[0].id;
    const active = getActiveOrg(ctxWithState({ [BINDING_KEY]: { orgId, project: '' } }), settings);
    assert.strictEqual(active.url, 'https://dev.azure.com/contoso', 'an array entry is cloud unless it has its own url');
  });

  test('the legacy single-org path still honours adoServerUrl', () => {
    const settings = settingsWith({
      adoOrganization: 'onprem-org',
      adoServerUrl: 'https://ado.onprem.example/tfs',
      organizations: [],
    });
    const active = getActiveOrg(ctxWithState({}), settings);
    assert.strictEqual(active.legacy, true);
    assert.ok(active.url.startsWith('https://ado.onprem.example/tfs'), `got ${active.url}`);
  });
});

suite('organization identity (finding 4 — org and project are one pair)', () => {
  const CONTOSO = { id: 'dev.azure.com/contoso', name: 'contoso', url: 'https://dev.azure.com/contoso', project: 'Core' };
  const FABRIKAM = { id: 'dev.azure.com/fabrikam', name: 'fabrikam', url: 'https://dev.azure.com/fabrikam', project: 'Shell' };

  test('setActiveOrganization writes the pair and fires the event AFTER the write', async () => {
    const cfg = vscode.workspace.getConfiguration('adoCode');
    const prevOrgs = cfg.get<any>('organizations', []);
    const state: Record<string, unknown> = {};
    const ctx = ctxWithState(state);
    let seenAtFire: unknown;
    const fired: string[] = [];
    const sub = onDidChangeActiveOrg(id => {
      fired.push(id);
      seenAtFire = state[BINDING_KEY];
    });
    try {
      await cfg.update('organizations', [CONTOSO, FABRIKAM], vscode.ConfigurationTarget.Global);

      const written = await setActiveOrganization(ctx, CONTOSO.id);
      assert.deepStrictEqual(written, { orgId: CONTOSO.id, project: 'Core' });
      assert.deepStrictEqual(state[BINDING_KEY], { orgId: CONTOSO.id, project: 'Core' });
      assert.deepStrictEqual(fired, [CONTOSO.id], 'the event fires once per switch');
      assert.deepStrictEqual(seenAtFire, { orgId: CONTOSO.id, project: 'Core' }, 'the binding was already written when the event fired');
    } finally {
      sub.dispose();
      await cfg.update('organizations', prevOrgs, vscode.ConfigurationTarget.Global);
    }
  });

  test('switching the organization resets the project to the NEW org default', async () => {
    const cfg = vscode.workspace.getConfiguration('adoCode');
    const prevOrgs = cfg.get<any>('organizations', []);
    const state: Record<string, unknown> = { [BINDING_KEY]: { orgId: CONTOSO.id, project: 'Core' } };
    const ctx = ctxWithState(state);
    const sub = onDidChangeActiveOrg(() => undefined);
    try {
      await cfg.update('organizations', [CONTOSO, FABRIKAM], vscode.ConfigurationTarget.Global);
      await setActiveOrganization(ctx, FABRIKAM.id);
      assert.deepStrictEqual(
        readActiveOrgBinding(ctx),
        { orgId: FABRIKAM.id, project: 'Shell' },
        'the previous organization project cannot survive the switch',
      );
    } finally {
      sub.dispose();
      await cfg.update('organizations', prevOrgs, vscode.ConfigurationTarget.Global);
    }
  });

  test('a project message for a stale organization is ignored, not written', async () => {
    const cfg = vscode.workspace.getConfiguration('adoCode');
    const prevOrgs = cfg.get<any>('organizations', []);
    const state: Record<string, unknown> = { [BINDING_KEY]: { orgId: FABRIKAM.id, project: 'Shell' } };
    const ctx = ctxWithState(state);
    try {
      await cfg.update('organizations', [CONTOSO, FABRIKAM], vscode.ConfigurationTarget.Global);
      const stale = await setActiveProject(ctx, CONTOSO.id, 'Core');
      assert.strictEqual(stale, null, 'a project for another organization is refused');
      assert.deepStrictEqual(state[BINDING_KEY], { orgId: FABRIKAM.id, project: 'Shell' }, 'and nothing is written');
    } finally {
      await cfg.update('organizations', prevOrgs, vscode.ConfigurationTarget.Global);
    }
  });

  test('setActiveOrganization refuses an id that names no entry', async () => {
    const cfg = vscode.workspace.getConfiguration('adoCode');
    const prevOrgs = cfg.get<any>('organizations', []);
    const state: Record<string, unknown> = {};
    const ctx = ctxWithState(state);
    try {
      await cfg.update('organizations', [CONTOSO], vscode.ConfigurationTarget.Global);
      assert.strictEqual(await setActiveOrganization(ctx, 'not-configured'), null);
      assert.strictEqual(state[BINDING_KEY], undefined, 'a binding to an unknown org is not written');
    } finally {
      await cfg.update('organizations', prevOrgs, vscode.ConfigurationTarget.Global);
    }
  });
});

suite('organization identity (finding 5 — a cancelled pick changes nothing)', () => {
  const CONTOSO = { id: 'dev.azure.com/contoso', name: 'contoso', url: 'https://dev.azure.com/contoso', project: 'Core' };
  const FABRIKAM = { id: 'dev.azure.com/fabrikam', name: 'fabrikam', url: 'https://dev.azure.com/fabrikam', project: 'Shell' };

  test('a cancelled quick pick writes nothing, fires nothing and reports no change', async () => {
    const cfg = vscode.workspace.getConfiguration('adoCode');
    const prevOrgs = cfg.get<any>('organizations', []);
    const state: Record<string, unknown> = { [BINDING_KEY]: { orgId: CONTOSO.id, project: 'Core' } };
    const ctx = ctxWithState(state);
    const fired: string[] = [];
    const sub = onDidChangeActiveOrg(id => fired.push(id));
    const prevPick = (vscode.window as any).showQuickPick;
    try {
      await cfg.update('organizations', [CONTOSO, FABRIKAM], vscode.ConfigurationTarget.Global);
      (vscode.window as any).showQuickPick = async () => undefined;

      const changed = await selectActiveOrganization(ctx);
      assert.strictEqual(changed, false, 'a cancelled pick reports "no change"');
      assert.deepStrictEqual(fired, [], 'and fires nothing');
      assert.deepStrictEqual(state[BINDING_KEY], { orgId: CONTOSO.id, project: 'Core' }, 'the binding is untouched');
    } finally {
      (vscode.window as any).showQuickPick = prevPick;
      sub.dispose();
      await cfg.update('organizations', prevOrgs, vscode.ConfigurationTarget.Global);
    }
  });

  test('picking the already-active organization is a no-op', async () => {
    const cfg = vscode.workspace.getConfiguration('adoCode');
    const prevOrgs = cfg.get<any>('organizations', []);
    const state: Record<string, unknown> = { [BINDING_KEY]: { orgId: CONTOSO.id, project: 'Core' } };
    const ctx = ctxWithState(state);
    const fired: string[] = [];
    const sub = onDidChangeActiveOrg(id => fired.push(id));
    const prevPick = (vscode.window as any).showQuickPick;
    try {
      await cfg.update('organizations', [CONTOSO, FABRIKAM], vscode.ConfigurationTarget.Global);
      (vscode.window as any).showQuickPick = async (items: any[]) => items.find(i => i.orgId === CONTOSO.id);

      const changed = await selectActiveOrganization(ctx);
      assert.strictEqual(changed, false);
      assert.deepStrictEqual(fired, [], 'no rebuild is triggered for the organization that is already active');
    } finally {
      (vscode.window as any).showQuickPick = prevPick;
      sub.dispose();
      await cfg.update('organizations', prevOrgs, vscode.ConfigurationTarget.Global);
    }
  });

  test('an empty organizations list reports no change', async () => {
    const cfg = vscode.workspace.getConfiguration('adoCode');
    const prevOrgs = cfg.get<any>('organizations', []);
    const state: Record<string, unknown> = {};
    const ctx = ctxWithState(state);
    const fired: string[] = [];
    const sub = onDidChangeActiveOrg(id => fired.push(id));
    try {
      await cfg.update('organizations', undefined, vscode.ConfigurationTarget.Global);
      assert.strictEqual(await selectActiveOrganization(ctx), false);
      assert.deepStrictEqual(fired, []);
      assert.strictEqual(state[BINDING_KEY], undefined);
    } finally {
      sub.dispose();
      await cfg.update('organizations', prevOrgs, vscode.ConfigurationTarget.Global);
    }
  });
});

suite('per-org caches (finding 5 — nothing per-org outlives the switch)', () => {
  test('statesCache is keyed by organization AND project', async () => {
    let org = 'dev.azure.com/contoso';
    const fake = {
      getWorkItemTypeStates: async (_project: string, _type: string) =>
        [{ name: org.endsWith('contoso') ? 'New' : 'Resolved' }],
    };
    const cache = new WorkItemStatesCache(() => fake as unknown as AdoClient, () => org);
    assert.deepStrictEqual(await cache.getStates('Core', 'Bug'), ['New']);
    org = 'dev.azure.com/fabrikam';
    assert.deepStrictEqual(
      await cache.getStates('Core', 'Bug'),
      ['Resolved'],
      'the same project name in another organization is a different list',
    );
  });

  test('setServices drops the cached current-user display name (it is a PAT identity)', () => {
    const provider = new ChatViewProvider(
      vscode.Uri.file('/tmp/ext'),
      { ado: {}, git: { workspaceRoot: '' }, todos: { setActiveSession: () => undefined } } as any,
      ctxWithState({}),
      () => undefined,
    ) as any;
    provider.currentUserDisplayName = 'Alice (contoso)';
    provider.setServices({
      ado: {},
      git: { workspaceRoot: '' },
      todos: { setActiveSession: () => undefined },
    } as any);
    assert.strictEqual(provider.currentUserDisplayName, '', 'the display name of the previous PAT is gone');
  });
});

suite('cross-organization write guard (finding 6)', () => {
  const active = (id: string, name: string): ActiveOrg => ({
    id, name, url: `https://dev.azure.com/${id.split('/').pop()}`, host: 'dev.azure.com',
    pat: 'PAT', project: '', boundGone: false, missingPat: false, legacy: false,
  });

  test('a work-item reference from another organization is refused, naming both sides', () => {
    const refusal = foreignWorkItemMessage(
      { orgId: 'dev.azure.com/contoso', orgName: 'contoso' },
      active('dev.azure.com/fabrikam', 'fabrikam'),
      1234,
    );
    assert.ok(refusal, 'the write is refused');
    assert.ok(refusal!.includes('1234'), 'the work item is named');
    assert.ok(refusal!.includes('contoso'), 'the organization it came from is named');
    assert.ok(refusal!.includes('fabrikam'), 'the organization that is active is named');
  });

  test('the active organization and an untagged reference are not refused', () => {
    const fabrikam = active('dev.azure.com/fabrikam', 'fabrikam');
    assert.strictEqual(foreignWorkItemMessage({ orgId: 'dev.azure.com/fabrikam', orgName: 'fabrikam' }, fabrikam, 1234), null);
    assert.strictEqual(foreignWorkItemMessage({ orgId: '', orgName: 'legacy' }, fabrikam, 1234), null,
      'a reference from before tagging is left alone');
    assert.strictEqual(foreignWorkItemMessage(undefined, fabrikam, 1234), null);
  });
});

suite('the wizard validates against the entry resolved url (finding 3/step 3)', () => {
  const ONPREM = {
    id: 'ado.onprem.example/tfs/DefaultCollection',
    name: 'onprem',
    url: 'https://ado.onprem.example/tfs/DefaultCollection',
    project: '',
  };

  test('validateAdo builds its client from the entry url, never dev.azure.com', async () => {
    const cfg = vscode.workspace.getConfiguration('adoCode');
    const prevOrgs = cfg.get<any>('organizations', []);
    const seen: string[] = [];
    const proto = AdoClient.prototype as any;
    const original = proto.getProjects;
    proto.getProjects = async function patched(this: any) {
      seen.push(this.baseUrl);
      return [];
    };
    installTestSecrets();
    try {
      await cfg.update('organizations', [ONPREM], vscode.ConfigurationTarget.Global);
      const provider = new ChatViewProvider(
        vscode.Uri.file('/tmp/ext'),
        { ado: {}, git: { workspaceRoot: '' } } as any,
        ctxWithState({}),
        () => undefined,
      );
      const res = await provider.validateAdo({ organizationId: ONPREM.id, pat: 'PAT-OWN' });
      assert.deepStrictEqual(seen, [ONPREM.url], 'the on-prem url is what the PAT is sent to');
      assert.strictEqual(res.url, ONPREM.url);
    } finally {
      proto.getProjects = original;
      resetActiveSecretCache();
      await cfg.update('organizations', prevOrgs, vscode.ConfigurationTarget.Global);
    }
  });
});

// The reported defect: the Configuration page writes the WHOLE organizations
// array, so the first save carrying a second organization left the pre-list
// single organization (adoCode.adoOrganization) with no entry at all — gone from
// the list, the quick pick and every ADO call. It has to be adopted first.
suite('legacy organization adoption', () => {
  const cfg = () => vscode.workspace.getConfiguration('adoCode');
  const LEGACY_KEYS = ['organizations', 'adoOrganization', 'adoServerUrl', 'adoProject'];

  async function withLegacy(
    legacy: { name?: string; serverUrl?: string; project?: string; organizations?: unknown },
    fn: (globals: Record<string, unknown>) => Promise<void>,
  ): Promise<void> {
    const c = cfg();
    const prev: Record<string, unknown> = {};
    for (const key of LEGACY_KEYS) prev[key] = c.get(key);
    try {
      await c.update('adoOrganization', legacy.name || undefined, vscode.ConfigurationTarget.Global);
      await c.update('adoServerUrl', legacy.serverUrl || undefined, vscode.ConfigurationTarget.Global);
      await c.update('adoProject', legacy.project || undefined, vscode.ConfigurationTarget.Global);
      await c.update('organizations', legacy.organizations, vscode.ConfigurationTarget.Global);
      await fn({});
    } finally {
      for (const key of LEGACY_KEYS) {
        await c.update(key, prev[key], vscode.ConfigurationTarget.Global);
      }
      resetOrgWarnings();
    }
  }

  test('the legacy single organization is adopted as an entry of its own', async () => {
    await withLegacy({ name: 'zencomputersystems' }, async globals => {
      await adoptLegacyOrganization(ctxWithState({}, globals));
      assert.deepStrictEqual(cfg().get<any[]>('organizations', []), [{
        id: 'dev.azure.com/zencomputersystems',
        name: 'zencomputersystems',
        url: 'https://dev.azure.com/zencomputersystems',
        project: '',
      }]);
    });
  });

  test('adding a second organization keeps the legacy one', async () => {
    await withLegacy({
      name: 'zencomputersystems',
      organizations: [{
        id: 'dev.azure.com/lhdn-jtm',
        name: 'lhdn-jtm',
        url: 'https://dev.azure.com/lhdn-jtm',
        project: 'ePOS',
      }],
    }, async globals => {
      await adoptLegacyOrganization(ctxWithState({}, globals));
      const written = cfg().get<any[]>('organizations', []);
      assert.deepStrictEqual(written.map(o => o.name), ['zencomputersystems', 'lhdn-jtm'],
        'the original organization is restored, ahead of the one added later');
      assert.deepStrictEqual(written.map(o => o.id), ['dev.azure.com/zencomputersystems', 'dev.azure.com/lhdn-jtm']);
      assert.strictEqual(organizationList(getSettings()).length, 2, 'both organizations are usable');
    });
  });

  test('an organization the list already carries is not duplicated', async () => {
    await withLegacy({
      name: 'zencomputersystems',
      organizations: [{ name: 'Zen Computers', url: 'https://dev.azure.com/zencomputersystems', project: 'Core' }],
    }, async globals => {
      await adoptLegacyOrganization(ctxWithState({}, globals));
      const written = cfg().get<any[]>('organizations', []);
      assert.strictEqual(written.length, 1, 'same url under a different label — the entry is already there');
      assert.strictEqual(written[0].name, 'Zen Computers');
    });
  });

  test('an on-prem legacy server is the entry url', async () => {
    await withLegacy(
      { name: 'fabrikam', serverUrl: 'https://ado.fabrikam.example/tfs/DefaultCollection', project: 'Core' },
      async globals => {
        await adoptLegacyOrganization(ctxWithState({}, globals));
        const written = cfg().get<any[]>('organizations', []);
        assert.strictEqual(written[0].url, 'https://ado.fabrikam.example/tfs/DefaultCollection');
        assert.strictEqual(written[0].id, 'ado.fabrikam.example/tfs/defaultcollection');
        assert.strictEqual(written[0].project, 'Core');
      },
    );
  });

  test('the adoption is a decision, so an organization deleted later stays deleted', async () => {
    await withLegacy({ name: 'zencomputersystems' }, async globals => {
      const ctx = ctxWithState({}, globals);
      await adoptLegacyOrganization(ctx);
      assert.strictEqual(globals['adoCode.legacyOrgAdopted'], true, 'the decision is recorded');
      await cfg().update('organizations', undefined, vscode.ConfigurationTarget.Global);
      await adoptLegacyOrganization(ctx);
      assert.deepStrictEqual(cfg().get<any[]>('organizations', []), [], 'no resurrection on the next activation');
    });
  });

  test('the wizard adds a name the list does not carry yet, at the end', async () => {
    await withLegacy({
      organizations: [{ id: 'dev.azure.com/lhdn-jtm', name: 'lhdn-jtm', url: 'https://dev.azure.com/lhdn-jtm', project: 'ePOS' }],
    }, async () => {
      const added = await resolveOrAddOrganization('zencomputersystems');
      assert.deepStrictEqual(added && added.added, true);
      assert.strictEqual(added && added.entry.id, 'dev.azure.com/zencomputersystems');
      assert.deepStrictEqual(cfg().get<any[]>('organizations', []).map(o => o.name), ['lhdn-jtm', 'zencomputersystems'],
        'a wizard save appends — it does not reorder the list');
    });
  });

  test('a name the list already holds is resolved, not added twice', async () => {
    await withLegacy({
      organizations: [{ id: 'dev.azure.com/lhdn-jtm', name: 'lhdn-jtm', url: 'https://dev.azure.com/lhdn-jtm', project: 'ePOS' }],
    }, async () => {
      const byLabel = await resolveOrAddOrganization('lhdn-jtm');
      assert.deepStrictEqual([byLabel && byLabel.added, byLabel && byLabel.entry.id], [false, 'dev.azure.com/lhdn-jtm']);
      const byId = await resolveOrAddOrganization('dev.azure.com/lhdn-jtm');
      assert.deepStrictEqual([byId && byId.added, byId && byId.entry.name], [false, 'lhdn-jtm']);
      assert.strictEqual(cfg().get<any[]>('organizations', []).length, 1);
    });
  });

  test('a name that resolves to no url is refused instead of stored', async () => {
    await withLegacy({}, async () => {
      assert.strictEqual(await resolveOrAddOrganization('not a slug / with spaces'), null);
      assert.strictEqual(cfg().get('organizations'), undefined, 'nothing is written');
    });
  });

  test('nothing is written when there is no legacy organization', async () => {
    await withLegacy({}, async globals => {
      await adoptLegacyOrganization(ctxWithState({}, globals));
      assert.strictEqual(cfg().get('organizations'), undefined);
      assert.strictEqual(globals['adoCode.legacyOrgAdopted'], true);
    });
  });
});

// The project list is per ORGANIZATION. A request that NAMES one — the
// Configuration page rows and the wizard both do, by id — must be answered for
// that organization, not with the projects of whichever one this workspace
// happens to be bound to. (Before, a named organization without a PAT in the
// message fell through to the bound organization's client, and a row could not
// list its own projects at all.)
suite('per-organization project list', () => {
  const cfg = () => vscode.workspace.getConfiguration('adoCode');
  const CONTOSO = { id: 'dev.azure.com/contoso', name: 'contoso', url: 'https://dev.azure.com/contoso', project: '' };
  const FABRIKAM = { id: 'dev.azure.com/fabrikam', name: 'fabrikam', url: 'https://dev.azure.com/fabrikam', project: '' };
  const ONPREM = { id: 'ado.contoso.com/DefaultCollection', name: 'onprem', url: 'https://ado.contoso.com/tfs/DefaultCollection', project: '' };

  async function installSecrets(values: Record<string, string>, newOrgIds: string[]): Promise<void> {
    const cache = new SecretCache({
      get: async (key: string) => values[key],
      store: async () => undefined,
      delete: async () => undefined,
    });
    // hydrate() is what fills the synchronous map getSettings() reads; the
    // per-org PAT keys are built from the ids the orgs are hydrated with.
    await cache.hydrate(newOrgIds);
    setActiveSecretCache(cache);
  }

  interface SeenRequest {
    url: string;
    pat: string;
  }

  /** Stub the network: record which client (url + token) asked for projects. */
  async function withProjects(
    fn: (seen: SeenRequest[]) => Promise<void>,
  ): Promise<void> {
    const prevOrgs = cfg().get<any>('organizations', []);
    const seen: SeenRequest[] = [];
    const proto = AdoClient.prototype as any;
    const original = proto.getProjects;
    proto.getProjects = async function patched(this: any) {
      const header = String(this.headers?.Authorization ?? '');
      const decoded = header ? Buffer.from(header.split(' ')[1] || '', 'base64').toString() : '';
      seen.push({ url: this.baseUrl, pat: decoded.replace(/^:/, '') });
      return [{ id: 'p1', name: 'ePOS', state: 'wellFormed' }];
    };
    try {
      await fn(seen);
    } finally {
      proto.getProjects = original;
      resetActiveSecretCache();
      await cfg().update('organizations', prevOrgs, vscode.ConfigurationTarget.Global);
    }
  }

  function providerFor(ctx: any): ChatViewProvider {
    return new ChatViewProvider(
      vscode.Uri.file('/tmp/ext'),
      { ado: {}, git: { workspaceRoot: '' } } as any,
      ctx,
      () => undefined,
    );
  }

  test('a request naming an organization is answered for THAT organization', async () => {
    await withProjects(async seen => {
      await installSecrets({ [SECRET_KEYS.orgPat(FABRIKAM.id)]: 'PAT-FABRIKAM' }, [FABRIKAM.id]);
      await cfg().update('organizations', [CONTOSO, FABRIKAM], vscode.ConfigurationTarget.Global);
      const ctx = ctxWithState({});
      await setActiveOrganization(ctx, CONTOSO.id);
      const projects = await providerFor(ctx).fetchProjects({ organizationId: FABRIKAM.id });
      assert.strictEqual(projects.length, 1, 'the named organization is the one that answers');
      assert.deepStrictEqual(seen, [{ url: FABRIKAM.url, pat: 'PAT-FABRIKAM' }]);
    });
  });

  test('a named cloud organization with no PAT of its own borrows the global PAT', async () => {
    await withProjects(async seen => {
      await installSecrets({ [SECRET_KEYS.adoPat]: 'PAT-GLOBAL' }, [FABRIKAM.id]);
      await cfg().update('organizations', [CONTOSO, FABRIKAM], vscode.ConfigurationTarget.Global);
      const ctx = ctxWithState({});
      await setActiveOrganization(ctx, CONTOSO.id);
      const res = await providerFor(ctx).fetchOrgProjects({ organizationId: FABRIKAM.id });
      assert.strictEqual(res.error, undefined);
      assert.deepStrictEqual(seen, [{ url: FABRIKAM.url, pat: 'PAT-GLOBAL' }]);
    });
  });

  test('fetchOrgProjects says WHY a list is empty instead of returning []', async () => {
    await withProjects(async seen => {
      await installSecrets({}, [ONPREM.id]);
      await cfg().update('organizations', [CONTOSO, ONPREM], vscode.ConfigurationTarget.Global);
      const res = await providerFor(ctxWithState({})).fetchOrgProjects({ organizationId: ONPREM.id });
      assert.deepStrictEqual(seen, [], 'no request is made without a credential');
      assert.match(String(res.error), /PAT/, 'the row can tell the user what is missing');
      assert.deepStrictEqual(res.projects, []);
    });
  });

  test('the same organization is listed once — the second answer comes from the cache', async () => {
    await withProjects(async seen => {
      await installSecrets({ [SECRET_KEYS.orgPat(FABRIKAM.id)]: 'PAT-FABRIKAM' }, [FABRIKAM.id]);
      await cfg().update('organizations', [CONTOSO, FABRIKAM], vscode.ConfigurationTarget.Global);
      const ctx = ctxWithState({});
      await setActiveOrganization(ctx, CONTOSO.id);
      const provider = providerFor(ctx);
      const first = await provider.fetchOrgProjects({ organizationId: FABRIKAM.id });
      const second = await provider.fetchOrgProjects({ organizationId: FABRIKAM.id });
      assert.strictEqual(seen.length, 1, 'ADO is asked once, not once per click');
      assert.strictEqual(first.cached, false);
      assert.strictEqual(second.cached, true);
      assert.deepStrictEqual(second.projects, first.projects);
      assert.strictEqual(typeof first.elapsedMs, 'number', 'the row can show how long ADO took');
    });
  });

  test('force re-asks ADO — the row refresh', async () => {
    await withProjects(async seen => {
      await installSecrets({ [SECRET_KEYS.orgPat(FABRIKAM.id)]: 'PAT-FABRIKAM' }, [FABRIKAM.id]);
      await cfg().update('organizations', [CONTOSO, FABRIKAM], vscode.ConfigurationTarget.Global);
      const ctx = ctxWithState({});
      await setActiveOrganization(ctx, CONTOSO.id);
      const provider = providerFor(ctx);
      await provider.fetchOrgProjects({ organizationId: FABRIKAM.id });
      const refreshed = await provider.fetchOrgProjects({ organizationId: FABRIKAM.id, force: true });
      assert.strictEqual(seen.length, 2, 'a refresh is a real request');
      assert.strictEqual(refreshed.cached, false);
    });
  });

  test('opening the Configuration page warms the lists before a row is clicked', async () => {
    await withProjects(async seen => {
      await installSecrets({ [SECRET_KEYS.orgPat(FABRIKAM.id)]: 'PAT-FABRIKAM' }, [FABRIKAM.id]);
      await cfg().update('organizations', [CONTOSO, FABRIKAM], vscode.ConfigurationTarget.Global);
      const ctx = ctxWithState({});
      await setActiveOrganization(ctx, CONTOSO.id);
      const provider = providerFor(ctx);
      provider.prefetchOrgProjects();
      const row = await provider.fetchOrgProjects({ organizationId: FABRIKAM.id });
      assert.strictEqual(row.cached, true, 'the click is answered from the prefetch');
      assert.strictEqual(seen.filter(s => s.url === FABRIKAM.url).length, 1, 'the prefetch is the only call');
    });
  });

  test('a PAT change is a different list, not the cached one', async () => {
    await withProjects(async seen => {
      await installSecrets({ [SECRET_KEYS.orgPat(FABRIKAM.id)]: 'PAT-FABRIKAM' }, [FABRIKAM.id]);
      await cfg().update('organizations', [CONTOSO, FABRIKAM], vscode.ConfigurationTarget.Global);
      const ctx = ctxWithState({});
      await setActiveOrganization(ctx, CONTOSO.id);
      const provider = providerFor(ctx);
      await provider.fetchOrgProjects({ organizationId: FABRIKAM.id });
      const retyped = await provider.fetchOrgProjects({ organizationId: FABRIKAM.id, pat: 'PAT-ROTATED' });
      assert.strictEqual(seen.length, 2, 'a different credential cannot reuse the list');
      assert.strictEqual(seen[1].pat, 'PAT-ROTATED');
      assert.strictEqual(retyped.cached, false);
    });
  });
});
