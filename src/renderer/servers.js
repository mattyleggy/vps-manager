// Several saved servers, one connection at a time: connecting (with the host key check) and the
// switcher that drops down from the server pill in the top bar.
import { h, api, icon, confirm, toast } from './ui.js';

/**
 * Connect to a saved server (null = the active one), switching to it first if it is another.
 * First contact, or a changed host key, asks the user to trust the fingerprint before any
 * credentials are offered. Resolves true once connected, false if the user declined.
 */
export async function connectTo(id, acceptFingerprint) {
  try {
    if (id) await api('servers:switch', { id, acceptFingerprint });
    else await api('conn:connect', { acceptFingerprint });
    toast('Connected', 'ok');
    return true;
  } catch (e) {
    if (!e.hostKey) throw e;
    const changed = e.hostKey.kind === 'changed';
    const ok = await confirm(
      changed ? 'WARNING: server host key has changed' : 'Trust this server?',
      changed
        ? `The server presented a different key than last time.\n\nPreviously trusted: ${e.hostKey.known}\nPresented now:      ${e.hostKey.fingerprint}\n\nThis is expected if you rebuilt or reinstalled the VPS. If you did not, someone may be intercepting the connection — do not continue.`
        : `First connection to this server. Its host key fingerprint is:\n\n${e.hostKey.fingerprint}\n\nYou can compare it with the output of this command in the Vultr web console:\nssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`,
      { okLabel: changed ? 'Trust new key' : 'Trust & connect', danger: changed }
    );
    return ok ? connectTo(id, e.hostKey.fingerprint) : false;
  }
}

const target = (s) => (s.host ? `${s.username || 'root'}@${s.host}${Number(s.port) && Number(s.port) !== 22 ? `:${s.port}` : ''}` : 'No address yet');

/**
 * The server pill and its menu. getConn() is the current connection status; go() opens a
 * screen. Returns { el, render } - render() redraws the pill after the status changes.
 */
export function serverSwitcher({ getConn, go }) {
  const pill = h('button', { id: 'conn-pill', class: 'conn-pill', type: 'button', title: 'Switch server', 'aria-haspopup': 'menu', 'aria-expanded': 'false' });
  const menu = h('div', { class: 'server-menu hidden', role: 'menu', 'aria-label': 'Servers' });
  const wrap = h('div', { class: 'server-switch' }, pill, menu);

  function render() {
    const c = getConn();
    const name = c.name || (c.host ? `${c.username}@${c.host}` : '');
    pill.classList.toggle('online', !!c.connected);
    // Built with h() rather than replaceChildren(...), which would print a skipped part as "undefined"/"false".
    const parts = h(
      'span',
      null,
      icon('server', 14),
      h('span', { class: `dot ${c.connected ? 'ok' : c.connecting ? 'run' : ''}` }),
      h('span', { class: 'conn-text' }, c.connected || c.connecting ? name : 'Not connected'),
      c.name && c.connected && h('span', { class: 'conn-sub' }, `${c.username}@${c.host}`),
      c.connecting && h('span', { class: 'conn-sub' }, 'connecting…'),
      h('span', { class: 'conn-chev' }, icon('chevron', 12))
    );
    pill.replaceChildren(...parts.childNodes);
  }

  async function open() {
    let list;
    try {
      list = await api('servers:list');
    } catch (e) {
      return toast(e.message, 'error');
    }
    const c = getConn();
    const items = list.servers
      .filter((s) => s.host)
      .map((s) => {
        const isActive = s.id === list.active;
        const state = isActive && c.connected ? 'ok' : isActive && c.connecting ? 'run' : '';
        return h(
          'button',
          { type: 'button', class: 'server-option', role: 'menuitemradio', 'aria-checked': String(isActive), onclick: () => pick(s, isActive) },
          h('span', { class: `dot ${state}` }),
          h('span', { class: 'server-option-text' }, h('span', { class: 'server-option-label' }, s.label), h('span', { class: 'server-option-note mono' }, target(s))),
          h('span', { class: 'mode-check' }, icon('check', 14))
        );
      });
    menu.replaceChildren(
      ...(items.length ? items : [h('div', { class: 'server-empty muted' }, 'No servers saved yet.')]),
      h('div', { class: 'server-sep' }),
      h('button', { type: 'button', class: 'server-option action', role: 'menuitem', onclick: () => (close(), go('settings', false, { server: 'new' })) }, h('span', { class: 'server-plus' }, '+'), 'Add server…'),
      h('button', { type: 'button', class: 'server-option action', role: 'menuitem', onclick: () => (close(), go('settings', false, {})) }, icon('settings', 15), 'Manage servers')
    );
    menu.classList.remove('hidden');
    pill.setAttribute('aria-expanded', 'true');
    const first = menu.querySelector('.server-option[aria-checked="true"]') || menu.querySelector('.server-option');
    if (first) first.focus();
  }

  function close(refocus = false) {
    menu.classList.add('hidden');
    pill.setAttribute('aria-expanded', 'false');
    if (refocus) pill.focus();
  }

  async function pick(s, isActive) {
    close();
    const c = getConn();
    if (isActive && (c.connected || c.connecting)) return;
    try {
      await connectTo(isActive ? null : s.id);
    } catch (e) {
      toast(`${s.label}: ${e.message}`, 'error');
    }
  }

  pill.addEventListener('click', () => (menu.classList.contains('hidden') ? open() : close()));
  menu.addEventListener('keydown', (e) => {
    const list = [...menu.querySelectorAll('.server-option')];
    const i = list.indexOf(document.activeElement);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      list[(i + (e.key === 'ArrowDown' ? 1 : list.length - 1)) % list.length].focus();
    } else if (e.key === 'Escape' || e.key === 'Tab') {
      e.preventDefault();
      close(true);
    }
  });
  document.addEventListener('mousedown', (e) => {
    if (!menu.classList.contains('hidden') && !wrap.contains(e.target)) close();
  });
  render();
  return { el: wrap, render };
}
