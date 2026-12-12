import { createLogger } from '@extension/shared/lib/logger';

const logger = createLogger('GeminiBridge');

const DEFAULT_BRIDGE_WS_URL = 'ws://127.0.0.1:3399/ws';
const KEEPALIVE_ALARM = 'gemini-bridge-keepalive';
const GEMINI_URL_PATTERNS = ['https://gemini.google.com/*', 'https://*.gemini.google.com/*'];
const GEMINI_APP_URL = 'https://gemini.google.com/app';
const GEMINI_USAGE_URL = 'https://gemini.google.com/usage';
const BLANK_APP_TTL_MS = 20 * 60 * 1000;

let ws: WebSocket | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let pingTimer: ReturnType<typeof setInterval> | null = null;
let reconnectDelayMs = 2000;
let initialized = false;
let lastBlankLoadedAt = Date.now();
let submitLockChain: Promise<unknown> = Promise.resolve();

interface BridgeRequest {
  id: string;
  action: string;
  params?: Record<string, any>;
}

function withSubmitLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = submitLockChain.then(fn, fn);
  submitLockChain = next.catch(() => {});
  return next;
}

function isBlankAppUrl(url?: string): boolean {
  if (!url) return false;
  try {
    const pathname = new URL(url).pathname.replace(/\/+$/, '');
    return pathname === '/app' || /^\/u\/\d+\/app$/.test(pathname);
  } catch {
    return false;
  }
}

function sendReply(id: string, ok: boolean, data?: any, error?: string): void {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify({ id, ok, data, error }));
}

async function queryGeminiTabs(): Promise<chrome.tabs.Tab[]> {
  return chrome.tabs.query({ url: GEMINI_URL_PATTERNS });
}

async function waitForTabReady(tabId: number, timeoutMs = 60000): Promise<chrome.tabs.Tab> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const tab = await chrome.tabs.get(tabId);
    if (tab.status === 'complete') {
      try {
        const pong = await chrome.tabs.sendMessage(tabId, { type: 'gemini-bridge:ping' });
        if (pong?.ok) return tab;
      } catch {
        // Content script not ready yet
      }
    }
    await new Promise(r => setTimeout(r, 350));
  }
  throw new Error(`Timed out waiting for Gemini tab ${tabId} to load`);
}

async function ensureSingleTab(): Promise<chrome.tabs.Tab> {
  const allTabs = await chrome.tabs.query({});
  const gemTabs = allTabs.filter(t => Boolean(t?.url && /^https:\/\/(?:[^/]+\.)?gemini\.google\.com\//i.test(t.url)));
  const pool = gemTabs.length > 0 ? gemTabs : allTabs;
  if (pool.length === 0) {
    const created = await chrome.tabs.create({ url: GEMINI_APP_URL, active: true });
    if (!created.id) throw new Error('Failed to create Gemini tab');
    lastBlankLoadedAt = Date.now();
    return waitForTabReady(created.id, 60000);
  }
  const primary = pool.find(t => t.active) ?? pool[0];
  for (const tab of allTabs) {
    if (tab.id && tab.id !== primary.id) {
      void chrome.tabs.remove(tab.id).catch(() => {});
    }
  }
  return primary;
}

async function navSingleTab(
  targetUrl: string,
  opts: { forceReload?: boolean; matchConv?: string; loadTimeoutMs?: number } = {},
): Promise<chrome.tabs.Tab> {
  const tab = await ensureSingleTab();
  if (!tab.id) throw new Error('Primary browser tab has no id');
  const isTargetBlank = targetUrl === GEMINI_APP_URL;
  const blankFresh = Date.now() - lastBlankLoadedAt < BLANK_APP_TTL_MS;

  if (!opts.forceReload && tab.status === 'complete') {
    if (isTargetBlank && blankFresh && isBlankAppUrl(tab.url)) {
      try {
        const ping = await chrome.tabs.sendMessage(tab.id, { type: 'gemini-bridge:ping' });
        if (ping?.ok && ping.isBlank === true) return tab;
      } catch {
        // Fall through to full navigation
      }
    } else if (!isTargetBlank && opts.matchConv && tab.url && tab.url.includes(opts.matchConv)) {
      try {
        const ping = await chrome.tabs.sendMessage(tab.id, { type: 'gemini-bridge:ping' });
        if (ping?.ok) return tab;
      } catch {
        // Fall through to full navigation
      }
    }
  }

  await chrome.tabs.update(tab.id, { url: targetUrl, active: true });
  const loaded = await waitForTabReady(tab.id, opts.loadTimeoutMs ?? 60000);
  if (isTargetBlank) lastBlankLoadedAt = Date.now();
  await new Promise(r => setTimeout(r, 220 + Math.floor(Math.random() * 180)));
  return loaded;
}

async function resolveTargetTab(tabId?: number, conv?: string): Promise<chrome.tabs.Tab> {
  if (typeof tabId === 'number' && !Number.isNaN(tabId)) {
    const tab = await chrome.tabs.get(tabId);
    if (!tab || !tab.id) throw new Error(`Tab ${tabId} not found`);
    return tab;
  }
  const tabs = await queryGeminiTabs();
  if (conv) {
    const targetUrl = conv.startsWith('http') ? conv : `${GEMINI_APP_URL}/${conv.replace(/^\/+/, '')}`;
    const match = tabs.find(t => t.url && (t.url === targetUrl || t.url.includes(conv)));
    if (match?.id) return match;
    const created = await chrome.tabs.create({ url: targetUrl, active: true });
    if (!created.id) throw new Error('Failed to create Gemini tab');
    return waitForTabReady(created.id);
  }
  if (tabs.length === 0) {
    throw new Error('No open gemini.google.com tab found. Open Gemini in Chrome or pass --new.');
  }
  const active = tabs.find(t => t.active) ?? tabs[0];
  if (!active.id) throw new Error('Target Gemini tab has no id');
  return active;
}

async function openOrNavigateNewChat(tabId?: number): Promise<chrome.tabs.Tab> {
  if (typeof tabId === 'number' && !Number.isNaN(tabId)) {
    await chrome.tabs.update(tabId, { url: GEMINI_APP_URL, active: true });
    const ready = await waitForTabReady(tabId);
    await new Promise(r => setTimeout(r, 450 + Math.floor(Math.random() * 450)));
    return ready;
  }
  const created = await chrome.tabs.create({ url: GEMINI_APP_URL, active: true });
  if (!created.id) throw new Error('Failed to create Gemini tab');
  try {
    const ready = await waitForTabReady(created.id, 60000);
    await new Promise(r => setTimeout(r, 450 + Math.floor(Math.random() * 450)));
    return ready;
  } catch (err) {
    void chrome.tabs.remove(created.id).catch(() => {});
    throw err;
  }
}

async function handleAction(action: string, params: Record<string, any> = {}): Promise<any> {
  if (action === 'submitDetached') {
    return withSubmitLock(async () => {
      const isNew = Boolean(params.newChat);
      const convStr = params.conv ? String(params.conv) : '';
      const targetUrl = isNew
        ? GEMINI_APP_URL
        : convStr
          ? convStr.startsWith('http')
            ? convStr
            : `${GEMINI_APP_URL}/${convStr.replace(/^\/+/, '')}`
          : GEMINI_APP_URL;
      const tab = await navSingleTab(targetUrl, { matchConv: isNew ? '' : convStr });
      await chrome.tabs.update(tab.id!, { active: true }).catch(() => {});
      const resp = await chrome.tabs.sendMessage(tab.id!, {
        type: 'gemini-bridge:submit-detached',
        payload: {
          prompt: params.prompt,
          conv: isNew ? '' : convStr,
          convWaitMs: params.convWaitMs ?? 18000,
          minConfirmMs: params.minConfirmMs ?? 1500,
          model: params.model !== undefined ? params.model : 'neon',
          mode: params.mode ?? (isNew ? 'task' : undefined),
          tools: Array.isArray(params.tools) ? params.tools : ['Rmc', 'Chatgpt Session Ops'],
        },
      });
      if (!resp?.ok) throw new Error(resp?.error || 'Failed to submit detached prompt to Gemini');
      return { tabId: tab.id, ...resp.data };
    });
  }

  if (action === 'probeConv') {
    return withSubmitLock(async () => {
      if (!params.conv) throw new Error('Missing conv for probeConv');
      const convStr = String(params.conv);
      const targetUrl = convStr.startsWith('http') ? convStr : `${GEMINI_APP_URL}/${convStr.replace(/^\/+/, '')}`;
      const tab = await navSingleTab(targetUrl, { matchConv: convStr });
      await chrome.tabs.update(tab.id!, { active: true }).catch(() => {});
      const resp = await chrome.tabs.sendMessage(tab.id!, {
        type: 'gemini-bridge:probe-conv',
        payload: {
          prevModelCount: Number(params.prevModelCount || 0),
          prevModelText: typeof params.prevModelText === 'string' ? params.prevModelText : '',
          watchMs: Number(params.watchMs || 3500),
          hydrateMs: Number(params.hydrateMs || 10000),
        },
      });
      if (!resp?.ok) throw new Error(resp?.error || 'Failed to probe Gemini conversation');
      return { tabId: tab.id, ...resp.data };
    });
  }

  if (action === 'resetToBlank') {
    return withSubmitLock(async () => {
      const tab = await navSingleTab(GEMINI_APP_URL);
      return { tabId: tab.id, url: tab.url || GEMINI_APP_URL };
    });
  }

  if (action === 'parkIdle') {
    return withSubmitLock(async () => {
      const tab = await ensureSingleTab();
      if (tab.id && tab.url !== 'about:blank') {
        await chrome.tabs.update(tab.id, { url: 'about:blank', active: true }).catch(() => {});
      }
      lastBlankLoadedAt = 0;
      return { tabId: tab.id, url: 'about:blank', parked: true };
    });
  }

  if (action === 'listTabs') {
    const tabs = await queryGeminiTabs();
    return tabs.map(t => ({
      tabId: t.id,
      windowId: t.windowId,
      active: Boolean(t.active),
      status: t.status,
      title: t.title || '',
      url: t.url || '',
    }));
  }

  if (action === 'newChat') {
    if (params.singleTab !== false) {
      return withSubmitLock(async () => {
        const tab = await navSingleTab(GEMINI_APP_URL);
        return { tabId: tab.id, url: tab.url || '', title: tab.title || '' };
      });
    }
    const tab = await openOrNavigateNewChat(params.tabId);
    return { tabId: tab.id, url: tab.url || '', title: tab.title || '' };
  }

  if (action === 'getMessages' || action === 'getState') {
    return withSubmitLock(async () => {
      const convStr = params.conv ? String(params.conv) : '';
      const targetUrl = convStr
        ? convStr.startsWith('http')
          ? convStr
          : `${GEMINI_APP_URL}/${convStr.replace(/^\/+/, '')}`
        : null;
      const tab = targetUrl
        ? await navSingleTab(targetUrl, { matchConv: convStr })
        : typeof params.tabId === 'number'
          ? await resolveTargetTab(params.tabId)
          : await ensureSingleTab();
      const msgType = action === 'getState' ? 'gemini-bridge:get-state' : 'gemini-bridge:get-messages';
      const res = await chrome.tabs.sendMessage(tab.id!, { type: msgType });
      if (!res?.ok) throw new Error(res?.error || 'Failed to read Gemini messages');
      return { tabId: tab.id, ...res.data };
    });
  }

  if (action === 'getUsage') {
    return withSubmitLock(async () => {
      const tab = await navSingleTab(GEMINI_USAGE_URL, {
        forceReload: params.refresh === true,
        loadTimeoutMs: 20000,
      });
      try {
        const res = await chrome.tabs.sendMessage(tab.id!, {
          type: 'gemini-bridge:get-usage',
          payload: { timeoutMs: params.timeoutMs ?? 15000 },
        });
        if (!res?.ok) throw new Error(res?.error || 'Failed to read Gemini usage');
        return { tabId: tab.id, ...res.data };
      } finally {
        const afterUrl = params.parkAfter === true ? 'about:blank' : params.returnToApp !== false ? GEMINI_APP_URL : null;
        if (afterUrl && tab.id) {
          await chrome.tabs.update(tab.id, { url: afterUrl, active: true }).catch(() => {});
          if (afterUrl === 'about:blank') lastBlankLoadedAt = 0;
        }
      }
    });
  }

  if (action === 'closeTab') {
    const tabId = Number(params.tabId);
    if (!tabId || Number.isNaN(tabId)) throw new Error('Missing valid tabId');
    await chrome.tabs.remove(tabId);
    return { closed: true, tabId };
  }

  if (action === 'sendPrompt') {
    const openedNew = Boolean(params.newChat);
    let openedForConv = false;
    let tab: chrome.tabs.Tab;
    if (openedNew) {
      tab = await openOrNavigateNewChat(params.tabId);
    } else {
      const beforeTabs = await queryGeminiTabs();
      tab = await resolveTargetTab(params.tabId, params.conv);
      openedForConv = !beforeTabs.some(t => t.id === tab.id);
    }

    try {
      const res = await chrome.tabs.sendMessage(tab.id!, {
        type: 'gemini-bridge:send-prompt',
        payload: {
          prompt: params.prompt,
          wait: params.wait !== false,
          timeoutMs: params.timeoutMs ?? 180000,
          model: params.model !== undefined ? params.model : 'neon',
          mode: params.mode ?? (params.newChat ? 'task' : undefined),
          tools: Array.isArray(params.tools) ? params.tools : ['Rmc', 'Chatgpt Session Ops'],
        },
      });
      if (!res?.ok) throw new Error(res?.error || 'Failed to send prompt to Gemini');
      const shouldClose =
        params.wait !== false &&
        (params.closeAfter === true || (params.closeAfter !== false && (openedNew || openedForConv)));
      if (shouldClose && tab.id) {
        void chrome.tabs.remove(tab.id).catch(() => {});
      }
      return { tabId: tab.id, closed: shouldClose, ...res.data };
    } catch (err) {
      if ((openedNew || openedForConv) && tab.id) {
        void chrome.tabs.remove(tab.id).catch(() => {});
      }
      throw err;
    }
  }

  throw new Error(`Unknown bridge action: ${action}`);
}

function scheduleReconnect(): void {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void connectBridge();
  }, reconnectDelayMs);
  reconnectDelayMs = Math.min(reconnectDelayMs * 1.5, 10000);
}

async function resolveBridgeWsUrl(): Promise<string> {
  try {
    const stored = await chrome.storage.local.get('geminiBridgeWsUrl');
    const candidate = typeof stored?.geminiBridgeWsUrl === 'string' ? stored.geminiBridgeWsUrl.trim() : '';
    if (/^wss?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\//i.test(candidate)) {
      return candidate;
    }
  } catch {
    // Ignore storage read errors and use default
  }
  return DEFAULT_BRIDGE_WS_URL;
}

export async function connectBridge(): Promise<void> {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }

  try {
    const wsUrl = await resolveBridgeWsUrl();
    const socket = new WebSocket(wsUrl);
    ws = socket;

    socket.addEventListener('open', () => {
      reconnectDelayMs = 2000;
      logger.debug('Connected to local gemini-bridge');
      if (pingTimer) clearInterval(pingTimer);
      pingTimer = setInterval(() => {
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'ping', ts: Date.now() }));
        }
      }, 20000);
    });

    socket.addEventListener('message', event => {
      let msg: BridgeRequest | any;
      try {
        msg = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (msg.type === 'pong' || !msg.id || !msg.action) return;

      handleAction(msg.action, msg.params)
        .then(data => sendReply(msg.id, true, data))
        .catch(err => sendReply(msg.id, false, undefined, err instanceof Error ? err.message : String(err)));
    });

    const onCloseOrError = () => {
      if (pingTimer) {
        clearInterval(pingTimer);
        pingTimer = null;
      }
      if (ws === socket) ws = null;
      scheduleReconnect();
    };

    socket.addEventListener('close', onCloseOrError);
    socket.addEventListener('error', onCloseOrError);
  } catch {
    scheduleReconnect();
  }
}

export function initGeminiBridge(): void {
  if (initialized) return;
  initialized = true;

  void connectBridge();

  chrome.alarms.get(KEEPALIVE_ALARM).then(a => {
    if (!a) void chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 1 });
  });
  chrome.alarms.onAlarm.addListener(a => {
    if (a.name === KEEPALIVE_ALARM) void connectBridge();
  });
}
