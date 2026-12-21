import { getSession, jsonResponse } from '../../../utils.js';

const DISALLOWED_DOMAINS = ['prammeapi.site'];

function isDisallowedUrl(urlString) {
  try {
    const parsed = new URL(urlString);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { invalid: true, reason: 'Webhook URL must start with http:// or https://' };
    }
    const hostname = parsed.hostname.toLowerCase();
    for (const domain of DISALLOWED_DOMAINS) {
      if (hostname === domain || hostname.endsWith('.' + domain)) {
        return { invalid: true, reason: `Domain ${domain} is not allowed for webhook URLs.` };
      }
    }
    return { invalid: false };
  } catch {
    return { invalid: true, reason: 'Please enter a valid webhook URL starting with http:// or https://' };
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

  const enabled = (await getSetting(env, 'application_webhook_enabled')) === '1';
  const url = await getSetting(env, 'application_webhook_url');
  const key = await getSetting(env, 'application_webhook_key');
  const statusEnabled = (await getSetting(env, 'status_check_webhook_enabled')) === '1';
  const statusUrl = await getSetting(env, 'status_check_webhook_url');
  const statusKey = await getSetting(env, 'status_check_webhook_key');
  const screenshotEnabled = (await getSetting(env, 'approval_screenshot_webhook_enabled')) === '1';
  const screenshotUrl = await getSetting(env, 'approval_screenshot_webhook_url');
  const screenshotKey = await getSetting(env, 'approval_screenshot_webhook_key');

  return jsonResponse({
    success: true,
    enabled,
    url: url || '',
    hasKey: Boolean(key),
    statusEnabled,
    statusUrl: statusUrl || '',
    hasStatusKey: Boolean(statusKey),
    screenshotEnabled,
    screenshotUrl: screenshotUrl || '',
    hasScreenshotKey: Boolean(screenshotKey)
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
  const clearKey = body.clearKey === true;

  const statusEnabled = !!body.statusEnabled;
  const statusUrl = String(body.statusUrl || '').trim();
  const statusApiKey = body.statusApiKey !== undefined ? String(body.statusApiKey).trim() : '';
  const clearStatusKey = body.clearStatusKey === true;

  const screenshotEnabled = !!body.screenshotEnabled;
  const screenshotUrl = String(body.screenshotUrl || '').trim();
  const screenshotApiKey = body.screenshotApiKey !== undefined ? String(body.screenshotApiKey).trim() : '';
  const clearScreenshotKey = body.clearScreenshotKey === true;

  const urlsToValidate = [
    { label: 'Submit Application webhook URL', value: url },
    { label: 'Status Check API URL', value: statusUrl },
    { label: 'Approval Screenshot API URL', value: screenshotUrl }
  ];

  for (const item of urlsToValidate) {
    if (!item.value) continue;
    if (!/^https?:\/\//i.test(item.value)) {
      return jsonResponse({ error: `${item.label} must start with http:// or https://` }, 400);
    }
    const check = isDisallowedUrl(item.value);
    if (check.invalid) {
      return jsonResponse({ error: `${item.label}: ${check.reason}` }, 400);
    }
  }

  await upsertSetting(env, 'application_webhook_enabled', enabled ? '1' : '0');
  await upsertSetting(env, 'application_webhook_url', url);
  await upsertSetting(env, 'status_check_webhook_enabled', statusEnabled ? '1' : '0');
  await upsertSetting(env, 'status_check_webhook_url', statusUrl);
  await upsertSetting(env, 'approval_screenshot_webhook_enabled', screenshotEnabled ? '1' : '0');
  await upsertSetting(env, 'approval_screenshot_webhook_url', screenshotUrl);

  if (clearKey) {
    await upsertSetting(env, 'application_webhook_key', '');
  } else if (apiKey.length > 0) {
    await upsertSetting(env, 'application_webhook_key', apiKey);
  }

  if (clearStatusKey) {
    await upsertSetting(env, 'status_check_webhook_key', '');
  } else if (statusApiKey.length > 0) {
    await upsertSetting(env, 'status_check_webhook_key', statusApiKey);
  }

  if (clearScreenshotKey) {
    await upsertSetting(env, 'approval_screenshot_webhook_key', '');
  } else if (screenshotApiKey.length > 0) {
    await upsertSetting(env, 'approval_screenshot_webhook_key', screenshotApiKey);
  }

  return jsonResponse({
    success: true,
    enabled,
    url,
    statusEnabled,
    statusUrl,
    screenshotEnabled,
    screenshotUrl
  });
}
