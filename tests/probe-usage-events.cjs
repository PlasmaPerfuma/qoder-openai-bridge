
// 探针：把 CLI 一次真实请求的所有事件打出来，重点看 usage 字段形状。
// 用法: node probe-usage-events.cjs [model]
const { spawn } = require('child_process');
const LOCAL = process.env.LOCALAPPDATA || '';
const CLI = LOCAL + '\\Programs\\Qoder CN\\Qoder CN.exe';
const MJS = LOCAL + '\\Programs\\Qoder CN\\resources\\app.asar.unpacked\\node_modules\\@qoder-ai\\qoder-cn-agent-sdk\\dist\\_worker\\qoder-worker-runtime.obf.mjs';
const model = process.argv[2] || 'Auto';
const w = spawn(CLI, [MJS, '-p', '--output-format', 'stream-json', '--input-format', 'stream-json',
  '--include-partial-messages', '-m', model, '--max-output-tokens', '2000',
  '--permission-mode', 'bypass_permissions', '--tools', ''], {
  env: Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' }), stdio: ['pipe', 'pipe', 'pipe'] });
let buf = '';
let done = false;
const t0 = Date.now();
function out(...a) { console.log(((Date.now()-t0)/1000).toFixed(1) + 's', ...a); }
w.stderr.on('data', d => out('[stderr]', d.toString().trim().slice(0, 500)));
w.stdout.on('data', d => {
  buf += d.toString();
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line) continue;
    let o; try { o = JSON.parse(line); } catch (e) { out('[raw]', line.slice(0, 200)); continue; }
    const keys = Object.keys(o).join(',');
    if (o.type === 'stream_event') {
      const ev = o.event || {};
      if (ev.type === 'message_start' || ev.type === 'message_delta' || ev.type === 'message_stop') out('stream_event', ev.type, JSON.stringify(ev.message ? {usage: ev.message.usage} : (ev.usage ? {usage: ev.usage} : ev)).slice(0, 600));
      continue;
    }
    if (o.type === 'assistant') { out('assistant keys=', keys, 'msgkeys=', Object.keys(o.message||{}).join(','), 'usage=', JSON.stringify((o.message||{}).usage)); continue; }
    if (o.type === 'result') {
      const clone = Object.assign({}, o); if (typeof clone.result === 'string') clone.result = clone.result.slice(0, 80);
      out('RESULT\n' + JSON.stringify(clone, null, 2));
      done = true; continue;
    }
    out(o.type, keys);
  }
});
w.on('exit', c => { out('[exit]', c); process.exit(0); });
setTimeout(() => { out('[timeout] killing'); w.kill(); }, 90000);
w.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '回答两个字：好的' }] } }) + '\n');
