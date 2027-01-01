// Google Apps Script — KP Cyber FamApp / Bank Gmail Payment Observer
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
//    Click Deploy -> New deployment -> Type: Web app
//    Execute as: Me | Who has access: Anyone -> Deploy -> copy the Web app URL
//    Paste that URL in Admin Console -> Payments & UTRs -> Gmail Observer -> Set Instant URL.
// 5. Run testObserverConnection() once to verify HTTP 200.

const PORTAL_GMAIL_WEBHOOK = 'https://kpcyber.in/api/v1/observers/gmail';
const OBSERVER_SECRET = 'PASTE_YOUR_OBSERVER_SECRET_HERE';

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
  try {
    // Matches unread FamApp / UPI / Indian Bank credit emails from the last 2 days
    var query = 'is:unread newer_than:2d (from:famapp OR from:fampay OR from:paytm OR from:phonepe OR "successfully received" OR "credited" OR "money received") ("UTR" OR "UPI Ref" OR "RRN" OR "Ref No")';
    var threads = GmailApp.search(query, 0, 25);

    for (var i = 0; i < threads.length; i++) {
      var messages = threads[i].getMessages();
      for (var j = 0; j < messages.length; j++) {
        var msg = messages[j];
        if (!msg.isUnread()) continue;
        checked++;

        var payload = {
          from: msg.getFrom(),
          subject: msg.getSubject(),
          body: msg.getPlainBody()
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
          Logger.log('Gmail observer response (' + code + '): ' + text);
          if (code >= 200 && code < 300) {
            msg.markRead();
            try {
              var bodyJson = JSON.parse(text);
              if (bodyJson && bodyJson.matched) matched++;
            } catch (parseErr) {}
          }
        } catch (err) {
          Logger.log('Error sending email to portal: ' + err);
        }
      }
    }
    return { ok: true, checked: checked, matched: matched };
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
