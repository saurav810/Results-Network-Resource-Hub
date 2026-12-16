import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import {
    clearCookie,
    decryptCookie,
    encryptCookie,
    extractMemberName,
    matchesAuthorizationState,
    parseAuthorizationResponse,
    renderAuthResult,
    setCookie,
} from './auth.ts';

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
