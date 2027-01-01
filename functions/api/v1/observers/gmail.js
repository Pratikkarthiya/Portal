import { jsonResponse } from '../../../utils.js';
import {
  verifyObserverKey,
  recordObserverDebug,
  getSafeHeaderNames,
  isDebitAlert,
  extractUtr,
  extractReceivedAmount,
  extractSender,
  reconcileBankEvent
} from '../../../payment-verifier.js';

export async function onRequestPost({ request, env }) {
  const hdrs = getSafeHeaderNames(request);
  try {
    const rawBody = await request.text().catch(() => '');
    let body = {};
    try { body = rawBody ? JSON.parse(rawBody) : {}; } catch (e) {}

    const authorized = await verifyObserverKey(request, env, body, rawBody);
    if (!authorized) {
      await recordObserverDebug(env, 'gmail', { status: 401, reason: 'Unauthorized observer key', headers: hdrs });
      return jsonResponse({ error: 'Unauthorized observer key' }, 401);
    }

    const emailSubject = String(body.subject || '');
    const emailBody = String(body.body || body.text || '');
    const emailFrom = String(body.from || '').trim();
    const combined = `${emailSubject}\n${emailBody}`.trim();

    if (!combined) {
      await recordObserverDebug(env, 'gmail', { status: 400, reason: 'Missing email body', headers: hdrs });
      return jsonResponse({ error: 'Missing email body' }, 400);
    }

    if (isDebitAlert(combined)) {
      await recordObserverDebug(env, 'gmail', { status: 200, reason: 'Ignored debit/outgoing alert', headers: hdrs });
      return jsonResponse({ success: true, matched: false, skipped: true, reason: 'Ignored debit/outgoing alert' });
    }

    const utr = extractUtr(combined);
    if (!utr) {
      await recordObserverDebug(env, 'gmail', { status: 200, reason: 'No 12-digit UTR found', headers: hdrs });
      return jsonResponse({ success: true, matched: false, skipped: true, reason: 'No 12-digit UTR found' });
    }

    const amount = extractReceivedAmount(combined);
    if (!amount) {
      await recordObserverDebug(env, 'gmail', { status: 200, reason: 'No valid amount found', headers: hdrs });
      return jsonResponse({ success: true, matched: false, skipped: true, reason: 'No valid amount found', utr });
    }

    const senderVpa = extractSender(combined, emailFrom);
    const result = await reconcileBankEvent(env, {
      utr,
      amount,
      senderVpa,
      rawText: combined,
      source: 'gmail'
    });

    await recordObserverDebug(env, 'gmail', {
      status: 200,
      reason: result.matched ? `Matched ${result.type || 'payment'} ₹${amount}` : (result.reason || `Stored ₹${amount}`),
      headers: hdrs
    });

    return jsonResponse(result);
  } catch (err) {
    await recordObserverDebug(env, 'gmail', { status: 500, reason: err.message, headers: hdrs });
    return jsonResponse({ error: 'Gmail observer failed: ' + err.message }, 500);
  }
}
