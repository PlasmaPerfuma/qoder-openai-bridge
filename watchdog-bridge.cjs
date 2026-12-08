// Qoder 桥外部守护：桥自己假死（进程在、端口在、但不回话）时，只有外部能救。
// 逻辑：每 60s 打 /healthz（8s 超时）→ 连续 2 次失败 → 找端口占用者 → taskkill → 用 vbs 静默重启。
// 环境变量：QODER_BRIDGE_PORT / QODER_WATCHDOG_INTERVAL_MS / QODER_WATCHDOG_TIMEOUT_MS /
//           QODER_WATCHDOG_DRYRUN=1（只记日志不动手）/ QODER_WATCHDOG_RESTART=<要执行的命令>
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const DIR = __dirname;
const PORT = Number(process.env.QODER_BRIDGE_PORT || 8788);
const INTERVAL = Number(process.env.QODER_WATCHDOG_INTERVAL_MS || 60000);
const TIMEOUT = Number(process.env.QODER_WATCHDOG_TIMEOUT_MS || 8000);
const DRYRUN = process.env.QODER_WATCHDOG_DRYRUN === '1';
const RESTART = process.env.QODER_WATCHDOG_RESTART || path.join(DIR, 'start-bridge-silent.vbs');
const LOGDIR = path.join(DIR, 'logs');
const LOGF = path.join(LOGDIR, 'watchdog.log');
const PIDF = path.join(DIR, 'data', 'watchdog.pid');

fs.mkdirSync(LOGDIR, { recursive: true });
fs.mkdirSync(path.dirname(PIDF), { recursive: true });

function log(msg) {
  const line = new Date().toISOString() + ' ' + msg;
  try {
    if (fs.existsSync(LOGF) && fs.statSync(LOGF).size > 2 * 1024 * 1024) {
      try { fs.unlinkSync(LOGF + '.prev'); } catch (e) {}
      fs.renameSync(LOGF, LOGF + '.prev');
    }
  } catch (e) {}
  try { fs.appendFileSync(LOGF, line + '\n'); } catch (e) {}
  console.log(line);
}

// 单实例：pid 文件里的进程还活着就直接退出（避免两个守护同时重启）
try {
  if (fs.existsSync(PIDF)) {
    const old = Number(fs.readFileSync(PIDF, 'utf8').trim());
    if (old && old !== process.pid) {
      try { process.kill(old, 0); log('[watchdog] already running pid=' + old + ' -> exit'); process.exit(0); } catch (e) {}
    }
  }
} catch (e) {}
try { fs.writeFileSync(PIDF, String(process.pid), 'utf8'); } catch (e) {}

function ping() {
  return new Promise(resolve => {
    const req = http.get({ host: '127.0.0.1', port: PORT, path: '/healthz', timeout: TIMEOUT }, res => {
      let b = '';
      res.on('data', c => b += c);
      res.on('end', () => {
        let ok = false, sessions = -1;
        try { const j = JSON.parse(b); ok = j && j.ok === true; sessions = Array.isArray(j.sessions) ? j.sessions.length : -1; } catch (e) {}
        resolve({ ok: res.statusCode === 200 && ok, status: res.statusCode, sessions });
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout ' + TIMEOUT + 'ms')));
    req.on('error', e => resolve({ ok: false, error: e.message }));
  });
}

// 找监听该端口的 PID。用「Node 自己开文件 + 把 fd 当子进程 stdout」而不是 cmd 的 > 重定向：
// 某些受限环境（沙箱/低权限计划任务）里 cmd 重定向会直接失败，fd 继承则稳。
function pidOnPort(port) {
  const tmp = path.join(LOGDIR, '.netstat.tmp');
  return new Promise(resolve => {
    let fd = -1;
    try { fd = fs.openSync(tmp, 'w'); } catch (e) { return resolve(0); }
    const p = spawn('netstat', ['-ano', '-p', 'tcp'], { windowsHide: true, stdio: ['ignore', fd, 'ignore'] });
    const done = () => {
      try { fs.closeSync(fd); } catch (e) {}
      let pid = 0;
      try {
        const txt = fs.readFileSync(tmp, 'utf8');
        for (const line of txt.split(/\r?\n/)) {
          if (!/LISTENING/i.test(line)) continue;
          if (!new RegExp('[:.]' + port + '\\s').test(line)) continue;
          const cols = line.trim().split(/\s+/);
          const cand = Number(cols[cols.length - 1]);
          if (cand > 0) { pid = cand; break; }
        }
      } catch (e) {}
      try { fs.unlinkSync(tmp); } catch (e) {}
      resolve(pid);
    };
    p.on('exit', done);
    p.on('error', done);
  });
}

function run(cmd, args) {
  return new Promise(resolve => {
    const p = spawn(cmd, args, { windowsHide: true, stdio: 'ignore', detached: false });
    p.on('exit', code => resolve(code));
    p.on('error', e => resolve('err:' + e.message));
  });
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// 端口是否有人 listen（能建立 TCP 连接就算）。用来区分「桥死了」和「桥活着但找不出 PID」：
// 后者绝不能盲目再拉一个进程，否则新进程抢不到端口，只会每 20 秒空转一次。
function portOpen() {
  return new Promise(resolve => {
    const s = require('net').connect({ host: '127.0.0.1', port: PORT });
    const done = v => { try { s.destroy(); } catch (e) {} resolve(v); };
    s.setTimeout(1500, () => done(false));
    s.on('connect', () => done(true));
    s.on('error', () => done(false));
  });
}

async function restart(reason) {
  const pid = await pidOnPort(PORT);
  if (DRYRUN) { log('[watchdog] DRYRUN would restart (' + reason + ') portPid=' + pid); return; }
  if (!pid && await portOpen()) {
    log('[watchdog] :' + PORT + ' is bound but owner PID unknown -> skip restart (avoid double-bind)');
    return;
  }
  if (pid && pid !== process.pid) {
    log('[watchdog] killing wedged pid=' + pid + ' on :' + PORT);
    await run('taskkill', ['/F', '/PID', String(pid)]);
    await sleep(1500);
  }
  const isVbs = /\.vbs$/i.test(RESTART);
  log('[watchdog] restart via ' + RESTART);
  if (isVbs) await run('wscript.exe', [RESTART]);
  else await run('cmd', ['/c', RESTART]);
  await sleep(12000);
  const after = await ping();
  log('[watchdog] after restart: ok=' + after.ok + (after.error ? ' err=' + after.error : '') + (after.status ? ' status=' + after.status : ''));
}

// 开机自启时守护比桥先起来是常态（Run 里两条同时执行 + 桥冷启动几秒），
// 这段宽限期内只观察不计数，避免一开机就把正在启动的桥 taskkill 掉再拉一遍。
const WARMUP_MS = Number(process.env.QODER_WATCHDOG_WARMUP_MS || 180000);
// 两次重启之间至少隔这么久；否则「拉起→还没 listen→又判失败」会滚成重启风暴。
const RESTART_COOLDOWN_MS = Number(process.env.QODER_WATCHDOG_COOLDOWN_MS || 60000);

(async () => {
  log('[watchdog] start pid=' + process.pid + ' port=' + PORT + ' interval=' + INTERVAL + 'ms dryrun=' + DRYRUN
    + ' warmup=' + Math.round(WARMUP_MS / 1000) + 's');
  let fails = 0;
  let lastRestart = 0;
  const startedAt = Date.now();
  for (;;) {
    const r = await ping();
    const warming = Date.now() - startedAt < WARMUP_MS;
    if (r.ok) {
      if (fails >= 2) log('[watchdog] recovered (ok) after ' + fails + ' fails');
      if (fails && warming) log('[watchdog] bridge is up (warmup done) after ' + fails + ' miss(es)');
      fails = 0;
    } else if (warming) {
      log('[watchdog] waiting for bridge (warmup, not counted)' + (r.error ? ' ' + r.error : ''));
    } else {
      fails += 1;
      log('[watchdog] healthz FAIL #' + fails + (r.error ? ' ' + r.error : '') + (r.status ? ' status=' + r.status : ''));
      if (fails >= 2) {
        const since = Date.now() - lastRestart;
        if (since < RESTART_COOLDOWN_MS) {
          log('[watchdog] last restart ' + Math.round(since / 1000) + 's ago -> cooldown, skip (still failing)');
        } else {
          await restart(fails + ' consecutive healthz failures');
          lastRestart = Date.now();
        }
        fails = 0;
      }
    }
    await sleep(INTERVAL);
  }
})();
