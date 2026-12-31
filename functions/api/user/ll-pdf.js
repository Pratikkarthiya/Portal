import { getSession, jsonResponse, getPortalShutdownState, arrayBufferToBase64, sendTelegramAlert, sendTelegramToChat, escapeTgHtml } from '../../utils.js';

export async function onRequestGet({ request, env }) {
  const session = await getSession(request, env);
  if (!session || session.user_type !== 'user') {
    return jsonResponse({ error: 'Please log in first' }, 401);
  }
  try { await env.DB.prepare("ALTER TABLE users ADD COLUMN ll_pdf_mode TEXT DEFAULT 'approved_only'").run(); } catch (e) {}
  
  const user = await env.DB.prepare(
    'SELECT ll_pdf_fee, wallet_balance , ll_pdf_mode FROM users WHERE id = ?'
  ).bind(session.user_id).first();

  const { results: requests } = await env.DB.prepare(
    'SELECT id, application_number, fee_amount, status, pdf_url, admin_remarks, created_at, completed_at FROM ll_pdf_requests WHERE user_id = ? ORDER BY id DESC LIMIT 100'
  ).bind(session.user_id).all();

  return jsonResponse({
    success: true,
    llPdfFee: user && user.ll_pdf_fee !== null && user.ll_pdf_fee !== undefined ? Number(user.ll_pdf_fee) : 20.00, llPdfMode: user && user.ll_pdf_mode === 'all' ? 'all' : 'approved_only',
    walletBalance: user ? Number(user.wallet_balance || 0) : 0.00,
    requests: requests || []
  });
}

export async function onRequestPost({ request, env }) {
  try {
    const session = await getSession(request, env);
    if (!session || session.user_type !== 'user') {
      return jsonResponse({ error: 'Please log in first' }, 401);
    }

    const shutdown = await getPortalShutdownState(env);
    if (shutdown.isShutdown) {
      return jsonResponse({ error: shutdown.message, portalShutdown: true }, 503);
    }

    const body = await request.json().catch(() => ({}));
    const applicationNumber = String(body.applicationNumber || '').trim();
    if (!applicationNumber || applicationNumber.length < 3) {
      return jsonResponse({ error: 'Please enter a valid Application Number' }, 400);
    }
    try { await env.DB.prepare("ALTER TABLE users ADD COLUMN ll_pdf_mode TEXT DEFAULT 'approved_only'").run(); } catch (e) {} const modeRow = await env.DB.prepare('SELECT ll_pdf_mode FROM users WHERE id = ?').bind(session.user_id).first(); const llPdfMode = modeRow && modeRow.ll_pdf_mode === 'all' ? 'all' : 'approved_only'; if (llPdfMode === 'all' && !/^\d{8,16}$/.test(applicationNumber)) { return jsonResponse({ error: 'Please enter a valid 8-16 digit Application Number' }, 400); }
    if (llPdfMode !== 'all') { const appRow = await env.DB.prepare('SELECT id, status FROM applications WHERE user_id = ? AND application_number = ? ORDER BY id DESC LIMIT 1').bind(session.user_id, applicationNumber).first();
    if (!appRow || String(appRow.status || '').toLowerCase() !== 'approved') { return jsonResponse({ error: 'Only approved applications can be submitted for LL PDF.' }, 400); } }
    
    const user = await env.DB.prepare(
      'SELECT id, name, email, ll_pdf_fee, wallet_balance FROM users WHERE id = ?'
    ).bind(session.user_id).first();

    if (!user) {
      return jsonResponse({ error: 'User account not found' }, 404);
    }

    const llPdfFee = user.ll_pdf_fee !== null && user.ll_pdf_fee !== undefined ? Number(user.ll_pdf_fee) : 20.00;
    const currentBalance = Number(user.wallet_balance || 0);

    if (currentBalance < llPdfFee) {
      return jsonResponse({
        error: `Insufficient wallet balance (₹${currentBalance.toFixed(2)}). LL PDF rate is ₹${llPdfFee.toFixed(2)}—please add money to your wallet first.`,
        insufficientWallet: true,
        requiredFee: llPdfFee,
        walletBalance: currentBalance
      }, 400);
    }

    const newBalance = currentBalance - llPdfFee;
    await env.DB.prepare('UPDATE users SET wallet_balance = ? WHERE id = ?')
      .bind(newBalance, session.user_id).run();

    await env.DB.prepare(`
      INSERT INTO wallet_transactions (user_id, type, amount, balance_after, reference_id, description, status)
      VALUES (?, 'debit', ?, ?, ?, ?, 'approved')
    `).bind(
      session.user_id,
      llPdfFee,
      newBalance,
      applicationNumber,
      `LL PDF Request #${applicationNumber}`
    ).run();

    const insertRes = await env.DB.prepare(`
      INSERT INTO ll_pdf_requests (user_id, application_number, fee_amount, status, created_at)
      VALUES (?, ?, ?, 'pending', datetime("now"))
    `).bind(session.user_id, applicationNumber, llPdfFee).run();

    const requestId = insertRes.meta ? insertRes.meta.last_row_id : null;
    let finalStatus = 'pending';
    let finalPdfUrl = '';

    try {
      const apiEnabledRow = await env.DB.prepare("SELECT value FROM system_settings WHERE key = 'll_pdf_api_enabled'").first();
      const apiUrlRow = await env.DB.prepare("SELECT value FROM system_settings WHERE key = 'll_pdf_api_url'").first();
      if (apiEnabledRow && apiEnabledRow.value === '1' && apiUrlRow && apiUrlRow.value) {
        const targetUrl = String(apiUrlRow.value).trim();
        let urlAllowed = false;
        try {
          const parsed = new URL(targetUrl);
          if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
            urlAllowed = true;
          }
        } catch (e) {}
        if (urlAllowed) {
          const apiKeyRow = await env.DB.prepare("SELECT value FROM system_settings WHERE key = 'll_pdf_api_key'").first();
          const apiKey = String((apiKeyRow && apiKeyRow.value) || env.LL_PDF_API_KEY || '').trim();
          const isTemplateGet = /\{(your_key|key|applNum|app_no|application_number)\}/i.test(targetUrl);

          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), isTemplateGet ? 20000 : 4000);
          try {
            if (isTemplateGet) {
              const resolvedUrl = targetUrl
                .replace(/\{(your_key|key)\}/gi, () => encodeURIComponent(apiKey))
                .replace(/\{(applNum|app_no|application_number)\}/gi, () => encodeURIComponent(applicationNumber));

              const apiResp = await fetch(resolvedUrl, {
                method: 'GET',
                signal: controller.signal
              });

              if (apiResp.ok) {
                const respType = String(apiResp.headers.get('content-type') || '').toLowerCase();
                let savedPdfUrl = '';
                let pdfDataUriForTg = '';

                if (respType.includes('application/json')) {
                  const json = await apiResp.json().catch(() => null);
                  const nested = json && typeof json.data === 'object' && json.data ? json.data : {};
                  const urlCandidate =
                    (json && (json.pdf_url || json.pdfUrl || json.download_url || json.downloadUrl || json.file_url || json.fileUrl || json.url || json.link)) ||
                    (nested.pdf_url || nested.pdfUrl || nested.download_url || nested.downloadUrl || nested.file_url || nested.fileUrl || nested.url || nested.link) ||
                    '';
                  const b64Candidate =
                    (json && (json.pdf_base64 || json.pdfBase64 || json.base64 || (typeof json.pdf === 'string' ? json.pdf : ''))) ||
                    (nested.pdf_base64 || nested.pdfBase64 || nested.base64 || (typeof nested.pdf === 'string' ? nested.pdf : '')) ||
                    '';

                  if (urlCandidate && /^https?:\/\//i.test(String(urlCandidate).trim())) {
                    savedPdfUrl = String(urlCandidate).trim();
                  } else if (b64Candidate && String(b64Candidate).trim().length > 100) {
                    const cleanB64 = String(b64Candidate).trim().replace(/^data:application\/pdf;base64,/i, '');
                    savedPdfUrl = `data:application/pdf;base64,${cleanB64}`;
                    if (cleanB64.length <= 5.5 * 1024 * 1024) {
                      pdfDataUriForTg = savedPdfUrl;
                    }
                  }
                } else {
                  const buf = await apiResp.arrayBuffer();
                  const head = new Uint8Array(buf.slice(0, 5));
                  const isPdfMagic = head.length >= 4 && head[0] === 0x25 && head[1] === 0x50 && head[2] === 0x44 && head[3] === 0x46;
                  if (buf.byteLength > 0 && (respType.includes('application/pdf') || isPdfMagic)) {
                    if (env.UPLOADS) {
                      const pdfKey = `llpdf-${Date.now()}-${Math.round(Math.random() * 1e9)}.pdf`;
                      await env.UPLOADS.put(pdfKey, buf, {
                        httpMetadata: { contentType: 'application/pdf' }
                      });
                      savedPdfUrl = `/api/files/${pdfKey}`;
                    } else {
                      savedPdfUrl = `data:application/pdf;base64,${arrayBufferToBase64(buf)}`;
                    }
                    if (buf.byteLength <= 4 * 1024 * 1024) {
                      pdfDataUriForTg = `data:application/pdf;base64,${arrayBufferToBase64(buf)}`;
                    }
                  }
                }

                if (savedPdfUrl && requestId) {
                  await env.DB.prepare(`
                    UPDATE ll_pdf_requests
                    SET status = 'completed', pdf_url = ?, admin_remarks = ?, completed_at = datetime("now")
                    WHERE id = ?
                  `).bind(savedPdfUrl, 'Auto-fetched via Custom LL PDF API', requestId).run();
                  finalStatus = 'completed';
                  finalPdfUrl = savedPdfUrl;

                  try {
                    const cust = await env.DB.prepare('SELECT name, telegram_chat_id FROM users WHERE id = ?').bind(session.user_id).first();
                    if (cust && cust.telegram_chat_id) {
                      const custName = escapeTgHtml(cust.name || 'Candidate');
                      const msg = `📄 <b>KP CYBER — YOUR LL PDF IS READY!</b>\n━━━━━━━━━━━━━━━━━━\n👤 <b>Candidate:</b> ${custName}\n📝 <b>App Number:</b> <code>${escapeTgHtml(applicationNumber)}</code>\n🔗 <a href="https://kpcyber.in">Download from Dashboard</a>`;
                      await sendTelegramToChat(env, cust.telegram_chat_id, msg, pdfDataUriForTg);
                    }
                  } catch (tgErr) {}
                }
              }
            } else {
              const headers = { 'Content-Type': 'application/json' };
              if (apiKey) {
                headers['X-Webhook-Key'] = apiKey;
              }
              await fetch(targetUrl, {
                method: 'POST',
                headers,
                body: JSON.stringify({
                  event: 'll_pdf.requested',
                  request_id: requestId,
                  application_number: applicationNumber,
                  user_id: session.user_id
                }),
                signal: controller.signal
              });
            }
          } finally {
            clearTimeout(timer);
          }
        }
      }
    } catch (e) {}

    try {
      const candidateLabel = `${escapeTgHtml(user.name)} (${escapeTgHtml(user.email)})`;
      const timeNow = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
      await sendTelegramAlert(
        env,
        `📄 <b>KP CYBER — NEW LL PDF REQUEST!</b>\n━━━━━━━━━━━━━━━━━━\n👤 <b>Candidate:</b> ${candidateLabel}\n📝 <b>App Number:</b> <code>${escapeTgHtml(applicationNumber)}</code>\n💳 <b>Fee Deducted:</b> ₹${llPdfFee.toFixed(2)} (Wallet)\n🏦 <b>New Wallet Balance:</b> ₹${newBalance.toFixed(2)}\n⏰ <b>Time:</b> ${timeNow}\n🔗 <a href="https://portal-2a3.pages.dev/admin">Upload PDF in Admin</a>`
      );
    } catch (e) {}

    return jsonResponse({
      success: true,
      requestId,
      status: finalStatus,
      pdfUrl: finalPdfUrl,
      walletBalance: newBalance,
      feeDeducted: llPdfFee,
      message: finalStatus === 'completed'
        ? `📄 LL PDF fetched for #${applicationNumber}! ₹${llPdfFee.toFixed(2)} deducted from wallet.`
        : `📄 LL PDF requested for #${applicationNumber}! ₹${llPdfFee.toFixed(2)} deducted from wallet.`
    });
  } catch (err) {
    console.error('LL PDF request error:', err);
    return jsonResponse({ error: 'Failed to submit LL PDF request: ' + err.message }, 500);
  }
}
