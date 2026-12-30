import * as vscode from 'vscode';
import { logger } from '../services/logger';
import {
  changelogAnnouncement,
  changelogNotificationText,
  changelogPanelHtml,
  changelogSectionFor,
  readChangelog,
} from './startupChangelog';

/** Notification button that opens the What's New panel. */
const SHOW_CHANGELOG_ACTION = "Show What's New";

/** The single What's New panel, reused when it is already open. */
let changelogPanel: vscode.WebviewPanel | undefined;

/**
 * Register the changelog surfaces and announce the current version.
 *
 * Called from the first lines of `activate()`, before services exist:
 * `adoCode.showChangelog` and `adoCode.showLog` must be callable even when a
 * later registration or a service throws, because they are how a user stuck on
 * "extension loading" finds out what is happening. Both the announcement and
 * the version write are fire-and-forget, so activation never waits on a human.
 */
export function beginChangelogAnnouncement(context: vscode.ExtensionContext, version: string): void {
  context.subscriptions.push(
    vscode.commands.registerCommand('adoCode.showChangelog', () =>
      showChangelogPanel(context, version, { firstRun: false })
    ),
    vscode.commands.registerCommand('adoCode.showLog', () => logger.getChannel()?.show(true))
  );

  let lastSeenVersion = '';
  try {
    lastSeenVersion = context.globalState.get<string>('adoCode.lastSeenVersion', '');
  } catch (err) {
    logger.warn('changelog: lastSeenVersion is unreadable, announcing anyway', String(err));
  }

  const kind = changelogAnnouncement(lastSeenVersion, version);
  if (!kind) return;

  // Mark the version seen when it is ANNOUNCED, not when the panel is opened:
  // a user who ignores the notification must not be told again every window.
  void Promise.resolve(context.globalState.update('adoCode.lastSeenVersion', version)).then(
    undefined,
    (err) => logger.warn('changelog: could not record lastSeenVersion', String(err))
  );

  void vscode.window
    .showInformationMessage(changelogNotificationText(kind, version), SHOW_CHANGELOG_ACTION)
    .then(
      (action) => {
        if (action === SHOW_CHANGELOG_ACTION) {
          showChangelogPanel(context, version, { firstRun: kind === 'first-run' });
        }
      },
      (err) => logger.warn('changelog: announcement failed', String(err))
    );
}

/**
 * Open (or reveal) the standalone What's New panel.
 *
 * Deliberately independent of `services`: it reads CHANGELOG.md from the
 * extension folder and renders it, so it works before ADO, the LLM and the
 * chat webview are ready.
 */
export function showChangelogPanel(
  context: vscode.ExtensionContext,
  version: string,
  options: { firstRun?: boolean } = {}
): void {
  const changelog = readChangelog(context.extensionPath);
  if (!changelog) {
    void vscode.window.showWarningMessage('ADO Code: no CHANGELOG.md is bundled with this build.');
    return;
  }
  const section = changelogSectionFor(changelog, version);
  if (!section) {
    void vscode.window.showWarningMessage('ADO Code: no changelog section to show for this build.');
    return;
  }

  if (changelogPanel) {
    changelogPanel.reveal(vscode.ViewColumn.One);
    return;
  }

  const panel = vscode.window.createWebviewPanel(
    'adoCodeChangelog',
    `ADO Code ${version} — What's New`,
    vscode.ViewColumn.One,
    { enableScripts: false, retainContextWhenHidden: true }
  );
  panel.webview.html = changelogPanelHtml(version, section, { firstRun: options.firstRun });
  panel.onDidDispose(() => { changelogPanel = undefined; });
  changelogPanel = panel;
}

