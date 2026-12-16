import { authorizationCodeGrant } from 'openid-client';
import {
    HIVEBRITE_API_ORIGIN,
    HIVEBRITE_AUTH_RESULT,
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
    isAuthTransaction,
    logSafeAuthCallbackDiagnostic,
    parseAuthorizationResponse,
    readHivebriteSettings,
    readTransactionKey,
    redirectResponse,
    renderAuthResult,
    sanitizeAuthPageUrl,
    setCookie,
    type AuthCallbackDiagnosticCode,
    type AuthResult,
    type AuthTransaction,
    type NetlifyEvent,
    type NetlifyResponse,
} from '../lib/auth.ts';

function terminalResponse(
    statusCode: number,
    reason: Extract<AuthResult, { status: 'error' }>['reason'] = 'invalid',
): NetlifyResponse {
    return {
        ...sanitizeAuthPageUrl(
            htmlResponse(statusCode, renderAuthResult({ status: 'error', reason })),
        ),
        multiValueHeaders: {
            'Set-Cookie': [clearCookie(TRANSACTION_COOKIE), clearCookie(RESULT_COOKIE)],
        },
    };
}

function callbackFailure(
    category: AuthCallbackDiagnosticCode,
    statusCode: number,
    reason: Extract<AuthResult, { status: 'error' }>['reason'] = 'invalid',
): NetlifyResponse {
    logSafeAuthCallbackDiagnostic(category);
    return terminalResponse(statusCode, reason);
}

function redirectToResult(result: AuthResult, key: Buffer): NetlifyResponse {
    try {
        const cookie = encryptCookie(
            RESULT_COOKIE,
            result,
            key,
            Date.now() + RESULT_TTL_SECONDS * 1000,
        );
        return redirectResponse(HIVEBRITE_AUTH_RESULT, [
            clearCookie(TRANSACTION_COOKIE),
            setCookie(RESULT_COOKIE, cookie, RESULT_TTL_SECONDS),
        ]);
    } catch {
        return callbackFailure(
            'result_cookie_encryption_failure',
            500,
            'provider',
        );
    }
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

export async function handler(event: NetlifyEvent): Promise<NetlifyResponse> {
    let key: Buffer;
    try {
        key = readTransactionKey();
    } catch {
        return callbackFailure('callback_configuration_failure', 503, 'provider');
    }

    if (event.httpMethod !== 'GET') {
        return callbackFailure('callback_method_validation_failure', 405);
    }

    let callbackUrl: URL;
    try {
        callbackUrl = new URL(event.rawUrl);
        const expected = new URL(HIVEBRITE_CALLBACK);
        if (callbackUrl.origin !== expected.origin || callbackUrl.pathname !== expected.pathname) {
            return callbackFailure('callback_url_validation_failure', 400);
        }
    } catch {
        return callbackFailure('callback_url_validation_failure', 400);
    }

    let transaction: AuthTransaction;
    try {
        const transactionValue = getCookie(event, TRANSACTION_COOKIE);
        if (!transactionValue) throw new Error('Missing authorization transaction.');
        const decoded = decryptCookie<unknown>(TRANSACTION_COOKIE, transactionValue, key);
        if (!isAuthTransaction(decoded)) throw new Error('Invalid authorization transaction.');
        transaction = decoded;
    } catch {
        logSafeAuthCallbackDiagnostic('transaction_cookie_validation_failure');
        return redirectToResult({ status: 'error', reason: 'invalid' }, key);
    }

    const authorizationResponse = parseAuthorizationResponse(
        callbackUrl.searchParams,
        transaction.state,
    );
    if (authorizationResponse.kind === 'invalid') {
        logSafeAuthCallbackDiagnostic('authorization_state_validation_failure');
        return redirectToResult({ status: 'error', reason: 'invalid' }, key);
    }
    if (authorizationResponse.kind === 'denied') {
        return redirectToResult({ status: 'error', reason: 'denied' }, key);
    }

    let settings: ReturnType<typeof readHivebriteSettings>;
    try {
        settings = readHivebriteSettings();
    } catch {
        logSafeAuthCallbackDiagnostic('callback_configuration_failure');
        return redirectToResult({ status: 'error', reason: 'provider' }, key);
    }

    let config: Awaited<ReturnType<typeof discoverHivebrite>>;
    try {
        config = await discoverHivebrite(settings.clientId, settings.clientSecret);
    } catch {
        logSafeAuthCallbackDiagnostic('oidc_discovery_failure');
        return redirectToResult({ status: 'error', reason: 'provider' }, key);
    }

    let tokens: Awaited<ReturnType<typeof authorizationCodeGrant>>;
    try {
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
    } catch {
        logSafeAuthCallbackDiagnostic('token_exchange_failure');
        return redirectToResult({ status: 'error', reason: 'provider' }, key);
    }

    let result: AuthResult;
    try {
        const memberName = await retrieveMemberName(tokens.access_token);
        result = { status: 'success', memberName };
    } catch {
        logSafeAuthCallbackDiagnostic('member_profile_retrieval_failure');
        result = { status: 'error', reason: 'profile' };
    }

    const tokenToRevoke =
        typeof tokens.refresh_token === 'string' && tokens.refresh_token
            ? tokens.refresh_token
            : tokens.access_token;

    try {
        await revokeTemporaryToken(config, settings, tokenToRevoke);
    } catch {
        logSafeAuthCallbackDiagnostic('token_revocation_failure');
        result = { status: 'error', reason: 'cleanup' };
    }

    return redirectToResult(result, key);
}
