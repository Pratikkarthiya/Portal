import { jsonResponse } from '../../../utils.js';
import {
  verifyObserverKey,
  isDebitAlert,
  extractUtr,
  extractReceivedAmount,
  extractSender,
  reconcileBankEvent
} from '../../../payment-verifier.js';

export async function onRequestPost({ request, env }) {
  try {
    const authorized = await verifyObserverKey(request, env);
    if (!authorized) {
      return jsonResponse({ error: 'Unauthorized observer key' }, 401);
    }

    const body = await request.json().catch(() => ({}));
    const smsBody = String(body.body || body.text || '').trim();
    const smsFrom = String(body.from || body.sender || '').trim();

    if (!smsBody) {
      return jsonResponse({ error: 'Missing SMS body' }, 400);
    }

    if (isDebitAlert(smsBody)) {
      return jsonResponse({ success: true, matched: false, skipped: true, reason: 'Ignored debit/outgoing SMS' });
    }

    const utr = extractUtr(smsBody);
    if (!utr) {
      return jsonResponse({ success: true, matched: false, skipped: true, reason: 'No 12-digit UTR found' });
    }

    const amount = extractReceivedAmount(smsBody);
    if (!amount) {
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

    return jsonResponse(result);
  } catch (err) {
    return jsonResponse({ error: 'SMS processing failed: ' + err.message }, 500);
  }
}
