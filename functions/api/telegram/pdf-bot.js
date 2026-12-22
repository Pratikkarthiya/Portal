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

export async function onRequestPost({ request, env }) {
  try {
    const botToken = String(env.LL_PDF_BOT_TOKEN || env.TELEGRAM_BOT_TOKEN || '').trim();
    if (!botToken) {
      return OK_RESPONSE();
    }

    const update = await request.json().catch(() => null);
    const message = update && (update.message || update.edited_message);
    const chatId = message && message.chat && message.chat.id;
    const rawText = message && typeof message.text === 'string' ? message.text.trim() : '';

    if (!chatId) {
      return OK_RESPONSE();
    }

    if (!rawText || rawText === '/start' || rawText === '/help' || rawText.startsWith('/start ')) {
      await sendTelegramReply(
        botToken,
        chatId,
        'Welcome! Send your 8-16 digit Application Number to check or fetch your LL PDF.'
      );
      return OK_RESPONSE();
    }

    if (!/^\d{8,16}$/.test(rawText)) {
      await sendTelegramReply(
        botToken,
        chatId,
        'Please send a valid 8-16 digit Application Number (digits only).'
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
        const fullUrl = rawUrl.startsWith('/api/files/')
          ? `${baseUrl}${rawUrl}`
          : rawUrl;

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
          `Your LL PDF request for #${appNo} is currently pending/processing. Please check back shortly.`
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
      .bind(String(chatId))
      .first();

    const targetUserId = userRow ? userRow.id : appRow.user_id;

    await env.DB.prepare(
      "INSERT INTO ll_pdf_requests (user_id, application_number, fee_amount, status) VALUES (?, ?, 0, 'pending')"
    )
      .bind(targetUserId, appNo)
      .run();

    await sendTelegramReply(
      botToken,
      chatId,
      `Your LL PDF request for #${appNo} has been queued! You'll get it as soon as it's ready.`
    );

    return OK_RESPONSE();
  } catch (err) {
    console.error('Telegram PDF bot webhook error:', err);
    return OK_RESPONSE();
  }
}
