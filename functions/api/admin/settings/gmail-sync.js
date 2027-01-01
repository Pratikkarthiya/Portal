import { getSession, jsonResponse } from '../../../utils.js';
import { getAllowedObserverSecrets } from '../../../payment-verifier.js';

function isValidAppsScriptUrl(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' &&
      (parsed.hostname.endsWith('script.google.com') || parsed.hostname.endsWith('script.googleusercontent.com'));
  } catch {
    return false;
  }
}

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

  if (url && !isValidAppsScriptUrl(url)) {
    return jsonResponse({ error: 'URL must be a Google Apps Script Web App URL (https://script.google.com/macros/s/.../exec)' }, 400);
  }

  await env.DB.prepare(
    'INSERT INTO system_settings (key, value, updated_at) VALUES (?, ?, datetime("now")) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'
  ).bind('gmail_sync_url', url).run();

  let testResult = null;
  if (body.test && url) {
    const secrets = await getAllowedObserverSecrets(env);
    if (secrets.length === 0) {
      return jsonResponse({ success: false, error: 'Saved URL, but no OBSERVER_SECRET / LL_WORKER_SECRET is configured.' }, 400);
    }
    try {
      const testUrl = new URL(url);
      testUrl.searchParams.set('key', secrets[0]);
      const resp = await fetch(testUrl.toString(), { method: 'GET', redirect: 'follow' });
      const text = await resp.text().catch(() => '');
      let json = null;
      try { json = JSON.parse(text); } catch (e) {}
      if (!resp.ok || (json && json.ok === false)) {
        return jsonResponse({
          success: false,
          url,
          error: `Saved URL, but test failed (HTTP ${resp.status}): ${json && json.error ? json.error : text.slice(0, 140)}`
        }, 400);
      }
      testResult = json || { ok: true, status: resp.status };
    } catch (e) {
      return jsonResponse({ success: false, url, error: 'Saved URL, but test ping failed: ' + e.message }, 400);
    }
  }

  return jsonResponse({
    success: true,
    url,
    testResult,
    message: testResult
      ? `✅ Saved & connected! Checked ${testResult.checked ?? 0} unread email(s), matched ${testResult.matched ?? 0}.`
      : (url ? 'Instant Gmail Web App URL saved!' : 'Instant Gmail Web App URL cleared.')
  });
}
