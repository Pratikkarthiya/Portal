import { getSession, jsonResponse } from '../../../utils.js';

export async function onRequestGet({ request, env }) {
  const session = await getSession(request, env);
  if (!session || session.user_type !== 'admin') {
    return jsonResponse({ error: 'Admin access required' }, 401);
  }
  const row = await env.DB.prepare("SELECT value FROM system_settings WHERE key = 'gmail_sync_url'").first();
  return jsonResponse({
    success: true,
    url: row && row.value ? String(row.value).trim() : ''
  });
}

export async function onRequestPost({ request, env }) {
  const session = await getSession(request, env);
  if (!session || session.user_type !== 'admin') {
    return jsonResponse({ error: 'Admin access required' }, 401);
  }
  const body = await request.json().catch(() => ({}));
  const url = String(body.url || '').trim();

  if (url) {
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'https:') {
        return jsonResponse({ error: 'Apps Script Web App URL must start with https://' }, 400);
      }
      if (!parsed.hostname.endsWith('script.google.com') && !parsed.hostname.endsWith('script.googleusercontent.com')) {
        return jsonResponse({ error: 'URL must be a Google Apps Script Web App URL (https://script.google.com/...)' }, 400);
      }
    } catch {
      return jsonResponse({ error: 'Please enter a valid https://script.google.com/... URL' }, 400);
    }
  }

  await env.DB.prepare(
    'INSERT INTO system_settings (key, value, updated_at) VALUES (?, ?, datetime("now")) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'
  ).bind('gmail_sync_url', url).run();

  return jsonResponse({
    success: true,
    url,
    message: url ? 'Instant Gmail Web App URL saved!' : 'Instant Gmail Web App URL cleared.'
  });
}
