import { getSession, jsonResponse } from '../../utils.js';

async function ensureTgBotTables(env) {
  if (!env?.DB) return;
  try {
    await env.DB.prepare(`
      CREATE TABLE IF NOT EXISTS tg_pdf_users (
        chat_id TEXT PRIMARY KEY,
        username TEXT DEFAULT '',
        first_name TEXT DEFAULT '',
        free_used INTEGER DEFAULT 0,
        plan_status TEXT DEFAULT 'free',
        plan_expires_at DATETIME,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `).run();
  } catch (e) {}

  try {
    await env.DB.prepare(`
      CREATE TABLE IF NOT EXISTS tg_plan_requests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id TEXT NOT NULL,
        username TEXT DEFAULT '',
        first_name TEXT DEFAULT '',
        utr_number TEXT DEFAULT '',
        photo_file_id TEXT DEFAULT '',
        status TEXT DEFAULT 'pending',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        reviewed_at DATETIME
      )
    `).run();
  } catch (e) {}
}

async function sendTelegramMessage(botToken, chatId, text) {
  if (!botToken || !chatId) return;
  await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text,
    }),
  });
}

export async function onRequestGet({ request, env }) {
  const session = await getSession(request, env);
  if (!session) return jsonResponse({ error: 'Unauthorized' }, 401);
  if (session.user_type !== 'admin') return jsonResponse({ error: 'Forbidden' }, 403);

  await ensureTgBotTables(env);

  const { results: requests } = await env.DB.prepare(
    'SELECT * FROM tg_plan_requests ORDER BY id DESC LIMIT 100'
  ).all();

  const { results: users } = await env.DB.prepare(
    'SELECT * FROM tg_pdf_users ORDER BY created_at DESC LIMIT 100'
  ).all();

  return jsonResponse({ success: true, requests: requests || [], users: users || [] });
}

export async function onRequestPost({ request, env }) {
  const session = await getSession(request, env);
  if (!session) return jsonResponse({ error: 'Unauthorized' }, 401);
  if (session.user_type !== 'admin') return jsonResponse({ error: 'Forbidden' }, 403);

  await ensureTgBotTables(env);

  let body;
  try {
    body = await request.json();
  } catch (e) {
    return jsonResponse({ error: 'Invalid JSON body' }, 400);
  }

  const { id, action } = body || {};
  if (!id || (action !== 'approve' && action !== 'reject')) {
    return jsonResponse({ error: 'Valid id and action (approve|reject) required' }, 400);
  }

  const req = await env.DB.prepare(
    'SELECT * FROM tg_plan_requests WHERE id = ?'
  ).bind(id).first();

  if (!req) {
    return jsonResponse({ error: 'Request not found' }, 404);
  }

  if (action === 'approve') {
    await env.DB.prepare(
      "UPDATE tg_plan_requests SET status = 'approved', reviewed_at = datetime('now') WHERE id = ?"
    ).bind(id).run();

    await env.DB.prepare(
      "UPDATE tg_pdf_users SET plan_status = 'active' WHERE chat_id = ?"
    ).bind(req.chat_id).run();

    try {
      await sendTelegramMessage(
        env.LL_PDF_BOT_TOKEN,
        req.chat_id,
        '✅ Your plan upgrade has been APPROVED! You can now send approved Application Numbers to fetch LL PDFs anytime.'
      );
    } catch (e) {}
  } else {
    await env.DB.prepare(
      "UPDATE tg_plan_requests SET status = 'rejected', reviewed_at = datetime('now') WHERE id = ?"
    ).bind(id).run();

    try {
      await sendTelegramMessage(
        env.LL_PDF_BOT_TOKEN,
        req.chat_id,
        '❌ Your plan upgrade payment could not be verified. Please contact support or send /upgrade to try again.'
      );
    } catch (e) {}
  }

  return jsonResponse({
    success: true,
    status: action === 'approve' ? 'approved' : 'rejected',
  });
}
