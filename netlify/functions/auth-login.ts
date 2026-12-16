import {
    buildAuthorizationUrl,
    calculatePKCECodeChallenge,
    randomNonce,
    randomPKCECodeVerifier,
} from 'openid-client';
import {
    TRANSACTION_COOKIE,
    RESULT_COOKIE,
    TRANSACTION_TTL_SECONDS,
    baseHeaders,
    clearCookie,
    discoverHivebrite,
    encryptCookie,
    htmlResponse,
    makeAuthorizationState,
    readHivebriteSettings,
    setCookie,
    type AuthTransaction,
    type NetlifyEvent,
    type NetlifyResponse,
} from '../lib/auth.js';

export async function handler(event: NetlifyEvent): Promise<NetlifyResponse> {
    if (event.httpMethod !== 'GET') {
        return {
            statusCode: 405,
            headers: { ...baseHeaders(), Allow: 'GET' },
            body: 'Method not allowed.',
        };
    }

    try {
        const settings = readHivebriteSettings();
        const config = await discoverHivebrite(settings.clientId, settings.clientSecret);
        const state = makeAuthorizationState();
        const nonce = randomNonce();
        const codeVerifier = randomPKCECodeVerifier();
        const codeChallenge = await calculatePKCECodeChallenge(codeVerifier);

        const authorizationUrl = buildAuthorizationUrl(config, {
            redirect_uri: settings.callbackUri,
            scope: 'openid',
            state,
            nonce,
            code_challenge: codeChallenge,
            code_challenge_method: 'S256',
            // SameSite=Lax cookies accompany a top-level GET callback, not form_post.
            response_mode: 'query',
            audience: 'partner',
        });

        const transaction: AuthTransaction = { state, nonce, codeVerifier };
        const transactionCookie = encryptCookie(
            TRANSACTION_COOKIE,
            transaction,
            settings.transactionKey,
            Date.now() + TRANSACTION_TTL_SECONDS * 1000,
        );

        return {
            statusCode: 302,
            headers: {
                ...baseHeaders(),
                'Cache-Control': 'no-store, private, max-age=0',
                Location: authorizationUrl.toString(),
            },
            multiValueHeaders: {
                'Set-Cookie': [
                    setCookie(TRANSACTION_COOKIE, transactionCookie, TRANSACTION_TTL_SECONDS),
                    clearCookie(RESULT_COOKIE),
                ],
            },
            body: '',
        };
    } catch {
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
}
