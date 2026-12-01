import { jsonResponse } from '../../../utils.js';

async function verifyObserverKey(request, env) {
  const provided =
    request.headers.get('X-Observer-Key') ||
    request.headers.get('X-Worker-Key') ||
    (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();

  if (!provided) return false;

  const allowed = [env.GMAIL_OBSERVER_SECRET, env.LL_WORKER_SECRET].filter(Boolean);
  if (allowed.some((s) => s === provided)) return true;

  if (env.DB) {
    try {
      const row = await env.DB.prepare(
        "SELECT value FROM system_settings WHERE key = 'gmail_observer_secret'"
      ).first();
      if (row && row.value && String(row.value).trim() === provided) {
        return true;
      }
    } catch (e) {}
  }

  return false;
}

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

    // 1. Extract 12-digit UTR (prefer explicit "UTR : 633448090562", fallback to any 12-digit number)
    const explicitUtrMatch = combined.match(/UTR\s*[:\-]?\s*(\d{12})\b/i);
    const fallbackUtrMatch = combined.match(/\b\d{12}\b/);
    const utr = explicitUtrMatch ? explicitUtrMatch[1] : (fallbackUtrMatch ? fallbackUtrMatch[0] : null);

    if (!utr) {
      return jsonResponse({ success: true, matched: false, skipped: true, reason: 'No 12-digit UTR found' });
    }

    // 2. Extract received amount (prioritize "received ₹20.0" / "credited Rs.200" so "Updated Balance : ₹44.98" is ignored)
    let amount = 0;
    const receivedMatch = combined.match(/(?:successfully\s+received|received|credited(?:\s+with|\s+by)?)\s*(?:₹|rs\.?|inr)\s*([\d,]+(?:\.\d{1,2})?)/i);
    const fallbackAmtMatch = combined.match(/(?:₹|rs\.?|inr)\s*([\d,]+(?:\.\d{1,2})?)/i);
    if (receivedMatch) {
      amount = parseFloat(receivedMatch[1].replace(/,/g, ''));
    } else if (fallbackAmtMatch) {
      amount = parseFloat(fallbackAmtMatch[1].replace(/,/g, ''));
    }

    if (!amount || Number.isNaN(amount) || amount <= 0) {
      return jsonResponse({ success: true, matched: false, skipped: true, reason: 'No valid amount found', utr });
    }

    const senderMatch = combined.match(/\bfrom\s+([A-Za-z0-9._@\s-]{2,60})/i);
    const senderVpa = senderMatch ? senderMatch[1].trim().split('\n')[0].trim() : emailFrom;

    // 3. Record into bank_events
    await env.DB.prepare(`
      INSERT INTO bank_events (utr, amount, sender_vpa, raw_text, created_at)
      VALUES (?, ?, ?, ?, datetime("now"))
      ON CONFLICT(utr) DO UPDATE SET amount = excluded.amount, raw_text = excluded.raw_text
    `).bind(utr, amount, senderVpa, combined.slice(0, 2000)).run();

    let updatedCount = 0;

    // 4. Match pending application payments
    const matchingApps = await env.DB.prepare(
      'SELECT id, user_id FROM applications WHERE payment_id = ? AND payment_status != "paid"'
    ).bind(utr).all();

    if (matchingApps.results && matchingApps.results.length > 0) {
      for (const app of matchingApps.results) {
        await env.DB.prepare(`
          UPDATE applications
          SET payment_status = 'paid',
              payment_amount = ?,
              paid_at = datetime("now")
          WHERE id = ?
        `).bind(amount, app.id).run();
        updatedCount++;
      }
      await env.DB.prepare('UPDATE bank_events SET used_by_user_id = ?, used_for = "applications" WHERE utr = ?')
        .bind(matchingApps.results[0].user_id, utr).run();
    }

    // 5. Match pending wallet top-ups
    const pendingTopup = await env.DB.prepare(
      'SELECT id, user_id, amount FROM wallet_transactions WHERE reference_id = ? AND status = "pending"'
    ).bind(utr).first();

    if (pendingTopup && Number(pendingTopup.amount) <= amount) {
      const topupUser = await env.DB.prepare('SELECT wallet_balance FROM users WHERE id = ?').bind(pendingTopup.user_id).first();
      const curBal = topupUser && topupUser.wallet_balance ? Number(topupUser.wallet_balance) : 0;
      const newBal = curBal + Number(pendingTopup.amount);
      await env.DB.prepare('UPDATE users SET wallet_balance = ? WHERE id = ?').bind(newBal, pendingTopup.user_id).run();
      await env.DB.prepare('UPDATE wallet_transactions SET status = "approved", balance_after = ? WHERE id = ?').bind(newBal, pendingTopup.id).run();
      await env.DB.prepare('UPDATE bank_events SET used_by_user_id = ?, used_for = "wallet" WHERE utr = ?')
        .bind(pendingTopup.user_id, utr).run();
      updatedCount++;
    }

    return jsonResponse({
      success: true,
      matched: updatedCount > 0,
      updatedCount,
      utr,
      amount,
      sender: senderVpa
    });
  } catch (err) {
    return jsonResponse({ error: 'Gmail observer failed: ' + err.message }, 500);
  }
}
