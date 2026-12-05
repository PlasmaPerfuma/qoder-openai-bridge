// 每日一次的对齐体检：把 /healthz 的对齐计数和额度各写一行到 data/align-watch.log。
// 用法：node watch-align.mjs   （由计划任务 QoderBridgeAlignWatch 每天调用）
import fs from 'node:fs';
import path from 'node:path';
const DIR = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const LOG = path.join(DIR, 'data', 'align-watch.log');
const PORT = process.env.QODER_BRIDGE_PORT || 8788;
function stamp() { const d = new Date(); const p = n => String(n).padStart(2, '0'); return d.getFullYear() + '-' + p(d.getMonth()+1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()); }
async function get(p) { const r = await fetch('http://127.0.0.1:' + PORT + p, { signal: AbortSignal.timeout(20000) }); return r.json(); }
let line = stamp();
try {
  const h = await get('/healthz');
  const a = h.align || {};
  line += ' | worker=' + (h.worker ? 'on' : 'off') + ' tools=' + h.tools + ' fast=' + (a.fast||0) + ' replay=' + (a.replay||0) + ' mismatch=' + (a.mismatch||0) + ' last=' + (a.lastKind||'-');
} catch (e) { line += ' | healthz FAIL ' + e.message; }
try {
  const u = await get('/v1/usage');
  const m = u.month || {};
  line += ' | official=' + (u.official ? u.official.used + '/' + u.official.total + ' ' + u.official.percent + '%' : '-') + ' local=' + (u.localMonth ? u.localMonth.credits : '-') + ' month=' + (m.percent == null ? '-' : m.percent + '%');
} catch (e) { line += ' | usage FAIL ' + e.message; }
fs.mkdirSync(path.dirname(LOG), { recursive: true });
fs.appendFileSync(LOG, line + '\n', 'utf8');
console.log(line);