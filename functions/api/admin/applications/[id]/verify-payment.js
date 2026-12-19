import { getSession, jsonResponse } from '../../../../utils.js';

export async function onRequestPost(context) {
  const { request, env, params } = context;

  const session = await getSession(request, env);
  if (!session || session.user_type !== 'admin') {
    return jsonResponse({ error: 'Admin access required' }, 401);
  }

  try {
    const id = params.id;
    const { action } = await request.json();

    if (action === 'approve') {
      await env.DB.prepare(
        "UPDATE applications SET payment_status = 'paid', paid_at = datetime('now') WHERE id = ?"
      ).bind(id).run();

      return jsonResponse({ success: true, payment_status: 'paid' });
    } else if (action === 'reject') {
      await env.DB.prepare(
        "UPDATE applications SET payment_status = 'unpaid' WHERE id = ?"
      ).bind(id).run();

      return jsonResponse({ success: true, payment_status: 'unpaid' });
    } else {
      return jsonResponse({ error: 'Invalid action. Must be approve or reject.' }, 400);
    }
  } catch (err) {
    return jsonResponse({ error: err.message }, 500);
  }
}
