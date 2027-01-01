import { getSession, jsonResponse } from '../../utils.js';
import { ensureBankEventsTable, ensurePaymentIntentsTable, fulfillPaymentIntent, getAllowedObserverSecrets } from '../../payment-verifier.js';

async function triggerInstantGmailSync(env) {
  try {
    let syncUrl = String(env?.GMAIL_SYNC_WEBHOOK_URL || '').trim();
    if (!syncUrl && env?.DB) {
      const row = await env.DB.prepare("SELECT value FROM system_settings WHERE key = 'gmail_sync_url'").first();
      syncUrl = row && row.value ? String(row.value).trim() : '';
    }
    if (!syncUrl) return { ok: false, skipped: true, reason: 'No Gmail Instant URL configured' };
    let parsed;
    try {
      parsed = new URL(syncUrl);
      if (parsed.protocol !== 'https:' || (!parsed.hostname.endsWith('script.google.com') && !parsed.hostname.endsWith('script.googleusercontent.com'))) {
        return { ok: false, reason: 'Invalid Apps Script URL' };
      }
    } catch { return { ok: false, reason: 'Invalid Apps Script URL' }; }

    // 5-second global cooldown prevents hammering Apps Script
    const lastRow = await env.DB.prepare("SELECT value FROM system_settings WHERE key = 'gmail_last_ping_ms'").first();
    const lastMs = lastRow && lastRow.value ? parseInt(lastRow.value, 10) : 0;
    const nowMs = Date.now();
    if (lastMs && nowMs - lastMs < 5000) return { ok: true, throttled: true };

    await env.DB.prepare(
      'INSERT INTO system_settings (key, value, updated_at) VALUES (?, ?, datetime("now")) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'
    ).bind('gmail_last_ping_ms', String(nowMs)).run();

    const secrets = await getAllowedObserverSecrets(env);
    if (secrets.length === 0) return { ok: false, reason: 'No observer secret configured' };

    // Use GET with ?key= so Google Apps Script's 302 redirect to script.googleusercontent.com always succeeds cleanly
    parsed.searchParams.set('key', secrets[0]);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    try {
      const resp = await fetch(parsed.toString(), {
        method: 'GET',
        redirect: 'follow',
        signal: controller.signal
      });
      const text = await resp.text().catch(() => '');
      let json = null;
      try { json = JSON.parse(text); } catch (e) {}
      return {
        ok: resp.ok && (!json || json.ok !== false),
        status: resp.status,
        checked: json && json.checked !== undefined ? json.checked : undefined,
        matched: json && json.matched !== undefined ? json.matched : undefined,
        error: json && json.error ? String(json.error) : (!resp.ok ? `HTTP ${resp.status}` : undefined)
      };
    } finally {
      clearTimeout(timer);
    }
  } catch (e) {
    return { ok: false, error: e && e.name === 'AbortError' ? 'Gmail sync timed out' : String(e && e.message || e) };
  }
}

export async function onRequestGet({ request, env }) {
  const session = await getSession(request, env);
  if (!session || session.user_type !== 'user') {
    return jsonResponse({ error: 'Please log in first' }, 401);
  }

  const url = new URL(request.url);
  const intentId = parseInt(url.searchParams.get('intentId') || '0', 10);
  const forceGmail = url.searchParams.get('forceGmail') === '1';
  const sinceMs = parseInt(url.searchParams.get('since') || '0', 10);
  const rawLookback = sinceMs > 0 ? Math.floor((Date.now() - sinceMs) / 1000) : 120;
  const lookbackSeconds = Math.min(86400, Math.max(1, rawLookback));

  if (forceGmail) {
    await triggerInstantGmailSync(env);
  }

  // 0. Check specific Dynamic QR Payment Intent (zero-UTR auto-verify)
  if (intentId > 0) {
    try {
      await ensurePaymentIntentsTable(env);
      await ensureBankEventsTable(env);

      const intent = await env.DB.prepare(
        'SELECT id, user_id, purpose, base_amount, payable_amount, status, utr, created_at, expires_at FROM payment_intents WHERE id = ? AND user_id = ?'
      ).bind(intentId, session.user_id).first();

      if (intent) {
        if (intent.status === 'verified') {
          const userRow = await env.DB.prepare('SELECT wallet_balance FROM users WHERE id = ?').bind(session.user_id).first();
          const bal = userRow ? Number(userRow.wallet_balance || 0) : 0;
          return jsonResponse({
            success: true,
            verified: true,
            type: intent.purpose === 'application' ? 'application_wallet' : 'wallet',
            intentId: intent.id,
            amount: Number(intent.payable_amount),
            utr: intent.utr || 'AUTO-VERIFIED',
            newBalance: bal,
            walletBalance: bal,
            title: intent.purpose === 'application' ? 'QR Payment Verified!' : 'Wallet Top-Up Confirmed!',
            message: `₹${Number(intent.payable_amount).toFixed(2)} received and verified automatically!`
          });
        }

        if (intent.status === 'pending') {
          const bankEvent = await env.DB.prepare(`
            SELECT id, utr, amount
            FROM bank_events
            WHERE used_by_user_id IS NULL
              AND created_at >= datetime(?, '-60 seconds')
              AND ABS(amount - ?) <= 0.005
            ORDER BY id DESC LIMIT 1
          `).bind(intent.created_at, Number(intent.payable_amount)).first();

          if (bankEvent) {
            const res = await fulfillPaymentIntent(env, intent, bankEvent, 'qr_poll');
            if (res && res.matched) {
              return jsonResponse({
                success: true,
                verified: true,
                type: res.type,
                intentId: intent.id,
                amount: res.amount,
                utr: res.utr,
                newBalance: res.newBalance,
                walletBalance: res.walletBalance,
                title: intent.purpose === 'application' ? 'QR Payment Verified!' : 'Wallet Top-Up Confirmed!',
                message: `₹${Number(res.amount).toFixed(2)} received and verified automatically!`
              });
            }
          }
        }
      }
    } catch (e) {}
  }

  // 1. Check for recently paid applications
  const recentApp = await env.DB.prepare(`
    SELECT id, application_number, payment_id, payment_amount, paid_at 
    FROM applications 
    WHERE user_id = ? AND payment_status = 'paid' AND paid_at >= datetime('now', '-' || ? || ' seconds')
    ORDER BY paid_at DESC LIMIT 1
  `).bind(session.user_id, lookbackSeconds).first();

  if (recentApp) {
    return jsonResponse({
      success: true,
      verified: true,
      type: 'application',
      amount: recentApp.payment_amount || 250.00,
      utr: recentApp.payment_id || 'N/A',
      title: 'Batch Payment Verified!',
      message: `Your payment of ₹${Number(recentApp.payment_amount || 250).toFixed(2)} has been verified and settled successfully!`
    });
  }

  // 2. Check for recently credited wallet transactions
  const recentWallet = await env.DB.prepare(`
    SELECT id, amount, balance_after, reference_id, created_at 
    FROM wallet_transactions 
    WHERE user_id = ? AND type = 'credit' AND status = 'approved' AND created_at >= datetime('now', '-' || ? || ' seconds')
    ORDER BY id DESC LIMIT 1
  `).bind(session.user_id, lookbackSeconds).first();

  if (recentWallet) {
    const bal = Number(recentWallet.balance_after || 0);
    return jsonResponse({
      success: true,
      verified: true,
      type: 'wallet',
      amount: recentWallet.amount,
      utr: recentWallet.reference_id || 'N/A',
      newBalance: bal,
      walletBalance: bal,
      title: 'Wallet Top-Up Confirmed!',
      message: `₹${Number(recentWallet.amount).toFixed(2)} has been credited to your prepaid wallet! New balance: ₹${bal.toFixed(2)}.`
    });
  }

  return jsonResponse({
    success: true,
    verified: false
  });
}
