import { sendTelegramAlert, sendTelegramToChat, escapeTgHtml } from './utils.js';

export async function ensureBankEventsTable(env) {
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS bank_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      utr TEXT UNIQUE NOT NULL,
      amount REAL NOT NULL,
      sender_vpa TEXT DEFAULT '',
      raw_text TEXT DEFAULT '',
      source TEXT DEFAULT '',
      used_by_user_id INTEGER,
      used_for TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `).run();
  try {
    await env.DB.prepare("ALTER TABLE bank_events ADD COLUMN source TEXT DEFAULT ''").run();
  } catch (e) {}
}

export async function ensurePaymentIntentsTable(env) {
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS payment_intents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      purpose TEXT NOT NULL DEFAULT 'wallet',
      base_amount REAL NOT NULL,
      payable_amount REAL NOT NULL,
      note TEXT DEFAULT '',
      status TEXT DEFAULT 'pending',
      utr TEXT DEFAULT '',
      expires_at DATETIME NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `).run();
}

/**
 * Atomically claims a bank_events row + fulfills a pending QR payment_intent by crediting
 * the exact received amount to the user's prepaid wallet (safe even if browser closes).
 */
export async function fulfillPaymentIntent(env, intent, bankEvent, source = 'qr') {
  const effectiveAmt = Number(bankEvent.amount || 0);
  const cleanUtr = String(bankEvent.utr || '').trim();
  if (!intent || !bankEvent || effectiveAmt <= 0) {
    return { matched: false };
  }

  const claimRes = await env.DB.prepare(
    "UPDATE bank_events SET used_by_user_id = ?, used_for = ? WHERE id = ? AND used_by_user_id IS NULL"
  ).bind(intent.user_id, `qr_${intent.purpose}`, bankEvent.id).run();

  if (!claimRes.meta || claimRes.meta.changes === 0) {
    return { matched: false, alreadyUsed: true };
  }

  const intentRes = await env.DB.prepare(
    "UPDATE payment_intents SET status = 'verified', utr = ? WHERE id = ? AND status = 'pending'"
  ).bind(cleanUtr, intent.id).run();

  if (!intentRes.meta || intentRes.meta.changes === 0) {
    return { matched: false, alreadyUsed: true };
  }

  await env.DB.prepare(
    'UPDATE users SET wallet_balance = COALESCE(wallet_balance, 0) + ? WHERE id = ?'
  ).bind(effectiveAmt, intent.user_id).run();

  const userRow = await env.DB.prepare(
    'SELECT name, email, wallet_balance, telegram_chat_id FROM users WHERE id = ?'
  ).bind(intent.user_id).first();
  const newBal = userRow ? Number(userRow.wallet_balance || 0) : effectiveAmt;

  await env.DB.prepare(`
    INSERT INTO wallet_transactions (user_id, type, amount, balance_after, reference_id, description, status, created_at)
    VALUES (?, 'credit', ?, ?, ?, ?, 'approved', datetime('now'))
  `).bind(
    intent.user_id,
    effectiveAmt,
    newBal,
    cleanUtr,
    `Auto-Verified QR Payment (${intent.purpose === 'application' ? 'Application' : 'Wallet Top-up'})`
  ).run();

  try {
    const timeNow = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
    await sendTelegramAlert(
      env,
      `⚡ <b>KP CYBER — AUTO-VERIFIED QR PAYMENT (${escapeTgHtml(source.toUpperCase())})</b>\n━━━━━━━━━━━━━━━━━━\n👤 <b>User:</b> ${escapeTgHtml(userRow?.name || 'User #' + intent.user_id)}\n🎯 <b>Purpose:</b> ${escapeTgHtml(intent.purpose)}\n💵 <b>Exact Amount:</b> ₹${effectiveAmt.toFixed(2)}\n🏦 <b>New Wallet Balance:</b> ₹${newBal.toFixed(2)}\n🧾 <b>UTR:</b> <code>${escapeTgHtml(cleanUtr)}</code>\n⏰ <b>Time:</b> ${timeNow}`
    );
    if (userRow && userRow.telegram_chat_id) {
      await sendTelegramToChat(
        env,
        userRow.telegram_chat_id,
        `⚡ <b>QR Payment Auto-Verified!</b>\n💵 Received: ₹${effectiveAmt.toFixed(2)}\n🏦 New Wallet Balance: ₹${newBal.toFixed(2)}\n🧾 UTR: <code>${escapeTgHtml(cleanUtr)}</code>`
      );
    }
  } catch (e) {}

  return {
    success: true,
    matched: true,
    type: intent.purpose === 'application' ? 'application_wallet' : 'wallet',
    intentId: intent.id,
    updatedCount: 1,
    utr: cleanUtr,
    amount: effectiveAmt,
    creditedAmount: effectiveAmt,
    newBalance: newBal,
    walletBalance: newBal
  };
}

export async function getAllowedObserverSecrets(env) {
  const secrets = [
    env?.OBSERVER_SECRET,
    env?.PAYMENT_OBSERVER_SECRET,
    env?.GMAIL_OBSERVER_SECRET,
    env?.SMS_OBSERVER_SECRET,
    env?.LL_WORKER_SECRET
  ]
    .filter(Boolean)
    .map(s => String(s).trim())
    .filter(Boolean);

  if (env?.DB) {
    try {
      const rows = await env.DB.prepare(
        "SELECT value FROM system_settings WHERE key IN ('gmail_observer_secret', 'payment_observer_secret', 'sms_observer_secret', 'll_worker_secret')"
      ).all();
      for (const r of (rows?.results || [])) {
        const val = String(r?.value || '').trim();
        if (val) secrets.push(val);
      }
    } catch (e) {}
  }

  return secrets;
}

export async function recordObserverDebug(env, source, info = {}) {
  try {
    if (!env?.DB) return;
    const key = `obs_debug_${String(source || 'unknown').toLowerCase().replace(/[^a-z0-9_]/g, '')}`;
    const safe = {
      at: new Date().toISOString(),
      status: Number(info.status || 0),
      reason: String(info.reason || '').slice(0, 140),
      headers: Array.isArray(info.headers) ? info.headers.slice(0, 20) : []
    };
    await env.DB.prepare(
      'INSERT INTO system_settings (key, value, updated_at) VALUES (?, ?, datetime("now")) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'
    ).bind(key, JSON.stringify(safe)).run();
  } catch (e) {}
}

export function getSafeHeaderNames(request) {
  try {
    const names = [];
    for (const [k] of request.headers.entries()) {
      const lk = String(k).toLowerCase();
      if (lk.startsWith('x-') || lk === 'authorization' || lk === 'content-type') {
        names.push(lk);
      }
    }
    return names;
  } catch (e) {
    return [];
  }
}

async function verifyHmacHex(rawBody, signatureHeader, secret) {
  try {
    const sigClean = String(signatureHeader || '').trim().replace(/^sha256=/i, '').toLowerCase();
    if (!sigClean || !/^[0-9a-f]{64}$/.test(sigClean)) return false;
    const enc = new TextEncoder();
    const cryptoKey = await crypto.subtle.importKey(
      'raw',
      enc.encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
    const mac = await crypto.subtle.sign('HMAC', cryptoKey, enc.encode(rawBody));
    const hex = Array.from(new Uint8Array(mac)).map(b => b.toString(16).padStart(2, '0')).join('');
    return hex === sigClean;
  } catch (e) {
    return false;
  }
}

export async function verifyObserverKey(request, env, parsedBody = null, rawBody = '') {
  const allowed = await getAllowedObserverSecrets(env);
  if (allowed.length === 0) return false;

  let queryKey = '';
  try {
    const u = new URL(request.url);
    queryKey = u.searchParams.get('key') || u.searchParams.get('token') || u.searchParams.get('secret') || '';
  } catch (e) {}

  const bodyKey = parsedBody && typeof parsedBody === 'object'
    ? (parsedBody.key || parsedBody.token || parsedBody.secret || parsedBody.signingKey || parsedBody.enrollmentToken || '')
    : '';

  const provided = String(
    request.headers.get('X-Observer-Key') ||
    request.headers.get('X-Worker-Key') ||
    request.headers.get('X-Api-Key') ||
    request.headers.get('X-Enrollment-Token') ||
    request.headers.get('X-Signing-Key') ||
    request.headers.get('X-Device-Key') ||
    request.headers.get('X-Youpi-Key') ||
    (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '') ||
    queryKey ||
    bodyKey ||
    ''
  ).trim();

  if (provided && allowed.some(secret => secret === provided)) {
    return true;
  }

  // Fallback: verify HMAC-SHA256 signature headers used by some Android gateway APKs
  const sigHeader =
    request.headers.get('X-Signature') ||
    request.headers.get('X-Youpi-Signature') ||
    request.headers.get('X-Payload-Signature') ||
    request.headers.get('X-Hub-Signature-256') ||
    '';
  if (sigHeader && rawBody) {
    for (const secret of allowed) {
      if (await verifyHmacHex(rawBody, sigHeader, secret)) {
        return true;
      }
    }
  }

  return false;
}

export function isDebitAlert(text) {
  const t = String(text || '').toLowerCase();
  if (!t) return false;
  const hasCredit = /\b(credited|received|deposited|payment\s+received|money\s+received|added\s+to)\b/i.test(t);
  const hasDebit = /\b(debited|withdrawn|spent|deducted|transferred\s+to|sent\s+to|paid\s+to)\b/i.test(t);
  return hasDebit && !hasCredit;
}

export function extractUtr(text) {
  const s = String(text || '');
  // 1. Axis/HDFC/ICICI/SBI UPI string format: UPI/P2A/123456789012/... or UPI/P2M/123456789012/...
  const upiSlashMatch = s.match(/UPI\/[A-Z0-9]+\/(\d{12})\b/i);
  if (upiSlashMatch) return upiSlashMatch[1];
  // 2. Explicit labeled UTR / UPI Ref / RRN / Ref No
  const explicitMatch = s.match(/(?:utr|upi\s*ref(?:erence)?(?:\s*no\.?)?|rrn|ref(?:erence)?\s*(?:no\.?|id|#)?)\s*[:\-]?\s*(\d{12})\b/i);
  if (explicitMatch) return explicitMatch[1];
  // 3. Fallback: standalone 12-digit number
  const fallbackMatch = s.match(/\b(\d{12})\b/);
  return fallbackMatch ? fallbackMatch[1] : null;
}

export function extractReceivedAmount(text) {
  const s = String(text || '');
  // Strip trailing balance clauses so "Updated Balance: ₹44.98" or "Avl Bal Rs. 500" is never mistaken for received amount
  const cleaned = s
    .replace(/(?:updated|available|avl|closing|current|new|total)\s*bal(?:ance)?\s*[:\-]?\s*(?:₹|rs\.?|inr)?\s*[\d,]+(?:\.\d{1,2})?/gi, ' ');

  const creditPatterns = [
    /(?:amount\s+credited|successfully\s+received|received|credited(?:\s+with|\s+by|\s+for)?|deposited)\s*[:\-]?\s*(?:₹|rs\.?|inr)\s*([\d,]+(?:\.\d{1,2})?)/i,
    /(?:₹|rs\.?|inr)\s*([\d,]+(?:\.\d{1,2})?)\s*(?:was|has\s+been|is)?\s*(?:credited|received|deposited)/i
  ];
  for (const re of creditPatterns) {
    const m = cleaned.match(re);
    if (m) {
      const val = parseFloat(m[1].replace(/,/g, ''));
      if (Number.isFinite(val) && val > 0) return val;
    }
  }

  const fallbackMatch = cleaned.match(/(?:₹|rs\.?|inr)\s*([\d,]+(?:\.\d{1,2})?)/i);
  if (fallbackMatch) {
    const val = parseFloat(fallbackMatch[1].replace(/,/g, ''));
    if (Number.isFinite(val) && val > 0) return val;
  }

  return 0;
}

export function extractSender(text, fallback = '') {
  const m = String(text || '').match(/\bfrom\s+([A-Za-z0-9._@\s-]{2,60})/i);
  if (m) return m[1].trim().split('\n')[0].trim();
  return String(fallback || '').trim();
}

/**
 * Atomically records a verified incoming bank event and reconciles at most ONE target:
 * either a pending wallet top-up OR pending application(s) with exact UTR and sufficient amount.
 */
export async function reconcileBankEvent(env, { utr, amount, senderVpa = '', rawText = '', source = 'observer' }) {
  await ensureBankEventsTable(env);

  const cleanUtr = String(utr || '').trim();
  const receivedAmt = Number(amount);

  if (!/^\d{12}$/.test(cleanUtr)) {
    return { success: true, matched: false, skipped: true, reason: 'Invalid 12-digit UTR' };
  }
  if (!Number.isFinite(receivedAmt) || receivedAmt <= 0) {
    return { success: true, matched: false, skipped: true, reason: 'No valid received amount found', utr: cleanUtr };
  }

  // Insert bank event without overwriting an already-used event
  await env.DB.prepare(`
    INSERT INTO bank_events (utr, amount, sender_vpa, raw_text, source, created_at)
    VALUES (?, ?, ?, ?, ?, datetime("now"))
    ON CONFLICT(utr) DO UPDATE SET
      amount = CASE WHEN bank_events.used_by_user_id IS NULL THEN excluded.amount ELSE bank_events.amount END,
      sender_vpa = CASE WHEN bank_events.used_by_user_id IS NULL AND excluded.sender_vpa != '' THEN excluded.sender_vpa ELSE bank_events.sender_vpa END,
      raw_text = CASE WHEN bank_events.used_by_user_id IS NULL THEN excluded.raw_text ELSE bank_events.raw_text END,
      source = CASE WHEN bank_events.used_by_user_id IS NULL THEN excluded.source ELSE bank_events.source END
  `).bind(cleanUtr, receivedAmt, String(senderVpa || '').slice(0, 120), String(rawText || '').slice(0, 2000), String(source || 'observer').slice(0, 24)).run();

  const bankEvent = await env.DB.prepare(
    'SELECT id, amount, used_by_user_id, used_for FROM bank_events WHERE utr = ?'
  ).bind(cleanUtr).first();

  if (!bankEvent) {
    return { success: false, matched: false, error: 'Failed to record bank event', utr: cleanUtr };
  }
  if (bankEvent.used_by_user_id) {
    return {
      success: true,
      matched: false,
      alreadyUsed: true,
      reason: `UTR already claimed for ${bankEvent.used_for || 'payment'}`,
      utr: cleanUtr,
      amount: receivedAmt
    };
  }

  const effectiveAmt = Number(bankEvent.amount || receivedAmt);
  const tolerance = 0.01;

  // 1. Check pending wallet top-up with this exact UTR
  const pendingTopup = await env.DB.prepare(
    "SELECT id, user_id, amount FROM wallet_transactions WHERE reference_id = ? AND status = 'pending' ORDER BY id ASC LIMIT 1"
  ).bind(cleanUtr).first();

  if (pendingTopup) {
    const expectedAmt = Number(pendingTopup.amount || 0);
    if (expectedAmt > 0 && effectiveAmt + tolerance < expectedAmt) {
      return {
        success: true,
        matched: false,
        amountMismatch: true,
        reason: `Amount mismatch: received ₹${effectiveAmt.toFixed(2)}, expected ₹${expectedAmt.toFixed(2)}`,
        utr: cleanUtr,
        amount: effectiveAmt
      };
    }

    // Atomically claim bank_events row first so concurrent observers cannot double-credit
    const claimRes = await env.DB.prepare(
      "UPDATE bank_events SET used_by_user_id = ?, used_for = 'wallet' WHERE id = ? AND used_by_user_id IS NULL"
    ).bind(pendingTopup.user_id, bankEvent.id).run();

    if (!claimRes.meta || claimRes.meta.changes === 0) {
      return { success: true, matched: false, alreadyUsed: true, utr: cleanUtr, amount: effectiveAmt };
    }

    // Atomically flip wallet transaction from pending -> approved
    const txRes = await env.DB.prepare(
      "UPDATE wallet_transactions SET status = 'approved' WHERE id = ? AND status = 'pending'"
    ).bind(pendingTopup.id).run();

    if (!txRes.meta || txRes.meta.changes === 0) {
      return { success: true, matched: false, alreadyUsed: true, utr: cleanUtr, amount: effectiveAmt };
    }

    // Atomically credit user wallet balance
    await env.DB.prepare(
      'UPDATE users SET wallet_balance = COALESCE(wallet_balance, 0) + ? WHERE id = ?'
    ).bind(expectedAmt, pendingTopup.user_id).run();

    const userRow = await env.DB.prepare(
      'SELECT name, email, wallet_balance, telegram_chat_id FROM users WHERE id = ?'
    ).bind(pendingTopup.user_id).first();
    const newBal = userRow ? Number(userRow.wallet_balance || 0) : expectedAmt;

    await env.DB.prepare(
      'UPDATE wallet_transactions SET balance_after = ? WHERE id = ?'
    ).bind(newBal, pendingTopup.id).run();

    try {
      const timeNow = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
      await sendTelegramAlert(
        env,
        `✅ <b>KP CYBER — AUTO-VERIFIED WALLET TOP-UP (${escapeTgHtml(source.toUpperCase())})</b>\n━━━━━━━━━━━━━━━━━━\n👤 <b>User:</b> ${escapeTgHtml(userRow?.name || 'User #' + pendingTopup.user_id)}\n💵 <b>Amount:</b> ₹${expectedAmt.toFixed(2)}\n🏦 <b>New Balance:</b> ₹${newBal.toFixed(2)}\n🧾 <b>UTR:</b> <code>${escapeTgHtml(cleanUtr)}</code>\n⏰ <b>Time:</b> ${timeNow}`
      );
      if (userRow && userRow.telegram_chat_id) {
        await sendTelegramToChat(
          env,
          userRow.telegram_chat_id,
          `✅ <b>Wallet Top-Up Verified!</b>\n💵 Credited: ₹${expectedAmt.toFixed(2)}\n🏦 New Balance: ₹${newBal.toFixed(2)}\n🧾 UTR: <code>${escapeTgHtml(cleanUtr)}</code>`
        );
      }
    } catch (e) {}

    return {
      success: true,
      matched: true,
      type: 'wallet',
      updatedCount: 1,
      utr: cleanUtr,
      amount: effectiveAmt,
      creditedAmount: expectedAmt,
      newBalance: newBal
    };
  }

  // 2. Check unpaid / pending applications matching this exact UTR
  const matchingApps = await env.DB.prepare(
    "SELECT id, user_id, application_number, payment_amount FROM applications WHERE payment_id = ? AND payment_status != 'paid'"
  ).bind(cleanUtr).all();

  const apps = matchingApps?.results || [];
  if (apps.length > 0) {
    const firstUserId = apps[0].user_id;
    const totalDue = apps.reduce((sum, a) => sum + Number(a.payment_amount || 0), 0);

    if (totalDue > 0 && effectiveAmt + tolerance < totalDue) {
      return {
        success: true,
        matched: false,
        amountMismatch: true,
        reason: `Amount mismatch for applications: received ₹${effectiveAmt.toFixed(2)}, due ₹${totalDue.toFixed(2)}`,
        utr: cleanUtr,
        amount: effectiveAmt
      };
    }

    const claimRes = await env.DB.prepare(
      "UPDATE bank_events SET used_by_user_id = ?, used_for = 'applications' WHERE id = ? AND used_by_user_id IS NULL"
    ).bind(firstUserId, bankEvent.id).run();

    if (!claimRes.meta || claimRes.meta.changes === 0) {
      return { success: true, matched: false, alreadyUsed: true, utr: cleanUtr, amount: effectiveAmt };
    }

    let updatedCount = 0;
    for (const app of apps) {
      const upd = await env.DB.prepare(`
        UPDATE applications
        SET payment_status = 'paid',
            paid_at = datetime("now")
        WHERE id = ? AND payment_status != 'paid'
      `).bind(app.id).run();
      if (upd.meta && upd.meta.changes > 0) updatedCount++;
    }

    if (updatedCount > 0) {
      try {
        const timeNow = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
        await sendTelegramAlert(
          env,
          `✅ <b>KP CYBER — AUTO-VERIFIED APP PAYMENT (${escapeTgHtml(source.toUpperCase())})</b>\n━━━━━━━━━━━━━━━━━━\n🧾 <b>UTR:</b> <code>${escapeTgHtml(cleanUtr)}</code>\n💵 <b>Amount:</b> ₹${effectiveAmt.toFixed(2)}\n📋 <b>Apps Marked Paid:</b> ${updatedCount}\n⏰ <b>Time:</b> ${timeNow}`
        );
      } catch (e) {}
    }

    return {
      success: true,
      matched: updatedCount > 0,
      type: 'applications',
      updatedCount,
      utr: cleanUtr,
      amount: effectiveAmt
    };
  }

  // 3. Check active Dynamic QR payment_intents matching this exact payable amount (zero-UTR auto-verify!)
  try {
    await ensurePaymentIntentsTable(env);
    const matchingIntent = await env.DB.prepare(`
      SELECT id, user_id, purpose, base_amount, payable_amount, note
      FROM payment_intents
      WHERE status = 'pending'
        AND expires_at > datetime('now')
        AND ABS(payable_amount - ?) <= 0.005
      ORDER BY id DESC LIMIT 1
    `).bind(effectiveAmt).first();

    if (matchingIntent) {
      const qrResult = await fulfillPaymentIntent(env, matchingIntent, { id: bankEvent.id, utr: cleanUtr, amount: effectiveAmt }, source);
      if (qrResult && qrResult.matched) {
        return qrResult;
      }
    }
  } catch (e) {}

  // No pending request yet — event is stored safely in bank_events for instant match when user submits UTR
  return {
    success: true,
    matched: false,
    stored: true,
    updatedCount: 0,
    utr: cleanUtr,
    amount: effectiveAmt,
    sender: senderVpa
  };
}
