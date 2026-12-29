import { h, api, button, copyButton, breadcrumbs, pageHead, table, load, input, icon, fmtBytes, timeAgo } from '../ui.js';

// Files: a read-only look at what is on the server, starting in the web root (/var/www/html).
// Folders open in place; a text file shows its content. Nothing here changes the server.

const join = (dir, name) => `${dir === '/' ? '' : dir}/${name}`;

/** / › var › www › html, each part a link back up; `file` (if any) is the last, unlinked part. */
function crumbs(dir, file, open) {
  const parts = dir.split('/').filter(Boolean);
  const items = [['/', () => open('/')], ...parts.map((p, i) => [p, () => open(`/${parts.slice(0, i + 1).join('/')}`)])];
  if (file) items.push([file, null]);
  else items[items.length - 1] = [items[items.length - 1][0], null];
  return breadcrumbs(items);
}

function entryRow(e, dir, open, view) {
  const folder = e.kind === 'dir' || e.dir;
  const path = join(dir, e.name);
  const name =
    folder || e.kind === 'file' || e.kind === 'link'
      ? h('button', { type: 'button', class: 'link file-name', onclick: () => (folder ? open(path) : view(path)) }, icon(folder ? 'files' : 'file', 15), h('span', null, e.name))
      : h('span', { class: 'file-name muted' }, icon('file', 15), h('span', null, e.name));
  return h(
    'tr',
    null,
    h('td', null, name, e.kind === 'link' && h('div', { class: 'muted mono' }, `→ ${e.target}`)),
    h('td', { class: 'mono muted' }, folder ? '—' : fmtBytes(e.size)),
    h('td', { class: 'muted' }, timeAgo(e.mtime)),
    h('td', { class: 'mono muted' }, e.mode),
    h('td', { class: 'mono muted' }, e.owner)
  );
}

export function render(root, ctx) {
  const open = (path) => ctx.go('files', false, { path });
  const view = (file) => ctx.go('files', false, { file });
  const { file } = ctx.params;

  if (file) {
    const dir = file.slice(0, file.lastIndexOf('/')) || '/';
    const pre = h('pre', { class: 'output file-view' });
    root.append(crumbs(dir, file.slice(file.lastIndexOf('/') + 1), open), pageHead('Files', copyButton(() => pre.textContent, 'Copy'), button('Refresh', ctx.refresh), button('Back to folder', () => open(dir))));
    load(root, async () => {
      const f = await api('files:read', { path: file });
      const meta = h('div', { class: 'muted mono file-meta' }, `${f.path} · ${fmtBytes(f.size)} · ${f.mode} · ${f.owner} · changed ${timeAgo(f.mtime)}`);
      if (f.binary) return [meta, h('div', { class: 'info-box section' }, 'This is not a text file, so it is not shown.')];
      pre.textContent = f.content;
      return [meta, f.truncated && h('div', { class: 'warn-box section' }, `Only the first ${fmtBytes(f.content.length)} of this file are shown.`), f.content ? pre : h('div', { class: 'info-box section' }, 'The file is empty.')];
    });
    return;
  }

  const head = h('div');
  root.append(head, pageHead('Files', button('Refresh', ctx.refresh)));
  load(root, async () => {
    const d = await api('files:list', { path: ctx.params.path || '' });
    const where = input({ value: d.path, 'aria-label': 'Folder' });
    const goThere = () => where.value.trim() && open(where.value.trim());
    where.addEventListener('keydown', (e) => e.key === 'Enter' && goThere());
    head.replaceChildren(crumbs(d.path, null, open));
    const parent = d.path === '/' ? null : d.path.slice(0, d.path.lastIndexOf('/')) || '/';
    return [
      !ctx.params.path && d.path !== '/var/www/html' && h('div', { class: 'info-box' }, `This server has no /var/www/html, so this starts in ${d.path}.`),
      h('div', { class: 'row file-bar' }, parent && button('Up', () => open(parent), 'small'), h('div', { class: 'spacer' }, where), button('Go', goThere, 'small')),
      d.truncated && h('div', { class: 'warn-box section' }, `This folder holds ${d.total} entries; the first ${d.entries.length} are shown.`),
      h('div', { class: 'section' }, table(['Name', 'Size', 'Changed', 'Permissions', 'Owner'], d.entries.map((e) => entryRow(e, d.path, open, view)), 'This folder is empty.')),
      h('div', { class: 'muted file-note' }, 'Read-only. To change files, use the terminal (Ctrl+`) or ask the assistant in Server mode.'),
    ];
  });
}
