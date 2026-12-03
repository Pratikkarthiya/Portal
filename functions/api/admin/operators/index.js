import { getSession, jsonResponse, ensureOperatorsTable } from '../../../utils.js';

export async function onRequestGet({ request, env }) {
  const session = await getSession(request, env);
  if (!session || session.user_type !== 'admin') {
    return jsonResponse({ error: 'Admin access required' }, 401);
  }

  await ensureOperatorsTable(env);
  const { results } = await env.DB.prepare(
    'SELECT id, name, username, is_active, created_at FROM operators ORDER BY id DESC'
  ).all();

  return jsonResponse({ success: true, operators: results || [] });
}

export async function onRequestPost({ request, env }) {
  const session = await getSession(request, env);
  if (!session || session.user_type !== 'admin') {
    return jsonResponse({ error: 'Admin access required' }, 401);
  }

  await ensureOperatorsTable(env);
  const body = await request.json().catch(() => ({}));
  const name = String(body.name || '').trim();
  const username = String(body.username || '').trim();
  const password = String(body.password || '');

  if (!name || !username || !password) {
    return jsonResponse({ error: 'Name, username, and password are required.' }, 400);
  }
  if (username.toLowerCase() === 'pratik' || username.toLowerCase() === 'admin') {
    return jsonResponse({ error: 'Reserved username. Choose another operator username.' }, 400);
  }
  if (password.length < 4) {
    return jsonResponse({ error: 'Password must be at least 4 characters.' }, 400);
  }

  const existing = await env.DB.prepare('SELECT id FROM operators WHERE LOWER(username) = LOWER(?)')
    .bind(username).first();
  if (existing) {
    return jsonResponse({ error: 'Operator username already exists.' }, 409);
  }

  const res = await env.DB.prepare(
    'INSERT INTO operators (name, username, password, is_active) VALUES (?, ?, ?, 1)'
  ).bind(name, username, password).run();

  return jsonResponse({
    success: true,
    operatorId: res.meta ? res.meta.last_row_id : null,
    message: `Operator "${username}" created! They can log in at /admin/login.`
  });
}
