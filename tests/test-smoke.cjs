
// 冒烟测试：对着一个已在跑的桥发一次最小请求，打印 usage 与耗时。
// 用法: node test-smoke.cjs [port] [model] [prompt]
const port = Number(process.argv[2] || 8790);
const model = process.argv[3] || 'qoder-auto';
const prompt = process.argv[4] || '回答两个字：好的';
const t0 = Date.now();
(async () => {
  try {
    const r = await fetch('http://127.0.0.1:' + port + '/v1/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: prompt }], stream: false })
    });
    const txt = await r.text();
    let j; try { j = JSON.parse(txt); } catch (e) {}
    const dt = Date.now() - t0;
    const body = j && j.choices ? j.choices[0].message.content : txt.slice(0, 400);
    console.log('status=' + r.status + ' ' + dt + 'ms');
    console.log('content=' + JSON.stringify(String(body).slice(0, 200)));
    console.log('usage=' + JSON.stringify(j && j.usage));
  } catch (e) { console.log('FAIL ' + e.message); process.exitCode = 1; }
})();
