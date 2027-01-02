import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { ChatViewProvider, capTurnTrace, withStoredTraces } from '../../../webview/ChatViewProvider';
import { SecretCache, SECRET_KEYS, setActiveSecretCache, resetActiveSecretCache } from '../../../config/secretStore';
import { createChatEditorSerializer, CHAT_EDITOR_VIEW_TYPE } from '../../../webview/chatEditorSerializer';
import { AgentProgressPanel } from '../../../webview/AgentProgressPanel';
import { SessionMirror } from '../../../webview/SessionMirror';
import {
  isSessionAutoApproved,
  addSessionToolApproval,
  addSessionCommandApproval,
  clearSessionAutoApprovals,
} from '../../../llm/tool-approval-ui';
import { makeScratchDir } from '../utils/scratchDir';
import type { Session } from '../../../shared/messages';
import { WorkItemDraftQueue } from '../../../shared/draftQueue';

/** Fake ExtensionContext whose workspaceState backs a Map (like the real one). */
function makeSessionContext(): any {
  const data = new Map<string, any>();
  return {
    workspaceState: {
      get: (k: string, d?: any) => (data.has(k) ? data.get(k) : d),
      update: async (k: string, v: any) => { data.set(k, v); },
    },
  };
}

/**
 * Minimal Services bundle for ChatViewProvider unit tests. Session bookkeeping
 * (syncTodoSession and the rename/remove message handlers) talks to
 * `services.todos`, so every construction needs at least a no-op to-do store;
 * `overrides` layers the collaborators a specific test cares about
 * (ado, git, understanding, …).
 */
function makeServices(overrides: Record<string, any> = {}): any {
  return {
    todos: {
      setActiveSession() { /* noop */ },
      rename() { /* noop */ },
      removeSession() { /* noop */ },
      removeAll() { /* noop */ },
      setGoal() { /* noop */ },
    },
    ...overrides,
  };
}


suite('ChatViewProvider', () => {
  test('can be instantiated', () => {
    // C-6 fix: Task 8 changed the signature to (extensionUri, services, context, onItemsFetched?).
    const provider = new ChatViewProvider({} as any, makeServices(), {} as any);
    assert.ok(provider);
  });

  test('requestConsent posts a consentRequest card and resolves on approval', async () => {
    const provider = new ChatViewProvider({} as any, makeServices(), {} as any);
    const posted: any[] = [];
    (provider as any)._view = { webview: { postMessage: (m: any) => posted.push(m) } };
    const args = { path: 'a.ts', oldText: 'a', newText: 'b' };
    const decision = provider.requestConsent('edit_file', args);
    const req = posted.find(m => m.type === 'consentRequest');
    assert.ok(req, 'consentRequest message was posted to the webview');
    assert.strictEqual(req.tool, 'edit_file');
    assert.deepStrictEqual(req.args, args);
    assert.ok(req.requestId);
    assert.ok(typeof req.expiresAt === 'number' && req.expiresAt > Date.now(), 'card gets an expiresAt deadline to count down to');
    // Simulate the webview's consentResponse handler (message switch → broker).
    (provider as any).consentBroker.resolve(req.requestId, true);
    assert.strictEqual(await decision, true);
    assert.strictEqual((provider as any).consentBroker.pending, null);
  });

  test('requestConsent denies when the webview rejects', async () => {
    const provider = new ChatViewProvider({} as any, makeServices(), {} as any);
    const posted: any[] = [];
    (provider as any)._view = { webview: { postMessage: (m: any) => posted.push(m) } };
    const decision = provider.requestConsent('add_comment', { id: 5, text: 'hi' });
    const req = posted.find(m => m.type === 'consentRequest');
    (provider as any).consentBroker.resolve(req.requestId, false);
    assert.strictEqual(await decision, false);
  });

  test('setWorking tracks depth and shows/hides the status-bar indicator', () => {
    const provider = new ChatViewProvider({} as any, makeServices(), {} as any);
    let shown = 0;
    let hidden = 0;
    const bar: any = { show: () => shown++, hide: () => hidden++, text: '', tooltip: '' };
    provider.setWorkingStatusBar(bar);

    provider.setWorking(true);   // depth 1 → show
    provider.setWorking(true);   // depth 2 → still shown
    provider.setWorking(false);  // depth 1 → still shown
    provider.setWorking(false);  // depth 0 → hide
    assert.strictEqual(shown, 1, 'indicator shown once while any work is in flight');
    assert.strictEqual(hidden, 1, 'indicator hidden once all work finished');

    // Over-drain clamps at 0 — no crash, no redundant hide.
    provider.setWorking(false);
    assert.strictEqual(hidden, 1, 'no extra hide once already idle');
  });

  test('setWorking shows a spinner text while active and clears it when idle', () => {
    const provider = new ChatViewProvider({} as any, makeServices(), {} as any);
    const bar: any = { show: () => {}, hide: () => {}, text: '', tooltip: '' };
    provider.setWorkingStatusBar(bar);

    provider.setWorking(true);
    assert.ok(bar.text.includes('Working'), 'spinner text set while working');
    provider.setWorking(false);
    assert.strictEqual(bar.text, '', 'text cleared when idle');
  });

  test('first user message auto-creates a session named from the message', async () => {
    const provider = new ChatViewProvider({} as any, makeServices(), makeSessionContext());
    const posted: any[] = [];
    (provider as any)._view = { webview: { postMessage: (m: any) => posted.push(m) } };

    await (provider as any).ensureSession('fix the login bug');
    const sessions = (provider as any).getSessions();
    assert.strictEqual(sessions.length, 1, 'one session created');
    assert.strictEqual(sessions[0].name, 'fix the login bug', 'named from the first message');
    assert.strictEqual((provider as any).getActiveSessionId(), sessions[0].id, 'session set active');

    const listMsg = posted.find((m: any) => m.type === 'sessionList');
    assert.ok(listMsg, 'sessionList posted after creation');
    assert.strictEqual(listMsg.sessions.length, 1);
    assert.strictEqual(listMsg.activeId, sessions[0].id);

    // Subsequent messages must NOT stack new sessions.
    await (provider as any).ensureSession('another message');
    assert.strictEqual((provider as any).getSessions().length, 1, 'no second session on later messages');
  });

  test('ensureSession is a no-op when an active session already exists', async () => {
    const provider = new ChatViewProvider({} as any, makeServices(), makeSessionContext());
    await provider.createNewSession();
    await (provider as any).ensureSession('hello');
    assert.strictEqual((provider as any).getSessions().length, 1);
    assert.strictEqual((provider as any).getActiveSessionId(), (provider as any).getSessions()[0].id);
  });

  test('requestConsent skips the prompt for a session-approved tool', async () => {
    clearSessionAutoApprovals();
    addSessionToolApproval('edit_file');
    const provider = new ChatViewProvider({} as any, makeServices(), {} as any);
    const posted: any[] = [];
    (provider as any)._view = { webview: { postMessage: (m: any) => posted.push(m) } };

    const decision = await provider.requestConsent('edit_file', { path: 'a.ts', oldText: 'a', newText: 'b' });
    assert.strictEqual(decision, true, 'session-approved tool auto-approves');
    assert.ok(!posted.find((m: any) => m.type === 'consentRequest'), 'no consent card posted');
  });

  test('requestConsent skips the prompt for a session-approved terminal command (inline mode)', async () => {
    clearSessionAutoApprovals();
    addSessionCommandApproval('npm test');
    const provider = new ChatViewProvider({} as any, makeServices(), {} as any);
    const posted: any[] = [];
    (provider as any)._view = { webview: { postMessage: (m: any) => posted.push(m) } };

    const decision = await provider.requestConsent('run_terminal_command', { command: 'npm test' });
    assert.strictEqual(decision, true, 'session-approved command auto-approves');
    assert.ok(!posted.find((m: any) => m.type === 'consentRequest'), 'no consent card posted');
  });

  test('sendMessage (choice-card answer) routes to handleUserMessage — never dropped', async () => {
    // Regression: the webview posts {type:'sendMessage'} when the user picks
    // an option on an AI-posed question. The host switch had no such case, so
    // the answer was silently dropped and the chat went stale (spinner on, no
    // LLM turn). Drive the REAL message switch and assert routing.
    const provider = new ChatViewProvider(vscode.Uri.file('/tmp/ext'), makeServices(), makeSessionContext());
    const handlers: Array<(msg: any) => void> = [];
    const webviewView: any = {
      onDidDispose: () => {},
      onDidChangeVisibility: () => {},
      webview: {
        options: {},
        html: '',
        postMessage: () => {},
        asWebviewUri: (u: any) => u,
        onDidReceiveMessage: (h: (msg: any) => void) => { handlers.push(h); },
      },
    };
    // Stub the LLM turn so the test only verifies ROUTING, not the API call.
    let routed: string | null = null;
    (provider as any).handleUserMessage = async (content: string) => { routed = content; };

    await (provider as any).resolveWebviewView(webviewView, {}, {});

    assert.strictEqual(handlers.length, 1, 'message handler was registered');
    await handlers[0]({ type: 'sendMessage', content: 'Option B — use the refactor' });
    assert.strictEqual(routed, 'Option B — use the refactor', 'sendMessage content reached handleUserMessage');
  });

  test('userMessage still routes content + images to handleUserMessage', async () => {
    const provider = new ChatViewProvider(vscode.Uri.file('/tmp/ext'), makeServices(), makeSessionContext());
    const handlers: Array<(msg: any) => void> = [];
    const webviewView: any = {
      onDidDispose: () => {},
      onDidChangeVisibility: () => {},
      webview: {
        options: {},
        html: '',
        postMessage: () => {},
        asWebviewUri: (u: any) => u,
        onDidReceiveMessage: (h: (msg: any) => void) => { handlers.push(h); },
      },
    };
    const routed: any[] = [];
    (provider as any).handleUserMessage = async (content: string, images?: any[]) => { routed.push({ content, images }); };

    await (provider as any).resolveWebviewView(webviewView, {}, {});

    await handlers[0]({ type: 'userMessage', content: 'hi', images: [{ dataUrl: 'data:image/png;base64,x' }] });
    assert.strictEqual(routed.length, 1);
    assert.strictEqual(routed[0].content, 'hi');
    assert.strictEqual(routed[0].images.length, 1);
  });

  test('createNewSession clears session approvals (no leak into the new chat)', async () => {
    clearSessionAutoApprovals();
    addSessionToolApproval('edit_file');
    const provider = new ChatViewProvider({} as any, makeServices(), makeSessionContext());

    await provider.createNewSession();
    assert.strictEqual(isSessionAutoApproved('edit_file'), false, 'approvals reset on new session');
  });

  test('commit_worktree refuses failed runs unless allowFailed overrides', async () => {
    let committed = 0;
    const services: any = {
      git: { commitWorktreeChanges: async () => { committed++; return { committed: true, hash: 'abc1234' }; } },
    };
    const provider = new ChatViewProvider({} as any, makeServices(services), {} as any);
    (provider as any).agentRunner = { listRuns: () => [{ id: 'run-1', workItemId: 42, title: 'Fix login', status: 'failed' }] };
    provider.setAgentRunner((provider as any).agentRunner);
    (provider as any).executor.setMode('act');

    const denied = await (provider as any).executor.execute('commit_worktree', { runId: 'run-1' });
    const deniedObj = JSON.parse(denied);
    assert.strictEqual(deniedObj.committed, false, 'failed run blocked by default');
    assert.ok(String(deniedObj.reason).includes('failed'), 'reason names the failed status');
    assert.strictEqual(committed, 0, 'no commit attempted for the failed run');

    const allowed = await (provider as any).executor.execute('commit_worktree', { runId: 'run-1', allowFailed: true });
    assert.strictEqual(JSON.parse(allowed).committed, true, 'allowFailed commits anyway');
    assert.strictEqual(committed, 1);
  });

  test('commit_worktree still refuses running runs (regression)', async () => {
    const services: any = {
      git: { commitWorktreeChanges: async () => ({ committed: true, hash: 'abc' }) },
    };
    const provider = new ChatViewProvider({} as any, makeServices(services), {} as any);
    (provider as any).agentRunner = { listRuns: () => [{ id: 'run-1', status: 'running' }] };
    provider.setAgentRunner((provider as any).agentRunner);
    (provider as any).executor.setMode('act');

    const res = await (provider as any).executor.execute('commit_worktree', { runId: 'run-1' });
    assert.strictEqual(JSON.parse(res).committed, false, 'running run still blocked');
  });

  test('create_pull_request refuses protected base branches', async () => {
    const cfg = vscode.workspace.getConfiguration('adoCode');
    const prev = cfg.get<string[]>('git.protectedBranches', ['main', 'master']);
    try {
      await cfg.update('git.protectedBranches', ['main'], vscode.ConfigurationTarget.Global);
      let prCalled = false;
      const services: any = {
        git: { workspaceRoot: '/tmp/repo', getBaseBranch: async () => 'main' },
        ado: { createPullRequest: async () => { prCalled = true; return { pullRequestId: 1, url: 'x' }; } },
      };
      const provider = new ChatViewProvider({} as any, makeServices(services), {} as any);
      (provider as any).agentRunner = { listRuns: () => [{ id: 'run-1', branch: 'feature/ado-42', workItemId: 42, title: 'Fix', status: 'succeeded' }] };
      provider.setAgentRunner((provider as any).agentRunner);
      (provider as any).executor.setMode('act');

      const res = await (provider as any).executor.execute('create_pull_request', { runId: 'run-1' });
      assert.ok(String(res).includes('protected branch'), 'refusal names the protected branch');
      assert.strictEqual(prCalled, false, 'createPullRequest never called for a protected base');
    } finally {
      await cfg.update('git.protectedBranches', prev, vscode.ConfigurationTarget.Global);
    }
  });

  test('create_pull_request passes for a normal base branch', async () => {
    const services: any = {
      git: { workspaceRoot: '/tmp/repo', getBaseBranch: async () => 'develop' },
      ado: { createPullRequest: async () => ({ pullRequestId: 7, url: 'https://dev.azure.com/x' }) },
    };
    const provider = new ChatViewProvider({} as any, makeServices(services), {} as any);
    (provider as any).agentRunner = { listRuns: () => [{ id: 'run-1', branch: 'feature/ado-42', workItemId: 42, title: 'Fix', status: 'succeeded' }] };
    provider.setAgentRunner((provider as any).agentRunner);
    (provider as any).executor.setMode('act');

    const res = await (provider as any).executor.execute('create_pull_request', { runId: 'run-1' });
    assert.ok(String(res).includes('pullRequestId'), 'PR created for a normal base');
  });
});

// ── refreshWorkItems hierarchy expansion ────────────────────────────
function workItem(id: number, parentId?: number, type = 'Task', assignedTo = 'Me'): any {
  const fields: Record<string, any> = {
    'System.Id': id,
    'System.Title': `Item ${id}`,
    'System.State': 'Active',
    'System.AssignedTo': { displayName: assignedTo, uniqueName: `${assignedTo.replace(/\s+/g, '')}@org.com` },
    'System.WorkItemType': type,
  };
  if (parentId !== undefined) fields['System.Parent'] = { id: parentId };
  return { id, fields, _links: {} };
}

function makeRefreshProvider(services: any) {
  const treeItems: any[] = [];
  const posts: any[] = [];
  const provider = new ChatViewProvider(
    {} as any,
    makeServices(services),
    { workspaceState: { get: () => undefined, update: async () => {} } } as any,
    (items: any[]) => treeItems.push(...items)
  );
  (provider as any).postMessage = (m: any) => posts.push(m);
  (provider as any)._view = {};
  return { provider, treeItems, posts };
}

async function withAdoSettings<T>(fn: () => Promise<T>): Promise<T> {
  const cfg = vscode.workspace.getConfiguration('adoCode');
  await cfg.update('adoOrganization', 'testorg', vscode.ConfigurationTarget.Global);
  await cfg.update('adoProject', 'Proj', vscode.ConfigurationTarget.Global);
  // Credentials live in SecretStorage since 0.8.14; the config key is ignored.
  const secrets = new SecretCache({
    get: async (key: string) => (key === SECRET_KEYS.adoPat ? 'pat' : undefined),
    store: async () => { /* noop */ },
    delete: async () => { /* noop */ },
  });
  await secrets.hydrate();
  setActiveSecretCache(secrets);
  try {
    return await fn();
  } finally {
    await cfg.update('adoOrganization', undefined, vscode.ConfigurationTarget.Global);
    await cfg.update('adoProject', undefined, vscode.ConfigurationTarget.Global);
    resetActiveSecretCache();
  }
}

suite('ChatViewProvider refreshWorkItems', () => {
  test('expands hierarchy for the trees and marks non-base items as context', async () => {
    const baseTask = workItem(3, 2, 'Task');
    const parentStory = workItem(2, undefined, 'User Story', 'Other');
    const services: any = {
      ado: {
        getWorkItemsAssignedTo: async () => [baseTask],
        getUnassignedWorkItems: async () => [],
        expandHierarchy: async (_p: string, base: any[]) => [...base, parentStory],
      },
    };
    const { provider, treeItems } = makeRefreshProvider(services);

    await withAdoSettings(async () => {
      await (provider as any).refreshWorkItems();
    });

    assert.strictEqual(treeItems.length, 2, 'tree receives base + expanded items');
    const task = treeItems.find((t: any) => t.id === 3);
    const story = treeItems.find((t: any) => t.id === 2);
    assert.strictEqual(task.isContext, false, 'base item is not context');
    assert.strictEqual(story.isContext, true, 'expanded parent is marked context');
    assert.strictEqual(task.parentId, 2, 'parentId preserved for nesting');
  });

  test('falls back to the base set when hierarchy expansion fails', async () => {
    const baseTask = workItem(3, 2, 'Task');
    const services: any = {
      ado: {
        getWorkItemsAssignedTo: async () => [baseTask],
        getUnassignedWorkItems: async () => [],
        expandHierarchy: async () => { throw new Error('boom'); },
      },
    };
    const { provider, treeItems } = makeRefreshProvider(services);

    await withAdoSettings(async () => {
      await (provider as any).refreshWorkItems();
    });

    assert.strictEqual(treeItems.length, 1, 'base items still reach the tree');
    assert.strictEqual(treeItems[0].id, 3);
    assert.strictEqual(treeItems[0].isContext, false);
  });

  test('maps bare-number System.Parent into parentId', async () => {
    // Some ADO orgs serialize System.Parent as a plain integer — the summary
    // mapping must still produce a parentId so the tree can nest.
    const baseTask = {
      id: 3,
      fields: {
        'System.Id': 3,
        'System.Title': 'My task',
        'System.State': 'Active',
        'System.AssignedTo': { displayName: 'Me', uniqueName: 'me@org.com' },
        'System.WorkItemType': 'Task',
        'System.Parent': 2,
      },
      _links: {},
    };
    const services: any = {
      ado: {
        getWorkItemsAssignedTo: async () => [baseTask],
        getUnassignedWorkItems: async () => [],
        expandHierarchy: async (_p: string, base: any[]) => base,
      },
    };
    const { provider, treeItems } = makeRefreshProvider(services);

    await withAdoSettings(async () => {
      await (provider as any).refreshWorkItems();
    });

    assert.strictEqual(treeItems[0].parentId, 2, 'bare-number parent becomes parentId');
  });

  test('setWorkItemsMode switches which dataset the tree fetches', async () => {
    const called: string[] = [];
    const services: any = {
      ado: {
        getWorkItemsAssignedTo: async () => { called.push('mine'); return []; },
        getUnassignedWorkItems: async () => { called.push('unassigned'); return []; },
        getAllWorkItems: async () => { called.push('all'); return []; },
        expandHierarchy: async (_p: string, base: any[]) => base,
      },
    };
    const { provider } = makeRefreshProvider(services);

    await withAdoSettings(async () => {
      // Default mode is 'mine'
      await (provider as any).refreshWorkItems();
      await (provider as any).setWorkItemsMode('unassigned');
      await (provider as any).setWorkItemsMode('all');
      // Same mode again — must not re-fetch
      await (provider as any).setWorkItemsMode('all');
    });

    assert.strictEqual(provider.getWorkItemsMode(), 'all', 'mode persisted');
    assert.deepStrictEqual(called, ['mine', 'unassigned', 'all'], 'one fetch per distinct mode');
  });

  test('refreshWorkItems in all mode fetches every open item', async () => {
    const assigned = workItem(1, undefined, 'Feature', 'Me');
    const unassignedTask = workItem(2, 1, 'Task', '');
    const services: any = {
      ado: {
        getAllWorkItems: async () => [assigned, unassignedTask],
        expandHierarchy: async (_p: string, base: any[]) => base,
      },
    };
    const { provider, treeItems } = makeRefreshProvider(services);

    await withAdoSettings(async () => {
      await (provider as any).setWorkItemsMode('all');
    });

    assert.strictEqual(treeItems.length, 2, 'assigned + unassigned both visible in all mode');
    const task = treeItems.find((t: any) => t.id === 2);
    assert.strictEqual(task.isContext, false, 'base items are not context in all mode');
  });

  test('openAgentProgress opens the live progress panel for a run', async () => {
    const provider = new ChatViewProvider({} as any, makeServices(), {} as any);
    const fakeRunner: any = {
      listRuns: () => [{
        id: 'run-1-42', workItemId: 42, agent: 'claude', workdir: '/tmp',
        status: 'running', startedAt: new Date().toISOString(),
      }],
      getRunOutput: (id: string) => (id === 'run-1-42' ? 'streamed output' : ''),
    };
    (provider as any).agentRunner = fakeRunner;

    const shown: Array<{ run: any; output: any }> = [];
    const originalShow = (AgentProgressPanel as any).show;
    (AgentProgressPanel as any).show = (_ctx: any, run: any, output: any) => { shown.push({ run, output }); };
    try {
      await provider.handleAgentMessage({ type: 'openAgentProgress', runId: 'run-1-42' } as any);
      assert.strictEqual(shown.length, 1, 'panel opened once');
      assert.strictEqual(shown[0].run.id, 'run-1-42');
      assert.strictEqual(shown[0].output, 'streamed output', 'backfilled with accumulated output');

      await provider.handleAgentMessage({ type: 'openAgentProgress', runId: 'missing' } as any);
      assert.strictEqual(shown.length, 1, 'missing run opens nothing');
    } finally {
      (AgentProgressPanel as any).show = originalShow;
    }
  });
});

suite('ChatViewProvider proposed-tasks parsing', () => {
  const JSON_TASK = {
    workItemType: 'Task', title: 'T1', description: 'd',
    acceptanceCriteria: 'a', assignedTo: '', tags: '',
  };

  test('parseProposedTasks extracts tasks from the exact JSON fence', () => {
    const provider = new ChatViewProvider({} as any, makeServices(), {} as any);
    const text = 'Breakdown reasoning here.\n## PROPOSED_TASKS\n```json\n' +
      JSON.stringify([JSON_TASK]) + '\n```';
    const r = (provider as any).parseProposedTasks(text);
    assert.ok(r, 'JSON fence must be parsed');
    assert.strictEqual(r.tasks.length, 1);
    assert.strictEqual(r.tasks[0].title, 'T1');
    assert.ok(r.analysis.includes('Breakdown'));
  });

test('parseProposedTasks carries localId/parentLocalId from the model JSON', () => {
    const provider = new ChatViewProvider({} as any, makeServices(), {} as any);
    const text = '## PROPOSED_TASKS\n```json\n' + JSON.stringify([
      { localId: 's1', workItemType: 'User Story', title: 'Export', description: '',
        acceptanceCriteria: '', assignedTo: '', tags: '' },
      { localId: 't1', parentLocalId: 's1', workItemType: 'Task', title: 'Wire print CSS',
        description: '', acceptanceCriteria: '', assignedTo: '', tags: '' },
    ]) + '\n```';
    const r = (provider as any).parseProposedTasks(text);
    assert.ok(r, 'nested breakdown must parse');
    assert.strictEqual(r.tasks[0].localId, 's1');
    assert.strictEqual(r.tasks[1].localId, 't1');
    assert.strictEqual(r.tasks[1].parentLocalId, 's1', 'parentLocalId must survive parsing');
  });

  test('a parsed parentLocalId child reaches the queue as a draft parent', () => {
    const provider = new ChatViewProvider({} as any, makeServices(), {} as any);
    const text = '## PROPOSED_TASKS\n```json\n' + JSON.stringify([
      { localId: 's1', workItemType: 'User Story', title: 'Export', description: '',
        acceptanceCriteria: '', assignedTo: '', tags: '' },
      { localId: 't1', parentLocalId: 's1', workItemType: 'Task', title: 'Wire print CSS',
        description: '', acceptanceCriteria: '', assignedTo: '', tags: '' },
    ]) + '\n```';
    const parsed = (provider as any).parseProposedTasks(text);

    // The mapping createProposedTasksFromEditor performs — the wire under test.
    const queue = new WorkItemDraftQueue(() => {
      throw new Error('executor must not run: this test only enqueues');
    });
    const rows = queue.enqueueMany(parsed.tasks.map((task: any) => ({
      workItemType: task.workItemType,
      title: task.title,
      description: task.description,
      acceptanceCriteria: task.acceptanceCriteria,
      assignedTo: task.assignedTo,
      tags: task.tags,
      parentWorkItemId: 4242,
      localId: task.localId,
      parentLocalId: task.parentLocalId,
      origin: 'breakdown' as const,
    })));

    assert.strictEqual(rows.length, 2);
    assert.deepStrictEqual(rows[0].parentRef, { kind: 'ado', id: 4242 },
      'an entry without parentLocalId hangs off the active work item');
    assert.deepStrictEqual(rows[1].parentRef, { kind: 'draft', id: rows[0].id },
      'the child must point at the drafted parent, not be flattened onto 4242');
  });

  test('nesting survives the staged-markdown round trip', () => {
    const provider = new ChatViewProvider({} as any, makeServices(), {} as any);
    const blank = { description: '', acceptanceCriteria: '', assignedTo: '', tags: '' };
    const md = (provider as any).formatTasksForEditor(4242, 'Export story', [
      { localId: 's1', workItemType: 'Task', title: 'Parent task', ...blank },
      { localId: 't1', parentLocalId: 's1', workItemType: 'Task', title: 'Child task', ...blank },
    ]);
    const back = (provider as any).parseCheckedTasks(md);
    assert.strictEqual(back.length, 2);
    assert.strictEqual(back[0].localId, 's1');
    assert.strictEqual(back[1].parentLocalId, 's1', 'parentLocalId must round-trip through the editor');
    assert.strictEqual(back[1].tags, '', 'the nesting bullets must not leak into Tags');
  });

  test('parseProposedTasks falls back to a numbered list when the model skips JSON', () => {
    const provider = new ChatViewProvider({} as any, makeServices(), {} as any);
    const text = '## PROPOSED_TASKS\n' +
      '1. **Set up CI** — add pipeline\n' +
      '2. Write tests\n' +
      '3. Add docs';
    const r = (provider as any).parseProposedTasks(text);
    assert.ok(r, 'numbered list must be parsed');
    assert.strictEqual(r.tasks.length, 3);
    assert.strictEqual(r.tasks[0].title, 'Set up CI — add pipeline', 'bold markers stripped');
    assert.strictEqual(r.tasks[0].workItemType, 'Task', 'defaults to Task type');
    assert.strictEqual(r.tasks[2].title, 'Add docs');
  });

  test('parseProposedTasks tolerates fence casing, bare fences, and missing fences', () => {
    const provider = new ChatViewProvider({} as any, makeServices(), {} as any);
    const json = JSON.stringify([JSON_TASK]);
    for (const block of [
      '```JSON\n' + json + '\n```',
      '```\n' + json + '\n```',
      json, // no fence at all
    ]) {
      const r = (provider as any).parseProposedTasks('## PROPOSED_TASKS\n' + block);
      assert.ok(r, 'block must be parsed');
      assert.strictEqual(r.tasks.length, 1);
    }
  });

  test('parseProposedTasks returns null without a heading or with no tasks', () => {
    const provider = new ChatViewProvider({} as any, makeServices(), {} as any);
    assert.strictEqual((provider as any).parseProposedTasks('1. foo\n2. bar'), null);
    assert.strictEqual((provider as any).parseProposedTasks('## PROPOSED_TASKS\n(nothing here)'), null);
  });

  test('parseCheckedTasks preserves multi-line fields with numbered items and skips unchecked', () => {
    const provider = new ChatViewProvider({} as any, makeServices(), {} as any);
    const content = [
      '# Proposed Tasks for #1: Story',
      '',
      '## [x] Task 1: Add login',
      '- **Type:** Task',
      '- **Description:** Implement the form.',
      '  1. Add fields',
      '  2. Add validation',
      '- **Acceptance Criteria:** User can log in.',
      '  - With a sub-bullet',
      '',
      '## [ ] Task 2: skipped',
      '- **Type:** Task',
      '- **Description:** nope',
      '',
      '## [x] Task 3: Last',
      '- **Type:** Bug',
      '- **Description:** tail field no newline',
    ].join('\n');
    const tasks = (provider as any).parseCheckedTasks(content);
    assert.strictEqual(tasks.length, 2, 'unchecked sections are skipped');
    assert.strictEqual(tasks[0].title, 'Add login');
    assert.strictEqual(
      tasks[0].description,
      'Implement the form.\n  1. Add fields\n  2. Add validation',
      'numbered sub-items survive the round-trip'
    );
    assert.strictEqual(tasks[0].acceptanceCriteria, 'User can log in.\n  - With a sub-bullet');
    assert.strictEqual(tasks[1].workItemType, 'Bug');
  });

  test('maximizeWizard hides sibling sidebar views on wizard open and restores them on close', async () => {
    const provider = new ChatViewProvider(vscode.Uri.file('/tmp/ext'), makeServices(), makeSessionContext());
    const handlers: Array<(msg: any) => void> = [];
    const webviewView: any = {
      onDidDispose: () => {},
      onDidChangeVisibility: () => {},
      webview: {
        options: {},
        html: '',
        postMessage: () => {},
        asWebviewUri: (u: any) => u,
        onDidReceiveMessage: (h: (msg: any) => void) => { handlers.push(h); },
      },
    };
    const executed: string[] = [];
    const orig = vscode.commands.executeCommand;
    (vscode.commands as any).executeCommand = async (id: string) => { executed.push(id); };
    try {
      await (provider as any).resolveWebviewView(webviewView, {}, {});
      const toggles = () => executed.filter(id => id.endsWith('.toggleVisibility'));

      await handlers[0]({ type: 'maximizeWizard', active: true });
      assert.deepStrictEqual(toggles(), [
        'adoCode.workItems.toggleVisibility',
        'adoCode.status.toggleVisibility',
        'adoCode.worktrees.toggleVisibility',
      ], 'all three sibling views hidden when a wizard opens');

      // Repeated open while already open must not double-toggle.
      await handlers[0]({ type: 'maximizeWizard', active: true });
      assert.strictEqual(toggles().length, 3, 'no duplicate toggles for a repeated open');

      await handlers[0]({ type: 'maximizeWizard', active: false });
      assert.deepStrictEqual(toggles().slice(3), toggles().slice(0, 3), 'close restores exactly the views that were hidden');
    } finally {
      (vscode.commands as any).executeCommand = orig;
    }
  });

  /** Build a resolvable webview stub that records posts + visibility changes. */
  function makeTrackedWebview() {
    const handlers: Array<(msg: any) => void> = [];
    const visibilityHandlers: Array<() => void> = [];
    const posted: any[] = [];
    const webviewView: any = {
      visible: true,
      onDidDispose: () => {},
      onDidChangeVisibility: (h: () => void) => visibilityHandlers.push(h),
      webview: {
        options: {},
        html: '',
        postMessage: (m: any) => posted.push(m),
        asWebviewUri: (u: any) => u,
        onDidReceiveMessage: (h: (msg: any) => void) => { handlers.push(h); },
      },
    };
    return { webviewView, handlers, visibilityHandlers, posted };
  }

  test('prompt timeouts pause while the chat view is hidden and resume when it returns', async () => {
    const provider = new ChatViewProvider(vscode.Uri.file('/tmp/ext'), makeServices(), makeSessionContext());
    const { webviewView, visibilityHandlers, posted } = makeTrackedWebview();
    await (provider as any).resolveWebviewView(webviewView, {}, {});

    const decision = provider.requestConsent('edit_file', { path: 'a.ts' });
    const consentBroker = (provider as any).consentBroker;
    assert.strictEqual(consentBroker.paused, false, 'not paused while the view is visible');

    // Switch away → frozen.
    webviewView.visible = false;
    await visibilityHandlers[0]();
    assert.strictEqual(consentBroker.paused, true, 'consent timer frozen while the view is hidden');

    // Return → resumed with a re-posted deadline.
    webviewView.visible = true;
    await visibilityHandlers[0]();
    assert.strictEqual(consentBroker.paused, false, 'consent timer resumes when the view returns');
    const repost = posted.filter((m: any) => m.type === 'consentRequest').pop();
    assert.ok(repost, 'pending consent card re-posted on return');
    assert.ok(typeof repost.expiresAt === 'number' && repost.expiresAt > Date.now(), 're-posted with a fresh countdown deadline');

    consentBroker.resolve(repost.requestId, true);
    assert.strictEqual(await decision, true);
  });

  test('pending confirmations pause while the chat view is hidden and re-post on return', async () => {
    const provider = new ChatViewProvider(vscode.Uri.file('/tmp/ext'), makeServices(), makeSessionContext());
    const { webviewView, visibilityHandlers, posted } = makeTrackedWebview();
    await (provider as any).resolveWebviewView(webviewView, {}, {});

    const decision = provider.requestConfirmation('Delete Session', 'Really?', [
      { label: 'Delete', value: 'confirm' },
      { label: 'Cancel', value: 'cancel' },
    ]);
    const confirmBroker = (provider as any).confirmBroker;
    webviewView.visible = false;
    await visibilityHandlers[0]();
    assert.strictEqual(confirmBroker.paused, true, 'confirmation timer frozen while the view is hidden');

    webviewView.visible = true;
    await visibilityHandlers[0]();
    assert.strictEqual(confirmBroker.paused, false, 'confirmation timer resumes when the view returns');
    const repost = posted.filter((m: any) => m.type === 'confirmationRequest').pop();
    assert.ok(repost && repost.title === 'Delete Session', 'pending confirmation re-posted on return');
    assert.ok(repost.expiresAt > Date.now(), 're-posted with a fresh countdown deadline');
    (provider as any).confirmBroker.resolve(repost.requestId, 'confirm');
    assert.strictEqual(await decision, 'confirm');
  });

  test('opening a full-page wizard pauses pending prompts; closing it resumes and re-posts', async () => {
    const provider = new ChatViewProvider(vscode.Uri.file('/tmp/ext'), makeServices(), makeSessionContext());
    const { webviewView, handlers, posted } = makeTrackedWebview();
    await (provider as any).resolveWebviewView(webviewView, {}, {});

    const decision = provider.requestConsent('add_comment', { id: 1, text: 'hi' });
    const consentBroker = (provider as any).consentBroker;

    // Wizard opens (Configuration page / project creation) → freeze.
    await handlers[0]({ type: 'maximizeWizard', active: true });
    assert.strictEqual(consentBroker.paused, true, 'consent frozen while the wizard is open');

    // User presses Back → resume + re-post the card with the remaining time.
    await handlers[0]({ type: 'maximizeWizard', active: false });
    assert.strictEqual(consentBroker.paused, false, 'consent resumes when the wizard closes');
    const repost = posted.filter((m: any) => m.type === 'consentRequest').pop();
    assert.ok(repost, 'pending consent re-posted after the wizard closes');
    assert.ok(repost.expiresAt > Date.now(), 're-posted with a fresh countdown deadline');

    consentBroker.resolve(repost.requestId, true);
    assert.strictEqual(await decision, true);
  });

  test("kebab 'Configuration…' routes to the in-webview Configuration page", async () => {
    const provider = new ChatViewProvider(vscode.Uri.file('/tmp/ext'), makeServices(), makeSessionContext());
    const handlers: Array<(msg: any) => void> = [];
    const posted: any[] = [];
    const webviewView: any = {
      onDidDispose: () => {},
      onDidChangeVisibility: () => {},
      webview: {
        options: {},
        html: '',
        postMessage: (m: any) => posted.push(m),
        asWebviewUri: (u: any) => u,
        onDidReceiveMessage: (h: (msg: any) => void) => { handlers.push(h); },
      },
    };
    await (provider as any).resolveWebviewView(webviewView, {}, {});
    await handlers[0]({ type: 'openSettings' });
    const openMsg = posted.find(m => m.type === 'openSettings');
    assert.ok(openMsg, 'host posts openSettings back to the webview (in-app Configuration page)');
  });
});

// ── Moving the chat between the sidebar and the editor area ────────────────
// Prompt cards (tool consent / confirmation) render in whichever webview
// hosts the conversation. Moving the chat into the editor creates a fresh
// webview, so pending cards must be re-posted there — otherwise the popup the
// user was looking at in the sidebar silently disappears.

suite('ChatViewProvider · chat in the editor area', () => {
  /** Fake editor panel: records posts, exposes dispose / view-state hooks. */
  function makeFakePanel() {
    const posted: any[] = [];
    const disposeHandlers: Array<() => void> = [];
    const viewStateHandlers: Array<(e: any) => void> = [];
    let disposed = false;
    const panel: any = {
      iconPath: undefined,
      webview: {
        options: {},
        html: '',
        cspSource: 'test-csp',
        postMessage: (m: any) => posted.push(m),
        asWebviewUri: (u: any) => u,
        onDidReceiveMessage: (_h: (msg: any) => void) => { /* noop */ },
      },
      onDidDispose: (h: () => void) => disposeHandlers.push(h),
      onDidChangeViewState: (h: (e: any) => void) => viewStateHandlers.push(h),
      reveal: () => { /* noop */ },
      dispose: () => {
        if (disposed) return;
        disposed = true;
        disposeHandlers.forEach(h => h());
      },
    };
    return { panel, posted, viewStateHandlers };
  }

  /** Sidebar webview view stub: records posts + visibility changes. */
  function makeSidebarView() {
    const handlers: Array<(msg: any) => void> = [];
    const visibilityHandlers: Array<() => void> = [];
    const posted: any[] = [];
    const webviewView: any = {
      visible: true,
      show: () => { /* noop */ },
      onDidDispose: () => { /* noop */ },
      onDidChangeVisibility: (h: () => void) => visibilityHandlers.push(h),
      webview: {
        options: {},
        html: '',
        cspSource: 'test-csp',
        postMessage: (m: any) => posted.push(m),
        asWebviewUri: (u: any) => u,
        onDidReceiveMessage: (h: (msg: any) => void) => handlers.push(h),
      },
    };
    return { webviewView, handlers, visibilityHandlers, posted };
  }

  /** Provider whose editor panel is a fake — no real editor tab in tests. */
  class EditorAreaProvider extends ChatViewProvider {
    public fakePanel: any = undefined;
    protected createChatEditorPanel(): vscode.WebviewPanel {
      return this.fakePanel;
    }
  }

  function makeProvider() {
    const provider = new EditorAreaProvider(vscode.Uri.file('/tmp/ext'), {} as any, makeSessionContext());
    const fake = makeFakePanel();
    provider.fakePanel = fake.panel;
    return { provider, fake };
  }

  test('a pending tool-consent card follows the chat into the editor area', async () => {
    const { provider, fake } = makeProvider();
    const sidebar = makeSidebarView();
    await (provider as any).resolveWebviewView(sidebar.webviewView, {}, {});

    const decision = provider.requestConsent('edit_file', { path: 'a.ts' });
    const inSidebar = sidebar.posted.filter((m: any) => m.type === 'consentRequest').pop();
    assert.ok(inSidebar, 'consent card requested while the chat is in the sidebar');

    await provider.openChatInEditor();

    const inEditor = fake.posted.filter((m: any) => m.type === 'consentRequest').pop();
    assert.ok(inEditor, 'pending consent card is re-posted into the editor webview');
    assert.strictEqual(inEditor.requestId, inSidebar.requestId, 'same pending request');
    assert.strictEqual(inEditor.tool, 'edit_file');
    assert.ok(inEditor.expiresAt > Date.now(), 'card keeps a live countdown deadline');

    (provider as any).consentBroker.resolve(inEditor.requestId, true);
    assert.strictEqual(await decision, true);
  });

  test('a pending confirmation card follows the chat into the editor area', async () => {
    const { provider, fake } = makeProvider();
    const sidebar = makeSidebarView();
    await (provider as any).resolveWebviewView(sidebar.webviewView, {}, {});

    const decision = provider.requestConfirmation('Start task?', 'Task is underspecified', [
      { label: 'Start anyway', value: 'start' },
      { label: 'Cancel', value: 'cancel' },
    ]);
    const inSidebar = sidebar.posted.filter((m: any) => m.type === 'confirmationRequest').pop();
    assert.ok(inSidebar, 'confirmation card requested while the chat is in the sidebar');

    await provider.openChatInEditor();

    const inEditor = fake.posted.filter((m: any) => m.type === 'confirmationRequest').pop();
    assert.ok(inEditor, 'pending confirmation card is re-posted into the editor webview');
    assert.strictEqual(inEditor.requestId, inSidebar.requestId, 'same pending request');
    assert.strictEqual(inEditor.title, 'Start task?');
    assert.ok(inEditor.expiresAt > Date.now(), 'card keeps a live countdown deadline');

    (provider as any).confirmBroker.resolve(inEditor.requestId, 'start');
    assert.strictEqual(await decision, 'start');
  });

  test('prompts stay live while the chat is in the editor even if the sidebar view is hidden', async () => {
    const { provider, fake } = makeProvider();
    const sidebar = makeSidebarView();
    await (provider as any).resolveWebviewView(sidebar.webviewView, {}, {});

    const decision = provider.requestConsent('edit_file', { path: 'a.ts' });
    const consentBroker = (provider as any).consentBroker;
    const requestId = consentBroker.pending.requestId;

    await provider.openChatInEditor();

    // The user closes / collapses the sidebar while the chat lives in the editor.
    sidebar.webviewView.visible = false;
    await sidebar.visibilityHandlers[0]();
    assert.strictEqual(consentBroker.paused, false, 'a hidden sidebar must not freeze a card shown in the editor');

    // Editor tab goes to the background too — nothing shows the chat.
    fake.viewStateHandlers[0]({ webviewPanel: { visible: false } });
    assert.strictEqual(consentBroker.paused, true, 'both surfaces hidden freezes prompts');

    // Editor tab comes back to the front.
    fake.viewStateHandlers[0]({ webviewPanel: { visible: true } });
    assert.strictEqual(consentBroker.paused, false, 'prompts resume with the editor chat visible');

    consentBroker.resolve(requestId, false);
    assert.strictEqual(await decision, false);
  });

  test('closing the editor chat hands the conversation (and its prompts) back to the sidebar', async () => {
    const { provider, fake } = makeProvider();
    const sidebar = makeSidebarView();
    await (provider as any).resolveWebviewView(sidebar.webviewView, {}, {});

    await provider.openChatInEditor();
    const decision = provider.requestConsent('edit_file', { path: 'a.ts' });
    const consentBroker = (provider as any).consentBroker;
    const requestId = consentBroker.pending.requestId;

    // Nothing shows the chat: editor tab backgrounded + sidebar hidden.
    fake.viewStateHandlers[0]({ webviewPanel: { visible: false } });
    sidebar.webviewView.visible = false;
    await sidebar.visibilityHandlers[0]();
    assert.strictEqual(consentBroker.paused, true, 'no chat surface visible freezes prompts');

    // User closes the editor tab → the extension reveals the sidebar again.
    fake.panel.dispose();
    assert.strictEqual((provider as any)._editorPanel, undefined, 'editor panel released');
    sidebar.webviewView.visible = true;
    await sidebar.visibilityHandlers[0]();

    assert.strictEqual(consentBroker.paused, false, 'prompts resume once the chat is back in the sidebar');
    const repost = sidebar.posted.filter((m: any) => m.type === 'consentRequest').pop();
    assert.strictEqual(repost.requestId, requestId, 'card re-posted to the sidebar');
    assert.ok(repost.expiresAt > Date.now(), 're-posted with a fresh countdown deadline');

    consentBroker.resolve(requestId, true);
    assert.strictEqual(await decision, true);
  });


  test('a phone decision resolves the same consent broker the desktop card uses', async () => {
    const { provider } = makeProvider();
    const sidebar = makeSidebarView();
    await (provider as any).resolveWebviewView(sidebar.webviewView, {}, {});

    const events: any[] = [];
    provider.setRemoteBridge((event: any) => {
      events.push(event);
    });

    const decision = provider.requestConsent('edit_file', { path: 'a.ts' });
    const requestId = (provider as any).consentBroker.pending.requestId;

    const mirrored = events.filter((e: any) => e.type === 'consentRequest');
    assert.strictEqual(mirrored.length, 1, 'the card is mirrored to the console exactly once');
    assert.strictEqual(mirrored[0].requestId, requestId);
    assert.strictEqual(mirrored[0].tool, 'edit_file');

    const result = await provider.handleRemoteConsent({ requestId, approved: true });
    assert.strictEqual(result.status, 200);
    assert.strictEqual(await decision, true);
    assert.deepStrictEqual(
      events.filter((e: any) => e.type === 'approvalResolved'),
      [{ type: 'approvalResolved', requestId, outcome: 'approved', source: 'remote' }],
    );
  });

  test('a second decision for the same request is refused, the first one stands', async () => {
    const { provider } = makeProvider();
    const sidebar = makeSidebarView();
    await (provider as any).resolveWebviewView(sidebar.webviewView, {}, {});

    const decision = provider.requestConsent('edit_file', { path: 'a.ts' });
    const requestId = (provider as any).consentBroker.pending.requestId;

    assert.strictEqual((await provider.handleRemoteConsent({ requestId, approved: true })).status, 200);
    assert.strictEqual(
      (await provider.handleRemoteConsent({ requestId, approved: false })).status,
      409,
      'a duplicate tap or a second phone must not re-decide',
    );
    assert.strictEqual(await decision, true);
  });

  test('a decision for an unknown request never touches the open one', async () => {
    const { provider } = makeProvider();
    const sidebar = makeSidebarView();
    await (provider as any).resolveWebviewView(sidebar.webviewView, {}, {});

    const decision = provider.requestConsent('edit_file', { path: 'a.ts' });
    const requestId = (provider as any).consentBroker.pending.requestId;

    assert.strictEqual(
      (await provider.handleRemoteConsent({ requestId: 'someone-elses', approved: true })).status,
      409,
    );
    assert.strictEqual(provider.pendingApprovals().length, 1, 'the real request is untouched');

    assert.strictEqual((await provider.handleRemoteConsent({ requestId, approved: false })).status, 200);
    assert.strictEqual(await decision, false);
  });

  test('a console that connects mid-prompt learns about the open cards', async () => {
    const { provider } = makeProvider();
    const sidebar = makeSidebarView();
    await (provider as any).resolveWebviewView(sidebar.webviewView, {}, {});

    const consent = provider.requestConsent('edit_file', { path: 'a.ts' });
    const confirmation = provider.requestConfirmation('Start task?', 'underspecified', [
      { label: 'Start anyway', value: 'start' },
    ]);

    const pending = provider.pendingApprovals();
    assert.strictEqual(pending.length, 2, 'both open cards are reported');
    assert.ok(pending.some((e: any) => e.type === 'consentRequest' && e.tool === 'edit_file'));
    assert.ok(pending.some((e: any) => e.type === 'confirmationRequest' && e.title === 'Start task?'));

    (provider as any).consentBroker.resolve((provider as any).consentBroker.pending.requestId, false);
    (provider as any).confirmBroker.resolve((provider as any).confirmBroker.pending.requestId, 'start');
    await Promise.all([consent, confirmation]);
    assert.deepStrictEqual(provider.pendingApprovals(), [], 'nothing is left to answer');
  });

  test('a remote confirmation must name an option the host actually offered', async () => {
    const { provider } = makeProvider();
    const sidebar = makeSidebarView();
    await (provider as any).resolveWebviewView(sidebar.webviewView, {}, {});

    const decision = provider.requestConfirmation('Start task?', 'underspecified', [
      { label: 'Start anyway', value: 'start' },
      { label: 'Cancel', value: 'cancel' },
    ]);
    const requestId = (provider as any).confirmBroker.pending.requestId;

    assert.strictEqual(
      (await provider.handleRemoteConfirmation({ requestId, value: 'rm -rf /' })).status,
      400,
      'an option the host never offered is rejected',
    );
    assert.strictEqual(
      (await provider.handleRemoteConfirmation({ requestId: 'nope', value: 'start' })).status,
      409,
    );
    assert.strictEqual((await provider.handleRemoteConfirmation({ requestId, value: 'start' })).status, 200);
    assert.strictEqual(await decision, 'start');
  });

  test('restoreChatInEditor re-adopts a restored tab as the live editor chat', () => {
    const { provider } = makeProvider();
    const restored = makeFakePanel();

    provider.restoreChatInEditor(restored.panel);

    assert.strictEqual((provider as any)._editorPanel, restored.panel, 'restored panel adopted');
    assert.ok(String(restored.panel.iconPath.fsPath).endsWith('activitybar-icon.svg'), 'panel icon set');
    assert.strictEqual(restored.panel.webview.options.enableScripts, true, 'restored webview keeps scripts enabled');
    assert.strictEqual(restored.panel.webview.options.retainContextWhenHidden, true, 'context retained while hidden');
    assert.ok(restored.panel.webview.html.length > 0, 'html rendered for the restored tab');
    assert.ok(restored.posted.some((m: any) => m.type === 'config'), 'config posted to the restored tab');
    assert.strictEqual((provider as any).editorPanelVisible, true, 'restored tab counted visible');
  });

  test('a restored tab reopened in the background is not treated as visible', () => {
    const { provider } = makeProvider();
    const restored = makeFakePanel();
    restored.panel.visible = false;

    provider.restoreChatInEditor(restored.panel);

    assert.strictEqual((provider as any).editorPanelVisible, false, 'background restored tab does not hold prompts');
  });

  test('closing a restored tab returns the chat to the sidebar', async () => {
    const { provider } = makeProvider();
    const sidebar = makeSidebarView();
    await (provider as any).resolveWebviewView(sidebar.webviewView, {}, {});

    const restored = makeFakePanel();
    provider.restoreChatInEditor(restored.panel);
    restored.panel.dispose();

    assert.strictEqual((provider as any)._editorPanel, undefined, 'restored panel released on dispose');
    const moved = sidebar.posted.filter((m: any) => m.type === 'chatMovedToEditor').pop();
    assert.strictEqual(moved?.inEditor, false, 'sidebar told the chat is back');
  });

  test('the panel serializer revives the tab through restoreChatInEditor', () => {
    const { provider } = makeProvider();
    const serializer = createChatEditorSerializer(provider);
    const restored = makeFakePanel();

    serializer.deserializeWebviewPanel(restored.panel, undefined);

    assert.strictEqual((provider as any)._editorPanel, restored.panel, 'serializer adopts the restored panel');
  });

  test('createChatEditorPanel uses the view type the serializer is registered for', () => {
    const captured: string[] = [];
    const original = (vscode.window as any).createWebviewPanel;
    (vscode.window as any).createWebviewPanel = (viewType: string, ...rest: any[]) => {
      captured.push(viewType);
      return original(viewType, ...rest);
    };
    try {
      const provider = new ChatViewProvider(vscode.Uri.file('/tmp/ext'), makeServices(), makeSessionContext());
      (provider as any).createChatEditorPanel();
    } finally {
      (vscode.window as any).createWebviewPanel = original;
    }
    assert.strictEqual(captured[0], CHAT_EDITOR_VIEW_TYPE, 'createWebviewPanel receives the serialized view type');
    assert.strictEqual(CHAT_EDITOR_VIEW_TYPE, 'adoCode.chatEditor');
  });

});

// ── AGENTS.md sync flow (checkAgentsMd) ────────────────────────────────────
// Uses the real pure evaluator against a temp workspace and drives the
// in-chat confirmation card through the broker, mirroring the webview.

suite('ChatViewProvider · AGENTS.md sync', () => {
  const tmpDirs: string[] = [];

  function makeWorkspace(pkg: Record<string, any>, extra: Record<string, string> = {}): string {
    const root = makeScratchDir('ado-agentsmd-flow-');
    tmpDirs.push(root);
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify(pkg), 'utf8');
    for (const [rel, content] of Object.entries(extra)) {
      const p = path.join(root, rel);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, content, 'utf8');
    }
    return root;
  }

  /** Provider whose webview posts messages to `posted` and whose
   *  confirmation cards are answered through the confirmBroker. Context
   *  can be shared across providers to mirror real per-workspace state. */
  function makeProvider(root: string, context?: any): { provider: ChatViewProvider; posted: any[] } {
    const posted: any[] = [];
    const provider = new ChatViewProvider(
      vscode.Uri.file(root),
      makeServices({
        git: { workspaceRoot: root },
        understanding: { ensureFresh: async () => true, getRepoSummary: () => '', getKnowledge: () => '' },
      }),
      context ?? makeSessionContext()
    );
    (provider as any)._view = { webview: { postMessage: (m: any) => posted.push(m) } };
    return { provider, posted };
  }

  /** Wait until the async check posts its confirmation card. */
  async function waitForCard(posted: any[]): Promise<void> {
    const deadline = Date.now() + 5000;
    while (!posted.some(m => m.type === 'confirmationRequest')) {
      if (Date.now() > deadline) throw new Error('no confirmation card was posted');
      await new Promise(r => setTimeout(r, 5));
    }
  }

  function answerCard(posted: any[], provider: ChatViewProvider, value: string): void {
    const req = posted.filter(m => m.type === 'confirmationRequest').pop();
    assert.ok(req, 'a confirmation card was posted');
    (provider as any).confirmBroker.resolve(req.requestId, value);
  }

  suiteTeardown(() => {
    for (const dir of tmpDirs) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  });

  test('missing AGENTS.md → card → generate writes a managed file and remembers it', async () => {
    const root = makeWorkspace({ name: 'demo', description: 'Demo', scripts: { compile: 'tsc' } });
    const { provider, posted } = makeProvider(root);

    const done = (provider as any).checkAgentsMd(root);
    await waitForCard(posted);
    answerCard(posted, provider, 'generate');
    await done;

    const md = fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8');
    assert.ok(md.includes('<!-- ado-code:managed -->'), 'managed file generated');
    assert.ok(md.includes('- `npm run compile`'), 'build command from package.json');
    const prior = (provider as any)._context.workspaceState.get('adoCode.agentsMdSyncPrior');
    assert.ok(prior && prior.declines === 0, 'generation remembered (acceptance clears declines)');
  });

  test('stale managed file → card → update rewrites the block in place', async () => {
    const root = makeWorkspace({ name: 'demo', description: 'Demo', scripts: { compile: 'tsc' } });
    const context = makeSessionContext();
    const first = makeProvider(root, context);
    const done = (first.provider as any).checkAgentsMd(root);
    await waitForCard(first.posted);
    answerCard(first.posted, first.provider, 'generate');
    await done;
    // A custom note lives outside the managed block.
    fs.appendFileSync(path.join(root, 'AGENTS.md'), '\n## My Conventions\n- Hand-written rule.\n');

    // The project gains a test script — AGENTS.md is now outdated.
    fs.writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'demo', description: 'Demo', scripts: { compile: 'tsc', test: 'mocha' } }),
      'utf8'
    );

    const { provider, posted } = makeProvider(root, context);
    const sync = (provider as any).checkAgentsMd(root);
    await waitForCard(posted);
    answerCard(posted, provider, 'update');
    await sync;

    const md = fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8');
    assert.ok(md.includes('- `npm test`'), 'new command synced into the block');
    assert.ok(md.includes('## My Conventions\n- Hand-written rule.'), 'user content outside markers preserved');
  });

  test('declining an offer stops the next check from re-asking for the same state', async () => {
    const root = makeWorkspace({ name: 'demo', description: 'Demo', scripts: { compile: 'tsc' } });
    const context = makeSessionContext();
    const { provider, posted } = makeProvider(root, context);
    const done = (provider as any).checkAgentsMd(root);
    await waitForCard(posted);
    answerCard(posted, provider, 'generate');
    await done;

    // Drift the file (new script) but decline the update.
    fs.writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'demo', description: 'Demo', scripts: { compile: 'tsc', lint: 'eslint' } }),
      'utf8'
    );
    const again = (provider as any).checkAgentsMd(root);
    await waitForCard(posted);
    answerCard(posted, provider, 'keep');
    await again;
    const prior = (provider as any)._context.workspaceState.get('adoCode.agentsMdSyncPrior');
    assert.ok(prior && prior.declines === 1, 'decline remembered');

    // Same state, another check: no card, no change.
    const { provider: p2, posted: posted2 } = makeProvider(root, context);
    await (p2 as any).checkAgentsMd(root);
    await new Promise(r => setTimeout(r, 20));
    const cards = posted2.filter(m => m.type === 'confirmationRequest');
    assert.strictEqual(cards.length, 0, 'no re-offer for an already-declined candidate');
  });
});

// ── 0.6.5: one work item per session ────────────────────────────────────────
suite('ChatViewProvider · one work item per session (0.6.5)', () => {
  function makeHarness(): { provider: ChatViewProvider; posted: any[] } {
    const posted: any[] = [];
    const context = makeSessionContext();
    const provider = new ChatViewProvider({} as any, makeServices(), context as any, () => {});
    (provider as any)._view = { webview: { postMessage: (m: any) => posted.push(m) } };
    return { provider, posted };
  }

  async function lastCard(posted: any[]): Promise<{ requestId: string; options: Array<{ label: string; value: string }> }> {
    for (let i = 0; i < 50; i++) {
      const card = [...posted].reverse().find(m => m.type === 'confirmationRequest');
      if (card) return card;
      await new Promise(r => setTimeout(r, 10));
    }
    throw new Error('no confirmation card posted');
  }

  test('first work item binds without prompting and sessionList carries the chip data', async () => {
    const { provider, posted } = makeHarness();
    await (provider as any).createNewSession();
    const sid = (provider as any).getActiveSessionId();
    const ok = await (provider as any).bindWorkItemToSession(101, 'Fix login');
    assert.strictEqual(ok, true, 'first binding proceeds');
    const session = (provider as any).getSessions().find((s: any) => s.id === sid);
    assert.deepStrictEqual(session.workItemIds, [101], 'id recorded on the session');
    assert.strictEqual(session.workItemTitles['101'], 'Fix login', 'title recorded');
    assert.ok(!posted.some(m => m.type === 'confirmationRequest'), 'no multi-WI card on the first item');
    const list = posted.find(m => m.type === 'sessionList');
    assert.ok(list && list.sessions[0].workItemIds, 'sessionList carries workItemIds for the history chips');
  });

  test('binding the SAME work item again never prompts', async () => {
    const { provider, posted } = makeHarness();
    await (provider as any).createNewSession();
    assert.strictEqual(await (provider as any).bindWorkItemToSession(7, 'A'), true);
    assert.strictEqual(await (provider as any).bindWorkItemToSession(7, 'A'), true);
    assert.strictEqual((provider as any).getSessions()[0].workItemIds.length, 1, 'no duplicate entry');
    assert.ok(!posted.some(m => m.type === 'confirmationRequest'));
  });

  test('a DIFFERENT work item in an empty session records silently (no nag before history)', async () => {
    const { provider, posted } = makeHarness();
    await (provider as any).createNewSession();
    assert.strictEqual(await (provider as any).bindWorkItemToSession(1, 'One'), true);
    // Session still has no chat history — binding a second item must not nag.
    assert.strictEqual(await (provider as any).bindWorkItemToSession(2, 'Two'), true);
    assert.deepStrictEqual((provider as any).getSessions()[0].workItemIds, [1, 2]);
    assert.ok(!posted.some(m => m.type === 'confirmationRequest'));
  });

  test('a second DIFFERENT work item in a session WITH history asks; choosing a fresh session splits the chat', async () => {
    const { provider, posted } = makeHarness();
    await (provider as any).createNewSession();
    const firstId = (provider as any).getActiveSessionId();
    await (provider as any).bindWorkItemToSession(101, 'Task one');
    // Give the session chat history (the alert only fires when history exists).
    const sessions = (provider as any).getSessions();
    const s = sessions.find((x: any) => x.id === firstId);
    s.messages = [{ role: 'user', content: 'hello' }];
    await (provider as any).saveSessions(sessions);

    const pending = (provider as any).bindWorkItemToSession(202, 'Task two');
    const card = await lastCard(posted);
    assert.ok(card.options.some(o => o.value === 'new-session'), 'card offers a fresh session');
    assert.ok(card.options.some(o => o.value === 'stay'), 'card also allows staying');
    (provider as any).confirmBroker.resolve(card.requestId, 'new-session');
    assert.strictEqual(await pending, true, 'caller proceeds after choosing a fresh session');

    const newId = (provider as any).getActiveSessionId();
    assert.notStrictEqual(newId, firstId, 'a new session became active');
    const all = (provider as any).getSessions();
    assert.deepStrictEqual(all.find((x: any) => x.id === firstId).workItemIds, [101], 'old session keeps its item');
    assert.deepStrictEqual(all.find((x: any) => x.id === newId).workItemIds, [202], 'new session bound to the second item');
  });

  test('createNewSession() mints a unique id even when two sessions land in the same millisecond', async () => {
    const { provider } = makeHarness();
    const realToISOString = Date.prototype.toISOString;
    // Freeze the clock so both sessions resolve to a byte-identical timestamp;
    // without the guard the second session would reuse the first's id and never
    // become active (the id doubles as the active-session key).
    Date.prototype.toISOString = () => '2026-01-01T00:00:00.000Z';
    try {
      await (provider as any).createNewSession();
      const firstId = (provider as any).getActiveSessionId();
      await (provider as any).createNewSession();
      const secondId = (provider as any).getActiveSessionId();
      assert.notStrictEqual(secondId, firstId, 'second session must not reuse the first id');
      assert.strictEqual((provider as any).getSessions().filter((s: any) => s.id === firstId).length, 1, 'first session preserved');
    } finally {
      Date.prototype.toISOString = realToISOString;
    }
  });

  test('cancelling the multi-WI card aborts the action (returns false, no binding)', async () => {
    const { provider, posted } = makeHarness();
    await (provider as any).createNewSession();
    await (provider as any).bindWorkItemToSession(101, 'Task one');
    const sessions = (provider as any).getSessions();
    sessions.find((x: any) => x.id === (provider as any).getActiveSessionId()).messages = [{ role: 'user', content: 'hi' }];
    await (provider as any).saveSessions(sessions);

    const pending = (provider as any).bindWorkItemToSession(303, 'Task three');
    const card = await lastCard(posted);
    (provider as any).confirmBroker.resolve(card.requestId, 'cancel');
    assert.strictEqual(await pending, false, 'cancel aborts');
    assert.deepStrictEqual((provider as any).getSessions().find((x: any) => x.id === (provider as any).getActiveSessionId()).workItemIds, [101], 'nothing bound');
  });
});

// ── 0.6.7: turn trace (Thinking & Tools) persistence ────────────────────────
suite('ChatViewProvider · turn trace persistence', () => {
  test('capTurnTrace excerpts long reasoning and caps tool payloads', () => {
    const stored = capTurnTrace([
      { kind: 'thinking', text: 'x'.repeat(5000) },
      {
        kind: 'tool',
        call: {
          id: 'c1',
          name: 'read_file',
          arguments: { path: 'src/llm/agentic.ts' },
          result: 'y'.repeat(4000),
          done: true,
        },
      },
    ]);
    assert.ok(stored, 'a trace with entries is stored');
    assert.strictEqual(stored!.truncated, true, 'trimming is flagged for the UI');
    const [thinking, tool] = stored!.entries;
    assert.strictEqual(thinking!.kind, 'thinking');
    assert.ok(
      (thinking as any).text.length < 5000 && (thinking as any).text.includes('reasoning excerpt truncated'),
      'long reasoning is excerpted'
    );
    assert.strictEqual(tool!.kind, 'tool');
    assert.deepStrictEqual((tool as any).call.arguments, { path: 'src/llm/agentic.ts' }, 'small arguments are kept verbatim');
    assert.strictEqual((tool as any).call.done, true, 'completion flag survives, so the card cannot render as running');
    assert.ok((tool as any).call.result.length < 4000 && (tool as any).call.result.includes('result truncated'), 'long result is capped');
  });

  test('capTurnTrace keeps tool calls when arguments carry a large payload', () => {
    const big = 'z'.repeat(10000);
    const stored = capTurnTrace([
      { kind: 'tool', call: { id: 'w1', name: 'write_to_file', arguments: { path: 'a.ts', content: big }, done: true } },
    ]);
    const args = (stored!.entries[0] as any).call.arguments;
    assert.strictEqual(args.path, 'a.ts', 'the summary key survives the cap');
    assert.ok(args.content.length < big.length, 'the oversized value is reduced');
    assert.ok(args.content.includes('truncated'), 'the reduced value says so');
  });

  test('capTurnTrace returns undefined for an empty record', () => {
    assert.strictEqual(capTurnTrace([]), undefined);
    assert.strictEqual(capTurnTrace(undefined as any), undefined);
  });

  test('without storing a record, a finished turn carries no trace', async () => {
    const provider = new ChatViewProvider({} as any, makeServices(), makeSessionContext());
    (provider as any)._view = { webview: { postMessage: () => {} } };
    await (provider as any).ensureSession('hello');
    await (provider as any).persistConversation();

    const session = (provider as any).getSessions()[0];
    assert.ok(
      session.messages.every((m: any) => m.trace === undefined),
      'no phantom traces on a turn that never recorded one'
    );
  });

  test('a recorded turn survives persist + reload and is posted back with history', async () => {
    const context = makeSessionContext();
    const provider = new ChatViewProvider({} as any, makeServices(), context);
    const posted: any[] = [];
    (provider as any)._view = { webview: { postMessage: (m: any) => posted.push(m) } };
    await (provider as any).ensureSession('hi');
    const sessionId = (provider as any).getActiveSessionId();
    assert.ok(sessionId, 'session created and active');

    // A finished agentic turn: the user message, then the answer carrying the
    // Thinking & Tools record the webview handed back.
    (provider as any).conversation = [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'Done.' },
    ];
    (provider as any).conversationBySession.set(sessionId, (provider as any).conversation);
    await (provider as any).recordTurnTrace(
      [
        { kind: 'thinking', text: 'Let me check the file.' },
        { kind: 'tool', call: { id: 'c1', name: 'read_file', arguments: { path: 'a.ts' }, result: 'contents', done: true } },
      ],
      'Done.'
    );

    const stored = (provider as any).getSessions()[0].messages.find((m: any) => m.role === 'assistant');
    assert.ok(stored?.trace, 'the record is written to the session message');
    assert.strictEqual(stored.trace.entries.length, 2);
    assert.strictEqual(stored.trace.entries[1].call.name, 'read_file');

    // Reload the session the way a panel refresh does.
    posted.length = 0;
    await (provider as any).loadSession(sessionId);
    const restored = posted.find(m => m.type === 'historyRestored');
    assert.ok(restored, 'historyRestored posted');
    const assistant = restored.messages.find((m: any) => m.role === 'assistant');
    assert.ok(assistant?.trace, 'the restored conversation carries the record');
    assert.strictEqual(assistant.trace.entries.length, 2);
    assert.strictEqual(assistant.trace.entries[1].call.result, 'contents', 'result content is restored');
  });

  test('persisting the conversation again does not drop a stored record', async () => {
    const context = makeSessionContext();
    const provider = new ChatViewProvider({} as any, makeServices(), context);
    (provider as any)._view = { webview: { postMessage: () => {} } };
    const sessionId = await (provider as any).ensureSession('hi');
    (provider as any).conversation = [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'Done.' },
    ];
    (provider as any).conversationBySession.set(sessionId, (provider as any).conversation);
    await (provider as any).persistConversation();
    await (provider as any).recordTurnTrace(
      [{ kind: 'tool', call: { id: 'c1', name: 'read_file', arguments: { path: 'a.ts' }, done: true } }],
      'Done.'
    );

    // Any later persist (a new turn, a condense, a session save) re-writes the
    // message list — the record must ride along.
    await (provider as any).persistConversation();
    const stored = (provider as any).getSessions()[0].messages.find((m: any) => m.role === 'assistant');
    assert.ok(stored?.trace, 'record survives a re-persist of the same messages');
    assert.strictEqual(stored.trace.entries[0].call.name, 'read_file');
  });

  test('auto-names a "New Session" and pushes the refreshed list to the webview', async () => {
    const context = makeSessionContext();
    const provider = new ChatViewProvider({} as any, makeServices(), context);
    const posted: any[] = [];
    (provider as any)._view = { webview: { postMessage: (m: any) => posted.push(m) } };
    await (provider as any).createNewSession();
    const sessionId = (provider as any).getActiveSessionId();
    // Simulate the first turn landing in the brand-new session.
    (provider as any).conversation = [
      { role: 'user', content: 'Explain the Azure DevOps work item hierarchy in detail and how the tree view renders it' },
      { role: 'assistant', content: 'Sure.' },
    ];
    (provider as any).conversationBySession.set(sessionId, (provider as any).conversation);
    posted.length = 0; // ignore setup messages posted by createNewSession

    await (provider as any).persistConversation();

    const pushed = posted.find(m => m.type === 'sessionList');
    assert.ok(pushed, 'persisting the first turn pushes a sessionList to the webview');
    const session = pushed.sessions.find((s: any) => s.id === sessionId);
    assert.ok(session, 'the active session is present in the pushed list');
    assert.notStrictEqual(session.name, 'New Session', 'the default name is replaced');
    assert.ok(
      session.name.startsWith('Explain the Azure DevOps work item hierarchy'),
      'the name is derived from the first user message',
    );
    assert.ok(session.name.length <= 61, 'the name is capped to 60 chars plus an ellipsis');
  });

  test('withStoredTraces pairs records with the conversation by child order', () => {
    const conv: any[] = [
      { role: 'user', content: 'q' },
      { role: 'assistant', content: 'same answer' },
      { role: 'user', content: 'q2' },
      { role: 'assistant', content: 'same answer' },
    ];
    const stored: any[] = [
      { role: 'user', content: 'q' },
      { role: 'assistant', content: 'same answer', trace: { entries: [{ kind: 'tool', call: { id: 'a', name: 'first', arguments: {} } }] } },
      { role: 'user', content: 'q2' },
      { role: 'assistant', content: 'same answer', trace: { entries: [{ kind: 'tool', call: { id: 'b', name: 'second', arguments: {} } }] } },
    ];
    const out = withStoredTraces(conv, stored);
    assert.strictEqual(out[1]!.trace!.entries[0]!.kind === 'tool' && (out[1]!.trace!.entries[0] as any).call.name, 'first');
    assert.strictEqual(out[3]!.trace!.entries[0]!.kind === 'tool' && (out[3]!.trace!.entries[0] as any).call.name, 'second', 'repeated answer text does not reuse the first record');
  });
});

// ── selectProject: unattached / no project option ───────────────────────────
suite('ChatViewProvider · selectProject', () => {
  test('switching to empty project clears active project and posts empty work items', async () => {
    const posted: any[] = [];
    let treeItems: any[] | null = null;
    const context = makeSessionContext();
    await context.workspaceState.update('adoCode.activeProject', 'PreviousProject');
    const prevProjectSetting = vscode.workspace.getConfiguration('adoCode').get<string>('adoProject', '');
    const services: any = {
      git: { workspaceRoot: '' },
      ado: {},
    };
    const provider = new ChatViewProvider(vscode.Uri.file('/tmp/ext'), makeServices(services), context, (items: any[]) => {
      treeItems = items;
    });
    const handlers: Array<(msg: any) => void> = [];
    const webviewView: any = {
      onDidDispose: () => {},
      onDidChangeVisibility: () => {},
      webview: {
        options: {},
        html: '',
        asWebviewUri: (u: any) => u,
        onDidReceiveMessage: (fn: any) => handlers.push(fn),
        postMessage: (m: any) => posted.push(m),
      },
    };
    await (provider as any).resolveWebviewView(webviewView, {}, {});
    assert.strictEqual(handlers.length, 1);

    await handlers[0]({ type: 'selectProject', projectName: '' });

    // The {orgId, project} pair binding replaced the two-key workspaceState
    // writes (step 4). With no organizations array there is no pair to write, so
    // the cleared project is carried by the setting alone.
    assert.strictEqual(
      context.workspaceState.get('adoCode.activeOrgBinding'),
      undefined,
      'no half-binding is written for the legacy single-org path',
    );
    assert.strictEqual(
      vscode.workspace.getConfiguration('adoCode').get<string>('adoProject', ''),
      '',
      'the project setting is cleared',
    );
    await vscode.workspace.getConfiguration('adoCode')
      .update('adoProject', prevProjectSetting, vscode.ConfigurationTarget.Global);
    const wiMsg = posted.find(m => m.type === 'workItems');
    assert.ok(wiMsg, 'workItems message posted');
    assert.deepStrictEqual(wiMsg.items, [], 'workItems posted as empty array');
    assert.deepStrictEqual(treeItems, [], 'tree view items cleared');
  });
});


suite('ChatViewProvider · session durability (shutdown mid-turn)', () => {
  test('a lone trailing user message survives the pre-model persist', async () => {
    // Regression: the turn used to live in memory only until its first model
    // round returned, so shutting the laptop mid-turn lost the sent message.
    // The turn-start persist writes it immediately — and pair-trimming must
    // never drop an unanswered trailing user message.
    const context = makeSessionContext();
    const provider = new ChatViewProvider({} as any, makeServices(), context);
    await (provider as any).ensureSession('hello there');
    const id = (provider as any).getActiveSessionId();

    await (provider as any).persistConversation(id, [{ role: 'user', content: 'hello there' }]);

    const stored = (provider as any).getSessions().find((s: any) => s.id === id);
    assert.deepStrictEqual(
      stored.messages.map((m: any) => m.content),
      ['hello there'],
      'user message is durable before any model round',
    );
  });

  test('transcript writes are serialised — a checkpoint cannot overwrite the final answer', async () => {
    const context = makeSessionContext();
    const provider = new ChatViewProvider({} as any, makeServices(), context);
    await (provider as any).ensureSession('race');
    const id = (provider as any).getActiveSessionId();

    let inFlight = 0;
    let maxInFlight = 0;
    const written: string[] = [];
    (provider as any).saveSessions = async (sessions: any[]) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const session = sessions.find((s: any) => s.id === id);
      written.push(session.messages[session.messages.length - 1].content);
      await new Promise(resolve => setTimeout(resolve, 10));
      inFlight--;
    };

    const draft = (provider as any).persistConversation(id, [
      { role: 'user', content: 'q' },
      { role: 'assistant', content: 'draft (turn interrupted)' },
    ]);
    const final = (provider as any).persistConversation(id, [
      { role: 'user', content: 'q' },
      { role: 'assistant', content: 'the real answer' },
    ]);
    await Promise.all([draft, final]);

    assert.strictEqual(maxInFlight, 1, 'no two transcript writes may overlap');
    assert.deepStrictEqual(written, ['draft (turn interrupted)', 'the real answer'], 'issue order is kept');
  });

  test('restoreFromMirror resumes the newest session when no pointer survived', async () => {
    // The mirror list is written BEFORE the active-session pointer, so a
    // shutdown between the two left an index with 20 restored sessions and no
    // pointer at all: the chat opened blank and the next message minted a fresh
    // session, which read as "my history is gone".
    const root = makeScratchDir('ado-session-pointer-');
    const workspace = vscode.workspace as any;
    const previousFolders = workspace.workspaceFolders;
    workspace.workspaceFolders = [{ uri: vscode.Uri.file(root), name: 'ws', index: 0 }];
    try {
      const context = makeSessionContext();
      const provider = new ChatViewProvider({} as any, makeServices(), context);
      const older: Session = {
        id: 'sess-old',
        name: 'old',
        createdAt: '2025-01-01T00:00:00.000Z',
        messages: [{ role: 'user', content: 'older' }],
      };
      const newer: Session = {
        id: 'sess-new',
        name: 'new',
        createdAt: '2025-02-01T00:00:00.000Z',
        messages: [{ role: 'user', content: 'newest' }],
      };
      await context.workspaceState.update((provider as any).sessionsStorageKey, [older, newer]);
      const mirrorDir = (provider as any).sessionMirrorDir();
      assert.ok(mirrorDir, 'mirror dir resolves for an open folder');
      new SessionMirror(() => mirrorDir).write([older, newer]);

      await (provider as any).restoreFromMirror();

      assert.strictEqual((provider as any).getActiveSessionId(), 'sess-new');
      assert.strictEqual(new SessionMirror(() => mirrorDir).read()?.activeSessionId, 'sess-new',
        'the repaired pointer is written back to the mirror');
    } finally {
      workspace.workspaceFolders = previousFolders;
    }
  });

  test('restoreFromMirror ignores a pointer naming a deleted session', async () => {
    const root = makeScratchDir('ado-session-pointer-');
    const workspace = vscode.workspace as any;
    const previousFolders = workspace.workspaceFolders;
    workspace.workspaceFolders = [{ uri: vscode.Uri.file(root), name: 'ws', index: 0 }];
    try {
      const context = makeSessionContext();
      const provider = new ChatViewProvider({} as any, makeServices(), context);
      const only: Session = {
        id: 'sess-one',
        name: 'one',
        createdAt: '2025-03-01T00:00:00.000Z',
        messages: [{ role: 'user', content: 'kept' }],
      };
      await context.workspaceState.update((provider as any).sessionsStorageKey, [only]);
      await context.workspaceState.update((provider as any).activeSessionKey, 'sess-deleted');
      const mirrorDir = (provider as any).sessionMirrorDir();
      assert.ok(mirrorDir);
      new SessionMirror(() => mirrorDir).write([only], 'sess-deleted');

      await (provider as any).restoreFromMirror();

      assert.strictEqual((provider as any).getActiveSessionId(), 'sess-one',
        'a stale pointer never wins over a surviving session');
    } finally {
      workspace.workspaceFolders = previousFolders;
    }
  });

  test('restoreFromMirror adopts a mid-turn transcript the Memento lost', async () => {
    const root = makeScratchDir('ado-session-restore-');
    const workspace = vscode.workspace as any;
    const previousFolders = workspace.workspaceFolders;
    workspace.workspaceFolders = [{ uri: vscode.Uri.file(root), name: 'ws', index: 0 }];
    try {
      const context = makeSessionContext();
      const provider = new ChatViewProvider({} as any, makeServices(), context);
      await (provider as any).ensureSession('lost turn');
      const id = (provider as any).getActiveSessionId();
      await (provider as any).persistConversation(id, [{ role: 'user', content: 'lost turn' }]);

      // The mirror holds the checkpoint of a turn that was still running when the
      // machine went down; the Memento copy only has the user message.
      const mirrorDir = (provider as any).sessionMirrorDir();
      assert.ok(mirrorDir, 'mirror dir resolves when a folder is open');
      const base = (provider as any).getSessions().find((s: any) => s.id === id);
      const ahead = {
        ...base,
        messages: [...base.messages, { role: 'assistant', content: 'working on it…' }],
      };
      new SessionMirror(() => mirrorDir).write([ahead], id);

      await (provider as any).restoreFromMirror();

      const restored = (provider as any).getSessions().find((s: any) => s.id === id);
      assert.deepStrictEqual(
        restored.messages.map((m: any) => m.content),
        ['lost turn', 'working on it…'],
        'the checkpointed transcript is recovered',
      );
      assert.strictEqual((provider as any).getActiveSessionId(), id, 'active session recovered too');
    } finally {
      workspace.workspaceFolders = previousFolders;
      try {
        fs.rmSync(root, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
    }
  });

  test('an empty persist never erases a restored transcript', async () => {
    // The startup race that emptied the chat seconds after it was rendered: the
    // webview paints the restored messages, then a queued write carrying an empty
    // live buffer (no session loaded yet, or a switch already reset it) reached
    // applyConversation and replaced the stored messages with nothing.
    const root = makeScratchDir('ado-session-keep-');
    const workspace = vscode.workspace as any;
    const previousFolders = workspace.workspaceFolders;
    workspace.workspaceFolders = [{ uri: vscode.Uri.file(root), name: 'ws', index: 0 }];
    try {
      const context = makeSessionContext();
      const provider = new ChatViewProvider({} as any, makeServices(), context);
      await (provider as any).ensureSession('keep me');
      const id = (provider as any).getActiveSessionId();
      await (provider as any).persistConversation(id, [
        { role: 'user', content: 'q1' },
        { role: 'assistant', content: 'a1' },
      ]);

      await (provider as any).persistConversation(id, []);

      const kept = (provider as any).getSessions().find((s: any) => s.id === id);
      assert.deepStrictEqual(
        kept.messages.map((m: any) => m.content),
        ['q1', 'a1'],
        'an empty buffer leaves the stored transcript intact',
      );
      const mirrorDir = (provider as any).sessionMirrorDir();
      const mirrored = new SessionMirror(() => mirrorDir).read()?.sessions.find((s: any) => s.id === id);
      assert.deepStrictEqual(
        mirrored?.messages.map((m: any) => m.content),
        ['q1', 'a1'],
        'the on-disk transcript is intact too',
      );
    } finally {
      workspace.workspaceFolders = previousFolders;
      try {
        fs.rmSync(root, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
    }
  });

  test('an explicit clear still empties the transcript', async () => {
    const root = makeScratchDir('ado-session-clear-');
    const workspace = vscode.workspace as any;
    const previousFolders = workspace.workspaceFolders;
    workspace.workspaceFolders = [{ uri: vscode.Uri.file(root), name: 'ws', index: 0 }];
    try {
      const context = makeSessionContext();
      const provider = new ChatViewProvider({} as any, makeServices(), context);
      await (provider as any).ensureSession('clear me');
      const id = (provider as any).getActiveSessionId();
      await (provider as any).persistConversation(id, [{ role: 'user', content: 'q1' }]);

      (provider as any).allowEmptyPersist = true;
      try {
        await (provider as any).persistConversation(id, []);
      } finally {
        (provider as any).allowEmptyPersist = false;
      }

      const cleared = (provider as any).getSessions().find((s: any) => s.id === id);
      assert.deepStrictEqual(cleared.messages, [], 'the user-requested clear wins');
    } finally {
      workspace.workspaceFolders = previousFolders;
      try {
        fs.rmSync(root, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
    }
  });

  test('resume prefers a session with messages over a newer empty one', async () => {
    // A chat minted at the end of a run carries the newest createdAt but no
    // messages; resuming THAT is what made a restored conversation look wiped.
    const root = makeScratchDir('ado-session-prefer-');
    const workspace = vscode.workspace as any;
    const previousFolders = workspace.workspaceFolders;
    workspace.workspaceFolders = [{ uri: vscode.Uri.file(root), name: 'ws', index: 0 }];
    try {
      const context = makeSessionContext();
      const provider = new ChatViewProvider({} as any, makeServices(), context);
      const filled: any = {
        id: 'filled',
        name: 'filled',
        createdAt: '2026-01-01T00:00:00.000Z',
        messages: [{ role: 'user', content: 'hello' }],
      };
      const empty: any = { id: 'empty', name: 'empty', createdAt: '2026-02-01T00:00:00.000Z', messages: [] };
      await context.workspaceState.update((provider as any).sessionsStorageKey, [filled, empty]);
      await context.workspaceState.update((provider as any).activeSessionKey, undefined);
      // Mirror the list WITHOUT a pointer: exactly the state a shutdown in the
      // write window leaves behind.
      (provider as any).sessionMirror.write([filled, empty], '');
      (provider as any).restorePromise = undefined;

      await (provider as any).ensureRestored();

      assert.strictEqual(
        (provider as any).getActiveSessionId(),
        'filled',
        'the empty newest session must not shadow the conversation',
      );
    } finally {
      workspace.workspaceFolders = previousFolders;
      try {
        fs.rmSync(root, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
    }
  });

  test('ensureRestored merges the mirror exactly once', async () => {
    // The constructor starts the restore and resolveWebviewView awaits it again;
    // two concurrent merges re-write the same stale snapshot, which is how a
    // post-paint write could still be carrying pre-restore state.
    const context = makeSessionContext();
    const provider = new ChatViewProvider({} as any, makeServices(), context);
    let calls = 0;
    const original = (provider as any).restoreFromMirror.bind(provider);
    (provider as any).restoreFromMirror = async () => {
      calls++;
      await original();
    };
    (provider as any).restorePromise = undefined;

    await Promise.all([(provider as any).ensureRestored(), (provider as any).ensureRestored()]);
    await (provider as any).ensureRestored();

    assert.strictEqual(calls, 1, 'the mirror is merged once per provider instance');
  });

  test('flushPendingWrites mirrors the in-flight turn and drains queued writes', async () => {
    const root = makeScratchDir('ado-session-flush-');
    const workspace = vscode.workspace as any;
    const previousFolders = workspace.workspaceFolders;
    workspace.workspaceFolders = [{ uri: vscode.Uri.file(root), name: 'ws', index: 0 }];
    try {
      const context = makeSessionContext();
      const provider = new ChatViewProvider({} as any, makeServices(), context);
      await (provider as any).ensureSession('shutdown mid-turn');
      const id = (provider as any).getActiveSessionId();

      // A turn is in progress: its messages sit on the live buffer and have not
      // reached the Memento transcript yet — exactly what a shutdown used to lose.
      const live = (provider as any).sessionConversationFor(id);
      live.push({ role: 'user', content: 'shutdown mid-turn' }, { role: 'assistant', content: 'streaming…' });

      const order: string[] = [];
      let release!: () => void;
      const queued = new Promise<void>(resolve => {
        release = resolve;
      });
      (provider as any).persistQueue.set(
        id,
        queued.then(() => {
          order.push('queued write drained');
        }),
      );

      const flush = (provider as any).flushPendingWrites().then(() => {
        order.push('flush resolved');
      });

      // The durable mirror is written SYNCHRONOUSLY — it is already on disk while
      // the queued Memento write is still in flight.
      const mirrorDir = (provider as any).sessionMirrorDir();
      const onDisk = new SessionMirror(() => mirrorDir).read();
      const mirrored = onDisk?.sessions.find((s: any) => s.id === id);
      assert.deepStrictEqual(
        mirrored?.messages.map((m: any) => m.content),
        ['shutdown mid-turn', 'streaming…'],
        'the live transcript is mirrored before the flush awaits anything',
      );

      release();
      await flush;
      assert.deepStrictEqual(order, ['queued write drained', 'flush resolved'], 'flush awaits queued writes');
    } finally {
      workspace.workspaceFolders = previousFolders;
      try {
        fs.rmSync(root, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
    }
  });

  test('registerSaveStateFlush flushes on window blur and ignores focus gain', async () => {
    const root = makeScratchDir('ado-session-blur-');
    const workspace = vscode.workspace as any;
    const win = vscode.window as any;
    const previousFolders = workspace.workspaceFolders;
    const previousFocusHook = win.onDidChangeWindowState;
    workspace.workspaceFolders = [{ uri: vscode.Uri.file(root), name: 'ws', index: 0 }];
    let listener: ((e: any) => unknown) | undefined;
    win.onDidChangeWindowState = (l: (e: any) => unknown) => {
      listener = l;
      return new vscode.Disposable(() => { /* noop */ });
    };
    try {
      const provider = new ChatViewProvider({} as any, makeServices(), makeSessionContext());
      await (provider as any).ensureSession('lid close');
      const id = (provider as any).getActiveSessionId();
      (provider as any).sessionConversationFor(id).push({ role: 'user', content: 'lid close' });

      (provider as any).registerSaveStateFlush();
      assert.ok(listener, 'the window-state hook is registered');

      const mirrorDir = (provider as any).sessionMirrorDir();
      fs.rmSync(mirrorDir, { recursive: true, force: true });
      listener!({ focused: true });
      await new Promise(resolve => setTimeout(resolve, 5));
      assert.strictEqual(new SessionMirror(() => mirrorDir).read(), undefined, 'regaining focus writes nothing');

      listener!({ focused: false });
      const mirrored = new SessionMirror(() => mirrorDir).read()?.sessions.find((s: any) => s.id === id);
      assert.deepStrictEqual(
        mirrored?.messages.map((m: any) => m.content),
        ['lid close'],
        'losing focus (what a closing lid does first) mirrors the turn',
      );
    } finally {
      if (previousFocusHook === undefined) delete win.onDidChangeWindowState;
      else win.onDidChangeWindowState = previousFocusHook;
      workspace.workspaceFolders = previousFolders;
      try {
        fs.rmSync(root, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
    }
  });

  test('registerSaveStateFlush always registers the process-exit hook', () => {
    const win = vscode.window as any;
    const previousFocusHook = win.onDidChangeWindowState;
    win.onDidChangeWindowState = undefined;
    const before = process.listenerCount('exit');
    const registered: Array<{ dispose(): void }> = [];
    try {
      const provider = new ChatViewProvider({} as any, makeServices(), makeSessionContext());
      registered.push(...(provider as any).registerSaveStateFlush());
      assert.strictEqual(registered.length, 1, 'process.on("exit") is stable, so it always registers');
      assert.strictEqual(process.listenerCount('exit'), before + 1);
    } finally {
      registered.forEach(d => d.dispose());
      win.onDidChangeWindowState = previousFocusHook;
    }
    assert.strictEqual(process.listenerCount('exit'), before, 'disposal unregisters the process listener');
  });

  test('the process-exit hook mirrors an in-flight turn synchronously', async () => {
    const root = makeScratchDir('ado-session-exit-');
    const workspace = vscode.workspace as any;
    const previousFolders = workspace.workspaceFolders;
    workspace.workspaceFolders = [{ uri: vscode.Uri.file(root), name: 'ws', index: 0 }];
    const others = process.listeners('exit');
    const registered: Array<{ dispose(): void }> = [];
    try {
      const provider = new ChatViewProvider({} as any, makeServices(), makeSessionContext());
      await (provider as any).ensureSession('lid shut for good');
      const id = (provider as any).getActiveSessionId();
      // Typed and streaming: still memory-only, exactly the state a power-off hits.
      (provider as any).sessionConversationFor(id).push(
        { role: 'user', content: 'lid shut for good' },
        { role: 'assistant', content: 'half an answer' },
      );

      // Isolate our listener so the synthetic exit cannot drive another suite.
      process.removeAllListeners('exit');
      registered.push(...(provider as any).registerSaveStateFlush());
      process.emit('exit', 0);

      const mirrorDir = (provider as any).sessionMirrorDir();
      const mirrored = new SessionMirror(() => mirrorDir).read()?.sessions.find((s: any) => s.id === id);
      assert.deepStrictEqual(
        mirrored?.messages.map((m: any) => m.content),
        ['lid shut for good', 'half an answer'],
        'the exit hook mirrors the transcript while the host is being torn down',
      );
    } finally {
      registered.forEach(d => d.dispose());
      process.removeAllListeners('exit');
      others.forEach(l => process.on('exit', l));
      workspace.workspaceFolders = previousFolders;
      try {
        fs.rmSync(root, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
    }
  });

});
