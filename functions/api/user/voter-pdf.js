import { DOC_CONFIGS, handleDocUserGet, handleDocUserPost } from '../../doc-pdf-helper.js';

export async function onRequestGet({ request, env }) {
  return handleDocUserGet(request, env, DOC_CONFIGS.voter);
}

export async function onRequestPost({ request, env }) {
  return handleDocUserPost(request, env, DOC_CONFIGS.voter);
}
