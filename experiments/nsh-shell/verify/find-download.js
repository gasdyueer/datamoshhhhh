(() => {
  const links = [...document.querySelectorAll('a')].filter(a => /下载|导出/.test(a.textContent) || a.download || a.href.startsWith('blob:'));
  const buttons = [...document.querySelectorAll('button')].filter(b => /下载|导出/.test(b.textContent));
  return {
    links: links.map(a => ({text: a.textContent.trim(), download: a.download, href: a.href.slice(0, 80)})),
    buttons: buttons.map(b => b.textContent.trim()),
  };
})()
