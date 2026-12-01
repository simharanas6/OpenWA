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
  Layers,
  Loader2,
  MessageSquare,
  Paperclip,
  Plus,
  ShieldCheck,
  Trash2,
  User,
  Users,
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

type SendScope = 'individual' | 'personal-cta' | 'groups' | 'multi-group';
type CtaLinkMode = 'none' | 'single' | 'multiple';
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

function parseInlineCtaOverride(ctaPart?: string): CtaButtonItem[] | null {
  if (!ctaPart || !ctaPart.trim()) return null;
  const parsed = ctaPart
    .split(';')
    .map(entry => entry.trim())
    .filter(Boolean)
    .slice(0, MAX_CTA_BUTTONS)
    .map(entry => {
      const eqIdx = entry.indexOf('=');
      if (eqIdx === -1) return null;
      const label = entry.slice(0, eqIdx).trim();
      const url = entry.slice(eqIdx + 1).trim();
      if (!label || !isValidHttpUrl(url)) return null;
      return { label, url };
    })
    .filter((item): item is CtaButtonItem => item !== null);
  return parsed.length > 0 ? parsed : null;
}

function interpolateText(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (match, key: string) =>
    Object.hasOwn(vars, key) && vars[key] ? vars[key] : match,
  );
}

export function ChromeExtension() {
  const toast = useToast();

  const [sendScope, setSendScope] = useState<SendScope>('individual');
  const [accountMode, setAccountMode] = useState<AccountMode>('auto');
  const [header, setHeader] = useState('Community Update');
  const [body, setBody] = useState(
    'Hi {{name}}, quick update for {{group}} — check out the link(s) below:',
  );
  const [footer, setFooter] = useState('Shared with group members.');
  const [ctaLinkMode, setCtaLinkMode] = useState<CtaLinkMode>('multiple');
  const [ctaStyle, setCtaStyle] = useState<CtaStyle>('button-card');
  const [ctas, setCtas] = useState<CtaButtonItem[]>(DEFAULT_CTAS);
  const [recipientsText, setRecipientsText] = useState(
    '15551234567,Alice,REF-101\n15559876543,Bob,REF-102\n15553334444,Clara,REF-103',
  );
  const [groupsText, setGroupsText] = useState(
    'Product Launch VIP,Launch,VIP-1\nFounders Community Announcements,Digest,COM-2 | Join Call=https://example.com/call',
  );
  const [delaySec, setDelaySec] = useState(12);
  const [sendMode, setSendMode] = useState<SendMode>('assisted');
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
    const results: Array<{ phone: string; name: string; code: string; group: string; customCtas: CtaButtonItem[] | null }> = [];

    for (let i = 0; i < rawLines.length; i++) {
      const [mainPart, ctaPart] = rawLines[i].split('|');
      const cols = (mainPart || '').split(',').map(c => c.trim());
      const [chatId] = parseBulkRecipients(cols[0] || '');
      if (!chatId) continue;
      const phone = chatId.replace(/@.*/, '');
      if (seen.has(phone)) continue;
      seen.add(phone);
      results.push({
        phone,
        name: cols[1] || 'Customer',
        code: cols[2] || `REF-${101 + results.length}`,
        group: 'chat',
        customCtas: parseInlineCtaOverride(ctaPart),
      });
    }
    return results;
  }, [recipientsText]);

  const parsedGroups = useMemo(() => {
    const rawLines = groupsText
      .split(/\r?\n/)
      .map(l => l.trim())
      .filter(Boolean);
    const seen = new Set<string>();
    const results: Array<{ group: string; name: string; code: string; customCtas: CtaButtonItem[] | null }> = [];

    for (const line of rawLines) {
      const [mainPart, ctaPart] = line.split('|');
      const cols = (mainPart || '').split(',').map(c => c.trim());
      const groupName = cols[0] || '';
      if (!groupName) continue;
      const key = groupName.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      results.push({
        group: groupName,
        name: cols[1] || 'everyone',
        code: cols[2] || `GRP-${101 + results.length}`,
        customCtas: parseInlineCtaOverride(ctaPart),
      });
    }
    return results;
  }, [groupsText]);

  const validCtas = useMemo(() => {
    if (ctaLinkMode === 'none') return [];
    const valid = ctas.slice(0, MAX_CTA_BUTTONS).filter(c => c.label.trim() && isValidHttpUrl(c.url));
    return ctaLinkMode === 'single' ? valid.slice(0, 1) : valid;
  }, [ctas, ctaLinkMode]);

  const isGroupScope = sendScope === 'groups' || sendScope === 'multi-group';
  const usesButtonCards = sendScope !== 'individual';

  const sampleTarget = useMemo(() => {
    if (isGroupScope) {
      const first = parsedGroups[0];
      return first
        ? { label: first.group, vars: { name: first.name, code: first.code, group: first.group }, customCtas: first.customCtas }
        : {
            label: 'Product Launch VIP',
            vars: { name: 'everyone', code: 'VIP-1', group: 'Product Launch VIP' },
            customCtas: null,
          };
    }
    const first = parsedRecipients[0];
    return first
      ? {
          label: `${first.name} (+${first.phone})`,
          vars: { name: first.name, code: first.code, group: 'chat' },
          customCtas: first.customCtas,
        }
      : { label: 'Alice (+15551234567)', vars: { name: 'Alice', code: 'REF-101', group: 'chat' }, customCtas: null };
  }, [isGroupScope, parsedGroups, parsedRecipients]);

  const activePreviewCtas = sampleTarget.customCtas ?? validCtas;

  const formattedMessage = useMemo(() => {
    const parts: string[] = [];
    const h = interpolateText(header, sampleTarget.vars).trim();
    const b = interpolateText(body, sampleTarget.vars).trim();
    const f = interpolateText(footer, sampleTarget.vars).trim();

    if (sendScope === 'individual') {
      const intro = b || h;
      if (h && b && !b.toLowerCase().startsWith(h.toLowerCase())) {
        parts.push(`${h} — ${b}`);
      } else if (intro) {
        parts.push(intro);
      }

      if (activePreviewCtas.length > 0) {
        parts.push(activePreviewCtas.map(c => `${c.label.trim()}: ${c.url.trim()}`).join('\n'));
      }

      return parts.join('\n\n');
    }

    if (h) parts.push(`*${h}*`);
    if (b) parts.push(b);

    if (activePreviewCtas.length > 0) {
      if (ctaStyle === 'button-card') {
        parts.push(
          activePreviewCtas
            .map((c, idx) => `┌ *${idx + 1}. ${c.label.trim()}*\n└ ${c.url.trim()}`)
            .join('\n\n'),
        );
      } else if (ctaStyle === 'numbered-links') {
        parts.push(
          activePreviewCtas
            .map((c, idx) => `*${idx + 1}. ${c.label.trim()}*\n${c.url.trim()}`)
            .join('\n\n'),
        );
      } else {
        parts.push(activePreviewCtas.map(c => `• *${c.label.trim()}*: ${c.url.trim()}`).join('\n'));
      }
    }

    if (f) parts.push(`_${f}_`);
    return parts.join('\n\n');
  }, [header, body, footer, sendScope, ctaStyle, activePreviewCtas, sampleTarget]);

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
      toast.success('Copied formatted message to clipboard');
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
      toast.error('ZIP download failed — use "Individual Files" below to save/copy them directly.');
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
      version: 2,
      sendScope,
      accountMode,
      header,
      body,
      footer,
      ctaLinkMode,
      ctaStyle,
      ctas: ctas.slice(0, MAX_CTA_BUTTONS),
      recipientsText,
      groupsText,
      delaySec: Math.max(MIN_DELAY_SEC, delaySec),
      sendMode,
      optInConfirmed,
    };
    const blob = new Blob([JSON.stringify(preset, null, 2)], { type: 'application/json' });
    triggerBlobDownload(blob, 'openwa-extension-preset.json');
    toast.success('Exported preset JSON for the Chrome Extension');
  };

  const visibleCtaInputs = ctaLinkMode === 'single' ? ctas.slice(0, 1) : ctas;

  return (
    <div className="chrome-extension-page">
      <PageHeader
        title="Chrome Extension — 4-Tab Broadcast & CTA Sender"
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
          <h2>Install the OpenWA Chrome Extension (v1.2.0 · Manifest V3)</h2>
          <p>
            No API server or key is required. Includes <strong>4 sending tabs</strong> sharing the same CTA &amp; media
            model: <strong>1-on-1 Chat</strong>, <strong>Personal + CTA Buttons</strong>,{' '}
            <strong>Groups &amp; Communities</strong>, and <strong>Multi-Group Batch</strong>.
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
              4-Tab Campaign &amp; CTA Composer
            </h3>
            <span className="ext-hint">
              {ctaLinkMode === 'none'
                ? 'Plain message mode'
                : ctaLinkMode === 'single'
                  ? '1 individual CTA link active'
                  : `${activePreviewCtas.length} / ${MAX_CTA_BUTTONS} CTA links active`}
            </span>
          </div>

          <div className="ext-scope-tabs" role="tablist" aria-label="Sending Tabs">
            <button
              type="button"
              role="tab"
              aria-selected={sendScope === 'individual'}
              className={`ext-scope-tab ${sendScope === 'individual' ? 'active' : ''}`}
              onClick={() => setSendScope('individual')}
            >
              <User size={16} />
              <span>
                <strong>1-on-1 Broadcast</strong>
                <small>Looks like One-on-One Chat</small>
              </span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={sendScope === 'personal-cta'}
              className={`ext-scope-tab ${sendScope === 'personal-cta' ? 'active' : ''}`}
              onClick={() => {
                setSendScope('personal-cta');
                if (ctaLinkMode === 'none') setCtaLinkMode('multiple');
              }}
            >
              <MessageSquare size={16} />
              <span>
                <strong>Personal + CTA Buttons</strong>
                <small>Individual with same CTA model</small>
              </span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={sendScope === 'groups'}
              className={`ext-scope-tab ${sendScope === 'groups' ? 'active' : ''}`}
              onClick={() => {
                setSendScope('groups');
                if (ctaLinkMode === 'none') setCtaLinkMode('multiple');
              }}
            >
              <Users size={16} />
              <span>
                <strong>Groups &amp; Communities</strong>
                <small>Single or Multiple CTA Buttons</small>
              </span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={sendScope === 'multi-group'}
              className={`ext-scope-tab ${sendScope === 'multi-group' ? 'active' : ''}`}
              onClick={() => {
                setSendScope('multi-group');
                if (ctaLinkMode === 'none') setCtaLinkMode('multiple');
              }}
            >
              <Layers size={16} />
              <span>
                <strong>Multi-Group Batch</strong>
                <small>Send to multiple groups together</small>
              </span>
            </button>
          </div>

          <div className="ext-field">
            <label htmlFor="ext-account-mode">WhatsApp Account Mode &amp; Daily Rules</label>
            <select
              id="ext-account-mode"
              value={accountMode}
              onChange={e => setAccountMode(e.target.value as AccountMode)}
            >
              <option value="auto">Auto-Detect (Business: {BUSINESS_DAILY_LIMIT}/day individual cap · Personal: No hard cap)</option>
              <option value="business">WhatsApp Business (Max {BUSINESS_DAILY_LIMIT} individual numbers/day)</option>
              <option value="personal">Personal WhatsApp (No hard daily cap · One-on-One pacing)</option>
            </select>
            <div className={`ext-account-rule-box ${accountMode === 'personal' || !isGroupScope ? 'personal' : 'business'}`}>
              {sendScope === 'individual'
                ? `1-on-1 Chat tab sends conversational messages without broadcast borders or footers (Business caps at ${BUSINESS_DAILY_LIMIT}/day; Personal has no hard cap).`
                : sendScope === 'personal-cta'
                  ? `Personal + CTA Buttons tab sends the exact same CTA button card, media, and footer model to individual contacts (Business caps at ${BUSINESS_DAILY_LIMIT}/day; Personal has no hard cap).`
                  : sendScope === 'multi-group'
                    ? 'Multi-Group Batch tab selects multiple detected WhatsApp Groups & Communities and dispatches the same CTA button & media message across all of them in one batch.'
                    : 'Groups & Communities tab auto-recognizes open groups and available sidebar groups with single (1) or multiple (2–4) CTA button links.'}
            </div>
          </div>

          <div className="ext-field">
            <label htmlFor="ext-header">
              {usesButtonCards ? 'Title / Header (optional)' : 'Greeting / Topic Lead-in (optional)'}
            </label>
            <input
              id="ext-header"
              type="text"
              value={header}
              onChange={e => setHeader(e.target.value)}
              placeholder={usesButtonCards ? 'e.g. Community Update' : 'e.g. Quick follow-up'}
            />
          </div>

          <div className="ext-field">
            <label htmlFor="ext-body">
              Message Body (supports {'{{name}}'}, {'{{group}}'}, {'{{code}}'})
            </label>
            <textarea
              id="ext-body"
              value={body}
              onChange={e => setBody(e.target.value)}
              placeholder="Hi {{name}}, choose an option below:"
            />
          </div>

          <div className="ext-field">
            <label htmlFor="ext-cta-link-mode">CTA Link Buttons (based on this message)</label>
            <select
              id="ext-cta-link-mode"
              value={ctaLinkMode}
              onChange={e => setCtaLinkMode(e.target.value as CtaLinkMode)}
            >
              <option value="single">Single CTA Link (1 individual button)</option>
              <option value="multiple">Multiple CTA Links (2–4 buttons)</option>
              <option value="none">No CTA Links (plain text or media only)</option>
            </select>
          </div>

          {ctaLinkMode !== 'none' && (
            <>
              <div className="ext-toggle-row">
                <span>
                  {ctaLinkMode === 'single'
                    ? 'Single CTA Button Link (Button #1 active)'
                    : `Multiple CTA Link Buttons (${ctas.length}/${MAX_CTA_BUTTONS})`}
                </span>
                {ctaLinkMode === 'multiple' && ctas.length < MAX_CTA_BUTTONS && (
                  <button type="button" className="ext-btn-secondary" onClick={addCta}>
                    <Plus size={14} />
                    Add Button ({ctas.length}/{MAX_CTA_BUTTONS})
                  </button>
                )}
              </div>

              {usesButtonCards && ctaLinkMode === 'multiple' && (
                <div className="ext-field">
                  <label htmlFor="ext-cta-style">CTA Button Formatting</label>
                  <select
                    id="ext-cta-style"
                    value={ctaStyle}
                    onChange={e => setCtaStyle(e.target.value as CtaStyle)}
                  >
                    <option value="button-card">Button Card Block (Recommended)</option>
                    <option value="numbered-links">Numbered Quick-Link Buttons</option>
                    <option value="compact">Compact Link List</option>
                  </select>
                </div>
              )}

              <div className="ext-cta-list">
                {visibleCtaInputs.map((cta, idx) => {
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
                        disabled={ctaLinkMode === 'single' || ctas.length <= 1}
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
              Works in both Individual 1-on-1 Broadcasts and Groups &amp; Communities with your formatted caption.
            </span>
          </div>

          {usesButtonCards && (
            <div className="ext-field">
              <label htmlFor="ext-footer">Message Footer (optional)</label>
              <input
                id="ext-footer"
                type="text"
                value={footer}
                onChange={e => setFooter(e.target.value)}
              />
            </div>
          )}

          {!isGroupScope ? (
            <div className="ext-field">
              <label htmlFor="ext-recipients">
                Individual Recipients (phone,name,code — optional <code>| Label=URL</code> per-line CTA)
              </label>
              <textarea
                id="ext-recipients"
                value={recipientsText}
                onChange={e => setRecipientsText(e.target.value)}
              />
              <span className="ext-hint">
                {parsedRecipients.length} valid E.164 recipient(s) detected.{' '}
                {accountMode === 'personal'
                  ? 'Personal account has no hard daily cap.'
                  : `Business sessions enforce a max of ${BUSINESS_DAILY_LIMIT} individual numbers/day.`}
              </span>
            </div>
          ) : (
            <div className="ext-field">
              <label htmlFor="ext-groups">
                Target Groups &amp; Communities (Name,nameVar,code — optional <code>| Label=URL; Label2=URL2</code> per-line CTA)
              </label>
              <textarea
                id="ext-groups"
                value={groupsText}
                onChange={e => setGroupsText(e.target.value)}
              />
              <span className="ext-hint">
                {parsedGroups.length} Group/Community target(s) queued. Inside the Chrome Extension on web.whatsapp.com,
                open Groups &amp; Communities are recognized automatically with checkboxes and a{' '}
                <strong>Select All</strong> option for multi-group sending.
              </span>
            </div>
          )}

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
              {isGroupScope
                ? 'Confirm posting permission for these Groups & Communities'
                : 'Confirm recipients opted in & respect safe pacing'}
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
              <span className={`ext-mode-badge ${!isGroupScope ? 'personal' : 'business'}`}>
                {sendScope === 'individual'
                  ? 'Tab 1 — Individual One-on-One Chat'
                  : sendScope === 'personal-cta'
                    ? `Tab 2 — Personal Individual + CTA (${activePreviewCtas.length} CTA ${activePreviewCtas.length === 1 ? 'link' : 'links'})`
                    : sendScope === 'multi-group'
                      ? `Tab 4 — Multi-Group Batch (${parsedGroups.length} groups · ${activePreviewCtas.length} CTA ${activePreviewCtas.length === 1 ? 'link' : 'links'})`
                      : `Tab 3 — Groups & Communities (${activePreviewCtas.length} CTA ${activePreviewCtas.length === 1 ? 'link' : 'links'})`}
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

              {usesButtonCards && activePreviewCtas.length > 0 && (
                <div className="ext-bubble-buttons">
                  {activePreviewCtas.map((cta, idx) => (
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
              Preview shown for <strong>{sampleTarget.label}</strong>
              {sampleTarget.customCtas ? ' (using per-line custom CTA override).' : '.'}
            </span>
          </div>

          <div className="ext-card">
            <h3>Load Unpacked in Google Chrome</h3>
            <ol className="ext-steps">
              <li>
                Click <strong>Download Extension (.zip)</strong> above and <strong>extract/unzip</strong> it into a
                normal folder (Chrome cannot load a <code>.zip</code> file directly).
              </li>
              <li>
                Open <code>chrome://extensions</code> in Chrome and enable <strong>Developer mode</strong>.
              </li>
              <li>
                Click <strong>Load unpacked</strong> and select the extracted folder containing{' '}
                <code>manifest.json</code>.
              </li>
              <li>
                Open <strong>web.whatsapp.com</strong>, scan your QR once, and click <strong>OpenWA Bulk &amp; CTA</strong>{' '}
                at the bottom-right.
              </li>
            </ol>
          </div>

          <div className="ext-card">
            <h3>How All 4 Sending Tabs Work Safely</h3>
            <ul className="ext-compliance-list">
              <li>
                <strong>Tab 1 — 1-on-1 Broadcast:</strong> Conversational individual messages without broadcast boxes
                or footers, using Business ({BUSINESS_DAILY_LIMIT}/day) vs Personal (uncapped) limits.
              </li>
              <li>
                <strong>Tab 2 — Personal + CTA Buttons:</strong> Individual contacts using the same full CTA button card,
                media attachment, and footer model as Groups.
              </li>
              <li>
                <strong>Tab 3 — Groups &amp; Communities:</strong> Auto-recognizes open groups and lets you pick targets
                with Single (1) or Multiple (2–4) CTA button links.
              </li>
              <li>
                <strong>Tab 4 — Multi-Group Batch:</strong> Select all or multiple recognized Groups &amp; Communities
                and send the same CTA/media message across every selected group together with human-paced intervals
                (min {MIN_DELAY_SEC}s).
              </li>
            </ul>
          </div>
        </div>
      </div>
    </div>
  );
}
