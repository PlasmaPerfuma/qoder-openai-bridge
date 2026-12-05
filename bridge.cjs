
const http = require('http');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.QODER_BRIDGE_PORT || 8788);
const DIR = __dirname;
const NODE = process.execPath;

// ===== 定位 Qoder CN 安装 =====
// 优先级：环境变量 > data/config.json > 默认安装位置自动探测。
// 换机器/换版本只需要改这里，不用动后面的逻辑。
function firstExisting(list) {
  for (const p of list) { try { if (p && fs.existsSync(p)) return p; } catch (e) {} }
  return '';
}
function findWorkerMjs(base) {
  // 版本号会变，所以不写死路径：在 @qoder-ai/* 下找第一个 qoder-worker-runtime.obf.mjs
  const root = path.join(base, 'resources', 'app.asar.unpacked', 'node_modules', '@qoder-ai');
  try {
    for (const pkg of fs.readdirSync(root)) {
      const d = path.join(root, pkg, 'dist', '_worker');
      try {
        const hit = fs.readdirSync(d).find(f => /^qoder-worker-runtime.*\.mjs$/.test(f));
        if (hit) return path.join(d, hit);
      } catch (e) {}
    }
  } catch (e) {}
  return '';
}
let CFG = {};
try { CFG = JSON.parse(fs.readFileSync(process.env.QODER_BRIDGE_CONFIG || path.join(DIR, 'data', 'config.json'), 'utf8')); } catch (e) {}
const LOCAL = process.env.LOCALAPPDATA || '';
const CLI = process.env.QODER_CLI || CFG.cli || firstExisting([
  LOCAL && path.join(LOCAL, 'Programs', 'Qoder CN', 'Qoder CN.exe'),
  LOCAL && path.join(LOCAL, 'Programs', 'Qoder', 'Qoder.exe'),
  'C:\\Program Files\\Qoder CN\\Qoder CN.exe'
]);
const MJS = process.env.QODER_WORKER_MJS || CFG.workerMjs || (CLI ? findWorkerMjs(path.dirname(CLI)) : '');
if (!CLI || !MJS) {
  console.error('[fatal] 找不到 Qoder CN。设置 QODER_CLI / QODER_WORKER_MJS，或在 data/config.json 里写 cli / workerMjs。');
  process.exit(1);
}
console.log('[init] cli=' + CLI);
console.log('[init] worker=' + MJS);
const LOGDIR = path.join(DIR, 'logs');
try { fs.mkdirSync(LOGDIR, { recursive: true }); } catch (e) {}

// ===== credit 台账 =====
// Qoder 没有公开的"查余额"接口（CLI 的 usage 子命令在非交互模式直接报错），
// 每次请求 result 事件里的 total_credits 是唯一可靠来源 → 记账到 data/credits.jsonl。
const DATA_DIR = path.join(DIR, 'data');
try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (e) {}
const CREDIT_LOG = path.join(DATA_DIR, 'credits.jsonl');

// 额度分母（credit）。写在 data/quota.json 里即可，改完下一次请求就生效（不用重启）。
// 不填（0）＝只显示绝对消耗，不显示百分比。
const QUOTA_FILE = path.join(DATA_DIR, 'quota.json');
function readQuota() {
  // resetDay/resetHour：月末窗口从「每月第 resetDay 天 resetHour 点」起算（Qoder 套餐 17 号 0 点刷新）。
  const q = { day: 0, week: 0, month: 0, resetDay: 17, resetHour: 0 };
  try {
    const o = JSON.parse(fs.readFileSync(QUOTA_FILE, 'utf8'));
    for (const k of ['day', 'week', 'month']) { const v = Number(o[k]); if (isFinite(v) && v > 0) q[k] = v; }
    const d = Number(o.resetDay); if (isFinite(d) && d >= 1 && d <= 28) q.resetDay = Math.floor(d);
    const hh = Number(o.resetHour); if (isFinite(hh) && hh >= 0 && hh <= 23) q.resetHour = Math.floor(hh);
  } catch (e) {}
  for (const k of ['day', 'week', 'month']) {
    const v = Number(process.env['QODER_QUOTA_' + k.toUpperCase()] || 0);
    if (isFinite(v) && v > 0) q[k] = v;
  }
  const envDay = Number(process.env.QODER_QUOTA_RESET_DAY || 0);
  if (isFinite(envDay) && envDay >= 1 && envDay <= 28) q.resetDay = Math.floor(envDay);
  return q;
}

let currentModel = '';
let lastContextRatio = null;

function startOfDay(d) { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; }
function startOfWeek(d) { const x = startOfDay(d); const w = (x.getDay() + 6) % 7; x.setDate(x.getDate() - w); return x; }
function startOfMonth(d) { const x = startOfDay(d); x.setDate(1); return x; }

function readCredits() {
  const out = [];
  let raw = '';
  try { raw = fs.readFileSync(CREDIT_LOG, 'utf8'); } catch (e) { return out; }
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try { const o = JSON.parse(t); if (o && typeof o.credits === 'number') out.push(o); } catch (e) {}
  }
  return out;
}

function recordCredits(o) {
  try { fs.appendFileSync(CREDIT_LOG, JSON.stringify(o) + '\n'); } catch (e) {}
}

// ===== 官方额度（Qoder CN CLI 的 daemon 通道）=====
// 把 qoder-worker-runtime 以 --sdk 启动，它就变成一个按行 JSON 通信的守护进程：
//   daemon.initialize → daemon.authenticate{type:'qodercli'}（借本机已登录态，不需要再登录）
//   → daemon.get_usage_info 返回账号的真实额度（total/used/remaining/刷新时间）。
// 这是本地记账之外唯一可信的来源；CLI 的 /usage 斜杠命令在非交互模式会直接拒答。
// 结果缓存 10 分钟并落盘，进程重启后先用旧值顶着，不阻塞对话。
const OFFICIAL_FILE = path.join(DATA_DIR, 'official-usage.json');
const OFFICIAL_TTL = 10 * 60 * 1000;
let officialCache = null;
try { officialCache = JSON.parse(fs.readFileSync(OFFICIAL_FILE, 'utf8')); } catch (e) {}

function officialShape(r) {
  const u = (r && r.usage) || null;
  if (!u) return null;
  const q = u.userQuota || {};
  return {
    total: Number(q.total) || 0,
    used: Number(q.used) || 0,
    remaining: Number(q.remaining) || 0,
    percent: Number(u.totalUsagePercentage != null ? u.totalUsagePercentage : q.percentage) || 0,
    unit: q.unit || 'credits',
    userType: u.userType || '',
    exceeded: !!u.isQuotaExceeded,
    expiresAt: u.expiresAt || null,
    orgQuota: (u.orgResourcePackage && u.orgResourcePackage.available) ? u.orgResourcePackage : null,
    sessionCredits: (r.session && Number(r.session.total_credits)) || 0,
    fetchedAt: Date.now(),
    source: 'qoder-cli-daemon'
  };
}

let officialInflight = null;
function fetchOfficial() {
  if (officialInflight) return officialInflight;
  officialInflight = new Promise(resolve => {
    let child;
    try {
      child = spawn(CLI, [MJS, '--sdk'], {
        env: Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1', QODER_AGENT_SDK_DAEMON: '1' }),
        stdio: ['pipe', 'pipe', 'pipe'], cwd: DIR
      });
    } catch (e) { return resolve(null); }
    let buf = '', done = false, out = null;
    const timer = setTimeout(() => finish(null, 'timeout'), 15000);
    function finish(val, why) {
      if (done) return;
      done = true;
      try { child.kill(); } catch (e) {}
      clearTimeout(timer);
      if (why) log('[official] ' + why);
      resolve(val);
    }
    const send = o => { try { child.stdin.write(JSON.stringify(o) + '\n'); } catch (e) {} };
    child.on('error', e => finish(null, 'spawn failed: ' + e.message));
    child.on('exit', () => finish(out, out ? '' : 'exited before answer'));
    child.stderr.on('data', d => { const s = d.toString().trim(); if (s) log('[official:err] ' + s.slice(0, 200)); });
    child.stdout.on('data', d => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        let o; try { o = JSON.parse(line); } catch (e) { continue; }
        if (o.type !== 'control_response') continue;
        const r = o.response || {};
        if (r.subtype === 'error') {
          if (r.request_id === 'usage' || r.request_id === 'auth' || r.request_id === 'init') finish(null, 'daemon error: ' + String(r.error || '').slice(0, 140));
          continue;
        }
        if (r.request_id === 'init') {
          send({ type: 'control_request', request_id: 'auth', request: { type: 'daemon.authenticate', auth: { type: 'qodercli' } } });
        } else if (r.request_id === 'auth') {
          if (!r.response || r.response.authenticated === false) return finish(null, 'no local Qoder login');
          send({ type: 'control_request', request_id: 'usage', request: { type: 'daemon.get_usage_info' } });
        } else if (r.request_id === 'usage') {
          out = officialShape(r.response);
          finish(out, out ? 'ok' : 'empty usage');
        }
      }
    });
    send({ type: 'control_request', request_id: 'init', request: { type: 'daemon.initialize', daemon_protocol_version: 2, sdk_version: '1.0.61', capabilities: ['multi_session_v2', 'daemon_queries_v1'] } });
  }).then(v => {
    officialInflight = null;
    if (v) {
      officialCache = v;
      try { fs.writeFileSync(OFFICIAL_FILE, JSON.stringify(v, null, 2)); } catch (e) {}
    }
    return v;
  });
  return officialInflight;
}
function officialUsage(force) {
  const fresh = officialCache && (Date.now() - Number(officialCache.fetchedAt || 0)) < OFFICIAL_TTL;
  if (!force && fresh) return Promise.resolve(officialCache);
  return fetchOfficial().catch(() => officialCache || null);
}

function windowStats(records, from, to) {
  let credits = 0, requests = 0;
  for (const r of records) { if (r.at >= from && r.at < to) { credits += r.credits; requests += 1; } }
  return { credits: Math.round(credits * 10000) / 10000, requests };
}

// 套餐周期起点：每月第 resetDay 天 resetHour 点（本机时区）。今天还没到那一天就回退一个月。
function cycleStart(d, resetDay, resetHour) {
  const today = startOfDay(d);
  const anchor = new Date(today.getFullYear(), today.getMonth(), resetDay, resetHour || 0, 0, 0, 0);
  if (anchor.getTime() > today.getTime()) anchor.setMonth(anchor.getMonth() - 1);
  return anchor;
}
function creditSnapshot() {
  const now = new Date();
  const QUOTA = readQuota();
  const records = readCredits();
  const d0 = startOfDay(now), w0 = startOfWeek(now);
  const m0 = cycleStart(now, QUOTA.resetDay, QUOTA.resetHour);
  const nowMs = now.getTime();
  const end = nowMs + 1;
  // mk：额度窗口 + 按当前速度外推到周期结束的预估值（forecast）
  const mk = (from, to, quota) => {
    const st = windowStats(records, from.getTime(), end);
    const pct = quota > 0 ? Math.min(100, Math.round(st.credits / quota * 10000) / 100) : null;
    const out = { credits: st.credits, requests: st.requests, percent: pct, quota: quota || null,
                  periodStart: from.getTime(), resetsAt: to.toISOString() };
    if (quota > 0) {
      const period = to.getTime() - from.getTime();
      const elapsed = nowMs - from.getTime();
      // 周期刚开始样本太少，外推会胡说（不足 2% 或 30 分钟跳过）
      if (elapsed > Math.max(period * 0.02, 30 * 60 * 1000) && period > 0) {
        const projCredits = Math.round(st.credits / elapsed * period * 100) / 100;
        out.forecastCredits = projCredits;
        out.forecastPercent = Math.round(projCredits / quota * 1000) / 10;
        if (st.credits > 0) {
          const topAt = from.getTime() + quota / st.credits * elapsed;
          if (topAt < to.getTime()) out.forecastTopAt = Math.round(topAt);
        }
      }
    }
    return out;
  };
  const nextDay = new Date(d0); nextDay.setDate(nextDay.getDate() + 1);
  const nextWeek = new Date(w0); nextWeek.setDate(nextWeek.getDate() + 7);
  const nextMonth = new Date(m0); nextMonth.setMonth(nextMonth.getMonth() + 1);
  const last = records.length ? records[records.length - 1] : null;
  // 月度窗口优先用官方 daemon 的数字（账号真额度）；拿不到才退回本机账本。
  // 本地账本保留在 localMonth 里，方便对照「官方算了多少 / 桥看了多少」。
  const localMonth = mk(m0, nextMonth, QUOTA.month);
  let month = localMonth;
  if (officialCache && Number(officialCache.total) > 0) {
    const period = nextMonth.getTime() - m0.getTime();
    const elapsed = nowMs - m0.getTime();
    const used = Number(officialCache.used) || 0;
    month = {
      credits: used, requests: localMonth.requests,
      percent: Number(officialCache.percent), quota: Number(officialCache.total),
      remaining: Number(officialCache.remaining), unit: officialCache.unit || 'credits',
      periodStart: m0.getTime(), resetsAt: new Date(Number(officialCache.expiresAt) || nextMonth).toISOString(),
      source: 'official', fetchedAt: officialCache.fetchedAt,
    };
    // 按官方已用速度外推到周期结束；样本太少（不足 2%）不外推，避免吓人。
    if (elapsed > Math.max(period * 0.02, 30 * 60 * 1000) && used > 0) {
      const proj = Math.round(used / elapsed * period * 100) / 100;
      month.forecastCredits = proj;
      month.forecastPercent = Math.round(proj / Number(officialCache.total) * 1000) / 10;
    }
  }
  return {
    ok: true, currency: 'CNY', generatedAt: now.toISOString(),
    resetDay: QUOTA.resetDay, resetHour: QUOTA.resetHour,
    today: mk(d0, nextDay, QUOTA.day),
    week: mk(w0, nextWeek, QUOTA.week),
    month,
    localMonth,
    last: last ? { credits: last.credits, model: last.model, at: last.at, contextRatio: last.contextRatio } : null,
    contextRatio: lastContextRatio,
    totalRecords: records.length,
    official: officialCache
  };
}

const MODEL_MAP = {
  'qoder-auto': 'Auto',
  'qoder-fast': 'Fast',
  'qoder-qwen4-max': 'Qwen4-Max',
  'qoder-qwen3.8-max': 'Qwen3.8-Max',
  'qoder-qwen3.8-flash': 'Qwen3.8-Flash',
  'qoder-minimax-m4': 'MiniMax-M4',
  'qoder-step-5': 'Step-5',
  'qoder-deepseek-v4-pro': 'DeepSeek-V4-Pro',
  'qoder-deepseek-flash': 'DeepSeek-Flash',
  'qoder-glm-5.4': 'GLM-5.4',
  'qoder-glm-5.3': 'GLM-5.3',
  'qoder-glm-5.3-flash': 'GLM-5.3-Flash',
  'qoder-kimi-k3.1-pro': 'Kimi-K3.1-Pro',
  'qoder-kimi-k2.8-preview': 'Kimi-K2.8-Preview',
  'qoder-minimax-m3.1-flash': 'MiniMax-M3.1-Flash'
};

const IDENTITY = [
  'You are running as the model behind an OpenAI-compatible host application. The host drives the conversation; you are the model it calls.',
  'Do not claim to be Qoder, QoderCN, or a product of Alibaba. Beyond that, describe yourself however is truthful for you (model name and vendor are fine) — just make clear you are operating inside the host application.',
  'Your tools are not native: the host exposes them to you through an MCP bridge named "bridge".',
  'To use a tool, first call mcp_get with {"toolName":"mcp__bridge__<ToolName>"} to read its schema, then call mcp_call with {"toolName":"mcp__bridge__<ToolName>","arguments":{...}}.',
  'Never invent tool names or arguments; only use tools that mcp_list or mcp_get report.',
  'Always prefer calling a tool over guessing. Answer in the language the user uses.'
].join(' ');

const log = (...a) => {
  const line = new Date().toISOString() + ' ' + a.map(x => typeof x === 'string' ? x : JSON.stringify(x)).join(' ');
  console.log(line);
  try { fs.appendFileSync(path.join(LOGDIR, 'bridge-' + new Date().toISOString().slice(0, 10) + '.log'), line + '\n'); } catch (e) {}
};

let dshTools = [];
let worker = null;
let workerKey = '';
let workerBuf = '';
let pendingCall = null;
let turnResolver = null;
let turnAccum = '';
let turnThinking = '';
let lastSysHash = '';
let lastMaxTokens = 32000;
let reqSeq = 0;
// 上下文对齐：workerSigs = 当前 worker 已经"见过"的 DSH 消息指纹序列。
// 下一轮请求的消息历史以它为前缀 ⇒ 两边账本一致，只发新的 user 消息（省 token）；
// 否则（换了模型/工作区导致 worker 重启、DSH 侧编辑/分支/压缩过历史）⇒ 重放一份历史让 CLI 重新对齐。
let workerSigs = [];
// 对齐体检：fast=直接续上下文，replay=重放历史对齐，mismatch=DSH 发来的历史与本 worker 不一致的次数。
// 只用于 /healthz 里一眼看现状，不落盘。
const alignStats = { fast: 0, replay: 0, plain: 0, mismatch: 0, lastAt: 0, lastKind: '' };
const SYNC_CAP = 60000;

function hash(s) { let h = 0; for (let i = 0; i < s.length; i++) { h = ((h << 5) - h + s.charCodeAt(i)) | 0; } return String(h); }

function killWorker(why) {
  if (worker) { log('[worker] kill (' + why + ')'); try { worker.kill(); } catch (e) {} worker = null; }
  workerKey = '';
  lastSysHash = '';
  workerSigs = [];
}

// 单条消息的指纹：角色 + 长度 + 内容哈希（够判"两边看到的是不是同一份历史"）
function sigOf(m) {
  const c = typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '');
  return String((m && m.role) || '') + ':' + c.length + ':' + hash(c);
}
function isPrefix(a, b) {
  if (!a || !b || a.length > b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
// 把 DSH 的历史压成一段可读 transcript（给 CLI 补上下文用）
function transcriptOf(msgs, cap) {
  const out = [];
  let total = 0;
  for (const m of msgs) {
    if (!m) continue;
    const role = String(m.role || '');
    if (role === 'system') continue;
    let c;
    if (typeof m.content === 'string') c = m.content;
    else if (Array.isArray(m.content)) c = m.content.map(b => (b && typeof b.text === 'string') ? b.text : ('[' + (b && b.type || 'part') + ']')).join('\n');
    else c = JSON.stringify(m.content || '');
    c = String(c || '').trim();
    if (!c) continue;
    if (c.length > 6000) c = c.slice(0, 6000) + ' …(截断)';
    const label = role === 'user' ? 'USER' : role === 'assistant' ? 'ASSISTANT' : role === 'tool' ? 'TOOL RESULT' : role.toUpperCase();
    const chunk = '### ' + label + '\n' + c;
    if (total + chunk.length > cap) { out.push('### …（更早的内容已省略）'); break; }
    out.push(chunk);
    total += chunk.length + 2;
  }
  return out.join('\n\n');
}
function startWorker(key, cwd, qoderModel, maxTokens) {
  if (worker && !worker.killed && workerKey === key) return worker;
  if (worker) killWorker('key changed');
  const cfgPath = path.join(DIR, 'mcp-config.generated.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ mcpServers: { bridge: { command: NODE, args: [path.join(DIR, 'mcp-bridge.cjs')], env: { BRIDGE_INTERNAL_PORT: String(PORT) } } } }, null, 2), 'utf8');
  const toolNames = dshTools.map(t => 'mcp__bridge__' + t.name);
  const args = [MJS, '-p', '--output-format', 'stream-json', '--input-format', 'stream-json',
    '-m', qoderModel, '--system-prompt', IDENTITY, '--max-output-tokens', String(maxTokens || 32000),
    '--mcp-config', cfgPath, '--permission-mode', 'bypass_permissions',
    '--tools', ...(toolNames.length ? toolNames : [''])];
  log('[worker] spawn model=' + qoderModel + ' cwd=' + cwd + ' tools=' + toolNames.length);
  const w = spawn(CLI, args, { env: Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' }), stdio: ['pipe', 'pipe', 'pipe'], cwd });
  worker = w; workerKey = key; workerBuf = ''; turnAccum = ''; workerSigs = [];
  w.stderr.on('data', d => log('[worker:err] ' + d.toString().trim().slice(0, 300)));
  w.on('exit', c => {
    const isCurrent = (worker === w);
    log('[worker] exit ' + c + (isCurrent ? ' (current)' : ' (stale, ignored)'));
    if (!isCurrent) return;
    worker = null; workerKey = ''; lastSysHash = '';
    if (pendingCall) { try { pendingCall.rpcRes.writeHead(200, { 'Content-Type': 'application/json' }); pendingCall.rpcRes.end(JSON.stringify({ jsonrpc: '2.0', id: pendingCall.rpcId, result: { content: [{ type: 'text', text: 'ERROR: bridge worker exited' }], isError: true } })); } catch (e) {} pendingCall = null; }
    const r = turnResolver; turnResolver = null;
    if (r) r({ text: 'ERROR: qoder worker exited (code ' + c + ')' });
  });
  w.stdout.on('data', d => {
    workerBuf += d.toString();
    let i;
    while ((i = workerBuf.indexOf('\n')) >= 0) {
      const line = workerBuf.slice(0, i).trim();
      workerBuf = workerBuf.slice(i + 1);
      if (!line) continue;
      let o; try { o = JSON.parse(line); } catch (e) { continue; }
      onEvent(o);
    }
  });
  return w;
}

function onEvent(o) {
  if (o.type === 'assistant' && o.message && Array.isArray(o.message.content)) {
    for (const b of o.message.content) {
      if (b.type === 'text' && b.text) turnAccum += b.text;
      if (b.type === 'thinking' && b.thinking) turnThinking += (turnThinking ? '\n' : '') + b.thinking;
    }
    return;
  }
  if (o.type === 'result') {
    const text = (typeof o.result === 'string' && o.result) ? o.result : turnAccum;
    const credits = Number(o.total_credits) || 0;
    const ctxRatio = Number(o.context_usage_ratio != null ? o.context_usage_ratio : (o.usage && o.usage.context_usage_ratio));
    if (isFinite(ctxRatio)) lastContextRatio = ctxRatio;
    if (credits > 0 && !o.is_error) recordCredits({ at: Date.now(), credits, model: currentModel || 'unknown', contextRatio: isFinite(ctxRatio) ? ctxRatio : null });
    log('[result] turns=' + o.num_turns + ' credits=' + o.total_credits + ' model=' + (o.modelUsage ? Object.keys(o.modelUsage).join(',') : '?'));
    const r = turnResolver; turnResolver = null;
    const th = turnThinking;
    turnAccum = ''; turnThinking = '';
    if (r) r({ text: text || '', thinking: th });
  }
}

function sendPrompt(text) {
  turnAccum = ''; turnThinking = '';
  worker.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } }) + '\n');
  log('[prompt] ' + text.slice(0, 100).replace(/\n/g, ' '));
}

function waitTurn() { return new Promise(r => { turnResolver = r; }); }

function readBody(req) {
  return new Promise((resolve, reject) => {
    let b = ''; req.on('data', c => b += c);
    req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

const now = () => Math.floor(Date.now() / 1000);

function emit(res, id, model, out, stream) {
  if (!stream) {
    const msg = out.toolCalls
      ? { role: 'assistant', content: null, tool_calls: out.toolCalls }
      : { role: 'assistant', content: out.text || '' };
    if (out.thinking) msg.reasoning_content = out.thinking;
    const s = JSON.stringify({ id, object: 'chat.completion', created: now(), model, choices: [{ index: 0, message: msg, finish_reason: out.toolCalls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } });
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(s) });
    return res.end(s);
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  const chunk = (delta, finish) => 'data: ' + JSON.stringify({ id, object: 'chat.completion.chunk', created: now(), model, choices: [{ index: 0, delta, finish_reason: finish || null }] }) + '\n\n';
  res.write(chunk({ role: 'assistant', content: '' }));
  if (out.thinking) res.write(chunk({ reasoning_content: out.thinking }));
  if (out.toolCalls) {
    out.toolCalls.forEach((c, i) => res.write(chunk({ tool_calls: [{ index: i, id: c.id, type: 'function', function: { name: c.function.name, arguments: c.function.arguments } }] })));
    res.write(chunk({}, 'tool_calls'));
  } else {
    const text = out.text || '';
    for (let i = 0; i < text.length; i += 800) res.write(chunk({ content: text.slice(i, i + 800) }));
    res.write(chunk({}, 'stop'));
  }
  res.write('data: [DONE]\n\n');
  res.end();
}

function sendJson(res, code, obj) {
  const s = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(s) });
  res.end(s);
}

const server = http.createServer(async (req, res) => {
  const url = req.url.split('?')[0];

  if (req.method === 'GET' && (url === '/healthz' || url === '/')) {
    return sendJson(res, 200, { ok: true, worker: !!worker, workerKey, pending: !!pendingCall, tools: dshTools.length, models: Object.keys(MODEL_MAP).length, align: alignStats });
  }
  if (req.method === 'GET' && (url === '/v1/usage' || url === '/v1/credits' || url === '/usage')) {
    const snap = creditSnapshot();
    // 额度走官方 daemon；最多等 6 秒，超时就先用上次缓存，不拖住面板。
    const fresh = officialCache && (Date.now() - Number(officialCache.fetchedAt || 0)) < OFFICIAL_TTL;
    if (!fresh) {
      const o = await Promise.race([officialUsage(false), new Promise(r => setTimeout(() => r(null), 6000))]);
      if (o) snap.official = o;
    }
    return sendJson(res, 200, snap);
  }
  if (req.method === 'POST' && url === '/v1/usage/refresh') {
    const o = await officialUsage(true);
    const snap = creditSnapshot();
    if (o) snap.official = o;
    return sendJson(res, 200, snap);
  }
  if (req.method === 'GET' && url === '/v1/models') {
    return sendJson(res, 200, { object: 'list', data: Object.keys(MODEL_MAP).map(id => ({ id, object: 'model', owned_by: 'qoder-bridge' })) });
  }
  if (req.method === 'GET' && url === '/_internal/tools') {
    return sendJson(res, 200, { tools: dshTools.map(t => ({ name: t.name, description: t.description || t.name, inputSchema: t.parameters || { type: 'object', properties: {} } })) });
  }
  if (req.method === 'POST' && url === '/_internal/tool_call') {
    const body = await readBody(req);
    const name = String(body.toolName || '').replace(/^mcp__bridge__/, '');
    if (pendingCall) {
      log('[tool_call] busy, rejecting ' + name);
      return sendJson(res, 200, { jsonrpc: '2.0', id: body.rpcId, result: { content: [{ type: 'text', text: 'ERROR: bridge busy, one tool call at a time' }], isError: true } });
    }
    const callId = 'call_' + (++reqSeq) + '_' + Math.random().toString(36).slice(2, 8);
    log('[tool_call] ' + name + ' ' + JSON.stringify(body.arguments).slice(0, 200));
    pendingCall = { rpcRes: res, rpcId: body.rpcId, callId, name, arguments: body.arguments || {} };
    const r = turnResolver; turnResolver = null;
    const calls = [{ id: callId, type: 'function', function: { name, arguments: JSON.stringify(body.arguments || {}) } }];
    if (r) r({ toolCalls: calls }); else log('[tool_call] NO WAITER');
    return;
  }

  if (req.method === 'POST' && url === '/v1/chat/completions') {
    const body = await readBody(req);
    const model = body.model || 'qoder-auto';
    const qoderModel = MODEL_MAP[model] || 'Auto';
    currentModel = model;
    const stream = !!body.stream;
    const id = 'chatcmpl-' + (++reqSeq);

    if (Array.isArray(body.tools) && body.tools.length) {
      const incoming = body.tools.filter(t => t && t.function).map(t => t.function);
      const a = incoming.map(t => t.name).join(','), b = dshTools.map(t => t.name).join(',');
      if (a !== b) { log('[tools] changed -> ' + a); dshTools = incoming; }
    }
    const msgs = Array.isArray(body.messages) ? body.messages : [];
    const allText = msgs.map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '')).join('\n');
    const cwdMatch = allText.match(/Current working directory:\s*"([^"]+)"/);
    const cwd = (cwdMatch && cwdMatch[1]) || DIR;
    const sys = msgs.filter(m => m && m.role === 'system').map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '')).join('\n').trim();

    try {
      if (pendingCall) {
        const lastTool = [...msgs].reverse().find(m => m && m.role === 'tool');
        const content = lastTool ? (typeof lastTool.content === 'string' ? lastTool.content : JSON.stringify(lastTool.content)) : '';
        const p = pendingCall; pendingCall = null;
        log('[tool_result] ' + p.name + ' len=' + content.length);
        const wait = waitTurn();
        p.rpcRes.writeHead(200, { 'Content-Type': 'application/json' });
        p.rpcRes.end(JSON.stringify({ jsonrpc: '2.0', id: p.rpcId, result: { content: [{ type: 'text', text: content.slice(0, 100000) }] } }));
        workerSigs = msgs.map(sigOf);
        const r = await wait;
        return emit(res, id, model, r, stream);
      }

      const toolNames = dshTools.map(t => t.name).join(',');
      const maxTokens = Number(body.max_tokens) > 0 ? Number(body.max_tokens) : 32000;
      const key = cwd + '|' + qoderModel + '|' + toolNames + '|' + maxTokens;
      startWorker(key, cwd, qoderModel, maxTokens);

      const sigs = msgs.map(sigOf);
      let lastUserIdx = -1;
      for (let i = msgs.length - 1; i >= 0; i--) { if (msgs[i] && msgs[i].role === 'user') { lastUserIdx = i; break; } }
      const lastUser = lastUserIdx >= 0 ? msgs[lastUserIdx] : null;
      const userText = lastUser ? (typeof lastUser.content === 'string' ? lastUser.content : JSON.stringify(lastUser.content)) : '';
      const prior = lastUserIdx > 0 ? msgs.slice(0, lastUserIdx) : [];
      // 对齐判定：DSH 这次给的历史是否以「本 worker 已经见过的那份历史」为前缀
      const aligned = !!(worker && !worker.killed && workerSigs.length > 0 && isPrefix(workerSigs, sigs));
      alignStats.lastAt = Date.now();
      if (!aligned && worker && !worker.killed && workerSigs.length > 0) alignStats.mismatch += 1;

      const sysHash = hash(sys);
      let sysBlock = '';
      if (sys && sysHash !== lastSysHash) {
        lastSysHash = sysHash;
        sysBlock = '[SYSTEM CONTEXT]\n' + sys.slice(0, 24000) + '\n[/SYSTEM CONTEXT]\n\n';
        log('[sys] injected ' + sys.length + ' chars');
      }

      let useReplay = !aligned;
      let r = null;
      for (let attempt = 1; attempt <= 3; attempt++) {
        let base = userText;
        if (useReplay) {
          const tr = transcriptOf(prior, SYNC_CAP);
          if (tr) {
            base = '[HISTORY SYNC]\n以下对话已经在 DeepSeek Harness 侧发生。请把它当作既成上下文（不要复述、不要逐条回应），只回应当前这条用户消息。\n\n'
              + tr + '\n\n[END HISTORY]\n\n' + userText;
            if (attempt === 1) alignStats.replay += 1;
            alignStats.lastKind = 'replay';
            log('[align] replay ' + prior.length + ' msgs ' + tr.length + ' chars (attempt ' + attempt + ')');
          } else {
            if (attempt === 1) alignStats.plain += 1;
            alignStats.lastKind = 'plain';
            log('[align] no prior msgs, plain prompt (attempt ' + attempt + ')');
          }
        } else {
          alignStats.fast += 1;
          alignStats.lastKind = 'fast';
          log('[align] fast path dsh=' + sigs.length + ' seen=' + workerSigs.length);
        }
        const prompt = sysBlock + base;
        if (!prompt.trim()) return emit(res, id, model, { text: '' }, stream);
        const wait = waitTurn();
        sendPrompt(prompt);
        workerSigs = sigs;
        r = await wait;
        if (!/^ERROR: qoder worker exited/.test(String(r.text || ''))) break;
        log('[retry] worker died, attempt ' + attempt + '/3');
        killWorker('retry');
        startWorker(key, cwd, qoderModel, maxTokens);
        useReplay = true;
        await new Promise(z => setTimeout(z, 600 * attempt));
      }
      return emit(res, id, model, r, stream);
    } catch (e) {
      log('[err] ' + e.message);
      return sendJson(res, 500, { error: { message: String(e.message), type: 'bridge_error' } });
    }
  }
  sendJson(res, 404, { error: { message: 'not found' } });
});

server.listen(PORT, '127.0.0.1', () => log('bridge listening on http://127.0.0.1:' + PORT + ' pid=' + process.pid + ' models=' + Object.keys(MODEL_MAP).length));
