const statusBadge = document.getElementById('wa-status-badge');
const statusDesc = document.getElementById('wa-status-desc');
const toggleBtn = document.getElementById('toggle-panel-btn');
const openWaBtn = document.getElementById('open-wa-btn');

async function getActiveTab() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  return tabs[0] || null;
}

async function init() {
  const tab = await getActiveTab();
  const isWa = Boolean(tab?.url && tab.url.startsWith('https://web.whatsapp.com'));

  if (!isWa) {
    statusBadge.textContent = 'Not on WhatsApp';
    statusBadge.className = 'status-pill offline';
    toggleBtn.disabled = true;
    return;
  }

  try {
    const response = await chrome.tabs.sendMessage(tab.id, { type: 'OPENWA_PING' });
    if (response?.loggedIn) {
      statusBadge.textContent = 'Logged In';
      statusBadge.className = 'status-pill ready';
      statusDesc.textContent =
        'WhatsApp Web session detected. Open the floating OpenWA panel for One-on-One broadcasts or Groups & Communities with single/multiple CTA links.';
    } else {
      statusBadge.textContent = 'Scan QR';
      statusBadge.className = 'status-pill checking';
      statusDesc.textContent = 'WhatsApp Web is open. Log in by scanning the QR code, then open the sender panel.';
    }
    toggleBtn.disabled = false;
  } catch {
    statusBadge.textContent = 'Reload Tab';
    statusBadge.className = 'status-pill offline';
    statusDesc.textContent = 'Refresh your web.whatsapp.com tab once after installing the extension.';
    toggleBtn.disabled = true;
  }
}

toggleBtn.addEventListener('click', async () => {
  const tab = await getActiveTab();
  if (!tab?.id) return;
  await chrome.tabs.sendMessage(tab.id, { type: 'OPENWA_TOGGLE_PANEL' });
  window.close();
});

openWaBtn.addEventListener('click', async () => {
  const existing = await chrome.tabs.query({ url: 'https://web.whatsapp.com/*' });
  if (existing.length > 0 && existing[0].id) {
    await chrome.tabs.update(existing[0].id, { active: true });
  } else {
    await chrome.tabs.create({ url: 'https://web.whatsapp.com/' });
  }
  window.close();
});

void init();
