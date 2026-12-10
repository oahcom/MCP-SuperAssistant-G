#!/usr/bin/env node
import fs from 'node:fs';

const BASE = process.env.GEMINI_BRIDGE_URL || 'http://127.0.0.1:3399';

function usage() {
  console.log(`Usage:
  node scripts/gemini-bridge/gemini_send.mjs --health
  node scripts/gemini-bridge/gemini_send.mjs --tabs
  node scripts/gemini-bridge/gemini_send.mjs --usage [--client <id>] [--tab <tabId>] [--refresh] [--json]
  node scripts/gemini-bridge/gemini_send.mjs --quota [--json]
  node scripts/gemini-bridge/gemini_send.mjs --tail [--tab <tabId> | --conv <id_or_url>] [--json]
  node scripts/gemini-bridge/gemini_send.mjs --new <prompt | @file> [--model <name|any>] [--mode <task|chat>] [--keep-tab] [--no-wait] [--timeout <ms>] [--json]
  node scripts/gemini-bridge/gemini_send.mjs [--tab <tabId> | --conv <id_or_url>] <prompt | @file> [--close] [--keep-tab] [--model <name|any>] [--mode <task|chat>] [--no-wait] [--timeout <ms>] [--json]
  node scripts/gemini-bridge/gemini_send.mjs --close-tab <tabId>
  node scripts/gemini-bridge/gemini_send.mjs --cleanup-blank`);
}

async function req(path, method = 'GET', body) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

function resolvePrompt(arg) {
  if (arg && arg.startsWith('@')) {
    const candidate = arg.slice(1);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return fs.readFileSync(candidate, 'utf8');
    }
  }
  return arg;
}

const args = process.argv.slice(2);
if (args.length === 0 || args.includes('-h') || args.includes('--help')) {
  usage();
  process.exit(0);
}

let mode = 'send';
let tabId;
let clientId;
let conv;
let model = 'neon';
let modeFlag;
let toolsList = ['Rmc', 'Chatgpt Session Ops'];
let refresh = false;
let keepTab = false;
let forceClose = false;
let closeTabId;
let newChat = false;
let wait = true;
let asJson = false;
let timeoutMs = 180000;
const positional = [];

for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--health') mode = 'health';
  else if (a === '--tabs') mode = 'tabs';
  else if (a === '--usage') mode = 'usage';
  else if (a === '--quota') mode = 'quota';
  else if (a === '--tail') mode = 'tail';
  else if (a === '--new') newChat = true;
  else if (a === '--no-wait') wait = false;
  else if (a === '--refresh') refresh = true;
  else if (a === '--no-refresh') refresh = false;
  else if (a === '--keep-tab') keepTab = true;
  else if (a === '--close') forceClose = true;
  else if (a === '--close-tab') { mode = 'close-tab'; closeTabId = Number(args[++i]); }
  else if (a === '--cleanup-blank') mode = 'cleanup-blank';
  else if (a === '--json') asJson = true;
  else if (a === '--tab') tabId = Number(args[++i]);
  else if (a === '--client') clientId = Number(args[++i]);
  else if (a === '--conv') conv = args[++i];
  else if (a === '--model') model = args[++i];
  else if (a === '--mode') modeFlag = args[++i];
  else if (a === '--tools') toolsList = args[++i].split(',').map((s) => s.trim()).filter(Boolean);
  else if (a === '--no-tools') toolsList = [];
  else if (a === '--task') modeFlag = 'task';
  else if (a === '--chat') modeFlag = 'chat';
  else if (a === '--timeout') timeoutMs = Number(args[++i]);
  else positional.push(a);
}

try {
  if (mode === 'health') {
    console.log(JSON.stringify(await req('/health'), null, 2));
  } else if (mode === 'close-tab') {
    console.log(JSON.stringify(await req('/close-tab', 'POST', { tabId: closeTabId }), null, 2));
  } else if (mode === 'cleanup-blank') {
    const data = await req('/tabs');
    const blanks = (data.tabs || []).filter((t) => /^https:\/\/gemini\.google\.com\/app\/?$/.test(t.url || ''));
    for (const t of blanks) {
      await req('/close-tab', 'POST', { tabId: t.id });
      console.log(`Closed blank tab [${t.id}] ${t.url}`);
    }
    if (!blanks.length) console.log('No blank /app tabs found.');
  } else if (mode === 'quota') {
    const data = await req('/quota-cache');
    if (asJson) {
      console.log(JSON.stringify(data, null, 2));
    } else {
      console.log(`Quota cache: ${data.file} (updatedAt=${data.updatedAt || '-'})`);
      for (const a of Object.values(data.accounts || {})) {
        const fh = a.fiveHour || {};
        const wk = a.weekly || {};
        console.log(
          `- ${a.account} [client=${a.clientId ?? '?'}, plan=${a.plan || '-'}] | 5h可用=${fh.availablePercent ?? '?'}% (刷新: ${fh.resetText || '-'}) | 周可用=${wk.availablePercent ?? '?'}% (刷新: ${wk.resetText || '-'}) | checked=${a.checkedAt}`,
        );
      }
    }
  } else if (mode === 'usage') {
    const params = new URLSearchParams();
    if (clientId) params.set('clientId', String(clientId));
    if (tabId) params.set('tabId', String(tabId));
    if (refresh) params.set('refresh', '1');
    const q = params.toString() ? `?${params.toString()}` : '';
    const data = await req(`/usage${q}`);
    if (asJson) {
      console.log(JSON.stringify(data, null, 2));
    } else {
      for (const u of data.usages || []) {
        if (u.ok === false) {
          console.log(`[client ${u.clientId ?? '?'}] ERROR: ${u.error}`);
          continue;
        }
        const fh = u.fiveHour || {};
        const wk = u.weekly || {};
        console.log(
          `[${u.account || 'client ' + (u.clientId ?? '?')}] plan=${u.plan || '-'} | 5h可用=${fh.availablePercent ?? '?'}% (刷新: ${fh.resetText || '-'}) | 周可用=${wk.availablePercent ?? '?'}% (刷新: ${wk.resetText || '-'}) | ${u.updatedText || ''}`,
        );
      }
    }
  } else if (mode === 'tabs') {
    const data = await req('/tabs');
    if (asJson) {
      console.log(JSON.stringify(data, null, 2));
    } else {
      for (const t of data.tabs || []) {
        console.log(`[${t.id}]${t.active ? '*' : ' '} ${t.title} (${t.url})`);
      }
      if (!data.tabs?.length) console.log('(no gemini.google.com tabs open)');
    }
  } else if (mode === 'tail') {
    const params = new URLSearchParams();
    if (tabId) params.set('tabId', String(tabId));
    if (conv) params.set('conv', conv);
    const q = params.toString() ? `?${params.toString()}` : '';
    const data = await req(`/messages${q}`);
    if (asJson) {
      console.log(JSON.stringify(data, null, 2));
    } else {
      console.log(`Tab [${data.tabId}] ${data.title} (${data.url}) generating=${data.isGenerating}`);
      for (const t of data.turns || []) {
        console.log(`\n--- [${t.index}] ${t.role.toUpperCase()} ---\n${t.text}`);
      }
    }
  } else {
    let promptText = positional.join(' ');
    if (!promptText && !process.stdin.isTTY) {
      promptText = fs.readFileSync(0, 'utf8');
    } else {
      promptText = resolvePrompt(promptText);
    }
    if (!promptText?.trim()) {
      throw new Error('Empty prompt. Pass text, @file, or pipe stdin.');
    }
    const data = await req('/send', 'POST', {
      prompt: promptText,
      tabId,
      conv,
      newChat,
      model,
      mode: modeFlag ?? (newChat ? 'task' : undefined),
      tools: toolsList,
      closeAfter: forceClose ? true : keepTab ? false : undefined,
      wait,
      timeoutMs,
    });
    if (asJson) {
      console.log(JSON.stringify(data, null, 2));
    } else {
      const extras = [data.model ? `model=${data.model}` : '', data.mode ? `mode=${data.mode}` : ''].filter(Boolean).join(' ');
      console.log(`SEND_OK tab=${data.tabId} url=${data.url}${extras ? ' ' + extras : ''}`);
      if (data.reply !== undefined) {
        console.log(`\n${data.reply}`);
      }
    }
  }
} catch (err) {
  console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
