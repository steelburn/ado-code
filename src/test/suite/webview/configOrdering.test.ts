import * as assert from 'assert';
import * as vscode from 'vscode';
import { getActiveOrg, AdoCodeSettings } from '../../../config/settings';
import { ChatViewProvider } from '../../../webview/ChatViewProvider';
import {
  SecretCache,
  setActiveSecretCache,
  resetActiveSecretCache,
} from '../../../config/secretStore';

// Credentials live in secret storage since 0.8.14, so persistSetting needs an
// active cache to write them to — activate() installs the real one.
function installTestSecrets(): void {
  setActiveSecretCache(
    new SecretCache({
      get: async () => undefined,
      store: async () => undefined,
      delete: async () => undefined,
    }),
  );
}

// Regression: PAT / org / project updates from the Configuration page must
// take effect even when the workspace carries an empty or stale active-org
// binding in workspaceState. getActiveOrg consulted workspaceState FIRST and
// honored stored EMPTY strings, so an empty binding (e.g. left by a wizard
// save with no project) shadowed the settings forever → every ADO gate bailed
// with "configure organization, project and PAT first" even though the new PAT
// was saved — the user had to re-run the setup wizard to recover.

function settingsWith(partial: Partial<AdoCodeSettings>): AdoCodeSettings {
  return {
    organizations: [],
    adoOrganization: '',
    adoProject: '',
    adoServerUrl: '',
    adoPat: '',
    llmProvider: 'openai',
    llmApiUrl: '',
    llmApiKey: '',
    llmModel: 'gpt-4o',
    llmChoiceDetectionModel: '',
    llmCapabilityOverrides: [],
    advancedConfig: false,
    llmModeConfigs: {},
    llmModeReasoningEffort: {},
    mode: 'inline',
    actMaxIterations: 20,
    actMaxRunTokens: 0,
    actMaxRunSeconds: 0,
    actTerminalAllowlist: [],
    gitRequireGitRepo: true,
    gitCreateBranchOnTaskStart: true,
    gitRequireCleanTree: false,
    gitPrOnCompletion: false,
    gitProtectedBranches: ['main', 'master'],
    changelogEnabled: true,
    changelogAutoCommit: true,
    changelogPostToAdo: true,
    adoClarificationState: 'Blocked',
    adoWarnOnSparseTask: true,
    ignoreDotAdoCode: true,
    lazyToolSchemas: true,
    queryWorkspace: true,
    agentsAutoReview: true,
    consentHarmlessAutoApprove: false,
    consentAutoApproveTools: [],
    yoloPushApproval: true,
    chatShowThinking: true,
    reviewContext: 'fresh',
    reviewModel: '',
    chatShowToolCalls: true,
    chatInputWhileBusy: 'steer',
    chatSuggestDelegation: true,
    chatDensity: 'comfortable',
    useNativeTokenCounting: false,
    understandingEnabled: true,
    understandingAutoSummarize: true,
    agentsMdSync: true,
    ...partial,
  };
}

function ctxWithState(state: Record<string, unknown>): any {
  return {
    workspaceState: {
      get: (key: string) => state[key],
      update: async (key: string, value: unknown) => { state[key] = value; },
    },
  };
}

suite('getActiveOrg empty-binding fallback', () => {
  test('empty stored bindings fall back to settings (the PAT-save blocker)', () => {
    const settings = settingsWith({ adoOrganization: 'myorg', adoProject: 'MyProj', adoPat: 'NEW-PAT' });
    // workspaceState holds EMPTY bindings — the state a wizard save could leave.
    const ctx = ctxWithState({ 'adoCode.activeOrgName': '', 'adoCode.activeProject': '' });
    const active = getActiveOrg(ctx, settings);
    assert.strictEqual(active.name, 'myorg', 'empty stored org must fall back to settings');
    assert.strictEqual(active.project, 'MyProj', 'empty stored project must fall back to settings');
    assert.strictEqual(active.url, 'https://dev.azure.com/myorg');
  });

  test('missing bindings fall back to settings', () => {
    const settings = settingsWith({ adoOrganization: 'myorg', adoProject: 'MyProj' });
    const active = getActiveOrg(ctxWithState({}), settings);
    assert.strictEqual(active.name, 'myorg');
    assert.strictEqual(active.project, 'MyProj');
  });

  test('a binding whose organization is gone reports it and builds no url from the dead label', () => {
    // Finding 2 retired this assertion: it used to pin the dead binding winning
    // ("workspace-org" resolved to https://dev.azure.com/<that dead label>).
    const settings = settingsWith({
      adoOrganization: 'global-default',
      adoProject: 'GlobalProj',
      organizations: [
        { id: 'dev.azure.com/contoso', name: 'contoso', url: 'https://dev.azure.com/contoso', project: 'Core', pat: '' },
      ],
    });
    const ctx = ctxWithState({ 'adoCode.activeOrgBinding': { orgId: 'workspace-org', project: 'WsProj' } });
    const active = getActiveOrg(ctx, settings);
    assert.strictEqual(active.boundGone, true, 'the dead binding reports itself');
    assert.strictEqual(active.url, '', 'no url is built from the dead binding label');
    assert.strictEqual(active.pat, '', 'no PAT is paired with a dead binding');
    assert.strictEqual(active.name, 'global-default', 'the settings default org is reported instead');
    assert.ok((active.error ?? '').includes('no longer configured'), 'the state is actionable');
  });
});

// ── saveConfig host handler: workspaceState sync on edited fields ──────────
function makeProviderHarness(state: Record<string, unknown>): {
  provider: ChatViewProvider;
  handlers: Array<(m: any) => Promise<void>>;
  posts: any[];
  state: Record<string, unknown>;
  ready: Promise<void>;
} {
  const posts: any[] = [];
  const handlers: Array<(m: any) => Promise<void>> = [];
  const services: any = {
    ado: {
      getWorkItemsAssignedTo: async () => [],
      getMe: async () => ({ displayName: 'Tester', emailAddress: 't@test.local' }),
    },
    git: { workspaceRoot: '' },
  };
  const context = ctxWithState(state);
  const provider = new ChatViewProvider(
    vscode.Uri.file('/tmp/ext'),
    services,
    { ...context, globalState: { get: () => undefined, update: async () => {} }, subscriptions: [] },
    () => {}
  );
  const webviewView: any = {
    onDidDispose: () => {},
    onDidChangeVisibility: () => {},
    webview: {
      options: {},
      html: '',
      postMessage: (m: any) => posts.push(m),
      asWebviewUri: (u: any) => u,
      onDidReceiveMessage: (h: (m: any) => void) => { handlers.push(async (m: any) => h(m)); },
    },
  };
  const ready = (provider as any).resolveWebviewView(webviewView, {}, {});
  return { provider, handlers, posts, state, ready };
}

suite('saveConfig workspaceState sync', () => {
  test('a project edit with no bound organization writes no half-binding', async () => {
    const cfg = vscode.workspace.getConfiguration('adoCode');
    const prevProj = cfg.get<string>('adoProject', '');
    const prevOrg = cfg.get<string>('adoOrganization', '');
    const prevPat = cfg.get<string>('adoPat', '');
    const prevKey = cfg.get<string>('llmApiKey', '');
    const state: Record<string, unknown> = {};
    try {
      await cfg.update('adoOrganization', 'myorg', vscode.ConfigurationTarget.Global);
      await cfg.update('adoProject', 'OldProj', vscode.ConfigurationTarget.Global);
      await cfg.update('adoPat', 'PAT', vscode.ConfigurationTarget.Global);
      await cfg.update('llmApiKey', 'llm-key', vscode.ConfigurationTarget.Global);
      const { handlers, state: st, ready } = makeProviderHarness(state);
      await ready;
      installTestSecrets();

      const payload: Record<string, any> = {};
      for (const key of ['organizations', 'adoOrganization', 'adoProject', 'adoPat', 'adoServerUrl', 'llmProvider', 'llmApiUrl', 'llmApiKey', 'llmModel']) {
        payload[key] = vscode.workspace.getConfiguration('adoCode').get<any>(key);
      }
      payload.adoProject = 'NewProj'; // the user changed the project field
      await handlers[0]({ type: 'saveConfig', config: payload });

      // org+project is ONE binding object (finding 4): a project edit may only
      // move the pair while an organization is bound, so with none bound nothing
      // is written and the legacy single-org path resolves the project from the setting.
      assert.strictEqual(st['adoCode.activeOrgBinding'], undefined, 'a project edit alone writes no half-binding');
      assert.strictEqual(st['adoCode.activeProject'], undefined, 'the retired two-key binding stays retired');
      assert.strictEqual(cfg.get<string>('adoProject'), 'NewProj', 'the setting itself carries the edit');
    } finally {
      resetActiveSecretCache();
      await cfg.update('adoProject', prevProj, vscode.ConfigurationTarget.Global);
      await cfg.update('adoOrganization', prevOrg, vscode.ConfigurationTarget.Global);
      await cfg.update('adoPat', prevPat, vscode.ConfigurationTarget.Global);
      await cfg.update('llmApiKey', prevKey, vscode.ConfigurationTarget.Global);
    }
  });

  test('clearing adoProject clears the project half of the bound pair', async () => {
    const cfg = vscode.workspace.getConfiguration('adoCode');
    const prevProj = cfg.get<string>('adoProject', '');
    const prevOrg = cfg.get<string>('adoOrganization', '');
    const prevPat = cfg.get<string>('adoPat', '');
    const prevKey = cfg.get<string>('llmApiKey', '');
    const prevOrgs = cfg.get<any>('organizations', []);
    const orgId = 'dev.azure.com/myorg';
    const state: Record<string, unknown> = {
      'adoCode.activeOrgBinding': { orgId, project: 'BoundProj' },
    };
    try {
      await cfg.update('organizations', [
        { name: 'myorg', url: 'https://dev.azure.com/myorg', project: '' },
      ], vscode.ConfigurationTarget.Global);
      await cfg.update('adoOrganization', 'myorg', vscode.ConfigurationTarget.Global);
      await cfg.update('adoProject', 'BoundProj', vscode.ConfigurationTarget.Global);
      await cfg.update('adoPat', 'PAT', vscode.ConfigurationTarget.Global);
      await cfg.update('llmApiKey', 'llm-key', vscode.ConfigurationTarget.Global);
      const { handlers, state: st, ready } = makeProviderHarness(state);
      await ready;
      installTestSecrets();

      const payload: Record<string, any> = {};
      for (const key of ['organizations', 'adoOrganization', 'adoProject', 'adoPat', 'adoServerUrl', 'llmProvider', 'llmApiUrl', 'llmApiKey', 'llmModel']) {
        payload[key] = vscode.workspace.getConfiguration('adoCode').get<any>(key);
      }
      payload.adoProject = ''; // the user cleared the project field
      await handlers[0]({ type: 'saveConfig', config: payload });

      const bound = st['adoCode.activeOrgBinding'] as { orgId: string; project: string } | undefined;
      assert.strictEqual(bound?.project, '', 'clearing the project clears the bound pair');
      assert.strictEqual(bound?.orgId, orgId, 'the organization half is untouched by a project edit');
    } finally {
      resetActiveSecretCache();
      await cfg.update('organizations', prevOrgs, vscode.ConfigurationTarget.Global);
      await cfg.update('adoProject', prevProj, vscode.ConfigurationTarget.Global);
      await cfg.update('adoOrganization', prevOrg, vscode.ConfigurationTarget.Global);
      await cfg.update('adoPat', prevPat, vscode.ConfigurationTarget.Global);
      await cfg.update('llmApiKey', prevKey, vscode.ConfigurationTarget.Global);
    }
  });
});
