#!/usr/bin/env node
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { URL } from 'node:url';

const PORT = Number(process.env.GEMINI_BRIDGE_PORT || 3399);
const HOST = '127.0.0.1';
const INSTANCE_ID = crypto.randomUUID();
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const QUOTA_FILE =
  process.env.GEMINI_QUOTA_FILE ||
  path.join(os.homedir(), '.gemini', 'config', 'plugins', 'gemini-session-ops', 'accounts-quota.json');
const CONV_ROUTES_FILE =
  process.env.GEMINI_CONV_ROUTES_FILE ||
  path.join(os.homedir(), '.gemini', 'config', 'plugins', 'gemini-session-ops', 'conv-routes.json');

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore best-effort temp file cleanup failure
    }
    throw err;
  }
}

function readConvRoutes() {
  try {
    if (fs.existsSync(CONV_ROUTES_FILE)) {
      return JSON.parse(fs.readFileSync(CONV_ROUTES_FILE, 'utf8'));
    }
  } catch (err) {
    console.warn('[gemini-bridge] Failed to read conv-routes cache:', err?.message || err);
  }
  return {};
}

function extractConvId(urlOrId) {
  if (!urlOrId) return '';
  const m = String(urlOrId).match(/\/app\/([A-Za-z0-9_-]+)/);
  if (m) return m[1];
  return String(urlOrId).replace(/^\/+/, '').split(/[?#]/)[0];
}

function recordConvRoute(url, clientId) {
  const convId = extractConvId(url);
  if (!convId || convId === 'app') return;
  const meta = clientMeta.get(clientId);
  if (!meta?.account) return;
  const routes = readConvRoutes();
  routes[convId] = {
    convId,
    account: meta.account,
    host: meta.host || inferHost(meta.account),
    url,
    updatedAt: new Date().toISOString(),
  };
  writeJsonAtomic(CONV_ROUTES_FILE, routes);
}

function readQuotaStore() {
  try {
    if (fs.existsSync(QUOTA_FILE)) {
      return JSON.parse(fs.readFileSync(QUOTA_FILE, 'utf8'));
    }
  } catch (err) {
    console.warn('[gemini-bridge] Failed to read quota cache:', err?.message || err);
  }
  return { updatedAt: null, accounts: {} };
}

function parseHost108Accounts(raw) {
  const set = new Set();
  if (!raw) return set;
  for (const item of String(raw).split(',')) {
    const trimmed = item.trim().toLowerCase();
    if (trimmed) set.add(trimmed);
  }
  return set;
}

function parseAccountPlans(raw) {
  const map = new Map();
  if (!raw) return map;
  const trimmed = String(raw).trim();
  if (!trimmed) return map;
  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === 'object') {
        for (const [k, v] of Object.entries(obj)) {
          if (k && v) map.set(k.trim().toLowerCase(), String(v).trim().toUpperCase());
        }
      }
      return map;
    } catch (err) {
      console.warn('[gemini-bridge] Failed to parse GEMINI_ACCOUNT_PLANS JSON:', err?.message || err);
    }
  }
  for (const pair of trimmed.split(',')) {
    const eq = pair.indexOf('=');
    if (eq > 0) {
      const email = pair.slice(0, eq).trim().toLowerCase();
      const plan = pair.slice(eq + 1).trim().toUpperCase();
      if (email && plan) map.set(email, plan);
    }
  }
  return map;
}

function inferHost(account, existingHost) {
  if (existingHost === '108' || existingHost === 'local') return existingHost;
  return HOST_108_ACCOUNTS.has(String(account || '').toLowerCase()) ? '108' : 'local';
}

function saveQuotaRecords(usages) {
  const store = readQuotaStore();
  if (!store.accounts || typeof store.accounts !== 'object') store.accounts = {};
  const nowIso = new Date().toISOString();
  for (const u of usages) {
    if (!u || u.ok === false) continue;
    const key = u.account || `client-${u.clientId ?? 'unknown'}`;
    const prev = store.accounts[key] || {};
    const host = inferHost(key, u.host || prev.host);
    const plan = u.plan || prev.plan || ACCOUNT_PLANS.get(key.toLowerCase()) || '';
    store.accounts[key] = {
      account: key,
      host,
      clientId: u.clientId ?? null,
      tabId: u.tabId ?? null,
      plan,
      fiveHour: u.fiveHour || null,
      weekly: u.weekly || null,
      updatedText: u.updatedText || '',
      checkedAt: nowIso,
    };
    if (u.clientId && clientMeta.has(u.clientId)) {
      const m = clientMeta.get(u.clientId);
      m.account = key;
      m.plan = plan;
      m.host = host;
    }
  }
  store.updatedAt = nowIso;
  writeJsonAtomic(QUOTA_FILE, store);
  return store;
}

/** @type {Map<number, import('node:net').Socket>} */
const wsClients = new Map();
/** @type {WeakMap<import('node:net').Socket, number>} */
const socketClientIds = new WeakMap();
/** @type {Map<number, { account?: string, plan?: string, host?: string, dispatchCount: number, lastDispatchedAt: number }>} */
const clientMeta = new Map();
const HOST_108_ACCOUNTS = parseHost108Accounts(process.env.GEMINI_HOST_108_ACCOUNTS);
const ACCOUNT_PLANS = parseAccountPlans(process.env.GEMINI_ACCOUNT_PLANS);
let clientSeq = 0;
let reqSeq = 0;

/** @type {Map<string, { resolve: Function, reject: Function, timer: NodeJS.Timeout, clientId: number | null }>} */
const pending = new Map();

function encodeWsFrame(opcode, payloadBuf) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payloadBuf]);
}

function sendWsText(socket, obj) {
  if (!socket || socket.destroyed) return false;
  try {
    const buf = Buffer.from(JSON.stringify(obj), 'utf8');
    socket.write(encodeWsFrame(0x1, buf));
    return true;
  } catch (err) {
    console.warn('[gemini-bridge] Failed to write WS frame:', err?.message || err);
    return false;
  }
}

function attachWsSocket(socket) {
  const clientId = ++clientSeq;
  wsClients.set(clientId, socket);
  socketClientIds.set(socket, clientId);
  clientMeta.set(clientId, { dispatchCount: 0, lastDispatchedAt: 0 });
  let buffer = Buffer.alloc(0);
  let fragChunks = [];
  let fragOpcode = null;

  console.log(`[gemini-bridge] Extension #${clientId} connected (clients=${wsClients.size})`);

  const pingTimer = setInterval(() => {
    if (!socket.destroyed) {
      socket.write(encodeWsFrame(0x9, Buffer.alloc(0)));
    }
  }, 20000);

  socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 2) {
      const b0 = buffer[0];
      const b1 = buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (buffer.length < 4) return;
        payloadLen = buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (buffer.length < 10) return;
        payloadLen = Number(buffer.readBigUInt64BE(2));
        offset = 10;
      }

      const maskLen = masked ? 4 : 0;
      if (buffer.length < offset + maskLen + payloadLen) return;

      let payload = buffer.subarray(offset + maskLen, offset + maskLen + payloadLen);
      if (masked) {
        const mask = buffer.subarray(offset, offset + 4);
        const unmasked = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i++) {
          unmasked[i] = payload[i] ^ mask[i % 4];
        }
        payload = unmasked;
      }

      buffer = buffer.subarray(offset + maskLen + payloadLen);

      if (opcode === 0x8) {
        socket.end(encodeWsFrame(0x8, Buffer.alloc(0)));
        return;
      }
      if (opcode === 0x9) {
        socket.write(encodeWsFrame(0xA, payload));
        continue;
      }
      if (opcode === 0xA) {
        continue;
      }
      if (opcode === 0x1) {
        if (!fin) {
          fragOpcode = 0x1;
          fragChunks = [payload];
          continue;
        }
        fragOpcode = null;
        fragChunks = [];
      } else if (opcode === 0x0) {
        if (fragOpcode !== 0x1) continue;
        fragChunks.push(payload);
        if (!fin) continue;
        payload = Buffer.concat(fragChunks);
        fragChunks = [];
        fragOpcode = null;
      } else {
        continue;
      }

      try {
        const msg = JSON.parse(payload.toString('utf8'));
        if (msg.type === 'ping') {
          sendWsText(socket, { type: 'pong', ts: Date.now() });
          continue;
        }
        if (msg.id && pending.has(msg.id)) {
          const p = pending.get(msg.id);
          pending.delete(msg.id);
          clearTimeout(p.timer);
          if (msg.ok) p.resolve(msg.data);
          else p.reject(new Error(msg.error || 'Extension error'));
        }
      } catch (err) {
        console.error('[gemini-bridge] Failed to parse WS message:', err);
      }
    }
  });

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    clearInterval(pingTimer);
    wsClients.delete(clientId);
    clientMeta.delete(clientId);
    for (const [reqId, p] of pending.entries()) {
      if (p.clientId === clientId) {
        clearTimeout(p.timer);
        pending.delete(reqId);
        p.reject(new Error('Extension client disconnected'));
      }
    }
    console.log(`[gemini-bridge] Extension #${clientId} disconnected (clients=${wsClients.size})`);
  };

  socket.on('close', cleanup);
  socket.on('error', cleanup);
}

function callClient(socket, action, params = {}, timeoutMs = 180000) {
  if (!socket || socket.destroyed) {
    return Promise.reject(new Error('Extension client disconnected'));
  }
  const clientId = socketClientIds.get(socket) ?? null;
  const id = `req_${++reqSeq}_${Date.now()}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Timeout waiting for extension action "${action}" after ${timeoutMs}ms`));
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer, clientId });
    if (!sendWsText(socket, { id, action, params })) {
      clearTimeout(timer);
      pending.delete(id);
      reject(new Error('Extension client disconnected'));
    }
  });
}

async function listAllTabs() {
  if (wsClients.size === 0) {
    throw new Error('Chrome extension is not connected to gemini-bridge. Reload the extension in chrome://extensions/ and ensure Chrome is open.');
  }
  const entries = Array.from(wsClients.entries());
  const results = await Promise.all(
    entries.map(async ([clientId, sock]) => {
      try {
        const res = await callClient(sock, 'listTabs', {}, 15000);
        const tabs = (res.tabs || []).map((t) => {
          recordConvRoute(t.url, clientId);
          return { ...t, clientId };
        });
        return tabs;
      } catch (err) {
        console.warn(`[gemini-bridge] listTabs failed for client #${clientId}:`, err?.message || err);
        return [];
      }
    }),
  );
  return results.flat();
}

async function ensureClientsIdentified() {
  const store = readQuotaStore();
  const accounts = store.accounts || {};
  for (const [clientId, sock] of wsClients.entries()) {
    const meta = clientMeta.get(clientId) || { dispatchCount: 0, lastDispatchedAt: 0 };
    clientMeta.set(clientId, meta);
    if (meta.account) continue;
    try {
      const d = await callClient(sock, 'getUsage', { refresh: false }, 15000);
      if (d && d.account) {
        const cached = accounts[d.account] || {};
        meta.account = d.account;
        meta.plan = d.plan || cached.plan || ACCOUNT_PLANS.get(d.account.toLowerCase()) || '';
        meta.host = inferHost(d.account, cached.host);
        saveQuotaRecords([{ clientId, ok: true, host: meta.host, ...d }]);
      }
    } catch (err) {
      console.warn(`[gemini-bridge] getUsage identification failed for client #${clientId}:`, err?.message || err);
    }
  }
}

async function pickClientForNewChat(requestedAccount) {
  await ensureClientsIdentified();
  const store = readQuotaStore();
  const accounts = store.accounts || {};
  const candidates = [];
  for (const [clientId, sock] of wsClients.entries()) {
    const meta = clientMeta.get(clientId) || { dispatchCount: 0, lastDispatchedAt: 0 };
    const acc = meta.account ? accounts[meta.account] : null;
    const plan = (meta.plan || acc?.plan || '').toUpperCase();
    const host = inferHost(meta.account || '', meta.host || acc?.host);
    const avail5h = acc?.fiveHour?.availablePercent ?? 50;
    const availWk = acc?.weekly?.availablePercent ?? 50;
    candidates.push({
      clientId,
      sock,
      meta,
      account: meta.account || `client-${clientId}`,
      plan,
      host,
      avail5h,
      availWk,
    });
  }

  if (requestedAccount) {
    const exact = candidates.find((c) => c.account.toLowerCase() === String(requestedAccount).toLowerCase());
    if (!exact) {
      throw new Error(`Extension client for account "${requestedAccount}" is not connected`);
    }
    exact.meta.dispatchCount += 1;
    exact.meta.lastDispatchedAt = Date.now();
    return exact.sock;
  }

  const nonExhausted = candidates.filter((c) => c.avail5h > 0 && c.availWk > 0);
  const pool = nonExhausted.length > 0 ? nonExhausted : candidates;

  pool.sort((a, b) => {
    const aPro = a.plan === 'PRO' ? 0 : 1;
    const bPro = b.plan === 'PRO' ? 0 : 1;
    if (aPro !== bPro) return aPro - bPro;

    const a108 = a.host === '108' ? 0 : 1;
    const b108 = b.host === '108' ? 0 : 1;
    if (a108 !== b108) return a108 - b108;

    if (a.meta.dispatchCount !== b.meta.dispatchCount) {
      return a.meta.dispatchCount - b.meta.dispatchCount;
    }
    if (a.meta.lastDispatchedAt !== b.meta.lastDispatchedAt) {
      return a.meta.lastDispatchedAt - b.meta.lastDispatchedAt;
    }
    return (b.avail5h + b.availWk) - (a.avail5h + a.availWk);
  });

  const chosen = pool[0];
  if (chosen) {
    chosen.meta.dispatchCount += 1;
    chosen.meta.lastDispatchedAt = Date.now();
    console.log(
      `[gemini-bridge] Routed newChat -> ${chosen.account} (host=${chosen.host}, plan=${chosen.plan || '-'}, 5h=${chosen.avail5h}%, wk=${chosen.availWk}%, count=${chosen.meta.dispatchCount})`,
    );
    return chosen.sock;
  }
  return wsClients.values().next().value;
}

async function callExtension(action, params = {}, timeoutMs = 180000) {
  if (wsClients.size === 0) {
    throw new Error('Chrome extension is not connected to gemini-bridge. Reload the extension in chrome://extensions/ and ensure Chrome is open.');
  }
  if (action === 'listTabs') {
    return { tabs: await listAllTabs() };
  }
  let targetSocket = null;
  let resolvedClientId = null;
  if (params.clientId !== undefined && params.clientId !== null) {
    const cid = Number(params.clientId);
    if (!wsClients.has(cid)) {
      throw new Error(`Extension client #${params.clientId} is not connected`);
    }
    resolvedClientId = cid;
    targetSocket = wsClients.get(resolvedClientId);
  } else if ((action === 'newChat' || (action === 'sendPrompt' && params.newChat)) && params.tabId === undefined && !params.conv) {
    targetSocket = await pickClientForNewChat(params.account);
    for (const [cid, sock] of wsClients.entries()) {
      if (sock === targetSocket) { resolvedClientId = cid; break; }
    }
  } else if (params.tabId !== undefined || params.conv) {
    const tabs = await listAllTabs();
    const match = params.tabId !== undefined
      ? tabs.find((t) => t.id === Number(params.tabId))
      : tabs.find((t) => t.url && t.url.includes(params.conv));
    if (match) {
      resolvedClientId = match.clientId;
      targetSocket = wsClients.get(match.clientId);
    } else if (params.conv) {
      await ensureClientsIdentified();
      const routes = readConvRoutes();
      const convId = extractConvId(params.conv);
      const route = routes[convId];
      const targetAccount = params.account || route?.account;
      if (targetAccount) {
        for (const [cid, meta] of clientMeta.entries()) {
          if (meta.account && meta.account.toLowerCase() === String(targetAccount).toLowerCase() && wsClients.has(cid)) {
            resolvedClientId = cid;
            targetSocket = wsClients.get(cid);
            console.log(`[gemini-bridge] Re-opening closed conv ${convId} on original account ${meta.account} (client=${cid})`);
            break;
          }
        }
        if (!targetSocket) {
          throw new Error(`Extension client for account "${targetAccount}" is not connected`);
        }
      }
    }
  } else {
    const tabs = await listAllTabs();
    const active = tabs.find((t) => t.active) || tabs[0];
    if (active) {
      resolvedClientId = active.clientId;
      targetSocket = wsClients.get(active.clientId);
    }
  }
  if (!targetSocket) {
    const first = wsClients.entries().next().value;
    if (!first) {
      throw new Error('Chrome extension is not connected to gemini-bridge.');
    }
    resolvedClientId = first[0];
    targetSocket = first[1];
  }
  const result = await callClient(targetSocket, action, params, timeoutMs);
  if (result && result.url && resolvedClientId) {
    try {
      recordConvRoute(result.url, resolvedClientId);
    } catch (err) {
      console.warn('[gemini-bridge] Failed to record conv route:', err?.message || err);
    }
  }
  const acct = resolvedClientId ? clientMeta.get(resolvedClientId)?.account : undefined;
  if (acct && result && typeof result === 'object' && !result.account) {
    result.account = acct;
  }
  return result;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (e) {
        reject(new Error(`Invalid JSON body: ${e.message}`));
      }
    });
    req.on('error', reject);
  });
}

function isAllowedOrigin(origin) {
  return !origin || String(origin).startsWith('chrome-extension://');
}

function json(res, status, data, origin = '') {
  const body = JSON.stringify(data, null, 2);
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
  };
  if (origin && String(origin).startsWith('chrome-extension://')) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Vary'] = 'Origin';
  }
  res.writeHead(status, headers);
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  const origin = req.headers.origin || '';
  if (!isAllowedOrigin(origin)) {
    return json(res, 403, { ok: false, errorCode: 'FORBIDDEN_ORIGIN', error: 'Cross-origin requests are not allowed' });
  }

  if (req.method === 'OPTIONS') {
    const headers = {
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    };
    if (origin && String(origin).startsWith('chrome-extension://')) {
      headers['Access-Control-Allow-Origin'] = origin;
      headers['Vary'] = 'Origin';
    }
    res.writeHead(204, headers);
    return res.end();
  }

  const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);

  try {
    if (req.method === 'GET' && url.pathname === '/health') {
      return json(res, 200, {
        ok: true,
        instanceId: INSTANCE_ID,
        extensionConnected: wsClients.size > 0,
        clients: wsClients.size,
        port: PORT,
      });
    }

    if (req.method === 'GET' && url.pathname === '/tabs') {
      const data = await callExtension('listTabs', {}, 15000);
      return json(res, 200, { ok: true, ...data });
    }

    if (req.method === 'GET' && (url.pathname === '/messages' || url.pathname === '/state')) {
      const tabIdParam = url.searchParams.get('tabId');
      const tabId = tabIdParam ? Number(tabIdParam) : undefined;
      const clientIdParam = url.searchParams.get('clientId');
      const clientId = clientIdParam ? Number(clientIdParam) : undefined;
      const conv = url.searchParams.get('conv') || undefined;
      const action = url.pathname === '/state' ? 'getState' : 'getMessages';
      const data = await callExtension(action, { tabId, clientId, conv }, 20000);
      return json(res, 200, { ok: true, ...data });
    }

    if (req.method === 'GET' && url.pathname === '/quota-cache') {
      return json(res, 200, { ok: true, file: QUOTA_FILE, ...readQuotaStore() });
    }

    if (req.method === 'GET' && url.pathname === '/usage') {
      if (wsClients.size === 0) {
        throw new Error('Chrome extension is not connected to gemini-bridge.');
      }
      const clientIdParam = url.searchParams.get('clientId');
      const tabIdParam = url.searchParams.get('tabId');
      const refresh = url.searchParams.get('refresh') === '1';
      if (clientIdParam || tabIdParam) {
        const data = await callExtension(
          'getUsage',
          {
            clientId: clientIdParam ? Number(clientIdParam) : undefined,
            tabId: tabIdParam ? Number(tabIdParam) : undefined,
            refresh,
          },
          40000,
        );
        const record = { clientId: clientIdParam ? Number(clientIdParam) : undefined, ok: true, ...data };
        saveQuotaRecords([record]);
        return json(res, 200, { ok: true, quotaFile: QUOTA_FILE, usages: [record] });
      }
      const usages = [];
      for (const [clientId, sock] of wsClients.entries()) {
        try {
          const d = await callClient(sock, 'getUsage', { refresh }, 40000);
          usages.push({ clientId, ok: true, ...d });
        } catch (err) {
          usages.push({ clientId, ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        await new Promise((r) => setTimeout(r, 800 + Math.floor(Math.random() * 900)));
      }
      saveQuotaRecords(usages);
      return json(res, 200, { ok: true, quotaFile: QUOTA_FILE, usages });
    }

    if (req.method === 'POST' && url.pathname === '/new-chat') {
      const body = await readJsonBody(req);
      const data = await callExtension('newChat', body, 45000);
      return json(res, 200, { ok: true, ...data });
    }

    if (req.method === 'POST' && url.pathname === '/close-tab') {
      const body = await readJsonBody(req);
      const data = await callExtension('closeTab', body, 15000);
      return json(res, 200, { ok: true, ...data });
    }

    if (req.method === 'POST' && url.pathname === '/send') {
      const body = await readJsonBody(req);
      if (!body.prompt || typeof body.prompt !== 'string') {
        return json(res, 400, { ok: false, error: 'Missing required string field: prompt' });
      }
      const timeoutMs = Number(body.timeoutMs || 180000);
      const data = await callExtension('sendPrompt', body, timeoutMs + 10000);
      return json(res, 200, { ok: true, ...data });
    }

    return json(res, 404, { ok: false, error: `Not found: ${req.method} ${url.pathname}` });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    let errorCode = 'BRIDGE_ERROR';
    if (/No tab with id|Tab \d+ not found/i.test(msg)) errorCode = 'TAB_NOT_FOUND';
    else if (/Send button not found or remained disabled/i.test(msg)) errorCode = 'SEND_BUTTON_NOT_READY';
    else if (/Timeout waiting for extension action/i.test(msg)) errorCode = 'BRIDGE_ACTION_TIMEOUT';
    else if (/Timed out waiting for Gemini reply/i.test(msg)) errorCode = 'GEMINI_REPLY_TIMEOUT';
    else if (/not connected|disconnected/i.test(msg)) errorCode = 'EXTENSION_DISCONNECTED';
    return json(res, 502, { ok: false, errorCode, error: msg });
  }
});

server.on('upgrade', (req, socket) => {
  const origin = req.headers.origin || '';
  if (!isAllowedOrigin(origin)) {
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    return;
  }
  const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);
  if (url.pathname !== '/ws') {
    socket.destroy();
    return;
  }
  const key = req.headers['sec-websocket-key'];
  if (!key) {
    socket.destroy();
    return;
  }
  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  socket.write(
    [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '',
      '',
    ].join('\r\n'),
  );
  attachWsSocket(socket);
});

server.listen(PORT, HOST, () => {
  console.log(`[gemini-bridge] Listening on http://${HOST}:${PORT} (ws://${HOST}:${PORT}/ws)`);
});
