import { getUpiConfig, sendTelegramAlert, escapeTgHtml } from '../../utils.js';

const OK_RESPONSE = () =>
  new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });

async function sendTelegramReply(botToken, chatId, text) {
  const url = `https://api.telegram.org/bot${botToken}/sendMessage`;
  await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      disable_web_page_preview: false,
    }),
  });
}

async function ensureTgBotTables(env) {
  if (!env?.DB) return;
  try {
    await env.DB.prepare(`
      CREATE TABLE IF NOT EXISTS tg_pdf_users (
        chat_id TEXT PRIMARY KEY,
        username TEXT DEFAULT '',
        first_name TEXT DEFAULT '',
        free_used INTEGER DEFAULT 0,
        plan_status TEXT DEFAULT 'free',
        plan_expires_at DATETIME,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `).run();
  } catch (e) {}

  try {
    await env.DB.prepare(`
      CREATE TABLE IF NOT EXISTS tg_plan_requests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id TEXT NOT NULL,
        username TEXT DEFAULT '',
        first_name TEXT DEFAULT '',
        utr_number TEXT DEFAULT '',
        photo_file_id TEXT DEFAULT '',
        status TEXT DEFAULT 'pending',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        reviewed_at DATETIME
      )
    `).run();
  } catch (e) {}

  try {
    await env.DB.prepare(
      "ALTER TABLE ll_pdf_requests ADD COLUMN tg_chat_id TEXT DEFAULT ''"
    ).run();
  } catch (e) {}
}

function getPlanStatusLabel(tgUser) {
  if (tgUser && tgUser.plan_status === 'active') {
    return 'Active Upgraded Plan';
  }
  const used = Number((tgUser && tgUser.free_used) || 0);
  if (used < 1) {
    return '1 free trial PDF remaining';
  }
  return 'Free trial Used';
}

export async function onRequestPost({ request, env }) {
  try {
    await ensureTgBotTables(env);

    const botToken = String(env.LL_PDF_BOT_TOKEN || env.TELEGRAM_BOT_TOKEN || '').trim();
    if (!botToken) {
      return OK_RESPONSE();
    }

    const update = await request.json().catch(() => null);
    const message = update && (update.message || update.edited_message);
    const chatId = message && message.chat && message.chat.id;
    if (!chatId) {
      return OK_RESPONSE();
    }

    const chatIdStr = String(chatId);
    const fromUser = (message && message.from) || (message && message.chat) || {};
    const username = String(fromUser.username || '').trim();
    const firstName = String(fromUser.first_name || '').trim();

    const rawText =
      message && typeof message.text === 'string'
        ? message.text.trim()
        : message && typeof message.caption === 'string'
          ? message.caption.trim()
          : '';
    const lowerText = rawText.toLowerCase();

    // Register / upsert the sender in tg_pdf_users
    let tgUser = {
      chat_id: chatIdStr,
      username,
      first_name: firstName,
      free_used: 0,
      plan_status: 'free',
    };
    try {
      await env.DB.prepare(
        `INSERT INTO tg_pdf_users (chat_id, username, first_name)
         VALUES (?, ?, ?)
         ON CONFLICT(chat_id) DO UPDATE SET
           username = excluded.username,
           first_name = excluded.first_name`
      )
        .bind(chatIdStr, username, firstName)
        .run();

      const row = await env.DB.prepare(
        'SELECT chat_id, username, first_name, free_used, plan_status, plan_expires_at FROM tg_pdf_users WHERE chat_id = ? LIMIT 1'
      )
        .bind(chatIdStr)
        .first();
      if (row) tgUser = row;
    } catch (e) {}

    const freeUsedCount = Number(tgUser.free_used || 0);
    const isPlanActive = tgUser.plan_status === 'active';
    const isCommand =
      lowerText === '/start' ||
      lowerText.startsWith('/start ') ||
      lowerText === '/help' ||
      lowerText === '/status' ||
      lowerText === '/upgrade';

    // Handle /start or /help
    if (
      (!rawText && !(message.photo && message.photo.length)) ||
      lowerText === '/start' ||
      lowerText.startsWith('/start ') ||
      lowerText === '/help'
    ) {
      const statusLabel = getPlanStatusLabel(tgUser);
      await sendTelegramReply(
        botToken,
        chatId,
        `Welcome${firstName ? ', ' + firstName : ''}!\n` +
          `Status: ${statusLabel}\n\n` +
          `Send your 8-16 digit Application Number to fetch your LL PDF, or send /upgrade to upgrade your plan.`
      );
      return OK_RESPONSE();
    }

    // Handle /status
    if (lowerText === '/status') {
      const pendingReq = await env.DB.prepare(
        "SELECT id, utr_number, created_at FROM tg_plan_requests WHERE chat_id = ? AND status = 'pending' ORDER BY id DESC LIMIT 1"
      )
        .bind(chatIdStr)
        .first()
        .catch(() => null);

      const planLabel = isPlanActive ? 'Active Upgraded Plan' : 'Free Plan';
      const usageDisplay = freeUsedCount >= 1 ? '1/1' : '0/1';
      let reply = `Plan Status: ${planLabel}\nFree Trial Usage: ${usageDisplay}`;
      if (tgUser.plan_expires_at && isPlanActive) {
        reply += `\nExpires: ${tgUser.plan_expires_at}`;
      }
      if (pendingReq) {
        reply += `\nPending Upgrade Request: #${pendingReq.id} (PENDING admin verification)`;
      } else {
        reply += '\nPending Upgrade Request: None';
      }
      await sendTelegramReply(botToken, chatId, reply);
      return OK_RESPONSE();
    }

    // Handle /upgrade
    if (lowerText === '/upgrade') {
      const upi = await getUpiConfig(env);
      const upiId = (upi && upi.vpa) || 'N/A';
      const upiName = (upi && upi.merchantName) || 'Admin';
      await sendTelegramReply(
        botToken,
        chatId,
        `Upgrade your LL PDF Plan:\n\n` +
          `UPI ID: ${upiId}\n` +
          `Name: ${upiName}\n\n` +
          `Please complete the payment and send the payment screenshot photo (or 12-digit UTR) right here in this chat for admin verification.`
      );
      return OK_RESPONSE();
    }

    // Handle payment submission in Telegram (photo OR 12-digit UTR)
    const hasPhoto = Array.isArray(message.photo) && message.photo.length > 0;
    const utrMatch = !isCommand ? rawText.match(/\b(\d{12})\b/) : null;
    const startsWithUtr = /^utr\b/i.test(rawText);
    const isUtrSubmission = Boolean(utrMatch && (freeUsedCount >= 1 || startsWithUtr));

    if (hasPhoto || isUtrSubmission) {
      const photoFileId = hasPhoto
        ? String(message.photo[message.photo.length - 1].file_id || '')
        : '';
      const utrNumber = utrMatch ? utrMatch[1] : '';

      await env.DB.prepare(
        `INSERT INTO tg_plan_requests (chat_id, username, first_name, utr_number, photo_file_id, status)
         VALUES (?, ?, ?, ?, ?, 'pending')`
      )
        .bind(chatIdStr, username, firstName, utrNumber, photoFileId)
        .run();

      try {
        const displayName = escapeTgHtml(firstName || 'Unknown');
        const displayUser = username ? `@${escapeTgHtml(username)}` : 'N/A';
        const utrLine = utrNumber ? `\n💳 <b>UTR:</b> <code>${escapeTgHtml(utrNumber)}</code>` : '';
        const photoLine = photoFileId
          ? `\n🖼 <b>Photo File ID:</b> <code>${escapeTgHtml(photoFileId)}</code>`
          : '\n🖼 <b>Photo:</b> None';
        await sendTelegramAlert(
          env,
          `💰 <b>NEW TG PDF PLAN UPGRADE REQUEST</b>\n━━━━━━━━━━━━━━━━━━\n` +
            `👤 <b>Name:</b> ${displayName}\n` +
            `🔖 <b>Username:</b> ${displayUser}\n` +
            `🆔 <b>Chat ID:</b> <code>${escapeTgHtml(chatIdStr)}</code>` +
            utrLine +
            photoLine +
            `\n📌 <b>Status:</b> PENDING admin verification`
        );
      } catch (e) {}

      await sendTelegramReply(
        botToken,
        chatId,
        'Payment received! Your upgrade request is PENDING admin verification.'
      );
      return OK_RESPONSE();
    }

    // Validate 8-16 digit Application Number
    if (!/^\d{8,16}$/.test(rawText)) {
      await sendTelegramReply(
        botToken,
        chatId,
        'Please send a valid 8-16 digit Application Number (digits only), or send /upgrade to upgrade your plan.'
      );
      return OK_RESPONSE();
    }

    const appNo = rawText;

    const existing = await env.DB.prepare(
      'SELECT id, user_id, application_number, status, pdf_url, admin_remarks, fee_amount FROM ll_pdf_requests WHERE application_number = ? ORDER BY id DESC LIMIT 1'
    )
      .bind(appNo)
      .first();

    if (existing) {
      if (existing.status === 'completed' && existing.pdf_url) {
        const baseUrl = String(env.PUBLIC_SITE_URL || 'https://kpcyber.in').replace(/\/+$/, '');
        const rawUrl = String(existing.pdf_url);
        const fullUrl = rawUrl.startsWith('/api/files/') ? `${baseUrl}${rawUrl}` : rawUrl;

        if (rawUrl.startsWith('data:')) {
          await sendTelegramReply(
            botToken,
            chatId,
            `Your LL PDF for #${appNo} is ready! Please download it from your dashboard at ${baseUrl}.`
          );
        } else {
          await sendTelegramReply(
            botToken,
            chatId,
            `Your LL PDF for #${appNo} is ready!\nDownload link: ${fullUrl}`
          );
        }
        return OK_RESPONSE();
      }

      if (existing.status === 'pending') {
        await sendTelegramReply(
          botToken,
          chatId,
          `Your LL PDF request for #${appNo} is still processing. Please check back shortly.`
        );
        return OK_RESPONSE();
      }

      if (existing.status === 'rejected') {
        const reason = existing.admin_remarks || 'Record not found';
        await sendTelegramReply(
          botToken,
          chatId,
          `Your LL PDF request for #${appNo} was rejected.\nReason: ${reason}`
        );
        return OK_RESPONSE();
      }
    }

    // Check eligibility: active plan OR free_used < 1
    const isEligible = isPlanActive || freeUsedCount < 1;
    if (!isEligible) {
      await sendTelegramReply(
        botToken,
        chatId,
        'Your 1 free trial PDF has been used. Please send /upgrade and submit your payment screenshot/UTR right here to upgrade your plan.'
      );
      return OK_RESPONSE();
    }

    // Verify application exists and is approved
    const appRow = await env.DB.prepare(
      'SELECT id, user_id, application_number, status FROM applications WHERE application_number = ? ORDER BY id DESC LIMIT 1'
    )
      .bind(appNo)
      .first();

    if (!appRow || appRow.status !== 'approved') {
      await sendTelegramReply(
        botToken,
        chatId,
        'Only approved applications can fetch LL PDF.'
      );
      return OK_RESPONSE();
    }

    const userRow = await env.DB.prepare(
      'SELECT id FROM users WHERE telegram_chat_id = ? LIMIT 1'
    )
      .bind(chatIdStr)
      .first();

    const targetUserId = userRow ? userRow.id : appRow.user_id;

    await env.DB.prepare(
      "INSERT INTO ll_pdf_requests (user_id, application_number, fee_amount, status, tg_chat_id) VALUES (?, ?, 0, 'pending', ?)"
    )
      .bind(targetUserId, appNo, chatIdStr)
      .run();

    let trialNote = '';
    if (!isPlanActive) {
      await env.DB.prepare(
        'UPDATE tg_pdf_users SET free_used = free_used + 1 WHERE chat_id = ?'
      )
        .bind(chatIdStr)
        .run();
      trialNote = ' (This used your 1 free trial PDF.)';
    }

    await sendTelegramReply(
      botToken,
      chatId,
      `Your LL PDF request for #${appNo} has been queued! Our bot is fetching it from the source—you'll receive it here as soon as it's ready.${trialNote}`
    );

    return OK_RESPONSE();
  } catch (err) {
    console.error('Telegram PDF bot webhook error:', err);
    return OK_RESPONSE();
  }
}
