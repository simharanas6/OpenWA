(() => {
  if (document.getElementById('openwa-ext-fab')) return;

  const STORAGE_KEY = 'openwa_web_sender_state_v2';
  const LEGACY_STORAGE_KEY = 'openwa_web_sender_state_v1';
  const USAGE_STORAGE_KEY = 'openwa_business_daily_usage_v1';
  const MAX_CTA_BUTTONS = 4;
  const MIN_DELAY_SEC = 8;
  const BUSINESS_DAILY_LIMIT = 250;

  const DEFAULT_STATE = {
    sendScope: 'individual', // 'individual' | 'personal-cta' | 'groups' | 'multi-group'
    accountMode: 'auto', // 'auto' | 'business' | 'personal'
    header: 'Community Update',
    body: 'Hi {{name}}, quick update for {{group}} — check out the link(s) below:',
    footer: 'Shared via OpenWA.',
    ctaLinkMode: 'multiple', // 'none' | 'single' | 'multiple'
    ctaStyle: 'button-card', // 'button-card' | 'numbered-links' | 'compact'
    ctas: [
      { label: 'View Post', url: 'https://example.com/post' },
      { label: 'Visit Website', url: 'https://example.com' },
      { label: 'Learn More', url: 'https://example.com/details' },
    ],
    recipientsText: '15551234567,Alice,REF-101\n15559876543,Bob,REF-102',
    groupsText: '',
    delaySec: 12,
    sendMode: 'assisted', // 'assisted' | 'paced'
    optInConfirmed: false,
  };

  let state = { ...DEFAULT_STATE };
  let dailyBusinessUsage = {}; // { [sessionKey]: { date: 'YYYY-MM-DD', count: number } }
  let attachedMedia = null; // { file: File, kind: 'image' | 'video' | 'pdf', previewUrl: string | null }
  let detectedOpenChat = null; // { title, isGroup, isCommunity, kind }
  let discoveredGroups = []; // [{ title, kind: 'community' | 'group' | 'chat', isOpenNow?: boolean }]
  let discoveredOtherChats = []; // [{ title, kind: 'chat' }]
  let includeOtherChats = false;
  let groupFilterQuery = '';
  let userPinnedScope = false;
  let lastDiscoverySignature = '';
  let isOpen = false;
  let running = false;
  let paused = false;
  let abortRequested = false;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const isGroupScope = (scope = state.sendScope) => scope === 'groups' || scope === 'multi-group';
  const isIndividualScope = (scope = state.sendScope) => scope === 'individual' || scope === 'personal-cta';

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

  function isValidHttpUrl(url) {
    try {
      const parsed = new URL(String(url || '').trim());
      return parsed.protocol === 'https:' || parsed.protocol === 'http:';
    } catch {
      return false;
    }
  }

  function parseInlineCtaOverride(ctaPart) {
    if (!ctaPart || !ctaPart.trim()) return null;
    const items = ctaPart
      .split(';')
      .map((entry) => entry.trim())
      .filter(Boolean)
      .slice(0, MAX_CTA_BUTTONS)
      .map((entry) => {
        const eqIdx = entry.indexOf('=');
        if (eqIdx === -1) return null;
        const label = entry.slice(0, eqIdx).trim();
        const url = entry.slice(eqIdx + 1).trim();
        if (!label || !isValidHttpUrl(url)) return null;
        return { label, url };
      })
      .filter(Boolean);
    return items.length > 0 ? items : null;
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
      const [mainPart, ctaPart] = line.split('|');
      const parts = (mainPart || '').split(',').map((p) => p.trim());
      const phone = normalizePhone(parts[0]);
      if (phone.length < 7 || phone.length > 15 || seen.has(phone)) continue;
      seen.add(phone);
      out.push({
        phone,
        name: parts[1] || 'there',
        code: parts[2] || '',
        group: 'chat',
        customCtas: parseInlineCtaOverride(ctaPart),
      });
    }
    return out;
  }

  function parseGroupTargets(text) {
    const lines = String(text || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const seen = new Set();
    const out = [];
    for (const line of lines) {
      if (line.toLowerCase().startsWith('group,') || line.toLowerCase().startsWith('community,')) continue;
      const [mainPart, ctaPart] = line.split('|');
      const parts = (mainPart || '').split(',').map((p) => p.trim());
      const groupName = parts[0] || '';
      if (!groupName) continue;
      const key = groupName.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        group: groupName,
        name: parts[1] || 'everyone',
        code: parts[2] || '',
        customCtas: parseInlineCtaOverride(ctaPart),
      });
    }
    return out;
  }

  function detectCurrentOpenChat() {
    const mainHeader = document.querySelector('#main header');
    if (!mainHeader) return null;

    const titleEl =
      mainHeader.querySelector('[data-testid="conversation-info-header-chat-title"] span[title]') ||
      mainHeader.querySelector('[data-testid="conversation-info-header-chat-title"]') ||
      mainHeader.querySelector('span[dir="auto"][title]') ||
      mainHeader.querySelector('span[title]');
    const title = (titleEl?.getAttribute('title') || titleEl?.textContent || '').trim();
    if (!title) return null;

    const headerText = (mainHeader.innerText || mainHeader.textContent || '').trim();
    const subtitleLines = headerText
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s && s !== title);
    const subtitle = subtitleLines.join(' ');

    const isCommunity = Boolean(
      mainHeader.querySelector(
        'span[data-icon*="community" i], span[data-icon*="announcement" i], [aria-label*="community" i]',
      ) || /\bcommunity\b|\bannouncement/i.test(subtitle),
    );

    const hasGroupIcon = Boolean(
      mainHeader.querySelector(
        'span[data-icon*="group" i], [data-testid*="group" i], [aria-label*="group" i]',
      ),
    );
    const hasParticipantList =
      /group info|participants|members/i.test(subtitle) ||
      (/^[^,]+,\s*[^,]+/i.test(subtitle) && !/last seen|online|typing|recording/i.test(subtitle));

    let sidebarKind = null;
    const activeSidebarRow =
      document.querySelector('#pane-side [aria-selected="true"]') ||
      document.querySelector('#pane-side [data-testid="cell-frame-container"][tabindex="0"]');
    if (activeSidebarRow) {
      if (activeSidebarRow.querySelector('span[data-icon*="community" i], span[data-icon*="announcement" i]')) {
        sidebarKind = 'community';
      } else if (activeSidebarRow.querySelector('span[data-icon*="group" i]')) {
        sidebarKind = 'group';
      }
    }

    const finalCommunity = isCommunity || sidebarKind === 'community';
    const isGroup = finalCommunity || hasGroupIcon || hasParticipantList || sidebarKind === 'group';

    return {
      title,
      isGroup,
      isCommunity: finalCommunity,
      kind: finalCommunity ? 'community' : isGroup ? 'group' : 'chat',
    };
  }

  function scanAvailableGroupsAndCommunities() {
    const openChat = detectCurrentOpenChat();
    const rows = Array.from(
      document.querySelectorAll('#pane-side [role="listitem"], #pane-side [data-testid="cell-frame-container"]'),
    );

    const seen = new Set();
    const groups = [];
    const otherChats = [];

    if (openChat && (openChat.isGroup || openChat.isCommunity)) {
      seen.add(openChat.title.toLowerCase());
      groups.push({
        title: openChat.title,
        kind: openChat.kind,
        isOpenNow: true,
      });
    }

    for (const row of rows) {
      const titleNode =
        row.querySelector('[data-testid="cell-frame-title"] span[title]') ||
        row.querySelector('span[dir="auto"][title]') ||
        row.querySelector('span[title]');
      const title = (titleNode?.getAttribute('title') || titleNode?.textContent || '').trim();
      if (!title || seen.has(title.toLowerCase())) continue;

      const isCommunity = Boolean(
        row.querySelector(
          'span[data-icon*="community" i], span[data-icon*="announcement" i], [aria-label*="community" i]',
        ),
      );
      const isGroupIcon = Boolean(
        row.querySelector('span[data-icon*="group" i], [data-testid*="group" i], [aria-label*="group" i]'),
      );
      const hasGroupSenderPreview = Boolean(
        row.querySelector('[data-testid="last-msg-status"] ~ span[dir="auto"]') &&
          /:/.test(row.querySelector('[data-testid="cell-frame-secondary"]')?.textContent || ''),
      );

      seen.add(title.toLowerCase());
      const isOpenNow = Boolean(openChat && openChat.title.toLowerCase() === title.toLowerCase());

      if (isCommunity || isGroupIcon || hasGroupSenderPreview) {
        groups.push({
          title,
          kind: isCommunity ? 'community' : 'group',
          isOpenNow,
        });
      } else {
        otherChats.push({
          title,
          kind: 'chat',
          isOpenNow,
        });
      }
    }

    return { openChat, groups, otherChats };
  }

  function refreshDetectedGroups(autoSwitchIfOpenGroup = false) {
    const result = scanAvailableGroupsAndCommunities();
    detectedOpenChat = result.openChat;
    discoveredGroups = result.groups;
    discoveredOtherChats = result.otherChats;

    if (
      autoSwitchIfOpenGroup &&
      !userPinnedScope &&
      detectedOpenChat &&
      (detectedOpenChat.isGroup || detectedOpenChat.isCommunity)
    ) {
      if (!isGroupScope(state.sendScope)) {
        state.sendScope = 'groups';
      }
      if (state.ctaLinkMode === 'none') state.ctaLinkMode = 'multiple';
      saveState();
    }

    const sig = `${detectedOpenChat?.title || ''}:${detectedOpenChat?.kind || ''}|${discoveredGroups
      .map((g) => `${g.kind}:${g.title}`)
      .join(',')}|${discoveredOtherChats.map((c) => c.title).join(',')}`;
    const changed = sig !== lastDiscoverySignature;
    lastDiscoverySignature = sig;
    return changed;
  }

  function getSelectedGroupSet() {
    return new Set(parseGroupTargets(state.groupsText).map((g) => g.group.toLowerCase()));
  }

  function setGroupSelected(title, shouldSelect) {
    const cleanTitle = title.trim();
    if (!cleanTitle) return;
    const lines = String(state.groupsText || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const key = cleanTitle.toLowerCase();
    const existingIdx = lines.findIndex(
      (l) => l.split(',')[0].split('|')[0].trim().toLowerCase() === key,
    );

    if (shouldSelect && existingIdx === -1) {
      lines.push(`${cleanTitle},everyone`);
    } else if (!shouldSelect && existingIdx >= 0) {
      lines.splice(existingIdx, 1);
    }
    state.groupsText = lines.join('\n');
    saveState();
  }

  function interpolate(template, vars) {
    return String(template || '').replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_m, key) => {
      return Object.hasOwn(vars, key) && vars[key] ? vars[key] : _m;
    });
  }

  function resolveCtasForMessage(targetVars) {
    if (Array.isArray(targetVars?.customCtas) && targetVars.customCtas.length > 0) {
      return targetVars.customCtas.slice(0, MAX_CTA_BUTTONS);
    }
    if (state.ctaLinkMode === 'none') return [];
    const valid = state.ctas
      .slice(0, MAX_CTA_BUTTONS)
      .filter((c) => c.label.trim() && isValidHttpUrl(c.url));
    if (state.ctaLinkMode === 'single') return valid.slice(0, 1);
    return valid;
  }

  function formatMessage(
    vars = isGroupScope(state.sendScope)
      ? { group: detectedOpenChat?.title || 'Product Launch VIP', name: 'everyone', code: 'VIP-1' }
      : { name: 'Alice', group: 'chat', code: 'REF-101' },
    scope = state.sendScope,
  ) {
    const parts = [];
    const header = interpolate(state.header, vars).trim();
    const body = interpolate(state.body, vars).trim();
    const footer = interpolate(state.footer, vars).trim();
    const activeCtas = resolveCtasForMessage(vars);

    // Tab 1: Individual 1-on-1 Chat Broadcast (natural conversational style without broadcast boxes/footer)
    if (scope === 'individual') {
      const intro = body || header;
      if (header && body && !body.toLowerCase().startsWith(header.toLowerCase())) {
        parts.push(`${header} — ${body}`);
      } else if (intro) {
        parts.push(intro);
      }

      if (activeCtas.length > 0) {
        parts.push(activeCtas.map((c) => `${c.label.trim()}: ${c.url.trim()}`).join('\n'));
      }

      return parts.join('\n\n');
    }

    // Tabs 2, 3, 4: Personal + CTA Buttons, Groups & Communities, and Multi-Group Batch (same CTA button model)
    if (header) parts.push(`*${header}*`);
    if (body) parts.push(body);

    if (activeCtas.length > 0) {
      if (state.ctaStyle === 'button-card') {
        const lines = activeCtas.map((c, i) => `┌ *${i + 1}. ${c.label.trim()}*\n└ ${c.url.trim()}`);
        parts.push(lines.join('\n\n'));
      } else if (state.ctaStyle === 'numbered-links') {
        const lines = activeCtas.map((c, i) => `*${i + 1}. ${c.label.trim()}*\n${c.url.trim()}`);
        parts.push(lines.join('\n\n'));
      } else {
        const lines = activeCtas.map((c) => `• *${c.label.trim()}*: ${c.url.trim()}`);
        parts.push(lines.join('\n'));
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
        chrome.storage?.local?.get([STORAGE_KEY, LEGACY_STORAGE_KEY, USAGE_STORAGE_KEY], (res) => {
          const saved = res?.[STORAGE_KEY] || res?.[LEGACY_STORAGE_KEY];
          if (saved) {
            state = { ...DEFAULT_STATE, ...saved };
            if (!saved.ctaLinkMode && typeof saved.enableCta === 'boolean') {
              state.ctaLinkMode = saved.enableCta ? 'multiple' : 'none';
            }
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

  async function clearSearchBox(searchInput) {
    const cancelBtn =
      document.querySelector('button[aria-label="Cancel search"]') ||
      document.querySelector('span[data-icon="x-alt"]')?.closest('button');
    if (cancelBtn) {
      cancelBtn.click();
      await sleep(250);
    } else if (searchInput) {
      searchInput.focus();
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(searchInput);
      sel?.removeAllRanges();
      sel?.addRange(range);
      searchInput.textContent = '';
      searchInput.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward', data: '' }));
      await sleep(200);
    }
  }

  async function openChatByQuery(query, preferTitleMatch = false) {
    if (preferTitleMatch) {
      const openNow = detectCurrentOpenChat();
      if (openNow && openNow.title.trim().toLowerCase() === query.trim().toLowerCase() && findComposerBox()) {
        return true;
      }
    }

    const searchInput =
      document.querySelector('div[data-testid="chat-list-search"]') ||
      document.querySelector('div[contenteditable="true"][data-tab="3"]') ||
      document.querySelector('div[aria-label="Search input textbox"]');
    if (!searchInput) return false;

    await clearSearchBox(searchInput);
    insertTextIntoEditable(searchInput, query);
    await sleep(1250);

    const rows = Array.from(
      document.querySelectorAll('#pane-side [role="listitem"], #pane-side [data-testid="cell-frame-container"]'),
    );

    let chosenRow = rows[0] || null;
    if (preferTitleMatch && rows.length > 0) {
      const needle = query.trim().toLowerCase();
      let bestScore = -1;
      for (const row of rows) {
        const titleEl =
          row.querySelector('[data-testid="cell-frame-title"] span[title]') ||
          row.querySelector('span[dir="auto"][title]') ||
          row.querySelector('span[title]');
        const title = (titleEl?.getAttribute('title') || titleEl?.textContent || '').trim().toLowerCase();
        if (!title) continue;
        let score = 0;
        if (title === needle) score = 3;
        else if (title.startsWith(needle)) score = 2;
        else if (title.includes(needle)) score = 1;
        if (score > bestScore) {
          bestScore = score;
          chosenRow = row;
        }
      }
    }

    if (chosenRow) {
      chosenRow.click();
      await sleep(750);
      await clearSearchBox(searchInput);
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
  drawer.setAttribute('aria-label', 'OpenWA 4-Tab Broadcast and CTA Sender');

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
  let groupListEl;
  let groupCountNoteEl;
  let openBannerSlotEl;
  let groupsAreaEl;

  function appendLog(msg) {
    if (!logEl) return;
    const row = el('div', '', `[${new Date().toLocaleTimeString()}] ${msg}`);
    logEl.prepend(row);
  }

  function getSampleVars() {
    if (isGroupScope(state.sendScope)) {
      const selectedFirst = parseGroupTargets(state.groupsText)[0];
      if (selectedFirst) return selectedFirst;
      if (detectedOpenChat && (detectedOpenChat.isGroup || detectedOpenChat.isCommunity)) {
        return { group: detectedOpenChat.title, name: 'everyone', code: 'VIP-1' };
      }
      if (discoveredGroups[0]) {
        return { group: discoveredGroups[0].title, name: 'everyone', code: 'VIP-1' };
      }
      return { group: 'Product Launch VIP', name: 'everyone', code: 'VIP-1' };
    }
    return parseRecipients(state.recipientsText)[0] || { name: 'Alice', group: 'chat', code: 'REF-101' };
  }

  function updatePreview() {
    if (previewEl) {
      previewEl.textContent = formatMessage(getSampleVars(), state.sendScope);
    }
  }

  function refreshGroupChecklistUI() {
    if (!groupListEl) return;
    groupListEl.replaceChildren();

    const selectedSet = getSelectedGroupSet();
    const combined = includeOtherChats ? [...discoveredGroups, ...discoveredOtherChats] : [...discoveredGroups];
    const q = groupFilterQuery.trim().toLowerCase();
    const visibleItems = q ? combined.filter((g) => g.title.toLowerCase().includes(q)) : combined;

    if (visibleItems.length === 0) {
      groupListEl.append(
        el(
          'div',
          'openwa-ext-muted',
          discoveredGroups.length === 0 && discoveredOtherChats.length === 0
            ? 'Open a group chat or scroll your WhatsApp chat list, then click Refresh.'
            : 'No groups match that filter.',
        ),
      );
    } else {
      visibleItems.forEach((item) => {
        const isChecked = selectedSet.has(item.title.toLowerCase());
        const row = el('label', `openwa-ext-group-row ${isChecked ? 'selected' : ''}`);
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = isChecked;
        cb.addEventListener('change', (e) => {
          setGroupSelected(item.title, e.target.checked);
          if (groupsAreaEl) groupsAreaEl.value = state.groupsText;
          refreshGroupChecklistUI();
          refreshGroupCountNote();
          updatePreview();
          renderOpenBanner();
        });

        const nameSpan = el('span', 'openwa-ext-group-name', item.title);
        nameSpan.title = item.title;

        const tagText = item.isOpenNow
          ? 'Open Now'
          : item.kind === 'community'
            ? 'Community'
            : item.kind === 'group'
              ? 'Group'
              : 'Chat';
        const tag = el('span', `openwa-ext-group-tag ${item.isOpenNow ? 'open-now' : ''}`, tagText);

        row.append(cb, nameSpan, tag);
        groupListEl.append(row);
      });
    }
  }

  function refreshGroupCountNote() {
    if (!groupCountNoteEl) return;
    if (state.sendScope === 'multi-group') {
      const list = parseGroupTargets(state.groupsText);
      groupCountNoteEl.textContent = `${list.length} Group(s) queued to receive this CTA/media message together (${state.ctaLinkMode} CTA mode).`;
    } else if (state.sendScope === 'groups') {
      const list = parseGroupTargets(state.groupsText);
      groupCountNoteEl.textContent = `${list.length} Group/Community target(s) selected — CTA mode: ${state.ctaLinkMode}.`;
    } else {
      const list = parseRecipients(state.recipientsText);
      const effectiveType = getEffectiveAccountType();
      const currRemaining = Math.max(0, BUSINESS_DAILY_LIMIT - getBusinessTodayCount());
      const styleLabel = state.sendScope === 'personal-cta' ? 'with CTA button cards' : 'as 1-on-1 Chat';
      groupCountNoteEl.textContent =
        effectiveType === 'business'
          ? `${list.length} recipient(s) — ${styleLabel} · Business allows ${currRemaining} more today.`
          : `${list.length} recipient(s) — ${styleLabel} · Personal account (no hard daily cap).`;
    }
  }

  function renderOpenBanner() {
    if (!openBannerSlotEl) return;
    openBannerSlotEl.replaceChildren();
    if (!detectedOpenChat) return;

    const isOpenGroup = detectedOpenChat.isGroup || detectedOpenChat.isCommunity;
    if (!isOpenGroup) return;

    const selectedSet = getSelectedGroupSet();
    const isIncluded = selectedSet.has(detectedOpenChat.title.toLowerCase());

    const banner = el('div', 'openwa-ext-open-banner');
    const textWrap = el('div', '');
    textWrap.append(
      el('strong', '', `${detectedOpenChat.isCommunity ? 'Open Community' : 'Open Group'}: `),
      document.createTextNode(detectedOpenChat.title),
    );

    const quickBtn = el(
      'button',
      'openwa-ext-btn-xs',
      isIncluded ? 'Selected ✓' : isGroupScope(state.sendScope) ? '+ Select Group' : 'Target Group',
    );
    quickBtn.type = 'button';
    quickBtn.addEventListener('click', () => {
      userPinnedScope = true;
      if (!isGroupScope(state.sendScope)) state.sendScope = 'groups';
      setGroupSelected(detectedOpenChat.title, !isIncluded);
      renderPanel();
    });

    banner.append(textWrap, quickBtn);
    openBannerSlotEl.append(banner);
  }

  function renderPanel() {
    bodyEl.replaceChildren();
    const detectedType = detectWhatsAppAccountType();
    const effectiveType = getEffectiveAccountType();
    const businessUsed = getBusinessTodayCount();
    const businessRemaining = Math.max(0, BUSINESS_DAILY_LIMIT - businessUsed);
    const activeScope = state.sendScope;
    const isGroupsMode = isGroupScope(activeScope);
    const isMultiGroupMode = activeScope === 'multi-group';
    const usesButtonCards = activeScope !== 'individual';

    statusSpan.textContent = isLoggedIn()
      ? `Logged in (${effectiveType === 'business' ? 'WhatsApp Business' : 'Personal WhatsApp'} — No API needed)`
      : 'Waiting for WhatsApp Web login (Scan QR)';

    openBannerSlotEl = el('div', '');
    renderOpenBanner();
    bodyEl.append(openBannerSlotEl);

    // 1. Four Sending Tabs Switcher
    const scopeSection = el('section', 'openwa-ext-section');
    scopeSection.append(el('h3', '', '1. Choose Sending Tab (4 Modes)'));

    const tabs = el('div', 'openwa-ext-tabs');
    [
      ['individual', '1-on-1 Broadcast\n(Chat Style)'],
      ['personal-cta', 'Personal Individual\n(+ CTA Buttons)'],
      ['groups', 'Groups & Communities\n(Single / Picked)'],
      ['multi-group', 'Multi-Group Batch\n(All Together)'],
    ].forEach(([val, labelText]) => {
      const btn = el(
        'button',
        `openwa-ext-tab ${activeScope === val ? 'active' : ''}`,
        labelText,
      );
      btn.type = 'button';
      btn.addEventListener('click', () => {
        userPinnedScope = true;
        state.sendScope = val;
        if (val !== 'individual' && state.ctaLinkMode === 'none') {
          state.ctaLinkMode = 'multiple';
        }
        if (isGroupScope(val)) {
          refreshDetectedGroups(false);
        }
        saveState();
        renderPanel();
      });
      tabs.append(btn);
    });
    scopeSection.append(tabs);

    const accLabel = el('label', 'openwa-ext-label', 'WhatsApp Account Type');
    const accSelect = el('select', 'openwa-ext-select');
    [
      ['auto', `Auto-Detect (Detected: ${detectedType === 'business' ? 'WhatsApp Business' : 'Personal'})`],
      ['business', `WhatsApp Business (${BUSINESS_DAILY_LIMIT} individual numbers/day cap)`],
      ['personal', 'Personal WhatsApp (No hard daily cap · 1-on-1 pacing)'],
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

    const quotaPillText =
      activeScope === 'multi-group'
        ? `Multi-Group Batch: ${parseGroupTargets(state.groupsText).length} selected from ${discoveredGroups.length} detected groups (same CTA/media model).`
        : activeScope === 'groups'
          ? `Groups & Communities: ${discoveredGroups.length} detected — send 1 or up to ${MAX_CTA_BUTTONS} CTA button links.`
          : activeScope === 'personal-cta'
            ? effectiveType === 'business'
              ? `Personal + CTA Buttons · Business Cap: ${businessUsed}/${BUSINESS_DAILY_LIMIT} used today (${businessRemaining} left)`
              : 'Personal + CTA Buttons: Full CTA button cards + media to individual contacts (no hard cap).'
            : effectiveType === 'business'
              ? `1-on-1 Chat Style · Business Cap: ${businessUsed}/${BUSINESS_DAILY_LIMIT} used today (${businessRemaining} left)`
              : '1-on-1 Chat Style · Personal WhatsApp: Conversational One-on-One Chat (no hard cap).';

    const quotaPill = el(
      'div',
      `openwa-ext-account-pill ${effectiveType === 'business' && isIndividualScope(activeScope) ? 'business' : 'personal'}`,
      quotaPillText,
    );

    scopeSection.append(accLabel, quotaPill);
    bodyEl.append(scopeSection);

    // 2. Shared Message & CTA Link Buttons Model
    const msgSection = el('section', 'openwa-ext-section');
    msgSection.append(
      el(
        'h3',
        '',
        activeScope === 'individual'
          ? '2. One-on-One Message Composer'
          : activeScope === 'personal-cta'
            ? '2. Personal Individual CTA Message (Same Model)'
            : activeScope === 'multi-group'
              ? '2. Multi-Group Batch CTA Message (Same Model)'
              : '2. Group / Community CTA Message',
      ),
    );

    const headerLabel = el(
      'label',
      'openwa-ext-label',
      usesButtonCards ? 'Title / Header (optional)' : 'Greeting / Topic Lead-in (optional)',
    );
    const headerInput = el('input', 'openwa-ext-input');
    headerInput.value = state.header;
    headerInput.placeholder = usesButtonCards ? 'e.g. Community Update' : 'e.g. Quick follow-up';
    headerInput.addEventListener('input', (e) => {
      state.header = e.target.value;
      saveState();
      updatePreview();
    });
    headerLabel.append(headerInput);

    const bodyLabel = el(
      'label',
      'openwa-ext-label',
      isGroupsMode
        ? 'Message Body (supports {{group}}, {{name}}, {{code}})'
        : 'Message Body (supports {{name}}, {{code}})',
    );
    const bodyInput = el('textarea', 'openwa-ext-textarea');
    bodyInput.value = state.body;
    bodyInput.addEventListener('input', (e) => {
      state.body = e.target.value;
      saveState();
      updatePreview();
    });
    bodyLabel.append(bodyInput);

    const ctaModeLabel = el('label', 'openwa-ext-label', 'CTA Link Buttons (based on this message)');
    const ctaModeSelect = el('select', 'openwa-ext-select');
    [
      ['single', 'Single CTA Button Link (1 link)'],
      ['multiple', 'Multiple CTA Button Links (2–4 links)'],
      ['none', 'No CTA Links (Plain text / media only)'],
    ].forEach(([val, text]) => {
      const opt = document.createElement('option');
      opt.value = val;
      opt.textContent = text;
      opt.selected = state.ctaLinkMode === val;
      ctaModeSelect.append(opt);
    });
    ctaModeSelect.addEventListener('change', (e) => {
      state.ctaLinkMode = e.target.value;
      saveState();
      renderPanel();
    });
    ctaModeLabel.append(ctaModeSelect);

    msgSection.append(headerLabel, bodyLabel, ctaModeLabel);

    if (state.ctaLinkMode !== 'none') {
      if (usesButtonCards) {
        const styleLabel = el('label', 'openwa-ext-label', 'CTA Button Card Layout');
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
      }

      const visibleCtas = state.ctaLinkMode === 'single' ? state.ctas.slice(0, 1) : state.ctas;
      visibleCtas.forEach((cta, idx) => {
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
        removeBtn.disabled = state.ctaLinkMode === 'single' || state.ctas.length <= 1;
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

      if (state.ctaLinkMode === 'multiple' && state.ctas.length < MAX_CTA_BUTTONS) {
        const addCtaBtn = el(
          'button',
          'openwa-ext-btn openwa-ext-btn-secondary',
          `+ Add CTA Link (${state.ctas.length}/${MAX_CTA_BUTTONS})`,
        );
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
    mediaBox.append(el('div', 'openwa-ext-label', 'Media Attachment (Optional — Image, Video, or PDF)'));

    const mediaPickRow = el('div', 'openwa-ext-row');
    const mediaPickLabel = el(
      'label',
      'openwa-ext-btn openwa-ext-btn-secondary',
      attachedMedia ? 'Replace File' : 'Attach Image / Video / PDF',
    );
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
        el('span', 'openwa-ext-muted', `${formatBytes(attachedMedia.file.size)} — attached as media + caption`),
      );
      chip.append(meta);
      mediaBox.append(chip);
    }
    msgSection.append(mediaBox);

    if (usesButtonCards) {
      const footerLabel = el('label', 'openwa-ext-label', 'Footer Note (optional)');
      const footerInput = el('input', 'openwa-ext-input');
      footerInput.value = state.footer;
      footerInput.addEventListener('input', (e) => {
        state.footer = e.target.value;
        saveState();
        updatePreview();
      });
      footerLabel.append(footerInput);
      msgSection.append(footerLabel);
    }

    previewEl = el('div', 'openwa-ext-preview');
    updatePreview();

    const insertBtn = el(
      'button',
      'openwa-ext-btn openwa-ext-btn-secondary',
      attachedMedia ? 'Attach Media + Insert Caption in Open Chat' : 'Insert into Current Open Chat',
    );
    insertBtn.type = 'button';
    insertBtn.addEventListener('click', async () => {
      const text = formatMessage(getSampleVars(), state.sendScope);
      if (attachedMedia) {
        const ok = await attachMediaAndCaption(attachedMedia, text);
        appendLog(
          ok
            ? `Attached ${attachedMedia.file.name} in active chat.`
            : 'Open a WhatsApp chat, group, or community first to attach media.',
        );
      } else {
        const ok = insertTextIntoComposer(text);
        appendLog(ok ? 'Inserted formatted message into active chat composer.' : 'Open a WhatsApp chat first to insert.');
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
        if (
          data.sendScope === 'individual' ||
          data.sendScope === 'personal-cta' ||
          data.sendScope === 'groups' ||
          data.sendScope === 'multi-group'
        ) {
          userPinnedScope = true;
          state.sendScope = data.sendScope;
        }
        if (typeof data.accountMode === 'string') state.accountMode = data.accountMode;
        if (typeof data.header === 'string') state.header = data.header;
        if (typeof data.body === 'string') state.body = data.body;
        if (typeof data.footer === 'string') state.footer = data.footer;
        if (data.ctaLinkMode === 'none' || data.ctaLinkMode === 'single' || data.ctaLinkMode === 'multiple') {
          state.ctaLinkMode = data.ctaLinkMode;
        } else if (typeof data.enableCta === 'boolean') {
          state.ctaLinkMode = data.enableCta ? 'multiple' : 'none';
        }
        if (typeof data.ctaStyle === 'string') state.ctaStyle = data.ctaStyle;
        if (Array.isArray(data.ctas) && data.ctas.length > 0) {
          state.ctas = data.ctas.slice(0, MAX_CTA_BUTTONS).map((c) => ({
            label: typeof c?.label === 'string' ? c.label : '',
            url: typeof c?.url === 'string' ? c.url : '',
          }));
        }
        if (typeof data.recipientsText === 'string') state.recipientsText = data.recipientsText;
        if (typeof data.groupsText === 'string') state.groupsText = data.groupsText;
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

    msgSection.append(
      el(
        'div',
        'openwa-ext-muted',
        activeScope === 'individual'
          ? 'Live One-on-One Chat Preview:'
          : activeScope === 'personal-cta'
            ? 'Live Personal + CTA Buttons Preview:'
            : activeScope === 'multi-group'
              ? 'Live Multi-Group Batch CTA Preview:'
              : 'Live Group / Community CTA Preview:',
      ),
      previewEl,
      insertBtn,
      importLabel,
    );
    bodyEl.append(msgSection);

    // 3. Targets & Dispatch Section
    const bulkSection = el('section', 'openwa-ext-section');
    bulkSection.append(
      el(
        'h3',
        '',
        isMultiGroupMode
          ? '3. Multi-Group Batch Selection'
          : isGroupsMode
            ? '3. Choose Available Groups & Communities'
            : activeScope === 'personal-cta'
              ? '3. Personal Recipients (+ CTA Buttons)'
              : effectiveType === 'business'
                ? '3. Individual Broadcast Targets (250/day cap)'
                : '3. Individual Broadcast Targets (1-on-1 Chat)',
      ),
    );

    groupListEl = null;
    groupsAreaEl = null;

    if (isGroupsMode) {
      const groupBox = el('div', 'openwa-ext-group-box');
      const toolbar = el('div', 'openwa-ext-group-toolbar');
      toolbar.append(
        el(
          'span',
          'openwa-ext-label',
          `Detected Groups & Communities (${discoveredGroups.length})`,
        ),
      );

      const toolbarBtns = el('div', 'openwa-ext-group-toolbar-btns');
      const refreshBtn = el('button', 'openwa-ext-btn-xs', 'Refresh');
      refreshBtn.type = 'button';
      refreshBtn.addEventListener('click', () => {
        refreshDetectedGroups(false);
        renderPanel();
      });

      const selectAllBtn = el('button', 'openwa-ext-btn-xs', `Select All (${discoveredGroups.length})`);
      selectAllBtn.type = 'button';
      selectAllBtn.addEventListener('click', () => {
        const list = includeOtherChats ? [...discoveredGroups, ...discoveredOtherChats] : discoveredGroups;
        list.forEach((g) => setGroupSelected(g.title, true));
        if (groupsAreaEl) groupsAreaEl.value = state.groupsText;
        refreshGroupChecklistUI();
        refreshGroupCountNote();
        updatePreview();
        renderOpenBanner();
      });

      const clearAllBtn = el('button', 'openwa-ext-btn-xs', 'Clear');
      clearAllBtn.type = 'button';
      clearAllBtn.addEventListener('click', () => {
        state.groupsText = '';
        saveState();
        if (groupsAreaEl) groupsAreaEl.value = '';
        refreshGroupChecklistUI();
        refreshGroupCountNote();
        updatePreview();
        renderOpenBanner();
      });

      toolbarBtns.append(refreshBtn, selectAllBtn, clearAllBtn);
      toolbar.append(toolbarBtns);

      const filterInput = el('input', 'openwa-ext-input');
      filterInput.placeholder = 'Filter recognized groups & communities...';
      filterInput.value = groupFilterQuery;
      filterInput.addEventListener('input', (e) => {
        groupFilterQuery = e.target.value;
        refreshGroupChecklistUI();
      });

      groupListEl = el('div', 'openwa-ext-group-list');

      const otherToggleLabel = el('label', 'openwa-ext-check');
      const otherCheck = document.createElement('input');
      otherCheck.type = 'checkbox';
      otherCheck.checked = includeOtherChats;
      otherCheck.addEventListener('change', (e) => {
        includeOtherChats = e.target.checked;
        refreshGroupChecklistUI();
      });
      otherToggleLabel.append(
        otherCheck,
        el('span', '', `Also show unrecognized sidebar chats (${discoveredOtherChats.length})`),
      );

      groupBox.append(toolbar, filterInput, groupListEl, otherToggleLabel);
      bulkSection.append(groupBox);
      refreshGroupChecklistUI();
    }

    const recLabel = el(
      'label',
      'openwa-ext-label',
      isGroupsMode
        ? 'Selected Targets Queue (check groups above, or add "| Label=URL" overrides)'
        : 'Recipients (phone,name,code — optional "| Label=URL" override)',
    );
    const recArea = el('textarea', 'openwa-ext-textarea');
    recArea.value = isGroupsMode ? state.groupsText : state.recipientsText;
    recArea.placeholder = isGroupsMode
      ? 'Select multiple groups above or type: Group Name,everyone,VIP-1'
      : '15551234567,Alice,REF-101';
    if (isGroupsMode) groupsAreaEl = recArea;

    groupCountNoteEl = el('div', 'openwa-ext-muted');
    refreshGroupCountNote();

    recArea.addEventListener('input', (e) => {
      if (isGroupsMode) {
        state.groupsText = e.target.value;
        refreshGroupChecklistUI();
        renderOpenBanner();
      } else {
        state.recipientsText = e.target.value;
      }
      saveState();
      refreshGroupCountNote();
      updatePreview();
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
      el(
        'span',
        '',
        isGroupsMode
          ? 'I confirm I have permission to post in these Groups/Communities (WhatsApp Anti-Spam Policy).'
          : 'I confirm all recipients opted in to receive these messages (WhatsApp Anti-Spam Policy).',
      ),
    );

    const btnRow = el('div', 'openwa-ext-row');
    const selectedGroupCount = parseGroupTargets(state.groupsText).length;
    const startBtnText = running
      ? 'Running...'
      : isMultiGroupMode
        ? `Send to ${selectedGroupCount || 0} Group(s) Together`
        : isGroupsMode
          ? 'Send to Selected Groups'
          : activeScope === 'personal-cta'
            ? 'Send Personal + CTA Batch'
            : 'Start 1-on-1 Broadcast';

    const startBtn = el('button', 'openwa-ext-btn openwa-ext-btn-primary', startBtnText);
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
        appendLog('Please confirm recipient / group permission before starting.');
        return;
      }

      const runScope = state.sendScope;
      const runIsGroups = isGroupScope(runScope);
      const activeAccount = getEffectiveAccountType();
      let targets = runIsGroups ? parseGroupTargets(state.groupsText) : parseRecipients(state.recipientsText);

      if (targets.length === 0) {
        appendLog(
          runIsGroups
            ? 'Select at least one Group or Community from the checklist above.'
            : 'Add at least one valid phone number.',
        );
        return;
      }

      if (!runIsGroups && activeAccount === 'business') {
        const remainingToday = Math.max(0, BUSINESS_DAILY_LIMIT - getBusinessTodayCount());
        if (remainingToday <= 0) {
          appendLog(
            `Daily WhatsApp Business limit of ${BUSINESS_DAILY_LIMIT} individual numbers reached for this session today. Resets tomorrow.`,
          );
          return;
        }
        if (targets.length > remainingToday) {
          appendLog(
            `Business daily limit allows ${remainingToday} more number(s) today — trimming batch from ${targets.length} to ${remainingToday}.`,
          );
          targets = targets.slice(0, remainingToday);
        }
      }

      if (runScope === 'multi-group') {
        appendLog(`Starting Multi-Group batch across ${targets.length} group(s) with shared CTA/media template...`);
      }

      running = true;
      paused = false;
      abortRequested = false;
      renderPanel();

      for (let i = 0; i < targets.length; i++) {
        if (abortRequested) break;
        while (paused && !abortRequested) await sleep(300);
        if (abortRequested) break;

        if (!runIsGroups && activeAccount === 'business' && getBusinessTodayCount() >= BUSINESS_DAILY_LIMIT) {
          appendLog(`Reached daily WhatsApp Business cap (${BUSINESS_DAILY_LIMIT}/day). Stopping cleanly.`);
          break;
        }

        const target = targets[i];
        const query = runIsGroups ? target.group : target.phone;
        const labelText = runIsGroups ? target.group : `+${target.phone}`;
        const msg = formatMessage(target, runScope);

        appendLog(`(${i + 1}/${targets.length}) Opening ${runIsGroups ? 'group/community' : 'chat'}: ${labelText}...`);
        const opened = await openChatByQuery(query, runIsGroups);
        if (!opened) {
          appendLog(`Skipped ${labelText} (not found or posting disabled for non-admins).`);
        } else if (attachedMedia) {
          const attachedOk = await attachMediaAndCaption(attachedMedia, msg);
          if (!attachedOk) {
            appendLog(`Could not attach media preview for ${labelText}; inserting text message instead.`);
            insertTextIntoComposer(msg);
          }
          if (state.sendMode === 'paced') {
            if (!runIsGroups) await sleep(1200 + Math.round(Math.random() * 1100));
            else await sleep(700);
            const sendBtn = findSendButton();
            if (sendBtn) {
              sendBtn.click();
              if (!runIsGroups && activeAccount === 'business') incrementBusinessTodayCount(1);
              appendLog(
                runIsGroups
                  ? `Posted ${attachedMedia.kind.toUpperCase()} + CTA message to "${target.group}".`
                  : activeAccount === 'business'
                    ? `Sent ${runScope === 'personal-cta' ? 'CTA' : '1-on-1'} ${attachedMedia.kind.toUpperCase()} to +${target.phone} (${getBusinessTodayCount()}/${BUSINESS_DAILY_LIMIT} today).`
                    : `Sent ${runScope === 'personal-cta' ? 'CTA' : '1-on-1'} ${attachedMedia.kind.toUpperCase()} chat to +${target.phone}.`,
              );
            } else {
              appendLog(`Media draft prepared for ${labelText} (Send button not ready).`);
            }
          } else {
            if (!runIsGroups && activeAccount === 'business') incrementBusinessTodayCount(1);
            appendLog(`Media draft prepared for ${labelText}. Review and click Send.`);
          }
        } else {
          insertTextIntoComposer(msg);
          if (state.sendMode === 'paced') {
            if (!runIsGroups) await sleep(1100 + Math.round(Math.random() * 1200));
            else await sleep(550);
            const sendBtn = findSendButton();
            if (sendBtn) {
              sendBtn.click();
              if (!runIsGroups && activeAccount === 'business') incrementBusinessTodayCount(1);
              appendLog(
                runIsGroups
                  ? `Posted CTA message to "${target.group}".`
                  : activeAccount === 'business'
                    ? `Sent ${runScope === 'personal-cta' ? 'Personal CTA' : '1-on-1'} message to +${target.phone} (${getBusinessTodayCount()}/${BUSINESS_DAILY_LIMIT} today).`
                    : `Sent ${runScope === 'personal-cta' ? 'Personal CTA' : '1-on-1'} chat to +${target.phone}.`,
              );
            } else {
              appendLog(`Draft inserted for ${labelText} (Send button not ready).`);
            }
          } else {
            if (!runIsGroups && activeAccount === 'business') incrementBusinessTodayCount(1);
            appendLog(`Draft inserted for ${labelText}. Review and press Enter/Send.`);
          }
        }

        if (i < targets.length - 1 && !abortRequested) {
          const baseMs = Math.max(MIN_DELAY_SEC, Number(state.delaySec) || 12) * 1000;
          const jitter = Math.round(baseMs * (0.8 + Math.random() * 0.4));
          appendLog(`Waiting ${(jitter / 1000).toFixed(1)}s before next target...`);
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

    bulkSection.append(recLabel, groupCountNoteEl, rowControls, optInLabel, btnRow, logEl);
    bodyEl.append(bulkSection);
  }

  let observerTimer = null;
  const domObserver = new MutationObserver((mutations) => {
    if (!isOpen || running) return;
    const onlyDrawer = mutations.every((m) => drawer.contains(m.target));
    if (onlyDrawer) return;
    if (observerTimer) clearTimeout(observerTimer);
    observerTimer = setTimeout(() => {
      const prevScope = state.sendScope;
      const changed = refreshDetectedGroups(true);
      if (state.sendScope !== prevScope) {
        renderPanel();
      } else if (changed) {
        renderOpenBanner();
        refreshGroupChecklistUI();
        updatePreview();
      }
    }, 650);
  });

  function togglePanel(forceOpen) {
    isOpen = typeof forceOpen === 'boolean' ? forceOpen : !isOpen;
    drawer.classList.toggle('open', isOpen);
    if (isOpen) {
      refreshDetectedGroups(true);
      renderPanel();
    }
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
    const appRoot = document.querySelector('#app') || document.body;
    domObserver.observe(appRoot, { childList: true, subtree: true });
  });
})();
