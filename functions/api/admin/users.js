import { getSession, jsonResponse } from '../../utils.js';

async function ensureVoterFeeColumn(env) {
  try {
    await env.DB.prepare('ALTER TABLE users ADD COLUMN voter_mobile_link_fee REAL').run();
  } catch (e) {}
  try {
    await env.DB.prepare("ALTER TABLE users ADD COLUMN ll_pdf_mode TEXT DEFAULT 'approved_only'").run();
  } catch (e) {}
}

export async function onRequestGet({ request, env }) {
  const session = await getSession(request, env);
  if (!session || session.user_type !== 'admin') {
    return jsonResponse({ error: 'Admin access required' }, 401);
  }

  await ensureVoterFeeColumn(env);

  const { results: users } = await env.DB.prepare(`
    SELECT u.id, u.name, u.email, u.application_fee, u.ll_pdf_fee, u.ll_pdf_mode, u.voter_mobile_link_fee, u.wallet_balance, u.payment_mode, u.telegram_chat_id, u.created_at,
           COUNT(a.id) as total_applications,
           SUM(CASE WHEN a.status = 'pending' THEN 1 ELSE 0 END) as pending,
           SUM(CASE WHEN a.status = 'approved' THEN 1 ELSE 0 END) as approved,
           SUM(CASE WHEN a.status = 'rejected' THEN 1 ELSE 0 END) as rejected,
           SUM(CASE WHEN a.payment_status = 'paid' THEN a.payment_amount ELSE 0 END) as total_paid
    FROM users u
    LEFT JOIN applications a ON u.id = a.user_id
    GROUP BY u.id
    ORDER BY u.created_at DESC
  `).all();

  return jsonResponse({ users });
}

export async function onRequestPost({ request, env }) {
  const session = await getSession(request, env);
  if (!session || session.user_type !== 'admin') {
    return jsonResponse({ error: 'Admin access required' }, 401);
  }

  await ensureVoterFeeColumn(env);

  const { name, email, password, applicationFee, llPdfFee, llPdfMode, voterMobileLinkFee, voter_mobile_link_fee, paymentMode, telegramChatId } = await request.json();
  if (!name || !email || !password) {
    return jsonResponse({ error: 'Name, email, and password required' }, 400);
  }

  const existing = await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(email).first();
  if (existing) {
    return jsonResponse({ error: 'User with this email already exists' }, 409);
  }

  let fee = parseFloat(applicationFee); if (!Number.isFinite(fee) || fee <= 0) { fee = 50.00; try { const rateRow = await env.DB.prepare('SELECT value FROM system_settings WHERE key = ?').bind('default_application_fee').first(); const parsedRate = parseFloat(rateRow?.value); if (Number.isFinite(parsedRate) && parsedRate > 0) fee = parsedRate; } catch (e) {} }
  const pdfFee = parseFloat(llPdfFee) >= 0 ? parseFloat(llPdfFee) : 20.00;
  const pdfMode = llPdfMode === 'all' ? 'all' : 'approved_only';
  const rawVoterFee = voterMobileLinkFee !== undefined ? voterMobileLinkFee : voter_mobile_link_fee;
  let voterFee = null;
  if (rawVoterFee !== null && rawVoterFee !== undefined && String(rawVoterFee).trim() !== '') {
    const parsedVoterFee = parseFloat(rawVoterFee);
    if (!Number.isFinite(parsedVoterFee) || parsedVoterFee < 0) {
      return jsonResponse({ error: 'Voter link fee must be a valid number >= 0 (or blank for default)' }, 400);
    }
    voterFee = parsedVoterFee;
  }
  const mode = paymentMode === 'batch' ? 'batch' : 'one_time';
  const tgChatId = telegramChatId ? String(telegramChatId).trim() : '';

  const result = await env.DB.prepare(
    'INSERT INTO users (name, email, password, application_fee, ll_pdf_fee, ll_pdf_mode, voter_mobile_link_fee, payment_mode, telegram_chat_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).bind(name, email, password, fee, pdfFee, pdfMode, voterFee, mode, tgChatId).run();

  return jsonResponse({
    success: true,
    message: `User created (${mode === 'one_time' ? 'One-Time Payment' : '5-Batch Payment'}, fee ₹${fee.toFixed(2)})`,
    userId: result.meta.last_row_id
  });
}
