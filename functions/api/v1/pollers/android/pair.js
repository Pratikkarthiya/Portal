import { getSession, jsonResponse } from '../../../../utils.js';
import { getAllowedObserverSecrets } from '../../../../payment-verifier.js';

export async function onRequestPost({ request, env }) {
  try {
    const secrets = await getAllowedObserverSecrets(env);
    if (secrets.length === 0) {
      return jsonResponse({
        error: 'No observer secret configured. Set OBSERVER_SECRET (or GMAIL_OBSERVER_SECRET / LL_WORKER_SECRET) in Cloudflare Pages first.'
      }, 400);
    }

    const body = await request.json().catch(() => ({}));
    const session = await getSession(request, env);
    const isAdminSession = Boolean(session && session.user_type === 'admin');

    const providedToken = String(
      body.enrollmentToken ||
      body.token ||
      body.key ||
      request.headers.get('X-Enrollment-Token') ||
      request.headers.get('X-Observer-Key') ||
      request.headers.get('X-Worker-Key') ||
      (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '') ||
      ''
    ).trim();

    if (!isAdminSession && (!providedToken || !secrets.includes(providedToken))) {
      return jsonResponse({ error: 'Invalid or missing enrollment token. Re-scan the latest QR code from Admin Console.' }, 401);
    }

    const deviceName = body.deviceName ? String(body.deviceName).replace(/[^a-zA-Z0-9_-]/g, '-') : 'ANDROID-PHONE';
    const deviceId = 'OBSERVER-' + deviceName.toUpperCase();

    return jsonResponse({
      paired: true,
      deviceId,
      signingKey: secrets[0],
      merchantId: '00000000-0000-0000-0000-000000000001'
    });
  } catch (err) {
    return jsonResponse({ error: 'Pairing failed: ' + err.message }, 500);
  }
}
