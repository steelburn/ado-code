import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';

// Regression guard for two field reports against 0.8.12.
//
//  1. "Rerun Setup Wizard" from the menu was a one-way door. The wizard
//     REPLACES the chat surface, so on an install that was already configured
//     there was no way back without saving something first.
//  2. "Save & Continue does nothing on my Mac." Three separate dead ends fed
//     that report: a key-by-key write that threw out of `applyConfigUpdate`
//     (no config republished => the button stayed on "Saving…" forever), a
//     disabled button with no explanation when the stored API key was missing,
//     and a wizard taller than a short viewport whose cards were squeezed
//     instead of scrolled (the button sat below the fold, unreachable).
//
// Source guards, since the webview has no DOM test runner in this repo.

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const APP = 'src/webview-ui/src/App.tsx';
const WELCOME = 'src/webview-ui/src/components/WelcomeScreen.tsx';
const HOST = 'src/webview/ChatViewProvider.ts';
const CSS = 'src/webview-ui/src/styles/app.css';

function read(rel: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
}

suite('Setup Wizard is dismissable after a menu re-run', () => {
  const host = read(HOST);
  const app = read(APP);
  const welcome = read(WELCOME);

  test('the host flags the re-run as dismissable when the install was already configured', () => {
    assert.ok(
      /config: \{ \.\.\.beforeRerun, configured: false, wizardDismissable: Boolean\(beforeRerun\.configured\) \}/.test(
        host,
      ),
      'a menu re-run must carry wizardDismissable so the webview knows a way back exists',
    );
    assert.ok(
      /this\.postConfig\(\{ configured: false, wizardDismissable: Boolean\(this\._sanitizedConfig\(\)\.configured\) \}\);/.test(
        host,
      ),
      'every re-run path — not just one — has to mark the wizard dismissable',
    );
  });

  test('the host keeps the previous config so Cancel can restore it', () => {
    assert.ok(
      /const beforeRerun = this\._sanitizedConfig\(\);/.test(host),
      'the pre-rerun config is the state Cancel returns to — it must be captured, not re-derived',
    );
  });

  test('Cancel is offered only where a previous surface exists', () => {
    assert.ok(
      /onCancel=\{config\.wizardDismissable \? handleCancelWizard : undefined\}/.test(app),
      'a first run has nothing to go back to: Cancel must be gated on wizardDismissable',
    );
    assert.ok(
      /\{onCancel && \(/.test(welcome),
      'the welcome screen renders the Cancel button only when the host allowed it',
    );
    assert.ok(/Cancel without saving/.test(welcome), 'the escape hatch must be labelled');
  });

  test('Cancel restores the configured surface instead of inventing state', () => {
    assert.ok(
      /setConfig\(prev => \(prev \? \{ \.\.\.prev, configured: true \} : prev\)\);/.test(app),
      'closing the wizard flips the view back to chat on the values the host already sent',
    );
  });
});

suite('"Save & Continue" can never silently do nothing', () => {
  const host = read(HOST);
  const app = read(APP);
  const welcome = read(WELCOME);

  test('a failed setting write does not abort the save', () => {
    assert.ok(
      /for \(const \[settingKey, value\] of writable\) \{/.test(host),
      'the writes are attempted key by key',
    );
    assert.ok(
      /failures\.push\('"' \+ settingKey \+ '": ' \+ reason\);/.test(host),
      'each failed key is recorded so the error names it',
    );
    assert.ok(
      /this\.postMessage\(\{ type: 'error', message: 'Failed to save ' \+ first \+ more \}\);/.test(host),
      'the failure reaches the wizard as a message, not as a rejected promise',
    );
    assert.ok(
      !/throw new Error\(.*Failed to save/.test(host),
      'applyConfigUpdate must never throw: a reject skips the config republish',
    );
  });

  test('the saving latch is released on every failure path', () => {
    assert.ok(
      /A failed save must never leave the wizard latched on "Saving…"[\s\S]{0,400}setConfigSaving\(false\);/.test(
        app,
      ),
      'the webview clears its "Saving…" latch when the host reports an error',
    );
    assert.ok(
      /setConfigSaving\(false\);\r?\n\s*\}, \[\]\);/.test(app),
      'Cancel clears the latch too',
    );
  });

  test('a disabled Save button says why it is disabled', () => {
    assert.ok(
      /\{!hasApiKey && \(/.test(welcome),
      'without an API key the write cannot succeed — say it instead of a dead button',
    );
    assert.ok(
      /welcome-save-blocked/.test(welcome) && /\.welcome-save-blocked \{/.test(read(CSS)),
      'the explanation is styled as a warning, not as another hint',
    );
    assert.ok(
      /const hasApiKey = Boolean\(form\.llmApiKey \|\| storedApiKey\);/.test(welcome),
      'a key the host still holds must keep Save enabled',
    );
  });

  test('the wizard scrolls on a short viewport instead of squeezing the button away', () => {
    const css = read(CSS);
    assert.ok(
      /\.welcome > \* \{\r?\n\s*flex: 0 0 auto;/.test(css),
      'wizard blocks keep their natural height',
    );
  });
});
