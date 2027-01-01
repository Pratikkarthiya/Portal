// Google Apps Script — KP Cyber FamApp / Axis / Indian Bank Gmail Payment Observer
// Supports BOTH:
//   (A) 1-minute automatic backup trigger (checkPaymentEmails)
//   (B) On-demand instant Web App ping from "I Have Paid — Check Now" (~1-2s!)
//
// Setup:
// 1. Go to https://script.google.com -> New project -> paste this code.
// 2. Replace OBSERVER_SECRET below with your Cloudflare Pages secret
//    (OBSERVER_SECRET, GMAIL_OBSERVER_SECRET, or LL_WORKER_SECRET).
// 3. Click Triggers (clock icon) -> Add Trigger:
//    Function: checkPaymentEmails | Event source: Time-driven | Minutes timer: Every minute
// 4. For instant check on "Check Now":
//    Click Deploy -> Manage deployments -> Edit (or New deployment) -> Web app
//    Execute as: Me | Who has access: Anyone -> Deploy -> copy the Web app URL
//    Paste that URL in Admin Console -> Payments & UTRs -> Gmail Observer -> Set Instant URL.

const PORTAL_GMAIL_WEBHOOK = 'https://portal-2a3.pages.dev/api/v1/observers/gmail';
const OBSERVER_SECRET = 'PASTE_YOUR_OBSERVER_SECRET_HERE';

// Exclude Google Security Alerts so they never get touched or marked read
const PAYMENT_QUERY = 'is:unread newer_than:2d -subject:"Security alert" -from:accounts.google.com (from:axis OR from:famapp OR from:fampay OR from:paytm OR from:phonepe OR from:gpay OR "credited" OR "received" OR "UPI/P2A" OR "UPI/P2M" OR "UTR" OR "RRN")';

function htmlToPlain_(html) {
  return String(html || '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|td|li|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&#(\d+);/g, function(_, n) { return String.fromCharCode(Number(n)); })
    .replace(/[ \t]+/g, ' ')
    .trim();
}

function getEmailText_(msg) {
  var plain = '';
  try { plain = String(msg.getPlainBody() || '').trim(); } catch (e) {}
  // Fallback to stripped HTML body if plain text is missing or lacks a 12-digit UTR/UPI ref
  if (!plain || !/\b\d{12}\b/.test(plain)) {
    try {
      var htmlText = htmlToPlain_(msg.getBody());
      if (htmlText && (/\b\d{12}\b/.test(htmlText) || !plain)) {
        return htmlText;
      }
    } catch (e) {}
  }
  return plain;
}

function jsonOut_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function isAuthorized_(e) {
  var provided = '';
  if (e && e.parameter && e.parameter.key) {
    provided = String(e.parameter.key).trim();
  }
  if (!provided && e && e.postData && e.postData.contents) {
    try {
      var data = JSON.parse(e.postData.contents);
      if (data && (data.secret || data.key)) {
        provided = String(data.secret || data.key).trim();
      }
    } catch (err) {}
  }
  return Boolean(OBSERVER_SECRET && provided && provided === OBSERVER_SECRET);
}

function doGet(e) {
  if (!isAuthorized_(e)) {
    return jsonOut_({ ok: false, error: 'Unauthorized' });
  }
  return jsonOut_(checkPaymentEmails());
}

function doPost(e) {
  if (!isAuthorized_(e)) {
    return jsonOut_({ ok: false, error: 'Unauthorized' });
  }
  return jsonOut_(checkPaymentEmails());
}

function checkPaymentEmails() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(4000)) {
    return { ok: true, busy: true, checked: 0, matched: 0 };
  }

  var checked = 0;
  var matched = 0;
  var skipped = 0;
  var errors = 0;
  try {
    var threads = GmailApp.search(PAYMENT_QUERY, 0, 25);

    for (var i = 0; i < threads.length; i++) {
      var messages = threads[i].getMessages();
      for (var j = 0; j < messages.length; j++) {
        var msg = messages[j];
        if (!msg.isUnread()) continue;
        checked++;

        var payload = {
          from: msg.getFrom(),
          subject: msg.getSubject(),
          body: getEmailText_(msg)
        };

        try {
          var res = UrlFetchApp.fetch(PORTAL_GMAIL_WEBHOOK, {
            method: 'post',
            contentType: 'application/json',
            headers: { 'X-Observer-Key': OBSERVER_SECRET },
            payload: JSON.stringify(payload),
            muteHttpExceptions: true
          });

          var code = res.getResponseCode();
          var text = res.getContentText();
          Logger.log('[' + code + '] ' + msg.getSubject() + ' -> ' + text);

          if (code >= 200 && code < 300) {
            var bodyJson = null;
            try { bodyJson = JSON.parse(text); } catch (parseErr) {}

            msg.markRead();
            if (bodyJson && bodyJson.matched) matched++;
            else if (bodyJson && bodyJson.skipped) skipped++;
          } else {
            errors++;
          }
        } catch (err) {
          errors++;
          Logger.log('Error sending email to portal: ' + err);
        }
      }
    }
    return { ok: errors === 0, checked: checked, matched: matched, skipped: skipped, errors: errors };
  } finally {
    lock.releaseLock();
  }
}

function testObserverConnection() {
  var res = UrlFetchApp.fetch(PORTAL_GMAIL_WEBHOOK, {
    method: 'post',
    contentType: 'application/json',
    headers: { 'X-Observer-Key': OBSERVER_SECRET },
    payload: JSON.stringify({
      from: 'test@example.com',
      subject: 'Observer connection test',
      body: 'No payment here - verifying X-Observer-Key auth only.'
    }),
    muteHttpExceptions: true
  });
  Logger.log('Test status: ' + res.getResponseCode() + ' | Body: ' + res.getContentText());
}

function debugLastPaymentEmails() {
  var threads = GmailApp.search('newer_than:2d -subject:"Security alert" (axis OR famapp OR fampay OR credited OR received OR UPI)', 0, 5);
  Logger.log('Found threads: ' + threads.length);
  for (var i = 0; i < threads.length; i++) {
    var msgs = threads[i].getMessages();
    var m = msgs[msgs.length - 1];
    Logger.log('#' + (i + 1) + ' unread=' + m.isUnread() + ' from=' + m.getFrom() + ' subject=' + m.getSubject());
  }
}
