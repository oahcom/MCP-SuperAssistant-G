export interface GeminiTurn {
  index: number;
  role: 'user' | 'model';
  text: string;
}

export interface LatestModelInfo {
  variant: 'neon' | 'classic' | 'unknown';
  isNeon: boolean;
  count: number;
  latestNode: Element | null;
  contentText: string;
  thinkingText: string;
  rawText: string;
  hasFinalContent: boolean;
  hasActionBar: boolean;
  hasActiveSubagents: boolean;
  hasSubagentsStatus: boolean;
  hasPendingApproval: boolean;
  taskLimitError: string;
}

export interface CompletionBaseline {
  modelCount: number;
  lastNode: Element | null;
  lastModelText: string;
  hasActionBar: boolean;
  errorBanner: string;
  taskLimitError: string;
}

export interface CompletionState {
  sawActivity: boolean;
  sawGenerationCycle: boolean;
  sawActionBarCleared: boolean;
  lastText: string;
  stableCount: number;
}

export interface CompletionStepResult {
  kind: 'pending' | 'complete' | 'error';
  reply?: string;
  errorMessage?: string;
  nextState: CompletionState;
}

export type ApprovalTracker = WeakMap<HTMLElement, number> | WeakSet<HTMLElement>;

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

export const ALWAYS_ALLOW_BTN_RE =
  /^(?:(?:yes[,\s]+)?(?:always\s*(?:allow|approve|permit|grant|run|accept|authorize|connect|trust)|allow\s*(?:always|all|for\s+this\s+(?:chat|conversation|session|workspace|tool)|every\s+time)|yes[,\s]+always|trust\s+(?:always|this\s+tool))(?:\s+(?:this\s+(?:tool|app|extension|action|server|mcp)|for\s+this\s+(?:chat|conversation|session)|all|[\s\w.-]{1,36}))?|(?:始终|总是|始終|總是|一律|永久|全部)(?:允许|允許|同意|批准|授权|授權|放行|信任)(?:此工具|此操作|该工具|该扩展|全部|所有|[\s\w.-]{0,36})?|(?:本次会话|在此对话中|在本对话中|对本对话|对此工具|对此扩展)(?:始终|总是|一律)?(?:允许|允許|同意))$/i;

export const ALLOW_BTN_RE =
  /^(?:(?:yes[,\s]+)?(?:allow|allow\s+once|allow\s+this\s+(?:time|action|tool|request|app|extension)|allow\s+(?:access|tool|app|extension|execution|calling|use)|approve|authorize|grant(?:\s+access)?|accept(?:\s*&\s*continue|\s+and\s+continue)?|permit|consent)(?:\s+(?:once|this\s+time|[\s\w.-]{1,36}))?|(?:仅|僅|单次|單次|本次)?(?:允许|允許)(?:一次|此次|本次|访问|訪問|调用|調用|使用|运行|運行|并继续|並繼續|[\s\w.-]{0,36})?|(?:本次)?(?:同意|批准|授权|授權|信任)(?:并继续|並繼續|访问|訪問|此工具|此操作|[\s\w.-]{0,24})?)$/i;

export const DIALOG_CONFIRM_BTN_RE =
  /^(?:confirm|continue|connect|proceed|yes|ok|agree|run\s+tool|确认|確認|继续|繼續|连接|連接|确定|確定|确认并继续|確認並繼續|好的|是的)$/i;

export const DENY_BTN_RE =
  /不允许|不允許|不同意|取消|拒绝|拒絕|停止|删除|刪除|关闭|關閉|禁止|暂不|暫不|忽略|跳过|跳過|撤回|退出|don'?t\s*allow|do\s*not\s*allow|not\s*allow|never\s*allow|cancel|deny|reject|decline|stop|delete|remove|close|dismiss|block|disallow|refuse|revoke|ignore|skip|abort|no\s*,?\s*thanks/i;

export const APPROVAL_DIALOG_SELECTOR =
  '[role="dialog"], [role="alertdialog"], dialog, .cdk-overlay-container, mat-dialog-container, mat-bottom-sheet-container, [data-testid*="approval" i], [data-test-id*="approval" i], [data-testid*="confirm" i], [data-test-id*="confirm" i], [data-testid*="permission" i], [data-test-id*="permission" i], [data-testid*="consent" i], [data-test-id*="consent" i]';

export const APPROVAL_BTN_SELECTOR =
  '[role="dialog"] button, [role="dialog"] [role="button"], [role="alertdialog"] button, [role="alertdialog"] [role="button"], dialog button, dialog [role="button"], .cdk-overlay-container button, .cdk-overlay-container [role="button"], mat-dialog-container button, mat-dialog-container [role="button"], mat-bottom-sheet-container button, mat-bottom-sheet-container [role="button"], model-response button, model-response [role="button"], section[data-test-id="model-response"] button, section[data-test-id="model-response"] [role="button"], [data-testid*="approval" i] button, [data-test-id*="approval" i] button, [data-testid*="confirm" i] button, [data-test-id*="confirm" i] button, [data-testid*="permission" i] button, [data-test-id*="permission" i] button, [data-testid*="consent" i] button, [data-test-id*="consent" i] button, [data-test-id*="tool" i] button, [data-testid*="tool" i] button';

export const APPROVAL_FAST_GUARD_SELECTOR =
  '[role="dialog"], [role="alertdialog"], mat-dialog-container, mat-bottom-sheet-container, button[data-test-id*="allow" i], button[data-test-id*="approve" i], button[data-test-id*="confirm" i]';

export const TASK_LIMIT_RE =
  /you\s+have\s+too\s+many\s+tasks?\s+running|too\s+many\s+(?:concurrent\s+)?tasks?\s+running|please\s+wait\s+for\s+some\s+(?:tasks?\s+)?to\s+complete|(?:you(?:'ve|\s+have)\s+)?reached\s+your\s+[\w\s-]{0,40}limit|运行中的任务(?:过|太)多|任务数量已达上限|请等待部分任务完成/i;

export const FATAL_ERROR_BANNER_RE =
  /something\s+went\s+wrong|unable\s+to\s+(?:generate|process|complete)|failed\s+to\s+(?:generate|load|send)|rate\s+limit|too\s+many\s+requests|quota\s+exceeded|service\s+unavailable|出了点问题|出错了|无法生成|请求失败/i;

export const WAITING_SUBAGENTS_RE =
  /\bWAITING_FOR_SUBAGENTS\b|waiting\s+for\s+task\s+completion|waiting\s+for\s+subagents?|subagents?\s+(?:are\s+)?(?:running|working|in\s+progress)|running\s+subagents?|等待子代理|等待任务完成|正在运行子任务|子任务运行中/i;

const RESERVED_CHAT_ID_SEGMENTS = new Set(['app', 'new', 'usage', 'settings', 'gems', 'gem']);
const THOUGHTS_SELECTOR = 'model-thoughts, [data-testid="spark-thinking-steps"], [data-test-id="spark-thinking-steps"]';
const ACTION_BAR_SELECTOR =
  '[data-testid="chat-response-action-bar"], [data-test-id="chat-response-action-bar"], message-actions';
const SUBAGENTS_ROW_SELECTOR = '[data-testid="subagents-status-row"], [data-test-id="subagents-status-row"]';
const APPROVAL_COOLDOWN_MS = 1800;

export function extractChatId(urlOrId: string | null | undefined): string {
  if (!urlOrId) return '';
  const raw = String(urlOrId).trim();
  if (!raw) return '';
  let pathname = raw;
  try {
    pathname = /^https?:\/\//i.test(raw) ? new URL(raw).pathname : raw.split(/[?#]/)[0];
  } catch {
    pathname = raw.split(/[?#]/)[0];
  }
  const segments = pathname.split('/').filter(Boolean);
  const appIdx = segments.findIndex(seg => seg.toLowerCase() === 'app');
  if (appIdx !== -1 && appIdx + 1 < segments.length) {
    const candidate = segments[appIdx + 1];
    if (/^[A-Za-z0-9_-]+$/.test(candidate) && !RESERVED_CHAT_ID_SEGMENTS.has(candidate.toLowerCase())) {
      return candidate;
    }
  }
  return '';
}

export function detectTaskLimitError(text: string | null | undefined, fromBanner = false): string {
  const trimmed = (text || '').trim();
  if (!trimmed) return '';
  if (!fromBanner && (trimmed.length > 500 || trimmed.includes('```'))) return '';
  return TASK_LIMIT_RE.test(trimmed) ? trimmed : '';
}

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

export function extractButtonCleanText(btn: HTMLElement): string {
  let clean = '';
  try {
    if (
      btn.querySelector(
        'mat-icon, svg, .material-icons, .material-symbols-outlined, .google-symbols, [aria-hidden="true"]',
      )
    ) {
      const clone = btn.cloneNode(true) as HTMLElement;
      clone
        .querySelectorAll(
          'mat-icon, svg, .material-icons, .material-symbols-outlined, .google-symbols, [aria-hidden="true"]',
        )
        .forEach(node => node.remove());
      clean = (clone.innerText || clone.textContent || '').trim().replace(/\s+/g, ' ');
    }
  } catch {
    // Fallback to direct text read
  }
  return clean || (btn.innerText || btn.textContent || '').trim().replace(/\s+/g, ' ');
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

function hasVisibleActionBar(node: Element): boolean {
  const bar = node.querySelector<HTMLElement>(ACTION_BAR_SELECTOR);
  return Boolean(bar && isVisible(bar));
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

export function inspectModelResponseNode(node: Element): Omit<LatestModelInfo, 'count' | 'latestNode'> {
  const isNeon = node.tagName.toLowerCase() === 'section' && node.getAttribute('data-test-id') === 'model-response';
  const variant = isNeon ? 'neon' : 'classic';
  const hasActionBar = hasVisibleActionBar(node);
  const contentParts: string[] = [];
  const thinkingParts: string[] = [];
  const statusParts: string[] = [];

  if (isNeon) {
    const msgContents = Array.from(node.querySelectorAll<HTMLElement>('message-content'))
      .filter(el => !el.closest(`${THOUGHTS_SELECTOR}, ${ACTION_BAR_SELECTOR}`))
      .filter(el => isVisible(el));
    if (msgContents.length > 0) {
      for (const el of msgContents) {
        const txt = readElementText(el);
        if (txt) contentParts.push(txt);
      }
      for (const el of Array.from(node.querySelectorAll(THOUGHTS_SELECTOR))) {
        const txt = readElementText(el);
        if (txt) {
          thinkingParts.push(txt);
          statusParts.push(txt);
        }
      }
      const subRow = node.querySelector(SUBAGENTS_ROW_SELECTOR);
      const subTxt = readElementText(subRow);
      if (subTxt) statusParts.push(subTxt);
    } else {
      for (const child of Array.from(node.children)) {
        const tid = child.getAttribute('data-testid') || child.getAttribute('data-test-id') || '';
        const cls = typeof (child as HTMLElement).className === 'string' ? (child as HTMLElement).className : '';
        if (tid === 'chat-response-action-bar') continue;
        if (tid === 'subagents-status-row') {
          const txt = readElementText(child);
          if (txt) statusParts.push(txt);
          continue;
        }
        if (!isVisible(child as HTMLElement)) continue;
        if (tid === 'spark-thinking-steps' || child.tagName.toLowerCase() === 'model-thoughts') {
          const txt = readElementText(child);
          if (txt) {
            thinkingParts.push(txt);
            statusParts.push(txt);
          }
          continue;
        }
        if (/tool-call|tool-card|tool-running|subagent|activity|status-row|response-footer|actions-container/i.test(cls)) {
          const txt = readElementText(child);
          if (txt) statusParts.push(txt);
          continue;
        }
        const txt = readElementText(child);
        if (!txt) continue;
        const looksLikeMarkdown =
          /markdown|response-content|model-response-text/i.test(cls) ||
          /markdown|response-content/i.test(tid) ||
          Boolean(child.querySelector('.markdown, .markdown-main-panel, message-content'));
        if (
          child.querySelector('[role="progressbar"], mat-progress-spinner, mat-progress-bar, [class*="spinner" i]') &&
          !looksLikeMarkdown
        ) {
          statusParts.push(txt);
          continue;
        }
        if (!hasActionBar && !looksLikeMarkdown && WAITING_SUBAGENTS_RE.test(txt)) {
          statusParts.push(txt);
          continue;
        }
        contentParts.push(txt);
      }
    }
  } else {
    for (const el of Array.from(node.querySelectorAll(THOUGHTS_SELECTOR))) {
      const txt = readElementText(el);
      if (txt) thinkingParts.push(txt);
    }
    const msgContents = Array.from(node.querySelectorAll<HTMLElement>('message-content')).filter(
      el => !el.closest(`${THOUGHTS_SELECTOR}, ${ACTION_BAR_SELECTOR}`),
    );
    for (const el of msgContents) {
      const txt = readElementText(el);
      if (txt) contentParts.push(txt);
    }
    if (contentParts.length === 0) {
      const fallback = readElementText(node);
      if (fallback) contentParts.push(fallback);
    }
  }

  const contentText = contentParts.join('\n\n').trim();
  const thinkingText = thinkingParts.join('\n\n').trim();
  const statusText = statusParts.join('\n').trim();
  const rawText = contentText || thinkingText || readElementText(node);
  const subRow = node.querySelector<HTMLElement>(SUBAGENTS_ROW_SELECTOR);
  const hasSubagentsStatus = Boolean(subRow && isVisible(subRow));
  const hasActiveSubagents =
    hasSubagentsStatus ||
    (!hasActionBar &&
      (WAITING_SUBAGENTS_RE.test(statusText) ||
        Boolean(node.querySelector('[role="progressbar"], mat-progress-spinner, mat-progress-bar'))));
  const taskLimitError = detectTaskLimitError(contentText || rawText, false);

  return {
    variant,
    isNeon,
    contentText,
    thinkingText,
    rawText,
    hasFinalContent: Boolean(contentText),
    hasActionBar,
    hasActiveSubagents,
    hasSubagentsStatus,
    hasPendingApproval: false,
    taskLimitError,
  };
}

export function getLatestModelInfo(): LatestModelInfo {
  const bannerLimit = detectTaskLimitError(detectErrorBanner(), true);
  const hasPendingApproval = findApprovalButtons().length > 0;
  const neonNodes = Array.from(document.querySelectorAll('section[data-test-id="model-response"]'));
  if (neonNodes.length > 0) {
    const latestNode = neonNodes[neonNodes.length - 1];
    const info = inspectModelResponseNode(latestNode);
    return {
      ...info,
      variant: 'neon',
      isNeon: true,
      count: neonNodes.length,
      latestNode,
      hasPendingApproval: info.hasPendingApproval || hasPendingApproval,
      taskLimitError: info.taskLimitError || bannerLimit,
    };
  }
  const classicNodes = Array.from(document.querySelectorAll('model-response'));
  if (classicNodes.length > 0) {
    const latestNode = classicNodes[classicNodes.length - 1];
    const info = inspectModelResponseNode(latestNode);
    return {
      ...info,
      variant: 'classic',
      isNeon: false,
      count: classicNodes.length,
      latestNode,
      hasPendingApproval: info.hasPendingApproval || hasPendingApproval,
      taskLimitError: info.taskLimitError || bannerLimit,
    };
  }
  const isNeonPage = Boolean(
    document.querySelector('section[data-test-id="user-query"], div[data-test-id="prompt-input"]'),
  );
  const isClassicPage = Boolean(document.querySelector('user-query'));
  return {
    variant: isNeonPage ? 'neon' : isClassicPage ? 'classic' : 'unknown',
    isNeon: isNeonPage,
    count: 0,
    latestNode: null,
    contentText: '',
    thinkingText: '',
    rawText: '',
    hasFinalContent: false,
    hasActionBar: false,
    hasActiveSubagents: false,
    hasSubagentsStatus: false,
    hasPendingApproval,
    taskLimitError: bannerLimit,
  };
}

export function createCompletionState(): CompletionState {
  return {
    sawActivity: false,
    sawGenerationCycle: false,
    sawActionBarCleared: false,
    lastText: '',
    stableCount: 0,
  };
}

export function evaluateCompletionStep(
  baseline: CompletionBaseline,
  state: CompletionState,
  input: {
    errBanner: string;
    latestInfo: LatestModelInfo;
    generating: boolean;
    hasPendingApproval: boolean;
    fatalErrorBannerRe?: RegExp;
  },
): CompletionStepResult {
  const bannerLimit = detectTaskLimitError(input.errBanner, true);
  if (bannerLimit) {
    return {
      kind: 'error',
      errorMessage: `GEMINI_TASK_LIMIT: ${bannerLimit}`,
      nextState: { ...state, sawActionBarCleared: Boolean(state.sawActionBarCleared), stableCount: 0 },
    };
  }

  const { latestInfo, generating, hasPendingApproval } = input;
  const actionBarClearedNow = baseline.hasActionBar && !latestInfo.hasActionBar;
  const sawActionBarCleared = Boolean(state.sawActionBarCleared) || actionBarClearedNow || !baseline.hasActionBar;
  const sawGenerationCycle =
    state.sawGenerationCycle || generating || actionBarClearedNow || latestInfo.hasActiveSubagents || hasPendingApproval;
  const isNewNode = latestInfo.latestNode !== null && latestInfo.latestNode !== baseline.lastNode;
  const hasNewModelResponse =
    latestInfo.count > baseline.modelCount ||
    (isNewNode && (sawGenerationCycle || (latestInfo.hasFinalContent && latestInfo.contentText !== baseline.lastModelText))) ||
    (sawGenerationCycle && sawActionBarCleared && !generating && latestInfo.hasActionBar && latestInfo.hasFinalContent) ||
    (state.sawActivity && latestInfo.hasFinalContent && latestInfo.contentText !== baseline.lastModelText);

  if (latestInfo.taskLimitError && (hasNewModelResponse || latestInfo.taskLimitError !== baseline.taskLimitError)) {
    return {
      kind: 'error',
      errorMessage: `GEMINI_TASK_LIMIT: ${latestInfo.taskLimitError}`,
      nextState: { ...state, sawGenerationCycle, sawActionBarCleared, stableCount: 0 },
    };
  }

  const fatalRe = input.fatalErrorBannerRe ?? FATAL_ERROR_BANNER_RE;
  if (
    input.errBanner &&
    input.errBanner !== baseline.errorBanner &&
    fatalRe.test(input.errBanner) &&
    !latestInfo.hasActionBar
  ) {
    return {
      kind: 'error',
      errorMessage: `GEMINI_ERROR_BANNER: ${input.errBanner}`,
      nextState: { ...state, sawGenerationCycle, sawActionBarCleared, stableCount: 0 },
    };
  }

  const currentAnyText = latestInfo.contentText || latestInfo.thinkingText || latestInfo.rawText;
  const sawActivity =
    state.sawActivity ||
    generating ||
    hasNewModelResponse ||
    latestInfo.hasActiveSubagents ||
    hasPendingApproval ||
    Boolean(currentAnyText && currentAnyText !== baseline.lastModelText);

  if (
    sawActivity &&
    !generating &&
    hasNewModelResponse &&
    latestInfo.hasFinalContent &&
    latestInfo.hasActionBar &&
    !latestInfo.hasActiveSubagents &&
    !hasPendingApproval
  ) {
    const text = latestInfo.contentText;
    if (text && text === state.lastText) {
      const stableCount = state.stableCount + 1;
      const nextState: CompletionState = {
        sawActivity,
        sawGenerationCycle,
        sawActionBarCleared,
        lastText: text,
        stableCount,
      };
      if (stableCount >= 2) {
        return { kind: 'complete', reply: text, nextState };
      }
      return { kind: 'pending', nextState };
    }
    return {
      kind: 'pending',
      nextState: {
        sawActivity,
        sawGenerationCycle,
        sawActionBarCleared,
        lastText: text,
        stableCount: 1,
      },
    };
  }

  return {
    kind: 'pending',
    nextState: {
      sawActivity,
      sawGenerationCycle,
      sawActionBarCleared,
      lastText: latestInfo.contentText || state.lastText,
      stableCount: 0,
    },
  };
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

function collectApprovalCandidates(root: Document | ShadowRoot, out: Set<HTMLElement>): void {
  try {
    root.querySelectorAll<HTMLElement>(APPROVAL_BTN_SELECTOR).forEach(el => out.add(el));
  } catch {
    // Ignore selector errors on synthetic roots
  }
  try {
    const all = root.querySelectorAll('*');
    for (let i = 0; i < all.length; i += 1) {
      const sr = (all[i] as HTMLElement).shadowRoot;
      if (sr) collectApprovalCandidates(sr, out);
    }
  } catch {
    // Ignore closed or restricted shadow roots
  }
}

function isInApprovalCooldown(tracker: ApprovalTracker | undefined, el: HTMLElement): boolean {
  if (!tracker) return false;
  if (tracker instanceof WeakMap) {
    const clickedAt = tracker.get(el);
    return typeof clickedAt === 'number' && Date.now() - clickedAt < APPROVAL_COOLDOWN_MS;
  }
  return tracker.has(el);
}

export function isApprovalButton(btn: HTMLElement): boolean {
  if (!isVisible(btn)) return false;
  if ((btn as HTMLButtonElement).disabled || btn.getAttribute('aria-disabled') === 'true') return false;
  if (
    btn.closest(
      'code-block, pre, message-actions, [data-testid="chat-response-action-bar"], [data-test-id="chat-response-action-bar"]',
    )
  ) {
    return false;
  }
  const text = extractButtonCleanText(btn);
  const aria = (btn.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ');
  const label = text || aria;
  if (!label || label.length > 60 || DENY_BTN_RE.test(label) || (aria && DENY_BTN_RE.test(aria))) return false;
  if (
    ALWAYS_ALLOW_BTN_RE.test(label) ||
    (aria && ALWAYS_ALLOW_BTN_RE.test(aria)) ||
    ALLOW_BTN_RE.test(label) ||
    (aria && ALLOW_BTN_RE.test(aria))
  ) {
    return true;
  }
  const inDialog = Boolean(btn.closest(APPROVAL_DIALOG_SELECTOR));
  return inDialog && (DIALOG_CONFIRM_BTN_RE.test(label) || Boolean(aria && DIALOG_CONFIRM_BTN_RE.test(aria)));
}

export function findApprovalButtons(clickedTracker?: ApprovalTracker): HTMLElement[] {
  const candidates = new Set<HTMLElement>();
  collectApprovalCandidates(document, candidates);
  return Array.from(candidates).filter(btn => {
    if (isInApprovalCooldown(clickedTracker, btn) || !isVisible(btn)) return false;
    return isApprovalButton(btn);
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
      buttons: approvalBtns.map(b =>
        (extractButtonCleanText(b) || b.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' '),
      ),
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
