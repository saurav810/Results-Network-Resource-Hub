import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import {
    HIVEBRITE_AUTH_RESULT,
    HIVEBRITE_CALLBACK,
    RESULT_COOKIE,
    TRANSACTION_COOKIE,
    assertSupportedNodeRuntime,
    AuthDiagnosticError,
    clearCookie,
    decryptCookie,
    encryptCookie,
    extractMemberName,
    logSafeAuthDiagnostic,
    logSafeAuthCallbackDiagnostic,
    matchesAuthorizationState,
    parseAuthorizationResponse,
    renderAuthResult,
    sanitizeAuthPageUrl,
    setCookie,
    htmlResponse,
} from './auth.ts';
import { handler as authCallbackHandler } from '../functions/auth-callback.ts';
import { handler as authResultHandler } from '../functions/auth-result.ts';

const callbackTestKey = Buffer.alloc(32, 7);
process.env.HIVEBRITE_TRANSACTION_KEY = callbackTestKey.toString('base64');

function captureDiagnosticLog(action: () => void): string {
    const originalError = console.error;
    const lines: string[] = [];
    console.error = (...values: unknown[]) => {
        lines.push(values.map(String).join(' '));
    };

    try {
        action();
    } finally {
        console.error = originalError;
    }

    return lines.join('\n');
}

async function captureAsyncDiagnosticLog(action: () => Promise<void>): Promise<string> {
    const originalError = console.error;
    const lines: string[] = [];
    console.error = (...values: unknown[]) => {
        lines.push(values.map(String).join(' '));
    };

    try {
        await action();
    } finally {
        console.error = originalError;
    }

    return lines.join('\n');
}

function callbackEvent(
    search = '?probe=1',
    cookie?: string,
    rawUrl = `${HIVEBRITE_CALLBACK}${search}`,
) {
    return {
        httpMethod: 'GET',
        rawUrl,
        headers: cookie ? { cookie } : {},
        body: null,
    };
}

test('encrypted cookies round-trip without exposing the payload', () => {
    const key = randomBytes(32);
    const payload = { state: 'random-state', codeVerifier: 'temporary-verifier' };
    const cookie = encryptCookie('__Host-test', payload, key, Date.now() + 60_000);

    assert.equal(cookie.includes(payload.codeVerifier), false);
    assert.deepEqual(decryptCookie('__Host-test', cookie, key), payload);
});

test('encrypted cookies reject tampering, cookie-name substitution, and expiry', () => {
    const key = randomBytes(32);
    const cookie = encryptCookie('__Host-test', { state: 'state' }, key, 10_000);
    const tampered = `${cookie.slice(0, -1)}${cookie.endsWith('A') ? 'B' : 'A'}`;

    assert.throws(() => decryptCookie('__Host-test', tampered, key));
    assert.throws(() => decryptCookie('__Host-other', cookie, key));
    assert.throws(() => decryptCookie('__Host-test', cookie, key, 10_000));
});

test('authorization state requires one exact state parameter', () => {
    assert.equal(
        matchesAuthorizationState(new URLSearchParams('state=expected'), 'expected'),
        true,
    );
    assert.equal(
        matchesAuthorizationState(new URLSearchParams('state=wrong'), 'expected'),
        false,
    );
    assert.equal(
        matchesAuthorizationState(
            new URLSearchParams('state=expected&state=expected'),
            'expected',
        ),
        false,
    );
});

test('authorization denials are recognized only after state validation', () => {
    assert.deepEqual(
        parseAuthorizationResponse(
            new URLSearchParams('code=one&state=expected'),
            'expected',
        ),
        { kind: 'code', code: 'one' },
    );
    assert.deepEqual(
        parseAuthorizationResponse(
            new URLSearchParams('error=access_denied&state=expected'),
            'expected',
        ),
        { kind: 'denied' },
    );
    assert.deepEqual(
        parseAuthorizationResponse(
            new URLSearchParams('error=access_denied&state=wrong'),
            'expected',
        ),
        { kind: 'invalid' },
    );
    assert.deepEqual(
        parseAuthorizationResponse(
            new URLSearchParams('code=one&code=two&state=expected'),
            'expected',
        ),
        { kind: 'invalid' },
    );
});

test('only the documented top-level member name is accepted for display', () => {
    assert.equal(extractMemberName({ name: '  Member Name  ', email: 'not displayed' }), 'Member Name');
    assert.throws(() => extractMemberName({ data: { name: 'Nested response' } }));
    assert.match(
        renderAuthResult({ status: 'success', memberName: '<script>alert(1)</script>' }),
        /&lt;script&gt;alert\(1\)&lt;\/script&gt;/,
    );
});

test('temporary cookie attributes enforce host-only secure browser storage', () => {
    const cookie = setCookie('__Host-auth', 'opaque', 600);
    assert.match(cookie, /Path=\//);
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /Secure/);
    assert.match(cookie, /SameSite=Lax/);
    assert.match(clearCookie('__Host-auth'), /Max-Age=0/);
});

test('diagnostics log only allow-listed category and missing variable name', () => {
    const output = captureDiagnosticLog(() => {
        logSafeAuthDiagnostic(
            new AuthDiagnosticError('missing_environment_variable', {
                environmentVariableName: 'HIVEBRITE_CLIENT_SECRET',
            }),
            'unexpected_auth_login_failure',
        );
    });

    assert.deepEqual(JSON.parse(output), {
        event: 'hivebrite_auth_login_failure',
        category: 'missing_environment_variable',
        environmentVariable: 'HIVEBRITE_CLIENT_SECRET',
    });
});

test('diagnostics never log underlying exception messages or stacks', () => {
    const sensitiveSentinel = 'TEST-DO-NOT-LOG-auth-value';
    const output = captureDiagnosticLog(() => {
        logSafeAuthDiagnostic(
            new Error(sensitiveSentinel),
            'oidc_discovery_failure',
        );
    });

    assert.equal(output.includes(sensitiveSentinel), false);
    assert.equal(output.includes('Error:'), false);
    assert.deepEqual(JSON.parse(output), {
        event: 'hivebrite_auth_login_failure',
        category: 'oidc_discovery_failure',
    });
});

test('Node runtime compatibility check requires the OpenID client baseline', () => {
    assert.throws(
        () => assertSupportedNodeRuntime('18.20.0'),
        (error) =>
            error instanceof AuthDiagnosticError &&
            error.diagnosticCode === 'runtime_compatibility',
    );
    assert.doesNotThrow(() => assertSupportedNodeRuntime('20.0.0'));
});

test('callback transaction failures redirect once to a distinct terminal endpoint', async () => {
    let response: Awaited<ReturnType<typeof authCallbackHandler>> | undefined;
    const output = await captureAsyncDiagnosticLog(async () => {
        response = await authCallbackHandler(callbackEvent());
    });

    assert.deepEqual(JSON.parse(output), {
        event: 'hivebrite_auth_callback_failure',
        category: 'transaction_cookie_validation_failure',
    });
    assert.equal(response?.statusCode, 303);
    const location = new URL(response?.headers.Location ?? '');
    assert.equal(location.origin, new URL(HIVEBRITE_AUTH_RESULT).origin);
    assert.equal(location.pathname, new URL(HIVEBRITE_AUTH_RESULT).pathname);
    assert.equal(location.search, '');
    assert.notEqual(location.pathname, new URL(HIVEBRITE_CALLBACK).pathname);
    assert.match(response?.headers['Cache-Control'] ?? '', /no-store/);
});

test('callback URL validation failures return a terminal response without redirecting', async () => {
    let response: Awaited<ReturnType<typeof authCallbackHandler>> | undefined;
    const output = await captureAsyncDiagnosticLog(async () => {
        response = await authCallbackHandler(
            callbackEvent(
                '?probe=1',
                undefined,
                'https://untrusted.example/.netlify/functions/auth-callback?probe=1',
            ),
        );
    });

    assert.deepEqual(JSON.parse(output), {
        event: 'hivebrite_auth_callback_failure',
        category: 'callback_url_validation_failure',
    });
    assert.equal(response?.statusCode, 400);
    assert.equal(response?.headers.Location, undefined);
});

test('callback state failures strip the query by redirecting to the terminal endpoint', async () => {
    const transaction = encryptCookie(
        TRANSACTION_COOKIE,
        { state: 'expected-state', nonce: 'nonce', codeVerifier: 'verifier' },
        callbackTestKey,
        Date.now() + 60_000,
    );
    let response: Awaited<ReturnType<typeof authCallbackHandler>> | undefined;
    const output = await captureAsyncDiagnosticLog(async () => {
        response = await authCallbackHandler(
            callbackEvent(
                '?code=TEST-CODE-DO-NOT-LOG&state=wrong-state',
                `${TRANSACTION_COOKIE}=${transaction}`,
            ),
        );
    });

    assert.deepEqual(JSON.parse(output), {
        event: 'hivebrite_auth_callback_failure',
        category: 'authorization_state_validation_failure',
    });
    assert.equal(response?.statusCode, 303);
    assert.equal(response?.headers.Location, HIVEBRITE_AUTH_RESULT);
    assert.equal(response?.headers.Location.includes('TEST-CODE-DO-NOT-LOG'), false);
});

test('terminal result endpoint always responds without redirecting or exposing query data', async () => {
    const resultCookie = encryptCookie(
        RESULT_COOKIE,
        { status: 'error', reason: 'invalid' },
        callbackTestKey,
        Date.now() + 60_000,
    );
    const response = await authResultHandler({
        httpMethod: 'GET',
        rawUrl: `${HIVEBRITE_AUTH_RESULT}?code=TEST-CODE-DO-NOT-LOG`,
        headers: { cookie: `${RESULT_COOKIE}=${resultCookie}` },
        body: null,
    });

    assert.equal(response.statusCode, 200);
    assert.equal(response.headers.Location, undefined);
    assert.match(response.headers['Cache-Control'], /no-store/);
    assert.equal(response.body.includes('TEST-CODE-DO-NOT-LOG'), false);
    assert.match(response.multiValueHeaders?.['Set-Cookie'][0] ?? '', /Max-Age=0/);
});

test('invalid terminal result cookies return an error without another redirect', async () => {
    let response: Awaited<ReturnType<typeof authResultHandler>> | undefined;
    const output = await captureAsyncDiagnosticLog(async () => {
        response = await authResultHandler({
            httpMethod: 'GET',
            rawUrl: HIVEBRITE_AUTH_RESULT,
            headers: {},
            body: null,
        });
    });

    assert.deepEqual(JSON.parse(output), {
        event: 'hivebrite_auth_callback_failure',
        category: 'result_cookie_validation_failure',
    });
    assert.equal(response?.statusCode, 400);
    assert.equal(response?.headers.Location, undefined);
});

test('terminal pages remove preserved query parameters under a nonce CSP', () => {
    const response = sanitizeAuthPageUrl(
        htmlResponse(200, renderAuthResult({ status: 'error', reason: 'invalid' })),
    );
    const nonce = /script-src 'nonce-([^']+)'/.exec(
        response.headers['Content-Security-Policy'],
    )?.[1];
    const script = /<script nonce="[^"]+">([^<]+)<\/script>/.exec(response.body)?.[1];
    let replacedUrl = '';

    assert.ok(nonce);
    assert.ok(script);
    runInNewContext(script, {
        history: {
            replaceState: (_state: unknown, _title: string, url?: string) => {
                replacedUrl = url ?? '';
            },
        },
        location: {
            pathname: '/.netlify/functions/auth-result',
            search: '?code=TEST-CODE-DO-NOT-LOG&state=TEST-STATE-DO-NOT-LOG',
        },
    });

    assert.equal(replacedUrl, '/.netlify/functions/auth-result');
    assert.match(
        response.headers['Content-Security-Policy'],
        new RegExp(`script-src 'nonce-${nonce}'`),
    );
    assert.equal(response.body.includes('TEST-CODE-DO-NOT-LOG'), false);
    assert.equal(response.body.includes('TEST-STATE-DO-NOT-LOG'), false);
});

test('callback diagnostics contain only allow-listed categories', () => {
    const output = captureDiagnosticLog(() => {
        logSafeAuthCallbackDiagnostic('token_exchange_failure');
    });

    assert.deepEqual(JSON.parse(output), {
        event: 'hivebrite_auth_callback_failure',
        category: 'token_exchange_failure',
    });
});
