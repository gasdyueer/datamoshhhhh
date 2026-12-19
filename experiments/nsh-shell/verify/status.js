(() => ({
  text: document.body.innerText.replace(/\s+/g,' ').slice(0, 1000),
  toasts: [...document.querySelectorAll('.toast')].map(e=>e.textContent),
  modal: !!document.querySelector('.modal'),
}))()
