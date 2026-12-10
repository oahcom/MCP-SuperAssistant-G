export interface GeminiTurn {
  index: number;
  role: 'user' | 'model';
  text: string;
}

export const EDITOR_SELECTORS = [
  'div[role="textbox"][data-test-id="prompt-input"]',
  'div.ql-editor.textarea.new-input-ui',
  'div.ql-editor[contenteditable="true"]',
  'div[contenteditable="true"][role="textbox"]',
  'div[contenteditable="true"]',
];

export const STOP_RE = /(?:^|[\s_-])(?:stop|pause)(?:[\s_-]|$)|停止|中止|暫停|暂停/i;
export const SEND_RE = /(?:^|[\s_-])send(?:[\s_-]|$)|发送|傳送|送出/i;
export const NON_SEND_RE =
  /(?:^|[\s_-])(?:stop|microphone|mic|voice|audio|dictation|attach|attachment|upload|add\s*files?|tools?|model|settings|menu|more)(?:[\s_-]|$)/i;
export const ALWAYS_ALLOW_BTN_RE = /^(?:始终允许|总是允许|always\s*allow)$/i;
export const ALLOW_BTN_RE =
  /^(?:允许|本次允许|仅允许一次|允许一次|同意|确认|授权|继续|批准|allow|allow once|confirm|approve|authorize|grant|continue)$/i;
export const DENY_BTN_RE =
  /不允许|不同意|取消|拒绝|停止|删除|关闭|don'?t\s*allow|not\s*allow|cancel|deny|reject|decline|stop|delete|close|dismiss/i;

export const APPROVAL_BTN_SELECTOR =
  '[role="dialog"] button, .cdk-overlay-container button, mat-dialog-container button, model-response button, section[data-test-id="model-response"] button, [data-testid*="approval" i] button, [data-testid*="confirm" i] button';

export function isVisible(el: HTMLElement): boolean {
  const style = window.getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
}

export function readElementText(el: Element | null | undefined): string {
  if (!el) return '';
  return (((el as HTMLElement).innerText || el.textContent || '') as string).trim();
}

export function buttonMetaLabel(btn: Element): string {
  return [
    btn.getAttribute('aria-label') || '',
    btn.getAttribute('data-test-id') || '',
    btn.getAttribute('data-testid') || '',
    btn.getAttribute('title') || '',
  ]
    .join(' ')
    .trim();
}

export function isNonComposerButton(btn: Element): boolean {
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

export function findEditor(): HTMLElement | null {
  for (const sel of EDITOR_SELECTORS) {
    for (const el of Array.from(document.querySelectorAll<HTMLElement>(sel))) {
      if (isVisible(el)) return el;
    }
  }
  return null;
}

export function findStopButton(): HTMLButtonElement | null {
  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>('button'))) {
    if (!isVisible(btn) || isNonComposerButton(btn)) continue;
    if (STOP_RE.test(buttonMetaLabel(btn))) return btn;
  }
  return null;
}

export function findSendButton(): HTMLButtonElement | null {
  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>('button'))) {
    if (!isVisible(btn) || isNonComposerButton(btn)) continue;
    if (btn.disabled || btn.getAttribute('aria-disabled') === 'true') continue;
    const meta = buttonMetaLabel(btn);
    if (NON_SEND_RE.test(meta)) continue;
    if (SEND_RE.test(meta) || btn.classList.contains('send-button')) return btn;
  }
  return null;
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

export function extractTurns(): GeminiTurn[] {
  const neonNodes = Array.from(
    document.querySelectorAll('section[data-test-id="user-query"], section[data-test-id="model-response"]'),
  );
  if (neonNodes.length > 0) {
    return neonNodes.map((el, index) => {
      const isUser = el.getAttribute('data-test-id') === 'user-query';
      const text = isUser
        ? readElementText(el.querySelector<HTMLElement>('[data-testid="user-prompt-bubble"]')) || readElementText(el)
        : extractNeonModelResponseText(el);
      return { index, role: isUser ? 'user' : 'model', text };
    });
  }

  const nodes = Array.from(document.querySelectorAll('user-query, model-response'));
  return nodes.map((el, index) => {
    const isUser = el.tagName.toLowerCase() === 'user-query';
    const text = isUser
      ? readElementText(el.querySelector<HTMLElement>('.query-text, .user-query-bubble-with-background')) ||
        readElementText(el)
      : readElementText(el.querySelector<HTMLElement>('message-content')) || readElementText(el);
    return { index, role: isUser ? 'user' : 'model', text };
  });
}

export function findModelPickerButton(): HTMLButtonElement | null {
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

export function isModeButtonSelected(btn: HTMLButtonElement): boolean {
  return (
    btn.getAttribute('aria-selected') === 'true' ||
    btn.getAttribute('aria-pressed') === 'true' ||
    Boolean(btn.parentElement?.classList.contains('gem-segmented-button-selected'))
  );
}

export function findModeButtons(): HTMLButtonElement[] {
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

export function detectCurrentMode(): 'task' | 'chat' | null {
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

export function findApprovalButtons(clickedSet?: WeakSet<HTMLElement>): HTMLElement[] {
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

export function detectErrorBanner(): string {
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

export function getPageStateSnapshot(turns: GeminiTurn[]) {
  const neonCount = document.querySelectorAll(
    'section[data-test-id="user-query"], section[data-test-id="model-response"]',
  ).length;
  const classicCount = document.querySelectorAll('user-query, model-response').length;
  const uiVariant =
    neonCount > 0 || document.querySelector('div[data-test-id="prompt-input"]')
      ? 'neon'
      : classicCount > 0
        ? 'classic'
        : 'unknown';
  const approvalBtns = findApprovalButtons();
  const picker = findModelPickerButton();
  return {
    uiVariant,
    mode: detectCurrentMode(),
    model: picker ? (picker.innerText || '').trim().replace(/\s+/g, ' ') : null,
    pendingApproval: {
      hasPending: approvalBtns.length > 0,
      buttons: approvalBtns.map(b => (b.innerText || b.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ')),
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
