import { getSession, jsonResponse, sendTelegramAlert, escapeTgHtml } from '../../utils.js';

async function ensureVoterMobileLinksTable(env) {
  try {
    await env.DB.prepare(`
      CREATE TABLE IF NOT EXISTS voter_mobile_links (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        epic_number TEXT NOT NULL,
        mobile_number TEXT NOT NULL,
        applicant_name TEXT DEFAULT '',
        fee_amount REAL DEFAULT 0,
        status TEXT DEFAULT 'pending',
        admin_remarks TEXT DEFAULT '',
        api_status TEXT DEFAULT '',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        completed_at DATETIME
      )
    `).run();
  } catch (e) {
    console.error('ensureVoterMobileLinksTable error:', e);
  }
}

async function ensureVoterFeeColumn(env) {
  try {
    await env.DB.prepare('ALTER TABLE users ADD COLUMN voter_mobile_link_fee REAL').run();
  } catch (e) {}
}

async function getGlobalVoterFee(env) {
  try {
    const row = await env.DB.prepare(
      "SELECT value FROM system_settings WHERE key = 'voter_mobile_link_fee'"
    ).first();
    if (row && row.value !== null && row.value !== undefined && String(row.value).trim() !== '') {
      const parsed = Number(row.value);
      if (Number.isFinite(parsed) && parsed >= 0) return parsed;
    }
  } catch (e) {}
  return 50.00;
}

async function getEffectiveVoterFee(env, userId) {
  await ensureVoterFeeColumn(env);
  if (userId) {
    try {
      const row = await env.DB.prepare('SELECT voter_mobile_link_fee FROM users WHERE id = ?').bind(userId).first();
      if (row && row.voter_mobile_link_fee !== null && row.voter_mobile_link_fee !== undefined && String(row.voter_mobile_link_fee).trim() !== '') {
        const parsed = Number(row.voter_mobile_link_fee);
        if (Number.isFinite(parsed) && parsed >= 0) return parsed;
      }
    } catch (e) {}
  }
  return getGlobalVoterFee(env);
}

export async function onRequestGet({ request, env }) {
  try {
    const session = await getSession(request, env);
    if (!session || session.user_type !== 'user') {
      return jsonResponse({ error: 'Please log in first' }, 401);
    }

    await ensureVoterMobileLinksTable(env);
    const fee = await getEffectiveVoterFee(env, session.user_id);

    const { results: requests } = await env.DB.prepare(
      'SELECT id, user_id, epic_number, mobile_number, applicant_name, fee_amount, status, admin_remarks, api_status, created_at, completed_at FROM voter_mobile_links WHERE user_id = ? ORDER BY id DESC LIMIT 50'
    ).bind(session.user_id).all();

    return jsonResponse({
      success: true,
      fee,
      requests: requests || []
    });
  } catch (err) {
    console.error('GET voter-mobile-link error:', err);
    return jsonResponse({ error: 'Failed to load requests: ' + err.message }, 500);
  }
}

export async function onRequestPost({ request, env }) {
  try {
    const session = await getSession(request, env);
    if (!session || session.user_type !== 'user') {
      return jsonResponse({ error: 'Please log in first' }, 401);
    }

    await ensureVoterMobileLinksTable(env);

    const body = await request.json().catch(() => ({}));
    const epic = String(body.epicNumber || '').trim().toUpperCase();
    const mobile = String(body.mobileNumber || '').trim();
    const applicantName = String(body.applicantName || '').trim();

    if (!epic || epic.length < 6) {
      return jsonResponse({ error: 'Please enter a valid EPIC number (at least 6 characters).' }, 400);
    }
    if (!/^[6-9]\d{9}$/.test(mobile)) {
      return jsonResponse({ error: 'Please enter a valid 10-digit mobile number.' }, 400);
    }

    const fee = await getEffectiveVoterFee(env, session.user_id);

    const user = await env.DB.prepare(
      'SELECT id, name, email, wallet_balance FROM users WHERE id = ?'
    ).bind(session.user_id).first();

    if (!user) {
      return jsonResponse({ error: 'User account not found' }, 404);
    }

    const currentBalance = Number(user.wallet_balance || 0);
    if (fee > 0 && currentBalance < fee) {
      return jsonResponse({
        error: `Insufficient wallet balance. Required: ₹${fee.toFixed(2)}`
      }, 400);
    }

    let newBalance = currentBalance;
    if (fee > 0) {
      newBalance = currentBalance - fee;
      await env.DB.prepare('UPDATE users SET wallet_balance = ? WHERE id = ?')
        .bind(newBalance, session.user_id).run();

      await env.DB.prepare(`
        INSERT INTO wallet_transactions (user_id, type, amount, balance_after, reference_id, description, status)
        VALUES (?, 'debit', ?, ?, ?, ?, 'approved')
      `).bind(
        session.user_id,
        fee,
        newBalance,
        epic,
        `Voter Mobile Link: ${epic}`
      ).run();
    }

    const createdAt = new Date().toISOString();
    const insertRes = await env.DB.prepare(`
      INSERT INTO voter_mobile_links (user_id, epic_number, mobile_number, applicant_name, fee_amount, status, created_at)
      VALUES (?, ?, ?, ?, ?, 'pending', datetime('now'))
    `).bind(
      session.user_id,
      epic,
      mobile,
      applicantName,
      fee
    ).run();

    const id = insertRes.meta ? insertRes.meta.last_row_id : null;

    // Optional webhook API dispatch
    let apiStatus = '';
    try {
      const settingsRows = await env.DB.prepare(
        "SELECT key, value FROM system_settings WHERE key IN ('voter_api_enabled', 'voter_api_url', 'voter_api_key')"
      ).all();
      const map = {};
      (settingsRows?.results || []).forEach(r => { map[r.key] = r.value; });

      const apiEnabled = map.voter_api_enabled === '1';
      const apiUrl = String(map.voter_api_url || '').trim();
      const apiKey = String(map.voter_api_key || '').trim();

      if (apiEnabled && (apiUrl.startsWith('http://') || apiUrl.startsWith('https://'))) {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 4000);
        try {
          const headers = { 'Content-Type': 'application/json' };
          if (apiKey) headers['X-Webhook-Key'] = apiKey;

          const webhookResp = await fetch(apiUrl, {
            method: 'POST',
            headers,
            body: JSON.stringify({
              event: 'voter_mobile_link.submitted',
              id,
              epic_number: epic,
              mobile_number: mobile,
              applicant_name: applicantName,
              user_id: session.user_id,
              created_at: createdAt
            }),
            signal: controller.signal
          });
          apiStatus = webhookResp.ok ? 'sent' : 'failed';
        } catch (err) {
          apiStatus = 'failed';
        } finally {
          clearTimeout(timeoutId);
        }

        if (id) {
          await env.DB.prepare(
            'UPDATE voter_mobile_links SET api_status = ? WHERE id = ?'
          ).bind(apiStatus, id).run();
        }
      }
    } catch (e) {
      console.error('Voter webhook error:', e);
    }

    // Admin Telegram alert
    try {
      const candidateLabel = `${escapeTgHtml(user.name || '')} (${escapeTgHtml(user.email || '')})`;
      const timeNow = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
      await sendTelegramAlert(
        env,
        `📱 <b>NEW VOTER MOBILE LINK REQUEST</b>\n━━━━━━━━━━━━━━━━━━\n🆔 <b>ID:</b> #${id}\n👤 <b>User:</b> ${candidateLabel}\n🪪 <b>EPIC:</b> <code>${escapeTgHtml(epic)}</code>\n📞 <b>Mobile:</b> <code>${escapeTgHtml(mobile)}</code>\n📝 <b>Applicant:</b> ${escapeTgHtml(applicantName || 'N/A')}\n💳 <b>Fee:</b> ₹${fee.toFixed(2)}\n🏦 <b>New Balance:</b> ₹${newBalance.toFixed(2)}${apiStatus ? `\n🌐 <b>API Status:</b> ${escapeTgHtml(apiStatus)}` : ''}\n⏰ <b>Time:</b> ${timeNow}`
      );
    } catch (e) {}

    return jsonResponse({
      success: true,
      id,
      fee,
      newBalance,
      status: 'pending',
      message: 'Voter Mobile Link request submitted!'
    });
  } catch (err) {
    console.error('POST voter-mobile-link error:', err);
    return jsonResponse({ error: 'Failed to submit request: ' + err.message }, 500);
  }
}
