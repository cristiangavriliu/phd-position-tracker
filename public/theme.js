/* Loaded in the head, so that the page never flashes in the wrong colours. */
try {
  if (localStorage.getItem('mode') === 'dark') document.documentElement.dataset.mode = 'dark';
} catch { /* storage is blocked: stay light */ }
