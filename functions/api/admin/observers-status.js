import { getSession, jsonResponse } from '../../utils.js';
import { ensureBankEventsTable, getAllowedObserverSecrets } from '../../payment-verifier.js';

export async function onRequestGet({ request, env }) {
  const session = await getSession(request, env);
  if (!session || session.user_type !== 'admin') {
    return jsonResponse({ error: 'Admin access required' }, 401);
  }

  await ensureBankEventsTable(env);
  const secrets = await getAllowedObserverSecrets(env);

  const { results } = await env.DB.prepare(`
    SELECT COALESCE(NULLIF(source, ''), 'unknown') AS src,
           COUNT(*) AS total,
           MAX(created_at) AS last_at
    FROM bank_events
    GROUP BY src
  `).all();

  const stats = {
    gmail: { count: 0, lastAt: null, lastDebug: null },
    sms: { count: 0, lastAt: null, lastDebug: null },
    android: { count: 0, lastAt: null, lastDebug: null },
    unknown: { count: 0, lastAt: null, lastDebug: null }
  };

  for (const r of (results || [])) {
    const key = String(r.src || 'unknown').toLowerCase();
    if (!stats[key]) stats[key] = { count: 0, lastAt: null, lastDebug: null };
    stats[key].count = Number(r.total || 0);
    stats[key].lastAt = r.last_at || null;
  }

  try {
    const { results: dbgRows } = await env.DB.prepare(
      "SELECT key, value FROM system_settings WHERE key IN ('obs_debug_gmail', 'obs_debug_sms', 'obs_debug_android')"
    ).all();
    for (const d of (dbgRows || [])) {
      const src = String(d.key || '').replace('obs_debug_', '');
      if (stats[src] && d.value) {
        try { stats[src].lastDebug = JSON.parse(d.value); } catch (e) {}
      }
    }
  } catch (e) {}

  return jsonResponse({
    success: true,
    secretConfigured: secrets.length > 0,
    observers: stats
  });
}
