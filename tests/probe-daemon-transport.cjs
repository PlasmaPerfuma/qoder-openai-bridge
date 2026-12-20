#!/usr/bin/env node
// 协议层探针：验证 daemon 模式（CLI --sdk）的完整链路。
//   daemon.initialize → daemon.authenticate → open_session → 会话级 initialize(声明 model key)
//   → 流式事件 → 中途 interrupt（会话仍活、上下文不丢）→ 下一轮继续。
// 用法: node tests/probe-daemon-transport.cjs [modelKey] [interruptAfterMs]
//   modelKey 必须是 catalog key（auto/fast/mmodel_latest/...），displayName 会报 not found。
const { spawn } = require('node:child_process');
const path = require('node:path');
const CLI = process.env.QODER_CLI || path.join(process.env.LOCALAPPDATA, 'Programs', 'Qoder CN', 'Qoder CN.exe');
const MJS = process.env.QODER_WORKER_MJS || path.join(process.env.LOCALAPPDATA, 'Programs', 'Qoder CN', 'resources', 'app.asar.unpacked', 'node_modules', '@qoder-ai', 'qoder-cn-agent-sdk', 'dist', '_worker', 'qoder-worker-runtime.obf.mjs');
const modelKey = process.argv[2] || 'fast';
const afterMs = Number(process.argv[3] || 1200);
const t0 = Date.now();
const log = (...a) => console.log(((Date.now() - t0) / 1000).toFixed(2) + 's', ...a);
const w = spawn(CLI, [MJS, '--sdk'], {
  env: Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1', QODER_AGENT_SDK_DAEMON: '1' }),
  stdio: ['pipe', 'pipe', 'pipe'], cwd: process.cwd()
});
const send = o => { log('SEND', JSON.stringify(o).slice(0, 260)); try { w.stdin.write(JSON.stringify(o) + '\n'); } catch (e) { log('SEND ERR', e.message); } };
let phase = 'init', sid = '', initModel = '', interruptAt = 0, deltas = 0;
w.on('error', e => { log('SPAWN ERR', e.message); process.exit(1); });
w.on('exit', (c, sig) => log('DAEMON EXIT code=' + c + ' sig=' + sig));
w.stderr.on('data', d => { const s = d.toString().trim(); if (s) log('ERR', s.slice(0, 240)); });
w.stdout.on('data', d => {
  for (const line of String(d).split('\n')) {
    const t = line.trim(); if (!t) continue;
    let o; try { o = JSON.parse(t); } catch (e) { continue; }
    if (o.type === 'stream_event') {
      const ev = o.event || {};
      if (ev.type === 'content_block_delta' && ev.delta && typeof ev.delta.text === 'string') deltas++;
      continue;
    }
    if (o.type === 'system' && o.subtype === 'init') { initModel = o.model; log('INIT model=' + o.model); return; }
    if (o.type === 'control_response' && o.response) {
      const rid = o.response.request_id;
      if (rid === 'i') send({ type: 'control_request', request_id: 'a', request: { type: 'daemon.authenticate', auth: { type: 'qodercli' } } });
      else if (rid === 'a') {
        send({ type: 'control_request', request_id: 'o', request: { type: 'daemon.open_session', cwd: process.cwd(), worker_args: [
          '--print', '--output-format', 'stream-json', '--input-format', 'stream-json', '--include-partial-messages',
          '--system-prompt', 'You are a helpful assistant.', '--max-output-tokens', '64000',
          '--context-window', '200000', '--permission-mode', 'bypass_permissions'
        ] } });
      } else if (rid === 'o') {
        sid = o.session_id || '';
        log('OPENED sid=' + sid);
        if (!sid) { log('FAIL no session_id'); process.exit(1); }
        phase = 'cfg';
        send({ type: 'control_request', request_id: 'cfg', session_id: sid, request: { type: 'initialize', subtype: 'initialize', model: modelKey, systemPrompt: 'You are a helpful assistant.', includePartialMessages: true } });
      } else if (rid === 'cfg') {
        if (o.response.subtype !== 'success') { log('FAIL initialize: ' + o.response.error); process.exit(1); }
        phase = 'turn1';
        send({ type: 'user', session_id: sid, message: { role: 'user', content: [{ type: 'text', text: '请只回复四个字符：DAEMON_OK' }] } });
      } else if (rid === 'int') {
        log('INTERRUPT RESP ' + JSON.stringify(o.response).slice(0, 200));
      }
      return;
    }
    if (o.type === 'result') {
      log('RESULT subtype=' + o.subtype + ' is_error=' + o.is_error + ' credits=' + o.total_credits + ' modelUsage=' + Object.keys(o.modelUsage || {}).join(',') + ' text=' + JSON.stringify(String(o.result || '').slice(0, 60)));
      if (phase === 'turn1') {
        phase = 'turn2'; deltas = 0;
        send({ type: 'user', session_id: sid, message: { role: 'user', content: [{ type: 'text', text: '请从1数到500，每行一个数字，不要省略。' }] } });
        setTimeout(() => {
          if (phase !== 'turn2') return;
          interruptAt = Date.now();
          phase = 'interrupting';
          log('INTERRUPT deltas=' + deltas);
          send({ type: 'control_request', request_id: 'int', session_id: sid, request: { type: 'interrupt', subtype: 'interrupt', cancel_queued: true } });
        }, afterMs);
      } else if (phase === 'interrupting') {
        log('AFTER INTERRUPT RESULT elapsed=' + (Date.now() - interruptAt) + 'ms');
        phase = 'turn3';
        send({ type: 'user', session_id: sid, message: { role: 'user', content: [{ type: 'text', text: '刚才第二轮我让你做什么？只回答一句话。' }] } });
      } else if (phase === 'turn3') {
        log('DONE model=' + initModel + ' result=' + String(o.result || '').slice(0, 60));
        try { w.kill(); } catch (e) {}
        process.exit(/500/.test(String(o.result || '')) ? 0 : 1);
      }
    }
  }
});
send({ type: 'control_request', request_id: 'i', request: { type: 'daemon.initialize', daemon_protocol_version: 2, sdk_version: '1.0.61', capabilities: ['multi_session_v2', 'daemon_queries_v1'] } });
setTimeout(() => { log('TIMEOUT phase=' + phase); try { w.kill(); } catch (e) {} process.exit(2); }, 60000);
