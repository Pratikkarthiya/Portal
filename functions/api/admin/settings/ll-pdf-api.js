import { getSession, jsonResponse } from '../../../utils.js';

const DISALLOWED_DOMAINS = ['primeapi.site', '1.allprinthub.in'];

function isDisallowedUrl(urlString) {
  try {
    const parsed = new URL(urlString);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { invalid: true, reason: 'API / Webhook URL must start with http:// or https://' };
    }
    const hostname = parsed.hostname.toLowerCase();
    for (const domain of DISALLOWED_DOMAINS) {
      if (hostname === domain || hostname.endsWith('.' + domain)) {
        return { invalid: true, reason: `Domain ${domain} is not allowed for LL PDF API / Webhook URLs.` };
      }
    }
    return { invalid: false };
  } catch {
    return { invalid: true, reason: 'Please enter a valid URL starting with http:// or https://' };
  }
}

async function getSetting(env, key) {
  const row = await env.DB.prepare(
    'SELECT value FROM system_settings WHERE key = ?'
  ).bind(key).first();
  return row ? row.value : '';
}

async function upsertSetting(env, key, value) {
  await env.DB.prepare(
    'INSERT INTO system_settings (key, value, updated_at) VALUES (?, ?, datetime("now")) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'
  ).bind(key, value).run();
}

export async function onRequestGet({ request, env }) {
  const session = await getSession(request, env);
  if (!session || session.user_type !== 'admin') {
    return jsonResponse({ error: 'Admin access required' }, 401);
  }

  const enabled = (await getSetting(env, 'll_pdf_api_enabled')) === '1';
  const url = await getSetting(env, 'll_pdf_api_url');
  const key = await getSetting(env, 'll_pdf_api_key');

  return jsonResponse({
    success: true,
    enabled,
    url: url || '',
    hasKey: Boolean(key)
  });
}

export async function onRequestPost({ request, env }) {
  const session = await getSession(request, env);
  if (!session || session.user_type !== 'admin') {
    return jsonResponse({ error: 'Admin access required' }, 401);
  }

  const body = await request.json().catch(() => ({}));
  const enabled = !!body.enabled;
  const url = String(body.url || '').trim();
  const apiKey = body.apiKey !== undefined ? String(body.apiKey).trim() : '';

  if (url) {
    if (!/^https?:\/\//i.test(url)) {
      return jsonResponse({ error: 'LL PDF API / Webhook URL must start with http:// or https://' }, 400);
    }
    const check = isDisallowedUrl(url);
    if (check.invalid) {
      return jsonResponse({ error: check.reason }, 400);
    }
  }

  await upsertSetting(env, 'll_pdf_api_enabled', enabled ? '1' : '0');
  await upsertSetting(env, 'll_pdf_api_url', url);

  if (apiKey.length > 0) {
    await upsertSetting(env, 'll_pdf_api_key', apiKey);
  }

  return jsonResponse({
    success: true,
    enabled,
    url
  });
}
