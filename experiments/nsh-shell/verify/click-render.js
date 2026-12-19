(() => {
  const b = [...document.querySelectorAll('button')].find(x => x.textContent.trim() === '渲染视频');
  if (b) b.click();
  return {clicked: !!b};
})()
