const express = require('express');
const { queryOne, queryAll } = require('../db');

const router = express.Router();

const YOUPI_CONFIG = {
  vpa: 'karthiya1@fam',
  merchantName: 'Pratik Karthiya',
  verificationMode: 'MANUAL_UTR'
};

function getUpiConfigNode() {
  try {
    const rows = queryAll("SELECT key, value FROM system_settings WHERE key IN ('upi_vpa', 'upi_merchant_name')");
    const map = {};
    (rows || []).forEach(r => { map[r.key] = r.value; });
    return {
      vpa: (map.upi_vpa || '').trim() || YOUPI_CONFIG.vpa,
      merchantName: (map.upi_merchant_name || '').trim() || YOUPI_CONFIG.merchantName
    };
  } catch (e) {
    return { vpa: YOUPI_CONFIG.vpa, merchantName: YOUPI_CONFIG.merchantName };
  }
}

function requireUser(req, res, next) {
  if (!req.session.userId) {
    return res.status(401).json({ error: 'Please log in first' });
  }
  next();
}

/**
 * 1. Get YouPI payment parameters & batch status for 5-application cycle
 */
router.get('/config', requireUser, (req, res) => {
  const user = queryOne('SELECT id, name, application_fee, payment_mode FROM users WHERE id = ?', [req.session.userId]);
  const feePerApp = user && user.application_fee ? user.application_fee : 200.00;
  const paymentMode = user && user.payment_mode ? user.payment_mode : 'batch';

  const unpaidCount = queryOne(
    'SELECT COUNT(*) as c FROM applications WHERE user_id = ? AND payment_status = "unpaid"',
    [req.session.userId]
  ).c;

  // Batch fee is 5 * single fee
  const batchFee = feePerApp * 5;

  const upi = getUpiConfigNode();
  res.json({
    vpa: upi.vpa,
    merchantName: upi.merchantName,
    feePerApp: feePerApp,
    batchFee: batchFee,
    paymentMode: paymentMode,
    isOneTimePayment: paymentMode === 'one_time',
    unpaidCount: unpaidCount,
    slotNumber: (unpaidCount % 5) + 1, // 1 to 5
    is5thApp: unpaidCount === 4,
    verificationMode: YOUPI_CONFIG.verificationMode
  });
});

/**
 * 2. Create YouPI session for 5-application batch
 */
router.post('/create-session', requireUser, (req, res) => {
  const { applicationNumber } = req.body;
  const user = queryOne('SELECT id, name, application_fee FROM users WHERE id = ?', [req.session.userId]);
  const feePerApp = user && user.application_fee ? user.application_fee : 200.00;
  const batchFee = feePerApp * 5;

  const orderId = 'BATCH5-' + Date.now().toString(36).toUpperCase();

  const upi = getUpiConfigNode();
  res.json({
    success: true,
    orderId: orderId,
    vpa: upi.vpa,
    merchantName: upi.merchantName,
    feePerApp: feePerApp,
    batchFee: batchFee,
    amount: batchFee, // exact total for all 5 applications
    currency: 'INR',
    verificationMode: 'MANUAL_UTR',
    instructions: `Batch payment of ₹${batchFee.toFixed(2)} for 5 applications. Scan & pay via UPI, then submit UTR.`
  });
});

/**
 * 3. Android Observer Gateway Endpoints (Pair, Heartbeat, Events, SMS)
 */
router.post('/v1/pollers/android/pair', (req, res) => {
  const { deviceName } = req.body || {};
  const cleanName = deviceName ? String(deviceName).replace(/[^a-zA-Z0-9_-]/g, '-') : 'ANDROID-PHONE';
  res.json({
    paired: true,
    deviceId: 'OBSERVER-' + cleanName.toUpperCase(),
    signingKey: 'youpi-secret-key-2024',
    merchantId: '00000000-0000-0000-0000-000000000001'
  });
});

router.post('/v1/pollers/android/heartbeat', (req, res) => {
  res.json({ status: 'ok', timestamp: Date.now() });
});

router.post('/v1/pollers/android/events', (req, res) => {
  const { bankReferenceNumber, amount, rawNotification } = req.body || {};
  let finalUtr = bankReferenceNumber ? String(bankReferenceNumber).trim() : null;
  if (!finalUtr && rawNotification && rawNotification.text) {
    const match = rawNotification.text.match(/\b\d{12}\b/);
    if (match) finalUtr = match[0];
  }

  let finalAmount = Number(amount) || 250.00;
  let updatedCount = 0;

  if (finalUtr) {
    try {
      runSql(`
        INSERT INTO bank_events (utr, amount, sender_vpa, raw_text)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(utr) DO UPDATE SET amount = excluded.amount
      `, [finalUtr, finalAmount, req.body.senderVpa || req.body.sender || '', rawNotification ? JSON.stringify(rawNotification) : '']);
    } catch (e) {}

    const apps = queryAll('SELECT id, user_id FROM applications WHERE payment_id = ? AND payment_status != "paid"', [finalUtr]);
    for (const app of apps) {
      runSql(
        'UPDATE applications SET payment_status = "paid", payment_amount = ?, paid_at = CURRENT_TIMESTAMP WHERE id = ?',
        [finalAmount, app.id]
      );
      updatedCount++;
    }
    if (apps.length > 0) {
      try {
        runSql('UPDATE bank_events SET used_by_user_id = ?, used_for = "applications" WHERE utr = ?', [apps[0].user_id, finalUtr]);
      } catch (e) {}
    }
  }

  res.json({ success: true, matched: updatedCount > 0, updatedCount, utr: finalUtr, amount: finalAmount });
});

module.exports = router;
