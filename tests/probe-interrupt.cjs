#!/usr/bin/env node
// 探针：验证 worker 的 control_request/interrupt 是否真的能取消当前轮。
// 用法: node tests/probe-interrupt.cjs [afterMs] [mode]
//   mode=session  -> control_request 里带 session_id（init 给的）
//   mode=plain    -> 只带 request_id/request
const { spawn } = require('node:child_process');
const path = require('node:path');
const CLI = process.env.QODER_CLI || 'C:\\Users\\admin\\AppData\\Local\\Programs\\Qoder CN\\Qoder CN.exe';
const MJS = process.env.QODER_WORKER_MJS || 'C:\\Users\\admin\\AppData\\Local\\Programs\\Qoder CN\\resources\\app.asar.unpacked\\node_modules\\@qoder-ai\\qoder-cn-agent-sdk\\dist\\_worker\\qoder-worker-runtime.obf.mjs';
const afterMs = Number(process.argv[2] || 6000);
const mode = process.argv[3] || 'session';
const t0 = Date.now();
const log = (...a) => console.log(((Date.now() - t0) / 1000).toFixed(2) + 's', ...a);
const w = spawn(CLI, [MJS, '-p', '--output-format', 'stream-json', '--input-format', 'stream-json', '--include-partial-messages',
  '-m', 'auto', '--system-prompt', 'You are a helpful assistant.', '--max-output-tokens', '64000',
  '--context-window', '200000', '--permission-mode', 'bypass_permissions'], {
  env: Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' }), stdio: ['pipe', 'pipe', 'pipe'] });
let sid = '';
let sent = false;
const send = o => w.stdin.write(JSON.stringify(o) + '\n');
w.on('exit', (c, sig) => log('WORKER EXIT code=' + c + ' sig=' + sig));
w.stdout.on('data', d => {
  for (const line of d.toString().split('\n')) {
    if (!line.trim()) continue;
    let o; try { o = JSON.parse(line); } catch { log('RAW', line.slice(0, 200)); continue; }
    if (o.type === 'system' && o.subtype === 'init') { sid = o.session_id || ''; log('INIT', sid.slice(0, 8)); }
    if (o.type === 'stream_event' && o.event) { const ev = o.event; if (ev.type !== 'content_block_delta') log('STREAM', ev.type); continue; }
    if (o.type === 'assistant') { log('ASSISTANT', JSON.stringify(o.message && o.message.content).slice(0, 150)); continue; }
    log('EVENT', o.type, o.subtype || '', JSON.stringify(o.response || o.error || '').slice(0, 200));
    if (o.type === 'result') { log('DONE after interrupt?'); setTimeout(() => { w.kill(); process.exit(0); }, 500); }
    if (o.type === 'control_response') log('ACK RESPONSE', JSON.stringify(o.response).slice(0, 300));
  }
});
w.stderr.on('data', d => log('ERR', d.toString().trim().slice(0, 200)));
send({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '请从1数到500，每行一个数字，不要省略。' }] } });
log('SENT prompt, will interrupt in', afterMs, 'ms mode=' + mode);
setTimeout(() => {
  if (mode === 'variants') {
    const vs = [
      { type: 'control_request', request_id: 'v1', session_id: sid, request: { subtype: 'interrupt', session_id: sid } },
      { type: 'control_request', request_id: 'v2', session_id: sid, request: { type: 'interrupt' } },
      { type: 'control_request', request_id: 'v3', request: { subtype: 'interrupt', cancel_queued: true } },
    ];
    let k = 0;
    const tick = () => { if (k >= vs.length) return; const v = vs[k++]; log('SEND variant', JSON.stringify(v)); send(v); setTimeout(tick, 2500); };
    tick();
    return;
  }
  if (mode === 'sigint') { log('SEND SIGINT'); try { w.kill('SIGINT'); } catch (e) { log('SIGINT fail', e.message); } sent = true; return; }
  const req = { type: 'control_request', request_id: 'probe-1', request: { subtype: 'interrupt' } };
  if (mode === 'session' && sid) req.session_id = sid;
  send(req);
  sent = true;
  log('SENT interrupt', JSON.stringify(req));
}, afterMs);
setTimeout(() => { log('TIMEOUT 30s, killing'); w.kill(); process.exit(2); }, 30000);
