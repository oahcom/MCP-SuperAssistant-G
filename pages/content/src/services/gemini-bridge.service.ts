import { notifyGeminiSubmission } from '../render_prescript/src/provenance/geminiTurnGate';
import {
  ALWAYS_ALLOW_BTN_RE,
  ALLOW_BTN_RE,
  APPROVAL_FAST_GUARD_SELECTOR,
  DIALOG_CONFIRM_BTN_RE,
  FATAL_ERROR_BANNER_RE,
  createCompletionState,
  detectCurrentMode,
  detectErrorBanner,
  detectTaskLimitError,
  evaluateCompletionStep,
  extractButtonCleanText,
  extractChatId,
  extractTurns,
  findApprovalButtons,
  findEditor,
  findModeButtons,
  findModelPickerButton,
  findSendButton,
  findStopButton,
  getLatestModelInfo,
  getPageStateSnapshot,
  isModeButtonSelected,
  isVisible,
  type ApprovalTracker,
  type CompletionBaseline,
  type GeminiTurn,
} from './gemini-bridge-dom';
import { handleGetUsage, type GeminiUsageInfo, type QuotaWindow } from './gemini-bridge-usage';

export type { GeminiTurn, GeminiUsageInfo, QuotaWindow };

let listenerRegistered = false;
let bgAutoApproveTimer: ReturnType<typeof setInterval> | null = null;
const bgApprovalTracker = new WeakMap<HTMLElement, number>();

async function waitForEditor(timeoutMs = 15000): Promise<HTMLElement> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const editor = findEditor();
    if (editor) return editor;
    await new Promise(r => setTimeout(r, 250));
  }
  throw new Error('Gemini chat input editor not found on page');
}

async function waitUntilNotGenerating(timeoutMs = 30000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!findStopButton()) return;
    await new Promise(r => setTimeout(r, 300));
  }
  throw new Error('Gemini is currently generating another response');
}

function humanDelay(minMs: number, maxMs: number): Promise<void> {
  const ms = Math.floor(minMs + Math.random() * (maxMs - minMs));
  return new Promise(r => setTimeout(r, ms));
}

function humanClick(el: HTMLElement): void {
  try {
    el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  } catch {
    // ignore scroll errors on detached/fixed elements
  }
  const r = el.getBoundingClientRect();
  const clientX = Math.round(r.left + r.width * (0.3 + Math.random() * 0.4));
  const clientY = Math.round(r.top + r.height * (0.3 + Math.random() * 0.4));
  const opts: MouseEventInit = { bubbles: true, cancelable: true, view: window, clientX, clientY, button: 0 };
  el.dispatchEvent(new PointerEvent('pointerdown', { ...opts, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
  el.dispatchEvent(new MouseEvent('mousedown', opts));
  el.dispatchEvent(new PointerEvent('pointerup', { ...opts, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
  el.dispatchEvent(new MouseEvent('mouseup', opts));
  el.click();
}

function getEditorTextLength(editor: HTMLElement): number {
  return (editor.innerText || editor.textContent || '').trim().length;
}

function minExpectedLength(text: string): number {
  const trimmedLen = text.trim().length;
  if (trimmedLen === 0) return 0;
  return Math.max(1, Math.floor(trimmedLen * 0.9));
}

function moveCaretToEnd(editor: HTMLElement): void {
  editor.focus();
  const sel = window.getSelection();
  if (sel) {
    const range = document.createRange();
    range.selectNodeContents(editor);
    range.collapse(false);
    sel.removeAllRanges();
    sel.addRange(range);
  }
}

function clearEditor(editor: HTMLElement): void {
  editor.focus();
  const sel = window.getSelection();
  if (sel) {
    const range = document.createRange();
    range.selectNodeContents(editor);
    sel.removeAllRanges();
    sel.addRange(range);
  }
  try {
    document.execCommand('delete', false);
  } catch {
    editor.textContent = '';
  }
  if (getEditorTextLength(editor) > 0) {
    editor.textContent = '';
    editor.dispatchEvent(new Event('input', { bubbles: true }));
  }
}

function dismissAtMentionPopup(editor: HTMLElement): void {
  const popup = document.querySelector<HTMLElement>(
    'button.at-mentions-v2-item, .at-mentions-menu-redesign-panel, [role="listbox"][aria-label*="@"]',
  );
  if (popup && isVisible(popup)) {
    editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
  }
}

function insertViaClipboardPaste(editor: HTMLElement, text: string, baseLen = 0): boolean {
  try {
    const dt = new DataTransfer();
    dt.setData('text/plain', text);
    const pasteEvent = new ClipboardEvent('paste', {
      bubbles: true,
      cancelable: true,
      clipboardData: dt,
    });
    editor.dispatchEvent(pasteEvent);
    const currentLen = getEditorTextLength(editor);
    return currentLen >= baseLen + minExpectedLength(text);
  } catch {
    return false;
  }
}

function insertChunkedExecCommand(editor: HTMLElement, text: string, baseLen = 0): boolean {
  const CHUNK_SIZE = 1500;
  for (let i = 0; i < text.length; i += CHUNK_SIZE) {
    const chunk = text.slice(i, i + CHUNK_SIZE);
    let ok = false;
    try {
      ok = document.execCommand('insertText', false, chunk);
    } catch {
      ok = false;
    }
    if (!ok) return false;
    if (chunk.includes('@')) {
      dismissAtMentionPopup(editor);
    }
  }
  dismissAtMentionPopup(editor);
  return getEditorTextLength(editor) >= baseLen + minExpectedLength(text);
}

function insertLikeHumanPaste(editor: HTMLElement, text: string, replaceAll = true): void {
  if (replaceAll) {
    clearEditor(editor);
  } else {
    moveCaretToEnd(editor);
  }
  const baseLen = replaceAll ? 0 : getEditorTextLength(editor);
  let ok = insertViaClipboardPaste(editor, text, baseLen);
  if (!ok) {
    if (replaceAll) {
      clearEditor(editor);
    } else {
      moveCaretToEnd(editor);
    }
    ok = insertChunkedExecCommand(editor, text, baseLen);
  }
  if (!ok) {
    if (replaceAll) clearEditor(editor);
    editor.textContent = replaceAll ? text : (editor.textContent || '') + text;
    editor.dispatchEvent(new Event('input', { bubbles: true }));
    editor.dispatchEvent(new Event('change', { bubbles: true }));
  }
  dismissAtMentionPopup(editor);
}

async function ensureModel(targetModel?: string): Promise<string | null> {
  if (!targetModel || targetModel.toLowerCase() === 'any') return null;

  // Wait up to 8s for slow-hydrating Neon model picker button to mount
  let picker: HTMLButtonElement | null = null;
  const pickerDeadline = Date.now() + 8000;
  while (Date.now() < pickerDeadline) {
    picker = findModelPickerButton();
    if (picker) break;
    await new Promise(r => setTimeout(r, 150));
  }
  if (!picker) return null;

  const currentLabel = `${picker.getAttribute('aria-label') || ''} ${(picker.innerText || '').trim()}`;
  const targetRe = new RegExp(targetModel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  if (targetRe.test(currentLabel)) {
    return (picker.innerText || '').trim();
  }

  await humanDelay(160, 340);
  humanClick(picker);
  await humanDelay(320, 620);
  const menuDeadline = Date.now() + 2500;
  let targetItem: HTMLElement | null = null;
  while (Date.now() < menuDeadline) {
    const items = Array.from(
      document.querySelectorAll<HTMLElement>(
        '[role="menuitem"], [role="menuitemradio"], [role="option"], .mat-mdc-menu-item',
      ),
    ).filter(el => isVisible(el));
    targetItem =
      items.find(el => {
        const t = `${el.getAttribute('aria-label') || ''} ${(el.innerText || '').trim()}`;
        return targetRe.test(t);
      }) ?? null;
    if (targetItem) break;
    await new Promise(r => setTimeout(r, 120));
  }

  if (!targetItem) {
    // Plus or restricted accounts may not offer Neon; close menu cleanly and keep current model.
    humanClick(picker);
    await humanDelay(180, 340);
    if (targetModel.toLowerCase() === 'neon') {
      return `${(picker.innerText || '').trim()} (fallback)`;
    }
    throw new Error(
      `Model "${targetModel}" option not found in Gemini mode picker (current: "${(picker.innerText || '').trim()}")`,
    );
  }

  await humanDelay(160, 320);
  humanClick(targetItem);
  await humanDelay(280, 520);
  const verifyDeadline = Date.now() + 2000;
  while (Date.now() < verifyDeadline) {
    const updated = `${picker.getAttribute('aria-label') || ''} ${(picker.innerText || '').trim()}`;
    if (targetRe.test(updated)) return (picker.innerText || '').trim();
    await new Promise(r => setTimeout(r, 120));
  }
  return (picker.innerText || '').trim();
}

async function ensureTaskMode(targetMode?: 'task' | 'chat'): Promise<'task' | 'chat' | null> {
  if (!targetMode) return detectCurrentMode();
  const labelRe = targetMode === 'task' ? /^(?:任务|task)$/i : /^(?:对话|chat)$/i;
  const deadline = Date.now() + 3500;
  let btn: HTMLButtonElement | null = null;
  while (Date.now() < deadline) {
    btn = findModeButtons().find(el => labelRe.test((el.innerText || '').trim())) ?? null;
    if (btn) break;
    await new Promise(r => setTimeout(r, 150));
  }
  if (!btn) return detectCurrentMode();

  if (!isModeButtonSelected(btn)) {
    await humanDelay(180, 380);
    humanClick(btn);
    const verifyDeadline = Date.now() + 2500;
    while (Date.now() < verifyDeadline) {
      if (isModeButtonSelected(btn)) break;
      await new Promise(r => setTimeout(r, 120));
    }
    await humanDelay(250, 450);
  }
  return isModeButtonSelected(btn) ? targetMode : detectCurrentMode();
}

async function tryApprovePermissionPopup(clickedTracker?: ApprovalTracker): Promise<boolean> {
  const eligible = findApprovalButtons(clickedTracker);
  if (eligible.length === 0) return false;
  const pickBy = (re: RegExp) =>
    eligible.find(btn => {
      const text = extractButtonCleanText(btn);
      const aria = (btn.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ');
      return re.test(text) || re.test(aria);
    });
  const pick = pickBy(ALWAYS_ALLOW_BTN_RE) ?? pickBy(ALLOW_BTN_RE) ?? pickBy(DIALOG_CONFIRM_BTN_RE);
  if (!pick) return false;
  if (clickedTracker) {
    if (clickedTracker instanceof WeakMap) {
      clickedTracker.set(pick, Date.now());
    } else {
      clickedTracker.add(pick);
    }
  }
  await humanDelay(200, 420);
  humanClick(pick);
  await humanDelay(250, 450);
  return true;
}

interface SubmittedPromptMeta {
  url: string;
  title: string;
  model: string | null;
  mode: 'task' | 'chat' | null;
  tools: string[];
  baseline: CompletionBaseline;
}

async function submitPromptInternal(payload: {
  prompt: string;
  model?: string;
  mode?: 'task' | 'chat';
  tools?: string[];
}): Promise<SubmittedPromptMeta> {
  const prompt = payload.prompt;
  const targetModel = payload.model !== undefined ? payload.model : 'neon';
  const tools = Array.isArray(payload.tools) ? payload.tools : ['Rmc', 'Chatgpt Session Ops'];

  await waitUntilNotGenerating(30000);
  const activeMode = await ensureTaskMode(payload.mode);
  const activeModel = await ensureModel(targetModel);
  const editor = await waitForEditor(15000);

  const preInfo = getLatestModelInfo();
  const baseline: CompletionBaseline = {
    modelCount: preInfo.count,
    lastNode: preInfo.latestNode,
    lastModelText: preInfo.contentText || preInfo.rawText,
    hasActionBar: preInfo.hasActionBar,
    errorBanner: detectErrorBanner(),
    taskLimitError: preInfo.taskLimitError,
  };

  humanClick(editor);
  editor.focus();
  await humanDelay(200, 450);
  const toolPrefix = tools.length > 0 ? `${tools.map(t => `@${t.trim()}`).join(' ')} ` : '';
  const attachedTools = tools.map(t => t.trim()).filter(Boolean);
  insertLikeHumanPaste(editor, `${toolPrefix}${prompt}`, true);
  await humanDelay(350, 720);

  let sendBtn: HTMLButtonElement | null = null;
  const btnDeadline = Date.now() + 6000;
  let nudgedEditor = false;
  while (Date.now() < btnDeadline) {
    sendBtn = findSendButton();
    if (sendBtn) break;
    if (!nudgedEditor && Date.now() > btnDeadline - 4000) {
      nudgedEditor = true;
      editor.focus();
      editor.dispatchEvent(new Event('input', { bubbles: true }));
    }
    await new Promise(r => setTimeout(r, 150));
  }
  if (!sendBtn) {
    throw new Error('Gemini Send button not found or remained disabled');
  }

  notifyGeminiSubmission(undefined, 'user');
  humanClick(sendBtn);

  return {
    url: window.location.href,
    title: document.title,
    model: activeModel,
    mode: activeMode,
    tools: attachedTools,
    baseline,
  };
}

async function handleSubmitDetached(payload: {
  prompt: string;
  conv?: string;
  convWaitMs?: number;
  minConfirmMs?: number;
  model?: string;
  mode?: 'task' | 'chat';
  tools?: string[];
}) {
  const sub = await submitPromptInternal(payload);
  const isFollowUp = Boolean(payload.conv || extractChatId(sub.url));
  const convWaitMs = Number(payload.convWaitMs || 18000);
  const minConfirmMs = Number(payload.minConfirmMs || 1500);
  const startedAt = Date.now();
  const deadline = startedAt + convWaitMs;
  let state = createCompletionState();
  const clickedTracker = new WeakMap<HTMLElement, number>();

  while (Date.now() < deadline) {
    await humanDelay(260, 380);
    const errBanner = detectErrorBanner();
    const latestInfo = getLatestModelInfo();
    const generating = Boolean(findStopButton());
    const hasPendingApproval = findApprovalButtons().length > 0;
    const step = evaluateCompletionStep(sub.baseline, state, {
      errBanner,
      latestInfo,
      generating,
      hasPendingApproval,
      fatalErrorBannerRe: FATAL_ERROR_BANNER_RE,
    });
    state = step.nextState;
    if (step.kind === 'error') {
      throw new Error(step.errorMessage || 'Gemini submission failed');
    }
    if (await tryApprovePermissionPopup(clickedTracker)) {
      state = { ...state, sawActivity: true, sawGenerationCycle: true, stableCount: 0 };
      continue;
    }
    const curUrl = window.location.href;
    const curCid = extractChatId(curUrl);
    if (step.kind === 'complete') {
      return {
        status: 'complete',
        submitted: true,
        url: curUrl,
        chatId: curCid,
        title: document.title,
        model: sub.model,
        mode: sub.mode,
        tools: sub.tools,
        reply: step.reply ?? '',
        turns: extractTurns(),
      };
    }
    const elapsed = Date.now() - startedAt;
    const okNew =
      !isFollowUp &&
      Boolean(curCid) &&
      curCid.length >= 8 &&
      elapsed >= minConfirmMs &&
      !hasPendingApproval &&
      (state.sawActivity || elapsed >= 2800);
    const okFollow =
      isFollowUp &&
      Boolean(curCid) &&
      elapsed >= minConfirmMs &&
      !hasPendingApproval &&
      (state.sawActivity || latestInfo.count > sub.baseline.modelCount || generating);
    if (okNew || okFollow) {
      return {
        status: 'running',
        submitted: true,
        url: curUrl,
        chatId: curCid,
        title: document.title,
        model: sub.model,
        mode: sub.mode,
        tools: sub.tools,
        prevModelCount: sub.baseline.modelCount,
        prevModelText: sub.baseline.lastModelText,
      };
    }
  }

  const finalUrl = window.location.href;
  const finalCid = extractChatId(finalUrl);
  if (finalCid) {
    return {
      status: 'running',
      submitted: true,
      url: finalUrl,
      chatId: finalCid,
      title: document.title,
      model: sub.model,
      mode: sub.mode,
      tools: sub.tools,
      prevModelCount: sub.baseline.modelCount,
      prevModelText: sub.baseline.lastModelText,
    };
  }
  throw new Error(`Timed out waiting for Gemini conversation ID after ${convWaitMs}ms`);
}

async function handleProbeConv(payload?: {
  prevModelCount?: number;
  prevModelText?: string;
  watchMs?: number;
  hydrateMs?: number;
}) {
  const prevCount = Number(payload?.prevModelCount || 0);
  const prevText = typeof payload?.prevModelText === 'string' ? payload.prevModelText : '';
  const watchMs = Number(payload?.watchMs || 3500);
  const hydrateMs = Number(payload?.hydrateMs || 10000);

  const hydrateStart = Date.now();
  const hydrateDeadline = hydrateStart + hydrateMs;
  while (Date.now() < hydrateDeadline) {
    const info = getLatestModelInfo();
    if (info.count > 0 || findStopButton() || findApprovalButtons().length > 0 || detectErrorBanner()) break;
    if (prevCount === 0 && Date.now() > hydrateStart + 3500 && findEditor()) break;
    await new Promise(r => setTimeout(r, 240));
  }

  let endAt = Date.now() + watchMs;
  let stableCount = 0;
  let lastText = '';
  let approvedCount = 0;
  const clickedTracker = new WeakMap<HTMLElement, number>();

  while (Date.now() < endAt) {
    const errBanner = detectErrorBanner();
    const info = getLatestModelInfo();
    const generating = Boolean(findStopButton());
    const hasPendingApproval = findApprovalButtons().length > 0;
    const taskLimit = detectTaskLimitError(errBanner, true) || info.taskLimitError;
    if (taskLimit) return { status: 'error', error: `GEMINI_TASK_LIMIT: ${taskLimit}` };
    if (errBanner && FATAL_ERROR_BANNER_RE.test(errBanner) && !info.hasActionBar) {
      return { status: 'error', error: `GEMINI_ERROR_BANNER: ${errBanner}` };
    }
    if (await tryApprovePermissionPopup(clickedTracker)) {
      approvedCount += 1;
      stableCount = 0;
      endAt = Math.max(endAt, Date.now() + 2500);
      continue;
    }
    const fresh =
      prevCount > 0
        ? info.count > prevCount || (Boolean(info.contentText) && info.contentText !== prevText)
        : info.count > 0 && Boolean(info.contentText);
    if (!generating && fresh && info.hasFinalContent && info.hasActionBar && !info.hasActiveSubagents && !hasPendingApproval) {
      if (info.contentText === lastText) {
        stableCount += 1;
        if (stableCount >= 2) {
          return {
            status: 'complete',
            submitted: true,
            url: window.location.href,
            chatId: extractChatId(window.location.href),
            title: document.title,
            reply: info.contentText,
            turns: extractTurns(),
            approvedCount,
          };
        }
      } else {
        lastText = info.contentText;
        stableCount = 1;
      }
    } else {
      stableCount = 0;
    }
    await humanDelay(260, 360);
  }

  const latest = getLatestModelInfo();
  return {
    status: 'running',
    url: window.location.href,
    chatId: extractChatId(window.location.href),
    title: document.title,
    isGenerating: Boolean(findStopButton()),
    hasActiveSubagents: latest.hasActiveSubagents,
    modelCount: latest.count,
    partialLen: (latest.contentText || '').length,
    approvedCount,
  };
}

async function handleSendPrompt(payload: {
  prompt: string;
  wait?: boolean;
  timeoutMs?: number;
  model?: string;
  mode?: 'task' | 'chat';
  tools?: string[];
}) {
  const shouldWait = payload.wait !== false;
  const timeoutMs = Number(payload.timeoutMs || 180000);
  const sub = await submitPromptInternal(payload);

  if (!shouldWait) {
    return {
      submitted: true,
      url: sub.url,
      chatId: extractChatId(sub.url),
      title: sub.title,
      model: sub.model,
      mode: sub.mode,
      tools: sub.tools,
    };
  }

  const deadline = Date.now() + timeoutMs;
  let state = createCompletionState();
  const clickedTracker = new WeakMap<HTMLElement, number>();

  while (Date.now() < deadline) {
    await humanDelay(500, 800);
    if (await tryApprovePermissionPopup(clickedTracker)) {
      state = { ...state, sawActivity: true, sawGenerationCycle: true, stableCount: 0 };
      continue;
    }
    const step = evaluateCompletionStep(sub.baseline, state, {
      errBanner: detectErrorBanner(),
      latestInfo: getLatestModelInfo(),
      generating: Boolean(findStopButton()),
      hasPendingApproval: findApprovalButtons().length > 0,
      fatalErrorBannerRe: FATAL_ERROR_BANNER_RE,
    });
    state = step.nextState;
    if (step.kind === 'error') {
      throw new Error(step.errorMessage || 'Gemini generation failed');
    }
    if (step.kind === 'complete') {
      return {
        submitted: true,
        url: window.location.href,
        chatId: extractChatId(window.location.href),
        title: document.title,
        model: sub.model,
        mode: sub.mode,
        tools: sub.tools,
        reply: step.reply ?? '',
        turns: extractTurns(),
      };
    }
  }

  const finalTurns = extractTurns();
  const finalReply = finalTurns.filter(t => t.role === 'model').at(-1)?.text ?? '';
  throw new Error(`Timed out waiting for Gemini reply after ${timeoutMs}ms (partial length=${finalReply.length})`);
}

async function handleGetMessagesOrState() {
  let turns = extractTurns();
  if (turns.length === 0 && extractChatId(window.location.href)) {
    const hydrateDeadline = Date.now() + 5000;
    while (Date.now() < hydrateDeadline) {
      await new Promise(r => setTimeout(r, 250));
      turns = extractTurns();
      if (turns.length > 0) break;
    }
  }
  const state = getPageStateSnapshot(turns);
  return {
    url: window.location.href,
    chatId: extractChatId(window.location.href),
    title: document.title,
    isGenerating: Boolean(findStopButton()),
    turns,
    ...state,
  };
}

const onRuntimeMessage = (
  message: any,
  _sender: chrome.runtime.MessageSender,
  sendResponse: (response?: any) => void,
): boolean => {
  if (!message || typeof message.type !== 'string' || !message.type.startsWith('gemini-bridge:')) {
    return false;
  }

  if (message.type === 'gemini-bridge:ping') {
    let isBlank = false;
    try {
      isBlank =
        !findStopButton() &&
        getLatestModelInfo().count === 0 &&
        !document.querySelector('section[data-test-id="user-query"], user-query');
    } catch {
      isBlank = false;
    }
    sendResponse({ ok: true, href: window.location.href, isBlank });
    return false;
  }

  if (message.type === 'gemini-bridge:get-messages' || message.type === 'gemini-bridge:get-state') {
    handleGetMessagesOrState()
      .then(data => sendResponse({ ok: true, data }))
      .catch(err => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    return true;
  }

  if (message.type === 'gemini-bridge:get-usage') {
    handleGetUsage(message.payload?.timeoutMs ?? 12000)
      .then(data => sendResponse({ ok: true, data }))
      .catch(err => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    return true;
  }

  if (message.type === 'gemini-bridge:submit-detached') {
    handleSubmitDetached(message.payload)
      .then(data => sendResponse({ ok: true, data }))
      .catch(err => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    return true;
  }

  if (message.type === 'gemini-bridge:probe-conv') {
    handleProbeConv(message.payload)
      .then(data => sendResponse({ ok: true, data }))
      .catch(err => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    return true;
  }

  if (message.type === 'gemini-bridge:send-prompt') {
    handleSendPrompt(message.payload)
      .then(data => sendResponse({ ok: true, data }))
      .catch(err => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    return true;
  }

  return false;
};

export function initializeGeminiBridgeService(): void {
  if (listenerRegistered) return;
  if (typeof window === 'undefined' || !window.location.hostname.endsWith('gemini.google.com')) return;
  chrome.runtime.onMessage.addListener(onRuntimeMessage);
  listenerRegistered = true;
  if (!bgAutoApproveTimer) {
    bgAutoApproveTimer = setInterval(() => {
      try {
        if (findStopButton() || document.querySelector(APPROVAL_FAST_GUARD_SELECTOR)) {
          void tryApprovePermissionPopup(bgApprovalTracker).catch(() => {});
        }
      } catch {
        // Ignore transient DOM errors
      }
    }, 3000);
  }
}

export function cleanupGeminiBridgeService(): void {
  if (!listenerRegistered) return;
  chrome.runtime.onMessage.removeListener(onRuntimeMessage);
  listenerRegistered = false;
  if (bgAutoApproveTimer) {
    clearInterval(bgAutoApproveTimer);
    bgAutoApproveTimer = null;
  }
}
