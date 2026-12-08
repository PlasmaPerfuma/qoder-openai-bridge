const http = require('http');
const fs = require('fs');
const path = require('path');
const rl = require('readline').createInterface({ input: process.stdin });
const send = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const PORT = Number(process.env.BRIDGE_INTERNAL_PORT || 8788);
// 本 MCP 只属于某一个 worker：把它自己的会话 id 带回桥，桥才能按归属路由工具调用
const WORKER = String(process.env.BRIDGE_WORKER_ID || '');
const DIR = __dirname;
// 单条工具调用在桥上最多等多久。CLI 自己的 MCP idle timeout 是 30 分钟，
// 这里必须更早放弃：否则宿主工具卡死时，CLI 会一直悬着，桥里的 pending 也永远不清。
const TOOL_TIMEOUT_MS = Number(process.env.BRIDGE_TOOL_TIMEOUT_MS || 25 * 60 * 1000);
const log = (...a) => {
  try { fs.appendFileSync(path.join(DIR, 'logs', 'mcp-' + new Date().toISOString().slice(0, 10) + '.log'), new Date().toISOString() + ' ' + a.join(' ') + '\n'); } catch (e) {}
};

// rpcId -> ClientRequest：CLI 发 notifications/cancelled 时要把对应的桥请求拆掉
const inflight = new Map();

function bridgeGet(p) {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: PORT, path: p, method: 'GET' }, res => {
      let b = ''; res.on('data', c => b += c);
      res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { resolve({}); } });
    });
    req.on('error', () => resolve({}));
    req.end();
  });
}

function bridgeToolCall(payload, rpcId) {
  return new Promise((resolve) => {
    const body = JSON.stringify(payload);
    const key = rpcId === undefined || rpcId === null ? '' : String(rpcId);
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      if (key && inflight.get(key) === req) inflight.delete(key);
      resolve(v);
    };
    const req = http.request({
      host: '127.0.0.1', port: PORT, path: '/_internal/tool_call', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
    }, res => {
      let b = ''; res.on('data', c => b += c);
      res.on('end', () => {
        try { const o = JSON.parse(b); finish(o.result || { content: [{ type: 'text', text: b }] }); }
        catch (e) { finish({ content: [{ type: 'text', text: b.slice(0, 4000) }] }); }
      });
    });
    if (key) inflight.set(key, req);
    req.setTimeout(TOOL_TIMEOUT_MS, () => {
      log('TIMEOUT ' + key + ' after ' + TOOL_TIMEOUT_MS + 'ms');
      try { req.destroy(); } catch (e) {}
      finish({ content: [{ type: 'text', text: 'ERROR: bridge did not answer this tool call within ' + Math.round(TOOL_TIMEOUT_MS / 1000) + 's' }], isError: true });
    });
    req.on('error', e => finish({ content: [{ type: 'text', text: 'bridge unavailable: ' + e.message }], isError: true }));
    req.write(body); req.end();
  });
}

rl.on('line', async (line) => {
  let m; try { m = JSON.parse(line); } catch (e) { return; }
  const { id, method, params } = m;
  log('IN ' + method + (params && params.name ? ' ' + params.name : '') + (id !== undefined ? ' id=' + id : ''));
  if (method === 'initialize') return send({ jsonrpc: '2.0', id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'bridge', version: '1.0.0' } } });
  if (method === 'notifications/cancelled') {
    const rid = params && (params.requestId !== undefined ? params.requestId : params.id);
    const key = rid === undefined || rid === null ? '' : String(rid);
    const req = key ? inflight.get(key) : null;
    log('CANCEL ' + key + (req ? '' : ' (not in flight)'));
    if (req) { inflight.delete(key); try { req.destroy(); } catch (e) {} }
    return;
  }
  if (method === 'tools/list') {
    const o = await bridgeGet('/_internal/tools');
    const tools = (o.tools || []).map(t => ({ name: t.name, description: t.description || t.name, inputSchema: t.inputSchema }));
    return send({ jsonrpc: '2.0', id, result: { tools } });
  }
  if (method === 'tools/call') {
    const name = params && params.name;
    const args = (params && params.arguments) || {};
    const result = await bridgeToolCall({ toolName: name, arguments: args, workerId: WORKER }, id);
    return send({ jsonrpc: '2.0', id, result });
  }
  if (id !== undefined) send({ jsonrpc: '2.0', id, result: {} });
});
