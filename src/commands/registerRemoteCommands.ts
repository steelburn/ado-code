import * as vscode from 'vscode';
import * as os from 'os';
import { ChatViewProvider } from '../webview/ChatViewProvider';

import { isUnregisteredSettingError } from '../config/settings';

import { AgentRunner } from '../agents/AgentRunner';
import { RemoteControl, type RemoteSettings, type StatusBarLike } from '../remote/RemoteControl';
import { RemoteTokenStore } from '../remote/remoteToken';
import { QR_PANEL_TITLE, RemoteQrPanel } from '../remote/RemoteQrPanel';
import { RemoteServer } from '../remote/RemoteServer';
import { RemoteTunnel } from '../remote/RemoteTunnel';
import { CONSOLE_HTML } from '../remote/consolePage';
import { resolveRemoteUrl } from '../remote/remoteUrl';
import { isOnPath, sharedShellEnv } from '../shared/shellEnv';

import { logger } from '../services/logger';

import {
} from '../services/artifacts/ArtifactMaintenance';

import type { SecretAdapter } from '../config/secretStore';
import type { RemoteDownstreamEvent } from '../shared/remoteProtocol';

/** Everything the remote console needs from the activation scope. */
export interface RemoteActivationDeps {
  context: vscode.ExtensionContext;
  chatProvider: ChatViewProvider;
  secretAdapter: SecretAdapter;
  agentRunner: AgentRunner;
}

/** Handle the activation keeps so the run callbacks can still reach the console. */
export interface RemoteCommandsHandle {
  /** Fan an event out to every connected phone console (no-op before activation). */
  broadcast(event: RemoteDownstreamEvent): void;
}

/**
 * Remote Agent Oversight: the phone console — token store, server, status-bar
 * controller and the QR panel. The single entry point for the `adoCode.remote.*`
 * commands (registered from the RemoteControl command table).
 */
export function registerRemoteCommands(deps: RemoteActivationDeps): RemoteCommandsHandle {
  const { context, chatProvider, secretAdapter, agentRunner } = deps;

// ── Remote Agent Oversight: phone console (R-P1-11) ────────────────────────
// One control plane owns status bar, server, tunnel and QR panel; this block
// only supplies the VS Code surfaces it depends on. Nothing here may throw
// into activation — a missing tunnel binary must only disable that option.
let remoteServer: RemoteServer | undefined;
const remoteTokens = new RemoteTokenStore({
    // The one secret adapter for the whole extension (config/secretStore.ts). It
    // already returns Promises, which is the store's contract — `vscode.SecretStorage`
    // hands back Thenables.
    get: secretAdapter.get,
    store: secretAdapter.store,
    delete: secretAdapter.delete,
  });

function readRemoteSettings(): RemoteSettings {
  const config = vscode.workspace.getConfiguration('adoCode');
  return {
    enabled: config.get<boolean>('remote.enabled', false),
    bind: config.get<'loopback' | 'all'>('remote.bind', 'loopback'),
    port: config.get<number>('remote.port', 0),
    tunnel: config.get<'none' | 'cloudflared' | 'custom'>('remote.tunnel', 'none'),
    tunnelCommand: config.get<string>('remote.tunnelCommand', ''),
    tunnelUrlPattern: config.get<string>('remote.tunnelUrlPattern', ''),
  };
}

/** First non-internal IPv4 address; only advertised when bind === 'all'. */
function lanAddress(): string | undefined {
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal) {
        return entry.address;
      }
    }
  }
  return undefined;
}

/** One fresh shell-env lookup per 15 s, shared by the tunnel probe, its launch and the agent probes. */
const shellEnvCache = sharedShellEnv;

/**
 * Probe PATH for an executable without spawning it — against the PATH a *new*
 * process would get, so a cloudflared installed after VS Code started (or one
 * living in a registry / managed-shim directory) is found without a reload.
 */
async function onPath(bin: string): Promise<boolean> {
  const env = (await shellEnvCache.get()) ?? process.env;
  return isOnPath(env, bin);
}

const remoteQrPanel = new RemoteQrPanel({
  createPanel: () =>
    vscode.window.createWebviewPanel(
      'adoCode.remoteQr',
      QR_PANEL_TITLE,
      { viewColumn: vscode.ViewColumn.Active, preserveFocus: false },
      {
        // Static markup only, but the tunnel call to action is a command link.
        enableScripts: false,
        enableCommandUris: true,
        retainContextWhenHidden: false,
        localResourceRoots: [],
      }
    ),
});

const remoteControl = new RemoteControl({
  tokens: remoteTokens,
  readSettings: readRemoteSettings,
  writeEnabled: async enabled => {
    try {
      await vscode.workspace
        .getConfiguration('adoCode')
        .update('remote.enabled', enabled, vscode.ConfigurationTarget.Global);
    } catch (err) {
      // A window that stayed open across an extension update keeps the OLD
      // configuration registry, so VS Code rejects the write with “Unable to
      // write to User Settings because adoCode.remote.enabled is not a
      // registered configuration.” Nothing but a reload can fix that, so say
      // so instead of letting the raw error escape the toggle command.
      if (!isUnregisteredSettingError(err)) {
        throw err;
      }
      const pick = await vscode.window.showWarningMessage(
        'Remote oversight is not available in this window yet — reload the window to pick up the updated settings.',
        'Reload Window',
      );
      if (pick === 'Reload Window') {
        await vscode.commands.executeCommand('workbench.action.reloadWindow');
      }
    }
  },
  onDidChangeConfiguration: listener => {
    const sub = vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('adoCode.remote')) {
        listener();
      }
    });
    return { dispose: () => sub.dispose() };
  },
  createStatusBarItem: () =>
    vscode.window.createStatusBarItem(
      vscode.StatusBarAlignment.Right,
      98
    ) as unknown as StatusBarLike,
  registerCommand: (id, handler) => vscode.commands.registerCommand(id, handler),
  setContext: async (key, value) => {
    await vscode.commands.executeCommand('setContext', key, value);
  },
  resolveUrl: (port, token, tunnelUrl) => {
    const settings = readRemoteSettings();
    return resolveRemoteUrl(port, token, {
      uiKind: vscode.env.uiKind,
      asExternalUri: async url =>
        (await vscode.env.asExternalUri(vscode.Uri.parse(url))).toString(true),
      remoteName: vscode.env.remoteName,
      tunnelUrl,
      bind: settings.bind,
      lanAddress: settings.bind === 'all' ? lanAddress() : undefined,
    });
  },
  serverFactory: ({ verifyToken }) => {
    const settings = readRemoteSettings();
    remoteServer = new RemoteServer({
      verifyToken,
      port: settings.port,
      bind: settings.bind,
      lanAddress: settings.bind === 'all' ? lanAddress() : undefined,
      page: () => CONSOLE_HTML,
      // Remote approvals: the console answers the same brokers the cards do.
      onConsent: payload => chatProvider.handleRemoteConsent(payload),
      onConfirm: payload => chatProvider.handleRemoteConfirmation(payload),
      pendingApprovals: () => chatProvider.pendingApprovals(),
      // Remote oversight: jobs that are progressing right now. A run in flight
      // emits nothing until its next chunk, so a phone that joins (or reloads)
      // mid-job would otherwise show an idle console while the machine works.
      runSnapshot: () =>
        agentRunner
          .listRuns()
          .filter(run => run.status === 'running')
          .map(run => ({
            id: run.id,
            status: run.status,
            agent: run.agent,
            title: run.title,
            workItemId: run.workItemId,
            branch: run.branch,
            startedAt: run.startedAt,
          })),
      // The built-in loop's turn is not an AgentRun, so the console needs its
      // own replay handle for "the machine is working right now".
      turnSnapshot: () => chatProvider.activeTurnSnapshot(),
      // The conversation itself. A phone that opens mid-thread (or wakes after
      // the screen slept) replays the transcript the webview is showing — the
      // choice block included — and can answer it from here.
      transcriptSnapshot: () => chatProvider.transcriptSnapshot(),
      // The agent's tool calls. Approvals cover the calls that stop to ask; this
      // covers the rest, so the phone shows activity during a consent-free turn.
      toolSnapshot: () => chatProvider.toolActivitySnapshot(),
      // The plan — session goal plus to-do list. Pushed on every change, but
      // a console connecting later has missed those events.
      planSnapshot: () => chatProvider.planSnapshot(),
      // What the agent actually touched: derived from the same tool calls, so a
      // consent-free edit shows up here too.
      filesSnapshot: () => chatProvider.changedFilesSnapshot(),
      // The answered choice id travels with the text: it is what lets the host
      // close the DESKTOP card the phone just answered, instead of guessing
      // from a pending id the new turn may already have moved.
      onChat: (text, choiceRequestId) => chatProvider.remoteSendMessage(text, choiceRequestId),
      logger,
    });
    return remoteServer;
  },
  tunnelFactory: handlers => {
    const settings = readRemoteSettings();
    return new RemoteTunnel({
      // 'none' never reaches the factory: the control plane gates on availability.
      provider: settings.tunnel === 'none' ? 'cloudflared' : settings.tunnel,
      port: remoteServer?.port ?? settings.port,
      customCommand: settings.tunnelCommand,
      urlPattern: settings.tunnelUrlPattern,
      // The same fresh PATH the availability check just used, so a cloudflared
      // that only a *new* process sees still launches.
      env: shellEnvCache.peek(),
      onUrl: handlers.onUrl,
      onError: handlers.onError,
      onExit: handlers.onExit,
    });
  },
  tunnelAvailable: async provider => {
    if (provider === 'none') {
      return false;
    }
    if (provider === 'custom') {
      if (readRemoteSettings().tunnelCommand.trim().length === 0) {
        return false;
      }
      // Warm the same cache the launch reads: a custom command resolves on
      // the PATH too, and it gets the fresh block when the tunnel spawns.
      await shellEnvCache.get();
      return true;
    }
    return onPath('cloudflared');
  },
  showQuickPick: async (items, options) =>
    vscode.window.showQuickPick(items, { placeHolder: options.placeHolder }),
  notify: (message: string, kind?: 'info' | 'warn' | 'error') => {
    if (kind === 'error') {
      void vscode.window.showErrorMessage(message);
    } else if (kind === 'warn') {
      void vscode.window.showWarningMessage(message);
    } else {
      void vscode.window.showInformationMessage(message);
    }
  },
  copyToClipboard: async (text: string) => {
    await vscode.env.clipboard.writeText(text);
  },
  showQrPanel: payload => remoteQrPanel.show(payload),
  hideQrPanel: () => remoteQrPanel.dispose(),
  createTooltip: markdown => new vscode.MarkdownString(markdown),
  logger,
});

// Mirror every approval card raised in the chat to the mobile console, so the
// same decision can be taken from the phone; the answer lands in the same
// brokers (handleRemoteConsent / handleRemoteConfirmation).
chatProvider.setRemoteBridge(event => remoteControl?.broadcast(event));
remoteControl.activate();
context.subscriptions.push(remoteControl, { dispose: () => remoteQrPanel.dispose() });

  return { broadcast: (event: RemoteDownstreamEvent) => remoteControl.broadcast(event) };
}
