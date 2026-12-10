import { notifyGeminiSubmission } from '../render_prescript/src/provenance/geminiTurnGate';
import {
  ALWAYS_ALLOW_BTN_RE,
  ALLOW_BTN_RE,
  detectCurrentMode,
  extractTurns,
  findApprovalButtons,
  findEditor,
  findModeButtons,
  findModelPickerButton,
  findSendButton,
  findStopButton,
  getPageStateSnapshot,
  isModeButtonSelected,
  isVisible,
  type GeminiTurn,
} from './gemini-bridge-dom';
import { handleGetUsage, type GeminiUsageInfo, type QuotaWindow } from './gemini-bridge-usage';

export type { GeminiTurn, GeminiUsageInfo, QuotaWindow };

let listenerRegistered = false;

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
  const picker = findModelPickerButton();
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

async function tryApprovePermissionPopup(clickedPermissionBtns: WeakSet<HTMLElement>): Promise<boolean> {
  const eligible = findApprovalButtons(clickedPermissionBtns);
  const pick =
    eligible.find(btn => {
      const text = (btn.innerText || '').trim().replace(/\s+/g, ' ');
      const aria = (btn.getAttribute('aria-label') || '').trim();
      return ALWAYS_ALLOW_BTN_RE.test(text) || ALWAYS_ALLOW_BTN_RE.test(aria);
    }) ??
    eligible.find(btn => {
      const text = (btn.innerText || '').trim().replace(/\s+/g, ' ');
      const aria = (btn.getAttribute('aria-label') || '').trim();
      return ALLOW_BTN_RE.test(text) || ALLOW_BTN_RE.test(aria);
    });
  if (!pick) return false;
  clickedPermissionBtns.add(pick);
  await humanDelay(250, 520);
  humanClick(pick);
  await humanDelay(300, 550);
  return true;
}

async function handleSendPrompt(payload: {
  prompt: string;
  wait?: boolean;
  timeoutMs?: number;
  model?: string;
  mode?: 'task' | 'chat';
  tools?: string[];
}) {
  const prompt = payload.prompt;
  const shouldWait = payload.wait !== false;
  const timeoutMs = Number(payload.timeoutMs || 180000);
  const targetModel = payload.model !== undefined ? payload.model : 'neon';
  const tools = Array.isArray(payload.tools) ? payload.tools : ['Rmc', 'Chatgpt Session Ops'];

  await waitUntilNotGenerating(30000);
  const activeMode = await ensureTaskMode(payload.mode);
  const activeModel = await ensureModel(targetModel);
  const editor = await waitForEditor(15000);

  const baselineTurns = extractTurns();
  const baselineModelCount = baselineTurns.filter(t => t.role === 'model').length;
  const baselineLastModelText = baselineTurns.filter(t => t.role === 'model').at(-1)?.text ?? '';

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

  if (!shouldWait) {
    return {
      submitted: true,
      url: window.location.href,
      title: document.title,
      model: activeModel,
      mode: activeMode,
      tools: attachedTools,
    };
  }

  const deadline = Date.now() + timeoutMs;
  let sawActivity = false;
  let lastText = '';
  let stableCount = 0;
  const clickedPermissionBtns = new WeakSet<HTMLElement>();

  while (Date.now() < deadline) {
    await humanDelay(500, 800);
    if (await tryApprovePermissionPopup(clickedPermissionBtns)) {
      sawActivity = true;
    }
    const generating = Boolean(findStopButton());
    const turns = extractTurns();
    const modelTurns = turns.filter(t => t.role === 'model');
    const latestModel = modelTurns.at(-1)?.text ?? '';

    if (generating || modelTurns.length > baselineModelCount || (latestModel && latestModel !== baselineLastModelText)) {
      sawActivity = true;
    }

    if (sawActivity && !generating && modelTurns.length > baselineModelCount) {
      if (latestModel && latestModel === lastText) {
        stableCount += 1;
        if (stableCount >= 2) {
          return {
            submitted: true,
            url: window.location.href,
            title: document.title,
            model: activeModel,
            mode: activeMode,
            tools: attachedTools,
            reply: latestModel,
            turns,
          };
        }
      } else {
        lastText = latestModel;
        stableCount = 0;
      }
    }
  }

  const finalTurns = extractTurns();
  const finalReply = finalTurns.filter(t => t.role === 'model').at(-1)?.text ?? '';
  throw new Error(`Timed out waiting for Gemini reply after ${timeoutMs}ms (partial length=${finalReply.length})`);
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
    sendResponse({ ok: true, href: window.location.href });
    return false;
  }

  if (message.type === 'gemini-bridge:get-messages' || message.type === 'gemini-bridge:get-state') {
    try {
      const turns = extractTurns();
      const state = getPageStateSnapshot(turns);
      sendResponse({
        ok: true,
        data: {
          url: window.location.href,
          title: document.title,
          isGenerating: Boolean(findStopButton()),
          turns,
          ...state,
        },
      });
    } catch (err) {
      sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
    return false;
  }

  if (message.type === 'gemini-bridge:get-usage') {
    handleGetUsage(message.payload?.timeoutMs ?? 12000)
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
}

export function cleanupGeminiBridgeService(): void {
  if (!listenerRegistered) return;
  chrome.runtime.onMessage.removeListener(onRuntimeMessage);
  listenerRegistered = false;
}
