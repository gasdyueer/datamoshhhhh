(() => {
  const b = [...document.querySelectorAll('button')].find(x => x.textContent.includes('接到链尾'));
  if (b) b.click();
  return {clicked: !!b};
})()
