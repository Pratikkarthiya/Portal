// Google Apps Script — KP Cyber FamApp / Bank Gmail Payment Observer
// Setup:
// 1. Go to https://script.google.com -> New project -> paste this code.
// 2. Click Triggers (clock icon on left) -> Add Trigger:
//    Function: checkPaymentEmails | Event source: Time-driven | Minutes timer: Every minute
// 3. Authorize Gmail & external URL access once.

const PORTAL_GMAIL_WEBHOOK = 'https://portal-2a3.pages.dev/api/v1/observers/gmail';
const OBSERVER_SECRET = 'PASTE_YOUR_LL_WORKER_SECRET_HERE';

function checkPaymentEmails() {
  // Matches unread FamApp or Bank credit emails from the last 2 days
  const query = 'is:unread newer_than:2d (from:famapp OR "successfully received" OR "credited") "UTR"';
  const threads = GmailApp.search(query, 0, 20);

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
