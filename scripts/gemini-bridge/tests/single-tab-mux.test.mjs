import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parsePositiveInt,
  resolveWsTimingConfig,
  extractChatId,
  classifyBridgeError,
  normalizeSendResponse,
} from '../bridge-core.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');

// 1. Verify bridge-core utilities
assert.equal(parsePositiveInt('5', 3, 1, 10), 5);
assert.equal(parsePositiveInt('0', 3, 1, 10), 3);
assert.equal(parsePositiveInt('99', 3, 1, 10), 10);
assert.equal(extractChatId('https://gemini.google.com/app/a60f67023352365f'), 'a60f67023352365f');
assert.equal(extractChatId('https://gemini.google.com/app'), '');
assert.equal(extractChatId('https://gemini.google.com/u/1/app/deadbeef1234?hl=en'), 'deadbeef1234');

const wsTiming = resolveWsTimingConfig({ GEMINI_WS_PING_INTERVAL_MS: '15000', GEMINI_WS_ZOMBIE_TIMEOUT_MS: '90000' });
assert.deepEqual(wsTiming, { pingIntervalMs: 15000, zombieTimeoutMs: 90000 });

const errInfo = classifyBridgeError(new Error('GEMINI_TASK_LIMIT: You have too many tasks running'));
assert.equal(errInfo.errorCode, 'GEMINI_TASK_LIMIT');
assert.equal(errInfo.retryable, true);

const norm = normalizeSendResponse({ url: 'https://gemini.google.com/app/abc1234567', reply: 'ok' });
assert.equal(norm.chatId, 'abc1234567');

// 2. Verify CN/EN auto-approve regexes from gemini-bridge-dom.ts
const domSrc = fs.readFileSync(path.join(repoRoot, 'pages/content/src/services/gemini-bridge-dom.ts'), 'utf8');
const extractRe = name => {
  const m = domSrc.match(new RegExp(`export const ${name} =\\s*(\\/[^\\n]+\\/[a-z]*);`));
  assert(m, `Missing regex export ${name}`);
  return eval(m[1]);
};

const ALWAYS_RE = extractRe('ALWAYS_ALLOW_BTN_RE');
const ALLOW_RE = extractRe('ALLOW_BTN_RE');
const DIALOG_RE = extractRe('DIALOG_CONFIRM_BTN_RE');
const DENY_RE = extractRe('DENY_BTN_RE');

function classifyButton(text, inDialog = true) {
  const n = text.trim().replace(/\s+/g, ' ');
  if (!n || n.length > 60 || DENY_RE.test(n)) return 'DENY';
  if (ALWAYS_RE.test(n)) return 'ALWAYS';
  if (ALLOW_RE.test(n)) return 'ALLOW';
  if (inDialog && DIALOG_RE.test(n)) return 'DIALOG_CONFIRM';
  return 'IGNORE';
}

for (const c of [
  '始终允许', '总是允许', '始終允許', 'Always allow', 'Always allow Rmc', 'Allow for this session', 'Trust this tool',
]) {
  assert.equal(classifyButton(c), 'ALWAYS', `Expected ALWAYS: ${c}`);
}
for (const c of ['允许', '允许一次', '本次允许', '同意', '批准', '授权', 'Allow', 'Allow once', 'Approve', 'Grant access']) {
  assert.equal(classifyButton(c), 'ALLOW', `Expected ALLOW: ${c}`);
}
for (const c of ['确认', '继续', 'Confirm', 'Continue', 'Proceed', 'Run tool']) {
  assert.equal(classifyButton(c, true), 'DIALOG_CONFIRM', `Expected DIALOG_CONFIRM in dialog: ${c}`);
  assert.equal(classifyButton(c, false), 'IGNORE', `Expected IGNORE outside dialog: ${c}`);
}
for (const c of ['不允许', '不同意', '取消', '拒绝', "Don't allow", 'Never allow', 'Cancel', 'Deny', 'Reject', 'Stop']) {
  assert.equal(classifyButton(c, true), 'DENY', `Expected DENY: ${c}`);
}

// 3. Verify server.mjs unmounted-RMC detector & key invariants
const srvSrc = fs.readFileSync(path.join(repoRoot, 'scripts/gemini-bridge/server.mjs'), 'utf8');
const rmcMatch = srvSrc.match(/const UNMOUNTED_RMC_RE = (\/.+\/[a-z]*);/);
assert(rmcMatch, 'Missing UNMOUNTED_RMC_RE in server.mjs');
const UNMOUNTED_RMC_RE = eval(rmcMatch[1]);
for (const sample of [
  '当前会话未挂载 vm-43-ubuntu 的 Rmc 工具',
  '当前环境未加载 Rmc 扩展',
  'Rmc tool is not available in this session',
  'NO_RMC_TOOL',
]) {
  assert.equal(UNMOUNTED_RMC_RE.test(sample), true, `Expected unmounted Rmc match: ${sample}`);
}
assert.equal(UNMOUNTED_RMC_RE.test('已成功调用 Rmc list_devices，返回 ["node-a"]'), false);
assert.equal(srvSrc.includes('/home/ubuntu/'), false, 'server.mjs should use os.homedir() instead of hardcoded /home/ubuntu/');

console.log('GEMINI_BRIDGE_UNIT_TESTS_PASSED');
