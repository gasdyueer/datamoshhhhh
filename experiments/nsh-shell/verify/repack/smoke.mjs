// Repack smoke test for the packaged datamoshhhhh.exe (WebView2 remote debugging on :9333).
// Verifies page load, loaded asset hashes/names, console errors, and that the drag-drop
// project import fix is active in the packaged frontend.
import fs from 'node:fs';
import path from 'node:path';

const port = process.env.CDP_PORT || '9333';
const outDir = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));

const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
const page = list.find((t) => t.type === 'page' && /^http:\/\/127\.0\.0\.1/.test(t.url));
if (!page) throw new Error('no loopback page target: ' + JSON.stringify(list.map((t) => [t.type, t.url])));
console.log('target:', page.url, '|', page.title);

const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

let id = 0;
const pending = new Map();
const events = { console: [], exceptions: [], logEntries: [], loaded: false };
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) {
    const { res, rej } = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) rej(new Error(JSON.stringify(msg.error)));
    else res(msg.result);
    return;
  }
  if (msg.method === 'Runtime.consoleAPICalled') {
    events.console.push({
      type: msg.params.type,
      text: msg.params.args.map((a) => a.value ?? a.description ?? a.type).join(' ').slice(0, 500),
    });
  } else if (msg.method === 'Runtime.exceptionThrown') {
    const d = msg.params.exceptionDetails;
    events.exceptions.push((d.exception?.description || d.text || '').slice(0, 800));
  } else if (msg.method === 'Log.entryAdded') {
    events.logEntries.push({
      level: msg.params.entry.level,
      source: msg.params.entry.source,
      text: (msg.params.entry.text || '').slice(0, 500),
      url: msg.params.entry.url,
    });
  } else if (msg.method === 'Page.loadEventFired') {
    events.loaded = true;
  }
};
const send = (method, params = {}) => new Promise((res, rej) => {
  const mid = ++id;
  pending.set(mid, { res, rej });
  ws.send(JSON.stringify({ id: mid, method, params }));
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const evaluate = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error('eval exception: ' + JSON.stringify(r.exceptionDetails).slice(0, 600));
  return r.result.value;
};

await send('Runtime.enable');
await send('Log.enable');
await send('Page.enable');

// Reload so console/exception capture covers the full bootstrap.
events.loaded = false;
events.console.length = 0;
events.exceptions.length = 0;
events.logEntries.length = 0;
await send('Page.reload', { ignoreCache: true });
for (let i = 0; i < 60 && !events.loaded; i++) await sleep(250);
await sleep(1500);

const probeExpr = `(async () => {
  const scripts = [...document.scripts].map(s => s.src).filter(Boolean);
  const resources = performance.getEntriesByType('resource').map(r => r.name);
  const js = resources.filter(n => /\\/assets\\/.*\\.js($|\\?)/.test(n));
  let fetched = [];
  for (const u of scripts) {
    const res = await fetch(u);
    const txt = await res.text();
    fetched.push({
      url: u,
      bytes: txt.length,
      hasDropFix: txt.includes('松开即可打开工程文件') && txt.includes('application/x-moz-file'),
    });
  }
  return {
    href: location.href,
    title: document.title,
    crossOriginIsolated,
    sharedArrayBuffer: typeof SharedArrayBuffer,
    hasGpu: !!navigator.gpu,
    scripts,
    fetched,
    jsResources: js,
    bodyText: (document.body.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 300),
    overlayExists: !!document.querySelector('.v3-drop-overlay'),
  };
})()`;
const probe = await evaluate(probeExpr);
const shot = async (name) => {
  const s = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(outDir, name), Buffer.from(s.data, 'base64'));
  console.log('screenshot ->', name);
};
await shot('01-packaged-home.png');

// ---- Enter the v3 editor (drop handlers live there, not on the landing page) ----
const btn = await evaluate(`(() => {
  const el = [...document.querySelectorAll('button,a')].find(x => (x.textContent || '').includes('开始制作'));
  if (!el) return null;
  el.scrollIntoView({ block: 'center', inline: 'center' });
  const r = el.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2, text: el.textContent.trim().slice(0, 40) };
})()`);
if (!btn) throw new Error('开始制作 button not found');
for (const type of ['mousePressed', 'mouseReleased']) {
  await send('Input.dispatchMouseEvent', { type, x: btn.x, y: btn.y, button: 'left', clickCount: 1 });
}
await sleep(1200);
const editorState = await evaluate(`({ href: location.href, title: document.title, overlayExists: !!document.querySelector('.v3-drop-overlay'), bodyText: (document.body.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 220) })`);
console.log('clicked:', JSON.stringify(btn));
console.log('editor:', JSON.stringify(editorState));
await shot('02-packaged-editor.png');

// ---- Drag/drop check using a real saved project file (packaged-saved.dmproj.json) ----
const projectText = fs.readFileSync(path.join(outDir, '..', 'packaged-saved.dmproj.json'), 'utf8');
const dropExpr = `(async () => {
  const text = ${JSON.stringify(projectText)};
  const file = new File([text], 'drop-repack-check.dmproj.json', { type: 'application/json' });
  const dt = new DataTransfer();
  dt.items.add(file);
  const mk = (type) => new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt });
  const enter = mk('dragenter');
  const over = mk('dragover');
  window.dispatchEvent(enter);
  window.dispatchEvent(over);
  await new Promise(r => setTimeout(r, 400));
  const overlayWhileOver = document.querySelector('.v3-drop-overlay');
  const overlayText = overlayWhileOver ? overlayWhileOver.textContent.trim() : null;
  const hrefBeforeDrop = location.href;
  const drop = mk('drop');
  window.dispatchEvent(drop);
  await new Promise(r => setTimeout(r, 1500));
  return {
    dragenterDefaultPrevented: enter.defaultPrevented,
    dragoverDefaultPrevented: over.defaultPrevented,
    dropDefaultPrevented: drop.defaultPrevented,
    overlayWhileOver: !!overlayWhileOver,
    overlayText,
    hrefBeforeDrop,
    hrefAfterDrop: location.href,
    overlayAfterDrop: !!document.querySelector('.v3-drop-overlay'),
    bodyTextAfterDrop: (document.body.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 500),
  };
})()`;
await evaluate(`window.__repackDrop = null;`);
const dropResult = await evaluate(dropExpr);
await sleep(500);
await shot('03-packaged-after-drop.png');

const result = {
  checkedAt: new Date().toISOString(),
  pageTarget: { url: page.url, title: page.title },
  probe,
  editor: editorState,
  drop: dropResult,
  console: events.console,
  exceptions: events.exceptions,
  logEntries: events.logEntries,
};
fs.writeFileSync(path.join(outDir, 'smoke-result.json'), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
ws.close();
