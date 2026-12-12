#!/usr/bin/env node
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { URL } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  parsePositiveInt,
  resolveWsTimingConfig,
  classifyBridgeError,
  normalizeSendResponse,
} from './bridge-core.mjs';

const execFileAsync = promisify(execFile);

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
/** @type {Map<number, { account?: string, plan?: string, host?: string, dispatchCount: number, lastDispatchedAt: number, inFlight: number, lastSeenAt: number, consecutiveTimeouts: number, identifyFailedAt: number }>} */
const clientMeta = new Map();
const WS_TIMING = resolveWsTimingConfig(process.env);
const WS_PING_INTERVAL_MS = WS_TIMING.pingIntervalMs;
const WS_ZOMBIE_TIMEOUT_MS = WS_TIMING.zombieTimeoutMs;
const MAX_IN_FLIGHT_PER_CLIENT = parsePositiveInt(process.env.GEMINI_MAX_IN_FLIGHT_PER_CLIENT, 1, 1, 16);
const LIST_TABS_TIMEOUT_MS = parsePositiveInt(process.env.GEMINI_LIST_TABS_TIMEOUT_MS, 3500);
const IDENTIFY_TIMEOUT_MS = parsePositiveInt(process.env.GEMINI_IDENTIFY_TIMEOUT_MS, 4500);
const IDENTIFY_FAIL_COOLDOWN_MS = parsePositiveInt(process.env.GEMINI_IDENTIFY_FAIL_COOLDOWN_MS, 300000);
const HOST_108_ACCOUNTS = parseHost108Accounts(process.env.GEMINI_HOST_108_ACCOUNTS);
const ACCOUNT_PLANS = parseAccountPlans(process.env.GEMINI_ACCOUNT_PLANS);
let clientSeq = 0;
let identifyInFlightPromise = null;

// --- VM Multi-Slot On-Demand Hot-Swap Pool (enabled when GEMINI_VM_SLOTS is set) ---
const VM_SLOTS = (process.env.GEMINI_VM_SLOTS || '')
  .split(',')
  .map((s) => Number(s.trim()))
  .filter((n) => Number.isInteger(n) && n >= 1 && n <= 20);
const VM_MAX_ACTIVE = Math.max(1, Number(process.env.GEMINI_VM_MAX_ACTIVE || 2));
const VM_HARD_MAX = Math.max(VM_MAX_ACTIVE, Number(process.env.GEMINI_VM_HARD_MAX || Math.min(VM_SLOTS.length || 2, VM_MAX_ACTIVE + 1)));
const VM_ACCT_BIN = process.env.GEMINI_VM_ACCT_BIN || path.join(os.homedir(), 'gemini-cloud', 'bin', 'gem-acct');
const VM_PROFILES_DIR = process.env.GEMINI_VM_PROFILES_DIR || path.join(os.homedir(), 'gemini-cloud', 'profiles');
const VM_SLOT_STATS_FILE = process.env.GEMINI_VM_SLOT_STATS_FILE || path.join(os.homedir(), 'gemini-cloud', 'run', 'vm-slot-stats.json');
const VM_WAKE_TIMEOUT_MS = Number(process.env.GEMINI_VM_WAKE_TIMEOUT_MS || 30000);
const VM_ROTATE_BATCH_SIZE = parsePositiveInt(process.env.GEMINI_VM_ROTATE_BATCH_SIZE, 6, 1, 100);
const VM_MIN_FREE_MEM_MB = parsePositiveInt(process.env.GEMINI_VM_MIN_FREE_MEM_MB, 750, 128, 4096);
const VM_EMERGENCY_MEM_MB = parsePositiveInt(process.env.GEMINI_VM_EMERGENCY_MEM_MB, 550, 128, 4096);
const VM_IDLE_SLEEP_MS = process.env.GEMINI_VM_IDLE_SLEEP_MS === '0' || !process.env.GEMINI_VM_IDLE_SLEEP_MS ? 0 : parsePositiveInt(process.env.GEMINI_VM_IDLE_SLEEP_MS, 0, 30000, 7200000);
const VM_MAX_HOST_LOAD = process.env.GEMINI_VM_MAX_HOST_LOAD === '0' ? 0 : (Number.isFinite(Number(process.env.GEMINI_VM_MAX_HOST_LOAD)) && Number(process.env.GEMINI_VM_MAX_HOST_LOAD) > 0 ? Number(process.env.GEMINI_VM_MAX_HOST_LOAD) : 8.0);
const SINGLE_TAB_MUX = process.env.GEMINI_SINGLE_TAB_MUX !== '0';
const HOT_ROTATE_MIN_5H = parsePositiveInt(process.env.GEMINI_HOT_ROTATE_MIN_5H, 15, 1, 95);
const HOT_ROTATE_MIN_WK = parsePositiveInt(process.env.GEMINI_HOT_ROTATE_MIN_WK, 10, 1, 95);
const QUOTA_REFRESH_EVERY = parsePositiveInt(process.env.GEMINI_QUOTA_REFRESH_EVERY, 3, 1, 100);
const IDLE_PARK_MS = process.env.GEMINI_IDLE_PARK_MS === '0' ? 0 : parsePositiveInt(process.env.GEMINI_IDLE_PARK_MS, 120000, 15000, 3600000);
const UNMOUNTED_RMC_RE = /(?:当前会话未挂载|未挂载.{0,30}Rmc|未加载.{0,20}Rmc|未接入.{0,20}@?Rmc|没有可用的.{0,25}(?:Rmc|list_devices)|没有\s*Rmc\s*工具|Rmc.{0,45}(?:unavailable|not\s+available|not\s+mounted)\s+in\s+this\s+session|^\s*NO_RMC_TOOL\s*$)/i;
function isUnmountedRmcReply(reply, body) {
  if (!reply || typeof reply !== 'string') return false;
  if (body && body.retryUnmountedTool === false) return false;
  if (body && Array.isArray(body.tools) && body.tools.length === 0) return false;
  return UNMOUNTED_RMC_RE.test(reply);
}
const QUOTA_REFRESH_INTERVAL_MS = parsePositiveInt(process.env.GEMINI_QUOTA_REFRESH_INTERVAL_MS, 300000, 30000, 3600000);
const BUSY_WAIT_MS = parsePositiveInt(process.env.GEMINI_BUSY_WAIT_MS, 12000, 0, 60000);
const TASK_LIMIT_COOLDOWN_MS = parsePositiveInt(process.env.GEMINI_TASK_LIMIT_COOLDOWN_MS, 90000, 5000, 600000);
const VM_ENABLED = VM_SLOTS.length > 0;
let rollingLatencyMs = 0;
let rollingLatencySamples = 0;
function recordBridgeLatency(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return;
  rollingLatencySamples += 1;
  rollingLatencyMs = rollingLatencySamples === 1 ? Math.round(ms) : Math.round(rollingLatencyMs * 0.7 + ms * 0.3);
}
function readHostLoad1() {
  try {
    const l = os.loadavg()[0];
    return Number.isFinite(l) ? Number(l.toFixed(2)) : 0;
  } catch {
    return 0;
  }
}
function isQuotaLow(avail5h, availWk) {
  return avail5h <= HOT_ROTATE_MIN_5H || availWk <= HOT_ROTATE_MIN_WK;
}
/** @type {Map<number, number>} slot -> last activity epoch ms */
const vmSlotLastActiveAt = new Map();
/** @type {Map<number, number>} slot -> epoch ms until backoff ends */
const vmSlotTaskLimitUntil = new Map();

function readMemAvailableMb() {
  try {
    const raw = fs.readFileSync('/proc/meminfo', 'utf8');
    const m = raw.match(/^MemAvailable:\s+(\d+)\s+kB/m);
    if (m) return Math.floor(Number(m[1]) / 1024);
  } catch {
    // ignore on non-Linux
  }
  return 9999;
}

/** @type {Map<number, string>} */
const vmSlotToAccount = new Map();
/** @type {Map<string, number>} */
const vmAccountToSlot = new Map();
/** @type {Map<number, { dispatchCount: number, lastDispatchedAt: number, reserved: number }>} */
const vmSlotStats = new Map();

function loadVmSlotMetadata() {
  if (!VM_ENABLED) return;
  let savedStats = {};
  try {
    if (fs.existsSync(VM_SLOT_STATS_FILE)) {
      savedStats = JSON.parse(fs.readFileSync(VM_SLOT_STATS_FILE, 'utf8')) || {};
    }
  } catch {
    savedStats = {};
  }
  for (const slot of VM_SLOTS) {
    if (!vmSlotStats.has(slot)) {
      const prev = savedStats[String(slot)] || {};
      vmSlotStats.set(slot, {
        dispatchCount: Number(prev.dispatchCount || 0),
        lastDispatchedAt: Number(prev.lastDispatchedAt || 0),
        reserved: 0,
      });
    }
    try {
      const prefPath = path.join(VM_PROFILES_DIR, `acct${slot}`, 'Default', 'Preferences');
      if (fs.existsSync(prefPath)) {
        const pref = JSON.parse(fs.readFileSync(prefPath, 'utf8'));
        const info = Array.isArray(pref.account_info) ? pref.account_info : [];
        const email = info.find((x) => x && typeof x.email === 'string' && x.email)?.email;
        if (email) {
          vmSlotToAccount.set(slot, email);
          vmAccountToSlot.set(email.toLowerCase(), slot);
        }
      }
    } catch {
      // ignore unread profile
    }
  }
}

function saveVmSlotStats() {
  if (!VM_ENABLED) return;
  const out = {};
  for (const [slot, st] of vmSlotStats.entries()) {
    out[String(slot)] = {
      account: vmSlotToAccount.get(slot) || '',
      dispatchCount: st.dispatchCount,
      lastDispatchedAt: st.lastDispatchedAt,
    };
  }
  try {
    writeJsonAtomic(VM_SLOT_STATS_FILE, out);
  } catch (err) {
    console.warn('[gemini-bridge] Failed to save vm-slot-stats:', err?.message || err);
  }
}

function syncVmClientSlotBindings() {
  if (!VM_ENABLED) return;
  for (const [cid, meta] of clientMeta.entries()) {
    if (!wsClients.has(cid)) continue;
    if (meta.account && !meta.slot) {
      const slot = vmAccountToSlot.get(meta.account.toLowerCase());
      if (slot) meta.slot = slot;
    } else if (meta.slot && !meta.account) {
      const email = vmSlotToAccount.get(meta.slot);
      if (email) meta.account = email;
    }
  }
}

function findLiveClientForVmSlot(slot) {
  syncVmClientSlotBindings();
  const expectedEmail = (vmSlotToAccount.get(slot) || '').toLowerCase();
  const now = Date.now();
  for (const [cid, sock] of wsClients.entries()) {
    if (!sock || sock.destroyed) continue;
    const meta = clientMeta.get(cid);
    if (!meta) continue;
    if (now - meta.lastSeenAt > WS_ZOMBIE_TIMEOUT_MS) continue;
    if (meta.slot === slot) return { clientId: cid, sock, meta };
    if (expectedEmail && meta.account && meta.account.toLowerCase() === expectedEmail) {
      meta.slot = slot;
      return { clientId: cid, sock, meta };
    }
  }
  return null;
}

async function getRunningVmSlotsFromSystem() {
  try {
    const { stdout } = await execFileAsync(VM_ACCT_BIN, ['status'], { timeout: 10000 });
    const running = [];
    for (const line of stdout.split(/\r?\n/)) {
      const m = line.match(/^acct(\d+)\s*\|\s*RUNNING\b/);
      if (m) running.push(Number(m[1]));
    }
    return running;
  } catch {
    return VM_SLOTS.filter((s) => Boolean(findLiveClientForVmSlot(s)));
  }
}

let vmSlotLockChain = Promise.resolve();
function withVmSlotLock(fn) {
  const next = vmSlotLockChain.then(fn, fn);
  vmSlotLockChain = next.catch(() => {});
  return next;
}

async function ensureVmSlotOnline(targetSlot) {
  if (!VM_ENABLED) throw new Error('VM slot manager is disabled');
  const existing = findLiveClientForVmSlot(targetSlot);
  if (existing) return existing;

  return withVmSlotLock(async () => {
    const recheck = findLiveClientForVmSlot(targetSlot);
    if (recheck) return recheck;

    loadVmSlotMetadata();
    const runningSlots = await getRunningVmSlotsFromSystem();

    // Evict idle slots if at or above VM_MAX_ACTIVE (prefer quota-low / task-limited slots first, then LRU)
    const activeSet = new Set(runningSlots);
    const storeForEvict = readQuotaStore();
    const accsForEvict = storeForEvict.accounts || {};
    const nowEvict = Date.now();
    while (activeSet.size >= VM_MAX_ACTIVE) {
      const evictable = Array.from(activeSet)
        .filter((s) => s !== targetSlot)
        .map((s) => {
          const live = findLiveClientForVmSlot(s);
          const st = vmSlotStats.get(s) || { dispatchCount: 0, lastDispatchedAt: 0, reserved: 0 };
          const busy = (live?.meta?.inFlight || 0) + (st.reserved || 0);
          const email = vmSlotToAccount.get(s) || live?.meta?.account || '';
          const acc = email ? accsForEvict[email] : null;
          const a5 = acc?.fiveHour?.availablePercent ?? 100;
          const awk = acc?.weekly?.availablePercent ?? 100;
          const lowQ = isQuotaLow(a5, awk) ? 1 : 0;
          const lim = (vmSlotTaskLimitUntil.get(s) || 0) > nowEvict ? 1 : 0;
          return {
            slot: s,
            busy,
            lowQ,
            lim,
            quotaSum: a5 + awk,
            lastUsed: Math.max(st.lastDispatchedAt || 0, live?.meta?.lastDispatchedAt || 0),
          };
        })
        .filter((x) => x.busy === 0)
        .sort((a, b) => {
          if (a.lowQ !== b.lowQ) return b.lowQ - a.lowQ;
          if (a.lim !== b.lim) return b.lim - a.lim;
          if (a.quotaSum !== b.quotaSum) return a.quotaSum - b.quotaSum;
          return a.lastUsed - b.lastUsed;
        });

      if (evictable.length === 0) {
        if (activeSet.size < VM_HARD_MAX) {
          console.warn(`[gemini-bridge] All ${activeSet.size} active VM slots are busy; allowing burst up to hard max ${VM_HARD_MAX} for acct${targetSlot}`);
          break;
        }
        throw new Error(`GEMINI_CLIENTS_BUSY: All VM slots are busy (active=${activeSet.size}, hardMax=${VM_HARD_MAX}); cannot wake acct${targetSlot}`);
      }

      const victim = evictable[0].slot;
      console.log(`[gemini-bridge] Evicting idle VM slot acct${victim} (lowQuota=${evictable[0].lowQ}, limited=${evictable[0].lim}) to wake acct${targetSlot}`);
      try {
        await execFileAsync(VM_ACCT_BIN, ['stop', String(victim)], { timeout: 20000 });
      } catch (err) {
        console.warn(`[gemini-bridge] gem-acct stop ${victim} warning:`, err?.message || err);
      }
      activeSet.delete(victim);
      vmSlotLastActiveAt.delete(victim);
      await new Promise((r) => setTimeout(r, 250));
    }

    const memBeforeWake = readMemAvailableMb();
    const loadBeforeWake = readHostLoad1();
    if (memBeforeWake < VM_MIN_FREE_MEM_MB) {
      throw new Error(
        `GEMINI_CLIENTS_BUSY: VM host memory low (${memBeforeWake}MB < ${VM_MIN_FREE_MEM_MB}MB); refusing cold Chrome wake for acct${targetSlot}`,
      );
    }
    if (VM_MAX_HOST_LOAD > 0 && loadBeforeWake >= VM_MAX_HOST_LOAD) {
      throw new Error(
        `GEMINI_CLIENTS_BUSY: VM host CPU load high (${loadBeforeWake.toFixed(2)} >= ${VM_MAX_HOST_LOAD}); refusing cold Chrome wake for acct${targetSlot}`,
      );
    }

    const beforeIds = new Set(wsClients.keys());
    console.log(`[gemini-bridge] Waking VM slot acct${targetSlot} (${vmSlotToAccount.get(targetSlot) || 'unknown'}, memAvail=${memBeforeWake}MB, load1=${loadBeforeWake.toFixed(2)})`);
    vmSlotLastActiveAt.set(targetSlot, Date.now());
    await execFileAsync(VM_ACCT_BIN, ['start', String(targetSlot)], { timeout: 20000 });

    const deadline = Date.now() + VM_WAKE_TIMEOUT_MS;
    let woken = null;
    while (Date.now() < deadline) {
      woken = findLiveClientForVmSlot(targetSlot);
      if (woken) break;
      for (const [cid, sock] of wsClients.entries()) {
        if (!beforeIds.has(cid) && sock && !sock.destroyed) {
          const meta = clientMeta.get(cid);
          if (meta) {
            meta.slot = targetSlot;
            const email = vmSlotToAccount.get(targetSlot);
            if (email && !meta.account) meta.account = email;
            woken = { clientId: cid, sock, meta };
            break;
          }
        }
      }
      if (woken) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    if (!woken) {
      throw new Error(`Timed out waiting for VM slot acct${targetSlot} extension to connect`);
    }

    // Wait briefly until Gemini tab is open & ready on woken client
    const tabDeadline = Date.now() + 15000;
    while (Date.now() < tabDeadline) {
      try {
        const res = await callClient(woken.sock, 'listTabs', {}, 4000);
        if (Array.isArray(res?.tabs) && res.tabs.length > 0) break;
      } catch {
        // retry until ready
      }
      await new Promise((r) => setTimeout(r, 200));
    }

    console.log(`[gemini-bridge] VM slot acct${targetSlot} online as client #${woken.clientId} (${woken.meta.account || 'unidentified'})`);
    return woken;
  });
}

function getVmSlotsSummary() {
  loadVmSlotMetadata();
  syncVmClientSlotBindings();
  const store = readQuotaStore();
  const accounts = store.accounts || {};
  return VM_SLOTS.map((slot) => {
    const account = vmSlotToAccount.get(slot) || '';
    const live = findLiveClientForVmSlot(slot);
    const acc = account ? accounts[account] : null;
    const st = vmSlotStats.get(slot) || { dispatchCount: 0, lastDispatchedAt: 0, reserved: 0 };
    return {
      slot,
      account,
      online: Boolean(live),
      clientId: live ? live.clientId : null,
      inFlight: (live?.meta?.inFlight || 0) + (st.reserved || 0),
      dispatchCount: st.dispatchCount,
      lastDispatchedAt: st.lastDispatchedAt,
      plan: (live?.meta?.plan || acc?.plan || '').toUpperCase(),
      avail5h: acc?.fiveHour?.availablePercent ?? null,
      availWk: acc?.weekly?.availablePercent ?? null,
    };
  });
}

loadVmSlotMetadata();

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
  const now = Date.now();
  clientMeta.set(clientId, {
    dispatchCount: 0,
    lastDispatchedAt: 0,
    inFlight: 0,
    lastSeenAt: now,
    consecutiveTimeouts: 0,
    identifyFailedAt: 0,
  });
  let buffer = Buffer.alloc(0);
  let fragChunks = [];
  let fragOpcode = null;

  console.log(`[gemini-bridge] Extension #${clientId} connected (clients=${wsClients.size})`);
  if (VM_ENABLED) {
    setTimeout(() => {
      syncVmClientSlotBindings();
      const meta = clientMeta.get(clientId);
      if (meta && !meta.account && (meta.inFlight || 0) === 0) {
        ensureClientsIdentified().then(() => syncVmClientSlotBindings()).catch(() => {});
      }
    }, 1500);
  }

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    clearInterval(pingTimer);
    wsClients.delete(clientId);
    clientMeta.delete(clientId);
    abortClientMux(clientId, 'Extension client disconnected');
    for (const [reqId, p] of pending.entries()) {
      if (p.clientId === clientId) {
        clearTimeout(p.timer);
        pending.delete(reqId);
        p.reject(new Error('Extension client disconnected'));
      }
    }
    console.log(`[gemini-bridge] Extension #${clientId} disconnected (clients=${wsClients.size})`);
  };

  const pingTimer = setInterval(() => {
    if (socket.destroyed) {
      cleanup();
      return;
    }
    const meta = clientMeta.get(clientId);
    const silentMs = meta ? Date.now() - meta.lastSeenAt : 0;
    if (meta && silentMs > WS_ZOMBIE_TIMEOUT_MS) {
      console.warn(`[gemini-bridge] Evicting zombie extension #${clientId} (silent=${silentMs}ms)`);
      try {
        socket.destroy();
      } catch {
        // ignore destroy error
      }
      cleanup();
      return;
    }
    try {
      socket.write(encodeWsFrame(0x9, Buffer.alloc(0)));
    } catch {
      cleanup();
    }
  }, WS_PING_INTERVAL_MS);

  socket.on('data', (chunk) => {
    const meta = clientMeta.get(clientId);
    if (meta) {
      meta.lastSeenAt = Date.now();
    }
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
        if (meta) {
          meta.lastSeenAt = Date.now();
          meta.consecutiveTimeouts = 0;
        }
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
          if (meta) {
            meta.lastSeenAt = Date.now();
            meta.consecutiveTimeouts = 0;
          }
          sendWsText(socket, { type: 'pong', ts: Date.now() });
          continue;
        }
        if (msg.id && pending.has(msg.id)) {
          if (meta) {
            meta.lastSeenAt = Date.now();
            meta.consecutiveTimeouts = 0;
          }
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
      const meta = clientMeta.get(clientId);
      try {
        const res = await callClient(sock, 'listTabs', {}, LIST_TABS_TIMEOUT_MS);
        if (meta) {
          meta.lastSeenAt = Date.now();
          meta.consecutiveTimeouts = 0;
        }
        const tabs = (res.tabs || []).map((t) => {
          recordConvRoute(t.url, clientId);
          return { ...t, clientId };
        });
        return tabs;
      } catch (err) {
        console.warn(`[gemini-bridge] listTabs failed for client #${clientId}:`, err?.message || err);
        if (meta) {
          meta.consecutiveTimeouts = (meta.consecutiveTimeouts || 0) + 1;
          if (meta.consecutiveTimeouts >= 2 && meta.inFlight === 0) {
            console.warn(`[gemini-bridge] Evicting unresponsive client #${clientId} after ${meta.consecutiveTimeouts} listTabs timeouts`);
            try {
              sock.destroy();
            } catch {
              // ignore destroy failure
            }
          }
        }
        return [];
      }
    }),
  );
  return results.flat();
}

async function ensureClientsIdentified() {
  if (identifyInFlightPromise) {
    return identifyInFlightPromise;
  }
  const run = (async () => {
    const store = readQuotaStore();
    const accounts = store.accounts || {};
    const now = Date.now();
    const toIdentify = [];
    for (const [clientId, sock] of wsClients.entries()) {
      const meta = clientMeta.get(clientId) || {
        dispatchCount: 0,
        lastDispatchedAt: 0,
        inFlight: 0,
        lastSeenAt: now,
        consecutiveTimeouts: 0,
        identifyFailedAt: 0,
      };
      clientMeta.set(clientId, meta);
      if (meta.account) continue;
      if (meta.inFlight > 0) continue;
      if (meta.identifyFailedAt && now - meta.identifyFailedAt < IDENTIFY_FAIL_COOLDOWN_MS) continue;
      toIdentify.push([clientId, sock, meta]);
    }
    if (toIdentify.length === 0) return;

    await Promise.allSettled(
      toIdentify.map(async ([clientId, sock, meta]) => {
        try {
          const d = await callClient(sock, 'getUsage', { refresh: false }, IDENTIFY_TIMEOUT_MS);
          if (d && d.account) {
            const cached = accounts[d.account] || {};
            meta.account = d.account;
            meta.plan = d.plan || cached.plan || ACCOUNT_PLANS.get(d.account.toLowerCase()) || '';
            meta.host = inferHost(d.account, cached.host);
            meta.identifyFailedAt = 0;
            saveQuotaRecords([{ clientId, ok: true, host: meta.host, ...d }]);
          } else {
            meta.identifyFailedAt = Date.now();
          }
        } catch (err) {
          meta.identifyFailedAt = Date.now();
          console.warn(`[gemini-bridge] getUsage identification failed for client #${clientId}:`, err?.message || err);
        }
      }),
    );
  })();
  identifyInFlightPromise = run;
  try {
    await run;
  } finally {
    if (identifyInFlightPromise === run) {
      identifyInFlightPromise = null;
    }
  }
}

function reserveClientSlot(clientId) {
  const sock = wsClients.get(clientId);
  if (!sock || sock.destroyed) {
    throw new Error(`Extension client #${clientId} is not connected`);
  }
  const meta = clientMeta.get(clientId);
  if (!meta) {
    throw new Error(`Extension client #${clientId} is not connected`);
  }
  if ((meta.inFlight || 0) >= MAX_IN_FLIGHT_PER_CLIENT) {
    throw new Error(
      `GEMINI_CLIENTS_BUSY: Extension client #${clientId} (${meta.account || 'unknown'}) is at capacity (inFlight=${meta.inFlight}/${MAX_IN_FLIGHT_PER_CLIENT})`,
    );
  }
  meta.inFlight = (meta.inFlight || 0) + 1;
  if (meta.slot) vmSlotLastActiveAt.set(meta.slot, Date.now());
  let released = false;
  return () => {
    if (released) return;
    released = true;
    meta.inFlight = Math.max(0, (meta.inFlight || 1) - 1);
    if (meta.slot) vmSlotLastActiveAt.set(meta.slot, Date.now());
  };
}

async function pickClientForNewChat(requestedAccount, reserveBusy = true, excludeSlots = null) {
  if (!VM_ENABLED) {
    await ensureClientsIdentified();
  }
  if (VM_ENABLED) {
    loadVmSlotMetadata();
    syncVmClientSlotBindings();
    const store = readQuotaStore();
    const accounts = store.accounts || {};
    const candidates = VM_SLOTS.map((slot) => {
      const account = vmSlotToAccount.get(slot) || `acct${slot}`;
      const live = findLiveClientForVmSlot(slot);
      const st = vmSlotStats.get(slot) || { dispatchCount: 0, lastDispatchedAt: 0, reserved: 0 };
      const acc = accounts[account] || null;
      const plan = (live?.meta?.plan || acc?.plan || 'PRO').toUpperCase();
      const avail5h = acc?.fiveHour?.availablePercent ?? 100;
      const availWk = acc?.weekly?.availablePercent ?? 100;
      const inFlight = (live?.meta?.inFlight || 0) + (st.reserved || 0);
      return { slot, account, live, st, plan, avail5h, availWk, inFlight };
    });

    let chosen = null;
    if (requestedAccount) {
      const reqLow = String(requestedAccount).toLowerCase();
      chosen = candidates.find(
        (c) => c.account.toLowerCase() === reqLow || `acct${c.slot}` === reqLow,
      );
      if (!chosen) {
        throw new Error(`Extension client for account "${requestedAccount}" is not configured on VM`);
      }
      if (reserveBusy && chosen.inFlight >= MAX_IN_FLIGHT_PER_CLIENT) {
        throw new Error(
          `GEMINI_CLIENTS_BUSY: VM slot acct${chosen.slot} (${chosen.account}) is at capacity (inFlight=${chosen.inFlight}/${MAX_IN_FLIGHT_PER_CLIENT})`,
        );
      }
    } else {
      const exSet = excludeSlots instanceof Set && excludeSlots.size > 0 ? excludeSlots : null;
      const unexcluded = exSet ? candidates.filter((c) => !exSet.has(c.slot)) : candidates;
      const candPool = unexcluded.length > 0 ? unexcluded : candidates;
      const eligible = reserveBusy
        ? candPool.filter((c) => c.inFlight < MAX_IN_FLIGHT_PER_CLIENT)
        : candPool;
      if (eligible.length === 0) {
        throw new Error(
          `GEMINI_CLIENTS_BUSY: All ${candidates.length} VM slot(s) are busy (maxInFlightPerClient=${MAX_IN_FLIGHT_PER_CLIENT})`,
        );
      }
      const nowMs = Date.now();
      const healthyQuota = eligible.filter((c) => !isQuotaLow(c.avail5h, c.availWk));
      const nonExhausted = eligible.filter((c) => c.avail5h > 0 && c.availWk > 0);
      const basePool = healthyQuota.length > 0 ? healthyQuota : (nonExhausted.length > 0 ? nonExhausted : eligible);
      const nonLimited = basePool.filter((c) => (vmSlotTaskLimitUntil.get(c.slot) || 0) <= nowMs);
      const pool = nonLimited.length > 0 ? nonLimited : basePool;

      // Hot-Account Quota-Driven Pool:
      // Keep up to VM_MAX_ACTIVE (2) resident hot single-tab Chromes sticky while their quota is healthy
      // (avail5h > HOT_ROTATE_MIN_5H && availWk > HOT_ROTATE_MIN_WK). Only hot-swap out a hot account
      // when its quota is nearly depleted or it is cooled down by GEMINI_TASK_LIMIT.
      const isWarmOrWaking = (c) => Boolean(c.live) || (c.st.reserved || 0) > 0;
      const warmOrWakingAll = candidates.filter(isWarmOrWaking);
      const wakingCount = candidates.filter((c) => !c.live && (c.st.reserved || 0) > 0).length;
      const activeOrWakingCount = warmOrWakingAll.length;
      const warmHealthyEligible = pool.filter(isWarmOrWaking);
      const sleepingHealthyEligible = pool.filter((c) => !isWarmOrWaking(c));
      const onlineIdleDraining = candidates.filter(
        (c) => Boolean(c.live) && c.inFlight === 0 && (isQuotaLow(c.avail5h, c.availWk) || (vmSlotTaskLimitUntil.get(c.slot) || 0) > nowMs),
      );
      const canWakeHost =
        readMemAvailableMb() >= VM_MIN_FREE_MEM_MB &&
        (VM_MAX_HOST_LOAD <= 0 || readHostLoad1() < VM_MAX_HOST_LOAD);

      let targetPool = pool;
      if (activeOrWakingCount >= VM_MAX_ACTIVE) {
        // Hot pool is full (VM_MAX_ACTIVE Chromes running/waking):
        // 1) If a hot slot is quota-low/limited AND idle, hot-swap it for the freshest sleeping account!
        if (wakingCount === 0 && onlineIdleDraining.length > 0 && sleepingHealthyEligible.length > 0 && canWakeHost) {
          targetPool = sleepingHealthyEligible;
        } else if (warmHealthyEligible.length > 0) {
          // 2) Stay hot & sticky on the healthy resident Chromes — ZERO needless restart churn!
          targetPool = warmHealthyEligible;
        } else {
          // 3) All warm slots are busy or draining: only wake a replacement if an idle slot can be evicted
          const anyIdleOnline = candidates.some((c) => Boolean(c.live) && c.inFlight === 0);
          if (wakingCount === 0 && anyIdleOnline && sleepingHealthyEligible.length > 0 && canWakeHost) {
            targetPool = sleepingHealthyEligible;
          } else {
            throw new Error(
              `GEMINI_CLIENTS_BUSY: All ${activeOrWakingCount} hot VM slot(s) are busy or draining (maxActive=${VM_MAX_ACTIVE}, maxInFlight=${MAX_IN_FLIGHT_PER_CLIENT})`,
            );
          }
        }
      } else {
        // Fewer than VM_MAX_ACTIVE Chromes active:
        // Prefer an already-online idle healthy slot (0ms cold start); if all online slots already have
        // inFlight > 0 (or 0 online) and host has headroom, wake the highest-quota sleeping slot up to VM_MAX_ACTIVE.
        const onlineIdleHealthy = warmHealthyEligible.filter((c) => Boolean(c.live) && c.inFlight === 0);
        if (onlineIdleHealthy.length > 0) {
          targetPool = onlineIdleHealthy;
        } else if (sleepingHealthyEligible.length > 0 && canWakeHost) {
          targetPool = sleepingHealthyEligible;
        } else if (warmHealthyEligible.length > 0) {
          targetPool = warmHealthyEligible;
        }
      }

      targetPool.sort((a, b) => {
        const aLim = (vmSlotTaskLimitUntil.get(a.slot) || 0) > nowMs ? 1 : 0;
        const bLim = (vmSlotTaskLimitUntil.get(b.slot) || 0) > nowMs ? 1 : 0;
        if (aLim !== bLim) return aLim - bLim;
        const aLow = isQuotaLow(a.avail5h, a.availWk) ? 1 : 0;
        const bLow = isQuotaLow(b.avail5h, b.availWk) ? 1 : 0;
        if (aLow !== bLow) return aLow - bLow;
        if (a.inFlight !== b.inFlight) return a.inFlight - b.inFlight;
        const aPro = a.plan === 'PRO' ? 0 : 1;
        const bPro = b.plan === 'PRO' ? 0 : 1;
        if (aPro !== bPro) return aPro - bPro;
        const qDiff = (b.avail5h + b.availWk) - (a.avail5h + a.availWk);
        if (qDiff !== 0) return qDiff;
        const aOn = a.live ? 0 : 1;
        const bOn = b.live ? 0 : 1;
        if (aOn !== bOn) return aOn - bOn;
        return (a.st.lastDispatchedAt || 0) - (b.st.lastDispatchedAt || 0);
      });
      chosen = targetPool[0];
    }

    chosen.st.reserved += 1;
    chosen.st.dispatchCount += 1;
    chosen.st.lastDispatchedAt = Date.now();
    saveVmSlotStats();
    try {
      const live = chosen.live || (await ensureVmSlotOnline(chosen.slot));
      const release = reserveBusy ? reserveClientSlot(live.clientId) : () => {};
      live.meta.dispatchCount += 1;
      live.meta.lastDispatchedAt = chosen.st.lastDispatchedAt;
      console.log(
        `[gemini-bridge] VM routed newChat -> acct${chosen.slot} (${chosen.account}, online=${Boolean(chosen.live)}, inFlight=${chosen.inFlight}->${live.meta.inFlight}, plan=${chosen.plan}, 5h=${chosen.avail5h}%, wk=${chosen.availWk}%, count=${chosen.st.dispatchCount})`,
      );
      return { clientId: live.clientId, sock: live.sock, reserved: reserveBusy, release };
    } finally {
      chosen.st.reserved = Math.max(0, chosen.st.reserved - 1);
    }
  }
  const store = readQuotaStore();
  const accounts = store.accounts || {};
  const candidates = [];
  for (const [clientId, sock] of wsClients.entries()) {
    if (!sock || sock.destroyed) continue;
    let meta = clientMeta.get(clientId);
    if (!meta) {
      meta = {
        dispatchCount: 0,
        lastDispatchedAt: 0,
        inFlight: 0,
        lastSeenAt: Date.now(),
        consecutiveTimeouts: 0,
        identifyFailedAt: 0,
      };
      clientMeta.set(clientId, meta);
    }
    if ((meta.consecutiveTimeouts || 0) >= 2 && (meta.inFlight || 0) === 0) continue;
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
      inFlight: meta.inFlight || 0,
    });
  }

  if (candidates.length === 0) {
    throw new Error('No healthy Chrome extension clients connected to gemini-bridge');
  }

  if (requestedAccount) {
    const exact = candidates.find((c) => c.account.toLowerCase() === String(requestedAccount).toLowerCase());
    if (!exact) {
      throw new Error(`Extension client for account "${requestedAccount}" is not connected`);
    }
    const release = reserveBusy ? reserveClientSlot(exact.clientId) : () => {};
    exact.meta.dispatchCount += 1;
    exact.meta.lastDispatchedAt = Date.now();
    return { clientId: exact.clientId, sock: exact.sock, reserved: reserveBusy, release };
  }

  const eligible = reserveBusy
    ? candidates.filter((c) => c.inFlight < MAX_IN_FLIGHT_PER_CLIENT)
    : candidates;
  if (eligible.length === 0) {
    throw new Error(
      `GEMINI_CLIENTS_BUSY: All ${candidates.length} Chrome extension client(s) are busy (maxInFlightPerClient=${MAX_IN_FLIGHT_PER_CLIENT})`,
    );
  }

  const nonExhausted = eligible.filter((c) => c.avail5h > 0 && c.availWk > 0);
  const pool = nonExhausted.length > 0 ? nonExhausted : eligible;

  pool.sort((a, b) => {
    if (a.inFlight !== b.inFlight) return a.inFlight - b.inFlight;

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
  const prevInFlight = chosen.meta.inFlight || 0;
  const release = reserveBusy ? reserveClientSlot(chosen.clientId) : () => {};
  chosen.meta.dispatchCount += 1;
  chosen.meta.lastDispatchedAt = Date.now();
  console.log(
    `[gemini-bridge] Routed newChat -> ${chosen.account} (inFlight=${prevInFlight}->${chosen.meta.inFlight}, host=${chosen.host}, plan=${chosen.plan || '-'}, 5h=${chosen.avail5h}%, wk=${chosen.availWk}%, count=${chosen.meta.dispatchCount})`,
  );
  return { clientId: chosen.clientId, sock: chosen.sock, reserved: reserveBusy, release };
}

// --- Per-Client Single-Tab Cloud-Async Multiplexer ---
// Each Chrome keeps strictly 1 single window/tab. Submits are prioritized (~4-8s to confirm convId in Google cloud),
// then released immediately so multiple tasks run concurrently in Google's cloud while a single tab harvests
// results and auto-approves MCP permission popups in round-robin.
const clientMuxMap = new Map();
let quotaRefreshLockChain = Promise.resolve();
function withQuotaRefreshLock(fn) {
  const next = quotaRefreshLockChain.then(fn, fn);
  quotaRefreshLockChain = next.catch(() => {});
  return next;
}
let cloudJobSeq = 0;

function getClientMux(clientId) {
  let mux = clientMuxMap.get(clientId);
  if (!mux) {
    mux = {
      submitQueue: [],
      cloudJobs: new Map(),
      pumpRunning: false,
      wakeResolve: null,
      completedSinceQuota: 0,
      lastQuotaAt: Date.now(),
      lastIdleAt: Date.now(),
      parked: false,
      forceQuotaRefresh: false,
    };
    clientMuxMap.set(clientId, mux);
  }
  return mux;
}

function wakeMux(mux) {
  if (mux && mux.wakeResolve) {
    const fn = mux.wakeResolve;
    mux.wakeResolve = null;
    fn();
  }
}

function sleepMux(mux, ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (mux.wakeResolve === done) mux.wakeResolve = null;
      resolve();
    }, ms);
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    mux.wakeResolve = done;
  });
}

function abortClientMux(clientId, reason) {
  const mux = clientMuxMap.get(clientId);
  if (!mux) return;
  clientMuxMap.delete(clientId);
  wakeMux(mux);
  const err = new Error(reason || `Extension client #${clientId} disconnected`);
  while (mux.submitQueue.length > 0) {
    const item = mux.submitQueue.shift();
    item.reject(err);
  }
  for (const job of mux.cloudJobs.values()) {
    job.reject(err);
  }
  mux.cloudJobs.clear();
}

function getMuxStats() {
  let queuedSubmits = 0;
  let activeCloudJobs = 0;
  for (const mux of clientMuxMap.values()) {
    queuedSubmits += mux.submitQueue.length;
    activeCloudJobs += mux.cloudJobs.size;
  }
  return { queuedSubmits, activeCloudJobs };
}

async function pumpClientMux(clientId) {
  const mux = clientMuxMap.get(clientId);
  if (!mux || mux.pumpRunning) return;
  mux.pumpRunning = true;
  try {
    while (mux.submitQueue.length > 0 || mux.cloudJobs.size > 0) {
      const sock = wsClients.get(clientId);
      if (!sock || sock.destroyed) {
        abortClientMux(clientId, `Extension client #${clientId} disconnected`);
        return;
      }

      // Priority 1: Drain queued submits so new tasks start computing in Google's cloud ASAP
      if (mux.submitQueue.length > 0) {
        const req = mux.submitQueue.shift();
        const remaining = req.deadline - Date.now();
        if (remaining <= 0) {
          req.reject(new Error(`Timed out waiting in submit queue after ${req.timeoutMs}ms`));
          continue;
        }
        try {
          mux.parked = false;
          const subTimeout = Math.min(90000, Math.max(25000, remaining));
          const res = await callClient(sock, 'submitDetached', req.params, subTimeout);
          if (res && res.url) {
            try { recordConvRoute(res.url, clientId); } catch {}
          }
          if (res && res.status === 'complete') {
            mux.completedSinceQuota += 1;
            req.resolve(res);
          } else if (res && res.status === 'error') {
            if (/GEMINI_TASK_LIMIT/i.test(res.error || '')) mux.forceQuotaRefresh = true;
            req.reject(new Error(res.error || 'Gemini submit error'));
          } else if (res && res.status === 'running') {
            if (req.params.wait === false) {
              mux.completedSinceQuota += 1;
              req.resolve(res);
            } else {
              const jobId = ++cloudJobSeq;
              const convId = res.chatId || extractConvId(res.url);
              if (!convId) {
                req.reject(new Error('Gemini submitDetached returned running status without convId'));
              } else {
                mux.cloudJobs.set(jobId, {
                  jobId,
                  convId,
                  url: res.url,
                  model: res.model || null,
                  mode: res.mode || null,
                  tools: res.tools || [],
                  prevModelCount: Number(res.prevModelCount || 0),
                  prevModelText: typeof res.prevModelText === 'string' ? res.prevModelText : '',
                  deadline: req.deadline,
                  timeoutMs: req.timeoutMs,
                  lastProbedAt: Date.now(),
                  resolve: req.resolve,
                  reject: req.reject,
                });
              }
            }
          } else {
            req.reject(new Error(`Unexpected submitDetached result: ${JSON.stringify(res).slice(0, 200)}`));
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const meta = clientMeta.get(clientId);
          console.warn(`[gemini-bridge] submitDetached failed on client #${clientId} (acct${meta?.slot || '?'}, ${meta?.account || 'unknown'}): ${msg}`);
          if (/GEMINI_TASK_LIMIT/i.test(msg)) mux.forceQuotaRefresh = true;
          req.reject(err);
        }
        continue;
      }

      // Priority 2: Harvest running cloud jobs on the single tab (round-robin)
      const nowMs = Date.now();
      for (const [jid, job] of Array.from(mux.cloudJobs.entries())) {
        if (nowMs >= job.deadline) {
          mux.cloudJobs.delete(jid);
          job.reject(new Error(`Timed out waiting for Gemini reply after ${job.timeoutMs}ms (conv=${job.convId})`));
        }
      }
      if (mux.cloudJobs.size === 0) break;

      const jobs = Array.from(mux.cloudJobs.values()).sort((a, b) => a.lastProbedAt - b.lastProbedAt);
      const job = jobs[0];
      const multi = mux.cloudJobs.size >= 2;
      if (multi) {
        const sinceLast = Date.now() - job.lastProbedAt;
        if (sinceLast < 3500) {
          await sleepMux(mux, Math.min(1500, 3500 - sinceLast));
          continue;
        }
      }
      const watchMs = multi ? 2500 : 3000;
      const probeTimeout = Math.min(45000, Math.max(20000, job.deadline - Date.now() + 5000));
      try {
        const res = await callClient(
          sock,
          'probeConv',
          {
            conv: job.convId,
            prevModelCount: job.prevModelCount,
            prevModelText: job.prevModelText,
            watchMs,
            hydrateMs: 10000,
          },
          probeTimeout,
        );
        if (!mux.cloudJobs.has(job.jobId)) continue;
        if (res && res.status === 'complete') {
          mux.cloudJobs.delete(job.jobId);
          mux.completedSinceQuota += 1;
          if (res.url) {
            try { recordConvRoute(res.url, clientId); } catch {}
          }
          job.resolve({
            ...res,
            model: res.model || job.model,
            mode: res.mode || job.mode,
            tools: res.tools || job.tools,
          });
        } else if (res && res.status === 'error') {
          mux.cloudJobs.delete(job.jobId);
          if (/GEMINI_TASK_LIMIT/i.test(res.error || '')) mux.forceQuotaRefresh = true;
          job.reject(new Error(res.error || 'Gemini probe error'));
        } else {
          job.lastProbedAt = Date.now();
          if (res && res.url) job.url = res.url;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/disconnected|not connected/i.test(msg)) {
          abortClientMux(clientId, msg);
          return;
        }
        // Transient probe error: back off briefly and retry until deadline
        job.lastProbedAt = Date.now();
        console.warn(`[gemini-bridge] probeConv transient error on client #${clientId} conv=${job.convId}: ${msg}`);
        await sleepMux(mux, 1500);
      }
    }

    // Idle post-loop housekeeping on the single tab (only when queue & cloudJobs are completely empty)
    const sock = wsClients.get(clientId);
    const meta = clientMeta.get(clientId);
    if (sock && !sock.destroyed && mux.submitQueue.length === 0 && mux.cloudJobs.size === 0) {
      const nowMs = Date.now();
      mux.lastIdleAt = nowMs;
      const storeNow = readQuotaStore();
      const accRec = meta?.account ? (storeNow.accounts || {})[meta.account] : null;
      const checkedTs = accRec?.checkedAt ? Date.parse(accRec.checkedAt) : 0;
      const quotaStale = !checkedTs || (nowMs - checkedTs >= 1800000);
      const quotaDue =
        VM_ENABLED &&
        (mux.forceQuotaRefresh ||
          mux.completedSinceQuota >= QUOTA_REFRESH_EVERY ||
          (mux.completedSinceQuota > 0 && (quotaStale || nowMs - mux.lastQuotaAt >= QUOTA_REFRESH_INTERVAL_MS)));
      if (quotaDue) {
        mux.forceQuotaRefresh = false;
        mux.completedSinceQuota = 0;
        mux.lastQuotaAt = nowMs;
        await withQuotaRefreshLock(async () => {
          if (mux.submitQueue.length > 0 || mux.cloudJobs.size > 0) return;
          const liveSock = wsClients.get(clientId);
          if (!liveSock || liveSock.destroyed) return;
          try {
            const usage = await callClient(liveSock, 'getUsage', { refresh: true, parkAfter: IDLE_PARK_MS > 0 }, 35000);
            if (IDLE_PARK_MS > 0) mux.parked = true;
            saveQuotaRecords([{ clientId, ok: true, ...usage }]);
            const a5 = usage?.fiveHour?.availablePercent;
            const awk = usage?.weekly?.availablePercent;
            console.log(
              `[gemini-bridge] Refreshed hot quota for client #${clientId} (${meta?.account || usage?.account || 'unknown'}): 5h=${a5 ?? '?'}% wk=${awk ?? '?'}%`,
            );
            if (typeof a5 === 'number' && typeof awk === 'number' && isQuotaLow(a5, awk)) {
              console.log(
                `[gemini-bridge] Hot slot acct${meta?.slot || '?'} (${meta?.account || ''}) reached low-quota threshold (5h=${a5}%, wk=${awk}%); will hot-swap on next dispatch`,
              );
            }
          } catch (err) {
            console.warn(`[gemini-bridge] Periodic getUsage warning on client #${clientId}:`, err?.message || err);
          }
        });
      } else if (IDLE_PARK_MS > 0) {
        // Park straight to about:blank once idle to reclaim ~500MB Angular SPA heap immediately
        mux.parked = true;
        await callClient(sock, 'parkIdle', {}, 12000).catch(() => { mux.parked = false; });
      } else {
        await callClient(sock, 'resetToBlank', {}, 15000).catch(() => {});
      }
    }
  } finally {
    mux.pumpRunning = false;
    if ((mux.submitQueue.length > 0 || mux.cloudJobs.size > 0) && wsClients.has(clientId)) {
      setTimeout(() => pumpClientMux(clientId), 50);
    }
  }
}

function runSingleTabCloudJob(clientId, params, timeoutMs = 180000) {
  const mux = getClientMux(clientId);
  return new Promise((resolve, reject) => {
    mux.submitQueue.push({
      params,
      timeoutMs,
      deadline: Date.now() + timeoutMs,
      resolve,
      reject,
    });
    wakeMux(mux);
    pumpClientMux(clientId);
  });
}

async function callExtension(action, params = {}, timeoutMs = 180000) {
  if (wsClients.size === 0 && !(VM_ENABLED && (action === 'sendPrompt' || action === 'newChat'))) {
    throw new Error('Chrome extension is not connected to gemini-bridge. Reload the extension in chrome://extensions/ and ensure Chrome is open.');
  }
  if (action === 'listTabs') {
    return { tabs: await listAllTabs() };
  }
  const trackBusy = action === 'sendPrompt' || action === 'newChat';
  let targetSocket = null;
  let resolvedClientId = null;
  let releaseReservation = null;

  try {
    if (params.clientId !== undefined && params.clientId !== null) {
      const cid = Number(params.clientId);
      if (!wsClients.has(cid)) {
        throw new Error(`Extension client #${params.clientId} is not connected`);
      }
      resolvedClientId = cid;
      targetSocket = wsClients.get(resolvedClientId);
    } else if ((action === 'newChat' || (action === 'sendPrompt' && params.newChat)) && params.tabId === undefined && !params.conv) {
      const picked = await pickClientForNewChat(params.account, trackBusy, params._excludeSlots instanceof Set ? params._excludeSlots : null);
      targetSocket = picked.sock;
      resolvedClientId = picked.clientId;
      if (picked.reserved) {
        releaseReservation = picked.release;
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
          if (!targetSocket && VM_ENABLED) {
            loadVmSlotMetadata();
            const slot = vmAccountToSlot.get(String(targetAccount).toLowerCase());
            if (slot) {
              const st = vmSlotStats.get(slot);
              const currentLive = findLiveClientForVmSlot(slot);
              const currentInFlight = (currentLive?.meta?.inFlight || 0) + (st?.reserved || 0);
              if (trackBusy && currentInFlight >= MAX_IN_FLIGHT_PER_CLIENT) {
                throw new Error(
                  `GEMINI_CLIENTS_BUSY: VM slot acct${slot} (${targetAccount}) is at capacity (inFlight=${currentInFlight}/${MAX_IN_FLIGHT_PER_CLIENT})`,
                );
              }
              if (st) st.reserved += 1;
              try {
                const woken = await ensureVmSlotOnline(slot);
                resolvedClientId = woken.clientId;
                targetSocket = woken.sock;
                if (trackBusy) {
                  releaseReservation = reserveClientSlot(resolvedClientId);
                }
                if (st) {
                  st.lastDispatchedAt = Date.now();
                  saveVmSlotStats();
                }
                console.log(`[gemini-bridge] Woke sleeping VM slot acct${slot} (${targetAccount}) for conv ${convId}`);
              } finally {
                if (st) st.reserved = Math.max(0, st.reserved - 1);
              }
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
    if (trackBusy && !releaseReservation && resolvedClientId !== null) {
      releaseReservation = reserveClientSlot(resolvedClientId);
    }
    const result = (SINGLE_TAB_MUX && action === 'sendPrompt' && resolvedClientId !== null)
      ? await runSingleTabCloudJob(resolvedClientId, params, timeoutMs)
      : await callClient(targetSocket, action, params, timeoutMs);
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
  } finally {
    if (releaseReservation) {
      releaseReservation();
    }
  }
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
      let liveClients = 0;
      let busyClients = 0;
      let inFlightTotal = 0;
      const now = Date.now();
      for (const [cid, sock] of wsClients.entries()) {
        if (!sock || sock.destroyed) continue;
        const meta = clientMeta.get(cid);
        if (meta && now - meta.lastSeenAt > WS_ZOMBIE_TIMEOUT_MS) continue;
        liveClients += 1;
        const inf = meta?.inFlight || 0;
        if (inf > 0) busyClients += 1;
        inFlightTotal += inf;
      }
      const vmSummary = VM_ENABLED ? getVmSlotsSummary() : null;
      const vmReserved = vmSummary ? vmSummary.reduce((acc, s) => acc + (s.inFlight > 0 && !s.online ? 1 : 0), 0) : 0;
      const effectiveBusy = busyClients + vmReserved;
      const maxConcurrency = VM_ENABLED
        ? VM_MAX_ACTIVE * MAX_IN_FLIGHT_PER_CLIENT
        : liveClients * MAX_IN_FLIGHT_PER_CLIENT;
      const vmInFlightTotal = vmSummary ? vmSummary.reduce((acc, s) => acc + (s.inFlight || 0), 0) : inFlightTotal;
      const effectiveInFlight = VM_ENABLED ? Math.max(inFlightTotal, vmInFlightTotal) : inFlightTotal;
      const memAvailableMB = VM_ENABLED ? readMemAvailableMb() : 9999;
      const hostLoad1 = VM_ENABLED ? readHostLoad1() : 0;
      const memoryConstrained = VM_ENABLED && liveClients === 0 && memAvailableMB < VM_MIN_FREE_MEM_MB;
      const loadConstrained = VM_ENABLED && liveClients === 0 && VM_MAX_HOST_LOAD > 0 && hostLoad1 >= VM_MAX_HOST_LOAD;
      const hostConstrained = memoryConstrained || loadConstrained;
      const effectiveIdle = hostConstrained ? 0 : Math.max(0, maxConcurrency - effectiveInFlight);
      const muxStats = getMuxStats();
      return json(res, 200, {
        ok: true,
        instanceId: INSTANCE_ID,
        extensionConnected: liveClients > 0 || (VM_ENABLED && VM_SLOTS.length > 0),
        clients: VM_ENABLED ? VM_SLOTS.length : liveClients,
        liveClients,
        busyClients: effectiveBusy,
        idleClients: effectiveIdle,
        inFlight: effectiveInFlight,
        maxInFlightPerClient: MAX_IN_FLIGHT_PER_CLIENT,
        maxConcurrency,
        singleTabMux: SINGLE_TAB_MUX,
        activeCloudJobs: muxStats.activeCloudJobs,
        queuedSubmits: muxStats.queuedSubmits,
        avgLatencyMs: rollingLatencyMs || null,
        port: PORT,
        ...(VM_ENABLED ? {
          vmSlots: VM_SLOTS.length,
          vmMaxActive: VM_MAX_ACTIVE,
          vmHardMax: VM_HARD_MAX,
          vmIdleSleepMs: VM_IDLE_SLEEP_MS,
          vmMinFreeMemMB: VM_MIN_FREE_MEM_MB,
          vmEmergencyMemMB: VM_EMERGENCY_MEM_MB,
          vmMaxHostLoad: VM_MAX_HOST_LOAD,
          hotRotateMin5h: HOT_ROTATE_MIN_5H,
          hotRotateMinWk: HOT_ROTATE_MIN_WK,
          memAvailableMB,
          hostLoad1,
          hostConstrained,
          vmSlotsStatus: vmSummary,
        } : {}),
      });
    }

    if (req.method === 'GET' && url.pathname === '/vm/slots') {
      return json(res, 200, { ok: true, enabled: VM_ENABLED, maxActive: VM_MAX_ACTIVE, hardMax: VM_HARD_MAX, slots: getVmSlotsSummary() });
    }

    if (req.method === 'POST' && url.pathname === '/vm/wake') {
      const body = await readJsonBody(req);
      const slot = Number(body.slot);
      if (!VM_SLOTS.includes(slot)) {
        return json(res, 400, { ok: false, error: `Invalid VM slot: ${body.slot}` });
      }
      const woken = await ensureVmSlotOnline(slot);
      return json(res, 200, { ok: true, slot, clientId: woken.clientId, account: woken.meta.account || null, slots: getVmSlotsSummary() });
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
      const normalized = normalizeSendResponse(data);
      return json(res, 200, { ok: true, ...normalized }, origin);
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
      const normalized = normalizeSendResponse(data);
      return json(res, 200, { ok: true, ...normalized }, origin);
    }

    if (req.method === 'POST' && url.pathname === '/close-tab') {
      const body = await readJsonBody(req);
      const data = await callExtension('closeTab', body, 15000);
      return json(res, 200, { ok: true, ...data }, origin);
    }

    if (req.method === 'POST' && url.pathname === '/send') {
      const sendStartedAt = Date.now();
      const body = await readJsonBody(req);
      if (!body.prompt || typeof body.prompt !== 'string') {
        return json(res, 400, { ok: false, error: 'Missing required string field: prompt' }, origin);
      }
      const requestedTimeout = Number(body.timeoutMs || 180000);
      const timeoutMs = Number.isFinite(requestedTimeout) && requestedTimeout > 0
        ? Math.min(requestedTimeout, 900000)
        : 180000;
      let data;
      const busyDeadline = Date.now() + BUSY_WAIT_MS;
      let taskLimitRetried = false;
      let unmountedToolRetried = false;
      const excludeSlots = new Set();
      while (true) {
        try {
          const sendParams = excludeSlots.size > 0
            ? { ...body, timeoutMs, _excludeSlots: excludeSlots }
            : { ...body, timeoutMs };
          data = await callExtension('sendPrompt', sendParams, timeoutMs + 15000);
          if (
            VM_ENABLED &&
            body.newChat &&
            !body.account &&
            !unmountedToolRetried &&
            isUnmountedRmcReply(data?.reply, body)
          ) {
            unmountedToolRetried = true;
            const failedAcc = String(data?.account || '').toLowerCase();
            const failedSlot = failedAcc ? vmAccountToSlot.get(failedAcc) : null;
            if (failedSlot) excludeSlots.add(failedSlot);
            console.warn(
              `[gemini-bridge] Unmounted Rmc tool detected in reply from ${data?.account || 'unknown'} (slot=${failedSlot || '?'}, chat=${data?.chatId || '?'}); retrying once on alternate account`,
            );
            continue;
          }
          break;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.includes('GEMINI_CLIENTS_BUSY') && Date.now() < busyDeadline) {
            await new Promise((r) => setTimeout(r, 400));
            continue;
          }
          if (VM_ENABLED && msg.includes('GEMINI_TASK_LIMIT') && body.newChat && !body.account && !taskLimitRetried) {
            taskLimitRetried = true;
            // Mark recently dispatched online slot with highest inFlight/lastUsed in cooldown and retry once
            const nowMs = Date.now();
            const liveSlots = getVmSlotsSummary().filter((x) => x.online).sort((a, b) => (b.lastDispatchedAt || 0) - (a.lastDispatchedAt || 0));
            if (liveSlots.length > 0) {
              vmSlotTaskLimitUntil.set(liveSlots[0].slot, nowMs + TASK_LIMIT_COOLDOWN_MS);
              console.warn(`[gemini-bridge] GEMINI_TASK_LIMIT on acct${liveSlots[0].slot}; cooling down ${TASK_LIMIT_COOLDOWN_MS}ms and rerouting once`);
            }
            continue;
          }
          throw err;
        }
      }
      recordBridgeLatency(Date.now() - sendStartedAt);
      const normalized = normalizeSendResponse(data);
      return json(res, 200, { ok: true, ...normalized }, origin);
    }

    return json(res, 404, { ok: false, error: `Not found: ${req.method} ${url.pathname}` }, origin);
  } catch (err) {
    const info = classifyBridgeError(err);
    const payload = { ok: false, errorCode: info.errorCode, error: info.error };
    if (info.retryable) payload.retryable = true;
    return json(res, info.status, payload, origin);
  }
});

server.requestTimeout = 0;
server.timeout = 0;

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

if (VM_ENABLED) {
  setInterval(() => {
    withVmSlotLock(async () => {
      const running = await getRunningVmSlotsFromSystem();
      if (running.length === 0) return;
      const nowMs = Date.now();
      const memAvail = readMemAvailableMb();
      if (memAvail < VM_EMERGENCY_MEM_MB) {
        const idleSlots = running
          .map((slot) => {
            const live = findLiveClientForVmSlot(slot);
            const st = vmSlotStats.get(slot) || { dispatchCount: 0, lastDispatchedAt: 0, reserved: 0 };
            const busy = (live?.meta?.inFlight || 0) + (st.reserved || 0);
            return { slot, busy, lastAt: vmSlotLastActiveAt.get(slot) || st.lastDispatchedAt || 0 };
          })
          .filter((x) => x.busy === 0)
          .sort((a, b) => a.lastAt - b.lastAt);
        if (idleSlots.length > 0) {
          const victim = idleSlots[0].slot;
          console.warn(`[gemini-bridge] Emergency memory relief (memAvail=${memAvail}MB < ${VM_EMERGENCY_MEM_MB}MB): stopping idle acct${victim}`);
          await execFileAsync(VM_ACCT_BIN, ['stop', String(victim)], { timeout: 20000 }).catch(() => {});
          vmSlotLastActiveAt.delete(victim);
          return;
        }
      }
      if (IDLE_PARK_MS > 0 && SINGLE_TAB_MUX) {
        for (const slot of running) {
          const live = findLiveClientForVmSlot(slot);
          if (!live || !live.sock || live.sock.destroyed) continue;
          const st = vmSlotStats.get(slot) || { dispatchCount: 0, lastDispatchedAt: 0, reserved: 0 };
          const busy = (live.meta?.inFlight || 0) + (st.reserved || 0);
          if (busy > 0) continue;
          const mux = getClientMux(live.clientId);
          if (mux.parked || mux.pumpRunning || mux.submitQueue.length > 0 || mux.cloudJobs.size > 0) continue;
          const lastAt = Math.max(vmSlotLastActiveAt.get(slot) || 0, mux.lastIdleAt || 0, st.lastDispatchedAt || 0, live.meta?.lastDispatchedAt || 0);
          if (lastAt > 0 && nowMs - lastAt >= IDLE_PARK_MS) {
            mux.parked = true;
            callClient(live.sock, 'parkIdle', {}, 12000)
              .then(() => console.log(`[gemini-bridge] Parked idle VM slot acct${slot} (${live.meta?.account || ''}) to about:blank after ${Math.round((nowMs - lastAt) / 1000)}s idle`))
              .catch(() => { mux.parked = false; });
          }
        }
      }
      if (VM_IDLE_SLEEP_MS > 0) {
        for (const slot of running) {
          const live = findLiveClientForVmSlot(slot);
          const st = vmSlotStats.get(slot) || { dispatchCount: 0, lastDispatchedAt: 0, reserved: 0 };
          const busy = (live?.meta?.inFlight || 0) + (st.reserved || 0);
          if (busy > 0) {
            vmSlotLastActiveAt.set(slot, nowMs);
            continue;
          }
          const lastAt = Math.max(vmSlotLastActiveAt.get(slot) || 0, st.lastDispatchedAt || 0, live?.meta?.lastDispatchedAt || 0);
          if (lastAt > 0 && nowMs - lastAt >= VM_IDLE_SLEEP_MS) {
            console.log(`[gemini-bridge] Auto-sleeping idle VM slot acct${slot} after ${Math.round((nowMs - lastAt) / 1000)}s idle`);
            await execFileAsync(VM_ACCT_BIN, ['stop', String(slot)], { timeout: 20000 }).catch(() => {});
            vmSlotLastActiveAt.delete(slot);
          }
        }
      }
    }).catch((err) => {
      console.warn('[gemini-bridge] VM housekeeping error:', err?.message || err);
    });
  }, 20000).unref();
}

server.listen(PORT, HOST, () => {
  console.log(`[gemini-bridge] Listening on http://${HOST}:${PORT} (ws://${HOST}:${PORT}/ws)`);
});
