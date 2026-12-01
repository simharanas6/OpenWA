import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import helmet from 'helmet';
import JSZip from 'jszip';
import QRCode from 'qrcode';
import { Server as SocketIOServer } from 'socket.io';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'));
const PORT = Number(process.env.PORT || process.env.API_PORT || 3000);
const HOST = '0.0.0.0';
const DIST_DIR = path.join(__dirname, 'dashboard', 'dist');
const ALLOW_DEV_API_KEY = process.env.ALLOW_DEV_API_KEY !== 'false';
const API_MASTER_KEY = (process.env.API_MASTER_KEY || '').trim();

const nowIso = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString();
const nowSec = (offsetSec = 0) => Math.floor(Date.now() / 1000) + offsetSec;
const uid = (prefix) => `${prefix}-${crypto.randomBytes(6).toString('hex')}`;

// =============================================================================
// In-Memory State (mocked persistence layer for AI Studio sandbox)
// =============================================================================

let currentEngine = process.env.ENGINE_TYPE || 'baileys';

const apiKeys = new Map();
const rawKeyLookup = new Map();

function seedApiKey({ id, name, rawKey, role, allowedSessions, allowedChats, allowedIps, isActive = true }) {
  const record = {
    id,
    name,
    keyPrefix: rawKey ? rawKey.slice(0, 12) : '(master key)',
    role,
    ...(allowedIps ? { allowedIps } : {}),
    ...(allowedSessions ? { allowedSessions } : {}),
    ...(allowedChats ? { allowedChats } : {}),
    isActive,
    usageCount: 1,
    lastUsedAt: nowIso(-60_000),
    createdAt: nowIso(-86_400_000 * 7),
  };
  apiKeys.set(id, record);
  if (rawKey) rawKeyLookup.set(rawKey, id);
  return record;
}

if (API_MASTER_KEY) {
  seedApiKey({
    id: 'key-master',
    name: 'Master Key',
    rawKey: API_MASTER_KEY,
    role: 'admin',
  });
  apiKeys.get('key-master').keyPrefix = '(master key)';
}

seedApiKey({
  id: 'key-admin-default',
  name: 'Default Admin Key',
  rawKey: 'owa_k1_dev_admin_000000000000',
  role: 'admin',
});
seedApiKey({
  id: 'key-operator-default',
  name: 'Automation Operator',
  rawKey: 'owa_k1_dev_operator_00000000',
  role: 'operator',
});
seedApiKey({
  id: 'key-viewer-default',
  name: 'Dashboard Viewer',
  rawKey: 'owa_k1_dev_viewer_0000000000',
  role: 'viewer',
});

const sessions = new Map([
  [
    'sess-primary',
    {
      id: 'sess-primary',
      name: 'Customer Support',
      status: 'ready',
      engineLoaded: true,
      phone: '15550192834',
      pushName: 'OpenWA Support',
      connectedAt: nowIso(-3_600_000 * 6),
      lastActive: nowIso(-120_000),
      createdAt: nowIso(-86_400_000 * 5),
      updatedAt: nowIso(-120_000),
      lastError: null,
      restriction: null,
      config: {
        autoRejectCalls: false,
        maxReconnectAttempts: null,
        reconnectBaseDelay: 3000,
        linkPreview: true,
      },
      proxy: {
        enabled: false,
        proxyType: null,
        proxyHost: null,
        hasCredentials: false,
      },
    },
  ],
  [
    'sess-alerts',
    {
      id: 'sess-alerts',
      name: 'Order Alerts',
      status: 'qr_ready',
      engineLoaded: true,
      phone: null,
      pushName: null,
      connectedAt: null,
      lastActive: nowIso(-300_000),
      createdAt: nowIso(-86_400_000 * 2),
      updatedAt: nowIso(-300_000),
      lastError: null,
      restriction: null,
      config: {
        autoRejectCalls: true,
        maxReconnectAttempts: 5,
        reconnectBaseDelay: 5000,
        linkPreview: false,
      },
      proxy: {
        enabled: false,
        proxyType: null,
        proxyHost: null,
        hasCredentials: false,
      },
    },
  ],
  [
    'sess-marketing',
    {
      id: 'sess-marketing',
      name: 'Broadcast Channel',
      status: 'disconnected',
      engineLoaded: false,
      phone: '15550147721',
      pushName: 'OpenWA Updates',
      connectedAt: nowIso(-86_400_000),
      lastActive: nowIso(-3_600_000 * 12),
      createdAt: nowIso(-86_400_000 * 10),
      updatedAt: nowIso(-3_600_000 * 12),
      lastError: null,
      restriction: null,
      config: {
        autoRejectCalls: false,
        maxReconnectAttempts: null,
        reconnectBaseDelay: 3000,
        linkPreview: null,
      },
      proxy: {
        enabled: false,
        proxyType: null,
        proxyHost: null,
        hasCredentials: false,
      },
    },
  ],
]);

const chatsBySession = new Map([
  [
    'sess-primary',
    [
      {
        id: '15551234567@c.us',
        name: 'Alice Johnson',
        phone: '15551234567',
        isGroup: false,
        kind: 'individual',
        unreadCount: 1,
        timestamp: nowSec(-180),
        lastMessage: 'Thanks! Can you confirm my order #4821?',
        lastMessageType: 'text',
        archived: false,
        pinned: true,
        muted: false,
      },
      {
        id: '15559876543@c.us',
        name: 'Bob Martinez',
        phone: '15559876543',
        isGroup: false,
        kind: 'individual',
        unreadCount: 0,
        timestamp: nowSec(-1800),
        lastMessage: 'Got the invoice, appreciate the quick turnaround.',
        lastMessageType: 'text',
        archived: false,
        pinned: false,
        muted: false,
      },
      {
        id: '120363042188912345@g.us',
        name: 'Product Launch Team',
        isGroup: true,
        kind: 'group',
        unreadCount: 2,
        timestamp: nowSec(-600),
        lastMessage: 'Webhook delivery latency looks great today.',
        lastMessageType: 'text',
        archived: false,
        pinned: false,
        muted: false,
      },
    ],
  ],
]);

const messagesBySessionChat = new Map([
  [
    'sess-primary::15551234567@c.us',
    [
      {
        id: 'msg-101',
        waMessageId: '3EB0A1B2C3D4E501',
        chatId: '15551234567@c.us',
        kind: 'individual',
        chatName: 'Alice Johnson',
        from: '15551234567@c.us',
        to: '15550192834@c.us',
        body: 'Hi team, I just placed an order on the portal.',
        type: 'text',
        direction: 'incoming',
        status: 'read',
        timestamp: nowSec(-900),
        createdAt: nowIso(-900_000),
      },
      {
        id: 'msg-102',
        waMessageId: '3EB0A1B2C3D4E502',
        chatId: '15551234567@c.us',
        kind: 'individual',
        chatName: 'OpenWA Support',
        from: '15550192834@c.us',
        to: '15551234567@c.us',
        body: 'Hello Alice! We received it and queued shipment for today.',
        type: 'text',
        direction: 'outgoing',
        status: 'read',
        timestamp: nowSec(-600),
        createdAt: nowIso(-600_000),
        metadata: { reactions: { '15551234567@c.us': '👍' } },
      },
      {
        id: 'msg-103',
        waMessageId: '3EB0A1B2C3D4E503',
        chatId: '15551234567@c.us',
        kind: 'individual',
        chatName: 'Alice Johnson',
        from: '15551234567@c.us',
        to: '15550192834@c.us',
        body: 'Thanks! Can you confirm my order #4821?',
        type: 'text',
        direction: 'incoming',
        status: 'delivered',
        timestamp: nowSec(-180),
        createdAt: nowIso(-180_000),
      },
    ],
  ],
  [
    'sess-primary::15559876543@c.us',
    [
      {
        id: 'msg-201',
        waMessageId: '3EB0A1B2C3D4E601',
        chatId: '15559876543@c.us',
        kind: 'individual',
        chatName: 'OpenWA Support',
        from: '15550192834@c.us',
        to: '15559876543@c.us',
        body: 'Here is your monthly summary.',
        type: 'text',
        direction: 'outgoing',
        status: 'read',
        timestamp: nowSec(-2400),
        createdAt: nowIso(-2_400_000),
      },
      {
        id: 'msg-202',
        waMessageId: '3EB0A1B2C3D4E602',
        chatId: '15559876543@c.us',
        kind: 'individual',
        chatName: 'Bob Martinez',
        from: '15559876543@c.us',
        to: '15550192834@c.us',
        body: 'Got the invoice, appreciate the quick turnaround.',
        type: 'text',
        direction: 'incoming',
        status: 'read',
        timestamp: nowSec(-1800),
        createdAt: nowIso(-1_800_000),
      },
    ],
  ],
  [
    'sess-primary::120363042188912345@g.us',
    [
      {
        id: 'msg-301',
        waMessageId: '3EB0A1B2C3D4E701',
        chatId: '120363042188912345@g.us',
        kind: 'group',
        chatName: 'Alice Johnson',
        author: '15551234567@c.us',
        from: '120363042188912345@g.us',
        to: '120363042188912345@g.us',
        body: 'Webhook delivery latency looks great today.',
        type: 'text',
        direction: 'incoming',
        status: 'read',
        timestamp: nowSec(-600),
        createdAt: nowIso(-600_000),
      },
    ],
  ],
]);

const contactsBySession = new Map([
  [
    'sess-primary',
    [
      {
        id: '15551234567@c.us',
        name: 'Alice Johnson',
        pushName: 'Alice',
        number: '15551234567',
        isMyContact: true,
        isBlocked: false,
      },
      {
        id: '15559876543@c.us',
        name: 'Bob Martinez',
        pushName: 'Bob',
        number: '15559876543',
        isMyContact: true,
        isBlocked: false,
      },
      {
        id: '15553334444@c.us',
        name: 'Clara Chen',
        pushName: 'Clara',
        number: '15553334444',
        isMyContact: true,
        isBlocked: false,
      },
    ],
  ],
]);

const blockedBySession = new Map();

const groupsBySession = new Map([
  [
    'sess-primary',
    new Map([
      [
        '120363042188912345@g.us',
        {
          id: '120363042188912345@g.us',
          name: 'Product Launch Team',
          description: 'Release coordination and gateway monitoring.',
          owner: '15550192834@c.us',
          createdAt: nowSec(-86_400 * 14),
          locked: false,
          announce: false,
          participants: [
            { id: '15550192834@c.us', number: '15550192834', name: 'OpenWA Support', isAdmin: true, isSuperAdmin: true },
            { id: '15551234567@c.us', number: '15551234567', name: 'Alice Johnson', isAdmin: true, isSuperAdmin: false },
            { id: '15559876543@c.us', number: '15559876543', name: 'Bob Martinez', isAdmin: false, isSuperAdmin: false },
          ],
        },
      ],
    ]),
  ],
]);

const channelsBySession = new Map([
  [
    'sess-primary',
    [
      {
        id: '120363999000111222@newsletter',
        name: 'OpenWA Release Notes',
        description: 'Official announcements and changelog updates.',
        subscriberCount: 1420,
        verified: true,
      },
    ],
  ],
]);

const webhooks = new Map([
  [
    'wh-default',
    {
      id: 'wh-default',
      sessionId: 'sess-primary',
      url: 'https://example.com/webhooks/openwa',
      events: ['message.received', 'message.ack', 'session.status'],
      filters: null,
      active: true,
      retryCount: 3,
      lastTriggeredAt: nowIso(-900_000),
      createdAt: nowIso(-86_400_000 * 3),
      updatedAt: nowIso(-900_000),
    },
  ],
]);

const templates = new Map([
  [
    'tpl-order',
    {
      id: 'tpl-order',
      sessionId: 'sess-primary',
      name: 'order_confirmation',
      header: 'Order Confirmed',
      body: 'Hi {{name}}, your order #{{order_id}} is confirmed and being prepared.',
      footer: 'Reply HELP for support',
      createdAt: nowIso(-86_400_000 * 4),
      updatedAt: nowIso(-86_400_000 * 2),
    },
  ],
  [
    'tpl-reminder',
    {
      id: 'tpl-reminder',
      sessionId: 'sess-primary',
      name: 'appointment_reminder',
      header: null,
      body: 'Hello {{name}}, friendly reminder about your appointment on {{date}} at {{time}}.',
      footer: null,
      createdAt: nowIso(-86_400_000 * 3),
      updatedAt: nowIso(-86_400_000),
    },
  ],
]);

const batches = new Map();

const plugins = new Map([
  [
    'baileys-engine',
    {
      id: 'baileys-engine',
      name: 'Baileys WebSocket Engine',
      version: '7.0.0-rc14',
      type: 'engine',
      description: 'Lightweight multi-device WhatsApp WebSocket adapter.',
      author: 'OpenWA Core',
      status: 'enabled',
      config: { markOnlineOnConnect: false, syncFullHistory: true },
      builtIn: true,
      provides: ['messaging', 'groups', 'channels', 'status'],
      ingressCapable: false,
      sessionScoped: false,
      activeSessions: ['*'],
      loadedAt: nowIso(-86_400_000),
      enabledAt: nowIso(-86_400_000),
      configSchema: {
        type: 'object',
        properties: {
          markOnlineOnConnect: { type: 'boolean', title: 'Mark Online on Connect', default: false },
          syncFullHistory: { type: 'boolean', title: 'Sync Full History', default: true },
        },
      },
    },
  ],
  [
    'local-storage',
    {
      id: 'local-storage',
      name: 'Local Media Storage',
      version: '1.0.0',
      type: 'storage',
      description: 'Stores archived media attachments on local storage.',
      author: 'OpenWA Core',
      status: 'enabled',
      config: { basePath: './data/media', retentionDays: 30 },
      builtIn: true,
      provides: ['media-archive'],
      ingressCapable: false,
      sessionScoped: false,
      activeSessions: ['*'],
      loadedAt: nowIso(-86_400_000),
      enabledAt: nowIso(-86_400_000),
      configSchema: {
        type: 'object',
        properties: {
          basePath: { type: 'string', title: 'Storage Path', default: './data/media' },
          retentionDays: { type: 'number', title: 'Retention (days)', default: 30, min: 1, max: 365 },
        },
      },
    },
  ],
  [
    'n8n-bridge',
    {
      id: 'n8n-bridge',
      name: 'n8n Integration Bridge',
      version: '0.9.0',
      type: 'extension',
      description: 'Provisionable ingress endpoints for external automation workflows.',
      author: 'OpenWA Community',
      status: 'enabled',
      config: { forwardReadReceipts: false },
      builtIn: true,
      provides: ['ingress', 'automation'],
      ingressCapable: true,
      sessionScoped: true,
      activeSessions: ['*'],
      sessionConfig: {},
      loadedAt: nowIso(-86_400_000),
      enabledAt: nowIso(-86_400_000),
      configSchema: {
        type: 'object',
        properties: {
          forwardReadReceipts: { type: 'boolean', title: 'Forward Read Receipts', default: false },
        },
      },
    },
  ],
]);

const pluginCatalog = [
  {
    id: 'baileys-engine',
    name: 'Baileys WebSocket Engine',
    version: '7.0.0-rc14',
    type: 'engine',
    description: 'Lightweight multi-device WhatsApp WebSocket adapter.',
    author: 'OpenWA Core',
    license: 'MIT',
    installed: true,
    installedVersion: '7.0.0-rc14',
    updateAvailable: false,
  },
  {
    id: 'n8n-bridge',
    name: 'n8n Integration Bridge',
    version: '0.9.0',
    type: 'extension',
    description: 'Provisionable ingress endpoints for external automation workflows.',
    author: 'OpenWA Community',
    license: 'MIT',
    installed: true,
    installedVersion: '0.9.0',
    updateAvailable: false,
  },
  {
    id: 'chatwoot-sync',
    name: 'Chatwoot Inbox Sync',
    version: '1.2.0',
    type: 'extension',
    description: 'Two-way conversation sync with Chatwoot customer support inboxes.',
    author: 'OpenWA Community',
    license: 'MIT',
    installed: false,
    installedVersion: null,
    updateAvailable: false,
  },
];

const pluginInstances = new Map([
  [
    'n8n-bridge',
    new Map([
      [
        'default-flow',
        {
          id: 'inst-1',
          pluginId: 'n8n-bridge',
          instanceId: 'default-flow',
          sessionScope: 'sess-primary',
          secret: '***',
          verifyToken: 'openwa-verify-token',
          config: {},
          enabled: true,
          createdAt: nowIso(-86_400_000),
          updatedAt: nowIso(-86_400_000),
          ingressUrls: [{ route: 'webhook', url: '/api/integration/ingress/n8n-bridge/default-flow' }],
        },
      ],
    ]),
  ],
]);

let savedInfraConfig = {
  database: {
    type: 'sqlite',
    builtIn: true,
    builtInSet: true,
    host: 'localhost',
    port: '5432',
    username: 'openwa',
    database: 'data/openwa.sqlite',
    schema: 'public',
    poolSize: 10,
    sslEnabled: false,
    sslRejectUnauthorized: true,
    passwordSet: false,
  },
  redis: {
    enabled: false,
    builtIn: false,
    builtInSet: true,
    host: 'localhost',
    port: '6379',
    passwordSet: false,
  },
  queue: { enabled: false },
  storage: {
    type: 'local',
    builtIn: true,
    builtInSet: true,
    localPath: './data/media',
    s3Bucket: '',
    s3Region: 'us-east-1',
    s3Endpoint: '',
    s3CredentialsSet: false,
  },
  engine: {
    type: currentEngine,
    headless: true,
    sessionDataPath: './data/sessions',
    browserArgs: '--no-sandbox',
  },
};

const auditLogs = [
  {
    id: 'log-1',
    action: 'system.startup',
    severity: 'info',
    apiKeyId: null,
    apiKeyName: null,
    sessionId: null,
    sessionName: null,
    ipAddress: '127.0.0.1',
    userAgent: 'OpenWA/0.31.0',
    method: null,
    path: null,
    statusCode: 200,
    errorMessage: null,
    metadata: { mode: 'sandbox', engine: currentEngine },
    createdAt: nowIso(-3_600_000),
  },
  {
    id: 'log-2',
    action: 'session.ready',
    severity: 'info',
    apiKeyId: 'key-admin-default',
    apiKeyName: 'Default Admin Key',
    sessionId: 'sess-primary',
    sessionName: 'Customer Support',
    ipAddress: '127.0.0.1',
    userAgent: 'Mozilla/5.0',
    method: 'POST',
    path: '/api/sessions/sess-primary/start',
    statusCode: 200,
    errorMessage: null,
    metadata: { phone: '15550192834' },
    createdAt: nowIso(-1_800_000),
  },
];

function recordAudit(entry) {
  auditLogs.unshift({
    id: uid('log'),
    action: entry.action,
    severity: entry.severity || 'info',
    apiKeyId: entry.apiKeyId ?? null,
    apiKeyName: entry.apiKeyName ?? null,
    sessionId: entry.sessionId ?? null,
    sessionName: entry.sessionName ?? null,
    ipAddress: entry.ipAddress ?? '127.0.0.1',
    userAgent: entry.userAgent ?? null,
    method: entry.method ?? null,
    path: entry.path ?? null,
    statusCode: entry.statusCode ?? 200,
    errorMessage: entry.errorMessage ?? null,
    metadata: entry.metadata ?? null,
    createdAt: nowIso(),
  });
  if (auditLogs.length > 500) auditLogs.length = 500;
}

// =============================================================================
// Express + Socket.IO Setup
// =============================================================================

const app = express();
const server = http.createServer(app);
const io = new SocketIOServer(server, {
  cors: { origin: true, credentials: true },
});

app.use(
  helmet({
    contentSecurityPolicy: false,
    xFrameOptions: false,
    crossOriginEmbedderPolicy: false,
  }),
);
app.use(express.json({ limit: '15mb' }));

const eventsNs = io.of('/events');

function emitSessionEvent(event, sessionId, data) {
  const frame = {
    type: 'event',
    timestamp: nowIso(),
    payload: { event, sessionId, data },
  };
  eventsNs.to(`session:${sessionId}`).to('session:*').emit('message', frame);
}

eventsNs.on('connection', (socket) => {
  socket.on('message', (frame) => {
    if (!frame || typeof frame !== 'object') return;
    if (frame.type === 'subscribe' && typeof frame.sessionId === 'string') {
      socket.join(`session:${frame.sessionId}`);
      socket.emit('message', {
        type: 'subscribed',
        sessionId: frame.sessionId,
        events: Array.isArray(frame.events) ? frame.events : ['*'],
        ...(frame.requestId !== undefined ? { requestId: frame.requestId } : {}),
      });
    } else if (frame.type === 'unsubscribe' && typeof frame.sessionId === 'string') {
      socket.leave(`session:${frame.sessionId}`);
      socket.emit('message', {
        type: 'unsubscribed',
        sessionId: frame.sessionId,
        ...(frame.requestId !== undefined ? { requestId: frame.requestId } : {}),
      });
    } else if (frame.type === 'ping') {
      socket.emit('message', { type: 'pong' });
    }
  });
});

// =============================================================================
// Auth Helpers
// =============================================================================

function resolveAuth(rawKey) {
  const key = (rawKey || '').trim();
  if (!key) return null;

  const matchedId = rawKeyLookup.get(key);
  if (matchedId) {
    const record = apiKeys.get(matchedId);
    if (!record || !record.isActive) return null;
    if (record.expiresAt && new Date(record.expiresAt).getTime() <= Date.now()) return null;
    record.usageCount += 1;
    record.lastUsedAt = nowIso();
    return {
      keyId: record.id,
      keyName: record.name,
      role: record.role,
      allowedSessions: record.allowedSessions ?? null,
      allowedChats: record.allowedChats ?? null,
      scoped: Boolean(record.allowedSessions?.length || record.allowedChats?.length),
    };
  }

  if (ALLOW_DEV_API_KEY && key !== 'invalid') {
    return {
      keyId: 'key-sandbox',
      keyName: 'Sandbox Key',
      role: 'admin',
      allowedSessions: null,
      allowedChats: null,
      scoped: false,
    };
  }

  return null;
}

function requireAuth(req, res, next) {
  const rawKey = req.header('X-API-Key') || '';
  const actor = resolveAuth(rawKey);
  if (!actor) {
    return res.status(401).json({ message: 'Invalid API key' });
  }
  req.actor = actor;
  next();
}

function requireRole(minRole) {
  const rank = { viewer: 1, operator: 2, admin: 3 };
  return (req, res, next) => {
    if (!req.actor || rank[req.actor.role] < rank[minRole]) {
      return res.status(403).json({ message: 'Insufficient permissions' });
    }
    next();
  };
}

function publicSession(s) {
  return {
    id: s.id,
    name: s.name,
    status: s.status,
    engineLoaded: s.engineLoaded,
    phone: s.phone,
    pushName: s.pushName,
    connectedAt: s.connectedAt,
    lastActive: s.lastActive,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    lastError: s.lastError,
    restriction: s.restriction,
  };
}

function canAccessSession(actor, sessionId) {
  if (!actor?.allowedSessions?.length) return true;
  return actor.allowedSessions.includes('*') || actor.allowedSessions.includes(sessionId);
}

// =============================================================================
// Public Health & Auth Validation Routes
// =============================================================================

app.get('/api/health', (_req, res) => {
  res.json({
    status: 'ok',
    timestamp: nowIso(),
    version: pkg.version,
    details: {
      database: { status: 'up' },
      redis: { status: 'mock' },
      queue: { status: 'mock' },
    },
  });
});

app.get('/api/health/ready', (_req, res) => {
  res.json({
    status: 'ok',
    details: {
      database: { status: 'up' },
      memory: { status: 'up' },
    },
  });
});

app.post('/api/auth/validate', (req, res) => {
  const rawKey = req.header('X-API-Key') || '';
  const actor = resolveAuth(rawKey);
  if (!actor) {
    return res.status(401).json({ valid: false, message: 'Invalid API key' });
  }
  res.json({
    valid: true,
    role: actor.role,
    engineType: currentEngine,
    scoped: actor.scoped,
  });
});

// Public Chrome Extension archive download (no API key required)
async function buildZipFromDirectory(dirPath) {
  const zip = new JSZip();
  function walk(curr, prefix = '') {
    const items = fs.readdirSync(curr, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const item of items) {
      const full = path.join(curr, item.name);
      const rel = prefix ? `${prefix}/${item.name}` : item.name;
      const stat = fs.statSync(full);
      if (item.isDirectory()) {
        walk(full, rel);
      } else {
        zip.file(rel, fs.readFileSync(full), { date: stat.mtime });
      }
    }
  }
  walk(dirPath);

  return zip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
    platform: 'DOS',
  });
}

app.get('/api/extension/download', async (_req, res) => {
  const extDir = path.join(__dirname, 'chrome-extension');
  if (!fs.existsSync(extDir)) {
    return res.status(404).json({ message: 'Chrome extension files not found' });
  }
  const zipBuffer = await buildZipFromDirectory(extDir);
  res.removeHeader('X-Download-Options');
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Length', String(zipBuffer.length));
  res.setHeader('Content-Disposition', 'attachment; filename="openwa-chrome-extension.zip"');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  res.send(zipBuffer);
});

app.get('/api/extension/files', (_req, res) => {
  const extDir = path.join(__dirname, 'chrome-extension');
  if (!fs.existsSync(extDir)) {
    return res.status(404).json({ message: 'Chrome extension files not found' });
  }
  const files = [];
  function walk(curr, prefix = '') {
    const items = fs.readdirSync(curr, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const item of items) {
      const full = path.join(curr, item.name);
      const rel = prefix ? `${prefix}/${item.name}` : item.name;
      if (item.isDirectory()) {
        walk(full, rel);
      } else {
        const isBinary = /\.(png|jpg|jpeg|webp|ico)$/i.test(item.name);
        const buf = fs.readFileSync(full);
        files.push({
          path: rel,
          encoding: isBinary ? 'base64' : 'utf8',
          content: isBinary ? buf.toString('base64') : buf.toString('utf8'),
          size: buf.length,
        });
      }
    }
  }
  walk(extDir);
  res.json({ files });
});

// Protect all other /api routes
app.use('/api', requireAuth);

// =============================================================================
// API Keys & Audit Logs
// =============================================================================

app.get('/api/auth/api-keys', requireRole('admin'), (_req, res) => {
  res.json([...apiKeys.values()]);
});

app.post('/api/auth/api-keys', requireRole('admin'), (req, res) => {
  const { name, role = 'operator', allowedIps, allowedSessions, allowedChats, expiresAt } = req.body || {};
  if (!name || typeof name !== 'string') {
    return res.status(400).json({ message: 'Key name is required' });
  }
  const rawKey = `owa_k1_${crypto.randomBytes(24).toString('hex')}`;
  const id = uid('key');
  const record = {
    id,
    name: name.trim(),
    keyPrefix: rawKey.slice(0, 12),
    role: ['admin', 'operator', 'viewer'].includes(role) ? role : 'operator',
    ...(Array.isArray(allowedIps) && allowedIps.length ? { allowedIps } : {}),
    ...(Array.isArray(allowedSessions) && allowedSessions.length ? { allowedSessions } : {}),
    ...(Array.isArray(allowedChats) && allowedChats.length ? { allowedChats } : {}),
    ...(expiresAt ? { expiresAt } : {}),
    isActive: true,
    usageCount: 0,
    createdAt: nowIso(),
  };
  apiKeys.set(id, record);
  rawKeyLookup.set(rawKey, id);
  recordAudit({
    action: 'api_key.created',
    apiKeyId: req.actor.keyId,
    apiKeyName: req.actor.keyName,
    method: 'POST',
    path: req.originalUrl,
    metadata: { createdKeyId: id, role: record.role },
  });
  res.status(201).json({ ...record, apiKey: rawKey });
});

app.put('/api/auth/api-keys/:id', requireRole('admin'), (req, res) => {
  const record = apiKeys.get(req.params.id);
  if (!record) return res.status(404).json({ message: 'API key not found' });
  const { name, role, allowedIps, allowedSessions, allowedChats, expiresAt } = req.body || {};
  if (typeof name === 'string' && name.trim()) record.name = name.trim();
  if (typeof role === 'string' && ['admin', 'operator', 'viewer'].includes(role)) record.role = role;
  if (Array.isArray(allowedIps)) {
    if (allowedIps.length) record.allowedIps = allowedIps;
    else delete record.allowedIps;
  }
  if (Array.isArray(allowedSessions)) {
    if (allowedSessions.length) record.allowedSessions = allowedSessions;
    else delete record.allowedSessions;
  }
  if (Array.isArray(allowedChats)) {
    if (allowedChats.length) record.allowedChats = allowedChats;
    else delete record.allowedChats;
  }
  if (expiresAt === null) delete record.expiresAt;
  else if (typeof expiresAt === 'string') record.expiresAt = expiresAt;
  res.json(record);
});

app.post('/api/auth/api-keys/:id/revoke', requireRole('admin'), (req, res) => {
  const record = apiKeys.get(req.params.id);
  if (!record) return res.status(404).json({ message: 'API key not found' });
  record.isActive = false;
  recordAudit({
    action: 'api_key.revoked',
    severity: 'warn',
    apiKeyId: req.actor.keyId,
    apiKeyName: req.actor.keyName,
    method: 'POST',
    path: req.originalUrl,
    metadata: { revokedKeyId: record.id },
  });
  res.json(record);
});

app.delete('/api/auth/api-keys/:id', requireRole('admin'), (req, res) => {
  if (!apiKeys.has(req.params.id)) return res.status(404).json({ message: 'API key not found' });
  apiKeys.delete(req.params.id);
  res.status(204).end();
});

app.get('/api/audit', requireRole('admin'), (req, res) => {
  const severity = req.query.severity;
  const action = req.query.action;
  const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 200);
  const offset = Math.max(Number(req.query.offset) || 0, 0);
  const filtered = auditLogs.filter((entry) => {
    if (severity && entry.severity !== severity) return false;
    if (action && entry.action !== action) return false;
    return true;
  });
  res.json({
    data: filtered.slice(offset, offset + limit),
    total: filtered.length,
  });
});

// =============================================================================
// Stats Routes
// =============================================================================

app.get('/api/stats/overview', requireRole('admin'), (_req, res) => {
  const list = [...sessions.values()];
  const byStatus = {};
  for (const s of list) byStatus[s.status] = (byStatus[s.status] || 0) + 1;

  let sent = 0;
  let received = 0;
  for (const msgs of messagesBySessionChat.values()) {
    for (const m of msgs) {
      if (m.direction === 'outgoing') sent += 1;
      else received += 1;
    }
  }

  res.json({
    sessions: {
      active: list.filter((s) => s.engineLoaded).length,
      total: list.length,
      byStatus,
    },
    messages: {
      sent: sent + 142,
      received: received + 218,
      failed: 2,
      today: { sent: sent + 24, received: received + 31 },
    },
  });
});

app.get('/api/stats/messages', requireRole('admin'), (req, res) => {
  const period = req.query.period === '7d' || req.query.period === '30d' ? req.query.period : '24h';
  const pointsCount = period === '24h' ? 12 : period === '7d' ? 7 : 15;
  const stepMs = period === '24h' ? 2 * 3_600_000 : period === '7d' ? 86_400_000 : 2 * 86_400_000;

  const timeSeries = Array.from({ length: pointsCount }, (_, idx) => {
    const offset = -(pointsCount - 1 - idx) * stepMs;
    return {
      timestamp: nowIso(offset),
      sent: 8 + ((idx * 5) % 14),
      received: 12 + ((idx * 7) % 19),
    };
  });

  const byType = { text: 0, image: 0, document: 0, voice: 0, poll: 0 };
  for (const msgs of messagesBySessionChat.values()) {
    for (const m of msgs) {
      byType[m.type] = (byType[m.type] || 0) + 1;
    }
  }
  byType.text += 290;
  byType.image += 42;
  byType.document += 18;
  byType.voice += 9;
  byType.poll += 3;

  const bySession = [...sessions.values()].map((s) => ({
    sessionId: s.id,
    name: s.name,
    sent: s.id === 'sess-primary' ? 142 : 12,
    received: s.id === 'sess-primary' ? 218 : 8,
  }));

  const topChats = (chatsBySession.get('sess-primary') || []).map((c) => ({
    chatId: c.id,
    chatName: c.name,
    messageCount: (messagesBySessionChat.get(`sess-primary::${c.id}`) || []).length + 14,
  }));

  res.json({ timeSeries, byType, bySession, topChats });
});

// =============================================================================
// Sessions Routes
// =============================================================================

app.get('/api/sessions/stats/overview', (req, res) => {
  const list = [...sessions.values()].filter((s) => canAccessSession(req.actor, s.id));
  const byStatus = {};
  for (const s of list) byStatus[s.status] = (byStatus[s.status] || 0) + 1;
  res.json({
    total: list.length,
    active: list.filter((s) => s.engineLoaded).length,
    ready: list.filter((s) => s.status === 'ready').length,
    disconnected: list.filter((s) => s.status === 'disconnected').length,
    byStatus,
    memoryUsage: process.memoryUsage(),
  });
});

app.get('/api/sessions', (req, res) => {
  const list = [...sessions.values()].filter((s) => canAccessSession(req.actor, s.id)).map(publicSession);
  res.json(list);
});

app.post('/api/sessions', requireRole('operator'), (req, res) => {
  const { name, proxyUrl } = req.body || {};
  if (!name || typeof name !== 'string' || !name.trim()) {
    return res.status(400).json({ message: 'Session name is required' });
  }
  const id = uid('sess');
  const session = {
    id,
    name: name.trim(),
    status: 'created',
    engineLoaded: false,
    phone: null,
    pushName: null,
    connectedAt: null,
    lastActive: null,
    createdAt: nowIso(),
    updatedAt: nowIso(),
    lastError: null,
    restriction: null,
    config: {
      autoRejectCalls: false,
      maxReconnectAttempts: null,
      reconnectBaseDelay: 3000,
      linkPreview: null,
    },
    proxy: {
      enabled: Boolean(proxyUrl),
      proxyType: proxyUrl?.startsWith('socks5') ? 'socks5' : proxyUrl ? 'http' : null,
      proxyHost: proxyUrl ? String(proxyUrl) : null,
      hasCredentials: Boolean(proxyUrl && String(proxyUrl).includes('@')),
    },
  };
  sessions.set(id, session);
  chatsBySession.set(id, []);
  contactsBySession.set(id, []);
  recordAudit({
    action: 'session.created',
    apiKeyId: req.actor.keyId,
    apiKeyName: req.actor.keyName,
    sessionId: id,
    sessionName: session.name,
    method: 'POST',
    path: req.originalUrl,
  });
  res.status(201).json(publicSession(session));
});

app.get('/api/sessions/:id', (req, res) => {
  const s = sessions.get(req.params.id);
  if (!s) return res.status(404).json({ message: 'Session not found' });
  if (!canAccessSession(req.actor, s.id)) return res.status(403).json({ message: 'Forbidden session' });
  res.json(publicSession(s));
});

app.delete('/api/sessions/:id', requireRole('operator'), (req, res) => {
  const s = sessions.get(req.params.id);
  if (!s) return res.status(404).json({ message: 'Session not found' });
  sessions.delete(s.id);
  recordAudit({
    action: 'session.deleted',
    severity: 'warn',
    apiKeyId: req.actor.keyId,
    apiKeyName: req.actor.keyName,
    sessionId: s.id,
    sessionName: s.name,
    method: 'DELETE',
    path: req.originalUrl,
  });
  res.status(204).end();
});

app.get('/api/sessions/:id/config', (req, res) => {
  const s = sessions.get(req.params.id);
  if (!s) return res.status(404).json({ message: 'Session not found' });
  res.json(s.config);
});

app.patch('/api/sessions/:id/config', requireRole('operator'), (req, res) => {
  const s = sessions.get(req.params.id);
  if (!s) return res.status(404).json({ message: 'Session not found' });
  const patch = req.body || {};
  for (const key of ['autoRejectCalls', 'maxReconnectAttempts', 'reconnectBaseDelay', 'linkPreview']) {
    if (Object.hasOwn(patch, key)) {
      if (patch[key] === null && key === 'autoRejectCalls') s.config.autoRejectCalls = false;
      else if (patch[key] === null && key === 'reconnectBaseDelay') s.config.reconnectBaseDelay = 3000;
      else s.config[key] = patch[key];
    }
  }
  s.updatedAt = nowIso();
  res.json(s.config);
});

app.get('/api/sessions/:id/proxy', requireRole('admin'), (req, res) => {
  const s = sessions.get(req.params.id);
  if (!s) return res.status(404).json({ message: 'Session not found' });
  res.json(s.proxy);
});

app.patch('/api/sessions/:id/proxy', requireRole('admin'), (req, res) => {
  const s = sessions.get(req.params.id);
  if (!s) return res.status(404).json({ message: 'Session not found' });
  const { proxyUrl } = req.body || {};
  if (!proxyUrl) {
    s.proxy = { enabled: false, proxyType: null, proxyHost: null, hasCredentials: false };
  } else {
    s.proxy = {
      enabled: true,
      proxyType: String(proxyUrl).startsWith('socks5') ? 'socks5' : 'http',
      proxyHost: String(proxyUrl),
      hasCredentials: String(proxyUrl).includes('@'),
    };
  }
  res.json(s.proxy);
});

app.post('/api/sessions/:id/start', requireRole('operator'), async (req, res) => {
  const s = sessions.get(req.params.id);
  if (!s) return res.status(404).json({ message: 'Session not found' });
  s.engineLoaded = true;
  s.status = s.phone ? 'ready' : 'qr_ready';
  s.updatedAt = nowIso();
  if (s.status === 'ready') {
    s.connectedAt = s.connectedAt || nowIso();
    s.lastActive = nowIso();
  }
  emitSessionEvent('session.status', s.id, { status: s.status });
  if (s.status === 'qr_ready') {
    const qrCode = await QRCode.toDataURL(`openwa://pair/${s.id}/${Date.now()}`);
    emitSessionEvent('session.qr', s.id, { qrCode });
  }
  res.json(publicSession(s));
});

app.post('/api/sessions/:id/stop', requireRole('operator'), (req, res) => {
  const s = sessions.get(req.params.id);
  if (!s) return res.status(404).json({ message: 'Session not found' });
  s.engineLoaded = false;
  s.status = 'disconnected';
  s.updatedAt = nowIso();
  emitSessionEvent('session.status', s.id, { status: s.status });
  res.json(publicSession(s));
});

app.post('/api/sessions/:id/force-kill', requireRole('operator'), (req, res) => {
  const s = sessions.get(req.params.id);
  if (!s) return res.status(404).json({ message: 'Session not found' });
  s.engineLoaded = false;
  s.status = 'disconnected';
  s.updatedAt = nowIso();
  emitSessionEvent('session.status', s.id, { status: s.status });
  res.json(publicSession(s));
});

app.post('/api/sessions/:id/logout', requireRole('operator'), (req, res) => {
  const s = sessions.get(req.params.id);
  if (!s) return res.status(404).json({ message: 'Session not found' });
  s.engineLoaded = false;
  s.status = 'disconnected';
  s.phone = null;
  s.pushName = null;
  s.connectedAt = null;
  s.updatedAt = nowIso();
  emitSessionEvent('session.status', s.id, { status: s.status });
  res.json(publicSession(s));
});

app.get('/api/sessions/:id/qr', async (req, res) => {
  const s = sessions.get(req.params.id);
  if (!s) return res.status(404).json({ message: 'Session not found' });
  const qrCode = await QRCode.toDataURL(`openwa://pair/${s.id}/${Math.floor(Date.now() / 20_000)}`);
  res.json({ qrCode, status: s.status });
});

app.post('/api/sessions/:id/pairing-code', requireRole('operator'), (req, res) => {
  const s = sessions.get(req.params.id);
  if (!s) return res.status(404).json({ message: 'Session not found' });
  const code = `${crypto.randomBytes(2).toString('hex').toUpperCase()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
  res.json({ pairingCode: code, status: s.status });
});

// =============================================================================
// Chats, Messages, Contacts, Groups, Channels, Status
// =============================================================================

app.get('/api/sessions/:id/chats', (req, res) => {
  const chats = chatsBySession.get(req.params.id) || [];
  const limit = Math.min(Number(req.query.limit) || 1000, 1000);
  const offset = Math.max(Number(req.query.offset) || 0, 0);
  res.json(chats.slice(offset, offset + limit));
});

app.post('/api/sessions/:id/chats/read', requireRole('operator'), (req, res) => {
  const chats = chatsBySession.get(req.params.id) || [];
  const chat = chats.find((c) => c.id === req.body?.chatId);
  if (chat) chat.unreadCount = 0;
  res.json({ success: true });
});

app.post('/api/sessions/:id/chats/unread', requireRole('operator'), (req, res) => {
  const chats = chatsBySession.get(req.params.id) || [];
  const chat = chats.find((c) => c.id === req.body?.chatId);
  if (chat) chat.unreadCount = Math.max(1, chat.unreadCount || 0);
  res.json({ success: true });
});

app.post('/api/sessions/:id/chats/archive', requireRole('operator'), (req, res) => {
  const chats = chatsBySession.get(req.params.id) || [];
  const chat = chats.find((c) => c.id === req.body?.chatId);
  if (chat) chat.archived = Boolean(req.body?.archive);
  res.json({ success: true });
});

app.post('/api/sessions/:id/chats/pin', requireRole('operator'), (req, res) => {
  const chats = chatsBySession.get(req.params.id) || [];
  const chat = chats.find((c) => c.id === req.body?.chatId);
  if (chat) chat.pinned = Boolean(req.body?.pin);
  res.json({ success: true });
});

app.post('/api/sessions/:id/chats/mute', requireRole('operator'), (req, res) => {
  const chats = chatsBySession.get(req.params.id) || [];
  const chat = chats.find((c) => c.id === req.body?.chatId);
  if (chat) {
    chat.muted = req.body?.muteUntil !== null && req.body?.muteUntil !== undefined;
    chat.muteExpiration = req.body?.muteUntil ?? undefined;
  }
  res.json({ success: true });
});

app.post('/api/sessions/:id/chats/delete', requireRole('operator'), (req, res) => {
  const chats = chatsBySession.get(req.params.id) || [];
  const idx = chats.findIndex((c) => c.id === req.body?.chatId);
  if (idx >= 0) chats.splice(idx, 1);
  messagesBySessionChat.delete(`${req.params.id}::${req.body?.chatId}`);
  res.json({ success: true });
});

app.delete('/api/sessions/:id/chats/:chatId/messages', requireRole('operator'), (req, res) => {
  messagesBySessionChat.set(`${req.params.id}::${req.params.chatId}`, []);
  const chats = chatsBySession.get(req.params.id) || [];
  const chat = chats.find((c) => c.id === req.params.chatId);
  if (chat) chat.lastMessage = '';
  res.json({ success: true });
});

app.get('/api/sessions/:id/messages', (req, res) => {
  const chatId = String(req.query.chatId || '');
  const limit = Math.min(Number(req.query.limit) || 100, 500);
  const offset = Math.max(Number(req.query.offset) || 0, 0);
  const list = messagesBySessionChat.get(`${req.params.id}::${chatId}`) || [];
  res.json({ messages: list.slice(offset, offset + limit), total: list.length });
});

app.get('/api/sessions/:id/messages/:chatId/history', (_req, res) => {
  res.json([]);
});

app.get('/api/sessions/:id/messages/:chatId/:messageId/media', (_req, res) => {
  res.status(404).json({ message: 'Media not archived in sandbox mode' });
});

function appendOutgoingMessage(sessionId, chatId, type, body, extraMetadata) {
  const session = sessions.get(sessionId);
  const key = `${sessionId}::${chatId}`;
  const list = messagesBySessionChat.get(key) || [];
  const ts = nowSec();
  const msgId = uid('msg');
  const waId = `3EB0${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
  const msg = {
    id: msgId,
    waMessageId: waId,
    chatId,
    kind: chatId.endsWith('@g.us') ? 'group' : 'individual',
    chatName: session?.pushName || session?.name || 'OpenWA',
    from: `${session?.phone || '15550192834'}@c.us`,
    to: chatId,
    body,
    type,
    direction: 'outgoing',
    status: 'sent',
    timestamp: ts,
    createdAt: nowIso(),
    ...(extraMetadata ? { metadata: extraMetadata } : {}),
  };
  list.push(msg);
  messagesBySessionChat.set(key, list);

  const chats = chatsBySession.get(sessionId) || [];
  let chat = chats.find((c) => c.id === chatId);
  if (!chat) {
    chat = {
      id: chatId,
      name: chatId.split('@')[0],
      phone: chatId.endsWith('@c.us') ? chatId.split('@')[0] : undefined,
      isGroup: chatId.endsWith('@g.us'),
      kind: chatId.endsWith('@g.us') ? 'group' : 'individual',
      unreadCount: 0,
      timestamp: ts,
      lastMessage: body,
      lastMessageType: type,
      archived: false,
      pinned: false,
      muted: false,
    };
    chats.unshift(chat);
    chatsBySession.set(sessionId, chats);
  } else {
    chat.timestamp = ts;
    chat.lastMessage = body;
    chat.lastMessageType = type;
  }

  emitSessionEvent('message.sent', sessionId, msg);
  setTimeout(() => {
    msg.status = 'delivered';
    emitSessionEvent('message.ack', sessionId, { id: msgId, messageId: waId, status: 'delivered' });
  }, 350);

  return { messageId: waId, timestamp: ts };
}

app.post('/api/sessions/:id/messages/send-text', requireRole('operator'), (req, res) => {
  const { chatId, text } = req.body || {};
  if (!chatId || !text) return res.status(400).json({ message: 'chatId and text are required' });
  res.json(appendOutgoingMessage(req.params.id, chatId, 'text', String(text)));
});

for (const mediaType of ['image', 'video', 'audio', 'document', 'sticker']) {
  app.post(`/api/sessions/:id/messages/send-${mediaType}`, requireRole('operator'), (req, res) => {
    const { chatId, caption, filename, mimetype } = req.body || {};
    if (!chatId) return res.status(400).json({ message: 'chatId is required' });
    const body = caption || filename || `[${mediaType}]`;
    res.json(
      appendOutgoingMessage(req.params.id, chatId, mediaType, body, {
        media: { mimetype: mimetype || 'application/octet-stream', filename },
      }),
    );
  });
}

app.post('/api/sessions/:id/messages/send-location', requireRole('operator'), (req, res) => {
  const { chatId, latitude, longitude, description } = req.body || {};
  if (!chatId) return res.status(400).json({ message: 'chatId is required' });
  res.json(
    appendOutgoingMessage(req.params.id, chatId, 'location', description || `${latitude}, ${longitude}`),
  );
});

app.post('/api/sessions/:id/messages/send-contact', requireRole('operator'), (req, res) => {
  const { chatId, contactName, contactNumber } = req.body || {};
  if (!chatId) return res.status(400).json({ message: 'chatId is required' });
  res.json(appendOutgoingMessage(req.params.id, chatId, 'contact', `${contactName} (${contactNumber})`));
});

app.post('/api/sessions/:id/messages/send-poll', requireRole('operator'), (req, res) => {
  const { chatId, name, options = [], allowMultipleAnswers = false } = req.body || {};
  if (!chatId || !name) return res.status(400).json({ message: 'chatId and name are required' });
  res.json(
    appendOutgoingMessage(req.params.id, chatId, 'poll', name, {
      poll: { name, options, allowMultipleAnswers },
    }),
  );
});

app.post('/api/sessions/:id/messages/reply', requireRole('operator'), (req, res) => {
  const { chatId, quotedMessageId, text } = req.body || {};
  if (!chatId || !text) return res.status(400).json({ message: 'chatId and text are required' });
  const existing = (messagesBySessionChat.get(`${req.params.id}::${chatId}`) || []).find(
    (m) => m.id === quotedMessageId || m.waMessageId === quotedMessageId,
  );
  res.json(
    appendOutgoingMessage(req.params.id, chatId, 'text', String(text), {
      quotedMessage: { id: quotedMessageId, body: existing?.body || '' },
    }),
  );
});

app.post('/api/sessions/:id/messages/forward', requireRole('operator'), (req, res) => {
  const { toChatId, fromChatId, messageId } = req.body || {};
  const src = (messagesBySessionChat.get(`${req.params.id}::${fromChatId}`) || []).find(
    (m) => m.id === messageId || m.waMessageId === messageId,
  );
  res.json(appendOutgoingMessage(req.params.id, toChatId, src?.type || 'text', src?.body || 'Forwarded message'));
});

app.post('/api/sessions/:id/messages/click-button', requireRole('operator'), (req, res) => {
  const { chatId, buttonId, text } = req.body || {};
  res.json(appendOutgoingMessage(req.params.id, chatId, 'text', text || buttonId || 'Button clicked'));
});

app.post('/api/sessions/:id/messages/react', requireRole('operator'), (req, res) => {
  const { chatId, messageId, emoji } = req.body || {};
  const list = messagesBySessionChat.get(`${req.params.id}::${chatId}`) || [];
  const msg = list.find((m) => m.id === messageId || m.waMessageId === messageId);
  if (msg) {
    msg.metadata = msg.metadata || {};
    msg.metadata.reactions = { ...(msg.metadata.reactions || {}), 'me@c.us': emoji };
    if (!emoji) delete msg.metadata.reactions['me@c.us'];
    emitSessionEvent('message.reaction', req.params.id, {
      messageId: msg.waMessageId || msg.id,
      chatId,
      reaction: emoji,
      senderId: 'me@c.us',
      reactions: msg.metadata.reactions,
    });
  }
  res.json({ success: true });
});

app.post('/api/sessions/:id/messages/delete', requireRole('operator'), (req, res) => {
  const { chatId, messageId } = req.body || {};
  const list = messagesBySessionChat.get(`${req.params.id}::${chatId}`) || [];
  const msg = list.find((m) => m.id === messageId || m.waMessageId === messageId);
  if (msg) {
    msg.type = 'revoked';
    msg.body = '';
    emitSessionEvent('message.revoked', req.params.id, {
      id: msg.id,
      revokedId: msg.waMessageId || msg.id,
      chatId,
      from: msg.from,
      to: msg.to,
      body: '',
      type: 'revoked',
      timestamp: nowSec(),
    });
  }
  res.json({ success: true });
});

app.post('/api/sessions/:id/messages/send-bulk', requireRole('operator'), (req, res) => {
  const { batchId: customId, messages = [] } = req.body || {};
  const batchId = customId || uid('batch');
  const results = messages.map((item) => {
    const text = item?.content?.text || item?.content?.caption || `[${item?.type || 'text'}]`;
    const sent = appendOutgoingMessage(req.params.id, item.chatId, item.type || 'text', text);
    return {
      chatId: item.chatId,
      status: 'sent',
      messageId: sent.messageId,
      sentAt: nowIso(),
    };
  });
  const batch = {
    batchId,
    status: 'completed',
    progress: {
      total: results.length,
      sent: results.length,
      failed: 0,
      pending: 0,
      cancelled: 0,
    },
    results,
    startedAt: nowIso(),
    completedAt: nowIso(),
  };
  batches.set(batchId, batch);
  res.status(202).json({
    batchId,
    status: 'processing',
    totalMessages: results.length,
    statusUrl: `/api/sessions/${req.params.id}/messages/batch/${batchId}`,
  });
});

app.get('/api/sessions/:id/messages/batch/:batchId', (req, res) => {
  const batch = batches.get(req.params.batchId);
  if (!batch) return res.status(404).json({ message: 'Batch not found' });
  res.json(batch);
});

app.post('/api/sessions/:id/messages/batch/:batchId/cancel', requireRole('operator'), (req, res) => {
  const batch = batches.get(req.params.batchId);
  if (!batch) return res.status(404).json({ message: 'Batch not found' });
  batch.status = 'cancelled';
  res.json({ batchId: batch.batchId, status: batch.status, progress: batch.progress });
});

app.get('/api/sessions/:id/contacts', (req, res) => {
  const contacts = contactsBySession.get(req.params.id) || [];
  const limit = Math.min(Number(req.query.limit) || 1000, 1000);
  const offset = Math.max(Number(req.query.offset) || 0, 0);
  res.json(contacts.slice(offset, offset + limit));
});

app.get('/api/sessions/:id/contacts/blocked', (req, res) => {
  res.json([...(blockedBySession.get(req.params.id) || new Set())]);
});

app.get('/api/sessions/:id/contacts/profile-pictures', (req, res) => {
  const ids = String(req.query.ids || '')
    .split(',')
    .filter(Boolean);
  const pictures = {};
  for (const id of ids) pictures[id] = null;
  res.json({ pictures });
});

app.get('/api/sessions/:id/contacts/check/:number', (req, res) => {
  const digits = String(req.params.number || '').replace(/\D/g, '');
  const exists = digits.length >= 7 && digits.length <= 15;
  res.json({
    number: digits,
    exists,
    whatsappId: exists ? `${digits}@c.us` : null,
  });
});

app.post('/api/sessions/:id/contacts/:contactId/block', requireRole('operator'), (req, res) => {
  const set = blockedBySession.get(req.params.id) || new Set();
  set.add(req.params.contactId);
  blockedBySession.set(req.params.id, set);
  res.json({ success: true });
});

app.delete('/api/sessions/:id/contacts/:contactId/block', requireRole('operator'), (req, res) => {
  const set = blockedBySession.get(req.params.id);
  set?.delete(req.params.contactId);
  res.json({ success: true });
});

app.put('/api/sessions/:id/contacts/:contactId', requireRole('operator'), (req, res) => {
  const { firstName, lastName } = req.body || {};
  const fullName = [firstName, lastName].filter(Boolean).join(' ').trim();
  const list = contactsBySession.get(req.params.id) || [];
  const existing = list.find((c) => c.id === req.params.contactId);
  if (existing) existing.name = fullName;
  else {
    list.push({
      id: req.params.contactId,
      name: fullName,
      number: req.params.contactId.split('@')[0],
      isMyContact: true,
      isBlocked: false,
    });
    contactsBySession.set(req.params.id, list);
  }
  const chat = (chatsBySession.get(req.params.id) || []).find((c) => c.id === req.params.contactId);
  if (chat && fullName) chat.name = fullName;
  res.json({ success: true });
});

app.get('/api/sessions/:id/contacts/:contactId/profile-picture', (_req, res) => {
  res.json({ url: null });
});

app.get('/api/sessions/:id/contacts/:contactId/phone', (req, res) => {
  const id = req.params.contactId;
  res.json({ contactId: id, phone: id.endsWith('@c.us') ? id.split('@')[0] : null });
});

app.get('/api/sessions/:id/groups', (req, res) => {
  const map = groupsBySession.get(req.params.id);
  res.json(map ? [...map.values()].map((g) => ({ id: g.id, name: g.name, linkedParentJID: null })) : []);
});

app.post('/api/sessions/:id/groups', requireRole('operator'), (req, res) => {
  const { name, participants = [] } = req.body || {};
  const id = `${Date.now()}@g.us`;
  const map = groupsBySession.get(req.params.id) || new Map();
  map.set(id, {
    id,
    name: name || 'New Group',
    description: '',
    owner: 'me@c.us',
    createdAt: nowSec(),
    locked: false,
    announce: false,
    participants: participants.map((p) => ({
      id: p,
      number: p.split('@')[0],
      isAdmin: false,
      isSuperAdmin: false,
    })),
  });
  groupsBySession.set(req.params.id, map);
  res.status(201).json({ id, name: name || 'New Group' });
});

app.get('/api/sessions/:id/groups/:groupId', (req, res) => {
  const group = groupsBySession.get(req.params.id)?.get(req.params.groupId);
  if (!group) return res.status(404).json({ message: 'Group not found' });
  res.json(group);
});

app.put('/api/sessions/:id/groups/:groupId/subject', requireRole('operator'), (req, res) => {
  const group = groupsBySession.get(req.params.id)?.get(req.params.groupId);
  if (group && req.body?.subject) group.name = req.body.subject;
  res.json({ success: true, message: 'Subject updated' });
});

app.put('/api/sessions/:id/groups/:groupId/description', requireRole('operator'), (req, res) => {
  const group = groupsBySession.get(req.params.id)?.get(req.params.groupId);
  if (group) group.description = req.body?.description ?? '';
  res.json({ success: true, message: 'Description updated' });
});

app.put('/api/sessions/:id/groups/:groupId/picture', requireRole('operator'), (_req, res) => {
  res.json({ success: true, message: 'Picture updated' });
});

app.post('/api/sessions/:id/groups/:groupId/participants', requireRole('operator'), (req, res) => {
  const participants = req.body?.participants || [];
  res.json({
    success: true,
    message: 'Participants added',
    results: participants.map((id) => ({ id, success: true })),
  });
});

app.delete('/api/sessions/:id/groups/:groupId/participants', requireRole('operator'), (req, res) => {
  const participants = req.body?.participants || [];
  res.json({
    success: true,
    message: 'Participants removed',
    results: participants.map((id) => ({ id, success: true })),
  });
});

app.post('/api/sessions/:id/groups/:groupId/participants/:action', requireRole('operator'), (req, res) => {
  const participants = req.body?.participants || [];
  res.json({
    success: true,
    message: 'Participants updated',
    results: participants.map((id) => ({ id, success: true })),
  });
});

app.post('/api/sessions/:id/groups/:groupId/leave', requireRole('operator'), (_req, res) => {
  res.json({ success: true, message: 'Left group' });
});

app.get('/api/sessions/:id/channels', (req, res) => {
  res.json(channelsBySession.get(req.params.id) || []);
});

app.get('/api/sessions/:id/channels/:channelId/messages', (_req, res) => {
  res.json([
    {
      id: 'ch-msg-1',
      body: 'OpenWA v0.31.0 is now running in AI Studio sandbox mode.',
      timestamp: nowSec(-3600),
      hasMedia: false,
    },
  ]);
});

app.get('/api/sessions/:id/status', (_req, res) => {
  res.json({ statuses: [] });
});

app.post('/api/sessions/:id/status/send-text', requireRole('operator'), (_req, res) => {
  res.json({ success: true });
});

app.post('/api/sessions/:id/status/send-image', requireRole('operator'), (_req, res) => {
  res.json({ success: true });
});

// =============================================================================
// Webhooks, Templates & Search
// =============================================================================

app.get('/api/webhooks', requireRole('operator'), (_req, res) => {
  res.json([...webhooks.values()]);
});

app.get('/api/sessions/:sessionId/webhooks', requireRole('operator'), (req, res) => {
  res.json([...webhooks.values()].filter((w) => w.sessionId === req.params.sessionId));
});

app.post('/api/sessions/:sessionId/webhooks', requireRole('operator'), (req, res) => {
  const { url, events = [], filters = null } = req.body || {};
  if (!url) return res.status(400).json({ message: 'Webhook URL is required' });
  const id = uid('wh');
  const webhook = {
    id,
    sessionId: req.params.sessionId,
    url,
    events: Array.isArray(events) ? events : [],
    filters,
    active: true,
    retryCount: 0,
    lastTriggeredAt: null,
    createdAt: nowIso(),
    updatedAt: nowIso(),
  };
  webhooks.set(id, webhook);
  recordAudit({
    action: 'webhook.created',
    apiKeyId: req.actor.keyId,
    apiKeyName: req.actor.keyName,
    sessionId: req.params.sessionId,
    method: 'POST',
    path: req.originalUrl,
  });
  res.status(201).json(webhook);
});

app.put('/api/sessions/:sessionId/webhooks/:id', requireRole('operator'), (req, res) => {
  const existing = webhooks.get(req.params.id);
  if (!existing) return res.status(404).json({ message: 'Webhook not found' });
  const { url, events, active, filters } = req.body || {};
  if (typeof url === 'string') existing.url = url;
  if (Array.isArray(events)) existing.events = events;
  if (typeof active === 'boolean') existing.active = active;
  if (filters !== undefined) existing.filters = filters;
  existing.updatedAt = nowIso();
  res.json(existing);
});

app.delete('/api/sessions/:sessionId/webhooks/:id', requireRole('operator'), (req, res) => {
  webhooks.delete(req.params.id);
  res.status(204).end();
});

app.post('/api/sessions/:sessionId/webhooks/:id/test', requireRole('operator'), (req, res) => {
  const existing = webhooks.get(req.params.id);
  if (!existing) return res.status(404).json({ message: 'Webhook not found' });
  existing.lastTriggeredAt = nowIso();
  res.json({ success: true, statusCode: 200 });
});

app.get('/api/sessions/:sessionId/templates', requireRole('operator'), (req, res) => {
  res.json([...templates.values()].filter((t) => t.sessionId === req.params.sessionId));
});

app.post('/api/sessions/:sessionId/templates', requireRole('operator'), (req, res) => {
  const { name, body, header = null, footer = null } = req.body || {};
  if (!name || !body) return res.status(400).json({ message: 'Template name and body are required' });
  const id = uid('tpl');
  const template = {
    id,
    sessionId: req.params.sessionId,
    name: String(name).trim(),
    body: String(body),
    header,
    footer,
    createdAt: nowIso(),
    updatedAt: nowIso(),
  };
  templates.set(id, template);
  res.status(201).json(template);
});

app.put('/api/sessions/:sessionId/templates/:id', requireRole('operator'), (req, res) => {
  const existing = templates.get(req.params.id);
  if (!existing) return res.status(404).json({ message: 'Template not found' });
  const { name, body, header, footer } = req.body || {};
  if (typeof name === 'string') existing.name = name.trim();
  if (typeof body === 'string') existing.body = body;
  if (header !== undefined) existing.header = header;
  if (footer !== undefined) existing.footer = footer;
  existing.updatedAt = nowIso();
  res.json(existing);
});

app.delete('/api/sessions/:sessionId/templates/:id', requireRole('operator'), (req, res) => {
  templates.delete(req.params.id);
  res.status(204).end();
});

app.get('/api/search', (req, res) => {
  const start = Date.now();
  const q = String(req.query.q || '').trim().toLowerCase();
  const sessionFilter = req.query.sessionId ? String(req.query.sessionId) : null;
  const chatFilter = req.query.chatId ? String(req.query.chatId) : null;
  const limit = Math.min(Number(req.query.limit) || 20, 100);
  const offset = Math.max(Number(req.query.offset) || 0, 0);

  const hits = [];
  if (q) {
    for (const [key, msgs] of messagesBySessionChat.entries()) {
      const [sessionId, chatId] = key.split('::');
      if (sessionFilter && sessionId !== sessionFilter) continue;
      if (chatFilter && chatId !== chatFilter) continue;
      for (const m of msgs) {
        if (m.body && m.body.toLowerCase().includes(q)) {
          const idx = m.body.toLowerCase().indexOf(q);
          const snippet = `${m.body.slice(0, idx)}<mark>${m.body.slice(idx, idx + q.length)}</mark>${m.body.slice(idx + q.length)}`;
          hits.push({
            messageId: m.id,
            waMessageId: m.waMessageId || m.id,
            sessionId,
            chatId,
            body: m.body,
            snippet,
            timestamp: m.timestamp || nowSec(),
            type: m.type,
            direction: m.direction,
            from: m.from,
            score: 1,
          });
        }
      }
    }
  }
  res.json({
    hits: hits.slice(offset, offset + limit),
    total: hits.length,
    tookMs: Math.max(1, Date.now() - start),
    provider: 'in-memory',
  });
});

// =============================================================================
// Infrastructure & Plugins
// =============================================================================

app.get('/api/infra/status', requireRole('admin'), (_req, res) => {
  res.json({
    database: { connected: true, type: savedInfraConfig.database.type, host: savedInfraConfig.database.host, builtIn: true, running: true },
    redis: { enabled: savedInfraConfig.redis.enabled, connected: false, host: savedInfraConfig.redis.host, port: Number(savedInfraConfig.redis.port) || 6379, builtIn: false, running: false },
    queue: { enabled: savedInfraConfig.queue.enabled, webhooks: { pending: 0, completed: 12, failed: 0 } },
    storage: { type: savedInfraConfig.storage.type, path: savedInfraConfig.storage.localPath, builtIn: true, running: true },
    engine: { type: currentEngine, headless: true, webVersion: null, webVersionSource: 'native' },
    envPinned: [],
  });
});

app.get('/api/infra/update-check', requireRole('admin'), (_req, res) => {
  res.json({
    current: pkg.version,
    latest: pkg.version,
    updateAvailable: false,
    releaseUrl: null,
  });
});

app.get('/api/infra/config', requireRole('admin'), (_req, res) => {
  res.json(savedInfraConfig);
});

app.put('/api/infra/config', requireRole('admin'), (req, res) => {
  const body = req.body || {};
  if (body.database) savedInfraConfig.database = { ...savedInfraConfig.database, ...body.database };
  if (body.redis) savedInfraConfig.redis = { ...savedInfraConfig.redis, ...body.redis };
  if (body.queue) savedInfraConfig.queue = { ...savedInfraConfig.queue, ...body.queue };
  if (body.storage) savedInfraConfig.storage = { ...savedInfraConfig.storage, ...body.storage };
  if (body.engine) {
    savedInfraConfig.engine = { ...savedInfraConfig.engine, ...body.engine };
    if (body.engine.type) currentEngine = body.engine.type;
  }
  res.json({ message: 'Configuration saved (in-memory sandbox)', saved: true, envPath: 'data/.env.generated', profiles: [] });
});

app.post('/api/infra/restart', requireRole('admin'), (_req, res) => {
  res.json({
    message: 'Configuration applied in sandbox mode',
    restarting: false,
    profiles: [],
    profilesToRemove: [],
    estimatedTime: 1,
  });
});

app.get('/api/infra/export-data', requireRole('admin'), (_req, res) => {
  const tables = {
    sessions: [...sessions.values()],
    webhooks: [...webhooks.values()],
    templates: [...templates.values()],
  };
  res.json({
    exportedAt: nowIso(),
    dataDbType: 'in-memory',
    tables,
    counts: {
      sessions: tables.sessions.length,
      webhooks: tables.webhooks.length,
      templates: tables.templates.length,
    },
    skippedTables: [],
    omittedInlineMedia: { messages: 0, messageBatches: 0 },
  });
});

app.post('/api/infra/import-data', requireRole('admin'), (req, res) => {
  const tables = req.body?.tables || {};
  res.json({
    imported: true,
    counts: {
      sessions: Array.isArray(tables.sessions) ? tables.sessions.length : 0,
      webhooks: Array.isArray(tables.webhooks) ? tables.webhooks.length : 0,
      templates: Array.isArray(tables.templates) ? tables.templates.length : 0,
    },
    warnings: [],
    notices: ['Sandbox import acknowledged in memory.'],
    restartRequired: false,
  });
});

app.get('/api/infra/engines', requireRole('admin'), (_req, res) => {
  res.json([
    {
      id: 'baileys',
      name: 'Baileys',
      enabled: true,
      features: ['text', 'media', 'polls', 'groups', 'channels', 'status', 'pairing-code'],
      library: { name: '@whiskeysockets/baileys', version: '7.0.0-rc14' },
    },
    {
      id: 'whatsapp-web.js',
      name: 'whatsapp-web.js',
      enabled: true,
      features: ['text', 'media', 'polls', 'groups', 'status'],
      library: { name: 'whatsapp-web.js', version: '1.34.8' },
    },
  ]);
});

app.get('/api/infra/engines/current', requireRole('admin'), (_req, res) => {
  res.json({ engineType: currentEngine });
});

app.get('/api/plugins/catalog', requireRole('admin'), (_req, res) => {
  res.json(pluginCatalog);
});

app.get('/api/plugins', requireRole('admin'), (_req, res) => {
  res.json([...plugins.values()]);
});

app.get('/api/plugins/:id', requireRole('admin'), (req, res) => {
  const plugin = plugins.get(req.params.id);
  if (!plugin) return res.status(404).json({ message: 'Plugin not found' });
  res.json(plugin);
});

app.post('/api/plugins/:id/enable', requireRole('admin'), (req, res) => {
  const plugin = plugins.get(req.params.id);
  if (!plugin) return res.status(404).json({ message: 'Plugin not found' });
  plugin.status = 'enabled';
  plugin.enabledAt = nowIso();
  res.json({ success: true, message: `${plugin.name} enabled` });
});

app.post('/api/plugins/:id/disable', requireRole('admin'), (req, res) => {
  const plugin = plugins.get(req.params.id);
  if (!plugin) return res.status(404).json({ message: 'Plugin not found' });
  plugin.status = 'disabled';
  res.json({ success: true, message: `${plugin.name} disabled` });
});

app.put('/api/plugins/:id/config', requireRole('admin'), (req, res) => {
  const plugin = plugins.get(req.params.id);
  if (!plugin) return res.status(404).json({ message: 'Plugin not found' });
  plugin.config = { ...plugin.config, ...(req.body?.config || {}) };
  res.json({ success: true, message: 'Plugin configuration saved' });
});

app.put('/api/plugins/:id/sessions', requireRole('admin'), (req, res) => {
  const plugin = plugins.get(req.params.id);
  if (!plugin) return res.status(404).json({ message: 'Plugin not found' });
  plugin.activeSessions = Array.isArray(req.body?.sessions) ? req.body.sessions : ['*'];
  res.json(plugin);
});

app.put('/api/plugins/:id/config/:sessionId', requireRole('admin'), (req, res) => {
  const plugin = plugins.get(req.params.id);
  if (!plugin) return res.status(404).json({ message: 'Plugin not found' });
  plugin.sessionConfig = plugin.sessionConfig || {};
  const cfg = req.body?.config || {};
  if (Object.keys(cfg).length === 0) delete plugin.sessionConfig[req.params.sessionId];
  else plugin.sessionConfig[req.params.sessionId] = cfg;
  res.json({ success: true, message: 'Session override updated' });
});

app.get('/api/plugins/:id/health', requireRole('admin'), (req, res) => {
  const plugin = plugins.get(req.params.id);
  if (!plugin) return res.status(404).json({ message: 'Plugin not found' });
  res.json({ healthy: plugin.status === 'enabled', message: 'Plugin healthy' });
});

app.post('/api/plugins/install-url', requireRole('admin'), (req, res) => {
  const url = String(req.body?.url || '');
  const id = url.split('/').pop()?.replace(/\W+/g, '-') || uid('plugin');
  const created = {
    id,
    name: id,
    version: '1.0.0',
    type: 'extension',
    description: `Installed from ${url}`,
    status: 'installed',
    config: {},
    builtIn: false,
    provides: [],
    ingressCapable: false,
    sessionScoped: false,
    activeSessions: ['*'],
    loadedAt: nowIso(),
  };
  plugins.set(id, created);
  res.status(201).json(created);
});

app.delete('/api/plugins/:id', requireRole('admin'), (req, res) => {
  plugins.delete(req.params.id);
  res.json({ success: true, message: 'Plugin uninstalled' });
});

app.get('/api/integration/plugins/:pluginId/instances', requireRole('admin'), (req, res) => {
  const map = pluginInstances.get(req.params.pluginId);
  res.json(map ? [...map.values()] : []);
});

app.post('/api/integration/plugins/:pluginId/instances', requireRole('admin'), (req, res) => {
  const { instanceId, sessionScope = null, verifyToken = null, secret, config = null } = req.body || {};
  if (!instanceId) return res.status(400).json({ message: 'instanceId is required' });
  const map = pluginInstances.get(req.params.pluginId) || new Map();
  const mintedSecret = secret || `whsec_${crypto.randomBytes(16).toString('hex')}`;
  const view = {
    id: uid('inst'),
    pluginId: req.params.pluginId,
    instanceId,
    sessionScope,
    secret: '***',
    verifyToken,
    config,
    enabled: true,
    createdAt: nowIso(),
    updatedAt: nowIso(),
    ingressUrls: [{ route: 'webhook', url: `/api/integration/ingress/${req.params.pluginId}/${instanceId}` }],
  };
  map.set(instanceId, view);
  pluginInstances.set(req.params.pluginId, map);
  res.status(201).json({ ...view, secret: mintedSecret });
});

app.patch('/api/integration/plugins/:pluginId/instances/:instanceId', requireRole('admin'), (req, res) => {
  const inst = pluginInstances.get(req.params.pluginId)?.get(req.params.instanceId);
  if (!inst) return res.status(404).json({ message: 'Instance not found' });
  if (typeof req.body?.enabled === 'boolean') inst.enabled = req.body.enabled;
  if (req.body?.sessionScope !== undefined) inst.sessionScope = req.body.sessionScope;
  if (req.body?.config !== undefined) inst.config = req.body.config;
  inst.updatedAt = nowIso();
  res.json(inst);
});

app.post('/api/integration/plugins/:pluginId/instances/:instanceId/regenerate-secret', requireRole('admin'), (req, res) => {
  const inst = pluginInstances.get(req.params.pluginId)?.get(req.params.instanceId);
  if (!inst) return res.status(404).json({ message: 'Instance not found' });
  inst.updatedAt = nowIso();
  res.json({ ...inst, secret: `whsec_${crypto.randomBytes(16).toString('hex')}` });
});

app.delete('/api/integration/plugins/:pluginId/instances/:instanceId', requireRole('admin'), (req, res) => {
  pluginInstances.get(req.params.pluginId)?.delete(req.params.instanceId);
  res.status(204).end();
});

// Catch-all for unknown /api routes
app.use('/api', (_req, res) => {
  res.status(404).json({ message: 'Endpoint not found' });
});

// =============================================================================
// Static Dashboard Serving + SPA Fallback
// =============================================================================

if (fs.existsSync(DIST_DIR)) {
  app.use(express.static(DIST_DIR, { index: false }));

  const indexHtmlPath = path.join(DIST_DIR, 'index.html');
  app.get(/^(?!\/api\/|\/socket\.io\/).*$/, (_req, res) => {
    const nonce = crypto.randomBytes(16).toString('base64');
    const html = fs.readFileSync(indexHtmlPath, 'utf8').replace('__OPENWA_CSP_NONCE__', nonce);
    res.type('html').send(html);
  });
} else {
  app.get('/', (_req, res) => {
    res.status(503).send('Dashboard build missing. Run "npm run build" first.');
  });
}

server.listen(PORT, HOST, () => {
  console.log(`OpenWA server listening on http://${HOST}:${PORT}`);
});
