import { getSession, jsonResponse } from '../../../utils.js';

export async function onRequestGet({ request, env }) {
  const session = await getSession(request, env);
  if (!session || session.user_type !== 'admin') {
    return jsonResponse({ error: 'Admin access required' }, 401);
  }

  let defaultApplicationFee = 50.00;
  try {
    const row = await env.DB.prepare(
      'SELECT value FROM system_settings WHERE key = ?'
    ).bind('default_application_fee').first();
    const parsed = parseFloat(row?.value);
    if (Number.isFinite(parsed) && parsed > 0) {
      defaultApplicationFee = parsed;
    }
  } catch (e) {}

  return jsonResponse({ success: true, rate: defaultApplicationFee, defaultRate: defaultApplicationFee, defaultApplicationFee });
}

export async function onRequestPost({ request, env }) {
  const session = await getSession(request, env);
  if (!session || session.user_type !== 'admin') {
    return jsonResponse({ error: 'Admin access required' }, 401);
  }

  const body = await request.json().catch(() => ({}));
  const rate = parseFloat(body.rate ?? body.defaultRate ?? body.defaultApplicationFee);
  if (!Number.isFinite(rate) || rate <= 0) {
    return jsonResponse({ error: 'Please enter a valid positive number greater than 0.' }, 400);
  }

  const value = rate.toFixed(2);
  await env.DB.prepare(
    'INSERT INTO system_settings (key, value, updated_at) VALUES (?, ?, datetime("now")) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'
  ).bind('default_application_fee', value).run();

  return jsonResponse({ success: true, rate: parseFloat(value), defaultRate: parseFloat(value), defaultApplicationFee: parseFloat(value) });
}
