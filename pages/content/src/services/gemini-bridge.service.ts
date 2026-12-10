import { notifyGeminiSubmission } from '../render_prescript/src/provenance/geminiTurnGate';

export interface GeminiTurn {
  index: number;
  role: 'user' | 'model';
  text: string;
}

export interface QuotaWindow {
  usedPercent: number | null;
  availablePercent: number | null;
  resetText: string;
}

export interface GeminiUsageInfo {
  url: string;
  title: string;
  account: string;
  plan: string;
  updatedText: string;
  fiveHour: QuotaWindow;
  weekly: QuotaWindow;
  rawText: string;
}

function parseQuotaSection(lines: string[], startIdx: number, endIdx: number): QuotaWindow {
  let usedPercent: number | null = null;
  let resetText = '';
  for (let i = startIdx; i < endIdx; i++) {
    const line = lines[i];
    const pctMatch = line.match(/(?:已使用|used)\s*(\d+)\s*%/i) || line.match(/(\d+)\s*%\s*(?:used|已使用)/i);
    if (pctMatch && usedPercent === null) {
      usedPercent = Number(pctMatch[1]);
    }
    const resetMatch = line.match(/(?:重置时间|resets?(?:\s+at|\s+in)?)\s*[：:]?\s*(.+)/i);
    if (resetMatch && !resetText) {
      resetText = resetMatch[1].trim();
    }
  }
  const availablePercent = usedPercent !== null ? Math.max(0, 100 - usedPercent) : null;
  return { usedPercent, availablePercent, resetText };
}

function extractAccountLabel(): string {
  const el = document.querySelector<HTMLElement>('a[aria-label*="Google 账号"], a[aria-label*="Google Account"]');
  const aria = el?.getAttribute('aria-label') || '';
  const emailMatch = aria.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
  if (emailMatch) return emailMatch[0];
  return aria.replace(/\s+/g, ' ').trim();
}

async function handleGetUsage(timeoutMs = 12000): Promise<GeminiUsageInfo> {
  const deadline = Date.now() + timeoutMs;
  let rawText = '';
  while (Date.now() < deadline) {
    rawText = (document.body?.innerText || '').trim();
    if (/(?:已使用\s*\d+\s*%|\d+\s*%\s*used)/i.test(rawText)) break;
    await new Promise(r => setTimeout(r, 300));
  }

  const lines = rawText
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean);

  const curIdx = lines.findIndex(l => /^(?:当前用量|current\s*usage)$/i.test(l));
  const weekIdx = lines.findIndex(l => /^(?:每周限额|weekly\s*limit)$/i.test(l));
  const endIdx = lines.findIndex((l, idx) => idx > Math.max(curIdx, weekIdx) && /^(?:完成|done)$/i.test(l));
  const tailIdx = endIdx > -1 ? endIdx : lines.length;

  const fiveHour =
    curIdx > -1
      ? parseQuotaSection(lines, curIdx + 1, weekIdx > curIdx ? weekIdx : tailIdx)
      : { usedPercent: null, availablePercent: null, resetText: '' };

  const weekly =
    weekIdx > -1
      ? parseQuotaSection(lines, weekIdx + 1, tailIdx)
      : { usedPercent: null, availablePercent: null, resetText: '' };

  const plan = lines.find(l => /^(?:PRO|ULTRA|FREE|PLUS|ADVANCED)$/i.test(l)) || '';
  const updatedText = lines.find(l => /(?:刚刚更新|updated|更新)/i.test(l)) || '';
  const account = extractAccountLabel();

  return {
    url: window.location.href,
    title: document.title,
    account,
    plan,
    updatedText,
    fiveHour,
    weekly,
    rawText,
  };
}

const EDITOR_SELECTORS = [
  'div[role="textbox"][data-test-id="prompt-input"]',
  'div.ql-editor.textarea.new-input-ui',
  'div.ql-editor[contenteditable="true"]',
  'div[contenteditable="true"][role="textbox"]',
  'div[contenteditable="true"]',
];

const STOP_RE = /(?:^|[\s_-])(?:stop|pause)(?:[\s_-]|$)|停止|中止|暫停|暂停/i;
const SEND_RE = /(?:^|[\s_-])send(?:[\s_-]|$)|发送|傳送|送出/i;
const NON_SEND_RE = /(?:^|[\s_-])(?:stop|microphone|mic|voice|audio|dictation|attach|attachment|upload|add\s*files?|tools?|model|settings|menu|more)(?:[\s_-]|$)/i;
const ALWAYS_ALLOW_BTN_RE = /^(?:始终允许|总是允许|always\s*allow)$/i;
const ALLOW_BTN_RE = /^(?:允许|本次允许|仅允许一次|允许一次|同意|确认|授权|继续|批准|allow|allow once|confirm|approve|authorize|grant|continue)$/i;
const DENY_BTN_RE = /不允许|不同意|取消|拒绝|停止|删除|关闭|don'?t\s*allow|not\s*allow|cancel|deny|reject|decline|stop|delete|close|dismiss/i;

let listenerRegistered = false;

function isVisible(el: HTMLElement): boolean {
  const style = window.getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
}

function findEditor(): HTMLElement | null {
  for (const sel of EDITOR_SELECTORS) {
    for (const el of Array.from(document.querySelectorAll<HTMLElement>(sel))) {
      if (isVisible(el)) return el;
    }
  }
  return null;
}

function buttonMetaLabel(btn: Element): string {
  return [
    btn.getAttribute('aria-label') || '',
    btn.getAttribute('data-test-id') || '',
    btn.getAttribute('data-testid') || '',
    btn.getAttribute('title') || '',
  ]
    .join(' ')
    .trim();
}

function buttonLabel(btn: Element): string {
  return [buttonMetaLabel(btn), btn.className || '', btn.textContent || ''].join(' ').trim();
}

function isNonComposerButton(btn: Element): boolean {
  if (
    btn.closest(
      '[data-test-id="side-nav"], [data-test-id="conversation"], section[data-test-id], user-query, model-response',
    )
  ) {
    return true;
  }
  const cls = typeof btn.className === 'string' ? btn.className : '';
  return cls.includes('remy-scheduled-task-chip');
}

function findStopButton(): HTMLButtonElement | null {
  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>('button'))) {
    if (!isVisible(btn) || isNonComposerButton(btn)) continue;
    if (STOP_RE.test(buttonMetaLabel(btn))) return btn;
  }
  return null;
}

function findSendButton(): HTMLButtonElement | null {
  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>('button'))) {
    if (!isVisible(btn) || isNonComposerButton(btn)) continue;
    if (btn.disabled || btn.getAttribute('aria-disabled') === 'true') continue;
    const meta = buttonMetaLabel(btn);
    if (NON_SEND_RE.test(meta)) continue;
    if (SEND_RE.test(meta) || btn.classList.contains('send-button')) return btn;
  }
  return null;
}

function readElementText(el: Element | null | undefined): string {
  if (!el) return '';
  return (((el as HTMLElement).innerText || el.textContent || '') as string).trim();
}

function extractNeonModelResponseText(section: Element): string {
  const contentParts: string[] = [];
  const thinkingParts: string[] = [];
  for (const child of Array.from(section.children)) {
    const tid = child.getAttribute('data-testid') || child.getAttribute('data-test-id') || '';
    if (tid === 'chat-response-action-bar' || tid === 'subagents-status-row') continue;
    const txt = readElementText(child);
    if (!txt) continue;
    if (tid === 'spark-thinking-steps') {
      thinkingParts.push(txt);
    } else {
      contentParts.push(txt);
    }
  }
  if (contentParts.length > 0) return contentParts.join('\n\n').trim();
  if (thinkingParts.length > 0) return thinkingParts.join('\n\n').trim();
  return readElementText(section);
}

function extractTurns(): GeminiTurn[] {
  const neonNodes = Array.from(
    document.querySelectorAll('section[data-test-id="user-query"], section[data-test-id="model-response"]'),
  );
  if (neonNodes.length > 0) {
    return neonNodes.map((el, index) => {
      const isUser = el.getAttribute('data-test-id') === 'user-query';
      let text = '';
      if (isUser) {
        const bubble = el.querySelector<HTMLElement>('[data-testid="user-prompt-bubble"]');
        text = readElementText(bubble) || readElementText(el);
      } else {
        text = extractNeonModelResponseText(el);
      }
      return {
        index,
        role: isUser ? 'user' : 'model',
        text,
      };
    });
  }

  const nodes = Array.from(document.querySelectorAll('user-query, model-response'));
  return nodes.map((el, index) => {
    const isUser = el.tagName.toLowerCase() === 'user-query';
    let text = '';
    if (isUser) {
      const q = el.querySelector<HTMLElement>('.query-text, .user-query-bubble-with-background');
      text = readElementText(q) || readElementText(el);
    } else {
      const mc = el.querySelector<HTMLElement>('message-content');
      text = readElementText(mc) || readElementText(el);
    }
    return {
      index,
      role: isUser ? 'user' : 'model',
      text,
    };
  });
}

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
    // ignore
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
}

function insertViaClipboardPaste(editor: HTMLElement, text: string): boolean {
  try {
    const dt = new DataTransfer();
    dt.setData('text/plain', text);
    const pasteEvent = new ClipboardEvent('paste', {
      bubbles: true,
      cancelable: true,
      clipboardData: dt,
    });
    editor.dispatchEvent(pasteEvent);
    const currentLen = (editor.innerText || editor.textContent || '').trim().length;
    return currentLen >= Math.min(text.trim().length, 12);
  } catch {
    return false;
  }
}

function insertChunkedExecCommand(editor: HTMLElement, text: string): boolean {
  const CHUNK_SIZE = 1500;
  let allOk = true;
  for (let i = 0; i < text.length; i += CHUNK_SIZE) {
    const chunk = text.slice(i, i + CHUNK_SIZE);
    let ok = false;
    try {
      ok = document.execCommand('insertText', false, chunk);
    } catch {
      ok = false;
    }
    if (!ok) {
      allOk = false;
      break;
    }
  }
  return allOk;
}

function dismissAtMentionPopup(editor: HTMLElement): void {
  const popup = document.querySelector<HTMLElement>(
    'button.at-mentions-v2-item, .at-mentions-menu-redesign-panel, [role="listbox"][aria-label*="@"]',
  );
  if (popup && isVisible(popup)) {
    editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
  }
}

function insertLikeHumanPaste(editor: HTMLElement, text: string, replaceAll = true): void {
  if (replaceAll) {
    clearEditor(editor);
  } else {
    moveCaretToEnd(editor);
  }
  let ok = insertViaClipboardPaste(editor, text);
  if (!ok) {
    if (replaceAll) clearEditor(editor);
    ok = insertChunkedExecCommand(editor, text);
  }
  if (!ok) {
    editor.textContent = replaceAll ? text : (editor.textContent || '') + text;
    editor.dispatchEvent(new Event('input', { bubbles: true }));
    editor.dispatchEvent(new Event('change', { bubbles: true }));
  }
  dismissAtMentionPopup(editor);
}

async function attachMentionTools(editor: HTMLElement, tools: string[]): Promise<string[]> {
  const attached: string[] = [];
  for (const toolName of tools) {
    const name = toolName.trim();
    if (!name) continue;
    moveCaretToEnd(editor);
    try {
      document.execCommand('insertText', false, '@');
    } catch {
      continue;
    }
    const menuDeadline = Date.now() + 2500;
    let matchBtn: HTMLElement | null = null;
    while (Date.now() < menuDeadline) {
      const items = Array.from(
        document.querySelectorAll<HTMLElement>('button.at-mentions-v2-item, .at-mentions-menu-redesign-panel button'),
      ).filter(el => isVisible(el));
      const exact = items.find(el => (el.innerText || '').trim().toLowerCase() === name.toLowerCase());
      const partial = items.find(el => (el.innerText || '').trim().toLowerCase().includes(name.toLowerCase()));
      matchBtn = exact ?? partial ?? null;
      if (matchBtn) break;
      await new Promise(r => setTimeout(r, 120));
    }
    if (matchBtn) {
      await humanDelay(140, 280);
      humanClick(matchBtn);
      attached.push(name);
      await humanDelay(200, 380);
    } else {
      // Remove the dangling '@' if this account doesn't have the tool
      try {
        document.execCommand('delete', false);
      } catch {
        // ignore
      }
      await humanDelay(120, 220);
    }
  }
  return attached;
}

function findModelPickerButton(): HTMLButtonElement | null {
  const byTestId = document.querySelector<HTMLButtonElement>('button[data-test-id="bard-mode-menu-button"]');
  if (byTestId && isVisible(byTestId)) return byTestId;
  return (
    Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(btn => {
      if (!isVisible(btn) || isNonComposerButton(btn)) return false;
      const aria = btn.getAttribute('aria-label') || '';
      const txt = (btn.innerText || '').trim();
      return (
        /模式选择器|mode\s*picker|switch\s*model|model\s*picker|已选模型/i.test(aria) ||
        /^(?:gemini\s*)?(?:neon|hydrogen|flash|pro|thinking|fast|氢)/i.test(txt)
      );
    }) ?? null
  );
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
      document.querySelectorAll<HTMLElement>('[role="menuitem"], [role="menuitemradio"], [role="option"], .mat-mdc-menu-item'),
    ).filter(el => isVisible(el));
    targetItem = items.find(el => {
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
    throw new Error(`Model "${targetModel}" option not found in Gemini mode picker (current: "${(picker.innerText || '').trim()}")`);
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

function isModeButtonSelected(btn: HTMLButtonElement): boolean {
  return (
    btn.getAttribute('aria-selected') === 'true' ||
    btn.getAttribute('aria-pressed') === 'true' ||
    Boolean(btn.parentElement?.classList.contains('gem-segmented-button-selected'))
  );
}

function findModeButtons(): HTMLButtonElement[] {
  const classic = Array.from(document.querySelectorAll<HTMLButtonElement>('button.gem-segmented-button-action')).filter(
    el => isVisible(el),
  );
  if (classic.length > 0) return classic;
  return Array.from(document.querySelectorAll<HTMLButtonElement>('button')).filter(el => {
    if (!isVisible(el) || isNonComposerButton(el)) return false;
    const txt = (el.innerText || '').trim();
    return /^(?:任务|task|对话|chat)$/i.test(txt) && el.hasAttribute('aria-selected');
  });
}

function detectCurrentMode(): 'task' | 'chat' | null {
  const btns = findModeButtons();
  const selected = btns.find(b => isModeButtonSelected(b));
  if (selected) {
    const txt = (selected.innerText || '').trim();
    if (/^(?:任务|task)$/i.test(txt)) return 'task';
    if (/^(?:对话|chat)$/i.test(txt)) return 'chat';
  }
  if (
    document.querySelector('[data-test-id="remy-plan-pill"], [data-testid="spark-thinking-steps"]') ||
    /neon/i.test(findModelPickerButton()?.innerText || '')
  ) {
    return 'task';
  }
  return null;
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

  const approvalSelector =
    '[role="dialog"] button, .cdk-overlay-container button, mat-dialog-container button, model-response button, section[data-test-id="model-response"] button, [data-testid*="approval" i] button, [data-testid*="confirm" i] button';

  const getEligibleApprovalButtons = () => {
    const dialogBtns = Array.from(document.querySelectorAll<HTMLElement>(approvalSelector));
    return dialogBtns.filter(btn => {
      if (clickedPermissionBtns.has(btn) || !isVisible(btn)) return false;
      if ((btn as HTMLButtonElement).disabled || btn.getAttribute('aria-disabled') === 'true') return false;
      const text = (btn.innerText || '').trim().replace(/\s+/g, ' ');
      const aria = (btn.getAttribute('aria-label') || '').trim();
      const label = text || aria;
      if (!label || DENY_BTN_RE.test(label)) return false;
      return ALWAYS_ALLOW_BTN_RE.test(label) || ALLOW_BTN_RE.test(label);
    });
  };

  const tryApprovePermissionPopup = async () => {
    const eligible = getEligibleApprovalButtons();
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
    if (pick) {
      clickedPermissionBtns.add(pick);
      await humanDelay(250, 520);
      humanClick(pick);
      await humanDelay(300, 550);
      sawActivity = true;
    }
  };

  while (Date.now() < deadline) {
    await humanDelay(500, 800);
    await tryApprovePermissionPopup();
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

const APPROVAL_BTN_SELECTOR =
  '[role="dialog"] button, .cdk-overlay-container button, mat-dialog-container button, model-response button, section[data-test-id="model-response"] button, [data-testid*="approval" i] button, [data-testid*="confirm" i] button';

function findApprovalButtons(clickedSet?: WeakSet<HTMLElement>): HTMLElement[] {
  const dialogBtns = Array.from(document.querySelectorAll<HTMLElement>(APPROVAL_BTN_SELECTOR));
  return dialogBtns.filter(btn => {
    if ((clickedSet && clickedSet.has(btn)) || !isVisible(btn)) return false;
    if ((btn as HTMLButtonElement).disabled || btn.getAttribute('aria-disabled') === 'true') return false;
    const text = (btn.innerText || '').trim().replace(/\s+/g, ' ');
    const aria = (btn.getAttribute('aria-label') || '').trim();
    const label = text || aria;
    if (!label || DENY_BTN_RE.test(label)) return false;
    return ALWAYS_ALLOW_BTN_RE.test(label) || ALLOW_BTN_RE.test(label);
  });
}

function detectErrorBanner(): string {
  const nodes = Array.from(
    document.querySelectorAll<HTMLElement>(
      '[role="alert"], .mat-mdc-snack-bar-container, [data-testid*="error" i], [data-test-id*="error" i]',
    ),
  );
  for (const el of nodes) {
    if (!isVisible(el)) continue;
    const txt = readElementText(el);
    if (txt && txt.length < 400) return txt;
  }
  return '';
}

function getPageStateSnapshot(turns: GeminiTurn[]) {
  const neonCount = document.querySelectorAll('section[data-test-id="user-query"], section[data-test-id="model-response"]').length;
  const classicCount = document.querySelectorAll('user-query, model-response').length;
  const uiVariant = neonCount > 0 || document.querySelector('div[data-test-id="prompt-input"]') ? 'neon' : classicCount > 0 ? 'classic' : 'unknown';
  const approvalBtns = findApprovalButtons();
  const picker = findModelPickerButton();
  return {
    uiVariant,
    mode: detectCurrentMode(),
    model: picker ? (picker.innerText || '').trim().replace(/\s+/g, ' ') : null,
    pendingApproval: {
      hasPending: approvalBtns.length > 0,
      buttons: approvalBtns.map(b => ((b.innerText || b.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' '))),
    },
    errorBanner: detectErrorBanner(),
    domDiag: {
      neonNodes: neonCount,
      classicNodes: classicCount,
      turnCount: turns.length,
      editorFound: Boolean(findEditor()),
    },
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
