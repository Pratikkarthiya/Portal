import { getSession, jsonResponse, getPortalShutdownState, getPortalNoticeState, getRegistrationState, ensureOperatorsTable, getUpiConfig, getPhotoRequirementState } from '../../utils.js';

export async function onRequestGet({ request, env }) {
  const [session, shutdown, notice, regState, upiConfig, photoState] = await Promise.all([
    getSession(request, env),
    getPortalShutdownState(env),
    getPortalNoticeState(env),
    getRegistrationState(env),
    getUpiConfig(env),
    getPhotoRequirementState(env)
  ]);

  if (!session) {
    return jsonResponse({
      loggedIn: false,
      portalShutdown: shutdown.isShutdown,
      shutdownMessage: shutdown.message,
      registrationStopped: regState.isStopped,
      registrationMessage: regState.message,
      photoOptional: photoState.photoOptional,
      portalNotice: notice
    });
  }

  if (session.user_type === 'admin') {
    return jsonResponse({
      loggedIn: true,
      userType: 'admin',
      upiConfig,
      portalShutdown: shutdown.isShutdown,
      shutdownMessage: shutdown.message,
      registrationStopped: regState.isStopped,
      registrationMessage: regState.message,
      photoOptional: photoState.photoOptional,
      portalNotice: notice
    });
  }

  if (session.user_type === 'operator') {
    await ensureOperatorsTable(env);
    const operator = await env.DB.prepare('SELECT id, name, username, is_active, created_at FROM operators WHERE id = ?')
      .bind(session.user_id).first();
    if (!operator || operator.is_active === 0) {
      return jsonResponse({ loggedIn: false });
    }
    return jsonResponse({
      loggedIn: true,
      userType: 'operator',
      operator,
      portalShutdown: shutdown.isShutdown,
      shutdownMessage: shutdown.message,
      registrationStopped: regState.isStopped,
      registrationMessage: regState.message,
      photoOptional: photoState.photoOptional,
      portalNotice: notice
    });
  }

  const user = await env.DB.prepare('SELECT id, name, email, application_fee, ll_pdf_fee, wallet_balance, telegram_chat_id, created_at FROM users WHERE id = ?').bind(session.user_id).first();
  return jsonResponse({
    loggedIn: true,
    userType: 'user',
    user,
    upiConfig,
    portalShutdown: shutdown.isShutdown,
    shutdownMessage: shutdown.message,
    registrationStopped: regState.isStopped,
    registrationMessage: regState.message,
    photoOptional: photoState.photoOptional,
    portalNotice: notice
  });
}
