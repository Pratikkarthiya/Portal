import { DOC_CONFIGS, handleDocAdminList } from '../../../doc-pdf-helper.js';

export async function onRequestGet({ request, env }) {
  return handleDocAdminList(request, env, DOC_CONFIGS.voter);
}
