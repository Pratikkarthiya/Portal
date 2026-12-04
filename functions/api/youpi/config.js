import { getSession, jsonResponse, getUpiConfig } from '../../utils.js';

export async function onRequestGet({ request, env }) {
  const session = await getSession(request, env);
  if (!session || session.user_type !== 'user') {
    return jsonResponse({ error: 'Please log in first' }, 401);
  }

  const [user, upi] = await Promise.all([
    env.DB.prepare('SELECT application_fee FROM users WHERE id = ?').bind(session.user_id).first(),
    getUpiConfig(env)
  ]);
  const fee = user && user.application_fee ? user.application_fee : 200.00;

  return jsonResponse({
    vpa: upi.vpa,
    merchantName: upi.merchantName,
    amount: fee,
    verificationMode: 'MANUAL_UTR'
  });
}
