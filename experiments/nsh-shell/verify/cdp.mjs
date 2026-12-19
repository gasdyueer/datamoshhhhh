// Minimal CDP client (Node 24 global WebSocket) for verifying the nsh WebView2 window.
// Usage:
//   node cdp.mjs targets
//   node cdp.mjs eval <file.js> [--await]
//   node cdp.mjs screenshot <out.png>
//   node cdp.mjs shot-eval <file.js> <out.png>
const port = process.env.CDP_PORT || '9333';

async function pageTarget() {
  const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  const pages = list.filter((t) => t.type === 'page' && /^http:\/\/127\.0\.0\.1/.test(t.url));
  if (!pages.length) throw new Error('no loopback page target: ' + JSON.stringify(list.map((t) => [t.type, t.url])));
  return pages[0];
}

async function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0;
  const pending = new Map();
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { res, rej } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) rej(new Error(JSON.stringify(msg.error)));
      else res(msg.result);
    }
  };
  const send = (method, params = {}) => new Promise((res, rej) => {
    const mid = ++id;
    pending.set(mid, { res, rej });
    ws.send(JSON.stringify({ id: mid, method, params }));
  });
  return { ws, send };
}

const [cmd, ...args] = process.argv.slice(2);
if (cmd === 'targets') {
  const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  console.log(JSON.stringify(list.map((t) => ({ type: t.type, title: t.title, url: t.url })), null, 2));
} else if (cmd === 'eval' || cmd === 'shot-eval') {
  const fs = await import('node:fs');
  const src = fs.readFileSync(args[0], 'utf8');
  const target = await pageTarget();
  const { ws, send } = await connect(target.webSocketDebuggerUrl);
  const gesture = process.env.CDP_GESTURE === '1';
  const r = await send('Runtime.evaluate', { expression: src, awaitPromise: true, returnByValue: true, userGesture: gesture });
  if (r.exceptionDetails) {
    console.error('EXCEPTION', JSON.stringify(r.exceptionDetails, null, 2));
    process.exitCode = 1;
  } else {
    console.log(JSON.stringify(r.result.value, null, 2));
  }
  if (cmd === 'shot-eval') {
    const s = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(args[1], Buffer.from(s.data, 'base64'));
    console.log('screenshot ->', args[1]);
  }
  ws.close();
} else if (cmd === 'setfile') {
  // node cdp.mjs setfile <inputIndex> <absPath>
  const idx = Number(args[0]);
  const target = await pageTarget();
  const { ws, send } = await connect(target.webSocketDebuggerUrl);
  const expr = `document.querySelectorAll('input[type=file]')[${idx}]`;
  const ev = await send('Runtime.evaluate', { expression: expr });
  if (!ev.result || !ev.result.objectId) throw new Error('file input not found: ' + idx);
  await send('DOM.setFileInputFiles', { files: [args[1]], objectId: ev.result.objectId });
  console.log('set files on input', idx, '->', args[1]);
  ws.close();
} else if (cmd === 'clicktext') {
  // node cdp.mjs clicktext <text> [exact] — real mouse click (user gesture)
  const wanted = args[0];
  const exact = args[1] === 'exact';
  const target = await pageTarget();
  const { ws, send } = await connect(target.webSocketDebuggerUrl);
  const expr = `(() => {
    const all = [...document.querySelectorAll('button,a')];
    const el = all.find(x => ${exact ? 'x.textContent.trim() === ' + JSON.stringify(wanted) : 'x.textContent.includes(' + JSON.stringify(wanted) + ')'});
    if (!el) return null;
    el.scrollIntoView({ block: 'center', inline: 'center' });
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, text: el.textContent.trim().slice(0, 40) };
  })()`;
  const ev = await send('Runtime.evaluate', { expression: expr, returnByValue: true });
  const info = ev.result.value;
  if (!info) throw new Error('element not found: ' + wanted);
  for (const type of ['mousePressed', 'mouseReleased']) {
    await send('Input.dispatchMouseEvent', { type, x: info.x, y: info.y, button: 'left', clickCount: 1 });
  }
  console.log('clicked', JSON.stringify(info));
  ws.close();
} else if (cmd === 'setfilejson') {
  // node cdp.mjs setfilejson <absPath> — sets the hidden project-open file input
  const target = await pageTarget();
  const { ws, send } = await connect(target.webSocketDebuggerUrl);
  const expr = `[...document.querySelectorAll('input[type=file]')].find(i => (i.accept||'').includes('.json'))`;
  const ev = await send('Runtime.evaluate', { expression: expr });
  if (!ev.result || !ev.result.objectId) throw new Error('project file input not found');
  await send('DOM.setFileInputFiles', { files: [args[0]], objectId: ev.result.objectId });
  console.log('set project file ->', args[0]);
  ws.close();
} else if (cmd === 'screenshot') {
  const fs = await import('node:fs');
  const target = await pageTarget();
  const { ws, send } = await connect(target.webSocketDebuggerUrl);
  const s = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(args[0], Buffer.from(s.data, 'base64'));
  console.log('screenshot ->', args[0]);
  ws.close();
} else {
  console.error('usage: cdp.mjs targets | eval <file> | screenshot <png> | shot-eval <file> <png>');
  process.exit(2);
}
