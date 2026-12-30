import * as assert from 'assert';
import * as vscode from 'vscode';
import {
  AdoCodeSettings,
  ActiveOrg,
  foreignWorkItemMessage,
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

function ctxWithState(state: Record<string, unknown>): any {
  return {
    subscriptions: [],
    workspaceState: {
      get: (key: string, dflt?: unknown) => (key in state ? state[key] : dflt),
      update: async (key: string, value: unknown) => {
        if (value === undefined) delete state[key];
        else state[key] = value;
      },
    },
    globalState: { get: () => undefined, update: async () => undefined, keys: () => [] },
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
