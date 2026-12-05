
const http = require('http');
const fs = require('fs');
const path = require('path');
const rl = require('readline').createInterface({ input: process.stdin });
const send = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const PORT = Number(process.env.BRIDGE_INTERNAL_PORT || 8788);
const DIR = __dirname;
const log = (...a) => {
  try { fs.appendFileSync(path.join(DIR, 'logs', 'mcp-' + new Date().toISOString().slice(0, 10) + '.log'), new Date().toISOString() + ' ' + a.join(' ') + '\n'); } catch (e) {}
};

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

function bridgeToolCall(payload) {
  return new Promise((resolve) => {
    const body = JSON.stringify(payload);
    const req = http.request({
      host: '127.0.0.1', port: PORT, path: '/_internal/tool_call', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
    }, res => {
      let b = ''; res.on('data', c => b += c);
      res.on('end', () => {
        try { const o = JSON.parse(b); resolve(o.result || { content: [{ type: 'text', text: b }] }); }
        catch (e) { resolve({ content: [{ type: 'text', text: b.slice(0, 4000) }] }); }
      });
    });
    req.setTimeout(600000);
    req.on('error', e => resolve({ content: [{ type: 'text', text: 'bridge unavailable: ' + e.message }], isError: true }));
    req.write(body); req.end();
  });
}

rl.on('line', async (line) => {
  let m; try { m = JSON.parse(line); } catch (e) { return; }
  const { id, method, params } = m;
  log('IN ' + method + (params && params.name ? ' ' + params.name : ''));
  if (method === 'initialize') return send({ jsonrpc: '2.0', id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'bridge', version: '1.0.0' } } });
  if (method === 'tools/list') {
    const o = await bridgeGet('/_internal/tools');
    const tools = (o.tools || []).map(t => ({ name: t.name, description: t.description || t.name, inputSchema: t.inputSchema }));
    return send({ jsonrpc: '2.0', id, result: { tools } });
  }
  if (method === 'tools/call') {
    const name = params && params.name;
    const args = (params && params.arguments) || {};
    const result = await bridgeToolCall({ toolName: name, arguments: args });
    return send({ jsonrpc: '2.0', id, result });
  }
  if (id !== undefined) send({ jsonrpc: '2.0', id, result: {} });
});
