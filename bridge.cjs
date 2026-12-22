
const http = require('http');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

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
// --selftest 只测纯函数，不碰 CLI/worker：CI 与无 Qoder 的机器上也要能跑。
const SELFTEST = process.argv.includes('--selftest');
// 传输层开关：默认 print（一会话一 CLI 进程，稳定）；QODER_TRANSPORT=daemon 走 CLI --sdk 常驻协议（原型）。
const TRANSPORT = String(process.env.QODER_TRANSPORT || 'print').toLowerCase();
const DAEMON_MODE = TRANSPORT === 'daemon';
if ((!CLI || !MJS) && !SELFTEST) {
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
  'qoder-kimi-k2.8-preview': 'Kimi-K3.2-Flash',
  'qoder-minimax-m3.1-flash': 'MiniMax-M3.1-Flash'
};

// 上下文窗口：优先用 catalog 的 availableContextWindows（官方可选 200k/400k/1M），取最大档；
// 不要再拿 maxInputTokens（serverModel.max_input_tokens，常见 180k/96k）当窗口上限 —— 实测在 1M 窗口下
// 180k 档的 Qwen3.8-Flash/MiniMax-M4、96k 档的 DeepSeek-V4-Pro、200k 档的 Auto 都能正常吃下 280k~743k tokens。
// QODER_CTX_CAP 封顶（默认 1M）。
const CTX_BY_MODEL = (() => {
  const out = {};
  let probe = null;
  try { probe = JSON.parse(fs.readFileSync(path.join(DIR, 'data', 'models-probe.json'), 'utf8')); } catch (e) {}
  const list = (probe && ((probe.response && probe.response.models) || probe.models)) || [];
  for (const m of list) {
    if (!m || !m.displayName) continue;
    const wins = Array.isArray(m.availableContextWindows) ? m.availableContextWindows.map(Number).filter(n => isFinite(n) && n > 0) : [];
    const n = wins.length ? Math.max(...wins) : Number(m.maxInputTokens);
    if (n > 0) out[String(m.displayName)] = n;
  }
  return out;
})();
// 每个模型的 Credits 参考倍率（同源 data/models-probe.json 的 priceFactor，等于官方模型选择器里那个 x 值）。
// 只用于展示「这次折合多少倍率成本」，不参与扣费：官方明说 token 不能换算 credits，倍率也只是参考。
const PRICE_BY_MODEL = (() => {
  const out = {};
  let probe = null;
  try { probe = JSON.parse(fs.readFileSync(path.join(DIR, 'data', 'models-probe.json'), 'utf8')); } catch (e) {}
  const list = (probe && ((probe.response && probe.response.models) || probe.models)) || [];
  for (const m of list) {
    const f = Number(m && m.priceFactor);
    if (m && m.displayName && isFinite(f) && f > 0) out[String(m.displayName)] = f;
  }
  return out;
})();

// 模型目录 key（daemon 模式的会话级 initialize 声明与目录校验按 key 认，不认 displayName）。
// 例：displayName MiniMax-M4 -> value mmodel_latest；Qwen4-Max -> qmodel_latest。
const MODEL_KEY_BY_NAME = (() => {
  const out = {};
  let probe = null;
  try { probe = JSON.parse(fs.readFileSync(path.join(DIR, 'data', 'models-probe.json'), 'utf8')); } catch (e) {}
  const list = (probe && ((probe.response && probe.response.models) || probe.models)) || [];
  for (const m of list) {
    const k = m && (m.value || m.modelId);
    if (m && m.displayName && k) out[String(m.displayName)] = String(k);
  }
  return out;
})();
function modelKeyFor(name) { return MODEL_KEY_BY_NAME[name] || name; }
// daemon 的 set_model / context_window 会按模型目录校验（窗口必须在 availableContextWindows 里，
// 思考档必须在 efforts 里），不像 print 模式那样宽松 —— 所以这里先按目录把值收敛到合法档。
const CTX_OPTS_BY_MODEL = {};
const EFFORTS_BY_MODEL = {};
const DISABLED_OK_BY_MODEL = {};
(() => {
  let probe = null;
  try { probe = JSON.parse(fs.readFileSync(path.join(DIR, 'data', 'models-probe.json'), 'utf8')); } catch (e) {}
  const list = (probe && ((probe.response && probe.response.models) || probe.models)) || [];
  for (const m of list) {
    if (!m || !m.displayName) continue;
    const name = String(m.displayName);
    if (Array.isArray(m.availableContextWindows) && m.availableContextWindows.length) {
      CTX_OPTS_BY_MODEL[name] = m.availableContextWindows.map(Number).filter(n => isFinite(n) && n > 0);
    }
    if (Array.isArray(m.efforts)) EFFORTS_BY_MODEL[name] = m.efforts.map(x => String(x).toLowerCase());
    DISABLED_OK_BY_MODEL[name] = !!m.supportsDisabled;
  }
})();
function daemonContextWindowFor(sess) {
  const desired = Number(sess.contextWindow) || 200000;
  const opts = (CTX_OPTS_BY_MODEL[sess.qoderModel] || [200000, 400000, 1000000]).slice().sort((a, b) => a - b);
  for (const c of opts) if (c >= desired) return c;
  return opts[opts.length - 1] || desired;
}
function daemonEffortFor(sess) {
  const e = sess.effort;
  if (!e || isEffortBlocked(sess.qoderModel, e)) return null;
  const list = EFFORTS_BY_MODEL[sess.qoderModel];
  if (!Array.isArray(list)) return null;   // 目录没给 efforts（Auto/Fast）→ 不声明档位
  if (e === 'none') return DISABLED_OK_BY_MODEL[sess.qoderModel] ? 'none' : null;
  return list.includes(e) ? e : null;
}

const CTX_CAP = Number(process.env.QODER_CTX_CAP || 1000000);
function contextWindowFor(model) {
  const n = Number(CTX_BY_MODEL[model]) || Number(process.env.QODER_CONTEXT_WINDOW || 0) || 200000;
  return Math.min(n, CTX_CAP);
}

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
  try {
    // 文件名带端口：8790 这类测试实例不再写进生产日志（2026-12-07 那次取证就被测试实例污染过）。
    const day = new Date().toISOString().slice(0, 10);
    const file = path.join(LOGDIR, 'bridge-' + day + (PORT === 8788 ? '' : '-p' + PORT) + '.log');
    fs.appendFileSync(file, line + '\n');
  } catch (e) {}
};


// ============================================================
// 会话池（L1/L2/L3）
// L1：一个 DSH 会话（或子代理）= 一个独立 CLI worker，按会话键隔离历史；
// L2：worker 首轮无条件全量重放 transcript（REPLAY_CAP 大帽）免得丢上下文；
// L3：每个 worker 自己持一份 sigs / pendingCall / 当前 turn，worker 内互斥串行。
//     不再有全局 turnResolver —— 那东西被并发覆盖就是「超时 + 答非所问」的根。
// ============================================================
const MAX_SESSIONS = Number(process.env.QODER_MAX_SESSIONS || 5);
const SESSION_IDLE_MS = Number(process.env.QODER_SESSION_IDLE_MS || 10 * 60 * 1000);
const QUEUE_MAX = Number(process.env.QODER_QUEUE_MAX || 8);
const WATCHDOG_MS = Number(process.env.QODER_WATCHDOG_MS || 240 * 1000);
// 一个 MCP 工具调用最长挂多久。CLI 侧自己的 idle timeout 是 30 分钟，宿主工具卡死时它就
// 悬在那里；桥这边如果不清，之后所有 tool_call 都会被「busy」拒掉，会话直接假死。
const TOOL_TTL_MS = Number(process.env.QODER_TOOL_TTL_MS || 30 * 60 * 1000);
// 新 tool_call 撞上旧 pending 时的宽限期：短于它就是模型的并行工具调用（正常，拒绝掉即可），
// 长于它说明宿主侧早就没人要这个结果了（卡死/超时），必须清掉重来。
const TOOL_GRACE_MS = Number(process.env.QODER_TOOL_GRACE_MS || 90 * 1000);
const HEARTBEAT_MS = Number(process.env.QODER_HEARTBEAT_MS || 15000);
// 首轮全量重放的上限（字符）。旧值 200000 在 1M 窗口的模型上白白截掉一半历史；
// 现在默认放到 1200000，并按每个会话自己的 contextWindow 再收敛（见 handleChat 里 replayCap）。
const REPLAY_CAP = Number(process.env.QODER_REPLAY_CAP || 1200000);
const REPLAY_MSG_CAP = Number(process.env.QODER_REPLAY_MSG_CAP || 24000);
const SYS_CAP = Number(process.env.QODER_SYS_CAP || 60000);
const SYNC_CAP = 60000;
// 尾部窗口：DSH 的 ACP 层会把「工具结果 + 一条新 user 消息」塞进同一个请求
// （billion-context 的压缩 nudge、system-reminder 都是这么进来的），
// 所以找 tool 消息时不能只看最后一条。窗口取 4：再大就容易把上一轮的历史 tool 消息认成回灌。
const TAIL_SCAN = Number(process.env.QODER_TAIL_SCAN || 4);

// DSH 每轮会在用户消息后面追加「注入型 user 消息」：
//   - 「Time sampled while preparing turn N, step 1: ...」时间/时区采样
//   - 「可能相关的记忆，仅供参考：...」记忆注入
//   - 「<system-reminder>...」会话提醒
// 这些不是用户说的话，绝不能当成「当前这条用户消息」送进 CLI —— 否则 CLI 把一句时区说明
// 当成用户请求，回出来的就是上一轮的答案（= 输入输出错位）。
const ANNOTATION_RES = [
  /^Time sampled while preparing turn\b/,
  /^可能相关的记忆，仅供参考/,
  /^<system-reminder>/,
  /^\[system-reminder\]/,
];
// 补历史上下文时同样要滤掉这些噪音，以及 ACP/记忆插件塞进来的命令式文本
// （模型会把「efficiency nudge to compress early」当成当前指令去压缩，而不是回答用户）。
const NOISE_RES = ANNOTATION_RES.concat([
  /\[meow-memory-reflect\]/,
  /efficiency nudge to compress early/i,
  /TIER 2 DISTILLATION/,
]);
function isAnnotation(t) {
  const s = String(t || '').trim();
  if (!s) return false;
  return ANNOTATION_RES.some(re => re.test(s));
}
function isNoiseMsg(m) {
  if (!m || m.role !== 'user') return false;
  const s = String(textOf(m.content) || '').trim();
  if (!s) return false;
  return NOISE_RES.some(re => re.test(s.slice(0, 400)));
}

const HISTORY_HEAD = '[HISTORY SYNC]\n以下对话已经在 DeepSeek Harness 侧发生。请把它当作既成上下文（不要复述、不要逐条回应），只回应当前这条用户消息。\n\n';
const HISTORY_TAIL = '\n\n[END HISTORY]\n\n';

let dshTools = [];
let sessSeq = 0;
let reqSeq = 0;
const sessions = new Map();   // convKey -> sess
const byId = new Map();       // sessId  -> sess（供 tool_call 按 worker 归属路由）
const callIndex = new Map();  // tool_call id -> sess（供 tool_result 回灌归属）
const alignStats = { fast: 0, replay: 0, plain: 0, mismatch: 0, rebind: 0, lastAt: 0, lastKind: '' };

function hash(s) { let h = 0; for (let i = 0; i < s.length; i++) { h = ((h << 5) - h + s.charCodeAt(i)) | 0; } return String(h); }

function sigOf(m) {
  const c = typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '');
  return String((m && m.role) || '') + ':' + c.length + ':' + hash(c);
}

function isPrefix(a, b) {
  if (!a || !b || a.length > b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

// 会话键 rebind：convKey 里带「首条 user 消息」的指纹，而 billion-context 的 ACP 压缩会把
// transcript 头部折成摘要 —— 指纹一变 sessions.get 就落空，白丢 worker（冷启 14s + 全量重放）。
// 压缩只动头部、最近几条消息的文字不变，所以用「尾部签名重合度」把新键认回老会话。
function tailOverlap(oldSigs, newSigs) {
  if (!oldSigs || !oldSigs.length || !newSigs || !newSigs.length) return 0;
  const set = new Set(newSigs);
  const tail = oldSigs.slice(-8);
  let n = 0;
  for (const s of tail) if (set.has(s)) n++;
  return n;
}

function tryRebind(newKey, newSigs, baseKey) {
  let best = null, bestN = 0;
  for (const s of sessions.values()) {
    if (s.dead || s.key === newKey) continue;
    if (!baseKey || s.baseKey !== baseKey) continue;   // 工作区/模型/工具集/上限必须一致
    if (!s.sigs || !s.sigs.length) continue;
    const n = tailOverlap(s.sigs, newSigs);
    const tailLen = Math.min(s.sigs.length, 8);
    const need = Math.max(2, Math.ceil(tailLen * 0.6));  // 尾部 60% 重合才算同一个会话
    if (n >= need && n > bestN) { best = s; bestN = n; }
  }
  if (!best) return null;
  sessions.delete(best.key);
  best.key = newKey;
  best.sigs = newSigs;
  sessions.set(newKey, best);
  alignStats.rebind = (alignStats.rebind || 0) + 1;
  log('[session] rebind ' + best.id + ' tail-overlap=' + bestN + ' (convKey 变脸，复用已有 worker，免冷启)');
  return best;
}

function textOf(c) {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map(b => (b && typeof b.text === 'string') ? b.text : ('[' + ((b && b.type) || 'part') + ']')).join('\n');
  if (c == null) return '';
  return JSON.stringify(c);
}

// 只取文字部分：图片块不能摊成 "[image_url]" 混进正文（视觉走独立 image content block）
function textOnly(c) {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.filter(b => b && typeof b.text === 'string').map(b => b.text).join('\n');
  if (c == null) return '';
  return JSON.stringify(c);
}

// 历史重放专用：图片块不能静默变成 "[image_url]"，要明确告诉模型「这里原本有图，但没随重放传过来」，
// 否则模型会以为自己看过那张图，凭文字猜内容。
// imgCtx 存在时顺手把历史里的图片收集起来（带全局编号），重放时按编号重新附图：
// 编号写在正文里，图片本体跟在重放消息后面，模型就能把 [图3] 和实际像素对上。
function historyText(c, imgCtx) {
  if (typeof c === 'string') return c;
  if (c == null) return '';
  if (!Array.isArray(c)) return JSON.stringify(c);
  const parts = [];
  for (const b of c) {
    if (!b) continue;
    if (typeof b.text === 'string') { parts.push(b.text); continue; }
    if (b.type !== 'image_url' && b.type !== 'image') continue;
    const u = typeof b.image_url === 'string' ? b.image_url
      : (b.image_url && b.image_url.url) ? b.image_url.url
        : (typeof b.url === 'string' ? b.url : '');
    if (imgCtx) {
      imgCtx.n += 1;
      const m = /^data:([^;,]+);base64,([\s\S]+)$/i.exec(u || '');
      if (m) imgCtx.imgs.push({ n: imgCtx.n, media_type: m[1].toLowerCase(), data: m[2] });
      else if (/^https?:\/\//i.test(u || '')) imgCtx.imgs.push({ n: imgCtx.n, url: u });
      else imgCtx.imgs.push({ n: imgCtx.n, bad: true });
      parts.push('[图' + imgCtx.n + ']');
    } else {
      parts.push('[图片：历史记录里有 1 张图，但本次没有随消息传过来]');
    }
  }
  return parts.join('\n');
}

// 从 OpenAI 风格 content 抠图片块（data URL 或 http URL）
function imagePartsOf(c) {
  if (!Array.isArray(c)) return [];
  const out = [];
  for (const b of c) {
    if (!b || (b.type !== 'image_url' && b.type !== 'image')) continue;
    const u = typeof b.image_url === 'string' ? b.image_url
      : (b.image_url && b.image_url.url) ? b.image_url.url
        : (typeof b.url === 'string' ? b.url : '');
    if (!u) continue;
    const m = /^data:([^;,]+);base64,([\s\S]+)$/i.exec(u);
    if (m) out.push({ media_type: m[1].toLowerCase(), data: m[2] });
    else if (/^https?:\/\//i.test(u)) out.push({ url: u });
  }
  return out;
}

const MAX_IMG_BYTES = Number(process.env.QODER_MAX_IMAGE_BYTES || 8 * 1024 * 1024);
// 图片落盘：Qoder 自己的会话文件只存 OSS 预签名 URL（~30 天过期，还不一定可复读），
// 所以桥在收到请求时就把字节按 sha1 存一份，重放历史时直接从本地取，不依赖上游。
const IMG_DIR = path.join(DIR, 'data', 'images');
const EXT_BY_TYPE = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };
function saveImage(buf, media_type) {
  const mt = String(media_type || 'image/png').toLowerCase();
  const ext = EXT_BY_TYPE[mt] || 'bin';
  const sha1 = crypto.createHash('sha1').update(buf).digest('hex');
  const f = path.join(IMG_DIR, sha1 + '.' + ext);
  try {
    fs.mkdirSync(IMG_DIR, { recursive: true });
    if (!fs.existsSync(f)) fs.writeFileSync(f, buf);
  } catch (e) { log('[img] save failed ' + e.message); }
  return { sha1, path: f, ext, media_type: mt };
}
function loadSavedImage(sha1) {
  for (const ext of ['png', 'jpg', 'webp', 'gif', 'bin']) {
    const f = path.join(IMG_DIR, sha1 + '.' + ext);
    try { const b = fs.readFileSync(f); return { buf: b, media_type: Object.keys(EXT_BY_TYPE).find(k => EXT_BY_TYPE[k] === ext) || 'image/png' }; } catch (e) {}
  }
  return null;
}
// 远端图片必须先取回 base64：CLI 的 image block 走 base64 最稳
async function materializeImages(imgs) {
  const out = [];
  for (const im of imgs) {
    if (im.data) {
      const buf = Buffer.from(im.data, 'base64');
      if (buf.length > MAX_IMG_BYTES) { log('[img] too large ' + buf.length + 'B -> dropped'); continue; }
      const meta = saveImage(buf, im.media_type || 'image/png');
      out.push({ media_type: meta.media_type, data: im.data, sha1: meta.sha1, saved: meta.path });
      continue;
    }
    try {
      const r = await Promise.race([
        fetch(im.url, { redirect: 'follow' }),
        new Promise((_, j) => setTimeout(() => j(new Error('timeout 15s')), 15000))
      ]);
      if (!r.ok) { log('[img] fetch HTTP ' + r.status + ' -> dropped ' + String(im.url).slice(0, 120)); continue; }
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length > MAX_IMG_BYTES) { log('[img] too large ' + buf.length + 'B -> dropped'); continue; }
      const ct = String(r.headers.get('content-type') || '').split(';')[0].trim().toLowerCase() || 'image/png';
      const meta = saveImage(buf, ct);
      out.push({ media_type: meta.media_type, data: buf.toString('base64'), sha1: meta.sha1, saved: meta.path });
    } catch (e) {
      log('[img] fetch failed (' + e.message + ') -> dropped ' + String(im.url).slice(0, 120));
    }
  }
  return out;
}

// 重放时把最近几张历史图片作为真 image block 补上（base64）。
// 文本里已经写了 [图N]，这里按编号顺序附本体，模型才能对上号。
const REPLAY_IMGS = Number(process.env.QODER_REPLAY_IMAGES || 4);
const REPLAY_IMG_BUDGET = Number(process.env.QODER_REPLAY_IMG_BUDGET || 12 * 1024 * 1024);
async function replayImages(collected) {
  if (!Array.isArray(collected) || !collected.length) return { imgs: [], label: '' };
  const picked = [];
  let budget = REPLAY_IMG_BUDGET;
  for (let i = collected.length - 1; i >= 0 && picked.length < REPLAY_IMGS; i--) {
    const c = collected[i];
    let buf = null, mt = '';
    if (c.data) {
      buf = Buffer.from(c.data, 'base64'); mt = c.media_type || 'image/png';
    } else if (c.url) {
      try {
        const r = await Promise.race([fetch(c.url, { redirect: 'follow' }), new Promise((_, j) => setTimeout(() => j(new Error('timeout 15s')), 15000))]);
        if (!r.ok) { log('[img] replay fetch HTTP ' + r.status + ' skip [图' + c.n + ']'); continue; }
        buf = Buffer.from(await r.arrayBuffer());
        mt = String(r.headers.get('content-type') || '').split(';')[0].trim().toLowerCase() || 'image/png';
      } catch (e) { log('[img] replay fetch failed ' + e.message + ' skip [图' + c.n + ']'); continue; }
    }
    if (!buf || buf.length > MAX_IMG_BYTES || buf.length > budget) { log('[img] replay skip [图' + c.n + '] size=' + (buf ? buf.length : 0)); continue; }
    budget -= buf.length;
    const meta = saveImage(buf, mt);
    picked.push({ n: c.n, media_type: meta.media_type, data: buf.toString('base64') });
  }
  picked.reverse();
  if (!picked.length) return { imgs: [], label: '' };
  log('[img] replay attach ' + picked.length + ' image(s): ' + picked.map(x => '[图' + x.n + ']').join(','));
  return { imgs: picked, label: '（历史图片按编号附在本条消息后面：' + picked.map(x => '[图' + x.n + ']').join(' ') + '）\n' };
}

// 把 DSH 的历史压成一段可读 transcript（给 CLI 补上下文用）
function transcriptOf(msgs, cap, msgCap, imgCtx) {
  const out = [];
  let total = 0;
  for (const m of msgs) {
    if (!m) continue;
    const role = String(m.role || '');
    if (role === 'system') continue;
    if (isNoiseMsg(m)) continue;
    let c = String(historyText(m.content, imgCtx) || '').trim();
    if (!c) continue;
    if (c.length > msgCap) c = c.slice(0, msgCap) + ' …(截断)';
    const label = role === 'user' ? 'USER' : role === 'assistant' ? 'ASSISTANT' : role === 'tool' ? 'TOOL RESULT' : role.toUpperCase();
    const chunk = '### ' + label + '\n' + c;
    if (total + chunk.length > cap) { out.push('### …（更早的内容已省略）'); break; }
    out.push(chunk);
    total += chunk.length + 2;
  }
  return out.join('\n\n');
}

// ---------- 会话生命周期 ----------

function createSession(key, o) {
  const sess = {
    id: 's' + (++sessSeq).toString(36) + '-' + Math.random().toString(36).slice(2, 6),
    key,
    cwd: o.cwd, qoderModel: o.qoderModel, maxTokens: o.maxTokens, baseKey: o.baseKey || '',
    contextWindow: o.contextWindow || contextWindowFor(o.qoderModel),
    worker: null, buf: '', effort: null, cliSid: '', resumeSid: '', daemonSid: '', daemonDrain: null, daemonDrainResolve: null,
    sigs: [], sysHash: '', replayDone: false,
    busy: false, queue: [], turn: null, pendingCall: null, stash: null,
    drifted: false, live: null,
    createdAt: Date.now(), lastUsed: Date.now(), turns: 0, dead: false
  };
  sessions.set(key, sess);
  byId.set(sess.id, sess);
  log('[session] new ' + sess.id + ' model=' + sess.qoderModel + ' cwd=' + sess.cwd);
  return sess;
}

function evictIfNeeded() {
  while (sessions.size >= MAX_SESSIONS) {
    const idle = [...sessions.values()]
      .filter(s => !s.busy && !s.queue.length && !s.turn && !s.pendingCall)
      .sort((a, b) => a.lastUsed - b.lastUsed);
    if (!idle.length) break;
    destroySession(idle[0], 'lru max=' + MAX_SESSIONS);
  }
}

function destroySession(sess, why) {
  if (sess.dead) return;
  if (sess.busy || sess.queue.length || sess.turn || sess.pendingCall) {
    // 有在用的人（或有工具调用正等着客户端回灌）就不拆，否则 CLI 会一直等这个 tool，客户端下次带旧 id 回来必然对不上
    log('[session] destroy skipped ' + sess.id + ' (' + why + ') busy' + (sess.pendingCall ? '/pendingTool' : ''));
    return;
  }
  sess.dead = true;
  log('[session] destroy ' + sess.id + ' (' + why + ') turns=' + sess.turns);
  sessions.delete(sess.key);
  byId.delete(sess.id);
  for (const [k, v] of callIndex) if (v === sess) callIndex.delete(k);
  dropPending(sess, 'session closed', 'ERROR: bridge session closed');
  killWorker(sess, why);
}

function killWorker(sess, why) {
  if (DAEMON_MODE) { sess.sigs = []; sess.sysHash = ''; sess.replayDone = false; sess.resumeSid = ''; killWorkerKeepHistory(sess, why); return; }
  // 全量重置：锚点全清，下一个 worker 会收到完整 replay。
  // resumeSid 也一起清掉 —— 否则 replay 会叠在 CLI 自带的旧历史上，上下文成倍重复。
  sess.sigs = []; sess.sysHash = ''; sess.replayDone = false; sess.resumeSid = '';
  killWorkerKeepHistory(sess, why);
}

// 只杀进程、保留历史锚点：换思考档位时用，接着用 --resume 挂回同一个 CLI 会话
function killWorkerKeepHistory(sess, why) {
  if (DAEMON_MODE) {
    // daemon 模式下「杀 worker」= 关掉 daemon 里那个 session；上下文随之消失，清锚点让下一轮重放历史。
    dropPending(sess, 'worker killed: ' + why, 'ERROR: worker killed (' + why + ')');
    if (sess.daemonDrainResolve) sess.daemonDrainResolve();
    closeDaemonSession(sess, why);
    sess.sigs = []; sess.sysHash = ''; sess.replayDone = false; sess.resumeSid = ''; sess.cliSid = '';
    return;
  }
  const w = sess.worker;
  sess.worker = null;
  // worker 一走，它那条在等的 MCP tool 调用就永远不会被回灌了，必须就地结掉
  dropPending(sess, 'worker killed: ' + why, 'ERROR: worker killed (' + why + ')');
  if (w) {
    log('[worker] kill ' + sess.id + ' (' + why + ')');
    try { w.kill(); } catch (e) {}
  }
}

// ---------- 客户端取消：真的停掉上游 ----------
// 探针结论（tests/probe-interrupt.cjs，2026-12-08 实测）：
//   - stdin 发 {"type":"control_request","request":{"subtype":"interrupt"}}（带/不带 session_id、
//     subtype/type 两种写法）都收不到 control_response，本轮照常跑完 → 该 handler 只在
//     Qoder 桌面端那种常驻 controller 通道里生效，-p 流式输入模式没有接线；
//   - 给 CLI 发 SIGINT 会直接退出进程（code=null sig=SIGINT）。
// 所以「真打断」只能杀 worker：CLI 进程一退，它到云端的那条流就断了，上游随之停止计费。
// killWorkerKeepHistory 保留 sigs/sysHash/replayDone 与 resumeSid → 下一轮 --resume 挂回同一会话，
// 既不重放上下文，也不丢历史；代价只有一次 CLI 冷启（~3s，用 prewarm 提前起好抵消）。
function abortTurn(sess, why) {
  const t = sess.turn;
  if (!t) { release(sess); return; }
  if (t.aborted) return;
  t.aborted = true;
  if (DAEMON_MODE) {
    log('[abort] ' + sess.id + ' ' + why + ' -> daemon session interrupt');
    if (sess.daemonSid) {
      // 被中断那一轮的迟到 result（error_during_execution）会被 drain 吞掉，
      // 下一轮 sendPrompt 前等它到，避免旧轮结果落到新 turn 上。
      daemonArmDrain(sess);
      daemonSessionControl(sess, { type: 'interrupt', subtype: 'interrupt', cancel_queued: true }).catch(e => log('[abort] interrupt failed: ' + e.message));
    }
    settleTurn(sess, { text: '', aborted: true }, why);
    return;
  }
  log('[abort] ' + sess.id + ' ' + why + ' -> kill worker (real interrupt)');
  killWorkerKeepHistory(sess, why + ' (abort)');
  settleTurn(sess, { text: '', aborted: true }, why);
  // 提前把下一个 worker 起好：客户端取消后通常马上重发，冷启不该由用户等
  if (sess.resumeSid && !sess.dead) {
    setTimeout(() => {
      if (sess.dead || sess.turn || sess.worker) return;
      log('[abort] ' + sess.id + ' prewarm resume=' + sess.resumeSid.slice(0, 8));
      try { spawnWorker(sess); } catch (e) { log('[abort] prewarm failed: ' + e.message); }
    }, 500);
  }
}

// 思考档位：DSH 侧把 reasoningEfforts 里的「wire 值」原样放进 body.reasoning_effort。
// 这里把它翻成 CLI 的 --reasoning-effort 取值。none = 彻底关思考（对应 declared 的 off）。
const EFFORT_ALIAS = { off: 'none', disabled: 'none', none: 'none', minimal: 'low' };
const CLI_EFFORTS = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];

function normalizeEffort(v) {
  if (v === undefined || v === null || v === '') return null;
  const s = String(v).trim().toLowerCase();
  if (!s) return null;
  const lvl = EFFORT_ALIAS[s] || s;
  if (!CLI_EFFORTS.includes(lvl)) { log('[effort] unknown value "' + s + '" -> default'); return null; }
  return lvl;
}

// 上游不一定接受某个档位：2026-12-06 实测 MiniMax-M4 带 --reasoning-effort none 时，
// 上游直接回 400 inference.remoteChat.stream failed（486ms，一个字都没出）；
// 同一个模型不带这个参数就正常。DeepSeek-Flash 则接受 none。
// 所以档位是「按模型」的能力，不能当全局常量用：
//   1) 学到一次这个模型不吃这个档，就记进 effort-blocked.json，之后遇到直接不发（退回模型默认档）；
//   2) 这里还预置了一条已知事实，避免重启后第一次请求又撞一次 400。
const EFFORT_BLOCKED_FILE = path.join(DIR, 'data', 'effort-blocked.json');
const EFFORT_BLOCKED_DEFAULT = { 'MiniMax-M4': ['none'] };   // 实测：400
let effortBlocked = (() => {
  let disk = {};
  try { disk = JSON.parse(fs.readFileSync(EFFORT_BLOCKED_FILE, 'utf8')) || {}; } catch (e) {}
  const out = {};
  for (const k of Object.keys(EFFORT_BLOCKED_DEFAULT)) out[k] = EFFORT_BLOCKED_DEFAULT[k].slice();
  for (const k of Object.keys(disk)) {
    if (!Array.isArray(disk[k])) continue;
    const cur = out[k] || (out[k] = []);
    for (const e of disk[k]) if (cur.indexOf(e) < 0) cur.push(e);
  }
  return out;
})();
function isEffortBlocked(model, effort) {
  if (!effort) return false;
  const a = effortBlocked[String(model || 'Auto')];
  return !!(a && a.indexOf(effort) >= 0);
}
function blockEffort(model, effort) {
  if (!effort) return false;
  const k = String(model || 'Auto');
  const a = effortBlocked[k] || (effortBlocked[k] = []);
  if (a.indexOf(effort) >= 0) return false;
  a.push(effort);
  try { fs.mkdirSync(path.dirname(EFFORT_BLOCKED_FILE), { recursive: true }); fs.writeFileSync(EFFORT_BLOCKED_FILE, JSON.stringify(effortBlocked, null, 1), 'utf8'); } catch (e) {}
  log('[effort] ' + k + ' 不接受 "' + effort + '" -> 之后不再下发该档');
  return true;
}

// -p 模式没有运行期 set_model 通道（control_request 在那里没有 handler，实测无响应），
// 所以换档只能换进程：杀掉当前 worker，再用 --resume <cliSid> --reasoning-effort <lvl> 起一个新的。
// 历史在 CLI 那边，sigs/sysHash/replayDone 都保留 -> 下一轮仍走 fast path，不重放上下文。
function switchEffort(sess, effort) {
  // 这个模型不吃这个档就看可不发：发出去只会换来上游 400（MiniMax-M4 + none 已实测）
  if (effort && isEffortBlocked(sess.qoderModel, effort)) {
    log('[effort] ' + sess.id + ' ' + sess.qoderModel + ' 不收档位 "' + effort + '" -> 按模型默认档跑');
    effort = null;
  }
  if (sess.effort === effort) return false;
  const prev = sess.effort;
  sess.effort = effort;
  if (DAEMON_MODE) {
    if (sess.daemonSid && sess.turn) {
      sess.effortDeferred = true;
      log('[effort] ' + sess.id + ' ' + (prev || 'default') + ' -> ' + (effort || 'default') + ' (daemon deferred: turn in flight)');
      return true;
    }
    if (sess.daemonSid) {
      log('[effort] ' + sess.id + ' ' + (prev || 'default') + ' -> ' + (effort || 'default') + ' (daemon: close session, next turn replays)');
      dropPending(sess, 'effort change', 'ERROR: bridge closing daemon session for effort change');
      closeDaemonSession(sess, 'effort ' + (effort || 'default'));
      sess.sigs = []; sess.sysHash = ''; sess.replayDone = false; sess.resumeSid = ''; sess.cliSid = '';
    }
    return true;
  }
  const had = !!sess.worker;
  if (had && sess.turn) {
    // 正在出字时不要当场杀 worker，否则这一轮的输出会被截断。收尾后再换（见 settleTurn）。
    sess.effortDeferred = true;
    log('[effort] ' + sess.id + ' ' + (prev || 'default') + ' -> ' + (effort || 'default') + ' (deferred: turn in flight)');
    return true;
  }
  if (had) {
    killWorkerKeepHistory(sess, 'effort ' + (effort || 'default'));
    if (!sess.resumeSid) { sess.sigs = []; sess.sysHash = ''; sess.replayDone = false; }
  }
  log('[effort] ' + sess.id + ' ' + (prev || 'default') + ' -> ' + (effort || 'default')
    + (sess.resumeSid ? ' (resume ' + sess.resumeSid.slice(0, 8) + ')' : ' (fresh)'));
  return true;
}

// ---------- 互斥 + 单轮 promise（L3） ----------

function acquire(sess, label) {
  if (!sess.busy) { sess.busy = true; return Promise.resolve(true); }
  if (sess.queue.length >= QUEUE_MAX) return Promise.resolve(false);
  log('[queue] ' + sess.id + ' wait depth=' + (sess.queue.length + 1) + ' ' + label);
  return new Promise(res => sess.queue.push(res));
}

function release(sess) {
  if (sess.turn) return;              // 还有人在等这一轮的结果，先不放
  if (!sess.busy && !sess.queue.length) return;
  const next = sess.queue.shift();
  if (next) { sess.busy = true; next(true); }
  else sess.busy = false;
}

function beginTurn(sess) {
  if (sess.turn) settleTurn(sess, { text: 'ERROR: qoder turn superseded' }, 'superseded');
  return new Promise(resolve => {
    const t = { text: '', thinking: '', resolve, startedAt: Date.now(), done: false };
    sess.lastUsage = null;   // 上一轮的真 token 不能串到这一轮
    t.timer = setTimeout(() => {
      if (sess.turn !== t) return;
      log('[watchdog] ' + sess.id + ' turn exceeded ' + WATCHDOG_MS + 'ms');
      killWorker(sess, 'watchdog');
      settleTurn(sess, { text: 'ERROR: qoder turn watchdog ' + Math.round(WATCHDOG_MS / 1000) + 's', timeout: true }, 'watchdog');
    }, WATCHDOG_MS);
    sess.turn = t;
    // 故意不再「消费上一轮遗留的结果」：那等于把旧问题的答案回给新问题，
    // 是最隐蔽的输入输出错位。幽灵结果统一丢弃（见 onEvent）。
  });
}

function settleTurn(sess, payload, tag) {
  const t = sess.turn;
  sess.turn = null;
  sess.stash = null;
  if (t) {
    if (t.timer) clearTimeout(t.timer);
    t.done = true;
    sess.lastUsed = Date.now();
    if (!payload.aborted && !payload.timeout) sess.turns += 1;
    try { t.resolve(payload); } catch (e) {}
  }
  release(sess);
  if (tag) log('[turn] end ' + sess.id + ' ' + tag);
  if (sess.effortDeferred) {
    sess.effortDeferred = false;
    killWorkerKeepHistory(sess, 'effort deferred -> ' + (sess.effort || 'default'));
    if (!sess.resumeSid) { sess.sigs = []; sess.sysHash = ''; sess.replayDone = false; }
    log('[effort] ' + sess.id + ' applied after turn: ' + (sess.effort || 'default'));
  }
}

// ---------- pending 工具调用清理 ----------

function clearPendingTimer(p) {
  if (p && p.timer) { clearTimeout(p.timer); p.timer = null; }
}

// 结掉一条挂在桥里的 MCP 工具调用，并给 CLI 一个明确的错误结果（否则它会一直等这条 HTTP）。
// 不清掉的后果：sess.pendingCall 常驻 → 后续 tool_call 全被 busy 拒 → 会话假死。
function dropPending(sess, why, text) {
  const p = sess.pendingCall;
  if (!p) return null;
  sess.pendingCall = null;
  clearPendingTimer(p);
  if (p.callId) callIndex.delete(p.callId);
  log('[tool_call] ' + sess.id + ' drop pending ' + p.name + ' (' + why + ', age=' + Math.round((Date.now() - (p.startedAt || Date.now())) / 1000) + 's)');
  try {
    if (!p.rpcRes.writableEnded) {
      p.rpcRes.writeHead(200, { 'Content-Type': 'application/json' });
      p.rpcRes.end(JSON.stringify({ jsonrpc: '2.0', id: p.rpcId, result: { content: [{ type: 'text', text: text || ('ERROR: tool call aborted (' + why + ')') }], isError: true } }));
    }
  } catch (e) {}
  return p;
}

// ---------- worker ----------

// ============================================================
// daemon transport（QODER_TRANSPORT=daemon，原型）
// 一个常驻 daemon（CLI MJS --sdk）持有全部会话：daemon.initialize + daemon.authenticate
// 建连，daemon.open_session 为每个 bridge 会话开一个 session；之后 user / control_request
// 帧带 top-level session_id 路由，输出帧同样按 session_id 分发。
// 好处：abort 走会话级 interrupt（毫秒级、不杀进程、不丢上下文），上下文由 CLI 自己保存。
// 默认关闭（TRANSPORT=print），验证通过前不影响生产 8788。
// ============================================================
const daemon = { proc: null, buf: '', ready: null, reqSeq: 0, pending: new Map(), sessions: new Map() };

function daemonSend(o) {
  if (!daemon.proc || !daemon.proc.stdin || daemon.proc.stdin.destroyed) throw new Error('daemon not running');
  daemon.proc.stdin.write(JSON.stringify(o) + '\n');
}

function daemonControl(type, params, sessionId, timeoutMs) {
  const rid = 'daemon-' + type + '-' + (++daemon.reqSeq);
  const frame = { type: 'control_request', request_id: rid, request: Object.assign({ type: 'daemon.' + type }, params || {}) };
  if (sessionId) frame.session_id = sessionId;
  timeoutMs = timeoutMs || 30000;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { if (daemon.pending.delete(rid)) reject(new Error('daemon ' + type + ' timeout ' + timeoutMs + 'ms')); }, timeoutMs);
    daemon.pending.set(rid, { resolve, reject, timer });
    try { daemonSend(frame); } catch (e) { clearTimeout(timer); daemon.pending.delete(rid); reject(e); }
  });
}

function daemonSessionControl(sess, request, timeoutMs) {
  if (!sess || !sess.daemonSid) return Promise.reject(new Error('no daemon session'));
  const rid = 'sess-' + (++daemon.reqSeq);
  const frame = { type: 'control_request', request_id: rid, session_id: sess.daemonSid, request };
  timeoutMs = timeoutMs || 10000;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { if (daemon.pending.delete(rid)) reject(new Error('daemon session request timeout')); }, timeoutMs);
    daemon.pending.set(rid, { resolve, reject, timer });
    try { daemonSend(frame); } catch (e) { clearTimeout(timer); daemon.pending.delete(rid); reject(e); }
  });
}

// 中断后 CLI 会补发一条 error_during_execution 的 result；drain 把它吞掉并放行下一轮。
function daemonArmDrain(sess) {
  if (sess.daemonDrain) return;
  let resolveFn = null;
  const p = new Promise(res => { resolveFn = res; });
  const timer = setTimeout(() => { if (sess.daemonDrainResolve) sess.daemonDrainResolve(); }, 4000);
  sess.daemonDrain = p;
  sess.daemonDrainResolve = () => {
    clearTimeout(timer);
    sess.daemonDrain = null; sess.daemonDrainResolve = null;
    if (resolveFn) resolveFn();
  };
}

function closeDaemonSession(sess, why) {
  const sid = sess.daemonSid;
  if (!sid) return;
  sess.daemonSid = '';
  daemon.sessions.delete(sid);
  log('[daemon] close_session ' + sess.id + ' (' + why + ')');
  daemonControl('close_session', {}, sid, 8000).catch(e => log('[daemon] close_session failed: ' + e.message));
}

function daemonFailAll(why) {
  for (const [rid, p] of daemon.pending) { clearTimeout(p.timer); p.reject(new Error(why)); }
  daemon.pending.clear();
  const live = [...daemon.sessions.values()];
  daemon.sessions.clear();
  for (const sess of live) {
    sess.daemonSid = ''; sess.worker = null;
    sess.sigs = []; sess.sysHash = ''; sess.replayDone = false; sess.resumeSid = ''; sess.cliSid = '';
    if (sess.daemonDrainResolve) sess.daemonDrainResolve();
    dropPending(sess, 'daemon gone: ' + why, 'ERROR: qoder daemon ' + why);
    if (sess.turn) settleTurn(sess, { text: 'ERROR: qoder daemon ' + why }, 'daemon-gone');
    else release(sess);
  }
}

function daemonOnFrame(o) {
  if (o.type === 'control_response' && o.response && o.response.request_id) {
    const rid = String(o.response.request_id);
    const p = daemon.pending.get(rid);
    if (p) {
      daemon.pending.delete(rid); clearTimeout(p.timer);
      if (o.response.subtype === 'success') {
        const val = (o.response.response && typeof o.response.response === 'object') ? o.response.response : {};
        p.resolve(Object.assign({ _session_id: o.session_id || '' }, val));
      } else {
        p.reject(new Error(String(o.response.error || 'daemon error') + (o.response.code ? ' (' + o.response.code + ')' : '')));
      }
      return;
    }
  }
  const sid = o.session_id ? String(o.session_id) : '';
  if (!sid) {
    if (o.type === 'protocol_error') log('[daemon] protocol_error ' + JSON.stringify(o).slice(0, 200));
    return;
  }
  const sess = daemon.sessions.get(sid);
  if (!sess) return;
  if (o.type === 'result' && sess.daemonDrainResolve) {
    log('[daemon] drained aborted result ' + sess.id);
    sess.daemonDrainResolve();
    return;
  }
  onEvent(sess, o);
}

async function ensureDaemon() {
  if (daemon.ready) {
    try {
      await daemon.ready;
      if (daemon.proc && daemon.proc.exitCode === null) return;
    } catch (e) {
      try { if (daemon.proc) daemon.proc.kill(); } catch (e2) {}
      daemon.proc = null; daemon.ready = null;
    }
  }
  const proc = spawn(CLI, [MJS, '--sdk'], {
    env: Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1', QODER_AGENT_SDK_DAEMON: '1' }),
    stdio: ['pipe', 'pipe', 'pipe'], cwd: DIR
  });
  daemon.proc = proc; daemon.buf = '';
  log('[daemon] spawn pid=' + (proc.pid || '?'));
  proc.stderr.on('data', d => log('[daemon:err] ' + d.toString().trim().slice(0, 300)));
  proc.stdin.on('error', e => log('[daemon] stdin error: ' + e.message));
  proc.on('error', e => { log('[daemon] spawn error: ' + e.message); });
  proc.on('exit', c => {
    log('[daemon] exit code=' + c);
    if (daemon.proc === proc) { daemon.proc = null; daemon.ready = null; daemonFailAll('exited (code ' + c + ')'); }
  });
  proc.stdout.on('data', d => {
    daemon.buf += d.toString();
    let i;
    while ((i = daemon.buf.indexOf('\n')) >= 0) {
      const line = daemon.buf.slice(0, i).trim(); daemon.buf = daemon.buf.slice(i + 1);
      if (!line) continue;
      let o; try { o = JSON.parse(line); } catch (e) { continue; }
      daemonOnFrame(o);
    }
  });
  const ready = (async () => {
    const init = await daemonControl('initialize', { daemon_protocol_version: 2, sdk_version: '1.0.61', capabilities: ['multi_session_v2', 'daemon_queries_v1'] }, undefined, 60000);
    log('[daemon] init ok version=' + String((init && init.daemon_version) || '?'));
    const auth = await daemonControl('authenticate', { auth: { type: 'qodercli' } }, undefined, 30000);
    if (!auth || auth.authenticated === false) throw new Error('daemon authenticate failed');
    log('[daemon] auth ok');
  })();
  daemon.ready = ready;
  try { await ready; } catch (e) {
    log('[daemon] handshake failed: ' + e.message);
    try { proc.kill(); } catch (e2) {}
    if (daemon.proc === proc) { daemon.proc = null; daemon.ready = null; }
    throw e;
  }
}

async function openDaemonSession(sess) {
  await ensureDaemon();
  const cfgPath = path.join(DIR, 'mcp-config.' + sess.id + '.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    mcpServers: { bridge: { command: NODE, args: [path.join(DIR, 'mcp-bridge.cjs')], env: { BRIDGE_INTERNAL_PORT: String(PORT), BRIDGE_WORKER_ID: sess.id } } }
  }, null, 2), 'utf8');
  const toolNames = dshTools.map(t => 'mcp__bridge__' + t.name);
  const args = ['--print', '--output-format', 'stream-json', '--input-format', 'stream-json', '--include-partial-messages',
    '-m', sess.qoderModel, '--system-prompt', IDENTITY, '--max-output-tokens', String(sess.maxTokens || 128000),
    '--context-window', String(sess.contextWindow || 200000),
    '--mcp-config', cfgPath, '--permission-mode', 'bypass_permissions',
    '--tools', ...(toolNames.length ? toolNames : [''])];
  if (sess.effort && !isEffortBlocked(sess.qoderModel, sess.effort)) args.push('--reasoning-effort', sess.effort);
  log('[daemon] open_session ' + sess.id + ' model=' + sess.qoderModel + ' effort=' + (sess.effort || 'default') + ' cwd=' + sess.cwd + ' tools=' + toolNames.length);
  const r = await daemonControl('open_session', { cwd: sess.cwd || DIR, worker_args: args }, undefined, 60000);
  const sid = r && r._session_id;
  if (!sid) throw new Error('daemon open_session returned no session_id');
  sess.daemonSid = sid;
  daemon.sessions.set(sid, sess);
  // 新 daemon 会话是空上下文：清锚点让本轮走 replay（与 print 模式冷启一致）
  sess.sigs = []; sess.sysHash = ''; sess.replayDone = false;
  // daemon 模式下 worker_args 里的 --model 不生效（实测始终落到 Auto），模型要用会话级
  // initialize 声明下发（model 必须是 catalog key，displayName 会报 not found）；上下文窗口与
  // 思考档要在模型切换完成后再用 set_model 下发（同帧一起发会拿旧模型校验而报错）。
  const modelKey = modelKeyFor(sess.qoderModel);
  try {
    await daemonSessionControl(sess, { type: 'initialize', subtype: 'initialize', model: modelKey, systemPrompt: IDENTITY, includePartialMessages: true }, 60000);
    log('[daemon] initialized ' + sess.id + ' model=' + sess.qoderModel + ' key=' + modelKey);
  } catch (e) {
    log('[daemon] initialize failed ' + sess.id + ': ' + e.message);
    daemon.sessions.delete(sid); sess.daemonSid = '';
    daemonControl('close_session', {}, sid, 8000).catch(() => {});
    throw e;
  }
  const ctxWin = daemonContextWindowFor(sess);
  const eff = daemonEffortFor(sess);
  const sm = { type: 'set_model', subtype: 'set_model', model: modelKey, contextWindow: ctxWin };
  if (eff) sm.reasoningEffort = eff;
  let smOk = false;
  try { await daemonSessionControl(sess, sm, 30000); smOk = true; }
  catch (e) {
    log('[daemon] set_model failed ' + sess.id + ' (' + e.message + ') -> retry model only');
    try { await daemonSessionControl(sess, { type: 'set_model', subtype: 'set_model', model: modelKey }, 30000); smOk = true; }
    catch (e2) { log('[daemon] set_model retry failed: ' + e2.message); }
  }
  log('[daemon] session ' + sess.id + ' sid=' + sid.slice(0, 8) + ' ctx=' + ctxWin + ' effort=' + (sm.reasoningEffort || 'default') + (smOk ? '' : ' (fallback)'));
  return sid;
}

function spawnWorker(sess) {
  // 每个 worker 一份 mcp-config，里面钉死自己的会话 id：
  // 这样 tool_call 回来时能按归属路由，而不是「谁在等着就给谁」。
  const cfgPath = path.join(DIR, 'mcp-config.' + sess.id + '.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    mcpServers: { bridge: { command: NODE, args: [path.join(DIR, 'mcp-bridge.cjs')], env: { BRIDGE_INTERNAL_PORT: String(PORT), BRIDGE_WORKER_ID: sess.id } } }
  }, null, 2), 'utf8');
  const toolNames = dshTools.map(t => 'mcp__bridge__' + t.name);
  const args = [MJS, '-p', '--output-format', 'stream-json', '--input-format', 'stream-json', '--include-partial-messages',
    '-m', sess.qoderModel, '--system-prompt', IDENTITY, '--max-output-tokens', String(sess.maxTokens || 128000),
    '--context-window', String(sess.contextWindow || 200000),
    '--mcp-config', cfgPath, '--permission-mode', 'bypass_permissions',
    '--tools', ...(toolNames.length ? toolNames : [''])];
  // 换档重开：--resume 挂回 CLI 自己维护的同一段对话（历史不用重放），并带上新档位
  if (sess.resumeSid) args.push('--resume', sess.resumeSid);
  if (sess.effort && !isEffortBlocked(sess.qoderModel, sess.effort)) args.push('--reasoning-effort', sess.effort);
  log('[worker] spawn ' + sess.id + ' model=' + sess.qoderModel + ' effort=' + (sess.effort || 'default')
    + (sess.resumeSid ? ' resume=' + sess.resumeSid.slice(0, 8) : '')
    + ' cwd=' + sess.cwd + ' tools=' + toolNames.length);
  const w = spawn(CLI, args, {
    env: Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1', BRIDGE_WORKER_ID: sess.id }),
    stdio: ['pipe', 'pipe', 'pipe'], cwd: sess.cwd
  });
  sess.worker = w;
  sess.buf = ''; sess.drifted = false;
  // 用 --resume 挂回 CLI 自带历史时，DSH 侧的历史锚点必须一并保留：
  // 清掉会让下一轮判定「不匹配」→ 全量重放，叠在 CLI 自带历史上，上下文成倍重复。
  if (!sess.resumeSid) { sess.sigs = []; sess.sysHash = ''; sess.replayDone = false; }

  w.stderr.on('data', d => log('[worker:err] ' + sess.id + ' ' + d.toString().trim().slice(0, 300)));
  w.stdin.on('error', e => log('[worker] stdin error ' + sess.id + ': ' + e.message));
  w.on('error', e => log('[worker] spawn error ' + sess.id + ': ' + e.message));
  w.on('exit', c => {
    log('[worker] exit ' + sess.id + ' code=' + c);
    if (sess.worker !== w) return;      // 已被 kill/换代的旧 worker，忽略
    sess.worker = null;
    sess.sigs = []; sess.sysHash = ''; sess.replayDone = false;
    dropPending(sess, 'worker exited', 'ERROR: bridge worker exited');
    // 必须把等结果的人放出来，否则它会静默挂到看门狗（甚至到 DSH 300s）
    if (sess.turn) settleTurn(sess, { text: 'ERROR: qoder worker exited (code ' + c + ')' }, 'worker-exit');
    else release(sess);
  });
  w.stdout.on('data', d => {
    sess.buf += d.toString();
    let i;
    while ((i = sess.buf.indexOf('\n')) >= 0) {
      const line = sess.buf.slice(0, i).trim();
      sess.buf = sess.buf.slice(i + 1);
      if (!line) continue;
      let o; try { o = JSON.parse(line); } catch (e) { continue; }
      onEvent(sess, o);
    }
  });
  return w;
}

async function ensureWorker(sess) {
  if (DAEMON_MODE) {
    if (!sess.daemonSid || !daemon.sessions.has(sess.daemonSid)) await openDaemonSession(sess);
    return null;
  }
  if (sess.worker && !sess.worker.killed && sess.worker.exitCode === null) return sess.worker;
  return spawnWorker(sess);
}

function onEvent(sess, o) {
  // CLI 每轮都会先发 system/init，带着它自己的会话 id —— 换档重开时要靠它 --resume 接回同一段对话
  if (o.type === 'system' && o.subtype === 'init') {
    if (o.session_id) { sess.cliSid = String(o.session_id); sess.resumeSid = sess.cliSid; }
    log('[init] ' + sess.id + ' cli=' + String(o.session_id || '').slice(0, 8) + ' model=' + (o.model || '?'));
    return;
  }
  const t = sess.turn;
  // 真增量：CLI 开了 --include-partial-messages 后会逐块吐 content_block_delta。
  // 一旦收到 delta 就只认 delta 的累计（assistant 整段消息会被跳过，避免重复计）。
  if (o.type === 'stream_event' && o.event) {
    const ev = o.event;
    if (ev.usage) noteUsage(sess, ev.usage);   // message_delta 带 credits/context_usage_ratio（token 目前恒 0）
    if (t && ev.type === 'content_block_delta' && ev.delta) {
      const d = ev.delta;
      if (d.type === 'thinking_delta' && d.thinking) { t.thinking += d.thinking; t.partial = true; streamDelta(sess, 'thinking'); }
      else if (d.type === 'text_delta' && d.text) { t.text += d.text; t.partial = true; streamDelta(sess, 'text'); }
    }
    return;
  }
  if (o.type === 'assistant' && o.message && Array.isArray(o.message.content)) {
    if (!t) return;
    if (t.partial) return;
    for (const b of o.message.content) {
      if (b.type === 'text' && b.text) t.text += b.text;
      if (b.type === 'thinking' && b.thinking) t.thinking += (t.thinking ? '\n' : '') + b.thinking;
    }
    if (o.message.usage) noteUsage(sess, o.message.usage);
    streamDelta(sess, 'thinking');
    streamDelta(sess, 'text');
    return;
  }
  if (o.type === 'result') {
    noteUsage(sess, o.usage);
    const credits = Number(o.total_credits) || 0;
    const durMs = Number(o.duration_ms || o.duration_api_ms || 0) || 0;
    const ctxRatio = Number(o.context_usage_ratio != null ? o.context_usage_ratio : (o.usage && o.usage.context_usage_ratio));
    if (isFinite(ctxRatio)) lastContextRatio = ctxRatio;
    if (credits > 0 && !o.is_error) recordCredits({ at: Date.now(), credits, model: currentModel || 'unknown', contextRatio: isFinite(ctxRatio) ? ctxRatio : null });
    if (t && t.aborted) {
      if (t.abortTimer) clearTimeout(t.abortTimer);
      log('[interrupt] ' + sess.id + ' cancelled turn ended credits=' + credits);
      settleTurn(sess, { text: '', aborted: true }, 'aborted');
      return;
    }
    log('[result] ' + sess.id + ' turns=' + o.num_turns + ' credits=' + o.total_credits + ' model=' + (o.modelUsage ? Object.keys(o.modelUsage).join(',') : '?'));
    // 失败时 CLI 会把错误串塞进 result（subtype=error_during_execution / is_error=true）。
    // 以前原样当正文发回去，DSH 那边就成了一段"模型回答：inference.remoteChat.stream failed (400)…"，
    // 既看不出是错误，也没法重试。这里改成结构化 error 交给上层走 fail()。
    const isErr = o.is_error === true || (typeof o.subtype === 'string' && o.subtype !== 'success');
    const errMsg = (Array.isArray(o.errors) && o.errors.filter(Boolean)[0]) || o.error_message
      || (typeof o.result === 'string' ? o.result : '') || 'unknown upstream error';
    // CLI 有时会先把错误串当成 assistant 正文吐出来（实测 MiniMax-M3.1-Flash + none）：
    // 这种"正文"是假的，不能当答案，也不能当 partial output 保住。
    const rawText = String((t && t.text) || '').trim();
    const tainted = !rawText || rawText === String(o.result || '').trim()
      || /remoteChat\.stream|Error in upstream response/i.test(rawText);
    if (isErr && tainted) {
      log('[result] ' + sess.id + ' ERROR code=' + (o.error_code || '?') + ' ' + String(errMsg).slice(0, 200).replace(/\n/g, ' '));
      const payload = { text: '', thinking: t ? t.thinking : '', error: { code: String(o.error_code || ''), message: String(errMsg).slice(0, 400) } };
      if (t) settleTurn(sess, payload, 'error');
      else { log('[ghost] ' + sess.id + ' error result with no waiter -> dropped'); if (sess.drifted) killWorker(sess, 'ghost error result'); }
      return;
    }
    if (isErr) log('[result] ' + sess.id + ' partial output kept despite error: ' + String(errMsg).slice(0, 120));
    const payload = {
      text: (typeof o.result === 'string' && o.result && !isErr) ? o.result : (t ? t.text : ''),
      thinking: t ? t.thinking : '',
      usage: usageOf(sess, t, isFinite(ctxRatio) ? ctxRatio : null, credits, durMs)
    };
    if (t) settleTurn(sess, payload, 'result');
    else {
      // 没有人在等这一轮：说明 CLI 还在跑我们已经放弃的那一轮（superseded/被顶掉）。
      // 这时把结果塞给下一个请求就是错位，只能丢掉；会话已经漂移就换 worker 重放真实历史。
      log('[ghost] ' + sess.id + ' result with no waiter -> dropped');
      if (sess.drifted) killWorker(sess, 'ghost result');
    }
  }
}

function sendPrompt(sess, text, images) {
  const content = [{ type: 'text', text }];
  if (Array.isArray(images)) {
    for (const im of images) {
      content.push({ type: 'image', source: im.url ? { type: 'url', url: im.url } : { type: 'base64', media_type: im.media_type, data: im.data } });
    }
  }
  try {
    if (DAEMON_MODE) {
      if (!sess.daemonSid) throw new Error('no daemon session');
      daemonSend({ type: 'user', session_id: sess.daemonSid, message: { role: 'user', content } });
    } else {
      sess.worker.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n');
    }
  } catch (e) {
    log('[worker] stdin write failed ' + sess.id + ': ' + e.message);
  }
  log('[prompt] ' + sess.id + ' ' + text.slice(0, 100).replace(/\n/g, ' ') + (images && images.length ? ' imgs=' + images.length : ''));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let b = ''; req.on('data', c => b += c);
    req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

const now = () => Math.floor(Date.now() / 1000);

// ---------- 输出（含心跳，P0-1） ----------

function sseStart(res, ctx) {
  if (ctx.started) return;
  ctx.started = true;
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  // 立刻吐一个空 delta：既让客户端马上拿到响应头（SSE 不会"静默"），
  // 也把 idle 计时刷新一次，不用等到第一个 ping 才有字节。
  try { res.write(sseChunk(ctx, {})); } catch (e) {}
  // 等 worker 冷启动(约14s)/排队/长思考时，每 15s 吐一个「空 delta」的合法 chunk。
  // 客户端（OpenAI SDK 默认 idle 300s）看到 data 事件就会重置计时，
  // 而且空 delta 对任何 OpenAI 兼容解析器都是 no-op —— 不用赌它认不认 SSE 注释。
  ctx.ping = setInterval(() => {
    try { if (!res.writableEnded && !res.destroyed) res.write(sseChunk(ctx, {})); } catch (e) {}
  }, HEARTBEAT_MS);
}

function sseStop(ctx) {
  if (ctx.ping) { clearInterval(ctx.ping); ctx.ping = null; }
}

function sseChunk(ctx, delta, finish) {
  return 'data: ' + JSON.stringify({ id: ctx.id, object: 'chat.completion.chunk', created: now(), model: ctx.model, choices: [{ index: 0, delta, finish_reason: finish || null }] }) + '\n\n';
}

// 增量推流：CLI 每来一段 assistant 消息就立刻转发（thinking 走 reasoning_content，正文走 content）。
// 只发「累计长度新增的部分」，所以 CLI 无论是增量发还是重复发整段都不会重复。
function streamDelta(sess, kind) {
  const L = sess.live;
  const t = sess.turn;
  if (!L || !t) return;
  const res = L.res, ctx = L.ctx;
  if (!res || !ctx || !ctx.started) return;   // 非流式请求不推流
  if (res.writableEnded || res.destroyed) return;
  const acc = kind === 'text' ? t.text : t.thinking;
  const key = kind === 'text' ? 'sentText' : 'sentThink';
  const sent = t[key] || 0;
  if (acc.length <= sent) return;
  let piece = acc.slice(sent);
  t[key] = acc.length;
  try {
    if (kind === 'text') {
      for (let i = 0; i < piece.length; i += 800) res.write(sseChunk(ctx, { content: piece.slice(i, i + 800) }));
      ctx.sentText = (ctx.sentText || 0) + piece.length;
    } else {
      res.write(sseChunk(ctx, { reasoning_content: piece }));
      ctx.sentThink = (ctx.sentThink || 0) + piece.length;
    }
    ctx.streamed = true;
  } catch (e) {}
}

function emitStream(res, ctx, out) {
  if (res.writableEnded || res.destroyed) return;
  res.write(sseChunk(ctx, { role: 'assistant', content: '' }));
  if (out.thinking && !ctx.sentThink) res.write(sseChunk(ctx, { reasoning_content: out.thinking }));
  if (out.toolCalls) {
    out.toolCalls.forEach((c, i) => res.write(sseChunk(ctx, { tool_calls: [{ index: i, id: c.id, type: 'function', function: { name: c.function.name, arguments: c.function.arguments } }] })));
    res.write(sseChunk(ctx, {}, 'tool_calls'));
  } else {
    const text = out.text || '';
    // 已经增量推过正文就不要再整段重发（否则客户端拿到两遍）
    if (!ctx.sentText) for (let i = 0; i < text.length; i += 800) res.write(sseChunk(ctx, { content: text.slice(i, i + 800) }));
    res.write(sseChunk(ctx, {}, 'stop'));
  }
  // OpenAI 规范：只有 stream_options.include_usage=true 才发这个「choices 为空」的收尾块。
  if (ctx.wantUsage && out.usage) {
    res.write('data: ' + JSON.stringify({ id: ctx.id, object: 'chat.completion.chunk', created: now(), model: ctx.model, choices: [], usage: out.usage }) + '\n\n');
  }
  res.write('data: [DONE]\n\n');
  res.end();
}

function emitJson(res, ctx, out) {
  const msg = out.toolCalls
    ? { role: 'assistant', content: null, tool_calls: out.toolCalls }
    : { role: 'assistant', content: out.text || '' };
  if (out.thinking) msg.reasoning_content = out.thinking;
  const s = JSON.stringify({ id: ctx.id, object: 'chat.completion', created: now(), model: ctx.model, choices: [{ index: 0, message: msg, finish_reason: out.toolCalls ? 'tool_calls' : 'stop' }], usage: out.usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } });
  res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(s) });
  res.end(s);
}

function fail(res, ctx, code, msg) {
  sseStop(ctx);
  if (res.writableEnded || res.destroyed) return;
  if (ctx.started) {
    res.write('data: ' + JSON.stringify({ error: { message: msg, type: 'bridge_error' } }) + '\n\n');
    res.write('data: [DONE]\n\n');
    return res.end();
  }
  const s = JSON.stringify({ error: { message: msg, type: 'bridge_error' } });
  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(s) });
  res.end(s);
}

// usage 回传。实测（2026-12-09，tests/probe-usage-events.cjs 对 Auto 发一次真请求）：
// message_start / assistant / result 三处的 usage.input_tokens、output_tokens 全是 0，
// 可靠的只有 context_usage_ratio=0.01841 和 credits=0.0422；官方文档也写明 token 与 credits 不可互换。
// 所以口径是：
//   prompt_tokens    = contextWindow × context_usage_ratio（上游给的真实占比，不是猜的）
//   completion_tokens= 输出文本按「CJK 1 token/字、其它 3.5 字符/token」估，再乘各模型系数
// 一旦上游开始给真 token（>0），自动优先用真值，估算退居兜底。
const CALIB_LOG = path.join(DATA_DIR, 'usage-calib.jsonl');
// 输出侧 token 密度系数（1 = 基线）。不同 tokenizer 对中文压缩率不同，按各模型 credits 反推的
// 粗校准给一个小修正；只影响客户端显示，不影响任何计费。
const OUT_CAL = {
  'Qwen4-Max': 1.0, 'Qwen3.8-Max': 1.0, 'Qwen3.8-Flash': 1.0,
  'DeepSeek-V4-Pro': 1.05, 'DeepSeek-Flash': 1.05, 'Step-5': 1.0,
  'GLM-5.4': 1.0, 'GLM-5.3': 1.0, 'GLM-5.3-Flash': 1.0,
  'Kimi-K3.1-Pro': 0.95, 'Kimi-K2.8-Preview': 0.95,
  'MiniMax-M4': 1.05, 'MiniMax-M3.1-Flash': 1.05
};
function estimateTokens(s) {
  if (!s) return 0;
  let cjk = 0, ascii = 0;
  for (const ch of s) { if (ch.codePointAt(0) >= 0x2e80) cjk += 1; else ascii += 1; }
  return Math.round(cjk + ascii / 3.5);
}
// 上游给了真 token 就记下来（现在恒为 0，属于给未来留的口子）。
function noteUsage(sess, u) {
  if (!sess || !u || typeof u !== 'object') return;
  const out = Number(u.output_tokens) || 0;
  const inp = (Number(u.input_tokens) || 0) + (Number(u.cache_read_input_tokens) || 0) + (Number(u.cache_creation_input_tokens) || 0);
  if (inp > 0 || out > 0) sess.lastUsage = u;
}
function usageOf(sess, turn, ratio, credits, durMs) {
  const cw = (sess && sess.contextWindow) || 200000;
  const real = (sess && sess.lastUsage) || null;
  const realIn = real ? (Number(real.input_tokens) || 0) + (Number(real.cache_read_input_tokens) || 0) + (Number(real.cache_creation_input_tokens) || 0) : 0;
  const realOut = real ? (Number(real.output_tokens) || 0) : 0;
  const prompt = realIn > 0 ? realIn : (ratio != null && ratio > 0 ? Math.round(cw * Math.min(ratio, 1)) : 0);
  const text = turn ? (String(turn.text || '') + String(turn.thinking || '')) : '';
  const model = (sess && sess.qoderModel) || 'unknown';
  const cal = OUT_CAL[model] || 1;
  const completion = realOut > 0 ? realOut : (text ? Math.max(1, Math.round(estimateTokens(text) * cal)) : 0);
  const u = { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion };
  // DSH 的 token 阅读器按 OpenAI 口径拆分缓存：input = prompt - cached，cached 走
  // usage.prompt_tokens_details.cached_tokens（parseChunkUsage 同时认 prompt_cache_hit_tokens）。
  // Qoder CLI 不给 token 明细，这里按「同一会话上一轮已经进过上下文的那段」估缓存命中：
  // 只要这一轮是接在上一轮后面（前缀没被压缩改写），上游的 prefix cache 命中的就是上一轮的上下文。
  const prevPrompt = Number(sess && sess.lastPrompt) || 0;
  const cachedEst = (prompt > 0 && prevPrompt > 0)
    ? Math.min(prompt, prevPrompt)
    : 0;
  if (cachedEst > 0) {
    u.prompt_tokens_details = { cached_tokens: cachedEst, cache_write_tokens: 0 };
    u.prompt_cache_hit_tokens = cachedEst;
    u.cache_source = 'estimated-prefix';
  } else {
    u.prompt_tokens_details = { cached_tokens: 0, cache_write_tokens: 0 };
  }
  if (sess) sess.lastPrompt = prompt;
  // 非标准字段：OpenAI 客户端会忽略，但 /usage 与排障要用。
  if (credits > 0) {
    u.credits = Math.round(credits * 1e6) / 1e6;
    const f = PRICE_BY_MODEL[model];
    if (f) u.price_factor = f;
    u.credits_per_mtok = u.total_tokens > 0 ? Math.round(credits / (u.total_tokens / 1e6) * 100) / 100 : 0;
    // 追加一条校准样本，将来换算法时不用再从零猜（失败不影响请求）。
    try { fs.appendFileSync(CALIB_LOG, JSON.stringify({ at: Date.now(), model, prompt, completion, total: u.total_tokens, credits, factor: f || null, ratio: ratio == null ? null : ratio }) + '\n'); } catch (e) {}
  }
  if (ratio != null) u.context_usage_ratio = ratio;
  if (durMs) u.duration_ms = durMs;
  if (realIn > 0 || realOut > 0) u.source = 'upstream';
  return u;
}

// ---------- /v1/embeddings ----------
// Qoder CLI 没有 embedding 接口，所以默认走本地确定性向量（hash trick + char n-gram）：
// 零依赖、离线、同文本永远同向量，足够做去重/粗排；要真语义就把 QODER_EMBED_UPSTREAM 指向任何
// OpenAI 兼容的 /v1/embeddings（桥原样透传，不解析）。
const EMBED_DIM = Number(process.env.QODER_EMBED_DIM || 1024);
function embedText(text) {
  const v = new Float64Array(EMBED_DIM);
  const s = String(text || '').toLowerCase();
  const put = (tok, w) => {
    let h = 0x811c9dc5;
    for (let i = 0; i < tok.length; i++) { h ^= tok.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
    const idx = h % EMBED_DIM;
    const sign = (h & 1) ? 1 : -1;
    v[idx] += sign * w;
  };
  // 拉丁词 + 中文单字/双字：词级给 1.0，字符 n-gram 给 0.5，兼顾语义与鲁棒性
  const words = s.match(/[a-z0-9_]+/g) || [];
  for (const w of words) { put('w:' + w, 1); }
  const cjk = s.match(/[\u2e80-\u9fff\uf900-\ufaff]/g) || [];
  for (let i = 0; i < cjk.length; i++) {
    put('c:' + cjk[i], 0.6);
    if (i + 1 < cjk.length) put('b:' + cjk[i] + cjk[i + 1], 1);
  }
  for (const w of words) {
    for (let i = 0; i + 3 <= w.length; i++) put('t:' + w.slice(i, i + 3), 0.5);
  }
  let n = 0;
  for (let i = 0; i < EMBED_DIM; i++) n += v[i] * v[i];
  n = Math.sqrt(n) || 1;
  return Array.from(v, x => Math.round((x / n) * 1e6) / 1e6);
}
async function handleEmbeddings(req, res, body) {
  const upstream = process.env.QODER_EMBED_UPSTREAM;
  if (upstream) {
    try {
      const r = await fetch(upstream.replace(/\/$/, '') + '/v1/embeddings', { method: 'POST', headers: { 'Content-Type': 'application/json', ...(process.env.QODER_EMBED_KEY ? { Authorization: 'Bearer ' + process.env.QODER_EMBED_KEY } : {}) }, body: JSON.stringify(body) });
      const t = await r.text();
      res.writeHead(r.status, { 'Content-Type': 'application/json' });
      return res.end(t);
    } catch (e) { log('[embed] upstream failed (' + e.message + ') -> local fallback'); }
  }
  const raw = body && body.input;
  const inputs = Array.isArray(raw) ? raw : (raw == null ? [] : [raw]);
  if (!inputs.length || inputs.some(x => typeof x !== 'string')) {
    return sendJson(res, 400, { error: { message: 'input must be a string or an array of strings', type: 'invalid_request_error' } });
  }
  const model = String((body && body.model) || 'qoder-embed-local');
  const data = inputs.map((t, i) => ({ object: 'embedding', index: i, embedding: embedText(t) }));
  const tokens = inputs.reduce((a, t) => a + Math.max(1, estimateTokens(t)), 0);
  log('[embed] ' + inputs.length + ' input(s) dim=' + EMBED_DIM + ' model=' + model);
  return sendJson(res, 200, {
    object: 'list', data, model,
    usage: { prompt_tokens: tokens, total_tokens: tokens }
  });
}

function finish(res, ctx, out) {
  sseStop(ctx);
  if (res.writableEnded || res.destroyed) return;
  return ctx.started ? emitStream(res, ctx, out) : emitJson(res, ctx, out);
}

function sendJson(res, code, obj) {
  const s = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(s) });
  res.end(s);
}

// ---------- 对话主流程 ----------

async function handleChat(req, res, body) {
  const model = body.model || 'qoder-auto';
  const qoderModel = MODEL_MAP[model] || 'Auto';
  const effort = normalizeEffort(body.reasoning_effort != null ? body.reasoning_effort : body.reasoningEffort);
  currentModel = model;
  const ctx = { id: 'chatcmpl-' + (++reqSeq), model, started: false, ping: null, wantUsage: !!(body.stream_options && body.stream_options.include_usage) };

  if (Array.isArray(body.tools) && body.tools.length) {
    const incoming = body.tools.filter(t => t && t.function).map(t => t.function);
    const a = incoming.map(t => t.name).join(','), b = dshTools.map(t => t.name).join(',');
    if (a !== b) { log('[tools] changed -> ' + a); dshTools = incoming; }
  }

  const msgs = Array.isArray(body.messages) ? body.messages : [];
  const sigs = msgs.map(sigOf);
  const stream = !!body.stream;
  const tailRoles = msgs.slice(-4).map(m => (m && m.role) || '?').join('>');
  log('[req] msgs=' + msgs.length + ' tail=' + tailRoles + (stream ? ' stream' : ''));

  // ---- 工具结果回灌 ----
  // DSH 会在工具结果后面追加「注入型 user 消息」（billion-context 的压缩 nudge、system-reminder 等），
  // 于是请求尾部长成 assistant(tool_calls) > tool > user。只认「最后一条是 tool」会把这种请求
  // 误判成新对话重放：CLI 侧那个 MCP 调用永远等不到回灌 → 空等 → 240s 看门狗。
  // 所以放宽成：最后 4 条里能找到一个 tool，且它后面只跟 user 消息（最多 3 条），就算回灌。
  let toolIdx = -1;
  for (let i = msgs.length - 1; i >= 0 && i >= msgs.length - TAIL_SCAN; i--) {
    if (msgs[i] && msgs[i].role === 'tool') { toolIdx = i; break; }
  }
  const trailingMsgs = toolIdx >= 0 ? msgs.slice(toolIdx + 1) : [];
  const toolMsg = (toolIdx >= 0 && trailingMsgs.every(m => m && m.role === 'user')) ? msgs[toolIdx] : null;

  if (!toolMsg) {
    const last = msgs.length ? msgs[msgs.length - 1] : null;
    if (last && last.role !== 'tool' && [...sessions.values()].some(s2 => s2.pendingCall)) {
      try {
        fs.writeFileSync(path.join(LOGDIR, 'last-weird-req.json'), JSON.stringify({
          at: new Date().toISOString(), roles: msgs.map(m => (m && m.role) || '?'), tail: msgs.slice(-2)
        }, null, 1), 'utf8');
        log('[req] WARN tool call pending but tail has no usable tool result -> dumped logs/last-weird-req.json');
      } catch (e) {}
    }
  }

  if (toolMsg) {
    const callId = String(toolMsg.tool_call_id || '');
    let sess = (callId && callIndex.get(callId)) || null;
    if (!sess) { for (const s of sessions.values()) { if (s.pendingCall && s.pendingCall.callId === callId) { sess = s; break; } } }
    if (!sess) {
      const pend = [...sessions.values()].filter(s2 => s2.pendingCall);
      if (pend.length === 1) {
        // 有些客户端不回 tool_call_id（或改了），退化到「全局只有一个 pending 就给它」
        sess = pend[0]; log('[tool_result] callId mismatch, falling back to sole pending ' + sess.id);
      } else if (pend.length > 1) {
        log('[tool_result] orphan callId=' + callId + ' pending=' + pend.length);
        return fail(res, ctx, 409, 'bridge: no pending tool call for id ' + callId);
      } else {
        // 没有任何 pending：典型是桥重启 / worker 被回收后客户端把历史 tool 消息又带了一遍（旧 id）。
        // 这不是错误，按历史继续对话即可——绝不能 409 把整个会话打死。
        log('[tool_result] historical callId=' + callId + ' -> treated as history');
      }
    }
    // 认到了会话但那条 pending 已经被别处结掉（superseded / worker 换代）：
    // 这时不能再 beginTurn（没送 prompt 进去，只能干等到看门狗），按历史放行。
    if (sess && !sess.pendingCall) {
      log('[tool_result] ' + sess.id + ' no pending anymore -> treated as history');
      sess = null;
    }
    if (sess) {
      let content = textOf(toolMsg.content);
      // 工具结果之后还有注入型 user 消息时，不能丢：把它接在工具结果后面一起交给 CLI，
      // 否则 DSH 这一轮的新指令（压缩 nudge 等）会被静默吃掉。
      const extra = trailingMsgs.map(m => textOf(m.content)).filter(c => c && c.trim()).join('\n\n');
      if (extra) {
        content += '\n\n[工具调用之后追加的消息，请一并处理]\n' + extra;
        log('[tool_result] ' + sess.id + ' merged ' + trailingMsgs.length + ' trailing user msg(s)');
      }
      const p = sess.pendingCall;
      sess.pendingCall = null;
      clearPendingTimer(p);
      if (callId) callIndex.delete(callId);
      log('[tool_result] ' + sess.id + ' ' + (p ? p.name : '?') + ' len=' + content.length);
      if (p) {
        try {
          p.rpcRes.writeHead(200, { 'Content-Type': 'application/json' });
          p.rpcRes.end(JSON.stringify({ jsonrpc: '2.0', id: p.rpcId, result: { content: [{ type: 'text', text: content.slice(0, 100000) }] } }));
        } catch (e) {}
      }
      if (stream) sseStart(res, ctx);
      const ok = await acquire(sess, 'tool-result');
      if (!ok) return fail(res, ctx, 429, 'bridge busy: too many queued requests');
      sess.sigs = sigs; sess.lastUsed = Date.now();
      sess.live = { res, ctx };
      res.on('close', () => { if (!res.writableEnded) abortTurn(sess, 'client-abort'); });
      if (DAEMON_MODE && sess.daemonDrain) await sess.daemonDrain;
      const r = await beginTurn(sess);
      if (sess.live && sess.live.ctx === ctx) sess.live = null;
      if (r.aborted) { sseStop(ctx); return; }
      if (r.timeout) return fail(res, ctx, 504, r.text);
      if (r.error) return fail(res, ctx, 502, 'qoder upstream error' + (r.error.code ? ' ' + r.error.code : '') + ': ' + r.error.message);
      return finish(res, ctx, r);
    }
  }

  // ---- 普通对话 ----
  const allText = msgs.map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '')).join('\n');
  const cwdMatch = allText.match(/Current working directory:\s*"([^"]+)"/);
  const cwd = (cwdMatch && cwdMatch[1]) || DIR;
  const sys = msgs.filter(m => m && m.role === 'system').map(m => textOf(m.content)).join('\n').trim();
  const toolNames = dshTools.map(t => t.name).join(',');
  const maxTokens = Number(body.max_tokens) > 0 ? Number(body.max_tokens) : 128000;

  // 从尾部往前找「真正的用户消息」：跳过 Time sampled / 记忆注入 / system-reminder 这类
  // 注入型 user 消息。它们被当成当前请求送进去，模型就会回上一轮的内容（输入输出错位）。
  let lastUserIdx = -1, realUserIdx = -1;
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (!msgs[i] || msgs[i].role !== 'user') continue;
    if (lastUserIdx < 0) lastUserIdx = i;
    if (!isAnnotation(textOf(msgs[i].content))) { realUserIdx = i; break; }
  }
  const curIdx = realUserIdx >= 0 ? realUserIdx : lastUserIdx;
  const userText = curIdx >= 0 ? textOnly(msgs[curIdx].content) : '';
  const rawImgs = curIdx >= 0 ? imagePartsOf(msgs[curIdx].content) : [];
  // 尾巴上的注入型消息不能丢：作为附注跟在问题后面（它们含时区/时间、可能相关的记忆）
  const notes = curIdx >= 0
    ? msgs.slice(curIdx + 1).filter(m => m && m.role === 'user').map(m => textOnly(m.content)).filter(t => t && t.trim()).join('\n\n')
    : '';
  const userBlock = userText + (notes ? '\n\n[附注（元信息，不是新的请求）]\n' + notes : '');
  if (notes) log('[align] ' + 'attached ' + (msgs.slice(curIdx + 1).filter(m => m && m.role === 'user').length) + ' annotation msg(s) to user request');
  const prior = curIdx > 0 ? msgs.slice(0, curIdx) : [];

  // 会话键：工作区 + 模型 + 工具集 + 首条 user 消息。
  // 首条 user 消息能区分主会话和各个子代理（子代理有自己的任务描述），
  // 又不含时间戳之类的易变因素，不会每轮换一个 worker（换一次冷启动 14s）。
  const firstUser = (() => { for (const m of msgs) if (m && m.role === 'user') return sigOf(m); return ''; })();
  // baseKey 去掉易变的「首条 user 指纹」，专门给 rebind 用：压缩改写头部后仍能认出同一个会话。
  const baseKey = [cwd, qoderModel, toolNames, String(maxTokens)].join('\u0001');
  const key = baseKey + '\u0001' + firstUser;

  if (stream) sseStart(res, ctx);

  let sess = sessions.get(key);
  if (!sess) sess = tryRebind(key, sigs, baseKey);
  if (!sess) { evictIfNeeded(); sess = createSession(key, { cwd, qoderModel, maxTokens, baseKey, contextWindow: contextWindowFor(qoderModel) }); }
  const ok = await acquire(sess, 'chat');
  if (!ok) return fail(res, ctx, 429, 'bridge busy: ' + QUEUE_MAX + ' requests already queued for this conversation');
  sess.lastUsed = Date.now();
  switchEffort(sess, effort);

  res.on('close', () => {
    if (res.writableEnded) return;
    log('[abort] ' + sess.id + ' client closed');
    if (sess.turn) abortTurn(sess, 'client-abort');
    else release(sess);
  });

  const imgs = rawImgs.length ? await materializeImages(rawImgs) : [];
  if (rawImgs.length) log('[img] ' + sess.id + ' in=' + rawImgs.length + ' usable=' + imgs.length + ' ctx=' + contextWindowFor(qoderModel) + ' maxOut=' + maxTokens);

  try {
    let r = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      if (DAEMON_MODE && sess.daemonDrain) await sess.daemonDrain;
      await ensureWorker(sess);
      const aligned = sess.sigs.length > 0 && isPrefix(sess.sigs, sigs);
      alignStats.lastAt = Date.now();
      if (!aligned && sess.sigs.length > 0) alignStats.mismatch += 1;

      let sysBlock = '';
      const sysHash = hash(sys);
      if (sys && sysHash !== sess.sysHash) {
        sess.sysHash = sysHash;
        sysBlock = '[SYSTEM CONTEXT]\n' + sys.slice(0, SYS_CAP) + '\n[/SYSTEM CONTEXT]\n\n';
        log('[sys] ' + sess.id + ' injected ' + sys.length + ' chars');
      }

      const replay = !aligned;
      let base = userBlock;
      let replayImgs = [];
      if (replay) {
        // 重放上限跟会话窗口走：1M 窗口的模型没必要在 200k 字符处截断历史。
        const replayCap = Math.min(REPLAY_CAP, Math.max(120000, Math.round((sess.contextWindow || 200000) * 1.2)));
        const imgCtx = { n: 0, imgs: [] };
        const tr = transcriptOf(prior, sess.replayDone ? SYNC_CAP : replayCap, sess.replayDone ? 6000 : REPLAY_MSG_CAP, imgCtx);
        const rep = await replayImages(imgCtx.imgs);
        replayImgs = rep.imgs;
        if (tr) {
          base = rep.label + HISTORY_HEAD + tr + HISTORY_TAIL + userBlock;
          if (attempt === 1) alignStats.replay += 1;
          alignStats.lastKind = 'replay';
          log('[align] ' + sess.id + ' replay ' + prior.length + ' msgs ' + tr.length + ' chars (attempt ' + attempt + ', full=' + !sess.replayDone + ')');
        } else {
          if (attempt === 1) alignStats.plain += 1;
          alignStats.lastKind = 'plain';
          log('[align] ' + sess.id + ' no prior msgs, plain prompt (attempt ' + attempt + ')');
        }
      } else {
        if (attempt === 1) alignStats.fast += 1;
        alignStats.lastKind = 'fast';
        log('[align] ' + sess.id + ' fast dsh=' + sigs.length + ' seen=' + sess.sigs.length);
      }

      const prompt = sysBlock + base;
      if (!prompt.trim()) { release(sess); return finish(res, ctx, { text: '' }); }

      if (sess.pendingCall) {
        sess.drifted = true;   // CLI 那边这轮已经作废，它的后续输出一律丢弃
        log('[warn] ' + sess.id + ' new prompt while tool call pending -> flushed as superseded, 否则 CLI 会白等到看门狗');
        dropPending(sess, 'superseded by newer user message', 'ERROR: tool call superseded by a newer user message');
      }
      sess.live = { res, ctx };
      const turn = beginTurn(sess);
      sendPrompt(sess, prompt, replayImgs.length ? imgs.concat(replayImgs) : imgs);
      sess.sigs = sigs;
      if (replay) sess.replayDone = true;
      r = await turn;
      if (sess.live && sess.live.ctx === ctx) sess.live = null;
      if (r.aborted) { sseStop(ctx); return; }
      if (r.timeout) return fail(res, ctx, 504, r.text);
      if (r.error) {
        const code = r.error.code || '';
        if (code === '400' && sess.effort) {
          // 这个档位被上游拒了（MiniMax-M4 不收 none）：记住，去掉档位重跑一次。
          const bad = sess.effort;
          blockEffort(sess.qoderModel, bad);
          sess.effort = null;
          log('[retry] ' + sess.id + ' effort "' + bad + '" rejected (400) -> retry without --reasoning-effort');
          killWorkerKeepHistory(sess, 'effort fallback 400');
          await new Promise(z => setTimeout(z, 300));
          continue;
        }
        return fail(res, ctx, 502, 'qoder upstream error' + (code ? ' ' + code : '') + ': ' + r.error.message);
      }
      if (!/^ERROR: qoder/.test(String(r.text || ''))) break;
      log('[retry] ' + sess.id + ' attempt ' + attempt + '/3 failed: ' + String(r.text).slice(0, 100));
      killWorker(sess, 'retry');
      await new Promise(z => setTimeout(z, 600 * attempt));
    }
    return finish(res, ctx, r || { text: '' });
  } catch (e) {
    log('[err] ' + sess.id + ' ' + e.message);
    return fail(res, ctx, 500, String(e.message));
  }
}

const server = http.createServer(async (req, res) => {
  const url = req.url.split('?')[0];

  if (req.method === 'GET' && (url === '/healthz' || url === '/')) {
    return sendJson(res, 200, {
      ok: true,
      transport: TRANSPORT,
      daemon: DAEMON_MODE ? { alive: !!(daemon.proc && daemon.proc.exitCode === null), pid: daemon.proc ? daemon.proc.pid : null, sessions: daemon.sessions.size, pending: daemon.pending.size } : undefined,
      sessions: [...sessions.values()].map(s => ({ id: s.id, model: s.qoderModel, busy: !!s.busy, queue: s.queue.length, worker: DAEMON_MODE ? !!s.daemonSid : !!(s.worker && !s.worker.killed), seen: s.sigs.length, turns: s.turns, idleSec: Math.round((Date.now() - s.lastUsed) / 1000) })),
      pending: [...sessions.values()].filter(s => s.pendingCall).length,
      tools: dshTools.length,
      models: Object.keys(MODEL_MAP).length,
      align: alignStats,
      caps: { maxSessions: MAX_SESSIONS, queueMax: QUEUE_MAX, watchdogSec: Math.round(WATCHDOG_MS / 1000), heartbeatSec: Math.round(HEARTBEAT_MS / 1000) }
    });
  }
  if (req.method === 'GET' && (url === '/v1/usage' || url === '/v1/credits' || url === '/usage')) {
    const snap = creditSnapshot();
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
    const wid = String(body.workerId || '');
    const sess = wid ? byId.get(wid) : null;
    if (!sess) {
      log('[tool_call] orphan worker=' + (wid || 'none') + ' ' + name);
      return sendJson(res, 200, { jsonrpc: '2.0', id: body.rpcId, result: { content: [{ type: 'text', text: 'ERROR: bridge does not know worker "' + wid + '" (stale session?)' }], isError: true } });
    }
    if (sess.pendingCall) {
      const age = Date.now() - (sess.pendingCall.startedAt || Date.now());
      if (age >= TOOL_GRACE_MS) {
        // 宿主侧早就把上一个工具放弃了（工具卡死 / 宿主超时 / 客户端取消），桥还在傻等。
        // 以前这里一律拒绝 → 新调用永远进不来，会话假死到 CLI 自己 30 分钟 idle timeout。
        log('[tool_call] ' + sess.id + ' stale pending age=' + Math.round(age / 1000) + 's -> dropped + worker resync');
        dropPending(sess, 'stale', 'ERROR: tool call expired inside bridge; worker restarted');
        sess.drifted = true;
        killWorker(sess, 'stale pending');
        return sendJson(res, 200, { jsonrpc: '2.0', id: body.rpcId, result: { content: [{ type: 'text', text: 'ERROR: previous tool call expired; the worker was restarted, please retry the tool call' }], isError: true } });
      }
      // 短时间内的第二个调用 = 模型并行发工具调用，只回错误让它重试，不动 worker
      log('[tool_call] ' + sess.id + ' busy, rejecting ' + name + ' (pending ' + Math.round(age / 1000) + 's)');
      return sendJson(res, 200, { jsonrpc: '2.0', id: body.rpcId, result: { content: [{ type: 'text', text: 'ERROR: bridge busy, one tool call at a time (previous call still in flight); call again after its result' }], isError: true } });
    }
    if (!sess.turn) {
      // CLI 已经在跑一轮我们放弃了的对话（superseded / 客户端断开）：它的历史与 DSH 不同步，
      // 继续用下去只会错位，直接换 worker，下次请求重放真实历史。
      log('[tool_call] ' + sess.id + ' no active turn, rejecting ' + name + ' + killing drifted worker');
      killWorker(sess, 'drifted tool call');
      return sendJson(res, 200, { jsonrpc: '2.0', id: body.rpcId, result: { content: [{ type: 'text', text: 'ERROR: bridge has no active turn for this worker' }], isError: true } });
    }
    const callId = 'call_' + sess.id + '_' + (++reqSeq) + '_' + Math.random().toString(36).slice(2, 6);
    log('[tool_call] ' + sess.id + ' ' + name + ' ' + JSON.stringify(body.arguments || {}).slice(0, 200));
    const pend = { rpcRes: res, rpcId: body.rpcId, callId, name, arguments: body.arguments || {}, startedAt: Date.now(), timer: null };
    sess.pendingCall = pend;
    callIndex.set(callId, sess);
    // CLI 取消（MCP notifications/cancelled）或直接断开这条请求时，res 会 close：
    // 必须顺手清掉 pending，否则这个会话之后所有 tool_call 都会被 busy 拒掉。
    res.on('close', () => {
      if (sess.pendingCall !== pend) return;
      sess.drifted = true;
      dropPending(sess, 'mcp client closed the call', 'ERROR: tool call cancelled by client');
    });
    // 兜底 TTL：CLI 的 MCP 客户端 30 分钟才自己放弃，桥要在那之前把状态清干净
    pend.timer = setTimeout(() => {
      if (sess.pendingCall !== pend) return;
      sess.drifted = true;
      dropPending(sess, 'ttl ' + Math.round(TOOL_TTL_MS / 1000) + 's', 'ERROR: tool call timed out inside bridge');
    }, TOOL_TTL_MS);
    if (pend.timer.unref) pend.timer.unref();
    settleTurn(sess, { toolCalls: [{ id: callId, type: 'function', function: { name, arguments: JSON.stringify(body.arguments || {}) } }] }, 'tool-call ' + name);
    return;
  }

  if (req.method === 'POST' && (url === '/v1/embeddings' || url === '/embeddings')) {
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: { message: 'invalid json body' } }); }
    return handleEmbeddings(req, res, body);
  }
  if (req.method === 'POST' && url === '/v1/chat/completions') {
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: { message: 'invalid json body' } }); }
    return handleChat(req, res, body);
  }
  sendJson(res, 404, { error: { message: 'not found' } });
});

// 空闲会话回收：不占着 324MB 不放（用户明确在意内存/进程被占满）
const sweeper = setInterval(() => {
  const nowMs = Date.now();
  for (const sess of [...sessions.values()]) {
    if (sess.busy || sess.queue.length || sess.turn || sess.pendingCall) continue;
    if (nowMs - sess.lastUsed > SESSION_IDLE_MS) destroySession(sess, 'idle ' + Math.round((nowMs - sess.lastUsed) / 1000) + 's');
  }
}, 60 * 1000);
if (sweeper.unref) sweeper.unref();

function shutdownBridge() {
  for (const s of [...sessions.values()]) destroySession(s, 'shutdown');
  try { if (daemon.proc) daemon.proc.kill(); } catch (e) {}
}
process.on('SIGINT', () => { shutdownBridge(); process.exit(0); });
process.on('SIGTERM', () => { shutdownBridge(); process.exit(0); });

// 以前这类异常会直接把进程弄死，而 stderr 又被静默启动吞掉 → 桥「无声消失」，只能靠端口连不上发现。
// 现在：异常一律同步落到 logs\crash.log（带完整栈），exit 再补一行死因，配 [alive] 心跳就能把
// 「崩了 / 被 kill / 被重启」三种情况分开——2026-12-08 那次查了两小时就是因为这三样全都没有。
function crashLog(s) {
  try { fs.appendFileSync(path.join(LOGDIR, 'crash.log'), new Date().toISOString() + ' pid=' + process.pid + ' ' + s + '\n'); } catch (e) {}
}
process.on('uncaughtException', e => {
  const s = '[fatal] uncaughtException: ' + ((e && e.stack) || String(e));
  try { log(s); } catch (err) {}
  crashLog(s);
  // 异常之后进程状态不可信：直接退，交给 watchdog 拉起，别留「端口在、逻辑坏」的僵尸。
  process.exit(1);
});
// 未处理的 Promise 拒绝多半是单次逻辑失误，记下来继续跑：为一次回调失败把在途请求全带走不划算。
process.on('unhandledRejection', e => {
  const s = '[fatal] unhandledRejection: ' + ((e && e.stack) || String(e));
  try { log(s); } catch (err) {}
  crashLog(s);
});
process.on('exit', code => {
  try { if (daemon.proc) daemon.proc.kill(); } catch (e) {}
  try { log('[exit] pid=' + process.pid + ' code=' + code + ' uptime=' + Math.round(process.uptime()) + 's'); } catch (e) {}
});

// 端口被占（另一个实例还在跑）以前会走 uncaughtException，日志里只剩一堆断线；
// 这里明确记一行并以 2 退出，watchdog 看到端口连不通会按自己的节奏处理，不会误判健康。
server.on('error', e => {
  const code = (e && e.code) || '';
  const s = '[fatal] server error ' + code + ' ' + ((e && e.message) || '');
  try { log(s); } catch (err) {}
  crashLog(s + ' ' + ((e && e.stack) || ''));
  process.exit(code === 'EADDRINUSE' ? 2 : 1);
});

// 每 10 分钟一行「还活着」，带上 pid/端口/pending/RSS。没有它就没法区分「桥死了」和「桥活着但不干活」。
const aliveTimer = setInterval(() => {
  const live = [...sessions.values()];
  log('[alive] pid=' + process.pid + ' port=' + PORT + ' up=' + Math.round(process.uptime() / 60) + 'm sessions=' + live.length
    + ' pending=' + live.filter(s => s.pendingCall).length + ' rss=' + Math.round(process.memoryUsage().rss / 1048576) + 'MB');
}, Number(process.env.QODER_ALIVE_MS || 10 * 60 * 1000));
if (aliveTimer.unref) aliveTimer.unref();

// ---------- 自检（CI 用，不需要 Qoder CLI / 端口） ----------
// 纯函数做一遍断言，任何一条不过就 exit 1。GitHub Actions 只跑这个 + node --check：
// 真正打上游的测试需要本机登录态的 Qoder CLI，放 CI 里既不安全也不稳定。
if (process.argv.includes('--selftest')) {
  const fails = [];
  const ok = (name, cond) => { if (!cond) fails.push(name); else console.log('ok  ' + name); };
  ok('estimateTokens cjk', estimateTokens('你好') === 2);
  ok('estimateTokens ascii', estimateTokens('hello') === 1);
  const v1 = embedText('记忆系统 embedding test'), v2 = embedText('记忆系统 embedding test');
  ok('embed dim', v1.length === EMBED_DIM);
  ok('embed deterministic', JSON.stringify(v1) === JSON.stringify(v2));
  ok('embed normalized', Math.abs(Math.sqrt(v1.reduce((a, x) => a + x * x, 0)) - 1) < 1e-4);
  ok('sigOf stable', sigOf({ role: 'user', content: 'abc' }) === sigOf({ role: 'user', content: 'abc' }));
  ok('sigOf differs on role', sigOf({ role: 'user', content: 'abc' }) !== sigOf({ role: 'assistant', content: 'abc' }));
  const imgCtx = { n: 0, imgs: [] };
  const txt = historyText([{ type: 'text', text: 'hi' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }], imgCtx);
  ok('historyText numbers images', txt.includes('[图1]') && imgCtx.n === 1);
  ok('transcriptOf caps', transcriptOf([{ role: 'user', content: 'x'.repeat(1000) }], 100).length < 200);
  if (fails.length) { console.error('FAIL ' + fails.join(', ')); process.exit(1); }
  console.log('selftest OK');
  process.exit(0);
}

server.listen(PORT, '127.0.0.1', () => log('bridge listening on http://127.0.0.1:' + PORT + ' pid=' + process.pid + ' models=' + Object.keys(MODEL_MAP).length + ' maxSessions=' + MAX_SESSIONS + ' transport=' + TRANSPORT));
