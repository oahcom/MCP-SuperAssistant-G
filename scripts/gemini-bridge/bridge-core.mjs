const RESERVED_CHAT_ID_SEGMENTS = new Set(['app', 'new', 'usage', 'settings', 'gems', 'gem']);

export function parsePositiveInt(raw, fallback, min = 1, max = Number.POSITIVE_INFINITY) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1) return fallback;
  const floored = Math.floor(n);
  const lower = Number.isFinite(min) && min >= 1 ? Math.floor(min) : 1;
  const upper = Number.isFinite(max) && max >= lower ? Math.floor(max) : Number.POSITIVE_INFINITY;
  return Math.min(upper, Math.max(lower, floored));
}

export function resolveWsTimingConfig(env = typeof process !== 'undefined' ? process.env : {}) {
  const source = env && typeof env === 'object' ? env : {};
  const pingIntervalMs = parsePositiveInt(source.GEMINI_WS_PING_INTERVAL_MS, 15000, 1000, 60000);
  const minZombieMs = Math.max(pingIntervalMs * 2, 30000);
  const rawZombie = parsePositiveInt(source.GEMINI_WS_ZOMBIE_TIMEOUT_MS, 120000);
  const zombieTimeoutMs = Math.max(minZombieMs, rawZombie);
  return { pingIntervalMs, zombieTimeoutMs };
}

export function extractChatId(urlOrId) {
  if (!urlOrId) return '';
  const raw = String(urlOrId).trim();
  if (!raw) return '';
  let pathname = raw;
  try {
    if (/^https?:\/\//i.test(raw)) {
      pathname = new URL(raw).pathname;
    } else {
      pathname = raw.split(/[?#]/)[0];
    }
  } catch {
    pathname = raw.split(/[?#]/)[0];
  }
  const segments = pathname.split('/').filter(Boolean);
  const appIdx = segments.findIndex((seg) => seg.toLowerCase() === 'app');
  if (appIdx !== -1 && appIdx + 1 < segments.length) {
    const candidate = segments[appIdx + 1];
    if (/^[A-Za-z0-9_-]+$/.test(candidate) && !RESERVED_CHAT_ID_SEGMENTS.has(candidate.toLowerCase())) {
      return candidate;
    }
  }
  return '';
}

export function sanitizeModelName(model) {
  if (model === null || model === undefined) return model ?? null;
  const lines = String(model)
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(/\bkeyboard_arrow_(?:down|up|left|right)\b/gi, '')
        .replace(/\bexpand_(?:more|less)\b/gi, '')
        .replace(/\barrow_drop_(?:down|up)\b/gi, '')
        .replace(/\bchevron_(?:left|right)\b/gi, '')
        .replace(/\bunfold_(?:more|less)\b/gi, '')
        .replace(/(?:^|\s+)(?:tune|auto_awesome|check_circle|more_vert|more_horiz)\s*$/gi, '')
        .replace(/\s+/g, ' ')
        .trim(),
    )
    .filter(Boolean);
  return lines[0] || '';
}

export function normalizeSendResponse(data) {
  if (!data || typeof data !== 'object') return data;
  const out = { ...data };
  let resolvedChatId = '';
  if (typeof out.chatId === 'string') {
    const trimmed = out.chatId.trim();
    if (trimmed) {
      const fromChatId = extractChatId(trimmed);
      if (fromChatId) {
        resolvedChatId = fromChatId;
      } else if (/^[A-Za-z0-9_-]+$/.test(trimmed) && !RESERVED_CHAT_ID_SEGMENTS.has(trimmed.toLowerCase())) {
        resolvedChatId = trimmed;
      }
    }
  }
  if (!resolvedChatId && out.url) {
    resolvedChatId = extractChatId(out.url);
  }
  if (resolvedChatId) {
    out.chatId = resolvedChatId;
  }
  if (typeof out.model === 'string') {
    out.model = sanitizeModelName(out.model);
  }
  return out;
}

export function classifyBridgeError(err) {
  const msg = err instanceof Error ? err.message : String(err);
  if (/GEMINI_TASK_LIMIT/i.test(msg)) {
    return { status: 503, errorCode: 'GEMINI_TASK_LIMIT', error: msg, retryable: true };
  }
  if (/GEMINI_ERROR_BANNER/i.test(msg)) {
    return { status: 503, errorCode: 'GEMINI_ERROR_BANNER', error: msg, retryable: true };
  }
  if (/GEMINI_CLIENTS_BUSY/i.test(msg)) {
    return { status: 503, errorCode: 'GEMINI_CLIENTS_BUSY', error: msg, retryable: true };
  }
  let errorCode = 'BRIDGE_ERROR';
  if (/No tab with id|Tab \d+ not found/i.test(msg)) errorCode = 'TAB_NOT_FOUND';
  else if (/Send button not found or remained disabled/i.test(msg)) errorCode = 'SEND_BUTTON_NOT_READY';
  else if (/Timeout waiting for extension action/i.test(msg)) errorCode = 'BRIDGE_ACTION_TIMEOUT';
  else if (/Timed out waiting for Gemini reply/i.test(msg)) errorCode = 'GEMINI_REPLY_TIMEOUT';
  else if (/not connected|disconnected/i.test(msg)) errorCode = 'EXTENSION_DISCONNECTED';
  return { status: 502, errorCode, error: msg, retryable: false };
}
