import { DOC_CONFIGS, handleDocAdminUpdate, handleDocAdminDelete } from '../../../doc-pdf-helper.js';

export async function onRequestPut({ request, params, env }) {
  return handleDocAdminUpdate(request, env, params, DOC_CONFIGS.voter);
}

export async function onRequestDelete({ request, params, env }) {
  return handleDocAdminDelete(request, env, params, DOC_CONFIGS.voter);
}
