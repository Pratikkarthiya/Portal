import { jsonResponse } from '../../../../utils.js';
import {
  verifyObserverKey,
  isDebitAlert,
  extractUtr,
  extractReceivedAmount,
  extractSender,
  reconcileBankEvent
} from '../../../../payment-verifier.js';

export async function onRequestPost({ request, env }) {
  try {
    const authorized = await verifyObserverKey(request, env);
    if (!authorized) {
      return jsonResponse({ error: 'Unauthorized observer key' }, 401);
    }

    const body = await request.json().catch(() => ({}));
    const rawText = body.rawNotification
      ? `${body.rawNotification.title || ''}\n${body.rawNotification.text || ''}`.trim()
      : `${body.title || ''}\n${body.text || ''}`.trim();

    if (isDebitAlert(rawText)) {
      return jsonResponse({ success: true, matched: false, skipped: true, reason: 'Ignored debit/outgoing notification' });
    }

    let finalUtr = body.bankReferenceNumber ? String(body.bankReferenceNumber).trim() : '';
    if (!/^\d{12}$/.test(finalUtr) && rawText) {
      finalUtr = extractUtr(rawText) || '';
    }
    if (!finalUtr) {
      return jsonResponse({ success: true, matched: false, skipped: true, reason: 'No 12-digit UTR found' });
    }

    let amount = Number(body.amount) || (body.amountPaise ? Number(body.amountPaise) / 100 : 0);
    if (!Number.isFinite(amount) || amount <= 0) {
      amount = extractReceivedAmount(rawText);
    }
    if (!Number.isFinite(amount) || amount <= 0) {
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

    return jsonResponse(result);
  } catch (err) {
    return jsonResponse({ error: 'Event processing failed: ' + err.message }, 500);
  }
}
