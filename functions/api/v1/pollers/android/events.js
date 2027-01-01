import { jsonResponse } from '../../../../utils.js';
import {
  verifyObserverKey,
  recordObserverDebug,
  getSafeHeaderNames,
  isDebitAlert,
  extractUtr,
  extractReceivedAmount,
  extractSender,
  reconcileBankEvent
} from '../../../../payment-verifier.js';

export async function onRequestPost({ request, env }) {
  const hdrs = getSafeHeaderNames(request);
  try {
    const rawBody = await request.text().catch(() => '');
    let body = {};
    try {
      body = rawBody ? JSON.parse(rawBody) : {};
    } catch (e) {
      body = {};
    }

    const authorized = await verifyObserverKey(request, env, body, rawBody);
    if (!authorized) {
      await recordObserverDebug(env, 'android', { status: 401, reason: 'Unauthorized observer key', headers: hdrs });
      return jsonResponse({ error: 'Unauthorized observer key' }, 401);
    }

    const rawText = body.rawNotification
      ? `${body.rawNotification.title || ''}\n${body.rawNotification.text || ''}`.trim()
      : `${body.title || ''}\n${body.text || body.body || body.message || ''}`.trim();

    if (isDebitAlert(rawText)) {
      await recordObserverDebug(env, 'android', { status: 200, reason: 'Ignored debit/outgoing notification', headers: hdrs });
      return jsonResponse({ success: true, matched: false, skipped: true, reason: 'Ignored debit/outgoing notification' });
    }

    let finalUtr = body.bankReferenceNumber ? String(body.bankReferenceNumber).trim() : '';
    if (!/^\d{12}$/.test(finalUtr) && rawText) {
      finalUtr = extractUtr(rawText) || '';
    }
    if (!finalUtr) {
      await recordObserverDebug(env, 'android', { status: 200, reason: 'No 12-digit UTR found', headers: hdrs });
      return jsonResponse({ success: true, matched: false, skipped: true, reason: 'No 12-digit UTR found' });
    }

    let amount = Number(body.amount) || (body.amountPaise ? Number(body.amountPaise) / 100 : 0);
    if (!Number.isFinite(amount) || amount <= 0) {
      amount = extractReceivedAmount(rawText);
    }
    if (!Number.isFinite(amount) || amount <= 0) {
      await recordObserverDebug(env, 'android', { status: 200, reason: 'No valid amount found', headers: hdrs });
      return jsonResponse({ success: true, matched: false, skipped: true, reason: 'No valid amount found', utr: finalUtr });
    }

    const senderVpa = body.senderVpa || body.sender || extractSender(rawText);
    const result = await reconcileBankEvent(env, {
      utr: finalUtr,
      amount,
      senderVpa,
      rawText: body.rawNotification ? JSON.stringify(body.rawNotification) : rawText,
      source: 'android'
    });

    await recordObserverDebug(env, 'android', {
      status: 200,
      reason: result.matched ? `Matched ${result.type || 'payment'} ₹${amount}` : (result.reason || `Stored ₹${amount}`),
      headers: hdrs
    });

    return jsonResponse(result);
  } catch (err) {
    await recordObserverDebug(env, 'android', { status: 500, reason: err.message, headers: hdrs });
    return jsonResponse({ error: 'Event processing failed: ' + err.message }, 500);
  }
}
