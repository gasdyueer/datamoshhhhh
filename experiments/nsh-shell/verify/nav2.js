(() => {
  const a = [...document.querySelectorAll('a')].find(x => x.textContent.trim()==='开始制作');
  if (a) a.click();
  return {found: !!a, href: location.href};
})()
