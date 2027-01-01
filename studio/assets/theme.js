// Applied before paint: follow the system scheme until the user picks a theme.
(() => {
  let saved = null;
  try { saved = localStorage.getItem('bb-theme'); } catch (_) { /* storage disabled */ }
  const mq = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)');
  if (saved === 'dark' || saved === 'light') {
    document.documentElement.dataset.theme = saved;
  } else if (mq) {
    document.documentElement.dataset.theme = mq.matches ? 'dark' : 'light';
    const follow = (e) => {
      let chosen = null;
      try { chosen = localStorage.getItem('bb-theme'); } catch (_) { /* storage disabled */ }
      if (chosen !== 'dark' && chosen !== 'light') {
        document.documentElement.dataset.theme = e.matches ? 'dark' : 'light';
      }
    };
    if (mq.addEventListener) mq.addEventListener('change', follow);
    else if (mq.addListener) mq.addListener(follow);
  }
})();
