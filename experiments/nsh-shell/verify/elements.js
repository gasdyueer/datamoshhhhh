(() => ({
  href: location.href,
  text: document.body.innerText.replace(/\s+/g,' ').slice(0,500),
  buttons: [...document.querySelectorAll('button')].map(b=>b.textContent.trim()),
  links: [...document.querySelectorAll('a')].map(a=>({t:a.textContent.trim().slice(0,30),href:a.getAttribute('href')})).slice(0,30),
  inputs: [...document.querySelectorAll('input')].map(i=>({type:i.type,accept:i.accept,multiple:i.multiple,display:i.style.display}))
}))()
