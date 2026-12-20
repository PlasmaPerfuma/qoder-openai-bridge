#!/usr/bin/env node
// daemon 传输层集成回归：对着一个以 QODER_TRANSPORT=daemon 启动的隔离桥（默认 8790）跑：
// 多轮上下文复用、流式 usage、中途 abort 后上下文保留（不重启 daemon）、工具回传、非默认模型。
// 用法: node tests/test-daemon-mode.cjs [port]
const PORT = Number(process.argv[2] || process.env.QODER_BRIDGE_PORT || 8790);
const BASE = 'http://127.0.0.1:' + PORT;
const nonce = Math.random().toString(36).slice(2, 8);
const results = [];
function check(name, cond, detail) {
  results.push({ name, pass: !!cond });
  console.log((cond ? 'PASS ' : 'FAIL ') + name + (detail ? '  ' + detail : ''));
}
function getJson(p) { return fetch(BASE + p).then(r => r.json()); }
async function chat(body, timeoutMs = 120000) {
  const r = await fetch(BASE + '/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
  const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch (e) {}
  return { status: r.status, text: t, json: j, content: j && j.choices && j.choices[0] && j.choices[0].message ? String(j.choices[0].message.content || '') : '' };
}
(async () => {
  const h0 = await getJson('/healthz');
  if (h0.transport !== 'daemon') { console.error('refusing: bridge transport=' + h0.transport + ' (need daemon)'); process.exit(2); }

  // 1) 两轮上下文：daemon 自己保存历史，第二轮只带当前 user 也应答对
  const u1 = '会话标记 ' + nonce + '。记住数字 4721，只回复：记住了';
  const a1 = await chat({ model: 'qoder-fast', stream: false, messages: [{ role: 'user', content: u1 }] });
  check('turn1 200', a1.status === 200);
  const a2 = await chat({ model: 'qoder-fast', stream: false, messages: [
    { role: 'user', content: u1 }, { role: 'assistant', content: a1.content }, { role: 'user', content: '刚才让你记的数字是多少？只回答数字。' }
  ] });
  check('turn2 recalls context', a2.status === 200 && /4721/.test(a2.content), JSON.stringify(a2.content.slice(0, 60)));

  // 2) 流式 + include_usage + 增量 chunk
  const t0 = Date.now();
  const rs = await fetch(BASE + '/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(60000),
    body: JSON.stringify({ model: 'qoder-fast', stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: '用两句话解释天空为什么是蓝色的。' }] }) });
  const rd = rs.body.getReader(); const dec = new TextDecoder(); let buf = '', contentDelta = 0, usage = null, done = false, text = '';
  while (true) {
    const { done: d, value } = await rd.read(); if (d) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line.startsWith('data:')) continue;
      const p = line.slice(5).trim();
      if (p === '[DONE]') { done = true; continue; }
      let o; try { o = JSON.parse(p); } catch (e) { continue; }
      if (o.usage) usage = o.usage;
      const dd = ((o.choices || [])[0] || {}).delta || {};
      if (dd.content) { contentDelta++; text += dd.content; }
    }
  }
  check('stream deltas + DONE', rs.status === 200 && contentDelta > 3 && done && text.length > 10, 'deltas=' + contentDelta + ' ms=' + (Date.now() - t0));
  check('stream usage chunk', !!(usage && usage.prompt_tokens > 0 && usage.completion_tokens > 0), JSON.stringify(usage && { p: usage.prompt_tokens, c: usage.completion_tokens }));

  // 3) 中途 abort：daemon 不能重启，同一会话继续能答
  const before = await getJson('/healthz');
  const dpid0 = before.daemon && before.daemon.pid;
  const ctrl = new AbortController();
  const abortAt = 900 + Math.floor(Math.random() * 400);
  const tA = Date.now();
  const streamAbort = (async () => {
    try {
      const r = await fetch(BASE + '/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: ctrl.signal,
        body: JSON.stringify({ model: 'qoder-fast', stream: true, messages: [{ role: 'user', content: '标记 ' + nonce + '：请从1数到2000，每行一个数字，不要省略。' }] }) });
      const r2 = r.body.getReader();
      while (true) { const { done, value } = await r2.read(); if (done) break; if (Date.now() - tA > abortAt) { ctrl.abort(); break; } }
    } catch (e) {}
  })();
  await streamAbort;
  await new Promise(r => setTimeout(r, 1800));
  const after = await getJson('/healthz');
  check('abort did not restart daemon', after.daemon && after.daemon.alive && after.daemon.pid === dpid0, 'pid ' + dpid0 + ' -> ' + (after.daemon && after.daemon.pid));
  const a3 = await chat({ model: 'qoder-fast', stream: false, messages: [
    { role: 'user', content: '标记 ' + nonce + '：请从1数到2000，每行一个数字，不要省略。' },
    { role: 'user', content: '刚才我让你做什么？只回答一句话。' }
  ] });
  check('post-abort context kept', a3.status === 200 && /数|2000/.test(a3.content), JSON.stringify(a3.content.slice(0, 60)));

  // 4) 工具回传（mcp 工具调用 → 工具结果回灌，带尾部注入 user 消息）
  const tools = [{ type: 'function', function: { name: 'get_time', description: '返回当前时间', parameters: { type: 'object', properties: {} } } }];
  const sys = 'You are a tool-using test target. When asked to call a tool, call it. Answer in Chinese.';
  let toolCall = null;
  {
    const r = await fetch(BASE + '/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(90000),
      body: JSON.stringify({ model: 'qoder-auto', stream: true, tools, max_tokens: 800, messages: [{ role: 'system', content: sys }, { role: 'user', content: '请调用 get_time 工具取一次时间，然后原样复述。' }] }) });
    const rdr = r.body.getReader(); const dd = new TextDecoder(); let b = '';
    while (true) {
      const { done, value } = await rdr.read(); if (done) break;
      b += dd.decode(value, { stream: true });
      let i;
      while ((i = b.indexOf('\n')) >= 0) {
        const line = b.slice(0, i).trim(); b = b.slice(i + 1);
        if (!line.startsWith('data:')) continue;
        const p = line.slice(5).trim(); if (p === '[DONE]') continue;
        let o; try { o = JSON.parse(p); } catch (e) { continue; }
        const dlt = ((o.choices || [])[0] || {}).delta || {};
        if (dlt.tool_calls) for (const c of dlt.tool_calls) {
          if (!toolCall) toolCall = { id: '', name: '', arguments: '' };
          if (c.id) toolCall.id = c.id;
          if (c.function && c.function.name) toolCall.name += c.function.name;
          if (c.function && c.function.arguments) toolCall.arguments += c.function.arguments;
        }
      }
    }
  }
  check('tool call emitted', !!(toolCall && toolCall.id && toolCall.name), toolCall ? (toolCall.name + ' id=' + toolCall.id) : 'none');
  if (toolCall) {
    const r2 = await chat({ model: 'qoder-auto', stream: false, tools, max_tokens: 800, messages: [
      { role: 'system', content: sys }, { role: 'user', content: '请调用 get_time 工具取一次时间，然后原样复述。' },
      { role: 'assistant', content: null, tool_calls: [{ id: toolCall.id, type: 'function', function: { name: toolCall.name, arguments: toolCall.arguments || '{}' } }] },
      { role: 'tool', tool_call_id: toolCall.id, content: 'TOOL_OK_' + nonce },
      { role: 'user', content: 'This is an efficiency nudge to compress early and keep context lean, not an overflow warning.' }
    ] });
    check('tool result round-trip', r2.status === 200 && r2.content.includes('TOOL_OK_' + nonce), JSON.stringify(r2.content.slice(0, 80)));
  }

  // 5) 非默认模型：displayName 正确映射到 catalog key（映射错会 500 / 模型回错）
  const a5 = await chat({ model: 'qoder-minimax-m4', stream: false, messages: [{ role: 'user', content: '只回复两个字母：OK' }] });
  check('MiniMax-M4 via catalog key', a5.status === 200 && /OK/i.test(a5.content), 'status=' + a5.status + ' content=' + JSON.stringify(a5.content.slice(0, 40)));

  const failed = results.filter(r => !r.pass).length;
  console.log('\n== ' + (results.length - failed) + '/' + results.length + ' PASS ==');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('TEST ERROR', e && e.stack || e); process.exit(1); });
