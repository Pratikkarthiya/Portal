const PORTAL_HOSTS = ['kpcyber.in', 'www.kpcyber.in', 'portal-2a3.pages.dev', 'localhost', '127.0.0.1'];
const PORTAL_CANDIDATES = [
  'https://kpcyber.in',
  'https://portal-2a3.pages.dev',
  'http://localhost:3000'
];

function isPortalTab(urlStr) {
  try {
    const u = new URL(urlStr);
    const isPortalHost = PORTAL_HOSTS.some((h) => u.hostname === h || u.hostname.endsWith('.' + h));
    return isPortalHost && (u.pathname.startsWith('/admin') || u.pathname.startsWith('/operator'));
  } catch (e) {
    return false;
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.action === 'FILL_CURRENT_TAB' && msg.payload) {
    handleFillActiveTab(msg.payload, msg.tabId)
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (msg && (msg.action === 'SEND_TO_EXAM_BOT' || msg.action === 'SEND_TO_ANY_SITE') && msg.payload) {
    handleSendFromPortal(msg.payload, sender?.tab)
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (msg && msg.action === 'SYNC_RESULT_TO_KP_CYBER' && msg.payload) {
    handleSyncResultToKpCyber(msg.payload)
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }
});

async function injectAndFillTab(tabId, payload) {
  await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    files: ['universal-fill.js']
  });
  const results = await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    func: (data) => (typeof window.__kpCyberUniversalFill === 'function' ? window.__kpCyberUniversalFill(data) : null),
    args: [payload]
  });
  const okFrame = (results || []).find((r) => r && r.result && r.result.success);
  if (okFrame) return okFrame.result;
  const firstErr = (results || []).find((r) => r && r.result && r.result.error);
  return firstErr ? firstErr.result : { success: false, error: 'No matching form fields found on this page.' };
}

async function handleFillActiveTab(payload, explicitTabId) {
  let tabId = explicitTabId;
  if (!tabId) {
    const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!activeTab) return { success: false, error: 'No active browser tab found.' };
    tabId = activeTab.id;
  }
  const stamped = { ...payload, queuedAt: Date.now() };
  await chrome.storage.local.set({ pendingUniversalFill: stamped });
  return injectAndFillTab(tabId, stamped);
}

async function handleSendFromPortal(payload, senderTab) {
  const stamped = { ...payload, queuedAt: Date.now() };
  await chrome.storage.local.set({
    pendingUniversalFill: stamped,
    pendingExamBotFill: stamped
  });

  // 1. If user set a custom target URL in popup, prefer matching or opening that URL
  const { customTargetUrl } = await chrome.storage.local.get('customTargetUrl');
  const allTabs = await chrome.tabs.query({});
  let targetTab = null;

  if (customTargetUrl) {
    try {
      const targetOrigin = new URL(customTargetUrl).origin;
      targetTab = allTabs.find((t) => t.url && t.url.startsWith(targetOrigin));
    } catch (e) {}
  }

  // 2. Otherwise pick an open non-KP-Cyber web tab (any website!)
  if (!targetTab) {
    targetTab = allTabs.find((t) =>
      t.id !== senderTab?.id &&
      t.url &&
      /^https?:\/\//i.test(t.url) &&
      !isPortalTab(t.url)
    );
  }

  if (targetTab) {
    await chrome.tabs.update(targetTab.id, { active: true });
    if (targetTab.windowId) {
      await chrome.windows.update(targetTab.windowId, { focused: true }).catch(() => {});
    }
    const res = await injectAndFillTab(targetTab.id, stamped);
    return { ...res, mode: 'filled_open_tab', targetUrl: targetTab.url };
  }

  // 3. If a customTargetUrl is configured and not open yet, open it
  if (customTargetUrl && /^https?:\/\//i.test(customTargetUrl)) {
    const newTab = await chrome.tabs.create({ url: customTargetUrl, active: true });
    setTimeout(() => {
      injectAndFillTab(newTab.id, stamped).catch(() => {});
    }, 1800);
    return { success: true, mode: 'opened_custom_url' };
  }

  // 4. Queued in extension popup for any site the user opens next
  return {
    success: true,
    mode: 'queued_for_popup',
    message: 'Candidate queued! Open any website and click the KP Cyber extension icon to Auto-Fill.'
  };
}

async function resolveActiveAdminOrigin() {
  const adminTabs = await chrome.tabs.query({
    url: [
      'https://kpcyber.in/admin*',
      'https://kpcyber.in/operator*',
      'https://www.kpcyber.in/admin*',
      'https://www.kpcyber.in/operator*',
      'https://portal-2a3.pages.dev/admin*',
      'https://portal-2a3.pages.dev/operator*',
      'https://*.portal-2a3.pages.dev/admin*',
      'https://*.portal-2a3.pages.dev/operator*',
      'http://localhost:3000/admin*',
      'http://localhost:3000/operator*',
      'http://127.0.0.1:3000/admin*',
      'http://127.0.0.1:3000/operator*'
    ]
  });

  const ordered = [];
  if (adminTabs && adminTabs.length > 0) {
    adminTabs.forEach((t) => {
      try {
        const origin = new URL(t.url).origin;
        if (!ordered.includes(origin)) ordered.push(origin);
      } catch (e) {}
    });
  }

  const stored = await chrome.storage.local.get('selectedPortalUrl');
  if (stored && stored.selectedPortalUrl && !ordered.includes(stored.selectedPortalUrl)) {
    ordered.push(stored.selectedPortalUrl);
  }
  PORTAL_CANDIDATES.forEach((u) => {
    if (!ordered.includes(u)) ordered.push(u);
  });

  for (const baseUrl of ordered) {
    try {
      const res = await fetch(`${baseUrl}/api/admin/applications`, { credentials: 'include' });
      if (res.ok) {
        const data = await res.json();
        return { baseUrl, applications: data.applications || [], adminTabs };
      }
    } catch (e) {}
  }

  throw new Error('Please log in to KP Cyber Admin or Operator Console in Chrome first.');
}

async function handleSyncResultToKpCyber(payload) {
  const targetAppNum = String(payload.applicationNumber || '').trim();
  if (!targetAppNum) {
    return { success: false, error: 'Missing Application Number' };
  }

  const { baseUrl, applications, adminTabs } = await resolveActiveAdminOrigin();

  const matches = applications.filter(
    (a) => String(a.application_number || '').trim() === targetAppNum
  );
  if (matches.length === 0) {
    return { success: false, error: `Application #${targetAppNum} not found in KP Cyber.` };
  }

  const targetApp =
    matches.find((a) => a.status === 'pending' || a.status === 'processing' || a.status === 'correction') || matches[0];

  const putRes = await fetch(`${baseUrl}/api/admin/applications/${targetApp.id}`, {
    method: 'PUT',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      status: payload.status || 'approved',
      remarks: payload.remarks || 'Completed via Extension',
      resultPhotoUrl: payload.resultPhotoUrl
    })
  });

  const putData = await putRes.json().catch(() => ({}));
  if (!putRes.ok || !putData.success) {
    return { success: false, error: putData.error || `Update failed (HTTP ${putRes.status})` };
  }

  if (adminTabs && adminTabs.length > 0) {
    adminTabs.forEach((t) => {
      chrome.tabs.sendMessage(t.id, { action: 'KP_CYBER_REFRESH_APPS' }).catch(() => {});
    });
  }

  return { success: true, message: putData.message || `Updated #${targetAppNum}` };
}
