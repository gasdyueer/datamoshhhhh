(() => {
  const a = [...document.querySelectorAll('a')].find(a => a.textContent.includes('下载视频'));
  if (a) a.click();
  return {clicked: !!a, name: a && a.download};
})()
