import { jsonResponse, arrayBufferToBase64, sendTelegramToChat, sendTelegramAlert, escapeTgHtml } from '../../../utils.js';

async function verifyWorkerKey(request, env) {
  const provided =
    request.headers.get('X-Worker-Key') ||
    (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();

  if (!provided) return false;

  let expected = env.LL_WORKER_SECRET || '';
  if (!expected && env.DB) {
    try {
      const row = await env.DB.prepare(
        "SELECT value FROM system_settings WHERE key = 'll_worker_secret'"
      ).first();
      expected = row ? String(row.value || '').trim() : '';
    } catch (e) {}
  }

  return Boolean(expected && provided === expected);
}

export async function onRequestPost({ request, env }) {
  const authorized = await verifyWorkerKey(request, env);
  if (!authorized) {
    return jsonResponse({ error: 'Unauthorized worker key' }, 401);
  }

  const contentType = request.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    const body = await request.json().catch(() => ({}));
    if (body.action === 'error_notify') {
      const appNo = String(body.applicationNumber || '').trim();
      const errTxt = String(body.errorText || 'Bot returned an error').trim();
      if (/(no\s*record|record\s*not\s*found|not\s*found)/i.test(String(body.errorText || ''))) {
        let existing = null;
        if (body.requestId) {
          existing = await env.DB.prepare('SELECT id, user_id, application_number, fee_amount, status, tg_chat_id FROM ll_pdf_requests WHERE id = ?').bind(body.requestId).first();
        } else if (appNo) {
          existing = await env.DB.prepare("SELECT id, user_id, application_number, fee_amount, status, tg_chat_id FROM ll_pdf_requests WHERE application_number = ? AND status = 'pending' ORDER BY id ASC LIMIT 1").bind(appNo).first();
        }
        let refundedAmount = 0;
        let autoRejected = false;
        if (existing) {
          const adminRemarks = 'Record not found (auto-rejected): ' + errTxt;
          const result = await env.DB.prepare("UPDATE ll_pdf_requests SET status = 'rejected', admin_remarks = ?, completed_at = datetime('now') WHERE id = ? AND status = 'pending'").bind(adminRemarks, existing.id).run();
          if (result.meta && result.meta.changes > 0) {
            autoRejected = true;
            if (Number(existing.fee_amount) > 0) {
              const userRow = await env.DB.prepare('SELECT wallet_balance FROM users WHERE id = ?').bind(existing.user_id).first();
              const curBal = Number(userRow ? userRow.wallet_balance : 0);
              const newBal = curBal + Number(existing.fee_amount);
              await env.DB.prepare('UPDATE users SET wallet_balance = ? WHERE id = ?').bind(newBal, existing.user_id).run();
              await env.DB.prepare("INSERT INTO wallet_transactions (user_id, amount, type, description, status) VALUES (?, ?, 'credit', ?, 'approved')").bind(existing.user_id, Number(existing.fee_amount), `Refund: LL PDF #${existing.application_number} Rejected (Record Not Found)`).run();
              refundedAmount = Number(existing.fee_amount);
            }
            const refundLine = refundedAmount > 0 ? `\nRefunded: Rs. ${refundedAmount} to your wallet` : '';
            const rejectMsg = `<b>KP CYBER - LL PDF REQUEST REJECTED</b>\nApp Number: <code>${escapeTgHtml(existing.application_number)}</code>\nReason: ${escapeTgHtml(errTxt)}${refundLine}`;
            try {
              const customer = await env.DB.prepare('SELECT name, telegram_chat_id FROM users WHERE id = ?').bind(existing.user_id).first();
              if (customer && customer.telegram_chat_id) {
                await sendTelegramToChat(env, customer.telegram_chat_id, rejectMsg);
              }
            } catch (e) {}
            if (existing.tg_chat_id && String(existing.tg_chat_id).trim()) {
              try {
                await sendTelegramToChat({ ...env, TELEGRAM_BOT_TOKEN: env.LL_PDF_BOT_TOKEN || env.TELEGRAM_BOT_TOKEN }, existing.tg_chat_id, rejectMsg);
              } catch (e) {}
            }
          }
        }
        try {
          const refundNote = refundedAmount > 0 ? `\nRefunded: Rs. ${refundedAmount}` : '';
          await sendTelegramAlert(env, `<b>KP CYBER - LL PDF AUTO-REJECTED</b>\nApp Number: <code>${escapeTgHtml(appNo || (existing ? existing.application_number : ''))}</code>\nBot Reply: ${escapeTgHtml(errTxt)}\nStatus: ${autoRejected ? 'AUTO-REJECTED' : 'Already processed or not pending'}${refundNote}`);
        } catch (e) {}
        return jsonResponse({ success: true, notified: true, rejected: true, refundedAmount });
      }
      try {
        await sendTelegramAlert(
          env,
          `⚠ <b>KP CYBER — LL PDF BOT REPLY</b>\n━━━━━━━━━━━━━━━━━━\n📝 <b>App Number:</b> <code>${escapeTgHtml(appNo)}</code>\n🤖 <b>Bot Reply:</b> ${escapeTgHtml(errTxt)}\n🔗 <a href="https://kpcyber.in/admin">Check in Admin LL PDFs</a>`
        );
      } catch (e) {}
      return jsonResponse({ success: true, notified: true });
    }
    return jsonResponse({ error: 'Unsupported JSON action' }, 400);
  }
  if (!contentType.includes('multipart/form-data')) {
    return jsonResponse({ error: 'Expected multipart/form-data' }, 400);
  }

  const formData = await request.formData();
  const requestId = formData.get('requestId');
  const applicationNumber = String(formData.get('applicationNumber') || '').trim();
  const remarks = String(formData.get('remarks') || '').trim();
  const file = formData.get('pdf');

  let existing = null;
  if (requestId) {
    existing = await env.DB.prepare(
      'SELECT id, user_id, application_number, fee_amount, status, pdf_url, tg_chat_id FROM ll_pdf_requests WHERE id = ?'
    ).bind(requestId).first();
  } else if (applicationNumber) {
    existing = await env.DB.prepare(
      "SELECT id, user_id, application_number, fee_amount, status, pdf_url, tg_chat_id FROM ll_pdf_requests WHERE application_number = ? AND status = 'pending' ORDER BY id ASC LIMIT 1"
    ).bind(applicationNumber).first();
  }

  if (!existing) {
    return jsonResponse({ error: 'LL PDF request not found' }, 404);
  }

  if (!file || !file.size) {
    return jsonResponse({ error: 'PDF file is required' }, 400);
  }

  const buf = await file.arrayBuffer();
  const pdfKey = `llpdf-${Date.now()}-${Math.round(Math.random() * 1e9)}.pdf`;
  let pdfUrl = '';
  let pdfDataUriForTg = '';

  if (env.UPLOADS) {
    await env.UPLOADS.put(pdfKey, buf, {
      httpMetadata: { contentType: 'application/pdf' }
    });
    pdfUrl = `/api/files/${pdfKey}`;
  } else {
    pdfUrl = `data:application/pdf;base64,${arrayBufferToBase64(buf)}`;
  }

  if (buf.byteLength <= 4 * 1024 * 1024) {
    pdfDataUriForTg = `data:application/pdf;base64,${arrayBufferToBase64(buf)}`;
  }

  await env.DB.prepare(`
    UPDATE ll_pdf_requests
    SET status = 'completed', pdf_url = ?, admin_remarks = ?, completed_at = datetime("now")
    WHERE id = ?
  `).bind(pdfUrl, remarks || 'Auto-fetched via Telegram Bridge', existing.id).run();

  let custName = 'Candidate';
  const escApp = escapeTgHtml(existing.application_number);
  const escRem = remarks ? `\n📝 <b>Remarks:</b> ${escapeTgHtml(remarks)}` : '';
  try {
    const customer = await env.DB.prepare(
      'SELECT name, telegram_chat_id FROM users WHERE id = ?'
    ).bind(existing.user_id).first();

    if (customer && customer.name) {
      custName = escapeTgHtml(customer.name);
    }

    if (customer && customer.telegram_chat_id) {
      const msg = `📄 <b>KP CYBER — YOUR LL PDF IS READY!</b>\n━━━━━━━━━━━━━━━━━━\n👤 <b>Candidate:</b> ${custName}\n📝 <b>App Number:</b> <code>${escApp}</code>${escRem}\n🔗 <a href="https://portal-2a3.pages.dev">Download from Dashboard</a>`;
      await sendTelegramToChat(env, customer.telegram_chat_id, msg, pdfDataUriForTg);
    }
  } catch (e) {
    console.error('Worker LL PDF Telegram notify error:', e);
  }

  if (existing.tg_chat_id && String(existing.tg_chat_id).trim()) {
    try {
      const msg = `📄 <b>KP CYBER — YOUR LL PDF IS READY!</b>\n━━━━━━━━━━━━━━━━━━\n👤 <b>Candidate:</b> ${custName}\n📝 <b>App Number:</b> <code>${escApp}</code>${escRem}\n🔗 <a href="https://portal-2a3.pages.dev">Download from Dashboard</a>`;
      await sendTelegramToChat({ ...env, TELEGRAM_BOT_TOKEN: env.LL_PDF_BOT_TOKEN || env.TELEGRAM_BOT_TOKEN }, existing.tg_chat_id, msg, pdfDataUriForTg);
    } catch (e) {
      console.error('Worker LL PDF Telegram bot notify error:', e);
    }
  }

  return jsonResponse({
    success: true,
    requestId: existing.id,
    applicationNumber: existing.application_number,
    pdfUrl
  });
}
