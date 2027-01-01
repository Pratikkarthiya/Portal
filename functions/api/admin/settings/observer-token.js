import { getSession, jsonResponse } from '../../../utils.js';
import { getAllowedObserverSecrets } from '../../../payment-verifier.js';

export async function onRequestGet({ request, env }) {
  const session = await getSession(request, env);
  if (!session || session.user_type !== 'admin') {
    return jsonResponse({ error: 'Admin access required' }, 401);
  }

  const secrets = await getAllowedObserverSecrets(env);
  if (secrets.length === 0) {
    return jsonResponse({
      success: false,
      error: 'No observer secret configured. Set OBSERVER_SECRET or LL_WORKER_SECRET in Cloudflare Pages first.'
    }, 400);
  }

  return jsonResponse({
    success: true,
    enrollmentToken: secrets[0]
  });
}
