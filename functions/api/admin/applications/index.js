import { getSession, jsonResponse, ensureApplicationsReviewedByColumn } from '../../../utils.js';

export async function onRequestGet({ request, env }) {
  const session = await getSession(request, env);
  if (!session || !['admin', 'operator'].includes(session.user_type)) {
    return jsonResponse({ error: 'Admin or Operator access required' }, 401);
  }
  const isOperator = session.user_type === 'operator';
  await ensureApplicationsReviewedByColumn(env);

  // Lightweight query: Excludes massive Base64 strings from the JSON response
  // Images are served asynchronously and cached via /api/media/:appId/:type
  const { results: rawApps } = await env.DB.prepare(`
    SELECT a.id, a.user_id, a.application_number, a.date_of_birth, a.app_password, a.state,
           a.payment_status, a.payment_id, a.payment_amount, a.payment_method, a.paid_at,
           a.status, a.admin_remarks, a.submitted_at, a.reviewed_at, a.reviewed_by,
           (a.photo_url IS NOT NULL AND a.photo_url != '') AS has_photo,
           (a.payment_screenshot_url IS NOT NULL AND a.payment_screenshot_url != '') AS has_receipt,
           (a.result_photo_url IS NOT NULL AND a.result_photo_url != '') AS has_result,
           u.name as user_name, u.email as user_email, u.application_fee
    FROM applications a
    JOIN users u ON a.user_id = u.id
    ORDER BY a.submitted_at DESC LIMIT 100
  `).all();

  const webhookMap = new Map();
  const appIds = (rawApps || []).map(a => a.id).filter(Boolean);
  if (appIds.length > 0) {
    try {
      await env.DB.prepare(`CREATE TABLE IF NOT EXISTS webhook_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, application_id INTEGER, application_number TEXT, target_url TEXT, http_status INTEGER, status TEXT DEFAULT 'sent', error_message TEXT DEFAULT '', created_at DATETIME DEFAULT CURRENT_TIMESTAMP)`).run();
      const placeholders = appIds.map(() => '?').join(',');
      const { results: webhookRows } = await env.DB.prepare(
        `SELECT application_id, status, http_status, created_at FROM webhook_logs WHERE application_id IN (${placeholders}) ORDER BY id DESC`
      ).bind(...appIds).all();
      for (const row of webhookRows || []) {
        if (!webhookMap.has(row.application_id)) {
          webhookMap.set(row.application_id, row);
        }
      }
    } catch (_) {
      // Ignore if webhook_logs cannot be read/created
    }
  }

  const applications = (rawApps || []).map(a => {
    const wh = webhookMap.get(a.id);
    const base = {
      ...a,
      photo_url: a.has_photo ? `/api/media/${a.id}/photo` : '',
      payment_screenshot_url: (!isOperator && a.has_receipt) ? `/api/media/${a.id}/receipt` : '',
      result_photo_url: a.has_result ? `/api/media/${a.id}/result` : '',
      webhook_status: wh ? wh.status : null,
      webhook_http_status: wh ? wh.http_status : null
    };
    if (isOperator) {
      delete base.payment_id;
      delete base.payment_amount;
      delete base.payment_method;
      delete base.application_fee;
    }
    return base;
  });

  return jsonResponse({ applications });
}
