import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';

import { CATEGORIES } from '../../../config/catalog';
import { handles, hostSource } from '../webview/hostSource';

// Guard for "the portal is reachable from the UI, not just from the palette".
//
// The sign-in has three entry points and each of them is a one-line mount that
// is trivially lost in a refactor: the Setup Wizard card, the Configuration page
// card rendered from a catalog flag, and the host handler behind both. These
// assertions are source-level on purpose — the components are React and the
// repo has no DOM test harness (same approach as remoteConsole/wizardSingleSurface).

function read(...segments: string[]): string {
    return fs.readFileSync(path.join(__dirname, '../../../../src', ...segments), 'utf8');
}

suite('portal/enterPortalSurfaces', () => {
    test('the catalog asks for the portal card on the LLM Provider section', () => {
        const connection = CATEGORIES.find(category => category.id === 'connection');
        assert.ok(connection, 'the Connection category exists');
        const sections = (connection?.sections ?? []).filter(section => section.showEnterPortal === true);
        assert.strictEqual(sections.length, 1, 'exactly one section mounts the portal card');
        assert.strictEqual(sections[0].title, 'LLM Provider');
    });

    test('the Configuration page renders the card in settings (apply) mode', () => {
        const page = read('webview-ui', 'src', 'components', 'ConfigurationPage.tsx');
        assert.ok(page.includes('section.showEnterPortal'), 'the flag drives the render');
        assert.ok(
            page.includes('<EnterPortalCard surface="settings"'),
            'settings mode writes the provisioned values through the host',
        );
    });

    test('the Setup Wizard renders the card and fills its own form', () => {
        const wizard = read('webview-ui', 'src', 'components', 'WelcomeScreen.tsx');
        assert.ok(wizard.includes('<EnterPortalCard'), 'the wizard mounts the card');
        assert.ok(wizard.includes('surface="wizard"'), 'wizard mode hands the values to the form');
        // The three values the wizard must adopt, or Save & Continue would save
        // a key without the endpoint it belongs to.
        assert.ok(wizard.includes("update('llmApiUrl', credentials.endpoint)"), 'endpoint is filled');
        assert.ok(wizard.includes("update('llmApiKey', credentials.key)"), 'key is filled');
        assert.ok(wizard.includes("update('llmProvider', 'openai')"), 'the portal is OpenAI-compatible');
    });

    test('the card keeps the password out of state after a sign-in', () => {
        const card = read('webview-ui', 'src', 'components', 'config', 'EnterPortalCard.tsx');
        assert.ok(card.includes('setPassword(\'\')'), 'the password is cleared once it is used');
        assert.ok(card.includes("request('status')"), 'the connected state comes from the host');
    });

    test('the message contract carries both directions', () => {
        const messages = read('shared', 'messages.ts');
        assert.ok(messages.includes('| EnterPortalRequestMessage'), 'webview → host');
        assert.ok(messages.includes('| EnterPortalResultMessage'), 'host → webview');
    });

    test('the host handles the enterPortal request and always answers with the status', () => {
        const provider = read('webview', 'ChatViewProvider.ts');
        assert.ok(handles(hostSource(), 'enterPortal'), 'the request is routed');
        assert.ok(provider.includes('handleEnterPortal'), 'and handled');
        assert.ok(provider.includes('status: await service.status()'), 'a reply never carries a stale session badge');
        // `apply` is the flag that separates the two surfaces.
        assert.ok(provider.includes('if (message.apply)'), 'the settings page gets the write, the wizard does not');
    });

    test('the card styles live in the global sheet both surfaces load', () => {
        const appCss = read('webview-ui', 'src', 'styles', 'app.css');
        assert.ok(appCss.includes('.enter-portal-card'), 'the card is styled');
        assert.ok(appCss.includes('.enter-portal-usage-list'), 'and so is the spend readout');
    });
});
