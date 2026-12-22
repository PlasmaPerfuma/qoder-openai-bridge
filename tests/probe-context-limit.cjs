#!/usr/bin/env node
// 实测 Qoder 模型在指定 --context-window 下能否吃下超长输入（默认 ~200k+ tokens 随机串）。
// 用法: node tests/probe-context-limit.cjs [modelKey] [contextWindow] [fillerWords] [maxOut]
const { spawn } = require('node:child_process');
const path = require('node:path');
const crypto = require('node:crypto');
const CLI = process.env.QODER_CLI || path.join(process.env.LOCALAPPDATA, 'Programs', 'Qoder CN', 'Qoder CN.exe');
const MJS = process.env.QODER_WORKER_MJS || path.join(process.env.LOCALAPPDATA, 'Programs', 'Qoder CN', 'resources', 'app.asar.unpacked', 'node_modules', '@qoder-ai', 'qoder-cn-agent-sdk', 'dist', '_worker', 'qoder-worker-runtime.obf.mjs');
const modelKey = process.argv[2] || 'qfmodel';
const ctxWin = Number(process.argv[3] || 1000000);
const fillerWords = Number(process.argv[4] || 120000);
const maxOut = Number(process.argv[5] || 256);
const effort = process.argv[6] || '';
const t0 = Date.now();
const log = (...a) => console.log(((Date.now() - t0) / 1000).toFixed(1) + 's', ...a);
// 随机 6 位十六进制词，避免重复模式被 BPE 压成一个 token；每词通常 2~3 token。
const parts = [];
for (let i = 0; i < fillerWords; i += 2000) {
  const arr = [];
  for (let j = 0; j < 2000 && i + j < fillerWords; j++) arr.push(crypto.randomBytes(3).toString('hex'));
  parts.push(arr.join(' '));
}
const filler = parts.join(' ');
const prompt = '下面是一大段随机十六进制数据，只是占位上下文。不要逐条阅读或复述它。\n\n' + filler + '\n\n忽略上面的数据，只回答两个字母：OK';
log('fillerWords=' + fillerWords, 'promptChars=' + prompt.length, 'modelKey=' + modelKey, 'ctx=' + ctxWin, 'maxOut=' + maxOut);
const w = spawn(CLI, [MJS, '--sdk'], { env: Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1', QODER_AGENT_SDK_DAEMON: '1' }), stdio: ['pipe', 'pipe', 'pipe'], cwd: process.cwd() });
const send = (o, tag) => { log('SEND', tag || o.type, 'bytes=' + JSON.stringify(o).length); try { w.stdin.write(JSON.stringify(o) + '\n'); } catch (e) { log('SEND ERR', e.message); } };
w.on('error', e => { log('SPAWN ERR', e.message); process.exit(1); });
w.on('exit', (c, sig) => log('DAEMON EXIT code=' + c + ' sig=' + sig));
w.stderr.on('data', d => { const s = d.toString().trim(); if (s) log('ERR', s.slice(0, 300)); });
let buf = '', phase = 'init', sid = '';
w.stdout.on('data', d => {
  buf += d.toString();
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line) continue;
    let o; try { o = JSON.parse(line); } catch { continue; }
    if (o.type === 'stream_event') continue;
    if (o.type === 'control_response' && o.response) {
      const rid = o.response.request_id;
      if (rid === 'init') { if (o.response.subtype !== 'success') { log('INIT FAIL', JSON.stringify(o.response).slice(0, 300)); process.exit(1); } phase = 'auth'; send({ type: 'control_request', request_id: 'auth', request: { type: 'daemon.authenticate', auth: { type: 'qodercli' } } }); }
      else if (rid === 'auth') { if (o.response.subtype !== 'success') { log('AUTH FAIL'); process.exit(1); } phase = 'open'; send({ type: 'control_request', request_id: 'open', request: { type: 'daemon.open_session', cwd: process.cwd(), worker_args: ['--print', '--output-format', 'stream-json', '--input-format', 'stream-json', '--include-partial-messages', '--system-prompt', 'You are a helpful assistant.', '--max-output-tokens', String(maxOut), '--permission-mode', 'bypass_permissions'] } }); }
      else if (rid === 'open') { sid = o.session_id || ''; log('OPENED sid=' + sid); if (!sid) process.exit(1); phase = 'decl'; send({ type: 'control_request', request_id: 'decl', session_id: sid, request: { type: 'initialize', subtype: 'initialize', model: modelKey, systemPrompt: 'You are a helpful assistant.', includePartialMessages: true } }); }
      else if (rid === 'decl') { log('DECL', o.response.subtype, JSON.stringify(o.response.error || '').slice(0, 200)); if (o.response.subtype !== 'success') process.exit(1); phase = 'setmodel'; send({ type: 'control_request', request_id: 'sm', session_id: sid, request: Object.assign({ type: 'set_model', subtype: 'set_model', model: modelKey, contextWindow: ctxWin }, effort ? { reasoningEffort: effort } : {}) }); }
      else if (rid === 'sm') { log('SET_MODEL', o.response.subtype, JSON.stringify(o.response.error || '').slice(0, 200)); if (o.response.subtype !== 'success') process.exit(1); phase = 'turn'; send({ type: 'user', session_id: sid, message: { role: 'user', content: [{ type: 'text', text: prompt }] } }, 'user'); }
      return;
    }
    if (o.type === 'result') {
      const u = o.usage || {};
      const ratio = u.context_usage_ratio;
      log('RESULT subtype=' + o.subtype, 'is_error=' + o.is_error, 'errors=' + JSON.stringify(o.errors || o.error || '').slice(0, 300), 'credits=' + o.total_credits, 'ratio=' + ratio, 'computedPromptTokens=' + (ratio && ctxWin ? Math.round(ratio * ctxWin) : '?'), 'text=' + JSON.stringify(String(o.result || '').slice(0, 80)));
      try { w.kill(); } catch (e) {}
      process.exit(o.is_error ? 1 : 0);
    }
  }
});
send({ type: 'control_request', request_id: 'init', request: { type: 'daemon.initialize', daemon_protocol_version: 2, sdk_version: '1.1.96', capabilities: ['multi_session_v2', 'daemon_queries_v1'] } });
setTimeout(() => { log('TIMEOUT phase=' + phase); try { w.kill(); } catch (e) {} process.exit(2); }, 240000);
