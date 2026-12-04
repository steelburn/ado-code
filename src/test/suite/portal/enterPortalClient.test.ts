import * as assert from 'assert';
import * as crypto from 'crypto';

import {
    DEFAULT_PORTAL_URL,
    EnterPortalClient,
    EnterPortalError,
    normalizePortalUrl,
    type PortalFetch,
} from '../../../portal/EnterPortalClient';

// The portal is the credential source for the whole chat, so the client has to
// hold up on three fronts the happy path never exercises: the password must not
// travel in clear text, the session cookie must be captured from `set-cookie`
// (fetch has no jar here), and every failure must arrive as one typed error the
// UI can word instead of a raw fetch/JSON message.

type Call = { url: string; init?: RequestInit };

/** Scripted fetch: one handler per request, calls recorded for assertions. */
function fakeFetch(handler: (call: Call) => Response | Promise<Response>): { fetch: PortalFetch; calls: Call[] } {
    const calls: Call[] = [];
    return {
        calls,
        fetch: async (url, init) => {
            const call = { url, init };
            calls.push(call);
            return handler(call);
        },
    };
}

function json(body: unknown, init: { status?: number; setCookie?: string[] } = {}): Response {
    const headers = new Headers({ 'content-type': 'application/json' });
    // Node exposes getSetCookie(); one header row per cookie.
    for (const cookie of init.setCookie ?? []) {
        headers.append('set-cookie', cookie);
    }
    return new Response(JSON.stringify(body), { status: init.status ?? 200, headers });
}

const SESSION_COOKIE = 'enter_session=abc123; Path=/; HttpOnly; SameSite=Lax';

function publicKeyPem(): { pem: string; privateKey: crypto.KeyObject } {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    return { pem: publicKey.export({ type: 'spki', format: 'pem' }).toString(), privateKey };
}

suite('portal/EnterPortalClient', () => {
    test('normalizePortalUrl accepts a bare host and drops trailing slashes', () => {
        assert.strictEqual(normalizePortalUrl('enter.ne1.dev'), 'https://enter.ne1.dev');
        assert.strictEqual(normalizePortalUrl('https://enter.ne1.dev///'), DEFAULT_PORTAL_URL);
        assert.strictEqual(normalizePortalUrl('http://localhost:3000/'), 'http://localhost:3000');
        assert.strictEqual(normalizePortalUrl('   '), DEFAULT_PORTAL_URL);
    });

    test('url() joins without doubling the slash', () => {
        const client = new EnterPortalClient({ baseUrl: 'https://enter.ne1.dev/' });
        assert.strictEqual(client.url('/api/session'), 'https://enter.ne1.dev/api/session');
        assert.strictEqual(client.url('api/me/key'), 'https://enter.ne1.dev/api/me/key');
    });

    // The portal's web UI encrypts with SubtleCrypto RSA-OAEP/SHA-256; the
    // envelope only counts if the portal can decrypt it, so decrypt it back.
    test('encryptPassword round-trips through RSA-OAEP/SHA-256', () => {
        const { pem, privateKey } = publicKeyPem();
        const cipher = EnterPortalClient.encryptPassword(pem, 'correct horse battery staple');
        const plain = crypto
            .privateDecrypt(
                { key: privateKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
                Buffer.from(cipher, 'base64'),
            )
            .toString('utf8');
        assert.strictEqual(plain, 'correct horse battery staple');
        assert.ok(!cipher.includes('horse'), 'the ciphertext must not leak the password');
    });

    test('signIn sends the encrypted envelope and captures the session cookie', async () => {
        const { pem } = publicKeyPem();
        const { fetch, calls } = fakeFetch(call => {
            if (call.url.endsWith('/api/login-key')) {
                return json({ publicKeyPem: pem });
            }
            return json({ email: 'dev@beesuite.app', name: 'Dev', outcome: 'created' }, { setCookie: [SESSION_COOKIE] });
        });
        const client = new EnterPortalClient({ baseUrl: 'https://enter.ne1.dev', fetch });

        const result = await client.signIn('dev@beesuite.app', 'hunter2');

        assert.strictEqual(result.cookie, 'enter_session=abc123');
        assert.strictEqual(result.encrypted, true);
        assert.strictEqual(result.outcome, 'created');
        assert.deepStrictEqual(result.user, { email: 'dev@beesuite.app', name: 'Dev' });

        const body = JSON.parse(String(calls[1].init?.body));
        assert.strictEqual(body.email, 'dev@beesuite.app');
        assert.strictEqual(body.password, undefined, 'the plaintext password must not be sent');
        assert.ok(typeof body.passwordCipher === 'string' && body.passwordCipher.length > 0);
    });

    test('signIn falls back to plaintext when the envelope key is unavailable', async () => {
        const { fetch, calls } = fakeFetch(call => {
            if (call.url.endsWith('/api/login-key')) {
                return json({ error: 'not found' }, { status: 404 });
            }
            return json({ email: 'dev@beesuite.app', outcome: 'retrieved' }, { setCookie: [SESSION_COOKIE] });
        });
        const client = new EnterPortalClient({ baseUrl: 'https://enter.ne1.dev', fetch });

        const result = await client.signIn('dev@beesuite.app', 'hunter2');

        assert.strictEqual(result.encrypted, false);
        const body = JSON.parse(String(calls[1].init?.body));
        assert.strictEqual(body.password, 'hunter2');
        assert.strictEqual(body.passwordCipher, undefined);
        assert.strictEqual(result.user.name, null, 'name falls back to null when the portal omits it');
    });

    test('signIn fails clearly when the portal sets no cookie', async () => {
        const { pem } = publicKeyPem();
        const { fetch } = fakeFetch(call =>
            call.url.endsWith('/api/login-key') ? json({ publicKeyPem: pem }) : json({ email: 'dev@beesuite.app' }),
        );
        const client = new EnterPortalClient({ baseUrl: 'https://enter.ne1.dev', fetch });

        await assert.rejects(() => client.signIn('dev@beesuite.app', 'x'), (err: unknown) => {
            assert.ok(err instanceof EnterPortalError);
            assert.strictEqual(err.code, 'parse');
            return true;
        });
    });

    test('key() maps the endpoint/key pair and defaults proxyBaseUrl', async () => {
        const { fetch, calls } = fakeFetch(() =>
            json({ email: 'dev@beesuite.app', key: 'sk-1', endpoint: 'https://api.ne1.dev/v1', expiresAt: null }),
        );
        const client = new EnterPortalClient({ baseUrl: 'https://enter.ne1.dev', fetch });

        const info = await client.key('enter_session=abc123');

        assert.strictEqual(info.key, 'sk-1');
        assert.strictEqual(info.endpoint, 'https://api.ne1.dev/v1');
        assert.strictEqual(info.proxyBaseUrl, 'https://api.ne1.dev', 'the /v1 suffix belongs to the endpoint only');
        assert.strictEqual(new Headers(calls[0].init?.headers).get('cookie'), 'enter_session=abc123');
    });

    test('key() refuses a response without key material', async () => {
        const { fetch } = fakeFetch(() => json({ email: 'dev@beesuite.app' }));
        const client = new EnterPortalClient({ baseUrl: 'https://enter.ne1.dev', fetch });
        await assert.rejects(() => client.key('enter_session=abc123'), /no API key/);
    });

    test('models() filters junk and treats a missing restricted flag as false', async () => {
        const { fetch } = fakeFetch(() => json({ models: ['gpt-4o', 7, 'claude-3'], endpoint: 'https://api.ne1.dev/v1' }));
        const client = new EnterPortalClient({ baseUrl: 'https://enter.ne1.dev', fetch });

        const models = await client.models('enter_session=abc123');

        assert.deepStrictEqual(models.models, ['gpt-4o', 'claude-3']);
        assert.strictEqual(models.restricted, false);
    });

    test('usage() passes the date range and normalises missing numbers to 0', async () => {
        const { fetch, calls } = fakeFetch(() =>
            json({
                email: 'dev@beesuite.app',
                startDate: '2026-08-01',
                endDate: '2026-08-31',
                byModel: [{ model: 'gpt-4o', spend: '1.42', totalTokens: 900, requestCount: 7 }],
            }),
        );
        const client = new EnterPortalClient({ baseUrl: 'https://enter.ne1.dev', fetch });

        const usage = await client.usage('enter_session=abc123', { startDate: '2026-08-01', endDate: '2026-08-31' });

        assert.ok(calls[0].url.includes('start_date=2026-08-01'));
        assert.ok(calls[0].url.includes('end_date=2026-08-31'));
        assert.strictEqual(usage.totalSpend, 0);
        assert.deepStrictEqual(usage.daily, []);
        assert.strictEqual(usage.byModel[0].spend, 1.42, 'a numeric string is coerced');
    });

    test('usage() omits the query string when no range is given', async () => {
        const { fetch, calls } = fakeFetch(() => json({ email: 'dev@beesuite.app' }));
        const client = new EnterPortalClient({ baseUrl: 'https://enter.ne1.dev', fetch });
        await client.usage('enter_session=abc123');
        assert.ok(calls[0].url.endsWith('/api/me/usage'), `unexpected url: ${calls[0].url}`);
    });

    test('session() returns null for a missing or rejected cookie', async () => {
        const { fetch } = fakeFetch(() => json({ error: 'no session' }, { status: 401 }));
        const client = new EnterPortalClient({ baseUrl: 'https://enter.ne1.dev', fetch });

        assert.strictEqual(await client.session(undefined), null);
        assert.strictEqual(await client.session('enter_session=stale'), null);
    });

    test('session() reads the identity behind a live cookie', async () => {
        const { fetch } = fakeFetch(() => json({ email: 'dev@beesuite.app', name: 'Dev' }));
        const client = new EnterPortalClient({ baseUrl: 'https://enter.ne1.dev', fetch });
        assert.deepStrictEqual(await client.session('enter_session=abc123'), { email: 'dev@beesuite.app', name: 'Dev' });
    });

    test('an HTTP error surfaces the portal message and an auth code', async () => {
        const { fetch } = fakeFetch(() => json({ error: 'No key found — sign in again' }, { status: 401 }));
        const client = new EnterPortalClient({ baseUrl: 'https://enter.ne1.dev', fetch });

        await assert.rejects(() => client.key('enter_session=stale'), (err: unknown) => {
            assert.ok(err instanceof EnterPortalError);
            assert.strictEqual(err.status, 401);
            assert.strictEqual(err.code, 'auth');
            assert.strictEqual(err.message, 'No key found — sign in again');
            return true;
        });
    });

    test('a non-JSON success body is a parse error, not a crash', async () => {
        const { fetch } = fakeFetch(() => new Response('<html>login</html>', { status: 200 }));
        const client = new EnterPortalClient({ baseUrl: 'https://enter.ne1.dev', fetch });

        await assert.rejects(() => client.models('enter_session=abc123'), (err: unknown) => {
            assert.ok(err instanceof EnterPortalError);
            assert.strictEqual(err.code, 'parse');
            return true;
        });
    });

    test('a network failure names the portal instead of "fetch failed"', async () => {
        const fetch: PortalFetch = async () => {
            throw new Error('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND enter.ne1.dev') });
        };
        const client = new EnterPortalClient({ baseUrl: 'https://enter.ne1.dev', fetch });

        await assert.rejects(() => client.models('enter_session=abc123'), (err: unknown) => {
            assert.ok(err instanceof EnterPortalError);
            assert.strictEqual(err.code, 'network');
            assert.ok(err.message.includes('ENOTFOUND'), err.message);
            return true;
        });
    });

    test('a blackholed request aborts on the timeout budget', async () => {
        const fetch: PortalFetch = (_url, init) =>
            new Promise((_resolve, reject) => {
                init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
            });
        const client = new EnterPortalClient({ baseUrl: 'https://enter.ne1.dev', fetch, timeoutMs: 10 });

        await assert.rejects(() => client.models('enter_session=abc123'), (err: unknown) => {
            assert.ok(err instanceof EnterPortalError);
            assert.strictEqual(err.code, 'timeout');
            return true;
        });
    });

    test('regenerate() returns the rotated key', async () => {
        const { fetch, calls } = fakeFetch(() => json({ key: 'sk-2', expiresAt: '2027-08-01T00:00:00.000Z' }));
        const client = new EnterPortalClient({ baseUrl: 'https://enter.ne1.dev', fetch });

        const rotated = await client.regenerate('enter_session=abc123');

        assert.strictEqual(rotated.key, 'sk-2');
        assert.strictEqual(calls[0].init?.method, 'POST');
    });

    test('signOut() swallows a dead session instead of blocking the UI', async () => {
        const { fetch } = fakeFetch(() => json({ error: 'no session' }, { status: 401 }));
        const client = new EnterPortalClient({ baseUrl: 'https://enter.ne1.dev', fetch });
        await client.signOut('enter_session=stale');
    });
});
