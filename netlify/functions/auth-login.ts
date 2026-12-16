import {
    TRANSACTION_COOKIE,
    RESULT_COOKIE,
    TRANSACTION_TTL_SECONDS,
    assertSupportedNodeRuntime,
    baseHeaders,
    clearCookie,
    discoverHivebrite,
    encryptCookie,
    htmlResponse,
    logSafeAuthDiagnostic,
    loadOpenIdClient,
    makeAuthorizationState,
    readHivebriteSettings,
    setCookie,
    AuthDiagnosticError,
    type HivebriteSettings,
    type AuthTransaction,
    type AuthDiagnosticCode,
    type OpenIdClient,
    type NetlifyEvent,
    type NetlifyResponse,
} from '../lib/auth.js';

function unavailableResponse(
    error: unknown,
    fallbackCode: AuthDiagnosticCode,
): NetlifyResponse {
    logSafeAuthDiagnostic(error, fallbackCode);
    return {
        ...htmlResponse(
            503,
            '<!doctype html><html lang="en"><meta charset="utf-8"><title>Authentication test unavailable</title><p>The authentication test is not currently available. Please try again later.</p><p><a href="/">Return to the Resource Hub</a></p></html>',
        ),
        multiValueHeaders: {
            'Set-Cookie': [clearCookie(TRANSACTION_COOKIE), clearCookie(RESULT_COOKIE)],
        },
    };
}

export async function handler(event: NetlifyEvent): Promise<NetlifyResponse> {
    if (event.httpMethod !== 'GET') {
        return {
            statusCode: 405,
            headers: { ...baseHeaders(), Allow: 'GET' },
            body: 'Method not allowed.',
        };
    }

    try {
        assertSupportedNodeRuntime();
    } catch (error) {
        return unavailableResponse(error, 'runtime_compatibility');
    }

    let settings: HivebriteSettings;
    try {
        settings = readHivebriteSettings();
    } catch (error) {
        return unavailableResponse(error, 'unexpected_auth_login_failure');
    }

    let oidc: OpenIdClient;
    try {
        oidc = await loadOpenIdClient();
    } catch (error) {
        return unavailableResponse(error, 'unexpected_auth_login_failure');
    }

    let config: Awaited<ReturnType<typeof discoverHivebrite>>;
    try {
        config = await discoverHivebrite(settings.clientId, settings.clientSecret, oidc);
    } catch (error) {
        return unavailableResponse(error, 'oidc_discovery_failure');
    }

    let transaction: AuthTransaction;
    let codeChallenge: string;
    try {
        const state = makeAuthorizationState();
        const nonce = oidc.randomNonce();
        const codeVerifier = oidc.randomPKCECodeVerifier();
        codeChallenge = await oidc.calculatePKCECodeChallenge(codeVerifier);
        transaction = { state, nonce, codeVerifier };
    } catch {
        return unavailableResponse(
            new AuthDiagnosticError('pkce_generation_failure'),
            'pkce_generation_failure',
        );
    }

    let authorizationUrl: string;
    try {
        authorizationUrl = oidc.buildAuthorizationUrl(config, {
            redirect_uri: settings.callbackUri,
            scope: 'openid',
            state: transaction.state,
            nonce: transaction.nonce,
            code_challenge: codeChallenge,
            code_challenge_method: 'S256',
            // SameSite=Lax cookies accompany a top-level GET callback, not form_post.
            response_mode: 'query',
            audience: 'partner',
        }).toString();
    } catch {
        return unavailableResponse(
            new AuthDiagnosticError('authorization_url_construction_failure'),
            'authorization_url_construction_failure',
        );
    }

    let transactionCookie: string;
    try {
        transactionCookie = encryptCookie(
            TRANSACTION_COOKIE,
            transaction,
            settings.transactionKey,
            Date.now() + TRANSACTION_TTL_SECONDS * 1000,
        );
    } catch {
        return unavailableResponse(
            new AuthDiagnosticError('cookie_encryption_failure'),
            'cookie_encryption_failure',
        );
    }

    return {
        statusCode: 302,
        headers: {
            ...baseHeaders(),
            'Cache-Control': 'no-store, private, max-age=0',
            Location: authorizationUrl,
        },
        multiValueHeaders: {
            'Set-Cookie': [
                setCookie(TRANSACTION_COOKIE, transactionCookie, TRANSACTION_TTL_SECONDS),
                clearCookie(RESULT_COOKIE),
            ],
        },
        body: '',
    };
}
