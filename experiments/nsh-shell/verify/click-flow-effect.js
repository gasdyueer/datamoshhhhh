(() => {
  const b = [...document.querySelectorAll('button')].find(x => x.textContent.trim() === '光流推移');
  if (b) b.click();
  return {clicked: !!b};
})()
