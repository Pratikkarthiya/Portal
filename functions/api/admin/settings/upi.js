import { getSession, jsonResponse, getUpiConfig } from '../../../utils.js';

export async function onRequestGet({ request, env }) {
  const session = await getSession(request, env);
  if (!session || session.user_type !== 'admin') {
    return jsonResponse({ error: 'Admin access required' }, 401);
  }
  const upi = await getUpiConfig(env);
  return jsonResponse({ success: true, vpa: upi.vpa, merchantName: upi.merchantName });
}

export async function onRequestPost({ request, env }) {
  const session = await getSession(request, env);
  if (!session || session.user_type !== 'admin') {
    return jsonResponse({ error: 'Admin access required' }, 401);
  }

  const body = await request.json().catch(() => ({}));
  const vpa = String(body.vpa || '').trim();
  const merchantName = String(body.merchantName || '').trim();

  if (!vpa || !vpa.includes('@')) {
    return jsonResponse({ error: 'Please enter a valid UPI ID (e.g. name@bank).' }, 400);
  }
  if (!merchantName || merchantName.length < 2) {
    return jsonResponse({ error: 'Please enter a valid Merchant Name.' }, 400);
  }

  await env.DB.prepare(
    'INSERT INTO system_settings (key, value, updated_at) VALUES (?, ?, datetime("now")) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'
  ).bind('upi_vpa', vpa).run();

  await env.DB.prepare(
    'INSERT INTO system_settings (key, value, updated_at) VALUES (?, ?, datetime("now")) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'
  ).bind('upi_merchant_name', merchantName).run();

  return jsonResponse({
    success: true,
    vpa,
    merchantName,
    message: `UPI Gateway updated to ${merchantName} (${vpa})`
  });
}
