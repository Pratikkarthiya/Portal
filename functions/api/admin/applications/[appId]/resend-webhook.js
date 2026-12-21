import { getSession, jsonResponse } from '../../../../utils.js';

const DISALLOWED_DOMAINS = ['primeapi.site', 'prammeapi.site'];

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

export async function onRequestPost({ request, env, params }) {
  const session = await getSession(request, env);
  if (!session) {
    return jsonResponse({ error: 'Unauthorized' }, 401);
  }
  if (session.user_type !== 'admin') {
    return jsonResponse({ error: 'Forbidden' }, 403);
  }

  const appId = params.appId;
  if (!appId) {
    return jsonResponse({ error: 'Missing application ID' }, 400);
  }

  try {
    const app = await env.DB.prepare(
      'SELECT id, user_id, application_number, date_of_birth, state, payment_status, submitted_at FROM applications WHERE id = ?'
    ).bind(appId).first();

    if (!app) {
      return jsonResponse({ error: 'Application not found' }, 404);
    }

    const { results: settingsRows } = await env.DB.prepare(
      "SELECT key, value FROM system_settings WHERE key IN ('application_webhook_url', 'application_webhook_key')"
    ).all();

    const settings = {};
    for (const row of settingsRows || []) {
      settings[row.key] = row.value;
    }

    const webhookUrl = String(settings.application_webhook_url || '').trim();
    const webhookKey = String(settings.application_webhook_key || '').trim();

    if (!webhookUrl) {
      return jsonResponse({ error: 'Webhook URL is not configured' }, 400);
    }

    const urlCheck = isDisallowedUrl(webhookUrl);
    if (urlCheck.invalid) {
      return jsonResponse({ error: urlCheck.reason }, 400);
    }

    const payload = {
      event: 'application.submitted',
      application_id: app.id,
      application_number: app.application_number,
      date_of_birth: app.date_of_birth,
      state: app.state || '',
      payment_status: app.payment_status,
      user_id: app.user_id,
      submitted_at: app.submitted_at
    };

    const headers = { 'Content-Type': 'application/json' };
    if (webhookKey) {
      headers['X-Webhook-Key'] = webhookKey;
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 4000);

    let httpStatus = null;
    let deliveryStatus = 'failed';
    let errorMessage = '';

    try {
      const response = await fetch(webhookUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal
      });
      httpStatus = response.status;
      if (response.ok) {
        deliveryStatus = 'sent';
      } else {
        deliveryStatus = 'failed';
        errorMessage = `HTTP ${response.status} ${response.statusText || ''}`.trim();
      }
    } catch (fetchErr) {
      deliveryStatus = 'failed';
      if (fetchErr && fetchErr.name === 'AbortError') {
        errorMessage = 'Webhook request timed out after 4000ms';
      } else {
        errorMessage = String(fetchErr?.message || fetchErr || 'Webhook delivery failed');
      }
    } finally {
      clearTimeout(timeoutId);
    }

    await env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS webhook_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, application_id INTEGER, application_number TEXT, target_url TEXT, http_status INTEGER, status TEXT DEFAULT 'sent', error_message TEXT DEFAULT '', created_at DATETIME DEFAULT CURRENT_TIMESTAMP)`
    ).run();

    await env.DB.prepare(
      `INSERT INTO webhook_logs (application_id, application_number, target_url, http_status, status, error_message) VALUES (?, ?, ?, ?, ?, ?)`
    ).bind(
      app.id,
      app.application_number || '',
      webhookUrl,
      httpStatus,
      deliveryStatus,
      errorMessage
    ).run();

    return jsonResponse({
      success: deliveryStatus === 'sent',
      status: deliveryStatus,
      http_status: httpStatus,
      error_message: errorMessage
    });
  } catch (e) {
    return jsonResponse(
      { success: false, error: String(e?.message || e || 'Failed to resend webhook') },
      500
    );
  }
}
