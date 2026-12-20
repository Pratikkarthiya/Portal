import { getSession, jsonResponse } from '../../../utils.js';

export async function onRequestPost({ request, env }) {
  const session = await getSession(request, env);
  if (!session) {
    return jsonResponse({ error: 'Authentication required' }, 401);
  }
  if (session.user_type !== 'admin') {
    return jsonResponse({ error: 'Admin access required' }, 403);
  }

  let body;
  try {
    body = await request.json();
  } catch (e) {
    return jsonResponse({ error: 'Invalid JSON body' }, 400);
  }

  const { mode, value, status } = body || {};

  if (mode !== 'day' && mode !== 'month') {
    return jsonResponse({ error: 'Invalid mode. Must be "day" or "month".' }, 400);
  }

  if (typeof value !== 'string') {
    return jsonResponse({ error: 'Invalid value.' }, 400);
  }

  if (mode === 'day' && !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return jsonResponse({ error: 'Invalid day value. Expected YYYY-MM-DD.' }, 400);
  }

  if (mode === 'month' && !/^\d{4}-\d{2}$/.test(value)) {
    return jsonResponse({ error: 'Invalid month value. Expected YYYY-MM.' }, 400);
  }

  let whereClause = mode === 'day'
    ? 'WHERE substr(submitted_at, 1, 10) = ?'
    : 'WHERE substr(submitted_at, 1, 7) = ?';
  const params = [value];

  const allowedStatuses = ['pending', 'approved', 'rejected'];
  if (status && allowedStatuses.includes(status)) {
    whereClause += ' AND status = ?';
    params.push(status);
  }
  whereClause += " AND payment_status = 'paid'";
  
  try {
    if (env.UPLOADS) {
      const { results: rows } = await env.DB.prepare(
        `SELECT photo_url, payment_screenshot_url, result_photo_url FROM applications ${whereClause}`
      ).bind(...params).all();

      for (const row of (rows || [])) {
        for (const field of ['photo_url', 'payment_screenshot_url', 'result_photo_url']) {
          const url = row[field];
          if (url && url.startsWith('/api/files/')) {
            try {
              await env.UPLOADS.delete(url.replace('/api/files/', ''));
            } catch (e) {}
          }
        }
      }
    }
  } catch (e) {}

  const result = await env.DB.prepare(
    `DELETE FROM applications ${whereClause}`
  ).bind(...params).run();

  return jsonResponse({
    success: true,
    deleted: result.meta ? result.meta.changes : 0,
    mode,
    value,
    paidOnly: true
  });
}
