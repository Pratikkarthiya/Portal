import {
  getSession,
  jsonResponse,
  getPortalShutdownState,
  arrayBufferToBase64,
  sendTelegramAlert,
  sendTelegramToChat,
  escapeTgHtml
} from './utils.js';

export const DOC_CONFIGS = {
  rc: {
    key: 'rc',
    label: 'RC PDF',
    table: 'rc_pdf_requests',
    numberCol: 'rc_number',
    hasDob: false,
    feeSettingKey: 'rc_pdf_fee',
    apiEnabledKey: 'rc_pdf_api_enabled',
    apiUrlKey: 'rc_pdf_api_url',
    apiKeySetting: 'rc_pdf_api_key',
    apiKeyEnv: 'RC_PDF_API_KEY',
    defaultFee: 20.00,
    webhookEvent: 'rc_pdf.requested',
    filePrefix: 'rcpdf',
    userFeeCol: 'rc_pdf_fee'
  },
  dl: {
    key: 'dl',
    label: 'DL PDF',
    table: 'dl_pdf_requests',
    numberCol: 'dl_number',
    hasDob: true,
    feeSettingKey: 'dl_pdf_fee',
    apiEnabledKey: 'dl_pdf_api_enabled',
    apiUrlKey: 'dl_pdf_api_url',
    apiKeySetting: 'dl_pdf_api_key',
    apiKeyEnv: 'DL_PDF_API_KEY',
    defaultFee: 20.00,
    webhookEvent: 'dl_pdf.requested',
    filePrefix: 'dlpdf',
    userFeeCol: 'dl_pdf_fee'
  },
  voter: {
    key: 'voter',
    label: 'Voter PDF',
    table: 'voter_pdf_requests',
    numberCol: 'epic_number',
    hasDob: false,
    feeSettingKey: 'voter_pdf_fee',
    apiEnabledKey: 'voter_pdf_api_enabled',
    apiUrlKey: 'voter_pdf_api_url',
    apiKeySetting: 'voter_pdf_api_key',
    apiKeyEnv: 'VOTER_PDF_API_KEY',
    defaultFee: 20.00,
    webhookEvent: 'voter_pdf.requested',
    filePrefix: 'voterpdf',
    userFeeCol: 'voter_pdf_fee'
  }
};

export async function ensureDocTable(env, cfg) {
  if (cfg.hasDob) {
    await env.DB.prepare(`
      CREATE TABLE IF NOT EXISTS ${cfg.table} (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        ${cfg.numberCol} TEXT NOT NULL,
        date_of_birth TEXT DEFAULT '',
        fee_amount REAL NOT NULL DEFAULT 20.00,
        status TEXT DEFAULT 'pending',
        pdf_url TEXT DEFAULT '',
        pdf_url_v2 TEXT DEFAULT '',
        admin_remarks TEXT DEFAULT '',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        completed_at DATETIME
      )
    `).run();
  } else {
    await env.DB.prepare(`
      CREATE TABLE IF NOT EXISTS ${cfg.table} (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        ${cfg.numberCol} TEXT NOT NULL,
        fee_amount REAL NOT NULL DEFAULT 20.00,
        status TEXT DEFAULT 'pending',
        pdf_url TEXT DEFAULT '',
        pdf_url_v2 TEXT DEFAULT '',
        admin_remarks TEXT DEFAULT '',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        completed_at DATETIME
      )
    `).run();
  }
  try {
    await env.DB.prepare(`ALTER TABLE ${cfg.table} ADD COLUMN pdf_url_v2 TEXT DEFAULT ''`).run();
  } catch (e) {}
}

async function ensureUserFeeColumn(env, colName) {
  try {
    await env.DB.prepare(`ALTER TABLE users ADD COLUMN ${colName} REAL`).run();
  } catch (e) {}
}

async function getSetting(env, key) {
  const row = await env.DB.prepare('SELECT value FROM system_settings WHERE key = ?').bind(key).first();
  return row && row.value !== null && row.value !== undefined ? String(row.value) : '';
}

async function upsertSetting(env, key, value) {
  await env.DB.prepare(
    'INSERT INTO system_settings (key, value, updated_at) VALUES (?, ?, datetime("now")) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'
  ).bind(key, String(value)).run();
}

export async function getEffectiveDocFee(env, cfg, userId) {
  await ensureUserFeeColumn(env, cfg.userFeeCol);
  if (userId) {
    try {
      const row = await env.DB.prepare(`SELECT ${cfg.userFeeCol} AS fee FROM users WHERE id = ?`).bind(userId).first();
      if (row && row.fee !== null && row.fee !== undefined && String(row.fee).trim() !== '') {
        const parsed = Number(row.fee);
        if (Number.isFinite(parsed) && parsed >= 0) return parsed;
      }
    } catch (e) {}
  }
  const globalVal = await getSetting(env, cfg.feeSettingKey);
  if (globalVal.trim() !== '') {
    const parsed = Number(globalVal);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return cfg.defaultFee;
}

function isValidHttpUrl(urlString) {
  try {
    const parsed = new URL(urlString);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

async function savePdfBinary(env, cfg, buf) {
  if (env.UPLOADS) {
    const pdfKey = `${cfg.filePrefix}-${Date.now()}-${Math.round(Math.random() * 1e9)}.pdf`;
    await env.UPLOADS.put(pdfKey, buf, {
      httpMetadata: { contentType: 'application/pdf' }
    });
    return `/api/files/${pdfKey}`;
  }
  return `data:application/pdf;base64,${arrayBufferToBase64(buf)}`;
}

function isPdfBytes(buf, contentType) {
  if (!buf || !buf.byteLength) return false;
  if (String(contentType || '').toLowerCase().includes('application/pdf')) return true;
  const head = new Uint8Array(buf.slice(0, 5));
  return head.length >= 4 && head[0] === 0x25 && head[1] === 0x50 && head[2] === 0x44 && head[3] === 0x46;
}

async function tryPersistExternalPdf(env, cfg, externalUrl, suffix = 'v1') {
  if (!externalUrl || !isValidHttpUrl(externalUrl)) {
    return { storedUrl: externalUrl || '', pdfDataUriForTg: '' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const resp = await fetch(externalUrl, { method: 'GET', signal: controller.signal });
    if (!resp.ok) return { storedUrl: externalUrl, pdfDataUriForTg: '' };
    const ct = resp.headers.get('content-type') || '';
    const buf = await resp.arrayBuffer();
    if (!isPdfBytes(buf, ct)) return { storedUrl: externalUrl, pdfDataUriForTg: '' };

    let storedUrl = externalUrl;
    if (env.UPLOADS) {
      const pdfKey = `${cfg.filePrefix}-${suffix}-${Date.now()}-${Math.round(Math.random() * 1e9)}.pdf`;
      await env.UPLOADS.put(pdfKey, buf, {
        httpMetadata: { contentType: 'application/pdf' }
      });
      storedUrl = `/api/files/${pdfKey}`;
    } else if (buf.byteLength <= 1.2 * 1024 * 1024) {
      // Safe D1 row size limit when R2 is not bound
      storedUrl = `data:application/pdf;base64,${arrayBufferToBase64(buf)}`;
    }

    const pdfDataUriForTg = buf.byteLength <= 4 * 1024 * 1024
      ? `data:application/pdf;base64,${arrayBufferToBase64(buf)}`
      : '';
    return { storedUrl, pdfDataUriForTg };
  } catch (e) {
    return { storedUrl: externalUrl, pdfDataUriForTg: '' };
  } finally {
    clearTimeout(timer);
  }
}

function extractPdfFromJson(json) {
  const nested = json && typeof json.data === 'object' && json.data ? json.data : {};
  const pdfLinks = (json && typeof json.pdf_links === 'object' && json.pdf_links)
    ? json.pdf_links
    : (nested && typeof nested.pdf_links === 'object' && nested.pdf_links ? nested.pdf_links : {});

  const v1 = pdfLinks.v1 || pdfLinks.primary || (json && json.pdf_url_chip) || nested.pdf_url_chip || '';
  const v2 = pdfLinks.v2 || pdfLinks.secondary || (json && json.pdf_url_no_chip) || nested.pdf_url_no_chip || '';
  const holderName = String((json && (json.name || json.owner_name)) || nested.name || nested.owner_name || '').trim();
  const expiresSoon = Boolean(json && (json.links_expire_in_seconds || json.expires_in_seconds));

  const urlCandidate =
    v1 || v2 ||
    (json && (json.pdf_url || json.pdfUrl || json.download_url || json.downloadUrl || json.file_url || json.fileUrl || json.url || json.link)) ||
    (nested.pdf_url || nested.pdfUrl || nested.download_url || nested.downloadUrl || nested.file_url || nested.fileUrl || nested.url || nested.link) ||
    '';
  const urlCandidateV2 = (v1 && v2 && String(v2).trim() !== String(v1).trim() && isValidHttpUrl(String(v2).trim()))
    ? String(v2).trim()
    : '';
  const b64Candidate =
    (json && (json.pdf_base64 || json.pdfBase64 || json.base64 || (typeof json.pdf === 'string' ? json.pdf : ''))) ||
    (nested.pdf_base64 || nested.pdfBase64 || nested.base64 || (typeof nested.pdf === 'string' ? nested.pdf : '')) ||
    '';

  if (urlCandidate && isValidHttpUrl(String(urlCandidate).trim())) {
    return {
      pdfUrl: String(urlCandidate).trim(),
      pdfUrlV2: urlCandidateV2,
      pdfDataUriForTg: '',
      holderName,
      expiresSoon,
      isExternalUrl: true
    };
  }
  if (b64Candidate && String(b64Candidate).trim().length > 100) {
    const cleanB64 = String(b64Candidate).trim().replace(/^data:application\/pdf;base64,/i, '');
    const dataUri = `data:application/pdf;base64,${cleanB64}`;
    return {
      pdfUrl: dataUri,
      pdfUrlV2: '',
      pdfDataUriForTg: cleanB64.length <= 5.5 * 1024 * 1024 ? dataUri : '',
      holderName,
      expiresSoon: false,
      isExternalUrl: false
    };
  }
  return { pdfUrl: '', pdfUrlV2: '', pdfDataUriForTg: '', holderName, expiresSoon: false, isExternalUrl: false };
}

function toDobDmy(dob) {
  const s = String(dob || '').trim();
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return iso ? `${iso[3]}-${iso[2]}-${iso[1]}` : s;
}

function resolveTemplateUrl(targetUrl, cfg, apiKey, docNumber, dob) {
  const dobStr = String(dob || '').trim();
  const dobDmy = toDobDmy(dobStr);
  return targetUrl
    .replace(/\{(your_key|key)\}/gi, () => encodeURIComponent(apiKey))
    .replace(/\{(rc|rcNum|rc_no|rcNumber|vehNum|regNo|dl|dlNum|dl_no|dlNumber|epic|epic_no|epicNumber|voter|voter_no|applNum|app_no|number)\}/gi, () => encodeURIComponent(docNumber))
    .replace(/\{(dob_dmy|dobDmy)\}/gi, () => encodeURIComponent(dobDmy))
    .replace(/\{(dob|date_of_birth|dateOfBirth|dob_ymd)\}/gi, () => encodeURIComponent(dobStr));
}

async function notifyCustomerReady(env, cfg, userId, docNumber, remarks, pdfDataUriForTg) {
  try {
    const cust = await env.DB.prepare('SELECT name, telegram_chat_id FROM users WHERE id = ?').bind(userId).first();
    if (cust && cust.telegram_chat_id) {
      const custName = escapeTgHtml(cust.name || 'Candidate');
      const remLine = remarks ? `\n📝 <b>Remarks:</b> ${escapeTgHtml(remarks)}` : '';
      const msg = `📄 <b>KP CYBER — YOUR ${cfg.label} IS READY!</b>\n━━━━━━━━━━━━━━━━━━\n👤 <b>User:</b> ${custName}\n🪪 <b>Number:</b> <code>${escapeTgHtml(docNumber)}</code>${remLine}\n🔗 <a href="https://kpcyber.in/${cfg.key}-pdf">Download from Portal</a>`;
      await sendTelegramToChat(env, cust.telegram_chat_id, msg, pdfDataUriForTg);
    }
  } catch (e) {}
}

export async function handleDocUserGet(request, env, cfg) {
  const session = await getSession(request, env);
  if (!session || session.user_type !== 'user') {
    return jsonResponse({ error: 'Please log in first' }, 401);
  }
  await ensureDocTable(env, cfg);

  const fee = await getEffectiveDocFee(env, cfg, session.user_id);
  const user = await env.DB.prepare('SELECT wallet_balance FROM users WHERE id = ?').bind(session.user_id).first();
  const cols = cfg.hasDob
    ? `id, ${cfg.numberCol} AS doc_number, date_of_birth, fee_amount, status, pdf_url, pdf_url_v2, admin_remarks, created_at, completed_at`
    : `id, ${cfg.numberCol} AS doc_number, fee_amount, status, pdf_url, pdf_url_v2, admin_remarks, created_at, completed_at`;
  const { results } = await env.DB.prepare(
    `SELECT ${cols} FROM ${cfg.table} WHERE user_id = ? ORDER BY id DESC LIMIT 100`
  ).bind(session.user_id).all();

  return jsonResponse({
    success: true,
    fee,
    walletBalance: user ? Number(user.wallet_balance || 0) : 0,
    requests: results || []
  });
}

export async function handleDocUserPost(request, env, cfg) {
  try {
    const session = await getSession(request, env);
    if (!session || session.user_type !== 'user') {
      return jsonResponse({ error: 'Please log in first' }, 401);
    }

    const shutdown = await getPortalShutdownState(env);
    if (shutdown.isShutdown) {
      return jsonResponse({ error: shutdown.message, portalShutdown: true }, 503);
    }

    await ensureDocTable(env, cfg);

    const body = await request.json().catch(() => ({}));
    const docNumber = String(body.number || body.rcNumber || body.dlNumber || body.epicNumber || body.epic || '').trim().toUpperCase().replace(/\s+/g, '');
    const dob = cfg.hasDob ? String(body.dateOfBirth || body.dob || '').trim() : '';

    if (!docNumber || docNumber.length < 6) {
      return jsonResponse({ error: `Please enter a valid ${cfg.key.toUpperCase()} number (at least 6 characters).` }, 400);
    }

    const apiEnabled = (await getSetting(env, cfg.apiEnabledKey)) === '1';
    const configuredTargetUrl = (await getSetting(env, cfg.apiUrlKey)).trim();
    const dobRequiredByApi = cfg.hasDob && apiEnabled && configuredTargetUrl && /\{(dob|dob_dmy|dobDmy|dob_ymd|date_of_birth|dateOfBirth)\}/i.test(configuredTargetUrl);
    if (dobRequiredByApi && !dob) {
      return jsonResponse({ error: 'Please enter Date of Birth for this DL PDF API.' }, 400);
    }

    const fee = await getEffectiveDocFee(env, cfg, session.user_id);
    const user = await env.DB.prepare('SELECT id, name, email, wallet_balance FROM users WHERE id = ?').bind(session.user_id).first();
    if (!user) {
      return jsonResponse({ error: 'User account not found' }, 404);
    }

    let newBalance = Number(user.wallet_balance || 0);
    if (fee > 0) {
      // Atomic conditional debit prevents double-spend under concurrent requests
      const debitRes = await env.DB.prepare(
        'UPDATE users SET wallet_balance = wallet_balance - ? WHERE id = ? AND COALESCE(wallet_balance, 0) >= ?'
      ).bind(fee, session.user_id, fee).run();

      if (!debitRes.meta || debitRes.meta.changes === 0) {
        return jsonResponse({
          error: `Insufficient wallet balance (₹${newBalance.toFixed(2)}). ${cfg.label} fee is ₹${fee.toFixed(2)} — please add money to your wallet first.`,
          insufficientWallet: true,
          requiredFee: fee,
          walletBalance: newBalance
        }, 400);
      }

      const balRow = await env.DB.prepare('SELECT wallet_balance FROM users WHERE id = ?').bind(session.user_id).first();
      newBalance = balRow ? Number(balRow.wallet_balance || 0) : 0;

      await env.DB.prepare(`
        INSERT INTO wallet_transactions (user_id, type, amount, balance_after, reference_id, description, status)
        VALUES (?, 'debit', ?, ?, ?, ?, 'approved')
      `).bind(session.user_id, fee, newBalance, docNumber, `${cfg.label} Request #${docNumber}`).run();
    }

    let insertRes;
    if (cfg.hasDob) {
      insertRes = await env.DB.prepare(`
        INSERT INTO ${cfg.table} (user_id, ${cfg.numberCol}, date_of_birth, fee_amount, status, created_at)
        VALUES (?, ?, ?, ?, 'pending', datetime("now"))
      `).bind(session.user_id, docNumber, dob, fee).run();
    } else {
      insertRes = await env.DB.prepare(`
        INSERT INTO ${cfg.table} (user_id, ${cfg.numberCol}, fee_amount, status, created_at)
        VALUES (?, ?, ?, 'pending', datetime("now"))
      `).bind(session.user_id, docNumber, fee).run();
    }

    const requestId = insertRes.meta ? insertRes.meta.last_row_id : null;
    let finalStatus = 'pending';
    let finalPdfUrl = '';
    let apiNote = '';
    let shouldAutoReject = false;
    let autoRejectReason = '';
    let refundedAmount = 0;

    function detectApiRejection(json) {
      if (!json || typeof json !== 'object') return '';
      const msg = String(json.message || json.error || json.msg || '').trim();
      const explicitFail = json.status === false || json.success === false || String(json.status || '').toLowerCase() === 'error' || String(json.status || '').toLowerCase() === 'failed';
      const notFoundPattern = /(not\s*found|no\s*record|no\s*pdf|invalid\s*(rc|dl|vehicle|licence|license|number)|record\s*does\s*not\s*exist)/i;
      if (msg && (explicitFail || notFoundPattern.test(msg))) {
        return msg.slice(0, 200);
      }
      if (explicitFail) {
        return `${cfg.label} not found or failed`;
      }
      return '';
    }

    // Dispatch to configured Custom API / Webhook
    try {
      const targetUrl = configuredTargetUrl;
      if (apiEnabled && targetUrl && isValidHttpUrl(targetUrl)) {
        const storedKey = (await getSetting(env, cfg.apiKeySetting)).trim();
        const apiKey = storedKey || String(env[cfg.apiKeyEnv] || '').trim();
        const isTemplateGet = /\{(your_key|key|rc|rcNum|rc_no|rcNumber|vehNum|regNo|dl|dlNum|dl_no|dlNumber|epic|epic_no|epicNumber|voter|voter_no|dob|dob_dmy|dobDmy|dob_ymd|date_of_birth|dateOfBirth|applNum|app_no|number)\}/i.test(targetUrl);

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), isTemplateGet ? 25000 : 5000);
        try {
          if (isTemplateGet) {
            const resolvedUrl = resolveTemplateUrl(targetUrl, cfg, apiKey, docNumber, dob);
            const apiResp = await fetch(resolvedUrl, { method: 'GET', signal: controller.signal });
            const respType = String(apiResp.headers.get('content-type') || '').toLowerCase();

            if (apiResp.ok) {
              let savedPdfUrl = '';
              let savedPdfUrlV2 = '';
              let pdfDataUriForTg = '';
              let successRemark = `Auto-fetched via ${cfg.label} API`;

              if (respType.includes('application/json')) {
                const json = await apiResp.json().catch(() => null);
                const extracted = extractPdfFromJson(json);
                savedPdfUrl = extracted.pdfUrl;
                savedPdfUrlV2 = extracted.pdfUrlV2 || '';
                pdfDataUriForTg = extracted.pdfDataUriForTg;

                if (extracted.holderName) {
                  successRemark = `${extracted.holderName} (Auto-fetched)`;
                }

                // Persist expiring proxy links (e.g. links_expire_in_seconds: 600) so downloads keep working
                if (savedPdfUrl && extracted.isExternalUrl && (extracted.expiresSoon || env.UPLOADS)) {
                  const p1 = await tryPersistExternalPdf(env, cfg, savedPdfUrl, 'v1');
                  savedPdfUrl = p1.storedUrl;
                  if (p1.pdfDataUriForTg) pdfDataUriForTg = p1.pdfDataUriForTg;
                }
                if (savedPdfUrlV2 && (extracted.expiresSoon || env.UPLOADS)) {
                  const p2 = await tryPersistExternalPdf(env, cfg, savedPdfUrlV2, 'v2');
                  savedPdfUrlV2 = p2.storedUrl;
                }

                if (!savedPdfUrl) {
                  const rejMsg = detectApiRejection(json);
                  if (rejMsg) {
                    shouldAutoReject = true;
                    autoRejectReason = rejMsg;
                    apiNote = rejMsg;
                  } else {
                    const fallbackMsg = String((json && (json.message || json.error || json.status)) || 'empty response').slice(0, 160);
                    apiNote = fallbackMsg;
                  }
                }
              } else {
                const buf = await apiResp.arrayBuffer();
                if (isPdfBytes(buf, respType)) {
                  savedPdfUrl = await savePdfBinary(env, cfg, buf);
                  if (buf.byteLength <= 4 * 1024 * 1024) {
                    pdfDataUriForTg = `data:application/pdf;base64,${arrayBufferToBase64(buf)}`;
                  }
                } else {
                  const textSample = new TextDecoder().decode(buf.slice(0, 500));
                  let parsedJson = null;
                  try { parsedJson = JSON.parse(textSample); } catch (e) {}
                  const rejMsg = detectApiRejection(parsedJson);
                  if (rejMsg) {
                    shouldAutoReject = true;
                    autoRejectReason = rejMsg;
                    apiNote = rejMsg;
                  } else {
                    apiNote = 'API response was not a PDF file';
                  }
                }
              }

              if (savedPdfUrl && requestId) {
                await env.DB.prepare(`
                  UPDATE ${cfg.table}
                  SET status = 'completed', pdf_url = ?, pdf_url_v2 = ?, admin_remarks = ?, completed_at = datetime("now")
                  WHERE id = ?
                `).bind(savedPdfUrl, savedPdfUrlV2, successRemark, requestId).run();
                finalStatus = 'completed';
                finalPdfUrl = savedPdfUrl;
                await notifyCustomerReady(env, cfg, session.user_id, docNumber, successRemark, pdfDataUriForTg);
              }
            } else {
              let errJson = null;
              if (respType.includes('application/json')) {
                errJson = await apiResp.json().catch(() => null);
              }
              const rejMsg = detectApiRejection(errJson);
              if (rejMsg) {
                shouldAutoReject = true;
                autoRejectReason = rejMsg;
                apiNote = rejMsg;
              } else {
                apiNote = `API returned HTTP ${apiResp.status}`;
              }
            }
          } else {
            const headers = { 'Content-Type': 'application/json' };
            if (apiKey) headers['X-Webhook-Key'] = apiKey;
            const payload = {
              event: cfg.webhookEvent,
              request_id: requestId,
              number: docNumber,
              user_id: session.user_id
            };
            if (cfg.hasDob) payload.date_of_birth = dob;
            const apiResp = await fetch(targetUrl, {
              method: 'POST',
              headers,
              body: JSON.stringify(payload),
              signal: controller.signal
            });
            if (!apiResp.ok) {
              apiNote = `Webhook returned HTTP ${apiResp.status}`;
            }
          }
        } catch (fetchErr) {
          apiNote = fetchErr && fetchErr.name === 'AbortError' ? 'API request timed out' : 'API request failed';
        } finally {
          clearTimeout(timer);
        }
      }
    } catch (e) {
      apiNote = 'API dispatch error';
    }

    if (shouldAutoReject && requestId) {
      const rejUpd = await env.DB.prepare(
        `UPDATE ${cfg.table} SET status = 'rejected', admin_remarks = ?, completed_at = datetime("now") WHERE id = ? AND status = 'pending'`
      ).bind(autoRejectReason, requestId).run();

      if (rejUpd.meta && rejUpd.meta.changes > 0) {
        finalStatus = 'rejected';
        if (fee > 0) {
          await env.DB.prepare(
            'UPDATE users SET wallet_balance = COALESCE(wallet_balance, 0) + ? WHERE id = ?'
          ).bind(fee, session.user_id).run();
          const balRow = await env.DB.prepare('SELECT wallet_balance FROM users WHERE id = ?').bind(session.user_id).first();
          newBalance = balRow ? Number(balRow.wallet_balance || 0) : newBalance;
          await env.DB.prepare(`
            INSERT INTO wallet_transactions (user_id, type, amount, balance_after, reference_id, description, status)
            VALUES (?, 'credit', ?, ?, ?, ?, 'approved')
          `).bind(session.user_id, fee, newBalance, docNumber, `Refund: ${cfg.label} #${docNumber} (${autoRejectReason})`).run();
          refundedAmount = fee;
        }
      }
    } else if (finalStatus !== 'completed' && apiNote && requestId) {
      try {
        await env.DB.prepare(`UPDATE ${cfg.table} SET admin_remarks = ? WHERE id = ?`).bind(apiNote, requestId).run();
      } catch (e) {}
    }

    try {
      const dobLine = cfg.hasDob && dob ? `\n🎂 <b>DOB:</b> ${escapeTgHtml(dob)}` : '';
      const refundLine = refundedAmount > 0 ? `\n↩️ <b>Refunded:</b> ₹${refundedAmount.toFixed(2)}` : '';
      const timeNow = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
      await sendTelegramAlert(
        env,
        `📄 <b>KP CYBER — ${finalStatus === 'rejected' ? cfg.label + ' AUTO-REJECTED' : 'NEW ' + cfg.label + ' REQUEST'}</b>\n━━━━━━━━━━━━━━━━━━\n👤 <b>User:</b> ${escapeTgHtml(user.name)} (${escapeTgHtml(user.email)})\n🪪 <b>Number:</b> <code>${escapeTgHtml(docNumber)}</code>${dobLine}\n💳 <b>Fee:</b> ₹${fee.toFixed(2)}${refundLine}\n📌 <b>Status:</b> ${finalStatus.toUpperCase()}${apiNote ? `\n📝 <b>Remark:</b> ${escapeTgHtml(apiNote)}` : ''}\n⏰ <b>Time:</b> ${timeNow}\n🔗 <a href="https://kpcyber.in/admin-docs">Open RC / DL Admin</a>`
      );
    } catch (e) {}

    if (finalStatus === 'rejected') {
      const refundNote = refundedAmount > 0 ? ` (₹${refundedAmount.toFixed(2)} refunded to wallet)` : '';
      return jsonResponse({
        success: false,
        refunded: refundedAmount > 0,
        refundedAmount,
        requestId,
        status: 'rejected',
        walletBalance: newBalance,
        error: `${autoRejectReason}${refundNote}`
      }, 400);
    }

    return jsonResponse({
      success: true,
      requestId,
      status: finalStatus,
      pdfUrl: finalPdfUrl,
      walletBalance: newBalance,
      feeDeducted: fee,
      message: finalStatus === 'completed'
        ? `${cfg.label} fetched for ${docNumber}! ₹${fee.toFixed(2)} deducted from wallet.`
        : `${cfg.label} requested for ${docNumber}! ₹${fee.toFixed(2)} deducted from wallet.`
    });
  } catch (err) {
    return jsonResponse({ error: `Failed to submit ${cfg.label} request: ` + err.message }, 500);
  }
}

export async function handleDocAdminSettingsGet(request, env, cfg) {
  const session = await getSession(request, env);
  if (!session || session.user_type !== 'admin') {
    return jsonResponse({ error: 'Admin access required' }, 401);
  }
  const enabled = (await getSetting(env, cfg.apiEnabledKey)) === '1';
  const url = await getSetting(env, cfg.apiUrlKey);
  const key = await getSetting(env, cfg.apiKeySetting);
  const feeRaw = await getSetting(env, cfg.feeSettingKey);
  const defaultFee = feeRaw.trim() !== '' && Number.isFinite(Number(feeRaw)) ? Number(feeRaw) : cfg.defaultFee;

  return jsonResponse({
    success: true,
    enabled,
    url: url || '',
    hasKey: Boolean(key || env[cfg.apiKeyEnv]),
    defaultFee
  });
}

export async function handleDocAdminSettingsPost(request, env, cfg) {
  const session = await getSession(request, env);
  if (!session || session.user_type !== 'admin') {
    return jsonResponse({ error: 'Admin access required' }, 401);
  }

  const body = await request.json().catch(() => ({}));
  const enabled = !!body.enabled;
  const url = String(body.url || '').trim();
  const apiKey = body.apiKey !== undefined ? String(body.apiKey).trim() : '';

  if (url && !isValidHttpUrl(url)) {
    return jsonResponse({ error: `${cfg.label} API / Webhook URL must start with http:// or https://` }, 400);
  }

  if (body.defaultFee !== undefined && String(body.defaultFee).trim() !== '') {
    const parsedFee = Number(body.defaultFee);
    if (!Number.isFinite(parsedFee) || parsedFee < 0) {
      return jsonResponse({ error: 'Default fee must be a valid number >= 0' }, 400);
    }
    await upsertSetting(env, cfg.feeSettingKey, parsedFee.toFixed(2));
  }

  await upsertSetting(env, cfg.apiEnabledKey, enabled ? '1' : '0');
  await upsertSetting(env, cfg.apiUrlKey, url);
  if (apiKey.length > 0) {
    await upsertSetting(env, cfg.apiKeySetting, apiKey);
  }

  return jsonResponse({ success: true, enabled, url });
}

export async function handleDocAdminList(request, env, cfg) {
  const session = await getSession(request, env);
  if (!session || session.user_type !== 'admin') {
    return jsonResponse({ error: 'Admin access required' }, 401);
  }
  await ensureDocTable(env, cfg);

  const dobCol = cfg.hasDob ? 'r.date_of_birth,' : '';
  const { results } = await env.DB.prepare(`
    SELECT r.id, r.user_id, r.${cfg.numberCol} AS doc_number, ${dobCol}
           r.fee_amount, r.status, r.pdf_url, r.pdf_url_v2, r.admin_remarks, r.created_at, r.completed_at,
           u.name AS user_name, u.email AS user_email
    FROM ${cfg.table} r
    LEFT JOIN users u ON r.user_id = u.id
    ORDER BY r.id DESC
    LIMIT 200
  `).all();

  return jsonResponse({ success: true, requests: results || [] });
}

export async function handleDocAdminUpdate(request, env, params, cfg) {
  const session = await getSession(request, env);
  if (!session || session.user_type !== 'admin') {
    return jsonResponse({ error: 'Admin access required' }, 401);
  }
  await ensureDocTable(env, cfg);

  const id = params.id;
  const existing = await env.DB.prepare(
    `SELECT id, user_id, ${cfg.numberCol} AS doc_number, fee_amount, status, pdf_url FROM ${cfg.table} WHERE id = ?`
  ).bind(id).first();
  if (!existing) {
    return jsonResponse({ error: `${cfg.label} request not found` }, 404);
  }

  const contentType = request.headers.get('content-type') || '';
  let action = 'complete';
  let remarks = '';
  let pdfUrl = '';
  let pdfDataUriForTg = '';

  if (contentType.includes('multipart/form-data')) {
    const formData = await request.formData();
    action = String(formData.get('action') || 'complete').trim();
    remarks = String(formData.get('remarks') || '').trim();
    const file = formData.get('pdf');
    if (file && file.size > 0) {
      const buf = await file.arrayBuffer();
      pdfUrl = await savePdfBinary(env, cfg, buf);
      if (buf.byteLength <= 4 * 1024 * 1024) {
        pdfDataUriForTg = `data:application/pdf;base64,${arrayBufferToBase64(buf)}`;
      }
    }
  } else {
    const body = await request.json().catch(() => ({}));
    action = String(body.action || 'complete').trim();
    remarks = String(body.remarks || '').trim();
    if (body.pdfUrl && isValidHttpUrl(String(body.pdfUrl).trim())) {
      pdfUrl = String(body.pdfUrl).trim();
    }
  }

  if (action === 'reject') {
    // Atomic status transition guarantees no double refund
    const upd = await env.DB.prepare(
      `UPDATE ${cfg.table} SET status = 'rejected', admin_remarks = ?, completed_at = datetime("now") WHERE id = ? AND status = 'pending'`
    ).bind(remarks || 'Rejected by Admin', id).run();

    if (!upd.meta || upd.meta.changes === 0) {
      return jsonResponse({ error: 'Request is already processed.' }, 400);
    }

    const feeAmt = Number(existing.fee_amount || 0);
    let refunded = 0;
    if (feeAmt > 0) {
      await env.DB.prepare(
        'UPDATE users SET wallet_balance = COALESCE(wallet_balance, 0) + ? WHERE id = ?'
      ).bind(feeAmt, existing.user_id).run();
      const balRow = await env.DB.prepare('SELECT wallet_balance FROM users WHERE id = ?').bind(existing.user_id).first();
      const newBal = balRow ? Number(balRow.wallet_balance || 0) : 0;
      await env.DB.prepare(`
        INSERT INTO wallet_transactions (user_id, type, amount, balance_after, reference_id, description, status)
        VALUES (?, 'credit', ?, ?, ?, ?, 'approved')
      `).bind(existing.user_id, feeAmt, newBal, existing.doc_number, `Refund: ${cfg.label} #${existing.doc_number} Rejected`).run();
      refunded = feeAmt;
    }

    return jsonResponse({
      success: true,
      refundedAmount: refunded,
      message: refunded > 0 ? `Rejected & ₹${refunded.toFixed(2)} refunded to wallet.` : 'Request rejected.'
    });
  }

  const finalPdfUrl = pdfUrl || existing.pdf_url || '';
  if (!finalPdfUrl) {
    return jsonResponse({ error: 'Please upload a PDF file or provide a valid PDF URL.' }, 400);
  }

  await env.DB.prepare(
    `UPDATE ${cfg.table} SET status = 'completed', pdf_url = ?, admin_remarks = ?, completed_at = datetime("now") WHERE id = ?`
  ).bind(finalPdfUrl, remarks || 'Completed by Admin', id).run();

  await notifyCustomerReady(env, cfg, existing.user_id, existing.doc_number, remarks, pdfDataUriForTg);

  return jsonResponse({
    success: true,
    pdfUrl: finalPdfUrl,
    message: `${cfg.label} #${existing.doc_number} completed.`
  });
}

export async function handleDocAdminDelete(request, env, params, cfg) {
  const session = await getSession(request, env);
  if (!session || session.user_type !== 'admin') {
    return jsonResponse({ error: 'Admin access required' }, 401);
  }
  await ensureDocTable(env, cfg);

  const id = params.id;
  const existing = await env.DB.prepare(`SELECT id, pdf_url FROM ${cfg.table} WHERE id = ?`).bind(id).first();
  if (!existing) {
    return jsonResponse({ error: `${cfg.label} request not found` }, 404);
  }
  if (env.UPLOADS && existing.pdf_url && existing.pdf_url.startsWith('/api/files/')) {
    try { await env.UPLOADS.delete(existing.pdf_url.replace('/api/files/', '')); } catch (e) {}
  }
  await env.DB.prepare(`DELETE FROM ${cfg.table} WHERE id = ?`).bind(id).run();
  return jsonResponse({ success: true, message: `${cfg.label} request deleted.` });
}
