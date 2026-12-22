// Applies the chosen theme before the page is drawn, so there's no flash.
try { const t = localStorage.getItem('crosspost.theme'); if (t === 'dark' || t === 'light') document.documentElement.dataset.theme = t; } catch {}
