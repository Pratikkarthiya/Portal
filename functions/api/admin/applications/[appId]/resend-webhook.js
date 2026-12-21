import { getSession, jsonResponse } from '../../../../utils.js';

function isDisallowedUrl(urlString) {
  try {
    const parsed = new URL(urlString);

    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return {
        invalid: true,
        reason: 'Webhook URL must start with http:// or https://'
      };
    }

    if (!parsed.hostname) {
      return {
        invalid: true,
        reason: 'Invalid webhook hostname'
      };
    }

    return { invalid: false };
  } catch {
    return {
      invalid: true,
      reason: 'Please enter a valid webhook URL'
    };
  }
}

export async function onRequestPost({ request, env, params }) {
  const session = await getSession(request, env);

  if (!session || session.user_type !== 'admin') {
    return jsonResponse({ error: 'Admin access required' }, 401);
  }

  const appId = params.appId;

  if (!appId) {
    return jsonResponse({ error: 'Missing application ID' }, 400);
  }

  try {
    const app = await env.DB.prepare(
      `SELECT id, user_id, application_number, date_of_birth,
       state, payment_status, submitted_at
       FROM applications WHERE id = ?`
    ).bind(appId).first();

    if (!app) {
      return jsonResponse({ error: 'Application not found' }, 404);
    }

    const { results: settingsRows } = await env.DB.prepare(
      `SELECT key, value FROM system_settings
       WHERE key IN (
         'application_webhook_url',
         'application_webhook_key'
       )`
    ).all();

    const settings = {};

    for (const row of settingsRows || []) {
      settings[row.key] = row.value;
    }

    const webhookUrl = String(
      settings.application_webhook_url || ''
    ).trim();

    const webhookKey = String(
      settings.application_webhook_key || ''
    ).trim();

    if (!webhookUrl) {
      return jsonResponse({
        error: 'Webhook URL is not configured'
      }, 400);
    }

    const urlCheck = isDisallowedUrl(webhookUrl);

    if (urlCheck.invalid) {
      return jsonResponse({
        error: urlCheck.reason
      }, 400);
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

    const headers = {
      'Content-Type': 'application/json'
    };

    if (webhookKey) {
  headers['ApiKey'] = webhookKey;
}

    const controller = new AbortController();

    const timeoutId = setTimeout(
      () => controller.abort(),
      10000
    );

    let httpStatus = null;
    let deliveryStatus = 'failed';
    let errorMessage = '';

    try {
      const response = await fetch(webhookUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
        redirect: 'manual'
      });

      httpStatus = response.status;

const responseText = await response.text();

if (response.ok) {
  deliveryStatus = 'sent';
} else {
  deliveryStatus = 'failed';

  errorMessage =
    `HTTP ${response.status}: ${responseText.slice(0, 1000)}`;
}

    } catch (fetchErr) {
      if (fetchErr?.name === 'AbortError') {
        errorMessage = 'Webhook request timed out after 10000ms';
      } else {
        errorMessage = String(
          fetchErr?.message || 'Webhook delivery failed'
        );
      }
    } finally {
      clearTimeout(timeoutId);
    }

    await env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS webhook_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        application_id INTEGER,
        application_number TEXT,
        target_url TEXT,
        http_status INTEGER,
        status TEXT DEFAULT 'sent',
        error_message TEXT DEFAULT '',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )`
    ).run();

    await env.DB.prepare(
      `INSERT INTO webhook_logs
       (application_id, application_number, target_url,
        http_status, status, error_message)
       VALUES (?, ?, ?, ?, ?, ?)`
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
    return jsonResponse({
      success: false,
      error: String(e?.message || 'Failed to resend webhook')
    }, 500);
  }
}
