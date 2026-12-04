const portalSelect = document.getElementById('portalUrl');
const refreshBtn = document.getElementById('refreshBtn');
const targetUrlInput = document.getElementById('targetUrlInput');
const searchInput = document.getElementById('searchInput');
const queuedBox = document.getElementById('queuedBox');
const queuedAppNum = document.getElementById('queuedAppNum');
const queuedMeta = document.getElementById('queuedMeta');
const fillQueuedBtn = document.getElementById('fillQueuedBtn');
const statusBox = document.getElementById('statusBox');
const appsList = document.getElementById('appsList');

let cachedApps = [];

function setStatus(text, type = 'info') {
  statusBox.textContent = text;
  statusBox.className = `status ${type}`;
}

async function init() {
  const stored = await chrome.storage.local.get(['selectedPortalUrl', 'customTargetUrl', 'pendingUniversalFill']);
  if (stored.selectedPortalUrl) portalSelect.value = stored.selectedPortalUrl;
  if (stored.customTargetUrl) targetUrlInput.value = stored.customTargetUrl;

  if (stored.pendingUniversalFill && Date.now() - (stored.pendingUniversalFill.queuedAt || 0) < 15 * 60 * 1000) {
    const q = stored.pendingUniversalFill;
    queuedAppNum.textContent = q.applicationNumber || '-';
    queuedMeta.textContent = `${q.candidateName || 'Candidate'} • DOB: ${q.dateOfBirth || '-'}`;
    queuedBox.style.display = 'flex';
    fillQueuedBtn.onclick = () => fillPayloadOnActiveTab(q, fillQueuedBtn);
  }

  loadPendingApps();
}

portalSelect.addEventListener('change', async () => {
  await chrome.storage.local.set({ selectedPortalUrl: portalSelect.value });
  loadPendingApps();
});

targetUrlInput.addEventListener('change', async () => {
  await chrome.storage.local.set({ customTargetUrl: targetUrlInput.value.trim() });
});

searchInput.addEventListener('input', renderAppsList);
refreshBtn.addEventListener('click', loadPendingApps);

async function loadPendingApps() {
  const baseUrl = portalSelect.value;
  appsList.innerHTML = '';
  setStatus('Loading applications...', 'info');

  try {
    const res = await fetch(`${baseUrl}/api/admin/applications`, { credentials: 'include' });
    if (res.status === 401) {
      setStatus(`Please log in to ${baseUrl}/admin or /operator in Chrome first.`, 'error');
      return;
    }
    const data = await res.json();
    cachedApps = (data.applications || []).filter(
      (a) => a.status === 'pending' || a.status === 'processing' || a.status === 'correction'
    );

    if (cachedApps.length === 0) {
      setStatus('No pending / processing applications found.', 'ok');
      return;
    }

    statusBox.className = 'status';
    renderAppsList();
  } catch (err) {
    setStatus('Failed to connect to ' + baseUrl + ': ' + err.message, 'error');
  }
}

function renderAppsList() {
  const baseUrl = portalSelect.value;
  const q = (searchInput.value || '').trim().toLowerCase();
  const list = cachedApps.filter((a) =>
    !q ||
    String(a.application_number || '').toLowerCase().includes(q) ||
    String(a.user_name || '').toLowerCase().includes(q)
  );

  appsList.innerHTML = '';
  if (!list.length) {
    setStatus('No matching applications.', 'info');
    return;
  }

  list.forEach((app) => {
    const card = document.createElement('div');
    card.className = 'card';
    card.innerHTML = `
      <div class="card-info">
        <div class="app-num">${app.application_number}</div>
        <div class="meta">${app.user_name || 'Candidate'} • DOB: ${app.date_of_birth}</div>
      </div>
      <button class="btn-fill">⚡ Fill Page</button>
    `;

    const btn = card.querySelector('.btn-fill');
    btn.addEventListener('click', () => fillCandidate(baseUrl, app, btn));
    appsList.appendChild(card);
  });
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

async function fillPayloadOnActiveTab(payload, btn) {
  btn.disabled = true;
  const orig = btn.textContent;
  btn.textContent = 'Filling...';
  setStatus(`Auto-filling ${payload.applicationNumber} onto current page...`, 'info');

  try {
    const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!activeTab || !/^https?:\/\//i.test(activeTab.url || '')) {
      setStatus('Open any http/https website tab first, then click ⚡ Fill Page.', 'error');
      return;
    }

    const resp = await chrome.runtime.sendMessage({
      action: 'FILL_CURRENT_TAB',
      tabId: activeTab.id,
      payload
    });

    if (resp && resp.success) {
      const fields = resp.filled ? resp.filled.join(', ') : 'Form';
      setStatus(`✅ Filled (${fields}) on current website!`, 'ok');
    } else {
      setStatus((resp && resp.error) || 'No matching form inputs found on this page.', 'error');
    }
  } catch (err) {
    setStatus('Error: ' + err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = orig;
  }
}

async function fillCandidate(baseUrl, app, btn) {
  btn.disabled = true;
  btn.textContent = 'Loading...';
  setStatus(`Preparing App #${app.application_number}...`, 'info');

  try {
    let photoDataUrl = '';
    if (app.photo_url) {
      const photoRes = await fetch(`${baseUrl}${app.photo_url}`, { credentials: 'include' });
      if (photoRes.ok) {
        const blob = await photoRes.blob();
        photoDataUrl = await blobToDataUrl(blob);
      }
    }

    const payload = {
      id: app.id,
      applicationNumber: app.application_number,
      dateOfBirth: app.date_of_birth,
      appPassword: app.app_password,
      candidateName: app.user_name || 'Candidate',
      photoDataUrl
    };

    await fillPayloadOnActiveTab(payload, btn);
  } catch (err) {
    setStatus('Error: ' + err.message, 'error');
    btn.disabled = false;
    btn.textContent = '⚡ Fill Page';
  }
}

init();
