import { authorizationCodeGrant } from 'openid-client';
import {
    HIVEBRITE_API_ORIGIN,
    HIVEBRITE_CALLBACK,
    HIVEBRITE_ISSUER,
    RESULT_COOKIE,
    RESULT_TTL_SECONDS,
    TRANSACTION_COOKIE,
    clearCookie,
    decryptCookie,
    discoverHivebrite,
    encryptCookie,
    extractMemberName,
    getCookie,
    htmlResponse,
    isAuthResult,
    isAuthTransaction,
    parseAuthorizationResponse,
    readHivebriteSettings,
    readTransactionKey,
    redirectResponse,
    renderAuthResult,
    setCookie,
    type AuthResult,
    type AuthTransaction,
    type NetlifyEvent,
    type NetlifyResponse,
} from '../lib/auth.js';

function cleanRedirect(result: AuthResult, key: Buffer): NetlifyResponse {
    const cookie = encryptCookie(
        RESULT_COOKIE,
        result,
        key,
        Date.now() + RESULT_TTL_SECONDS * 1000,
    );
    return redirectResponse(HIVEBRITE_CALLBACK, [
        clearCookie(TRANSACTION_COOKIE),
        setCookie(RESULT_COOKIE, cookie, RESULT_TTL_SECONDS),
    ]);
}

function fallbackRedirect(): NetlifyResponse {
    return redirectResponse('/', [clearCookie(TRANSACTION_COOKIE), clearCookie(RESULT_COOKIE)]);
}

function formEncoded(value: string): string {
    return encodeURIComponent(value)
        .replace(/[!'()*]/g, (character) =>
            `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
        )
        .replace(/%20/g, '+');
}

function basicAuthorization(clientId: string, clientSecret: string): string {
    const credentials = `${formEncoded(clientId)}:${formEncoded(clientSecret)}`;
    return `Basic ${Buffer.from(credentials, 'utf8').toString('base64')}`;
}

async function revokeTemporaryToken(
    config: Awaited<ReturnType<typeof discoverHivebrite>>,
    settings: ReturnType<typeof readHivebriteSettings>,
    token: string,
): Promise<void> {
    const endpoint = config.serverMetadata().revocation_endpoint;
    if (!endpoint || new URL(endpoint).origin !== HIVEBRITE_ISSUER) {
        throw new Error('Token revocation is unavailable.');
    }

    const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
            Authorization: basicAuthorization(settings.clientId, settings.clientSecret),
            'Content-Type': 'application/x-www-form-urlencoded',
            Accept: 'application/json',
        },
        body: new URLSearchParams({ token }),
        signal: AbortSignal.timeout(8000),
    });

    if (!response.ok) throw new Error('Token revocation failed.');
}

async function retrieveMemberName(accessToken: string): Promise<string> {
    const response = await fetch(new URL('/user/v1/me', HIVEBRITE_API_ORIGIN), {
        headers: {
            Authorization: `Bearer ${accessToken}`,
            Accept: 'application/json',
        },
        signal: AbortSignal.timeout(8000),
    });

    if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) {
        throw new Error('Member profile retrieval failed.');
    }

    const profile: unknown = await response.json();
    return extractMemberName(profile);
}

function validResult(value: unknown): AuthResult | undefined {
    return isAuthResult(value) ? value : undefined;
}

export async function handler(event: NetlifyEvent): Promise<NetlifyResponse> {
    let key: Buffer;
    try {
        key = readTransactionKey();
    } catch {
        return fallbackRedirect();
    }

    if (event.httpMethod !== 'GET') {
        return cleanRedirect({ status: 'error', reason: 'invalid' }, key);
    }

    let callbackUrl: URL;
    try {
        callbackUrl = new URL(event.rawUrl);
        const expected = new URL(HIVEBRITE_CALLBACK);
        if (callbackUrl.origin !== expected.origin || callbackUrl.pathname !== expected.pathname) {
            return cleanRedirect({ status: 'error', reason: 'invalid' }, key);
        }
    } catch {
        return cleanRedirect({ status: 'error', reason: 'invalid' }, key);
    }

    if (!callbackUrl.search) {
        try {
            const resultValue = getCookie(event, RESULT_COOKIE);
            if (resultValue) {
                const result = validResult(
                    decryptCookie<unknown>(RESULT_COOKIE, resultValue, key),
                );
                if (result) {
                    return {
                        ...htmlResponse(200, renderAuthResult(result)),
                        multiValueHeaders: {
                            'Set-Cookie': [
                                clearCookie(RESULT_COOKIE),
                                clearCookie(TRANSACTION_COOKIE),
                            ],
                        },
                    };
                }
            }
        } catch {
            return {
                ...htmlResponse(
                    400,
                    renderAuthResult({ status: 'error', reason: 'invalid' }),
                ),
                multiValueHeaders: {
                    'Set-Cookie': [clearCookie(RESULT_COOKIE), clearCookie(TRANSACTION_COOKIE)],
                },
            };
        }

        return {
            ...htmlResponse(400, renderAuthResult({ status: 'error', reason: 'invalid' })),
            multiValueHeaders: {
                'Set-Cookie': [clearCookie(RESULT_COOKIE), clearCookie(TRANSACTION_COOKIE)],
            },
        };
    }

    let transaction: AuthTransaction;
    try {
        const transactionValue = getCookie(event, TRANSACTION_COOKIE);
        if (!transactionValue) throw new Error('Missing authorization transaction.');
        const decoded = decryptCookie<unknown>(TRANSACTION_COOKIE, transactionValue, key);
        if (!isAuthTransaction(decoded)) throw new Error('Invalid authorization transaction.');
        transaction = decoded;
    } catch {
        return cleanRedirect({ status: 'error', reason: 'invalid' }, key);
    }

    const authorizationResponse = parseAuthorizationResponse(
        callbackUrl.searchParams,
        transaction.state,
    );
    if (authorizationResponse.kind === 'invalid') {
        return cleanRedirect({ status: 'error', reason: 'invalid' }, key);
    }
    if (authorizationResponse.kind === 'denied') {
        return cleanRedirect({ status: 'error', reason: 'denied' }, key);
    }

    let settings: ReturnType<typeof readHivebriteSettings>;
    try {
        settings = readHivebriteSettings();
    } catch {
        return cleanRedirect({ status: 'error', reason: 'provider' }, key);
    }

    let config: Awaited<ReturnType<typeof discoverHivebrite>> | undefined;
    let tokens:
        | Awaited<ReturnType<typeof authorizationCodeGrant>>
        | undefined;
    let result: AuthResult = { status: 'error', reason: 'provider' };

    try {
        config = await discoverHivebrite(settings.clientId, settings.clientSecret);
        tokens = await authorizationCodeGrant(
            config,
            callbackUrl,
            {
                expectedState: transaction.state,
                expectedNonce: transaction.nonce,
                pkceCodeVerifier: transaction.codeVerifier,
            },
            { audience: 'partner' },
        );

        if (
            typeof tokens.access_token !== 'string' ||
            !tokens.access_token ||
            tokens.token_type?.toLowerCase() !== 'bearer' ||
            (tokens.expires_in !== undefined &&
                (!Number.isFinite(tokens.expires_in) || tokens.expires_in <= 0))
        ) {
            throw new Error('Token response was invalid.');
        }

        try {
            const memberName = await retrieveMemberName(tokens.access_token);
            result = { status: 'success', memberName };
        } catch {
            result = { status: 'error', reason: 'profile' };
        }
    } catch {
        result = { status: 'error', reason: 'provider' };
    }

    const tokenToRevoke =
        typeof tokens?.refresh_token === 'string' && tokens.refresh_token
            ? tokens.refresh_token
            : typeof tokens?.access_token === 'string'
              ? tokens.access_token
              : undefined;

    if (config && tokenToRevoke) {
        try {
            await revokeTemporaryToken(config, settings, tokenToRevoke);
        } catch {
            result = { status: 'error', reason: 'cleanup' };
        }
    }

    return cleanRedirect(result, settings.transactionKey);
}
