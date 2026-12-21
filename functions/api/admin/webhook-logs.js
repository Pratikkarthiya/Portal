import { getSession, jsonResponse } from '../../utils.js';

export async function onRequestGet({ request, env }) {
  const session = await getSession(request, env);
  if (!session) {
    return jsonResponse({ error: 'Unauthorized' }, 401);
  }
  if (session.user_type !== 'admin') {
    return jsonResponse({ error: 'Forbidden' }, 403);
  }

  try {
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS webhook_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, application_id INTEGER, application_number TEXT, target_url TEXT, http_status INTEGER, status TEXT DEFAULT 'sent', error_message TEXT DEFAULT '', created_at DATETIME DEFAULT CURRENT_TIMESTAMP)`).run();

    const { results } = await env.DB.prepare(`SELECT id, application_id, application_number, target_url, http_status, status, error_message, created_at FROM webhook_logs ORDER BY id DESC LIMIT 100`).all();

    return jsonResponse({ success: true, logs: results || [] });
  } catch (e) {
    return jsonResponse({ success: false, error: String(e?.message || e || 'Failed to load webhook logs') }, 500);
  }
}
