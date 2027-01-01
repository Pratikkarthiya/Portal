import { getSession, jsonResponse, arrayBufferToBase64, sendTelegramAlert, escapeTgHtml, getPortalShutdownState, getUpiConfig } from '../../../utils.js';

export async function onRequestGet({ request, env }) {
  const session = await getSession(request, env);
  if (!session || session.user_type !== 'user') {
    return jsonResponse({ error: 'Please log in first' }, 401);
  }

  const user = await env.DB.prepare(
    'SELECT id, name, email, application_fee, wallet_balance FROM users WHERE id = ?'
  ).bind(session.user_id).first();

  const { results: transactions } = await env.DB.prepare(
    'SELECT id, type, amount, balance_after, reference_id, description, receipt_url, status, created_at FROM wallet_transactions WHERE user_id = ? ORDER BY id DESC LIMIT 100'
  ).bind(session.user_id).all();

  return jsonResponse({
    success: true,
    walletBalance: user ? (user.wallet_balance || 0.00) : 0.00,
    applicationFee: user ? (user.application_fee || 200.00) : 200.00,
    transactions: transactions || []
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

    let amount = 0;
    let utrNumber = '';
    let receiptUrl = '';

    const contentType = request.headers.get('content-type') || '';
    if (contentType.includes('multipart/form-data')) {
      const formData = await request.formData();
      amount = parseFloat(formData.get('amount') || '0');
      utrNumber = (formData.get('utrNumber') || '').trim();
      const receipt = formData.get('receipt');

      if (receipt && receipt.size > 0) {
        const receiptKey = `wallet-${Date.now()}-${Math.round(Math.random() * 1e9)}.jpg`;
        if (env.UPLOADS) {
          await env.UPLOADS.put(receiptKey, await receipt.arrayBuffer(), {
            httpMetadata: { contentType: receipt.type || 'image/jpeg' }
          });
          receiptUrl = `/api/files/${receiptKey}`;
        } else {
          const buf = await receipt.arrayBuffer();
          receiptUrl = `data:${receipt.type || 'image/jpeg'};base64,${arrayBufferToBase64(buf)}`;
        }
      }
    } else {
      const body = await request.json().catch(() => ({}));
      amount = parseFloat(body.amount || '0');
      utrNumber = (body.utrNumber || '').trim();
      receiptUrl = body.receiptUrl || '';
    }

    if (!amount || amount < 10) {
      return jsonResponse({ error: 'Minimum wallet top-up amount is ₹10.00' }, 400);
    }

    const hasValidUtr = Boolean(utrNumber && utrNumber.length >= 6);
    if (!hasValidUtr && !receiptUrl) {
      return jsonResponse({ error: 'Please provide your 12-digit Bank UTR / Transaction ID or upload a payment screenshot' }, 400);
    }

    const user = await env.DB.prepare('SELECT id, name, email, wallet_balance FROM users WHERE id = ?').bind(session.user_id).first();
    const currentBalance = user && user.wallet_balance ? Number(user.wallet_balance) : 0.00;

    if (receiptUrl && !hasValidUtr) {
      const photoRef = 'PHOTO-' + Date.now();
      const res = await env.DB.prepare(`
        INSERT INTO wallet_transactions (user_id, type, amount, balance_after, reference_id, description, receipt_url, status, created_at)
        VALUES (?, 'credit', ?, ?, ?, 'Wallet top-up (Screenshot - Pending Admin Verification)', ?, 'pending', datetime("now"))
      `).bind(session.user_id, amount, currentBalance, photoRef, receiptUrl).run();

      try {
        const candidateLabel = user ? `${escapeTgHtml(user.name)} (${escapeTgHtml(user.email)})` : `User #${session.user_id}`;
        const timeStr = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
        await sendTelegramAlert(env, `🕒 <b>KP CYBER — WALLET TOP-UP PENDING VERIFICATION!</b>\n━━━━━━━━━━━━━━━━━━\n👤 <b>Candidate:</b> ${candidateLabel}\n💵 <b>Amount Requested:</b> ₹${amount.toFixed(2)}\n🧾 <b>Ref:</b> <code>${photoRef}</code>\n📸 <b>Proof:</b> Payment screenshot uploaded (no UTR)\n⏰ <b>Time:</b> ${timeStr}\n🔗 <a href="https://kpcyber.in/admin">Open Admin Wallet Ledger</a>`);
      } catch (e) {
        console.error('Telegram wallet pending alert error:', e);
      }

      return jsonResponse({
        success: true,
        pending: true,
        status: 'pending',
        message: 'Payment screenshot submitted! Pending admin verification.',
        transactionId: res.meta ? res.meta.last_row_id : null
      });
    }

    // Check if this UTR was already submitted in wallet transactions
    const duplicate = await env.DB.prepare(
      'SELECT id FROM wallet_transactions WHERE reference_id = ? AND status != "rejected"'
    ).bind(utrNumber).first();

    if (duplicate) {
      return jsonResponse({ error: `❌ UTR / Transaction Ref "${utrNumber}" has already been submitted and processed.` }, 400);
    }

    // Strict Real-Time Bank Verification Check
    // Verify against incoming bank events from Android observer
    const bankEvent = await env.DB.prepare(
      'SELECT id, amount, used_by_user_id FROM bank_events WHERE utr = ?'
    ).bind(utrNumber).first();

    if (!bankEvent) {
      const upi = await getUpiConfig(env);
      return jsonResponse({
        error: `❌ Payment Failed: UTR "${utrNumber}" is invalid or not received by bank. Please ensure you transferred ₹${amount.toFixed(2)} to UPI ID ${upi.vpa} and entered the genuine 12-digit UTR.`
      }, 400);
    }

    if (bankEvent.used_by_user_id) {
      return jsonResponse({
        error: `❌ Payment Rejected: UTR "${utrNumber}" was already claimed and credited to an account.`
      }, 400);
    }

    if (Number(bankEvent.amount) < amount) {
      return jsonResponse({
        error: `❌ Amount Mismatch: Bank received ₹${Number(bankEvent.amount).toFixed(2)}, which is less than the requested top-up of ₹${amount.toFixed(2)}.`
      }, 400);
    }

    // Atomically claim bank event so concurrent requests cannot double-credit the same UTR
    const claimRes = await env.DB.prepare(
      'UPDATE bank_events SET used_by_user_id = ?, used_for = "wallet" WHERE id = ? AND used_by_user_id IS NULL'
    ).bind(session.user_id, bankEvent.id).run();

    if (!claimRes.meta || claimRes.meta.changes === 0) {
      return jsonResponse({
        error: `❌ Payment Rejected: UTR "${utrNumber}" was already claimed and credited to an account.`
      }, 400);
    }

    // Legitimate bank payment verified -> Atomically credit wallet balance
    await env.DB.prepare(
      'UPDATE users SET wallet_balance = COALESCE(wallet_balance, 0) + ? WHERE id = ?'
    ).bind(amount, session.user_id).run();
    const balRow = await env.DB.prepare('SELECT wallet_balance FROM users WHERE id = ?').bind(session.user_id).first();
    const newBalance = balRow ? Number(balRow.wallet_balance || 0) : (currentBalance + amount);

    const res = await env.DB.prepare(`
      INSERT INTO wallet_transactions (user_id, type, amount, balance_after, reference_id, description, receipt_url, status, created_at)
      VALUES (?, 'credit', ?, ?, ?, 'Prepaid Wallet Top-up (Verified UPI)', ?, 'approved', datetime("now"))
    `).bind(session.user_id, amount, newBalance, utrNumber, receiptUrl).run();

    // Send Telegram alert to admin
    try {
      const candidateLabel = user ? `${escapeTgHtml(user.name)} (${escapeTgHtml(user.email)})` : `User #${session.user_id}`;
      const escUtr = escapeTgHtml(utrNumber);
      const timeStr = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
      await sendTelegramAlert(env, `💰 <b>KP CYBER — WALLET TOP-UP!</b>\n━━━━━━━━━━━━━━━━━━\n👤 <b>Candidate:</b> ${candidateLabel}\n💵 <b>Amount Credited:</b> ₹${amount.toFixed(2)}\n🏦 <b>New Wallet Balance:</b> ₹${newBalance.toFixed(2)}\n🧾 <b>Verified UTR:</b> <code>${escUtr}</code>\n⏰ <b>Time:</b> ${timeStr}\n🔗 <a href="https://kpcyber.in/admin">Open Admin Wallet Ledger</a>`);
    } catch (e) {
      console.error('Telegram wallet alert error:', e);
    }

    return jsonResponse({
      success: true,
      message: `🎉 ₹${amount.toFixed(2)} added to your wallet successfully! New Balance: ₹${newBalance.toFixed(2)}.`,
      newBalance,
      transactionId: res.meta ? res.meta.last_row_id : null
    });
  } catch (err) {
    console.error('Wallet topup error:', err);
    return jsonResponse({ error: 'Wallet top-up failed: ' + err.message }, 500);
  }
}
