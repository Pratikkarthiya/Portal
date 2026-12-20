import { getSession, jsonResponse } from '../../utils.js';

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

async function handleUpdate(request, env) {
  const session = await getSession(request, env);
  if (!session || session.user_type !== 'admin') {
    return jsonResponse({ error: 'Admin access required' }, 403);
  }

  await ensureSupportMessagesTable(env);

  const body = await request.json().catch(() => ({}));
  const id = Number(body.id);
  const adminReply = body.admin_reply !== undefined ? String(body.admin_reply).trim() : null;
  let status = String(body.status || '').trim().toLowerCase();

  if (!id || !Number.isInteger(id)) {
    return jsonResponse({ error: 'Valid message id is required' }, 400);
  }

  const existing = await env.DB.prepare(
    'SELECT id, admin_reply, status FROM support_messages WHERE id = ?'
  ).bind(id).first();

  if (!existing) {
    return jsonResponse({ error: 'Support message not found' }, 404);
  }

  if (status === 'closed') {
    await env.DB.prepare('DELETE FROM support_messages WHERE id = ?').bind(id).run();
    return jsonResponse({ success: true, deleted: true, id });
  }

  const nextReply = adminReply !== null ? adminReply : (existing.admin_reply || '');
  if (!status || !['open', 'replied', 'closed'].includes(status)) {
    status = nextReply ? 'replied' : existing.status || 'open';
  }

  await env.DB.prepare(
    `UPDATE support_messages
     SET admin_reply = ?, status = ?, replied_at = datetime('now')
     WHERE id = ?`
  ).bind(nextReply, status, id).run();

  return jsonResponse({
    success: true,
    id,
    admin_reply: nextReply,
    status,
    message: status === 'closed' ? 'Message marked as closed.' : 'Reply saved successfully.'
  });
}

export async function onRequestGet({ request, env }) {
  try {
    const session = await getSession(request, env);
    if (!session || session.user_type !== 'admin') {
      return jsonResponse({ error: 'Admin access required' }, 403);
    }

    await ensureSupportMessagesTable(env);

    const { results } = await env.DB.prepare(
      `SELECT sm.id, sm.user_id, sm.subject, sm.message, sm.admin_reply, sm.status, sm.created_at, sm.replied_at,
              u.name AS user_name, u.email AS user_email
       FROM support_messages sm
       LEFT JOIN users u ON u.id = sm.user_id
       ORDER BY sm.id DESC
       LIMIT 100`
    ).all();

    return jsonResponse({
      success: true,
      messages: results || []
    });
  } catch (err) {
    console.error('GET /api/admin/support error:', err);
    return jsonResponse({ error: 'Failed to load support messages' }, 500);
  }
}

export async function onRequestPost({ request, env }) {
  try {
    return await handleUpdate(request, env);
  } catch (err) {
    console.error('POST /api/admin/support error:', err);
    return jsonResponse({ error: 'Failed to update support message' }, 500);
  }
}

export async function onRequestPatch({ request, env }) {
  try {
    return await handleUpdate(request, env);
  } catch (err) {
    console.error('PATCH /api/admin/support error:', err);
    return jsonResponse({ error: 'Failed to update support message' }, 500);
  }
}
