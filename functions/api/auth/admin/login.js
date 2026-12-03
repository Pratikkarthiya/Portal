import { jsonResponse, ensureOperatorsTable } from '../../../utils.js';

export async function onRequestPost({ request, env }) {
  const { username, password } = await request.json();

  if (!username || !password) {
    return jsonResponse({ error: 'Username and password required' }, 400);
  }

  const cleanUser = String(username).trim();
  const cleanPass = String(password);

  // 1. Check Full Admin
  if (cleanUser === 'Pratik' && cleanPass === 'Pratik@6161') {
    const admin = await env.DB.prepare('SELECT id FROM admins WHERE username = ?').bind(cleanUser).first();
    if (admin) {
      const token = crypto.randomUUID();
      const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
      await env.DB.prepare(
        'INSERT INTO sessions (token, user_id, user_type, expires_at) VALUES (?, ?, "admin", ?)'
      ).bind(token, admin.id, expiresAt).run();

      return jsonResponse({
        success: true,
        userType: 'admin',
        redirectTo: '/admin',
        message: 'Admin login successful'
      }, 200, {
        'Set-Cookie': `session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400`
      });
    }
  }

  // 2. Check Operator (Application Reviewer Only)
  await ensureOperatorsTable(env);
  const operator = await env.DB.prepare(
    'SELECT id, name, username, password, is_active FROM operators WHERE LOWER(username) = LOWER(?)'
  ).bind(cleanUser).first();

  if (operator && operator.is_active !== 0 && operator.password === cleanPass) {
    const token = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    await env.DB.prepare(
      'INSERT INTO sessions (token, user_id, user_type, expires_at) VALUES (?, ?, "operator", ?)'
    ).bind(token, operator.id, expiresAt).run();

    return jsonResponse({
      success: true,
      userType: 'operator',
      redirectTo: '/operator',
      message: `Welcome, ${operator.name}!`
    }, 200, {
      'Set-Cookie': `session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400`
    });
  }

  return jsonResponse({ error: 'Invalid credentials' }, 401);
}
