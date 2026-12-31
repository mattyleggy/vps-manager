// Sets the theme before anything is drawn. A plain script in <head> (modules run too late), so the
// window never flashes in the Original colours; the main process passes the saved theme in the URL.
document.documentElement.dataset.theme = new URLSearchParams(location.search).get('theme') || 'original';
