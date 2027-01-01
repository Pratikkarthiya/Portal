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

async function parseSmsPayload(request) {
  const ct = String(request.headers.get('content-type') || '').toLowerCase();
  const rawBody = await request.text().catch(() => '');
  let body = {};
  if (ct.includes('application/x-www-form-urlencoded')) {
    const params = new URLSearchParams(rawBody);
    for (const [k, v] of params.entries()) body[k] = v;
  } else {
    try {
      body = rawBody ? JSON.parse(rawBody) : {};
    } catch (e) {
      // Plain text SMS body fallback
      if (rawBody.trim()) body = { body: rawBody.trim() };
    }
  }
  return { body, rawBody };
}

export async function onRequestPost({ request, env }) {
  const hdrs = getSafeHeaderNames(request);
  try {
    const { body, rawBody } = await parseSmsPayload(request);
    const authorized = await verifyObserverKey(request, env, body, rawBody);
    if (!authorized) {
      await recordObserverDebug(env, 'sms', { status: 401, reason: 'Unauthorized observer key', headers: hdrs });
      return jsonResponse({ error: 'Unauthorized observer key' }, 401);
    }

    const smsBody = String(body.body || body.text || body.message || body.msg || body.content || body.sms || '').trim();
    const smsFrom = String(body.from || body.sender || body.address || '').trim();

    if (!smsBody) {
      await recordObserverDebug(env, 'sms', { status: 400, reason: 'Missing SMS body field', headers: hdrs });
      return jsonResponse({ error: 'Missing SMS body' }, 400);
    }

    if (isDebitAlert(smsBody)) {
      await recordObserverDebug(env, 'sms', { status: 200, reason: 'Ignored debit/outgoing SMS', headers: hdrs });
      return jsonResponse({ success: true, matched: false, skipped: true, reason: 'Ignored debit/outgoing SMS' });
    }

    const utr = extractUtr(smsBody);
    if (!utr) {
      await recordObserverDebug(env, 'sms', { status: 200, reason: 'No 12-digit UTR found', headers: hdrs });
      return jsonResponse({ success: true, matched: false, skipped: true, reason: 'No 12-digit UTR found' });
    }

    const amount = extractReceivedAmount(smsBody);
    if (!amount) {
      await recordObserverDebug(env, 'sms', { status: 200, reason: 'No valid amount found', headers: hdrs });
      return jsonResponse({ success: true, matched: false, skipped: true, reason: 'No valid amount found', utr });
    }

    const senderVpa = extractSender(smsBody, smsFrom);
    const result = await reconcileBankEvent(env, {
      utr,
      amount,
      senderVpa,
      rawText: smsBody,
      source: 'sms'
    });

    await recordObserverDebug(env, 'sms', {
      status: 200,
      reason: result.matched ? `Matched ${result.type || 'payment'} ₹${amount}` : (result.reason || `Stored ₹${amount}`),
      headers: hdrs
    });

    return jsonResponse(result);
  } catch (err) {
    await recordObserverDebug(env, 'sms', { status: 500, reason: err.message, headers: hdrs });
    return jsonResponse({ error: 'SMS processing failed: ' + err.message }, 500);
  }
}
