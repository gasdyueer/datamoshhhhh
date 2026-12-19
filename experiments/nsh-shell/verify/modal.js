(() => { const m=document.querySelector('.modal'); return m ? {text:m.innerText.replace(/\s+/g,' '), buttons:[...m.querySelectorAll('button')].map(b=>b.textContent.trim())} : null; })()
