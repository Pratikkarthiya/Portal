import { getSession, jsonResponse } from '../../utils.js';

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

async function upsertSetting(env, key, value) {
  await env.DB.prepare(
    `INSERT INTO system_settings (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  ).bind(key, String(value)).run();
}

export async function onRequestGet({ request, env }) {
  try {
    const session = await getSession(request, env);
    if (!session || session.user_type !== 'admin') {
      return jsonResponse({ error: 'Unauthorized' }, 401);
    }

    await ensureVoterMobileLinksTable(env);

    const settingsRows = await env.DB.prepare(
      "SELECT key, value FROM system_settings WHERE key IN ('voter_mobile_link_fee', 'voter_api_enabled', 'voter_api_url', 'voter_api_key')"
    ).all();

    const map = {};
    (settingsRows?.results || []).forEach(r => { map[r.key] = r.value; });

    let fee = 50.00;
    if (map.voter_mobile_link_fee !== undefined && map.voter_mobile_link_fee !== null && String(map.voter_mobile_link_fee).trim() !== '') {
      const parsed = Number(map.voter_mobile_link_fee);
      if (Number.isFinite(parsed) && parsed >= 0) fee = parsed;
    }

    const apiEnabled = map.voter_api_enabled === '1';
    const apiUrl = String(map.voter_api_url || '').trim();
    const hasApiKey = Boolean(String(map.voter_api_key || '').trim());

    const { results: requests } = await env.DB.prepare(`
      SELECT v.*, u.name AS user_name, u.email AS user_email
      FROM voter_mobile_links v
      LEFT JOIN users u ON u.id = v.user_id
      ORDER BY v.id DESC
      LIMIT 100
    `).all();

    return jsonResponse({
      success: true,
      fee,
      apiEnabled,
      apiUrl,
      hasApiKey,
      requests: requests || []
    });
  } catch (err) {
    console.error('Admin GET voter-mobile-link error:', err);
    return jsonResponse({ error: 'Failed to load voter mobile link data: ' + err.message }, 500);
  }
}

export async function onRequestPost({ request, env }) {
  try {
    const session = await getSession(request, env);
    if (!session || session.user_type !== 'admin') {
      return jsonResponse({ error: 'Unauthorized' }, 401);
    }

    await ensureVoterMobileLinksTable(env);

    const body = await request.json().catch(() => ({}));
    const action = String(body.action || '').trim();

    if (action === 'save_settings') {
      const fee = Number(body.fee);
      if (!Number.isFinite(fee) || fee < 0) {
        return jsonResponse({ error: 'Fee must be a valid non-negative number.' }, 400);
      }

      const apiEnabled = body.apiEnabled === true || body.apiEnabled === '1' || body.apiEnabled === 1;
      const apiUrl = String(body.apiUrl || '').trim();
      if (apiUrl && !apiUrl.startsWith('http://') && !apiUrl.startsWith('https://')) {
        return jsonResponse({ error: 'API URL must start with http:// or https://' }, 400);
      }

      const apiKey = String(body.apiKey || '').trim();

      await upsertSetting(env, 'voter_mobile_link_fee', fee.toFixed(2));
      await upsertSetting(env, 'voter_api_enabled', apiEnabled ? '1' : '0');
      await upsertSetting(env, 'voter_api_url', apiUrl);
      if (apiKey) {
        await upsertSetting(env, 'voter_api_key', apiKey);
      }

      return jsonResponse({
        success: true,
        fee,
        apiEnabled,
        apiUrl
      });
    }

    if (action === 'complete' || action === 'reject') {
      const id = Number(body.id);
      if (!id) {
        return jsonResponse({ error: 'Valid request ID is required.' }, 400);
      }

      const remarks = String(body.remarks || '').trim();
      const targetStatus = action === 'complete' ? 'completed' : 'rejected';

      const existing = await env.DB.prepare(
        'SELECT * FROM voter_mobile_links WHERE id = ?'
      ).bind(id).first();

      if (!existing) {
        return jsonResponse({ error: 'Request not found.' }, 404);
      }

      const updateRes = await env.DB.prepare(
        `UPDATE voter_mobile_links
         SET status = ?, admin_remarks = ?, completed_at = datetime('now')
         WHERE id = ? AND status = 'pending'`
      ).bind(targetStatus, remarks, id).run();

      const changed = updateRes?.meta?.changes > 0;
      if (!changed) {
        return jsonResponse({ error: 'Request is no longer pending.' }, 409);
      }

      let refunded = false;
      const feeAmount = Number(existing.fee_amount || 0);
      if (action === 'reject' && changed && feeAmount > 0) {
        const user = await env.DB.prepare(
          'SELECT id, wallet_balance FROM users WHERE id = ?'
        ).bind(existing.user_id).first();

        if (user) {
          const newBalance = Number(user.wallet_balance || 0) + feeAmount;
          await env.DB.prepare(
            'UPDATE users SET wallet_balance = ? WHERE id = ?'
          ).bind(newBalance, existing.user_id).run();

          await env.DB.prepare(`
            INSERT INTO wallet_transactions (user_id, type, amount, balance_after, reference_id, description, status)
            VALUES (?, 'credit', ?, ?, ?, ?, 'approved')
          `).bind(
            existing.user_id,
            feeAmount,
            newBalance,
            existing.epic_number || String(id),
            `Refund: Voter Mobile Link #${id} (${existing.epic_number || ''})`
          ).run();

          refunded = true;
        }
      }

      return jsonResponse({
        success: true,
        status: targetStatus,
        refunded
      });
    }

    return jsonResponse({ error: 'Invalid action.' }, 400);
  } catch (err) {
    console.error('Admin POST voter-mobile-link error:', err);
    return jsonResponse({ error: 'Failed to process action: ' + err.message }, 500);
  }
}
