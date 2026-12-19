(async () => {
  const t0 = Date.now();
  try {
    const pick = window.showSaveFilePicker({ suggestedName: 'nsh-fsa-test.dmproj.json',
      types: [{ description: 'datamoshhhhh 工程文件', accept: { 'application/json': ['.json', '.dmproj'] } }] });
    const r = await Promise.race([pick.then(h => ({opened: true, name: h.name})), new Promise(res => setTimeout(() => res('timeout'), 3000))]);
    if (r === 'timeout') return { result: 'timeout-dialog-open', ms: Date.now() - t0 };
    if (r && r.opened) {
      const w = await r.handle.createWritable();
      await w.write('{"probe":true}');
      await w.close();
      return { result: 'saved', name: r.name, ms: Date.now() - t0 };
    }
    return r;
  } catch (e) {
    return { result: 'error', name: e && e.name, message: e && e.message, ms: Date.now() - t0 };
  }
})()
