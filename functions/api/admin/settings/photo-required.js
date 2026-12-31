import { getSession, jsonResponse, getPhotoRequirementState } from '../../../utils.js';

export async function onRequestGet({ request, env }) {
  const session = await getSession(request, env);
  if (!session || session.user_type !== 'admin') {
    return jsonResponse({ error: 'Admin access required' }, 401);
  }
  const state = await getPhotoRequirementState(env);
  return jsonResponse({
    success: true,
    photoOptional: state.photoOptional
  });
}

export async function onRequestPost({ request, env }) {
  const session = await getSession(request, env);
  if (!session || session.user_type !== 'admin') {
    return jsonResponse({ error: 'Admin access required' }, 401);
  }

  const body = await request.json().catch(() => ({}));
  const photoOptional = !!body.photoOptional;

  await env.DB.prepare(
    'INSERT INTO system_settings (key, value, updated_at) VALUES (?, ?, datetime("now")) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'
  ).bind('photo_optional', photoOptional ? '1' : '0').run();

  return jsonResponse({
    success: true,
    photoOptional,
    statusText: photoOptional
      ? 'Photo upload is now OPTIONAL for new applications.'
      : 'Photo upload is now REQUIRED for new applications.'
  });
}
