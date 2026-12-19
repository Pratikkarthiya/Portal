import { getSession, jsonResponse, sendTelegramAlert, escapeTgHtml } from '../../utils.js';

async function ensureSupportMessagesTable(env) {
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS support_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      subject TEXT DEFAULT 'General Help',
      message TEXT NOT NULL,
      admin_reply TEXT DEFAULT '',
      status TEXT DEFAULT 'open',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      replied_at DATETIME
    )
  `).run();
}

export async function onRequestGet({ request, env }) {
  try {
    const session = await getSession(request, env);
    if (!session || session.user_type !== 'user') {
      return jsonResponse({ error: 'Please log in first' }, 401);
    }

    await ensureSupportMessagesTable(env);

    const { results } = await env.DB.prepare(
      `SELECT id, user_id, subject, message, admin_reply, status, created_at, replied_at
       FROM support_messages
       WHERE user_id = ?
       ORDER BY id DESC
       LIMIT 50`
    ).bind(session.user_id).all();

    return jsonResponse({
      success: true,
      messages: results || []
    });
  } catch (err) {
    console.error('GET /api/user/support error:', err);
    return jsonResponse({ error: 'Failed to load support messages' }, 500);
  }
}

export async function onRequestPost({ request, env }) {
  try {
    const session = await getSession(request, env);
    if (!session || session.user_type !== 'user') {
      return jsonResponse({ error: 'Please log in first' }, 401);
    }

    await ensureSupportMessagesTable(env);

    const body = await request.json().catch(() => ({}));
    const subject = String(body.subject || 'General Help').trim() || 'General Help';
    const message = String(body.message || '').trim();

    if (message.length < 3) {
      return jsonResponse({ error: 'Please enter a message of at least 3 characters.' }, 400);
    }

    const result = await env.DB.prepare(
      `INSERT INTO support_messages (user_id, subject, message, status)
       VALUES (?, ?, ?, 'open')`
    ).bind(session.user_id, subject, message).run();

    try {
      const user = await env.DB.prepare(
        'SELECT name, email FROM users WHERE id = ?'
      ).bind(session.user_id).first();
      const userName = user?.name || 'User';
      const userEmail = user?.email || `ID #${session.user_id}`;
      const alertHtml =
        `<b>New Help / Support Message</b>\n` +
        `<b>From:</b> ${escapeTgHtml(userName)} (${escapeTgHtml(userEmail)})\n` +
        `<b>Subject:</b> ${escapeTgHtml(subject)}\n` +
        `<b>Message:</b> ${escapeTgHtml(message)}`;
      await sendTelegramAlert(env, alertHtml);
    } catch (tgErr) {
      console.warn('Support Telegram alert failed:', tgErr);
    }

    return jsonResponse({
      success: true,
      id: result?.meta?.last_row_id || null,
      message: 'Your help message has been sent! Admin will reply soon.'
    });
  } catch (err) {
    console.error('POST /api/user/support error:', err);
    return jsonResponse({ error: 'Failed to send support message' }, 500);
  }
}
