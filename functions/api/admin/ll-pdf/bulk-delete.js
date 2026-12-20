import { getSession, jsonResponse } from '../../../utils.js';

export async function onRequestPost({ request, env }) {
  try {
    const session = await getSession(request, env);
    if (!session || session.user_type !== 'admin') {
      return jsonResponse({ error: 'Admin access required' }, 401);
    }

    const body = await request.json().catch(() => ({}));
    const mode = String(body.mode || '').trim().toLowerCase();
    const value = String(body.value || '').trim();
    const status = String(body.status || '').trim().toLowerCase();

    if (mode !== 'day' && mode !== 'month') {
      return jsonResponse({ error: 'Invalid mode. Use day or month.' }, 400);
    }

    if (mode === 'day' && !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      return jsonResponse({ error: 'Invalid date format. Expected YYYY-MM-DD.' }, 400);
    }
    if (mode === 'month' && !/^\d{4}-\d{2}$/.test(value)) {
      return jsonResponse({ error: 'Invalid month format. Expected YYYY-MM.' }, 400);
    }

    const conditions = [mode === 'day' ? 'substr(created_at, 1, 10) = ?' : 'substr(created_at, 1, 7) = ?'];
    const params = [value];

    if (['pending', 'completed', 'rejected'].includes(status)) {
      conditions.push('status = ?');
      params.push(status);
    }

    const whereClause = `WHERE ${conditions.join(' AND ')}`;

    if (env.UPLOADS) {
      const { results: rows } = await env.DB.prepare(
        `SELECT pdf_url FROM ll_pdf_requests ${whereClause} AND pdf_url IS NOT NULL AND pdf_url != ''`
      ).bind(...params).all();

      for (const row of rows || []) {
        if (row.pdf_url && row.pdf_url.startsWith('/api/files/')) {
          try {
            await env.UPLOADS.delete(row.pdf_url.replace('/api/files/', ''));
          } catch (e) {}
        }
      }
    }

    const result = await env.DB.prepare(`DELETE FROM ll_pdf_requests ${whereClause}`).bind(...params).run();

    return jsonResponse({
      success: true,
      deleted: result.meta ? result.meta.changes : 0,
      mode,
      value
    });
  } catch (err) {
    console.error('LL PDF bulk delete error:', err);
    return jsonResponse({ error: 'Bulk delete failed: ' + err.message }, 500);
  }
}
