import { createLogger } from '@extension/shared/lib/logger';

const logger = createLogger('GeminiBridge');

const BRIDGE_WS_URL = 'ws://127.0.0.1:3399/ws';
const KEEPALIVE_ALARM = 'gemini-bridge-keepalive';
const GEMINI_URL_PATTERNS = ['https://gemini.google.com/*', 'https://*.gemini.google.com/*'];
const GEMINI_APP_URL = 'https://gemini.google.com/app';
const GEMINI_USAGE_URL = 'https://gemini.google.com/usage';

let ws: WebSocket | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let pingTimer: ReturnType<typeof setInterval> | null = null;
let reconnectDelayMs = 2000;
let initialized = false;

interface BridgeRequest {
  id: string;
  action: string;
  params?: Record<string, any>;
}

function sendReply(id: string, ok: boolean, data?: any, error?: string): void {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify({ id, ok, data, error }));
}

async function queryGeminiTabs(): Promise<chrome.tabs.Tab[]> {
  return chrome.tabs.query({ url: GEMINI_URL_PATTERNS });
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
  if (action === 'listTabs') {
    const tabs = await queryGeminiTabs();
    return {
      tabs: tabs.map(t => ({
        id: t.id,
        windowId: t.windowId,
        active: t.active,
        title: t.title || '',
        url: t.url || '',
      })),
    };
  }

  if (action === 'newChat') {
    const tab = await openOrNavigateNewChat(params.tabId);
    return { tabId: tab.id, url: tab.url || '', title: tab.title || '' };
  }

  if (action === 'getMessages' || action === 'getState') {
    const tab = await resolveTargetTab(params.tabId, params.conv);
    const msgType = action === 'getState' ? 'gemini-bridge:get-state' : 'gemini-bridge:get-messages';
    const res = await chrome.tabs.sendMessage(tab.id!, { type: msgType });
    if (!res?.ok) throw new Error(res?.error || 'Failed to read Gemini messages');
    return { tabId: tab.id, ...res.data };
  }

  if (action === 'getUsage') {
    const refresh = params.refresh === true;
    const tabs = await queryGeminiTabs();
    const existing = tabs.find(t => t.url && /\/(?:u\/\d+\/)?usage\/?(?:[?#]|$)/.test(t.url));
    let targetTabId: number;

    if (existing?.id) {
      targetTabId = existing.id;
      if (refresh) {
        await chrome.tabs.reload(targetTabId);
        await new Promise(r => setTimeout(r, 600));
      }
      await waitForTabReady(targetTabId, 25000);
    } else {
      const created = await chrome.tabs.create({ url: GEMINI_USAGE_URL, active: true });
      if (!created.id) throw new Error('Failed to open Gemini usage tab');
      targetTabId = created.id;
      await waitForTabReady(targetTabId, 30000);
    }

    const res = await chrome.tabs.sendMessage(targetTabId, {
      type: 'gemini-bridge:get-usage',
      payload: { timeoutMs: params.timeoutMs ?? 15000 },
    });
    if (!res?.ok) throw new Error(res?.error || 'Failed to read Gemini usage');
    return { tabId: targetTabId, ...res.data };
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
      const shouldClose = params.wait !== false && (params.closeAfter === true || (params.closeAfter !== false && (openedNew || openedForConv)));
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
    connectBridge();
  }, reconnectDelayMs);
  reconnectDelayMs = Math.min(reconnectDelayMs * 1.5, 10000);
}

export function connectBridge(): void {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }

  try {
    const socket = new WebSocket(BRIDGE_WS_URL);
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

  connectBridge();

  chrome.alarms.get(KEEPALIVE_ALARM).then(a => {
    if (!a) void chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 1 });
  });
  chrome.alarms.onAlarm.addListener(a => {
    if (a.name === KEEPALIVE_ALARM) connectBridge();
  });
}
