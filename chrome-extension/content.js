(() => {
  if (document.getElementById('openwa-ext-fab')) return;

  const STORAGE_KEY = 'openwa_web_sender_state_v1';
  const USAGE_STORAGE_KEY = 'openwa_business_daily_usage_v1';
  const MAX_CTA_BUTTONS = 4;
  const MIN_DELAY_SEC = 8;
  const BUSINESS_DAILY_LIMIT = 250;

  const DEFAULT_STATE = {
    accountMode: 'auto', // 'auto' | 'business' | 'personal'
    header: 'Latest Update',
    body: 'Hi {{name}}, check out the links below:',
    footer: 'Reply STOP to opt out anytime.',
    enableCta: true,
    ctaStyle: 'button-card',
    ctas: [
      { label: 'View Post', url: 'https://example.com/post' },
      { label: 'Visit Website', url: 'https://example.com' },
      { label: 'Learn More', url: 'https://example.com/details' },
    ],
    recipientsText: '15551234567,Alice\n15559876543,Bob',
    delaySec: 12,
    sendMode: 'assisted', // 'assisted' | 'paced'
    optInConfirmed: false,
  };

  let state = { ...DEFAULT_STATE };
  let dailyBusinessUsage = {}; // { [sessionKey]: { date: 'YYYY-MM-DD', count: number } }
  let attachedMedia = null; // { file: File, kind: 'image' | 'video' | 'pdf', previewUrl: string | null }
  let isOpen = false;
  let running = false;
  let paused = false;
  let abortRequested = false;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function isLoggedIn() {
    return Boolean(
      document.querySelector('#pane-side') ||
        document.querySelector('[data-testid="chat-list"]') ||
        document.querySelector('div[aria-label="Chat list"]'),
    );
  }

  function getTodayKey() {
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, '0');
    const d = String(now.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  function getSessionKey() {
    try {
      const wid = window.localStorage?.getItem('last-wid-md') || window.localStorage?.getItem('last-wid');
      if (wid) return wid.replace(/[^0-9A-Za-z._-]/g, '').slice(0, 48) || 'default';
    } catch {
      // Ignore storage access errors
    }
    return 'default';
  }

  function detectWhatsAppAccountType() {
    const businessSelectors = [
      'span[data-icon="wa-business-logo"]',
      'span[data-icon="business-profile"]',
      'span[data-icon="business-tools"]',
      'span[data-icon="catalog"]',
      '[data-testid="menu-bar-catalog"]',
      '[aria-label*="WhatsApp Business" i]',
      '[aria-label*="Business tools" i]',
      '[aria-label*="Catalog" i]',
      '[aria-label*="Quick replies" i]',
      '[title*="WhatsApp Business" i]',
    ];
    for (const sel of businessSelectors) {
      if (document.querySelector(sel)) return 'business';
    }
    if (/business/i.test(document.title || '')) return 'business';
    return 'personal';
  }

  function getEffectiveAccountType() {
    if (state.accountMode === 'business' || state.accountMode === 'personal') {
      return state.accountMode;
    }
    return detectWhatsAppAccountType();
  }

  function getBusinessTodayCount() {
    const sessionKey = getSessionKey();
    const today = getTodayKey();
    const entry = dailyBusinessUsage[sessionKey];
    if (!entry || entry.date !== today) return 0;
    return Math.max(0, Number(entry.count) || 0);
  }

  function incrementBusinessTodayCount(by = 1) {
    const sessionKey = getSessionKey();
    const today = getTodayKey();
    const current = getBusinessTodayCount();
    dailyBusinessUsage[sessionKey] = { date: today, count: current + by };
    try {
      chrome.storage?.local?.set({ [USAGE_STORAGE_KEY]: dailyBusinessUsage });
    } catch {
      // Ignore storage errors
    }
  }

  function normalizePhone(raw) {
    let digits = String(raw || '').replace(/\D/g, '');
    if (digits.startsWith('00')) digits = digits.slice(2);
    return digits;
  }

  function parseRecipients(text) {
    const lines = String(text || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const seen = new Set();
    const out = [];
    for (const line of lines) {
      if (line.toLowerCase().startsWith('phone,')) continue;
      const parts = line.split(',').map((p) => p.trim());
      const phone = normalizePhone(parts[0]);
      if (phone.length < 7 || phone.length > 15 || seen.has(phone)) continue;
      seen.add(phone);
      out.push({
        phone,
        name: parts[1] || 'there',
        code: parts[2] || '',
      });
    }
    return out;
  }

  function interpolate(template, vars) {
    return String(template || '').replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_m, key) => {
      return Object.hasOwn(vars, key) && vars[key] ? vars[key] : _m;
    });
  }

  function isValidHttpUrl(url) {
    try {
      const parsed = new URL(url.trim());
      return parsed.protocol === 'https:' || parsed.protocol === 'http:';
    } catch {
      return false;
    }
  }

  function formatMessage(vars = { name: 'Alice', code: 'ORD-104' }, accountType = getEffectiveAccountType()) {
    const parts = [];
    const header = interpolate(state.header, vars).trim();
    const body = interpolate(state.body, vars).trim();
    const footer = interpolate(state.footer, vars).trim();

    if (accountType === 'personal') {
      // One-on-One Chat style: natural conversational paragraphs & inline links without broadcast cards/footers
      const intro = body || header;
      if (header && body && !body.toLowerCase().startsWith(header.toLowerCase())) {
        parts.push(`${header} — ${body}`);
      } else if (intro) {
        parts.push(intro);
      }

      if (state.enableCta) {
        const validCtas = state.ctas
          .slice(0, MAX_CTA_BUTTONS)
          .filter((c) => c.label.trim() && isValidHttpUrl(c.url));
        if (validCtas.length > 0) {
          parts.push(validCtas.map((c) => `${c.label.trim()}: ${c.url.trim()}`).join('\n'));
        }
      }

      return parts.join('\n\n');
    }

    if (header) parts.push(`*${header}*`);
    if (body) parts.push(body);

    if (state.enableCta) {
      const validCtas = state.ctas
        .slice(0, MAX_CTA_BUTTONS)
        .filter((c) => c.label.trim() && isValidHttpUrl(c.url));
      if (validCtas.length > 0) {
        if (state.ctaStyle === 'button-card') {
          const lines = validCtas.map(
            (c, i) => `┌ *${i + 1}. ${c.label.trim()}*\n└ ${c.url.trim()}`,
          );
          parts.push(lines.join('\n\n'));
        } else if (state.ctaStyle === 'numbered-links') {
          const lines = validCtas.map(
            (c, i) => `*${i + 1}. ${c.label.trim()}*\n${c.url.trim()}`,
          );
          parts.push(lines.join('\n\n'));
        } else {
          const lines = validCtas.map(
            (c) => `• *${c.label.trim()}*: ${c.url.trim()}`,
          );
          parts.push(lines.join('\n'));
        }
      }
    }

    if (footer) parts.push(`_${footer}_`);
    return parts.join('\n\n');
  }

  function saveState() {
    try {
      chrome.storage?.local?.set({ [STORAGE_KEY]: state });
    } catch {
      // Ignore storage errors outside extension context
    }
  }

  function loadState() {
    return new Promise((resolve) => {
      try {
        chrome.storage?.local?.get([STORAGE_KEY, USAGE_STORAGE_KEY], (res) => {
          if (res && res[STORAGE_KEY]) {
            state = { ...DEFAULT_STATE, ...res[STORAGE_KEY] };
            if (!Array.isArray(state.ctas) || state.ctas.length === 0) {
              state.ctas = [...DEFAULT_STATE.ctas];
            }
          }
          if (res && res[USAGE_STORAGE_KEY] && typeof res[USAGE_STORAGE_KEY] === 'object') {
            dailyBusinessUsage = res[USAGE_STORAGE_KEY];
          }
          resolve();
        });
      } catch {
        resolve();
      }
    });
  }

  // Safely find WhatsApp Web's active composer box using standard DOM selectors (no internal webpack hooks)
  function findComposerBox() {
    return (
      document.querySelector('footer div[contenteditable="true"][role="textbox"]') ||
      document.querySelector('div[data-testid="conversation-compose-box-input"]') ||
      document.querySelector('footer div[contenteditable="true"]')
    );
  }

  function findMediaCaptionBox() {
    return (
      document.querySelector('div[data-testid="media-caption-input-container"] div[contenteditable="true"]') ||
      document.querySelector('div[aria-label="Add a caption"] div[contenteditable="true"]') ||
      document.querySelector('div[aria-placeholder="Add a caption"]') ||
      document.querySelector('div[role="dialog"] div[contenteditable="true"][role="textbox"]')
    );
  }

  function findSendButton() {
    return (
      document.querySelector('div[aria-label="Send"][role="button"]') ||
      document.querySelector('button[data-testid="compose-btn-send"]') ||
      document.querySelector('button[aria-label="Send"]') ||
      document.querySelector('span[data-icon="send"]')?.closest('button, [role="button"]')
    );
  }

  function insertTextIntoEditable(box, text) {
    if (!box) return false;
    box.focus();
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(box);
    selection?.removeAllRanges();
    selection?.addRange(range);

    const dataTransfer = new DataTransfer();
    dataTransfer.setData('text/plain', text);
    const pasteEvent = new ClipboardEvent('paste', {
      bubbles: true,
      cancelable: true,
      clipboardData: dataTransfer,
    });
    box.dispatchEvent(pasteEvent);

    if (!box.textContent || box.textContent.trim() === '') {
      box.textContent = text;
      box.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
    }
    return true;
  }

  function insertTextIntoComposer(text) {
    return insertTextIntoEditable(findComposerBox(), text);
  }

  function classifyMediaFile(file) {
    const type = (file?.type || '').toLowerCase();
    const name = (file?.name || '').toLowerCase();
    if (type === 'application/pdf' || name.endsWith('.pdf')) return 'pdf';
    if (type.startsWith('video/')) return 'video';
    if (type.startsWith('image/')) return 'image';
    return null;
  }

  function formatBytes(bytes) {
    if (!bytes) return '0 B';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  async function attachMediaAndCaption(media, captionText) {
    if (!media?.file) return false;
    const isDocument = media.kind === 'pdf';

    // Strategy 1: Use WhatsApp Web's Attach menu file input cleanly
    const attachBtn =
      document.querySelector('button[aria-label="Attach"]') ||
      document.querySelector('button[title="Attach"]') ||
      document.querySelector('span[data-icon="plus"]')?.closest('button') ||
      document.querySelector('span[data-icon="attach-menu-plus"]')?.closest('button') ||
      document.querySelector('span[data-icon="clip"]')?.closest('button');

    if (attachBtn) {
      attachBtn.click();
      await sleep(450);

      const fileInputs = Array.from(document.querySelectorAll('input[type="file"]'));
      const targetInput = isDocument
        ? fileInputs.find((inp) => (inp.getAttribute('accept') || '*') === '*') || fileInputs[0]
        : fileInputs.find((inp) => /image|video/i.test(inp.getAttribute('accept') || '')) || fileInputs[fileInputs.length - 1];

      if (targetInput) {
        const dt = new DataTransfer();
        dt.items.add(media.file);
        targetInput.files = dt.files;
        targetInput.dispatchEvent(new Event('change', { bubbles: true }));
        await sleep(1100);
        const captionBox = findMediaCaptionBox();
        if (captionBox && captionText) {
          insertTextIntoEditable(captionBox, captionText);
        }
        return Boolean(captionBox || findSendButton());
      }
    }

    // Strategy 2: Drag & drop file onto the main chat pane
    const dropTarget = document.querySelector('#main') || findComposerBox();
    if (dropTarget) {
      const dt = new DataTransfer();
      dt.items.add(media.file);
      ['dragenter', 'dragover', 'drop'].forEach((evtName) => {
        dropTarget.dispatchEvent(
          new DragEvent(evtName, {
            bubbles: true,
            cancelable: true,
            dataTransfer: dt,
          }),
        );
      });
      await sleep(1100);
      const captionBox = findMediaCaptionBox();
      if (captionBox && captionText) {
        insertTextIntoEditable(captionBox, captionText);
      }
      return Boolean(captionBox || findSendButton());
    }

    return false;
  }

  async function openChatByPhone(phone) {
    // Use WhatsApp Web's standard sidebar search or new chat search input
    const searchInput =
      document.querySelector('div[data-testid="chat-list-search"]') ||
      document.querySelector('div[contenteditable="true"][data-tab="3"]') ||
      document.querySelector('div[aria-label="Search input textbox"]');
    if (!searchInput) return false;

    searchInput.focus();
    const dataTransfer = new DataTransfer();
    dataTransfer.setData('text/plain', phone);
    searchInput.dispatchEvent(
      new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dataTransfer }),
    );
    if (!searchInput.textContent || searchInput.textContent.trim() === '') {
      searchInput.textContent = phone;
      searchInput.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: phone }));
    }
    await sleep(1200);

    const firstRow =
      document.querySelector('#pane-side [role="listitem"]') ||
      document.querySelector('#pane-side [data-testid="cell-frame-container"]');
    if (firstRow) {
      firstRow.click();
      await sleep(700);
      return Boolean(findComposerBox());
    }
    return false;
  }

  // UI Construction (safe DOM methods only)
  const fab = document.createElement('button');
  fab.id = 'openwa-ext-fab';
  fab.type = 'button';
  fab.textContent = 'OpenWA Bulk & CTA';

  const drawer = document.createElement('aside');
  drawer.id = 'openwa-ext-drawer';
  drawer.setAttribute('aria-label', 'OpenWA Bulk and CTA Sender');

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  const headerEl = el('div', 'openwa-ext-header');
  const titleWrap = el('div', 'openwa-ext-title');
  const titleStrong = el('strong', '', 'OpenWA Web Sender');
  const statusSpan = el('span', '', 'Checking WhatsApp Web session...');
  titleWrap.append(titleStrong, statusSpan);
  const closeBtn = el('button', 'openwa-ext-close', '×');
  closeBtn.type = 'button';
  closeBtn.setAttribute('aria-label', 'Close');
  headerEl.append(titleWrap, closeBtn);

  const bodyEl = el('div', 'openwa-ext-body');
  drawer.append(headerEl, bodyEl);

  let logEl;
  let previewEl;

  function appendLog(msg) {
    if (!logEl) return;
    const row = el('div', '', `[${new Date().toLocaleTimeString()}] ${msg}`);
    logEl.prepend(row);
  }

  function updatePreview() {
    if (previewEl) {
      const sample = parseRecipients(state.recipientsText)[0] || { name: 'Alice', code: 'ORD-104' };
      previewEl.textContent = formatMessage(sample);
    }
  }

  function renderPanel() {
    bodyEl.replaceChildren();
    const detectedType = detectWhatsAppAccountType();
    const effectiveType = getEffectiveAccountType();
    const businessUsed = getBusinessTodayCount();
    const businessRemaining = Math.max(0, BUSINESS_DAILY_LIMIT - businessUsed);

    statusSpan.textContent = isLoggedIn()
      ? `Logged in (${effectiveType === 'business' ? 'WhatsApp Business' : 'Personal WhatsApp'} — No API needed)`
      : 'Waiting for WhatsApp Web login (Scan QR)';

    // 0. Account Type & Policy Bar
    const accountSection = el('section', 'openwa-ext-section');
    accountSection.append(el('h3', '', 'Account Mode & Daily Rules'));

    const accLabel = el('label', 'openwa-ext-label', 'WhatsApp Account Type');
    const accSelect = el('select', 'openwa-ext-select');
    [
      ['auto', `Auto-Detect (Detected: ${detectedType === 'business' ? 'WhatsApp Business' : 'Personal'})`],
      ['business', `WhatsApp Business (250 numbers/day cap)`],
      ['personal', 'Personal WhatsApp (One-on-One Chat, no hard cap)'],
    ].forEach(([val, text]) => {
      const opt = document.createElement('option');
      opt.value = val;
      opt.textContent = text;
      opt.selected = state.accountMode === val;
      accSelect.append(opt);
    });
    accSelect.addEventListener('change', (e) => {
      state.accountMode = e.target.value;
      saveState();
      renderPanel();
    });
    accLabel.append(accSelect);

    const quotaPill = el(
      'div',
      `openwa-ext-account-pill ${effectiveType === 'business' ? 'business' : 'personal'}`,
      effectiveType === 'business'
        ? `Business Broadcast Quota: ${businessUsed} / ${BUSINESS_DAILY_LIMIT} used today (${businessRemaining} left)`
        : 'Personal Mode: Formatted as natural One-on-One Chat (no 250/day cap)',
    );

    accountSection.append(accLabel, quotaPill);
    bodyEl.append(accountSection);

    // 1. Message + 3-4 CTA Buttons Section
    const msgSection = el('section', 'openwa-ext-section');
    msgSection.append(el('h3', '', 'Message & CTA Link Buttons (Up to 4)'));

    const headerLabel = el('label', 'openwa-ext-label', 'Header (optional)');
    const headerInput = el('input', 'openwa-ext-input');
    headerInput.value = state.header;
    headerInput.placeholder = 'e.g. Order Update';
    headerInput.addEventListener('input', (e) => {
      state.header = e.target.value;
      saveState();
      updatePreview();
    });
    headerLabel.append(headerInput);

    const bodyLabel = el('label', 'openwa-ext-label', 'Body (supports {{name}}, {{code}})');
    const bodyInput = el('textarea', 'openwa-ext-textarea');
    bodyInput.value = state.body;
    bodyInput.addEventListener('input', (e) => {
      state.body = e.target.value;
      saveState();
      updatePreview();
    });
    bodyLabel.append(bodyInput);

    const ctaToggleRow = el('label', 'openwa-ext-check');
    const ctaCheckbox = document.createElement('input');
    ctaCheckbox.type = 'checkbox';
    ctaCheckbox.checked = state.enableCta;
    ctaCheckbox.addEventListener('change', (e) => {
      state.enableCta = e.target.checked;
      saveState();
      renderPanel();
    });
    ctaToggleRow.append(ctaCheckbox, el('span', '', 'Include CTA Link Buttons (3–4 links formatted safely for WhatsApp Web)'));

    msgSection.append(headerLabel, bodyLabel, ctaToggleRow);

    if (state.enableCta) {
      const styleLabel = el('label', 'openwa-ext-label', 'CTA Layout Format');
      const styleSelect = el('select', 'openwa-ext-select');
      [
        ['button-card', 'Button Card Block (Recommended)'],
        ['numbered-links', 'Numbered Quick-Link Buttons'],
        ['compact', 'Compact Link List'],
      ].forEach(([val, label]) => {
        const opt = document.createElement('option');
        opt.value = val;
        opt.textContent = label;
        opt.selected = state.ctaStyle === val;
        styleSelect.append(opt);
      });
      styleSelect.addEventListener('change', (e) => {
        state.ctaStyle = e.target.value;
        saveState();
        updatePreview();
      });
      styleLabel.append(styleSelect);
      msgSection.append(styleLabel);

      state.ctas.forEach((cta, idx) => {
        const item = el('div', 'openwa-ext-cta-item');

        const labelInput = el('input', 'openwa-ext-input');
        labelInput.value = cta.label;
        labelInput.placeholder = `Button ${idx + 1} label`;
        labelInput.addEventListener('input', (e) => {
          cta.label = e.target.value;
          saveState();
          updatePreview();
        });

        const removeBtn = el('button', 'openwa-ext-btn openwa-ext-btn-danger', '×');
        removeBtn.type = 'button';
        removeBtn.disabled = state.ctas.length <= 1;
        removeBtn.addEventListener('click', () => {
          state.ctas.splice(idx, 1);
          saveState();
          renderPanel();
        });

        const urlInput = el('input', 'openwa-ext-input openwa-ext-cta-url');
        urlInput.value = cta.url;
        urlInput.placeholder = 'https://example.com/...';
        urlInput.addEventListener('input', (e) => {
          cta.url = e.target.value;
          saveState();
          updatePreview();
        });

        item.append(labelInput, removeBtn, urlInput);
        msgSection.append(item);
      });

      if (state.ctas.length < MAX_CTA_BUTTONS) {
        const addCtaBtn = el('button', 'openwa-ext-btn openwa-ext-btn-secondary', `+ Add CTA Button (${state.ctas.length}/${MAX_CTA_BUTTONS})`);
        addCtaBtn.type = 'button';
        addCtaBtn.addEventListener('click', () => {
          state.ctas.push({ label: `Option ${state.ctas.length + 1}`, url: 'https://example.com' });
          saveState();
          renderPanel();
        });
        msgSection.append(addCtaBtn);
      }
    }

    // Optional Media Attachment (Image, Video, or PDF)
    const mediaBox = el('div', 'openwa-ext-media-box');
    const mediaTitle = el('div', 'openwa-ext-label', 'Media Attachment (Optional — Image, Video, or PDF)');
    mediaBox.append(mediaTitle);

    const mediaPickRow = el('div', 'openwa-ext-row');
    const mediaPickLabel = el('label', 'openwa-ext-btn openwa-ext-btn-secondary', attachedMedia ? 'Replace File' : 'Attach Image / Video / PDF');
    mediaPickLabel.style.flex = '1';
    mediaPickLabel.style.textAlign = 'center';
    const mediaInput = document.createElement('input');
    mediaInput.type = 'file';
    mediaInput.accept = 'image/*,video/*,application/pdf,.pdf';
    mediaInput.style.display = 'none';
    mediaInput.addEventListener('change', (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const kind = classifyMediaFile(file);
      if (!kind) {
        appendLog('Unsupported file type. Choose an Image, Video, or PDF.');
        e.target.value = '';
        return;
      }
      if (attachedMedia?.previewUrl) URL.revokeObjectURL(attachedMedia.previewUrl);
      attachedMedia = {
        file,
        kind,
        previewUrl: kind === 'image' ? URL.createObjectURL(file) : null,
      };
      renderPanel();
      appendLog(`Attached ${kind.toUpperCase()}: ${file.name} (${formatBytes(file.size)})`);
    });
    mediaPickLabel.append(mediaInput);
    mediaPickRow.append(mediaPickLabel);

    if (attachedMedia) {
      const clearMediaBtn = el('button', 'openwa-ext-btn openwa-ext-btn-danger', 'Clear');
      clearMediaBtn.type = 'button';
      clearMediaBtn.addEventListener('click', () => {
        if (attachedMedia?.previewUrl) URL.revokeObjectURL(attachedMedia.previewUrl);
        attachedMedia = null;
        renderPanel();
      });
      mediaPickRow.append(clearMediaBtn);
    }
    mediaBox.append(mediaPickRow);

    if (attachedMedia) {
      const chip = el('div', 'openwa-ext-media-chip');
      if (attachedMedia.previewUrl) {
        const img = document.createElement('img');
        img.src = attachedMedia.previewUrl;
        img.alt = attachedMedia.file.name;
        img.className = 'openwa-ext-media-thumb';
        chip.append(img);
      }
      const meta = el('div', 'openwa-ext-media-meta');
      meta.append(
        el('strong', '', `${attachedMedia.kind.toUpperCase()}: ${attachedMedia.file.name}`),
        el('span', 'openwa-ext-muted', `${formatBytes(attachedMedia.file.size)} — attached as media + CTA caption`),
      );
      chip.append(meta);
      mediaBox.append(chip);
    }
    msgSection.append(mediaBox);

    const footerLabel = el('label', 'openwa-ext-label', 'Opt-out Footer (optional)');
    const footerInput = el('input', 'openwa-ext-input');
    footerInput.value = state.footer;
    footerInput.addEventListener('input', (e) => {
      state.footer = e.target.value;
      saveState();
      updatePreview();
    });
    footerLabel.append(footerInput);

    previewEl = el('div', 'openwa-ext-preview');
    updatePreview();

    const insertBtn = el(
      'button',
      'openwa-ext-btn openwa-ext-btn-secondary',
      attachedMedia ? 'Attach Media + Insert Caption in Open Chat' : 'Insert into Current Open Chat',
    );
    insertBtn.type = 'button';
    insertBtn.addEventListener('click', async () => {
      const text = formatMessage();
      if (attachedMedia) {
        const ok = await attachMediaAndCaption(attachedMedia, text);
        appendLog(
          ok
            ? `Attached ${attachedMedia.file.name} with CTA caption in active chat.`
            : 'Open a WhatsApp chat first to attach media.',
        );
      } else {
        const ok = insertTextIntoComposer(text);
        appendLog(ok ? 'Inserted formatted CTA message into active chat composer.' : 'Open a WhatsApp chat first to insert.');
      }
    });

    const importLabel = el('label', 'openwa-ext-btn openwa-ext-btn-secondary');
    importLabel.style.textAlign = 'center';
    importLabel.textContent = 'Import Preset JSON (from OpenWA Studio)';
    const importInput = document.createElement('input');
    importInput.type = 'file';
    importInput.accept = '.json,application/json';
    importInput.style.display = 'none';
    importInput.addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        const data = JSON.parse(await file.text());
        if (typeof data.accountMode === 'string') state.accountMode = data.accountMode;
        if (typeof data.header === 'string') state.header = data.header;
        if (typeof data.body === 'string') state.body = data.body;
        if (typeof data.footer === 'string') state.footer = data.footer;
        if (typeof data.enableCta === 'boolean') state.enableCta = data.enableCta;
        if (typeof data.ctaStyle === 'string') state.ctaStyle = data.ctaStyle;
        if (Array.isArray(data.ctas) && data.ctas.length > 0) {
          state.ctas = data.ctas.slice(0, MAX_CTA_BUTTONS).map((c) => ({
            label: typeof c?.label === 'string' ? c.label : '',
            url: typeof c?.url === 'string' ? c.url : '',
          }));
        }
        if (typeof data.recipientsText === 'string') state.recipientsText = data.recipientsText;
        if (typeof data.delaySec === 'number') state.delaySec = Math.max(MIN_DELAY_SEC, data.delaySec);
        if (data.sendMode === 'assisted' || data.sendMode === 'paced') state.sendMode = data.sendMode;
        if (typeof data.optInConfirmed === 'boolean') state.optInConfirmed = data.optInConfirmed;
        saveState();
        renderPanel();
        appendLog('Imported preset configuration.');
      } catch {
        appendLog('Invalid preset JSON file.');
      } finally {
        e.target.value = '';
      }
    });
    importLabel.append(importInput);

    msgSection.append(footerLabel, el('div', 'openwa-ext-muted', 'Live WhatsApp Preview:'), previewEl, insertBtn, importLabel);
    bodyEl.append(msgSection);

    // 2. Recipients & Safe Compliance Section
    const bulkSection = el('section', 'openwa-ext-section');
    bulkSection.append(
      el(
        'h3',
        '',
        effectiveType === 'business'
          ? 'Business Broadcast Dispatch (250/day limit)'
          : 'Personal One-on-One Chat Dispatch',
      ),
    );

    const recLabel = el('label', 'openwa-ext-label', 'Recipients (phone,name,code — one per line)');
    const recArea = el('textarea', 'openwa-ext-textarea');
    recArea.value = state.recipientsText;
    const countNote = el('div', 'openwa-ext-muted');
    const refreshCount = () => {
      const list = parseRecipients(state.recipientsText);
      const currRemaining = Math.max(0, BUSINESS_DAILY_LIMIT - getBusinessTodayCount());
      countNote.textContent =
        effectiveType === 'business'
          ? `${list.length} valid recipient(s) parsed — Business quota allows ${currRemaining} more today.`
          : `${list.length} valid recipient(s) parsed — sent as individual One-on-One Chats (no hard daily cap).`;
    };
    refreshCount();
    recArea.addEventListener('input', (e) => {
      state.recipientsText = e.target.value;
      saveState();
      refreshCount();
    });
    recLabel.append(recArea);

    const rowControls = el('div', 'openwa-ext-row');
    const delayLabel = el('label', 'openwa-ext-label', `Delay (min ${MIN_DELAY_SEC}s + jitter)`);
    delayLabel.style.flex = '1';
    const delayInput = el('input', 'openwa-ext-input');
    delayInput.type = 'number';
    delayInput.min = String(MIN_DELAY_SEC);
    delayInput.max = '120';
    delayInput.value = String(Math.max(MIN_DELAY_SEC, Number(state.delaySec) || 12));
    delayInput.addEventListener('change', (e) => {
      state.delaySec = Math.max(MIN_DELAY_SEC, Number(e.target.value) || MIN_DELAY_SEC);
      e.target.value = String(state.delaySec);
      saveState();
    });
    delayLabel.append(delayInput);

    const modeLabel = el('label', 'openwa-ext-label', 'Dispatch Mode');
    modeLabel.style.flex = '1';
    const modeSelect = el('select', 'openwa-ext-select');
    [
      ['assisted', 'Assisted Draft (Safest)'],
      ['paced', 'Paced Auto-Send'],
    ].forEach(([val, text]) => {
      const opt = document.createElement('option');
      opt.value = val;
      opt.textContent = text;
      opt.selected = state.sendMode === val;
      modeSelect.append(opt);
    });
    modeSelect.addEventListener('change', (e) => {
      state.sendMode = e.target.value;
      saveState();
    });
    modeLabel.append(modeSelect);
    rowControls.append(delayLabel, modeLabel);

    const optInLabel = el('label', 'openwa-ext-check');
    const optInCheck = document.createElement('input');
    optInCheck.type = 'checkbox';
    optInCheck.checked = state.optInConfirmed;
    optInCheck.addEventListener('change', (e) => {
      state.optInConfirmed = e.target.checked;
      saveState();
    });
    optInLabel.append(
      optInCheck,
      el('span', '', 'I confirm all recipients opted in to receive these updates (WhatsApp Anti-Spam Policy).'),
    );

    const btnRow = el('div', 'openwa-ext-row');
    const startBtn = el('button', 'openwa-ext-btn openwa-ext-btn-primary', running ? 'Running...' : 'Start Safe Batch');
    startBtn.type = 'button';
    startBtn.disabled = running;
    startBtn.style.flex = '1';

    const stopBtn = el('button', 'openwa-ext-btn openwa-ext-btn-danger', 'Stop');
    stopBtn.type = 'button';
    stopBtn.disabled = !running;
    stopBtn.addEventListener('click', () => {
      abortRequested = true;
      paused = false;
      appendLog('Stopping batch after current step...');
    });

    startBtn.addEventListener('click', async () => {
      if (!isLoggedIn()) {
        appendLog('Please log in to WhatsApp Web first.');
        return;
      }
      if (!state.optInConfirmed) {
        appendLog('Please confirm recipient opt-in consent before starting.');
        return;
      }
      let recipients = parseRecipients(state.recipientsText);
      if (recipients.length === 0) {
        appendLog('Add at least one valid phone number.');
        return;
      }

      const activeAccount = getEffectiveAccountType();
      if (activeAccount === 'business') {
        const remainingToday = Math.max(0, BUSINESS_DAILY_LIMIT - getBusinessTodayCount());
        if (remainingToday <= 0) {
          appendLog(
            `Daily WhatsApp Business limit of ${BUSINESS_DAILY_LIMIT} numbers reached for this session today. Resets tomorrow.`,
          );
          return;
        }
        if (recipients.length > remainingToday) {
          appendLog(
            `Business daily limit allows ${remainingToday} more number(s) today — trimming batch from ${recipients.length} to ${remainingToday}.`,
          );
          recipients = recipients.slice(0, remainingToday);
        }
      }

      running = true;
      paused = false;
      abortRequested = false;
      renderPanel();

      for (let i = 0; i < recipients.length; i++) {
        if (abortRequested) break;
        while (paused && !abortRequested) await sleep(300);
        if (abortRequested) break;

        if (activeAccount === 'business' && getBusinessTodayCount() >= BUSINESS_DAILY_LIMIT) {
          appendLog(`Reached daily WhatsApp Business cap (${BUSINESS_DAILY_LIMIT}/day). Stopping cleanly.`);
          break;
        }

        const r = recipients[i];
        const msg = formatMessage(r, activeAccount);
        appendLog(`(${i + 1}/${recipients.length}) Opening chat for +${r.phone}...`);
        const opened = await openChatByPhone(r.phone);
        if (!opened) {
          appendLog(`Skipped +${r.phone} (chat not found in sidebar search — save contact or open once first).`);
        } else if (attachedMedia) {
          const attachedOk = await attachMediaAndCaption(attachedMedia, msg);
          if (!attachedOk) {
            appendLog(`Could not open media attachment preview for +${r.phone}; inserting text message instead.`);
            insertTextIntoComposer(msg);
          }
          if (state.sendMode === 'paced') {
            if (activeAccount === 'personal') await sleep(1200 + Math.round(Math.random() * 1100));
            else await sleep(700);
            const sendBtn = findSendButton();
            if (sendBtn) {
              sendBtn.click();
              if (activeAccount === 'business') incrementBusinessTodayCount(1);
              appendLog(
                activeAccount === 'personal'
                  ? `Sent 1-on-1 ${attachedMedia.kind.toUpperCase()} chat to +${r.phone}.`
                  : `Sent Business ${attachedMedia.kind.toUpperCase()} broadcast to +${r.phone} (${getBusinessTodayCount()}/${BUSINESS_DAILY_LIMIT} today).`,
              );
            } else {
              appendLog(`Media draft prepared for +${r.phone} (Send button not ready).`);
            }
          } else {
            if (activeAccount === 'business') incrementBusinessTodayCount(1);
            appendLog(`Media draft prepared for +${r.phone}. Review and click Send.`);
          }
        } else {
          insertTextIntoComposer(msg);
          if (state.sendMode === 'paced') {
            if (activeAccount === 'personal') await sleep(1100 + Math.round(Math.random() * 1200));
            else await sleep(500);
            const sendBtn = findSendButton();
            if (sendBtn) {
              sendBtn.click();
              if (activeAccount === 'business') incrementBusinessTodayCount(1);
              appendLog(
                activeAccount === 'personal'
                  ? `Sent 1-on-1 chat to +${r.phone}.`
                  : `Sent Business broadcast to +${r.phone} (${getBusinessTodayCount()}/${BUSINESS_DAILY_LIMIT} today).`,
              );
            } else {
              appendLog(`Draft inserted for +${r.phone} (Send button not ready).`);
            }
          } else {
            if (activeAccount === 'business') incrementBusinessTodayCount(1);
            appendLog(`Draft inserted for +${r.phone}. Review and press Enter/Send.`);
          }
        }

        if (i < recipients.length - 1 && !abortRequested) {
          const baseMs = Math.max(MIN_DELAY_SEC, Number(state.delaySec) || 12) * 1000;
          const jitter = Math.round(baseMs * (0.8 + Math.random() * 0.4));
          appendLog(`Waiting ${(jitter / 1000).toFixed(1)}s before next recipient...`);
          await sleep(jitter);
        }
      }

      running = false;
      abortRequested = false;
      appendLog('Batch finished.');
      renderPanel();
    });

    btnRow.append(startBtn, stopBtn);
    logEl = el('div', 'openwa-ext-log');

    bulkSection.append(recLabel, countNote, rowControls, optInLabel, btnRow, logEl);
    bodyEl.append(bulkSection);
  }

  function togglePanel(forceOpen) {
    isOpen = typeof forceOpen === 'boolean' ? forceOpen : !isOpen;
    drawer.classList.toggle('open', isOpen);
    if (isOpen) renderPanel();
  }

  fab.addEventListener('click', () => togglePanel());
  closeBtn.addEventListener('click', () => togglePanel(false));

  if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (msg?.type === 'OPENWA_PING') {
        sendResponse({ loggedIn: isLoggedIn() });
      } else if (msg?.type === 'OPENWA_TOGGLE_PANEL') {
        togglePanel(true);
        sendResponse({ ok: true });
      }
    });
  }

  void loadState().then(() => {
    document.body.append(fab, drawer);
  });
})();
