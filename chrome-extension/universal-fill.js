// Universal Form Auto-Filler injected into ANY website tab
(() => {
  function isVisible(el) {
    if (!el || el.disabled || el.type === 'hidden') return false;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 || rect.height > 0;
  }

  function setNativeValue(el, value) {
    if (!el) return;
    const proto = el.tagName === 'TEXTAREA'
      ? HTMLTextAreaElement.prototype
      : el.tagName === 'SELECT'
        ? HTMLSelectElement.prototype
        : HTMLInputElement.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
    if (descriptor && descriptor.set) {
      descriptor.set.call(el, value);
    } else {
      el.value = value;
    }
    el.dispatchEvent(new Event('focus', { bubbles: true }));
    el.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true, inputType: 'insertText', data: String(value) }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true }));
    el.dispatchEvent(new Event('blur', { bubbles: true }));
  }

  function getFieldTextHint(el) {
    const parts = [
      el.id,
      el.name,
      el.placeholder,
      el.getAttribute('aria-label'),
      el.getAttribute('formcontrolname'),
      el.getAttribute('autocomplete'),
      el.className
    ];
    if (el.id) {
      const lbl = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
      if (lbl) parts.push(lbl.textContent);
    }
    const parentLbl = el.closest('label');
    if (parentLbl) parts.push(parentLbl.textContent);

    // Check nearby label/text in parent and grandparent wrappers (for Angular/React icon-wrapped inputs)
    let wrap = el.parentElement;
    for (let depth = 0; depth < 2 && wrap; depth++) {
      const prev = wrap.querySelector('label, .label, span, strong');
      if (prev && prev !== el && prev.textContent.length < 60) parts.push(prev.textContent);
      wrap = wrap.parentElement;
    }
    return parts.filter(Boolean).join(' ').toLowerCase();
  }

  function formatDobForInput(dobStr, el) {
    if (!dobStr) return '';
    const clean = String(dobStr).trim();
    let dd = '', mm = '', yyyy = '';

    const iso = clean.match(/^(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})$/);
    const dmy = clean.match(/^(\d{1,2})[-\/](\d{1,2})[-\/](\d{4})$/);
    if (iso) {
      yyyy = iso[1];
      mm = iso[2].padStart(2, '0');
      dd = iso[3].padStart(2, '0');
    } else if (dmy) {
      dd = dmy[1].padStart(2, '0');
      mm = dmy[2].padStart(2, '0');
      yyyy = dmy[3];
    } else {
      return clean;
    }

    if (el && el.type === 'date') {
      return `${yyyy}-${mm}-${dd}`;
    }
    const ph = (el && el.placeholder ? el.placeholder : '').toLowerCase();
    if (ph.includes('yyyy-mm-dd')) return `${yyyy}-${mm}-${dd}`;
    if (ph.includes('/')) return `${dd}/${mm}/${yyyy}`;
    return `${dd}-${mm}-${yyyy}`;
  }

  function dataUrlToFile(dataUrl, filename = 'candidate_photo.jpg') {
    const parts = dataUrl.split(',');
    const mimeMatch = parts[0].match(/:(.*?);/);
    const mime = mimeMatch ? mimeMatch[1] : 'image/jpeg';
    const bstr = atob(parts[1]);
    let n = bstr.length;
    const u8arr = new Uint8Array(n);
    while (n--) u8arr[n] = bstr.charCodeAt(n);
    const ext = mime.includes('png') ? 'png' : 'jpg';
    return new File([u8arr], filename.replace(/\.\w+$/, `.${ext}`), { type: mime });
  }

  function showUniversalToast(text, isError = false) {
    const existing = document.getElementById('kpCyberUniversalToast');
    if (existing) existing.remove();

    const div = document.createElement('div');
    div.id = 'kpCyberUniversalToast';
    div.textContent = text;
    Object.assign(div.style, {
      position: 'fixed',
      bottom: '20px',
      right: '20px',
      zIndex: '2147483647',
      background: isError ? '#b91c1c' : '#0f766e',
      color: '#ffffff',
      padding: '12px 18px',
      borderRadius: '12px',
      fontFamily: 'system-ui, -apple-system, sans-serif',
      fontSize: '13px',
      fontWeight: '700',
      boxShadow: '0 10px 28px rgba(0,0,0,0.28)',
      maxWidth: '390px',
      lineHeight: '1.45'
    });
    document.body.appendChild(div);
    setTimeout(() => div.remove(), 6000);
  }

  function collectInputs(root = document, list = []) {
    root.querySelectorAll('input, textarea, select').forEach((el) => list.push(el));
    root.querySelectorAll('*').forEach((el) => {
      if (el.shadowRoot) collectInputs(el.shadowRoot, list);
    });
    return list;
  }

  window.__kpCyberUniversalFill = function (payload) {
    if (!payload) return { success: false, error: 'Missing candidate payload' };

    // Specific Exam Bot fast path if exact IDs exist
    const examTaskType = document.getElementById('taskType');
    if (examTaskType && document.getElementById('appNumber')) {
      setNativeValue(examTaskType, 'exam');
    }

    const allInputs = collectInputs(document);
    const textInputs = allInputs.filter((el) => {
      const t = (el.type || 'text').toLowerCase();
      return ['text', 'number', 'tel', 'search', 'password', 'date', 'email'].includes(t) && isVisible(el);
    });

    const appVal = String(payload.applicationNumber || '').trim();
    const passVal = String(payload.appPassword || '').trim();
    const filled = [];
    const used = new Set();

    // 1. Find Password field first (explicit type=password or hint)
    let passEl = textInputs.find((el) => (el.type || '').toLowerCase() === 'password');
    if (!passEl) {
      passEl = textInputs.find((el) => /\b(pass|password|pwd|pin|secret)\b/.test(getFieldTextHint(el)));
    }
    if (passEl && passVal) {
      setNativeValue(passEl, passVal);
      used.add(passEl);
      filled.push('Password');
    }

    // 2. Find DOB field (type=date, DD-MM-YYYY placeholder, or dob/birth hint)
    let dobEl = textInputs.find((el) => !used.has(el) && (el.type || '').toLowerCase() === 'date');
    if (!dobEl) {
      dobEl = textInputs.find((el) => {
        if (used.has(el)) return false;
        const hint = getFieldTextHint(el);
        return /(dob|d\.o\.b|birth|date\s*of\s*birth|bdate|janm|dd[-\/\s]*mm[-\/\s]*yyyy|mm[-\/\s]*dd[-\/\s]*yyyy|yyyy[-\/\s]*mm[-\/\s]*dd|\bdate\b)/.test(hint);
      });
    }
    if (dobEl && payload.dateOfBirth) {
      setNativeValue(dobEl, formatDobForInput(payload.dateOfBirth, dobEl));
      used.add(dobEl);
      filled.push('DOB');
    }

    // 3. Find Application Number field
    let appEl = document.getElementById('appNumber');
    if (appEl && !isVisible(appEl)) appEl = null;
    if (!appEl) {
      appEl = textInputs.find((el) => {
        if (used.has(el)) return false;
        const t = (el.type || '').toLowerCase();
        if (t === 'password' || t === 'date' || t === 'email') return false;
        return /(app\s*no|app\s*num|appnumber|appl\s*no|applno|application|reg\s*no|registration|roll|ref\s*no|user\s*id|username)/.test(getFieldTextHint(el));
      });
    }
    // Fallback: first unused visible text/number/tel input (excluding generic search/date bars)
    if (!appEl) {
      appEl = textInputs.find((el) => {
        if (used.has(el)) return false;
        const t = (el.type || '').toLowerCase();
        if (t === 'password' || t === 'date' || t === 'email' || t === 'search') return false;
        const hint = getFieldTextHint(el);
        return !/search|captcha|otp|dd[-\/\s]*mm|yyyy/.test(hint);
      });
    }
    if (appEl && appVal) {
      setNativeValue(appEl, appVal);
      used.add(appEl);
      filled.push('App #');
    }

    // 4. Find Candidate Photo file input
    if (payload.photoDataUrl) {
      const fileInputs = allInputs.filter((el) => (el.type || '').toLowerCase() === 'file');
      let photoInput = document.getElementById('customPhotoInput') ||
        fileInputs.find((el) => /(photo|image|pic|avatar|face|upload)/.test(getFieldTextHint(el)) && isVisible(el)) ||
        fileInputs.find((el) => (el.accept || '').includes('image')) ||
        fileInputs[0];

      if (photoInput) {
        try {
          const file = dataUrlToFile(payload.photoDataUrl, `photo_${appVal || 'candidate'}.jpg`);
          const dt = new DataTransfer();
          dt.items.add(file);
          photoInput.files = dt.files;
          photoInput.dispatchEvent(new Event('input', { bubbles: true }));
          photoInput.dispatchEvent(new Event('change', { bubbles: true }));
          filled.push('Photo');
        } catch (e) {
          console.warn('Universal fill photo error:', e);
        }
      }
    }

    if (filled.length > 0) {
      showUniversalToast(`✅ Auto-filled (${payload.candidateName || appVal}): ${filled.join(', ')}`);
      return { success: true, filled };
    } else {
      showUniversalToast('⚠️ No matching form fields found on this page.', true);
      return { success: false, error: 'No matching form inputs found on this page.' };
    }
  };
})();
