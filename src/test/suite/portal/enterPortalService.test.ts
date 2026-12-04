import * as assert from 'assert';
import * as crypto from 'crypto';

import {
    ENTER_SECRET_COOKIE,
    ENTER_SECRET_EMAIL,
    ENTER_SECRET_NAME,
    EnterPortalService,
    toUsageSummary,
    type EnterLogSink,
    type EnterSecrets,
    type EnterSettingsPort,
} from '../../../portal/EnterPortalService';
import type { PortalFetch } from '../../../portal/EnterPortalClient';

// The service is what the three surfaces (palette, Setup Wizard, Configuration
// page) actually share, so these tests pin the behaviour they rely on: the
// session secret is written on sign-in, the four settings are written only when
// asked, and a rejected cookie is deleted instead of being retried forever.

class FakeSecrets implements EnterSecrets {
    readonly map = new Map<string, string>();

    async get(key: string): Promise<string | undefined> {
        return this.map.get(key);
    }

    async store(key: string, value: string): Promise<void> {
        this.map.set(key, value);
    }

    async delete(key: string): Promise<void> {
        this.map.delete(key);
    }
}

class FakeSettings implements EnterSettingsPort {
    readonly values = new Map<string, string>();
    readonly writes: Array<{ key: string; value: string }> = [];

    read(key: string, fallback: string): string {
        return this.values.get(key) ?? fallback;
    }

    async write(key: string, value: string): Promise<void> {
        this.values.set(key, value);
        this.writes.push({ key, value });
    }
}

const silentLogger: EnterLogSink = { info: () => undefined, warn: () => undefined, error: () => undefined };

function json(body: unknown, init: { status?: number; setCookie?: string[] } = {}): Response {
    const headers = new Headers({ 'content-type': 'application/json' });
    for (const cookie of init.setCookie ?? []) {
        headers.append('set-cookie', cookie);
    }
    return new Response(JSON.stringify(body), { status: init.status ?? 200, headers });
}

function publicKeyPem(): string {
    const { publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    return publicKey.export({ type: 'spki', format: 'pem' }).toString();
}

type Route = (url: string, init?: RequestInit) => Response;

/**
 * Portal stub: the envelope key and a successful `/api/session` sign-in are
 * always served, so each test only scripts the endpoints it is about.
 */
function portalFetch(routes: Route): { fetch: PortalFetch; calls: string[] } {
    const calls: string[] = [];
    const pem = publicKeyPem();
    return {
        calls,
        fetch: async (url, init) => {
            calls.push(`${init?.method ?? 'GET'} ${url}`);
            if (url.endsWith('/api/login-key')) {
                return json({ publicKeyPem: pem });
            }
            if (url.endsWith('/api/session') && (init?.method ?? 'GET') === 'POST') {
                return json(
                    { email: 'dev@beesuite.app', name: 'Dev', outcome: 'created' },
                    { setCookie: ['enter_session=abc; Path=/'] },
                );
            }
            return routes(url, init);
        },
    };
}

function serviceWith(secrets: FakeSecrets, settings: FakeSettings, fetch: PortalFetch): EnterPortalService {
    return new EnterPortalService({
        secrets,
        logger: silentLogger,
        settings,
        portalBaseUrl: () => 'https://enter.ne1.dev',
        fetch,
    });
}

const KEY_BODY = {
    email: 'dev@beesuite.app',
    key: 'sk-live',
    endpoint: 'https://api.ne1.dev/v1',
    proxyBaseUrl: 'https://api.ne1.dev',
    expiresAt: null,
};

suite('portal/EnterPortalService', () => {
    test('status() is local: no cookie, not connected', async () => {
        const secrets = new FakeSecrets();
        const { fetch, calls } = portalFetch(() => json({}));
        const service = serviceWith(secrets, new FakeSettings(), fetch);

        const status = await service.status();

        assert.strictEqual(status.connected, false);
        assert.strictEqual(status.portalUrl, 'https://enter.ne1.dev');
        assert.deepStrictEqual(calls, [], 'status must not hit the network');
    });

    test('signIn() stores the session and returns the provisioned credentials', async () => {
        const secrets = new FakeSecrets();
        const settings = new FakeSettings();
        const { fetch } = portalFetch(url => {
            if (url.endsWith('/api/me/key')) {
                return json(KEY_BODY);
            }
            return json({ models: ['gpt-4o', 'claude-sonnet-4'], restricted: true, endpoint: KEY_BODY.endpoint });
        });
        const service = serviceWith(secrets, settings, fetch);

        const outcome = await service.signIn('dev@beesuite.app', 'hunter2');

        assert.strictEqual(outcome.credentials.endpoint, 'https://api.ne1.dev/v1');
        assert.strictEqual(outcome.credentials.key, 'sk-live');
        assert.deepStrictEqual(outcome.credentials.models, ['gpt-4o', 'claude-sonnet-4']);
        assert.strictEqual(outcome.credentials.restricted, true);
        assert.strictEqual(outcome.outcome, 'created');
        assert.strictEqual(secrets.map.get(ENTER_SECRET_COOKIE), 'enter_session=abc');
        assert.strictEqual(secrets.map.get(ENTER_SECRET_EMAIL), 'dev@beesuite.app');
        assert.strictEqual(secrets.map.get(ENTER_SECRET_NAME), 'Dev');
        assert.deepStrictEqual(settings.writes, [], 'sign-in alone must not touch the chat settings');
    });

    test('signIn() survives a degraded model catalogue', async () => {
        const { fetch } = portalFetch(url => {
            if (url.endsWith('/api/me/key')) {
                return json(KEY_BODY);
            }
            return json({ error: 'catalogue unavailable' }, { status: 503 });
        });
        const service = serviceWith(new FakeSecrets(), new FakeSettings(), fetch);

        const outcome = await service.signIn('dev@beesuite.app', 'hunter2');

        assert.deepStrictEqual(outcome.credentials.models, [], 'no models, but the key is still usable');
        assert.strictEqual(outcome.credentials.key, 'sk-live');
    });

    test('signIn() keeps the session when the key read fails', async () => {
        const secrets = new FakeSecrets();
        const { fetch } = portalFetch(() => json({ error: 'No key found — sign in again' }, { status: 404 }));
        const service = serviceWith(secrets, new FakeSettings(), fetch);

        await assert.rejects(() => service.signIn('dev@beesuite.app', 'hunter2'));
        assert.strictEqual(
            secrets.map.get(ENTER_SECRET_COOKIE),
            'enter_session=abc',
            'a failed key read must not cost the user the sign-in',
        );
    });

    test('applyCredentials() writes the four settings the chat reads', async () => {
        const settings = new FakeSettings();
        const { fetch } = portalFetch(() => json({}));
        const service = serviceWith(new FakeSecrets(), settings, fetch);

        await service.applyCredentials(
            {
                email: 'dev@beesuite.app',
                endpoint: 'https://api.ne1.dev/v1',
                key: 'sk-live',
                expiresAt: null,
                models: [],
                restricted: false,
            },
            'gpt-4o',
        );

        assert.deepStrictEqual(settings.writes, [
            { key: 'llmProvider', value: 'openai' },
            { key: 'llmApiUrl', value: 'https://api.ne1.dev/v1' },
            { key: 'llmApiKey', value: 'sk-live' },
            { key: 'llmModel', value: 'gpt-4o' },
        ]);
    });

    test('applyCredentials() leaves the model alone when none is given', async () => {
        const settings = new FakeSettings();
        settings.values.set('llmModel', 'claude-sonnet-4');
        const { fetch } = portalFetch(() => json({}));
        const service = serviceWith(new FakeSecrets(), settings, fetch);

        await service.applyCredentials({
            email: '',
            endpoint: 'https://api.ne1.dev/v1',
            key: 'sk-live',
            expiresAt: null,
            models: [],
            restricted: false,
        });

        assert.strictEqual(settings.values.get('llmModel'), 'claude-sonnet-4');
        assert.strictEqual(settings.writes.length, 3);
    });

    test('signOut() drops the session but keeps the minted key', async () => {
        const secrets = new FakeSecrets();
        secrets.map.set(ENTER_SECRET_COOKIE, 'enter_session=abc');
        secrets.map.set(ENTER_SECRET_EMAIL, 'dev@beesuite.app');
        secrets.map.set(ENTER_SECRET_NAME, 'Dev');
        const settings = new FakeSettings();
        settings.values.set('llmApiKey', 'sk-live');
        const { fetch, calls } = portalFetch(() => json({ ok: true }));
        const service = serviceWith(secrets, settings, fetch);

        await service.signOut();

        assert.ok(calls.some(call => call.startsWith('DELETE')), 'the server session is dropped too');
        assert.strictEqual(secrets.map.get(ENTER_SECRET_COOKIE), undefined);
        assert.strictEqual(secrets.map.get(ENTER_SECRET_NAME), undefined);
        assert.strictEqual(secrets.map.get(ENTER_SECRET_EMAIL), 'dev@beesuite.app', 'the email pre-fills the next sign-in');
        assert.strictEqual(settings.values.get('llmApiKey'), 'sk-live');
    });

    test('usage() without a session is an auth error, not a network call', async () => {
        const { fetch, calls } = portalFetch(() => json({}));
        const service = serviceWith(new FakeSecrets(), new FakeSettings(), fetch);

        await assert.rejects(() => service.usage(), (err: unknown) => {
            assert.strictEqual((err as { code?: string }).code, 'auth');
            return true;
        });
        assert.deepStrictEqual(calls, []);
    });

    test('usage() deletes a rejected cookie so the UI stops trusting it', async () => {
        const secrets = new FakeSecrets();
        secrets.map.set(ENTER_SECRET_COOKIE, 'enter_session=stale');
        const { fetch } = portalFetch(() => json({ error: 'no session' }, { status: 401 }));
        const service = serviceWith(secrets, new FakeSettings(), fetch);

        await assert.rejects(() => service.usage());
        assert.strictEqual(secrets.map.get(ENTER_SECRET_COOKIE), undefined);
    });

    test('usage() narrows the portal payload to what the UI renders', async () => {
        const secrets = new FakeSecrets();
        secrets.map.set(ENTER_SECRET_COOKIE, 'enter_session=abc');
        const { fetch } = portalFetch(() =>
            json({
                email: 'dev@beesuite.app',
                startDate: '2026-08-01',
                endDate: '2026-08-31',
                totalSpend: 1.42,
                daily: [{ date: '2026-08-01', spend: 0.25, totalTokens: 100, totalRequests: 1 }],
                byModel: [{ model: 'gpt-4o', spend: 1.42, totalTokens: 900, requestCount: 7 }],
            }),
        );
        const service = serviceWith(secrets, new FakeSettings(), fetch);

        const usage = await service.usage();

        assert.strictEqual(usage.totalSpend, 1.42);
        assert.strictEqual(usage.daily[0].date, '2026-08-01');
        assert.strictEqual(usage.byModel[0].requestCount, 7);
    });

    test('regenerate() saves the rotated key to llmApiKey', async () => {
        const secrets = new FakeSecrets();
        secrets.map.set(ENTER_SECRET_COOKIE, 'enter_session=abc');
        const settings = new FakeSettings();
        settings.values.set('llmApiKey', 'sk-old');
        const { fetch } = portalFetch(url => {
            assert.ok(url.endsWith('/api/session/regenerate'));
            return json({ key: 'sk-new', expiresAt: '2027-08-01T00:00:00.000Z' });
        });
        const service = serviceWith(secrets, settings, fetch);

        const rotated = await service.regenerate();

        assert.strictEqual(rotated.key, 'sk-new');
        assert.strictEqual(settings.values.get('llmApiKey'), 'sk-new');
    });

    test('currentModel() reads the configured model', () => {
        const settings = new FakeSettings();
        settings.values.set('llmModel', 'gpt-4o');
        const service = serviceWith(new FakeSecrets(), settings, portalFetch(() => json({})).fetch);
        assert.strictEqual(service.currentModel(), 'gpt-4o');
    });

    test('toUsageSummary() keeps the numbers and drops the rest', () => {
        const summary = toUsageSummary({
            email: 'dev@beesuite.app',
            startDate: 'a',
            endDate: 'b',
            totalSpend: 2,
            daily: [],
            byModel: [{ model: 'm', spend: 2, totalTokens: 10, requestCount: 1 }],
        });
        assert.deepStrictEqual(Object.keys(summary).sort(), [
            'byModel',
            'daily',
            'email',
            'endDate',
            'startDate',
            'totalSpend',
        ]);
    });
});
