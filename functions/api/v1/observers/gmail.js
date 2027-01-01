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
    const emailSubject = String(body.subject || '');
    const emailBody = String(body.body || body.text || '');
    const emailFrom = String(body.from || '').trim();
    const combined = `${emailSubject}\n${emailBody}`.trim();

    if (!combined) {
      return jsonResponse({ error: 'Missing email body' }, 400);
    }

    if (isDebitAlert(combined)) {
      return jsonResponse({ success: true, matched: false, skipped: true, reason: 'Ignored debit/outgoing alert' });
    }

    const utr = extractUtr(combined);
    if (!utr) {
      return jsonResponse({ success: true, matched: false, skipped: true, reason: 'No 12-digit UTR found' });
    }

    const amount = extractReceivedAmount(combined);
    if (!amount) {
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

    return jsonResponse(result);
  } catch (err) {
    return jsonResponse({ error: 'Gmail observer failed: ' + err.message }, 500);
  }
}
