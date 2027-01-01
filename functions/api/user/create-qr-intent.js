import { getSession, jsonResponse, getUpiConfig, getPortalShutdownState } from '../../utils.js';
import { ensurePaymentIntentsTable } from '../../payment-verifier.js';

export async function onRequestPost({ request, env }) {
  try {
    const session = await getSession(request, env);
    if (!session || session.user_type !== 'user') {
      return jsonResponse({ error: 'Please log in first' }, 401);
    }

    const shutdown = await getPortalShutdownState(env);
    if (shutdown.isShutdown) {
      return jsonResponse({ error: shutdown.message, portalShutdown: true }, 503);
    }

    await ensurePaymentIntentsTable(env);

    const body = await request.json().catch(() => ({}));
    const purpose = body.purpose === 'application' ? 'application' : 'wallet';
    const baseAmount = Math.round(Number(body.baseAmount || body.amount || 0) * 100) / 100;
    const note = String(body.note || (purpose === 'wallet' ? 'WalletTopup' : 'AppPayment')).slice(0, 40).replace(/[^a-zA-Z0-9 _\-]/g, '');

    if (!Number.isFinite(baseAmount) || baseAmount < 1) {
      return jsonResponse({ error: 'Valid amount is required' }, 400);
    }
    if (purpose === 'wallet' && baseAmount < 10) {
      return jsonResponse({ error: 'Minimum wallet top-up amount is ₹10.00' }, 400);
    }

    // Expire old pending intents for cleanliness
    try {
      await env.DB.prepare(
        "UPDATE payment_intents SET status = 'expired' WHERE status = 'pending' AND expires_at <= datetime('now')"
      ).run();
    } catch (e) {}

    // Cancel prior pending intent from this same user & purpose so each user holds only 1 active slot
    try {
      await env.DB.prepare(
        "UPDATE payment_intents SET status = 'cancelled' WHERE user_id = ? AND purpose = ? AND status = 'pending'"
      ).bind(session.user_id, purpose).run();
    } catch (e) {}

    // Find active pending amounts near baseAmount to avoid any collision
    const wholeRupees = Math.floor(baseAmount);
    const { results: activeRows } = await env.DB.prepare(
      "SELECT payable_amount FROM payment_intents WHERE status = 'pending' AND expires_at > datetime('now') AND payable_amount >= ? AND payable_amount <= ?"
    ).bind(wholeRupees, wholeRupees + 2).all();

    const usedCents = new Set((activeRows || []).map(r => Math.round(Number(r.payable_amount) * 100)));

    // Pick a unique paise offset (.01 to .99) so bank email/SMS exact amount identifies this exact user automatically
    let payableCents = 0;
    const startOffset = Math.floor(Math.random() * 99) + 1;
    for (let i = 0; i < 99; i++) {
      const paise = ((startOffset - 1 + i) % 99) + 1;
      const candidate = wholeRupees * 100 + paise;
      if (!usedCents.has(candidate)) {
        payableCents = candidate;
        break;
      }
    }
    if (!payableCents) {
      payableCents = Math.round(baseAmount * 100) + Math.floor(Math.random() * 90) + 101;
    }

    const payableAmount = Number((payableCents / 100).toFixed(2));
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();

    const ins = await env.DB.prepare(`
      INSERT INTO payment_intents (user_id, purpose, base_amount, payable_amount, note, status, expires_at, created_at)
      VALUES (?, ?, ?, ?, ?, 'pending', datetime('now', '+15 minutes'), datetime('now'))
    `).bind(session.user_id, purpose, baseAmount, payableAmount, note).run();

    const intentId = ins.meta ? ins.meta.last_row_id : null;
    const upi = await getUpiConfig(env);
    const vpa = (upi && upi.vpa) || 'karthiya1@fam';
    const merchantName = (upi && upi.merchantName) || 'Pratik Karthiya';
    const tn = `${note}-${intentId || 'QR'}`;
    const upiUri = `upi://pay?pa=${encodeURIComponent(vpa)}&pn=${encodeURIComponent(merchantName)}&am=${payableAmount.toFixed(2)}&cu=INR&tn=${encodeURIComponent(tn)}`;

    return jsonResponse({
      success: true,
      intentId,
      purpose,
      baseAmount,
      payableAmount,
      vpa,
      merchantName,
      upiUri,
      expiresAt
    });
  } catch (err) {
    return jsonResponse({ error: 'Failed to create QR payment intent: ' + err.message }, 500);
  }
}
