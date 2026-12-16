import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from 'node:crypto';
import { ClientSecretBasic, discovery } from 'openid-client';

export const HIVEBRITE_ISSUER = 'https://auth.us.hivebrite.com';
export const HIVEBRITE_API_ORIGIN = 'https://api.us.hivebrite.com';
export const HIVEBRITE_CALLBACK =
    'https://hivebrite-integration--taupe-gecko-e1d201.netlify.app/.netlify/functions/auth-callback';

export const TRANSACTION_COOKIE = '__Host-hivebrite-auth-txn';
export const RESULT_COOKIE = '__Host-hivebrite-auth-result';
export const TRANSACTION_TTL_SECONDS = 10 * 60;
export const RESULT_TTL_SECONDS = 60;

export interface NetlifyEvent {
    httpMethod: string;
    rawUrl: string;
    headers: Record<string, string | undefined>;
    body: string | null;
    isBase64Encoded?: boolean;
}

export interface NetlifyResponse {
    statusCode: number;
    headers: Record<string, string>;
    multiValueHeaders?: Record<string, string[]>;
    body: string;
}

export interface HivebriteSettings {
    clientId: string;
    clientSecret: string;
    callbackUri: string;
    transactionKey: Buffer;
}

export interface AuthTransaction {
    state: string;
    nonce: string;
    codeVerifier: string;
}

export type AuthResult =
    | { status: 'success'; memberName: string }
    | {
          status: 'error';
          reason: 'denied' | 'invalid' | 'provider' | 'profile' | 'cleanup';
      };

const BASE_HEADERS: Record<string, string> = {
    'Cache-Control': 'no-store, private, max-age=0',
    'Content-Security-Policy': "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    'Pragma': 'no-cache',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
};

function requiredEnvironmentValue(name: string): string {
    const value = process.env[name]?.trim();
    if (!value) throw new Error('Authentication configuration is incomplete.');
    return value;
}

function requireOrigin(value: string, expectedOrigin: string): void {
    let url: URL;
    try {
        url = new URL(value);
    } catch {
        throw new Error('Authentication configuration is invalid.');
    }

    if (
        url.protocol !== 'https:' ||
        url.origin !== expectedOrigin ||
        url.pathname !== '/' ||
        url.search ||
        url.hash ||
        url.username ||
        url.password
    ) {
        throw new Error('Authentication configuration is invalid.');
    }
}

export function readTransactionKey(): Buffer {
    const encodedKey = requiredEnvironmentValue('HIVEBRITE_TRANSACTION_KEY');
    const key = Buffer.from(encodedKey, 'base64');
    if (key.length !== 32 || key.toString('base64') !== encodedKey) {
        throw new Error('Authentication configuration is invalid.');
    }
    return key;
}

export function readHivebriteSettings(): HivebriteSettings {
    requireOrigin(requiredEnvironmentValue('HIVEBRITE_AUTH_BASE_URL'), HIVEBRITE_ISSUER);
    requireOrigin(requiredEnvironmentValue('HIVEBRITE_API_BASE_URL'), HIVEBRITE_API_ORIGIN);

    const callbackUri = requiredEnvironmentValue('HIVEBRITE_REDIRECT_URI');
    if (callbackUri !== HIVEBRITE_CALLBACK) {
        throw new Error('Authentication configuration is invalid.');
    }

    return {
        clientId: requiredEnvironmentValue('HIVEBRITE_CLIENT_ID'),
        clientSecret: requiredEnvironmentValue('HIVEBRITE_CLIENT_SECRET'),
        callbackUri,
        transactionKey: readTransactionKey(),
    };
}

export async function discoverHivebrite(clientId: string, clientSecret: string) {
    const config = await discovery(
        new URL(HIVEBRITE_ISSUER),
        clientId,
        { client_secret: clientSecret },
        ClientSecretBasic(clientSecret),
    );
    const metadata = config.serverMetadata();

    if (
        metadata.issuer !== HIVEBRITE_ISSUER ||
        !metadata.code_challenge_methods_supported?.includes('S256') ||
        !metadata.response_modes_supported?.includes('query') ||
        !metadata.scopes_supported?.includes('openid') ||
        !metadata.token_endpoint_auth_methods_supported?.includes('client_secret_basic') ||
        metadata.revocation_endpoint !== `${HIVEBRITE_ISSUER}/oauth2/revoke`
    ) {
        throw new Error('Hivebrite authentication metadata does not support the required protections.');
    }

    return config;
}

export function encryptCookie(
    name: string,
    payload: unknown,
    key: Buffer,
    expiresAt: number,
): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(name));
    const plaintext = Buffer.from(JSON.stringify({ expiresAt, payload }), 'utf8');
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);

    return [
        'v1',
        iv.toString('base64url'),
        encrypted.toString('base64url'),
        cipher.getAuthTag().toString('base64url'),
    ].join('.');
}

export function decryptCookie<T>(
    name: string,
    value: string,
    key: Buffer,
    now = Date.now(),
): T {
    const [version, encodedIv, encodedPayload, encodedTag, extra] = value.split('.');
    if (version !== 'v1' || !encodedIv || !encodedPayload || !encodedTag || extra !== undefined) {
        throw new Error('Invalid temporary authentication data.');
    }

    const iv = Buffer.from(encodedIv, 'base64url');
    const ciphertext = Buffer.from(encodedPayload, 'base64url');
    const tag = Buffer.from(encodedTag, 'base64url');
    if (iv.length !== 12 || tag.length !== 16) {
        throw new Error('Invalid temporary authentication data.');
    }

    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(Buffer.from(name));
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    const decoded: unknown = JSON.parse(plaintext.toString('utf8'));

    if (
        typeof decoded !== 'object' ||
        decoded === null ||
        !('expiresAt' in decoded) ||
        typeof decoded.expiresAt !== 'number' ||
        decoded.expiresAt <= now ||
        !('payload' in decoded)
    ) {
        throw new Error('Expired or invalid temporary authentication data.');
    }

    return decoded.payload as T;
}

export function secureStringEqual(left: string, right: string): boolean {
    const leftBytes = Buffer.from(left, 'utf8');
    const rightBytes = Buffer.from(right, 'utf8');
    return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes);
}

export function matchesAuthorizationState(
    parameters: URLSearchParams,
    expectedState: string,
): boolean {
    const states = parameters.getAll('state');
    return states.length === 1 && secureStringEqual(states[0], expectedState);
}

export type ParsedAuthorizationResponse =
    | { kind: 'code'; code: string }
    | { kind: 'denied' }
    | { kind: 'invalid' };

export function parseAuthorizationResponse(
    parameters: URLSearchParams,
    expectedState: string,
): ParsedAuthorizationResponse {
    if (!matchesAuthorizationState(parameters, expectedState)) return { kind: 'invalid' };

    const codes = parameters.getAll('code');
    const errors = parameters.getAll('error');
    if (errors.length > 0) {
        return errors.length === 1 && Boolean(errors[0]) && codes.length === 0
            ? { kind: 'denied' }
            : { kind: 'invalid' };
    }

    if (parameters.has('error_description') || codes.length !== 1 || !codes[0]) {
        return { kind: 'invalid' };
    }

    return { kind: 'code', code: codes[0] };
}

export function extractMemberName(profile: unknown): string {
    if (
        typeof profile !== 'object' ||
        profile === null ||
        !('name' in profile) ||
        typeof profile.name !== 'string' ||
        !profile.name.trim()
    ) {
        throw new Error('Member profile response was invalid.');
    }

    return profile.name.trim();
}

export function getCookie(event: NetlifyEvent, name: string): string | undefined {
    const cookieHeader = Object.entries(event.headers).find(
        ([header]) => header.toLowerCase() === 'cookie',
    )?.[1];
    if (!cookieHeader) return undefined;

    const matches = cookieHeader
        .split(';')
        .map((part) => part.trim())
        .filter((part) => part.startsWith(`${name}=`));

    if (matches.length > 1) throw new Error('Invalid temporary authentication cookie.');
    return matches[0]?.slice(name.length + 1);
}

export function setCookie(name: string, value: string, maxAge: number): string {
    return `${name}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}

export function clearCookie(name: string): string {
    return `${name}=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Secure; SameSite=Lax`;
}

export function htmlResponse(statusCode: number, body: string): NetlifyResponse {
    return {
        statusCode,
        headers: {
            ...BASE_HEADERS,
            'Content-Type': 'text/html; charset=utf-8',
        },
        body,
    };
}

export function redirectResponse(
    location: string,
    cookies: string[],
    statusCode = 303,
): NetlifyResponse {
    return {
        statusCode,
        headers: {
            ...BASE_HEADERS,
            Location: location,
        },
        multiValueHeaders: {
            'Set-Cookie': cookies,
        },
        body: '',
    };
}

export function escapeHtml(value: string): string {
    return value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

export function renderAuthResult(result: AuthResult): string {
    const content =
        result.status === 'success'
            ? `<h1>Authentication test succeeded</h1><p>The Hivebrite Partner User API returned the profile for <strong>${escapeHtml(result.memberName)}</strong>.</p>`
            : `<h1>Authentication test not completed</h1><p>${authErrorMessage(result.reason)}</p>`;

    return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Results Network authentication test</title></head>
<body>
<main>
${content}
<p>This is a one-time authentication test. It does not create a persistent Resource Hub session.</p>
<p><a href="/">Return to the Resource Hub</a></p>
</main>
</body>
</html>`;
}

function authErrorMessage(reason: Extract<AuthResult, { status: 'error' }>['reason']): string {
    switch (reason) {
        case 'denied':
            return 'Authorization was declined or cancelled. No member profile was retrieved.';
        case 'invalid':
            return 'The authorization response could not be verified. Please start the test again.';
        case 'profile':
            return 'The authenticated member profile could not be retrieved.';
        case 'cleanup':
            return 'The profile check completed, but revocation of the temporary token could not be confirmed.';
        case 'provider':
            return 'The authentication test could not be completed. Please try again.';
    }
}

export function makeAuthorizationState(): string {
    return randomBytes(32).toString('base64url');
}

export function isAuthTransaction(value: unknown): value is AuthTransaction {
    if (typeof value !== 'object' || value === null) return false;
    const candidate = value as Record<string, unknown>;
    return (
        typeof candidate.state === 'string' &&
        typeof candidate.nonce === 'string' &&
        typeof candidate.codeVerifier === 'string'
    );
}

export function isAuthResult(value: unknown): value is AuthResult {
    if (typeof value !== 'object' || value === null) return false;
    const candidate = value as Record<string, unknown>;

    if (candidate.status === 'success') {
        return typeof candidate.memberName === 'string';
    }

    return (
        candidate.status === 'error' &&
        ['denied', 'invalid', 'provider', 'profile', 'cleanup'].includes(String(candidate.reason))
    );
}

export function baseHeaders(): Record<string, string> {
    return { ...BASE_HEADERS };
}
