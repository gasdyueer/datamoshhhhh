(() => {
  const btn = [...document.querySelectorAll('button')].find(b => b.textContent.includes('开始制作'));
  if (btn) btn.click();
  return { clicked: !!btn, href: location.href };
})()
