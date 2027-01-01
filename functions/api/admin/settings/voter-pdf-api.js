import { DOC_CONFIGS, handleDocAdminSettingsGet, handleDocAdminSettingsPost } from '../../../doc-pdf-helper.js';

export async function onRequestGet({ request, env }) {
  return handleDocAdminSettingsGet(request, env, DOC_CONFIGS.voter);
}

export async function onRequestPost({ request, env }) {
  return handleDocAdminSettingsPost(request, env, DOC_CONFIGS.voter);
}
