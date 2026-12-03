import { getSession, jsonResponse, ensureOperatorsTable } from '../../../utils.js';

export async function onRequestDelete({ request, params, env }) {
  const session = await getSession(request, env);
  if (!session || session.user_type !== 'admin') {
    return jsonResponse({ error: 'Admin access required' }, 401);
  }

  await ensureOperatorsTable(env);
  const opId = params.id;
  await env.DB.prepare('DELETE FROM sessions WHERE user_id = ? AND user_type = "operator"').bind(opId).run();
  await env.DB.prepare('DELETE FROM operators WHERE id = ?').bind(opId).run();

  return jsonResponse({ success: true, message: 'Operator ID deleted.' });
}
