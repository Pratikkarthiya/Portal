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

    if (action !== 'approve' && action !== 'reject') {
      return jsonResponse({ error: 'Invalid action. Must be approve or reject.' }, 400);
    }

    const tx = await env.DB.prepare(
      'SELECT * FROM wallet_transactions WHERE id = ?'
    ).bind(id).first();

    if (!tx) {
      return jsonResponse({ error: 'Transaction not found' }, 404);
    }

    if (tx.status !== 'pending') {
      return jsonResponse({ error: 'Transaction is not pending' }, 400);
    }

    if (action === 'approve') {
      await env.DB.prepare(
        'UPDATE users SET wallet_balance = COALESCE(wallet_balance, 0) + ? WHERE id = ?'
      ).bind(tx.amount, tx.user_id).run();

      const updatedUser = await env.DB.prepare(
        'SELECT wallet_balance FROM users WHERE id = ?'
      ).bind(tx.user_id).first();

      const newBalance = updatedUser ? updatedUser.wallet_balance : 0;

      await env.DB.prepare(
        "UPDATE wallet_transactions SET status = 'approved', balance_after = ? WHERE id = ?"
      ).bind(newBalance, id).run();

      return jsonResponse({ success: true, status: 'approved', newBalance });
    } else {
      await env.DB.prepare(
        "UPDATE wallet_transactions SET status = 'rejected' WHERE id = ?"
      ).bind(id).run();

      return jsonResponse({ success: true, status: 'rejected' });
    }
  } catch (err) {
    return jsonResponse({ error: err.message }, 500);
  }
}
