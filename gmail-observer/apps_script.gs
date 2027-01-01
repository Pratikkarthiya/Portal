// Google Apps Script — KP Cyber FamApp / Bank Gmail Payment Observer
// Setup:
// 1. Go to https://script.google.com -> New project -> paste this code.
// 2. Replace OBSERVER_SECRET below with your Cloudflare Pages secret
//    (OBSERVER_SECRET, GMAIL_OBSERVER_SECRET, or LL_WORKER_SECRET).
// 3. Click Triggers (clock icon on left) -> Add Trigger:
//    Function: checkPaymentEmails | Event source: Time-driven | Minutes timer: Every minute
// 4. Run testObserverConnection() once to verify you get HTTP 200.

const PORTAL_GMAIL_WEBHOOK = 'https://kpcyber.in/api/v1/observers/gmail';
const OBSERVER_SECRET = 'PASTE_YOUR_OBSERVER_SECRET_HERE';

function checkPaymentEmails() {
  // Matches unread FamApp / UPI / Indian Bank credit emails from the last 2 days
  const query = 'is:unread newer_than:2d (from:famapp OR from:fampay OR from:paytm OR from:phonepe OR "successfully received" OR "credited" OR "money received") ("UTR" OR "UPI Ref" OR "RRN" OR "Ref No")';
  const threads = GmailApp.search(query, 0, 25);

  for (const thread of threads) {
    const messages = thread.getMessages();
    for (const msg of messages) {
      if (!msg.isUnread()) continue;

      const payload = {
        from: msg.getFrom(),
        subject: msg.getSubject(),
        body: msg.getPlainBody()
      };

      try {
        const res = UrlFetchApp.fetch(PORTAL_GMAIL_WEBHOOK, {
          method: 'post',
          contentType: 'application/json',
          headers: { 'X-Observer-Key': OBSERVER_SECRET },
          payload: JSON.stringify(payload),
          muteHttpExceptions: true
        });

        const code = res.getResponseCode();
        Logger.log('Gmail observer response (' + code + '): ' + res.getContentText());
        if (code >= 200 && code < 300) {
          msg.markRead();
        }
      } catch (err) {
        Logger.log('Error sending email to portal: ' + err);
      }
    }
  }
}

function testObserverConnection() {
  const res = UrlFetchApp.fetch(PORTAL_GMAIL_WEBHOOK, {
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
