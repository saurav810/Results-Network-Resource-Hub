import {
    RESULT_COOKIE,
    TRANSACTION_COOKIE,
    clearCookie,
    decryptCookie,
    getCookie,
    htmlResponse,
    isAuthResult,
    logSafeAuthCallbackDiagnostic,
    readTransactionKey,
    renderAuthResult,
    sanitizeAuthPageUrl,
    type AuthResult,
    type NetlifyEvent,
    type NetlifyResponse,
} from '../lib/auth.ts';

function terminalResponse(
    statusCode: number,
    result: AuthResult = { status: 'error', reason: 'invalid' },
): NetlifyResponse {
    return {
        ...sanitizeAuthPageUrl(htmlResponse(statusCode, renderAuthResult(result))),
        multiValueHeaders: {
            'Set-Cookie': [clearCookie(TRANSACTION_COOKIE), clearCookie(RESULT_COOKIE)],
        },
    };
}

export async function handler(event: NetlifyEvent): Promise<NetlifyResponse> {
    if (event.httpMethod !== 'GET') {
        logSafeAuthCallbackDiagnostic('callback_method_validation_failure');
        return terminalResponse(405);
    }

    let key: Buffer;
    try {
        key = readTransactionKey();
    } catch {
        logSafeAuthCallbackDiagnostic('callback_configuration_failure');
        return terminalResponse(503, { status: 'error', reason: 'provider' });
    }

    try {
        const resultValue = getCookie(event, RESULT_COOKIE);
        if (!resultValue) throw new Error('Missing authentication result.');
        const result = decryptCookie<unknown>(RESULT_COOKIE, resultValue, key);
        if (!isAuthResult(result)) throw new Error('Invalid authentication result.');
        return terminalResponse(200, result);
    } catch {
        logSafeAuthCallbackDiagnostic('result_cookie_validation_failure');
        return terminalResponse(400);
    }
}
