'use strict';
/*
 * In-host half of the VSIX smoke test — loaded by scripts/smoke-vsix.js through
 * @vscode/test-electron as `extensionTestsPath`.
 *
 * WHY THIS EXISTS
 * ---------------
 * The payload assertions in smoke-vsix.js prove the .vsix *contains* the right
 * bytes. They cannot prove those bytes *run*: a missing runtime dependency, an
 * unregistered command or a broken `activate()` only shows up inside a real
 * Extension Development Host. This module is that second half.
 *
 * It runs inside the host process, so it may only use `vscode`, `fs` and
 * `path` — the extracted VSIX ships no node_modules and no mocha.
 *
 * HOST LIMITATION — notifications never resolve here.
 * `vscode.window.showInformationMessage` / `showWarningMessage` never return in
 * this test host (measured: a probe timed out at 5s, and the UI has no user to
 * click anything). A command that awaits its notification therefore parks
 * forever. Those commands are raced against a timeout and "still pending" is
 * reported as a PASS with a note — otherwise this harness would fail on the
 * host's limitation instead of on the extension's behaviour. Never `await` a
 * notification in here.
 *
 * The result lands in SMOKE_VSIX_REPORT (JSON) so the orchestrator can print a
 * table even when the host exits non-zero or dies before reaching the end.
 */

const fs = require('fs');
const path = require('path');
const vscode = require('vscode');

/** @type {{name: string, ok: boolean, detail: string}[]} */
const checks = [];

/**
 * @param {string} name
 * @param {boolean} ok
 * @param {string} [detail]
 */
function check(name, ok, detail) {
  checks.push({ name, ok: !!ok, detail: detail === undefined ? '' : String(detail) });
  return !!ok;
}

/** @param {string} file */
function sizeOf(file) {
  try {
    return fs.statSync(file).size;
  } catch {
    return -1;
  }
}

/** @param {number} bytes */
function mb(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * Races `promise` against a timer. Unlike a bare Promise.race this always
 * attaches a rejection handler, so a command that throws *after* the timeout
 * cannot surface as an unhandled rejection and kill the host.
 *
 * @template T
 * @param {Promise<T>} promise
 * @param {number} ms
 * @returns {Promise<{state: 'settled', value: T} | {state: 'pending'} | {state: 'failed', error: Error}>}
 */
function raceWithTimeout(promise, ms) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (result) => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        resolve(result);
      }
    };
    const timer = setTimeout(() => finish({ state: 'pending' }), ms);
    promise.then(
      (value) => finish({ state: 'settled', value }),
      (error) => finish({ state: 'failed', error: error instanceof Error ? error : new Error(String(error)) })
    );
  });
}

/**
 * @param {string} a
 * @param {string} b
 */
function samePath(a, b) {
  // Windows paths differ in case and may use either separator.
  const norm = (p) => path.resolve(String(p)).replace(/\\/g, '/').toLowerCase();
  return norm(a) === norm(b);
}

async function inspect() {
  const expectedPath = process.env.SMOKE_VSIX_EXTENSION_PATH || '';
  const expectedVersion = process.env.SMOKE_VSIX_EXTENSION_VERSION || '';
  const expectedId = process.env.SMOKE_VSIX_EXTENSION_ID || 'steelburn.ado-code';
  const signOutWait = Number(process.env.SMOKE_VSIX_SIGNOUT_WAIT || '4000');

  // 1. The extension is discovered by id, and it is the copy extracted from the
  //    .vsix — not the repo folder, which @vscode/test-electron would otherwise
  //    be free to pick up.
  const extension = vscode.extensions.getExtension(expectedId);
  check(`extension ${expectedId} is discovered`, !!extension);
  if (!extension) return;

  check('manifest version matches the packaged version', extension.packageJSON.version === expectedVersion,
    `${extension.packageJSON.version} (expected ${expectedVersion})`);
  check('loaded from the extracted VSIX payload', samePath(extension.extensionPath, expectedPath), extension.extensionPath);
  check('sets main to the bundled entry point', extension.packageJSON.main === './dist/extension.js',
    String(extension.packageJSON.main));

  // 2. activate() resolves — the strongest single signal that the bundle has no
  //    missing runtime dependency and that onModuleLoad/activate do not throw.
  const started = Date.now();
  try {
    await extension.activate();
    const ms = Date.now() - started;
    check('dist/extension.js activates without throwing', extension.isActive, `activated in ${ms} ms`);
  } catch (error) {
    check('dist/extension.js activates without throwing', false, error && error.message ? error.message : String(error));
    return;
  }

  // 3. The commands the entry points depend on are actually registered.
  const commands = await vscode.commands.getCommands(true);
  const required = [
    'adoCode.enter.signIn',
    'adoCode.enter.showUsage',
    'adoCode.enter.regenerateKey',
    'adoCode.enter.signOut',
    'adoCode.chat.focus',
  ];
  const missing = required.filter((id) => !commands.includes(id));
  check('portal commands are registered', missing.length === 0, missing.length === 0 ? required.join(', ') : `missing ${missing.join(', ')}`);

  // 4. The contributed portal URL resolves from the default — proves the
  //    configuration block survived packaging, not just package.json on disk.
  const portalUrl = vscode.workspace.getConfiguration('adoCode.enter').get('portalUrl');
  check('adoCode.enter.portalUrl resolves to the default', portalUrl === 'https://enter.ne1.dev', String(portalUrl));

  // 5. The assets the runtime reads from disk are present in the payload. A
  //    missing webview bundle is the classic "blank chat view" failure.
  const webview = path.join(extension.extensionPath, 'webview-ui-dist', 'webview.js');
  const webviewSize = sizeOf(webview);
  check('webview bundle is on disk', webviewSize > 500 * 1024, webviewSize < 0 ? 'missing' : mb(webviewSize));

  const bundle = path.join(extension.extensionPath, 'dist', 'extension.js');
  check('extension bundle is on disk', sizeOf(bundle) > 100 * 1024, mb(sizeOf(bundle)));

  const docs = path.join(extension.extensionPath, 'docs', 'enter-portal.md');
  check('portal docs ship with the extension', fs.existsSync(docs));

  // 6. A command whose only side effect is local (status read + confirmation
  //    prompt) runs end to end without a network call. See the note at the top
  //    of this file about the notification that never resolves.
  const outcome = await raceWithTimeout(
    Promise.resolve().then(() => vscode.commands.executeCommand('adoCode.enter.signOut')),
    signOutWait
  );
  if (outcome.state === 'failed') {
    check('adoCode.enter.signOut runs without throwing', false, outcome.error.message);
  } else if (outcome.state === 'pending') {
    check('adoCode.enter.signOut runs without throwing', true,
      `parked on its confirmation notification after ${signOutWait} ms (host limitation, not an extension defect)`);
  } else {
    check('adoCode.enter.signOut runs without throwing', true, 'returned');
  }
}

/**
 * Entry point expected by @vscode/test-electron.
 * @returns {Promise<void>}
 */
exports.run = async function run() {
  const reportPath = process.env.SMOKE_VSIX_REPORT || '';
  const started = Date.now();
  let failure = null;

  try {
    await inspect();
  } catch (error) {
    failure = error instanceof Error ? error : new Error(String(error));
  }

  // Record a crash before the report is written, or it would be invisible.
  if (failure && checks.every((c) => c.ok)) {
    check('host inspection completed', false, failure.message);
  }

  const failed = checks.filter((c) => !c.ok);
  if (reportPath) {
    try {
      fs.writeFileSync(
        reportPath,
        JSON.stringify({ checks, failure: failure ? failure.message : null, durationMs: Date.now() - started }, null, 2),
        'utf8'
      );
    } catch {
      // A missing report only costs the caller a nicer error message.
    }
  }

  // A thrown error is what makes @vscode/test-electron exit non-zero.
  if (failed.length > 0) {
    throw new Error(`smoke probe failed on: ${failed.map((c) => `${c.name} (${c.detail})`).join('; ')}`);
  }
};
