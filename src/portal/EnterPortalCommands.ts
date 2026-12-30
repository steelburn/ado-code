/**
 * enter.ne1.dev integration — the command palette half.
 *
 * The portal mints an OpenAI-compatible key + endpoint, which is exactly what
 * `adoCode.llmApiUrl` / `adoCode.llmApiKey` already hold. So the integration is
 * a provisioning front end: sign in with org credentials once, and the four
 * LLM settings are filled in from the portal instead of being copied by hand
 * from a browser tab. No new provider, no new request path — the existing
 * `openai` provider then talks to `https://api.ne1.dev/v1`.
 *
 * All state lives in `EnterPortalService` (shared with the webview); this file
 * only owns the prompts, the model picker and the notifications.
 */
import * as vscode from 'vscode';
import { persistSetting } from '../config/settings';
import { EnterPortalError } from './EnterPortalClient';
import {
  describeEnterPortalError,
  EnterPortalService,
  ENTER_SETTING_KEYS,
  type EnterLogSink,
  type EnterSecrets,
  type EnterSettingsPort,
} from './EnterPortalService';
import type { EnterPortalUsageSummary } from '../shared/enterPortal';

interface LogSink extends EnterLogSink {
  getChannel?(): vscode.OutputChannel | undefined;
}

export interface EnterPortalDeps {
  secrets: EnterSecrets;
  logger: LogSink;
}

/** `adoCode.enter.portalUrl`, normalised (it is free text in settings.json). */
export function portalBaseUrl(): string {
  return vscode.workspace.getConfiguration('adoCode').get<string>('enter.portalUrl', '');
}

/**
 * The settings port both surfaces use.
 *
 * Writes go to the scope that is not shadowed: if the key is already overridden
 * per workspace, a global write would be silently ignored by the running window.
 * They go through `persistSetting`, so the provisioned API key lands in VS Code
 * secret storage instead of in settings.json.
 */
export function enterSettingsPort(): EnterSettingsPort {
  const cfg = () => vscode.workspace.getConfiguration('adoCode');
  return {
    read: (key, fallback) => vscode.workspace.getConfiguration('adoCode').get<string>(key, fallback),
    write: async (key, value) => {
      await persistSetting(cfg(), key, value);
    },
  };
}

/** Build the service for a surface that only has secrets + a logger. */
export function createEnterPortalService(deps: EnterPortalDeps): EnterPortalService {
  return new EnterPortalService({
    secrets: deps.secrets,
    logger: deps.logger,
    settings: enterSettingsPort(),
    portalBaseUrl,
  });
}

/** Model choice; `undefined` = "keep what is configured". */
export async function pickEnterModel(models: string[], current: string): Promise<string | undefined> {
  const custom = '$(edit) Enter a model name…';
  if (models.length === 0) {
    return vscode.window.showInputBox({
      title: 'enter.ne1.dev — model',
      prompt: 'The portal did not list any models. Enter the model to use.',
      value: current || 'gpt-4o',
      ignoreFocusOut: true,
    });
  }
  const items: vscode.QuickPickItem[] = [
    ...models.map((model): vscode.QuickPickItem => ({
      label: model,
      description: model === current ? 'current' : undefined,
    })),
    { label: custom, description: 'not in the list' },
  ];
  const picked = await vscode.window.showQuickPick(items, {
    title: 'enter.ne1.dev — model',
    placeHolder: 'Select the model ADO Code should use',
    matchOnDescription: true,
  });
  if (!picked) {
    return undefined;
  }
  if (picked.label !== custom) {
    return picked.label;
  }
  const typed = await vscode.window.showInputBox({
    title: 'enter.ne1.dev — model',
    prompt: 'Model name as the proxy expects it',
    value: current,
    ignoreFocusOut: true,
    validateInput: value => (value.trim() ? undefined : 'A model name is required.'),
  });
  return typed?.trim() || undefined;
}

/** Register the four `adoCode.enter.*` commands. */
export function registerEnterPortalCommands(deps: EnterPortalDeps): vscode.Disposable[] {
  const service = createEnterPortalService(deps);

  const reportFailure = async (err: unknown): Promise<void> => {
    deps.logger.error('enter.ne1.dev request failed', describeEnterPortalError(err));
    const choice = await vscode.window.showErrorMessage(
      `ADO Code: enter.ne1.dev — ${describeEnterPortalError(err)}`,
      'Open portal',
    );
    if (choice === 'Open portal') {
      await vscode.env.openExternal(vscode.Uri.parse(`${service.portalBaseUrl()}/api-docs`));
    }
  };

  /** Sign-in prompts, shared by the command and the post-expiry recovery path. */
  const signIn = async (): Promise<void> => {
    const remembered = await deps.secrets.get('adoCode.enter.email');
    const email = await vscode.window.showInputBox({
      title: 'enter.ne1.dev — sign in',
      prompt: 'Your organization email address',
      value: remembered ?? '',
      ignoreFocusOut: true,
      validateInput: value => (value.trim() ? undefined : 'An email address is required.'),
    });
    if (!email) {
      return;
    }
    const password = await vscode.window.showInputBox({
      title: 'enter.ne1.dev — sign in',
      prompt: `Password for ${email.trim()}`,
      password: true,
      ignoreFocusOut: true,
      validateInput: value => (value ? undefined : 'A password is required.'),
    });
    if (!password) {
      return;
    }

    try {
      const outcome = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'ADO Code: signing in to enter.ne1.dev' },
        () => service.signIn(email.trim(), password),
      );
      const credentials = outcome.credentials;
      const model = await pickEnterModel(credentials.models, service.currentModel());
      await service.applyCredentials(credentials, model);
      const who = credentials.email || email.trim();
      await vscode.window.showInformationMessage(
        model
          ? `ADO Code: signed in to enter.ne1.dev as ${who}. Using ${model} via ${credentials.endpoint}.`
          : `ADO Code: signed in to enter.ne1.dev as ${who}. Endpoint and key saved; model unchanged.`,
      );
    } catch (err) {
      await reportFailure(err);
    }
  };

  /**
   * Every session-bound command funnels through here: a missing session offers
   * sign-in instead of an error, and a rejected cookie is dropped before the
   * user is asked to sign in again.
   */
  const withSession = async <T>(work: () => Promise<T>): Promise<T | undefined> => {
    const status = await service.status();
    if (!status.connected) {
      const action = await vscode.window.showWarningMessage('ADO Code: not signed in to enter.ne1.dev.', 'Sign in');
      if (action === 'Sign in') {
        await vscode.commands.executeCommand('adoCode.enter.signIn');
      }
      return undefined;
    }
    try {
      return await work();
    } catch (err) {
      if (err instanceof EnterPortalError && err.code === 'auth') {
        const action = await vscode.window.showErrorMessage(
          `ADO Code: the enter.ne1.dev session expired (${err.message}).`,
          'Sign in',
        );
        if (action === 'Sign in') {
          await vscode.commands.executeCommand('adoCode.enter.signIn');
        }
        return undefined;
      }
      throw err;
    }
  };

  const showUsage = async (): Promise<void> => {
    try {
      const usage = await withSession(() => service.usage());
      if (!usage) {
        return;
      }
      deps.logger.info('enter.ne1.dev usage', usage);
      const action = await vscode.window.showInformationMessage(formatUsage(usage), 'Show details');
      if (action === 'Show details') {
        await vscode.commands.executeCommand('adoCode.showLog');
      }
    } catch (err) {
      await reportFailure(err);
    }
  };

  const regenerate = async (): Promise<void> => {
    const confirm = await vscode.window.showWarningMessage(
      'Regenerate the enter.ne1.dev API key? The current key stops working immediately.',
      { modal: true },
      'Regenerate',
    );
    if (confirm !== 'Regenerate') {
      return;
    }
    try {
      const rotated = await withSession(() => service.regenerate());
      if (!rotated) {
        return;
      }
      await vscode.window.showInformationMessage(
        rotated.expiresAt
          ? `ADO Code: new enter.ne1.dev key saved (expires ${rotated.expiresAt.slice(0, 10)}).`
          : 'ADO Code: new enter.ne1.dev key saved.',
      );
    } catch (err) {
      await reportFailure(err);
    }
  };

  const signOut = async (): Promise<void> => {
    const status = await service.status();
    if (!status.connected) {
      await vscode.window.showInformationMessage('ADO Code: not signed in to enter.ne1.dev.');
      return;
    }
    await service.signOut();
    await vscode.window.showInformationMessage(
      'ADO Code: signed out of enter.ne1.dev. The stored API key was left in place.',
    );
  };

  return [
    vscode.commands.registerCommand('adoCode.enter.signIn', signIn),
    vscode.commands.registerCommand('adoCode.enter.showUsage', showUsage),
    vscode.commands.registerCommand('adoCode.enter.regenerateKey', regenerate),
    vscode.commands.registerCommand('adoCode.enter.signOut', signOut),
  ];
}

/** One chat-sized notification line; the full breakdown goes to the log. */
export function formatUsage(usage: EnterPortalUsageSummary): string {
  const who = usage.email ? `${usage.email} — ` : '';
  const range = usage.startDate && usage.endDate ? `${usage.startDate} → ${usage.endDate}: ` : '';
  if (usage.totalSpend === 0 && usage.byModel.length === 0) {
    return `ADO Code: enter.ne1.dev ${who}${range}no spend recorded.`;
  }
  const models = [...usage.byModel]
    .sort((a, b) => b.spend - a.spend)
    .slice(0, 3)
    .map(m => `${m.model} $${m.spend.toFixed(2)}`)
    .join(', ');
  const requests = usage.byModel.reduce((sum, m) => sum + m.requestCount, 0);
  const tokens = usage.byModel.reduce((sum, m) => sum + m.totalTokens, 0);
  return `ADO Code: enter.ne1.dev ${who}${range}$${usage.totalSpend.toFixed(2)} over ${requests} request(s), ${tokens} tokens${models ? ` (${models})` : ''}.`;
}

/** Exported for the tests: the settings keys sign-in provisions. */
export const ENTER_PORTAL_SETTINGS = ENTER_SETTING_KEYS;
