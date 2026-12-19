(async () => {
  const out = {
    href: location.href,
    title: document.title,
    crossOriginIsolated,
    sab: typeof SharedArrayBuffer,
    coop: null,
    coep: null,
    hasGpu: !!navigator.gpu,
    adapter: null,
    adapterError: null,
    device: null,
    deviceError: null,
    fs: {
      save: typeof window.showSaveFilePicker,
      open: typeof window.showOpenFilePicker,
    },
    buttons: document.querySelectorAll('button').length,
    text: (document.body.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 260),
  };
  try {
    const res = await fetch(location.href);
    out.coop = res.headers.get('cross-origin-opener-policy');
    out.coep = res.headers.get('cross-origin-embedder-policy');
  } catch (e) { out.headerError = String(e); }
  try {
    if (navigator.gpu) {
      const adapter = await navigator.gpu.requestAdapter();
      out.adapter = adapter ? {
        info: adapter.info ? {
          vendor: adapter.info.vendor, architecture: adapter.info.architecture,
          device: adapter.info.device, description: adapter.info.description,
        } : null,
        fallback: adapter.isFallbackAdapter || false,
        features: [...adapter.features].slice(0, 12),
      } : null;
      if (adapter) {
        const device = await adapter.requestDevice();
        out.device = !!device;
      }
    }
  } catch (e) {
    out.adapterError = String(e);
  }
  return out;
})()
