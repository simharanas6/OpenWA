import { useMemo, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  ExternalLink,
  FileCode2,
  FileJson,
  FileText,
  Film,
  Image as ImageIcon,
  Loader2,
  MessageSquare,
  Paperclip,
  Plus,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { PageHeader } from '../components/PageHeader';
import { useToast } from '../hooks/useToast';
import { copyToClipboard } from '../utils/clipboard';
import { parseBulkRecipients } from '../utils/bulkRecipients';
import { API_BASE_URL } from '../services/api';
import './ChromeExtension.css';

interface CtaButtonItem {
  label: string;
  url: string;
}

type CtaStyle = 'button-card' | 'numbered-links' | 'compact';
type SendMode = 'assisted' | 'paced';
type AccountMode = 'auto' | 'business' | 'personal';

interface ExtensionFileItem {
  path: string;
  encoding: 'utf8' | 'base64';
  content: string;
  size: number;
}

const MAX_CTA_BUTTONS = 4;
const MIN_DELAY_SEC = 8;
const BUSINESS_DAILY_LIMIT = 250;

const DEFAULT_CTAS: CtaButtonItem[] = [
  { label: 'View Post', url: 'https://example.com/post' },
  { label: 'Visit Website', url: 'https://example.com' },
  { label: 'Watch Video', url: 'https://example.com/video' },
  { label: 'Learn More', url: 'https://example.com/details' },
];

function isValidHttpUrl(value: string): boolean {
  try {
    const u = new URL(value.trim());
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

function interpolateText(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (match, key: string) =>
    Object.hasOwn(vars, key) && vars[key] ? vars[key] : match,
  );
}

export function ChromeExtension() {
  const toast = useToast();

  const [header, setHeader] = useState('Welcome to OpenWA Updates');
  const [body, setBody] = useState(
    'Hi {{name}}, thanks for opting in! Pick any option below to continue:',
  );
  const [footer, setFooter] = useState('Reply STOP anytime to unsubscribe.');
  const [enableCta, setEnableCta] = useState(true);
  const [ctaStyle, setCtaStyle] = useState<CtaStyle>('button-card');
  const [ctas, setCtas] = useState<CtaButtonItem[]>(DEFAULT_CTAS);
  const [recipientsText, setRecipientsText] = useState(
    '15551234567,Alice\n15559876543,Bob\n15553334444,Clara',
  );
  const [delaySec, setDelaySec] = useState(12);
  const [sendMode, setSendMode] = useState<SendMode>('assisted');
  const [accountMode, setAccountMode] = useState<AccountMode>('auto');
  const [optInConfirmed, setOptInConfirmed] = useState(true);
  const [copied, setCopied] = useState(false);
  const [downloadingZip, setDownloadingZip] = useState(false);
  const [showFiles, setShowFiles] = useState(false);
  const [loadingFiles, setLoadingFiles] = useState(false);
  const [extFiles, setExtFiles] = useState<ExtensionFileItem[]>([]);
  const [copiedFile, setCopiedFile] = useState<string | null>(null);
  const [sampleMedia, setSampleMedia] = useState<{
    name: string;
    size: number;
    kind: 'image' | 'video' | 'pdf';
    url: string | null;
  } | null>(null);

  const parsedRecipients = useMemo(() => {
    const rawLines = recipientsText
      .split(/\r?\n/)
      .map(l => l.trim())
      .filter(Boolean);
    const seen = new Set<string>();
    const results: Array<{ phone: string; name: string; code: string }> = [];

    for (let i = 0; i < rawLines.length; i++) {
      const cols = rawLines[i].split(',').map(c => c.trim());
      const [chatId] = parseBulkRecipients(cols[0] || '');
      if (!chatId) continue;
      const phone = chatId.replace(/@.*/, '');
      if (seen.has(phone)) continue;
      seen.add(phone);
      results.push({
        phone,
        name: cols[1] || 'Customer',
        code: cols[2] || `REF-${101 + results.length}`,
      });
    }
    return results;
  }, [recipientsText]);

  const validCtas = useMemo(
    () => ctas.slice(0, MAX_CTA_BUTTONS).filter(c => c.label.trim() && isValidHttpUrl(c.url)),
    [ctas],
  );

  const sampleVars = useMemo(
    () => parsedRecipients[0] ?? { phone: '15551234567', name: 'Alice', code: 'REF-101' },
    [parsedRecipients],
  );

  const effectivePreviewMode: 'business' | 'personal' =
    accountMode === 'personal' ? 'personal' : 'business';

  const formattedMessage = useMemo(() => {
    const parts: string[] = [];
    const h = interpolateText(header, sampleVars).trim();
    const b = interpolateText(body, sampleVars).trim();
    const f = interpolateText(footer, sampleVars).trim();

    if (effectivePreviewMode === 'personal') {
      const intro = b || h;
      if (h && b && !b.toLowerCase().startsWith(h.toLowerCase())) {
        parts.push(`${h} — ${b}`);
      } else if (intro) {
        parts.push(intro);
      }

      if (enableCta && validCtas.length > 0) {
        parts.push(validCtas.map(c => `${c.label.trim()}: ${c.url.trim()}`).join('\n'));
      }

      return parts.join('\n\n');
    }

    if (h) parts.push(`*${h}*`);
    if (b) parts.push(b);

    if (enableCta && validCtas.length > 0) {
      if (ctaStyle === 'button-card') {
        parts.push(
          validCtas
            .map((c, idx) => `┌ *${idx + 1}. ${c.label.trim()}*\n└ ${c.url.trim()}`)
            .join('\n\n'),
        );
      } else if (ctaStyle === 'numbered-links') {
        parts.push(
          validCtas
            .map((c, idx) => `*${idx + 1}. ${c.label.trim()}*\n${c.url.trim()}`)
            .join('\n\n'),
        );
      } else {
        parts.push(validCtas.map(c => `• *${c.label.trim()}*: ${c.url.trim()}`).join('\n'));
      }
    }

    if (f) parts.push(`_${f}_`);
    return parts.join('\n\n');
  }, [header, body, footer, enableCta, ctaStyle, validCtas, sampleVars, effectivePreviewMode]);

  const updateCta = (index: number, patch: Partial<CtaButtonItem>) => {
    setCtas(prev => prev.map((item, i) => (i === index ? { ...item, ...patch } : item)));
  };

  const addCta = () => {
    if (ctas.length >= MAX_CTA_BUTTONS) return;
    setCtas(prev => [...prev, { label: `Option ${prev.length + 1}`, url: 'https://example.com' }]);
  };

  const removeCta = (index: number) => {
    if (ctas.length <= 1) return;
    setCtas(prev => prev.filter((_, i) => i !== index));
  };

  const handleSampleMediaChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const lower = file.name.toLowerCase();
    const type = file.type.toLowerCase();
    let kind: 'image' | 'video' | 'pdf' | null = null;
    if (type === 'application/pdf' || lower.endsWith('.pdf')) kind = 'pdf';
    else if (type.startsWith('video/')) kind = 'video';
    else if (type.startsWith('image/')) kind = 'image';
    if (!kind) {
      toast.error('Please pick an Image, Video, or PDF file');
      e.target.value = '';
      return;
    }
    if (sampleMedia?.url) URL.revokeObjectURL(sampleMedia.url);
    setSampleMedia({
      name: file.name,
      size: file.size,
      kind,
      url: kind === 'image' || kind === 'video' ? URL.createObjectURL(file) : null,
    });
    e.target.value = '';
  };

  const clearSampleMedia = () => {
    if (sampleMedia?.url) URL.revokeObjectURL(sampleMedia.url);
    setSampleMedia(null);
  };

  const handleCopyMessage = async () => {
    const ok = await copyToClipboard(formattedMessage);
    if (ok) {
      setCopied(true);
      toast.success('Copied formatted CTA message to clipboard');
      setTimeout(() => setCopied(false), 1800);
    } else {
      toast.error('Could not copy to clipboard');
    }
  };

  const triggerBlobDownload = (blob: Blob, filename: string) => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 5000);
  };

  const handleDownloadZip = async () => {
    setDownloadingZip(true);
    try {
      const res = await fetch(`${API_BASE_URL}/extension/download`, { cache: 'no-store' });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const buffer = await res.arrayBuffer();
      const bytes = new Uint8Array(buffer);
      if (bytes.length < 22 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
        throw new Error('Server did not return a valid ZIP archive');
      }
      triggerBlobDownload(new Blob([buffer], { type: 'application/zip' }), 'openwa-chrome-extension.zip');
      toast.success('Downloaded openwa-chrome-extension.zip — unzip it before loading in Chrome');
    } catch {
      toast.error('ZIP download failed — use "View Individual Files" below to save/copy them directly.');
    } finally {
      setDownloadingZip(false);
    }
  };

  const handleToggleFiles = async () => {
    const next = !showFiles;
    setShowFiles(next);
    if (next && extFiles.length === 0) {
      setLoadingFiles(true);
      try {
        const res = await fetch(`${API_BASE_URL}/extension/files`, { cache: 'no-store' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as { files?: ExtensionFileItem[] };
        setExtFiles(Array.isArray(data.files) ? data.files : []);
      } catch {
        toast.error('Could not load extension files list');
      } finally {
        setLoadingFiles(false);
      }
    }
  };

  const handleDownloadSingleFile = (file: ExtensionFileItem) => {
    const bytes =
      file.encoding === 'base64'
        ? Uint8Array.from(atob(file.content), c => c.charCodeAt(0))
        : new TextEncoder().encode(file.content);
    const name = file.path.split('/').pop() || file.path;
    triggerBlobDownload(new Blob([bytes], { type: 'application/octet-stream' }), name);
    toast.success(`Downloaded ${file.path}`);
  };

  const handleCopySingleFile = async (file: ExtensionFileItem) => {
    if (file.encoding === 'base64') return;
    const ok = await copyToClipboard(file.content);
    if (ok) {
      setCopiedFile(file.path);
      toast.success(`Copied ${file.path}`);
      setTimeout(() => setCopiedFile(prev => (prev === file.path ? null : prev)), 1500);
    }
  };

  const handleExportPreset = () => {
    const preset = {
      accountMode,
      header,
      body,
      footer,
      enableCta,
      ctaStyle,
      ctas: ctas.slice(0, MAX_CTA_BUTTONS),
      recipientsText,
      delaySec: Math.max(MIN_DELAY_SEC, delaySec),
      sendMode,
      optInConfirmed,
    };
    const blob = new Blob([JSON.stringify(preset, null, 2)], { type: 'application/json' });
    triggerBlobDownload(blob, 'openwa-extension-preset.json');
    toast.success('Exported preset JSON for the Chrome Extension');
  };

  return (
    <div className="chrome-extension-page">
      <PageHeader
        title="Chrome Extension — WhatsApp Web Bulk & CTA Sender"
        subtitle="Runs directly inside your logged-in web.whatsapp.com session with zero external API keys required."
        badge={
          <span className="ext-badge-safe">
            <ShieldCheck size={14} />
            Rule-Compliant Mode
          </span>
        }
      />

      <section className="ext-banner">
        <div className="ext-banner-info">
          <h2>Install the OpenWA Chrome Extension (Manifest V3)</h2>
          <p>
            No API server or key is required for the extension. It attaches a floating composer panel directly onto{' '}
            <strong>web.whatsapp.com</strong> so you can send opt-in bulk messages with up to 4 clickable CTA link
            buttons safely using human-paced delays.
          </p>
        </div>
        <div className="ext-banner-actions">
          <button
            type="button"
            className="ext-btn-primary"
            onClick={() => void handleDownloadZip()}
            disabled={downloadingZip}
          >
            {downloadingZip ? <Loader2 size={16} className="animate-spin" /> : <Download size={16} />}
            {downloadingZip ? 'Preparing ZIP...' : 'Download Extension (.zip)'}
          </button>
          <a
            href={`${API_BASE_URL}/extension/download`}
            download="openwa-chrome-extension.zip"
            className="ext-btn-secondary"
          >
            <Download size={15} />
            Direct .zip Link
          </a>
          <button type="button" className="ext-btn-secondary" onClick={handleExportPreset}>
            <FileJson size={16} />
            Export Preset JSON
          </button>
          <button type="button" className="ext-btn-secondary" onClick={() => void handleToggleFiles()}>
            <FileCode2 size={16} />
            Individual Files
            {showFiles ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
          </button>
        </div>
      </section>

      {showFiles && (
        <section className="ext-card">
          <div className="ext-card-title">
            <h3>Extension Source Files (chrome-extension/)</h3>
            <span className="ext-hint">
              Place all files in one folder (keep <code>icons/*.png</code> inside an <code>icons/</code> subfolder),
              then load via <code>chrome://extensions</code> → Load unpacked.
            </span>
          </div>
          {loadingFiles ? (
            <div className="ext-hint">Loading extension files...</div>
          ) : (
            <div className="ext-files-list">
              {extFiles.map(file => (
                <div key={file.path} className="ext-file-row">
                  <div className="ext-file-meta">
                    <code>{file.path}</code>
                    <span className="ext-hint">{file.size} bytes</span>
                  </div>
                  <div className="ext-file-actions">
                    {file.encoding === 'utf8' && (
                      <button
                        type="button"
                        className="ext-btn-secondary"
                        onClick={() => void handleCopySingleFile(file)}
                      >
                        {copiedFile === file.path ? <Check size={14} /> : <Copy size={14} />}
                        {copiedFile === file.path ? 'Copied' : 'Copy'}
                      </button>
                    )}
                    <button
                      type="button"
                      className="ext-btn-secondary"
                      onClick={() => handleDownloadSingleFile(file)}
                    >
                      <Download size={14} />
                      Save
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      <div className="ext-grid">
        <div className="ext-card">
          <div className="ext-card-title">
            <h3>
              <MessageSquare size={18} />
              Bulk &amp; 3–4 CTA Link Buttons Composer
            </h3>
            <span className="ext-hint">{validCtas.length} / {MAX_CTA_BUTTONS} CTA buttons active</span>
          </div>

          <div className="ext-field">
            <label htmlFor="ext-account-mode">WhatsApp Account Mode &amp; Daily Rules</label>
            <select
              id="ext-account-mode"
              value={accountMode}
              onChange={e => setAccountMode(e.target.value as AccountMode)}
            >
              <option value="auto">Auto-Detect (Business: {BUSINESS_DAILY_LIMIT}/day cap · Personal: 1-on-1 Chat)</option>
              <option value="business">WhatsApp Business (Max {BUSINESS_DAILY_LIMIT} numbers/day per session)</option>
              <option value="personal">Personal WhatsApp (No hard limit · One-on-One Chat style)</option>
            </select>
            <div
              className={`ext-account-rule-box ${accountMode === 'personal' ? 'personal' : 'business'}`}
            >
              {accountMode === 'personal'
                ? 'Personal mode removes broadcast frames/footers and sends clean inline links with human typing pauses so every message looks like a natural One-on-One Chat (no hard daily limit).'
                : accountMode === 'business'
                  ? `Business mode enforces a strict ${BUSINESS_DAILY_LIMIT} unique numbers per day limit per logged-in session using structured CTA cards.`
                  : `Auto-Detect checks your active web.whatsapp.com session: Business sessions cap at ${BUSINESS_DAILY_LIMIT} numbers/day, while Personal sessions use natural One-on-One Chat formatting with no hard cap.`}
            </div>
          </div>

          <div className="ext-field">
            <label htmlFor="ext-header">Header (optional)</label>
            <input
              id="ext-header"
              type="text"
              value={header}
              onChange={e => setHeader(e.target.value)}
              placeholder="e.g. Special Update"
            />
          </div>

          <div className="ext-field">
            <label htmlFor="ext-body">Message Body (supports {'{{name}}'}, {'{{code}}'})</label>
            <textarea
              id="ext-body"
              value={body}
              onChange={e => setBody(e.target.value)}
              placeholder="Hi {{name}}, choose an option below:"
            />
          </div>

          <div className="ext-toggle-row">
            <label htmlFor="ext-cta-toggle">
              <input
                id="ext-cta-toggle"
                type="checkbox"
                checked={enableCta}
                onChange={e => setEnableCta(e.target.checked)}
              />
              Enable CTA Link Buttons (3–4 links per message)
            </label>
            {enableCta && ctas.length < MAX_CTA_BUTTONS && (
              <button type="button" className="ext-btn-secondary" onClick={addCta}>
                <Plus size={14} />
                Add Button ({ctas.length}/{MAX_CTA_BUTTONS})
              </button>
            )}
          </div>

          {enableCta && (
            <>
              <div className="ext-field">
                <label htmlFor="ext-cta-style">CTA Button Formatting</label>
                <select
                  id="ext-cta-style"
                  value={ctaStyle}
                  onChange={e => setCtaStyle(e.target.value as CtaStyle)}
                >
                  <option value="button-card">Button Card Block (Recommended for WhatsApp Web)</option>
                  <option value="numbered-links">Numbered Quick-Link Buttons</option>
                  <option value="compact">Compact Link List</option>
                </select>
              </div>

              <div className="ext-cta-list">
                {ctas.map((cta, idx) => {
                  const urlInvalid = cta.url.trim() !== '' && !isValidHttpUrl(cta.url);
                  return (
                    <div key={idx} className="ext-cta-row">
                      <input
                        type="text"
                        aria-label={`Button ${idx + 1} label`}
                        placeholder={`Button ${idx + 1} label`}
                        value={cta.label}
                        onChange={e => updateCta(idx, { label: e.target.value })}
                      />
                      <input
                        type="url"
                        aria-label={`Button ${idx + 1} URL`}
                        placeholder="https://example.com/action"
                        className={urlInvalid ? 'error' : ''}
                        value={cta.url}
                        onChange={e => updateCta(idx, { url: e.target.value })}
                      />
                      <button
                        type="button"
                        className="ext-btn-danger"
                        onClick={() => removeCta(idx)}
                        disabled={ctas.length <= 1}
                        aria-label={`Remove button ${idx + 1}`}
                      >
                        <Trash2 size={15} />
                      </button>
                    </div>
                  );
                })}
              </div>
            </>
          )}

          <div className="ext-media-picker">
            <div className="ext-media-picker-header">
              <span>
                <Paperclip size={15} />
                Media Attachment Preview (Image, Video, or PDF)
              </span>
              {sampleMedia && (
                <button type="button" className="ext-btn-secondary" onClick={clearSampleMedia}>
                  Clear
                </button>
              )}
            </div>
            <label htmlFor="ext-sample-media" className="ext-btn-secondary ext-media-upload-btn">
              <Paperclip size={14} />
              {sampleMedia ? `Replace (${sampleMedia.name})` : 'Choose Image, Video, or PDF to preview'}
              <input
                id="ext-sample-media"
                type="file"
                accept="image/*,video/*,application/pdf,.pdf"
                onChange={handleSampleMediaChange}
                className="ext-hidden-file"
              />
            </label>
            <span className="ext-hint">
              In the Chrome Extension on web.whatsapp.com, attach your Image, Video, or PDF directly in the panel and it
              sends with your formatted CTA caption.
            </span>
          </div>

          <div className="ext-field">
            <label htmlFor="ext-footer">Opt-out Footer (recommended for compliance)</label>
            <input
              id="ext-footer"
              type="text"
              value={footer}
              onChange={e => setFooter(e.target.value)}
            />
          </div>

          <div className="ext-field">
            <label htmlFor="ext-recipients">Recipients CSV (phone,name,code — one per line)</label>
            <textarea
              id="ext-recipients"
              value={recipientsText}
              onChange={e => setRecipientsText(e.target.value)}
            />
            <span className="ext-hint">
              {parsedRecipients.length} valid E.164 recipient(s) detected.{' '}
              {accountMode === 'personal'
                ? 'Sent as individual One-on-One Chats with no hard daily cap.'
                : `Business sessions enforce a max of ${BUSINESS_DAILY_LIMIT} numbers per day per session.`}
            </span>
          </div>

          <div className="ext-row-2">
            <div className="ext-field">
              <label htmlFor="ext-delay">Human Pacing Delay (min {MIN_DELAY_SEC}s + jitter)</label>
              <input
                id="ext-delay"
                type="number"
                min={MIN_DELAY_SEC}
                max={120}
                value={delaySec}
                onChange={e => setDelaySec(Math.max(MIN_DELAY_SEC, Number(e.target.value) || MIN_DELAY_SEC))}
              />
            </div>

            <div className="ext-field">
              <label htmlFor="ext-mode">Extension Dispatch Mode</label>
              <select
                id="ext-mode"
                value={sendMode}
                onChange={e => setSendMode(e.target.value as SendMode)}
              >
                <option value="assisted">Assisted Draft Mode (Safest — review before Send)</option>
                <option value="paced">Paced Auto-Send (Randomized delay)</option>
              </select>
            </div>
          </div>

          <div className="ext-toggle-row">
            <label htmlFor="ext-optin">
              <input
                id="ext-optin"
                type="checkbox"
                checked={optInConfirmed}
                onChange={e => setOptInConfirmed(e.target.checked)}
              />
              Confirm recipients opted in &amp; include opt-out instructions
            </label>
          </div>
        </div>

        <div className="ext-right-column">
          <div className="ext-card">
            <div className="ext-card-title">
              <h3>WhatsApp Web Live Preview</h3>
              <button type="button" className="ext-btn-secondary" onClick={() => void handleCopyMessage()}>
                {copied ? <Check size={15} /> : <Copy size={15} />}
                {copied ? 'Copied' : 'Copy Text'}
              </button>
            </div>

            <div className="ext-preview-mode-row">
              <span className={`ext-mode-badge ${effectivePreviewMode}`}>
                {effectivePreviewMode === 'personal'
                  ? 'Personal — One-on-One Chat Layout'
                  : `Business — Broadcast Layout (${BUSINESS_DAILY_LIMIT}/day cap)`}
              </span>
            </div>

            <div className="ext-preview-stage">
              <div className="ext-bubble">
                {sampleMedia && (
                  <div className="ext-bubble-media">
                    {sampleMedia.kind === 'image' && sampleMedia.url && (
                      <img src={sampleMedia.url} alt={sampleMedia.name} className="ext-bubble-media-img" />
                    )}
                    {sampleMedia.kind === 'video' && sampleMedia.url && (
                      <video src={sampleMedia.url} controls className="ext-bubble-media-video" />
                    )}
                    <div className="ext-bubble-media-badge">
                      {sampleMedia.kind === 'image' && <ImageIcon size={14} />}
                      {sampleMedia.kind === 'video' && <Film size={14} />}
                      {sampleMedia.kind === 'pdf' && <FileText size={14} />}
                      <span>
                        {sampleMedia.kind.toUpperCase()}: {sampleMedia.name} (
                        {(sampleMedia.size / 1024).toFixed(1)} KB)
                      </span>
                    </div>
                  </div>
                )}
                {formattedMessage}
              </div>

              {effectivePreviewMode === 'business' && enableCta && validCtas.length > 0 && (
                <div className="ext-bubble-buttons">
                  {validCtas.map((cta, idx) => (
                    <a
                      key={idx}
                      href={cta.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="ext-bubble-cta-chip"
                    >
                      <span>{cta.label}</span>
                      <ExternalLink size={14} />
                    </a>
                  ))}
                </div>
              )}
            </div>

            <span className="ext-hint">
              Preview shown for <strong>{sampleVars.name}</strong> (+{sampleVars.phone}).
            </span>
          </div>

          <div className="ext-card">
            <h3>Load Unpacked in Google Chrome</h3>
            <ol className="ext-steps">
              <li>
                Click <strong>Download Extension (.zip)</strong> above and <strong>extract/unzip</strong> it into a
                normal folder (Chrome cannot load a <code>.zip</code> file directly; alternatively use the{' '}
                <code>chrome-extension/</code> folder in this repo).
              </li>
              <li>
                Open <code>chrome://extensions</code> in Chrome and enable <strong>Developer mode</strong>.
              </li>
              <li>
                Click <strong>Load unpacked</strong> and select the extracted folder containing{' '}
                <code>manifest.json</code>.
              </li>
              <li>
                Open <strong>web.whatsapp.com</strong>, scan your QR once, and click the green{' '}
                <strong>OpenWA Bulk &amp; CTA</strong> button at the bottom-right.
              </li>
            </ol>
          </div>

          <div className="ext-card">
            <h3>How It Respects WhatsApp Rules</h3>
            <ul className="ext-compliance-list">
              <li>
                <strong>Business 250/day cap vs Personal 1-on-1 Chat:</strong> Auto-detects WhatsApp Business sessions
                and enforces a {BUSINESS_DAILY_LIMIT} numbers/day limit per session. Personal accounts have no hard
                daily limit and format messages as natural One-on-One Chats with human typing delays.
              </li>
              <li>
                <strong>No undocumented protocol spoofing:</strong> Standard WhatsApp Web does not expose Business
                API native button payloads; injecting private protobuf packets risks account bans. Instead, the
                extension formats up to 4 clear, clickable CTA links using native WhatsApp formatting.
              </li>
              <li>
                <strong>Opt-in &amp; unsubscribe controls:</strong> Requires opt-in confirmation and supports
                opt-out instructions for Business broadcasts.
              </li>
              <li>
                <strong>Human-paced throttling:</strong> Enforces a minimum 8-second interval with randomized jitter and
                optional Assisted Draft Mode so you stay in full control.
              </li>
            </ul>
          </div>
        </div>
      </div>
    </div>
  );
}
