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

export function parseQuotaSection(lines: string[], startIdx: number, endIdx: number): QuotaWindow {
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

export function extractAccountLabel(): string {
  const el = document.querySelector<HTMLElement>('a[aria-label*="Google 账号"], a[aria-label*="Google Account"]');
  const aria = el?.getAttribute('aria-label') || '';
  const emailMatch = aria.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
  if (emailMatch) return emailMatch[0];
  return aria.replace(/\s+/g, ' ').trim();
}

export async function handleGetUsage(timeoutMs = 12000): Promise<GeminiUsageInfo> {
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
