import { h, api, act, button, badge, confirm, field, input, select, pageHead, load, toast } from '../ui.js';
import { connectTo } from '../servers.js';
import { THEME_EVENT } from '../editor-colors.js';

const target = (x) => `${x.username || 'root'}@${x.host}${Number(x.port) && Number(x.port) !== 22 ? `:${x.port}` : ''}`;

/** The saved servers: which one is active, and switching, editing or removing each. */
function serverList(s, ctx, editingId) {
  const saved = s.servers.filter((x) => x.host);
  const rows = saved.map((x) => {
    const isActive = x.id === s.activeServer;
    const online = isActive && ctx.conn.connected;
    return h(
      'div',
      { class: `server-row ${x.id === editingId ? 'editing' : ''}` },
      h('span', { class: `dot ${online ? 'ok' : ''}` }),
      h('div', { class: 'server-row-text' }, h('div', { class: 'server-row-name' }, x.label), h('div', { class: 'muted mono' }, target(x))),
      online ? badge('Connected', 'ok') : isActive ? badge('Active') : null,
      h('span', { class: 'spacer' }),
      !online && button(isActive ? 'Connect' : 'Switch to', (b) => act(b, () => connectTo(isActive ? null : x.id)), 'small'),
      x.id !== editingId && button('Edit', () => ctx.go('settings', false, { server: x.id }), 'small ghost'),
      button(
        'Duplicate',
        (b) =>
          act(b, () => api('servers:clone', { id: x.id }), `Copied ${x.label}: change the address and save`).then((copy) => copy && ctx.go('settings', false, { server: copy.id })),
        'small ghost'
      ),
      button(
        'Remove',
        async (b) => {
          const ok = await confirm(`Remove ${x.label}?`, `${target(x)} is removed from this app, with its saved passphrase/password.${isActive && ctx.conn.connected ? ' The app disconnects from it now.' : ''} Nothing on the server changes.`, { okLabel: 'Remove', danger: true });
          if (ok) act(b, () => api('servers:remove', { id: x.id }), 'Server removed').then(() => ctx.go('settings', false, {}));
        },
        'small ghost'
      )
    );
  });
  return h(
    'div',
    { class: 'card' },
    h('div', { class: 'section-head' }, h('h2', null, 'Servers'), h('span', { class: 'spacer' }), button('Add server', () => ctx.go('settings', false, { server: 'new' }), 'small')),
    rows.length ? h('div', { class: 'server-rows' }, rows) : h('div', { class: 'muted' }, 'No servers yet. Fill in the connection below to add your first.'),
    rows.length > 1 && h('div', { class: 'hint muted section' }, 'The app is connected to one server at a time. Switch from here or from the server pill in the top bar.')
  );
}

/** One option per theme, each with a small drawing in its colours. Picking one applies it at once. */
function themePicker(s) {
  const pick = async (id, box) => {
    const before = document.documentElement.dataset.theme;
    const show = (theme) => {
      document.documentElement.dataset.theme = theme;
      window.dispatchEvent(new Event(THEME_EVENT));
    };
    show(id);
    try {
      await api('settings:save', { theme: id });
    } catch (e) {
      show(before);
      box.checked = false;
      toast(e.message, 'error');
    }
  };
  return h(
    'div',
    { class: 'themes', role: 'radiogroup', 'aria-label': 'Theme' },
    s.themes.map((t) => {
      const box = h('input', { type: 'radio', name: 'theme', value: t.id, checked: t.id === s.theme });
      box.addEventListener('change', () => pick(t.id, box));
      const [page, panel, accent, ink] = t.swatch;
      return h(
        'label',
        { class: 'theme-option' },
        box,
        h('span', { class: `theme-swatch swatch-${t.id}`, style: `--p:${page};--q:${panel};--a:${accent};--i:${ink}`, 'aria-hidden': 'true' }, h('i'), h('i'), h('i'), h('i')),
        h('span', { class: 'theme-name' }, t.name),
        h('span', { class: 'hint muted' }, t.note)
      );
    })
  );
}

export function render(root, ctx) {
  root.append(pageHead('Settings'));
  load(root, async () => {
    const s = await api('settings:get');
    // Which server the connection form edits: a new one, the one picked under Servers, or the active one.
    const isNew = ctx.params.server === 'new';
    const c = isNew ? { id: null, name: '', host: '', port: 22, username: 'root', authType: 'key', keyPath: s.connection.keyPath, hasSecret: false } : s.servers.find((x) => x.id === ctx.params.server) || s.connection;
    const isActive = !isNew && c.id === s.activeServer;
    const name = input({ value: c.name || '', placeholder: 'Production, Staging, client-a…' });
    const host = input({ value: c.host, placeholder: '203.0.113.10 or server.example.com' });
    const port = input({ value: String(c.port || 22) });
    const user = input({ value: c.username || 'root' });
    const publicIp = input({ value: c.publicIp || '', placeholder: isActive && ctx.conn.connected ? 'Working it out…' : 'Worked out once connected' });
    const publicIpHint = h('span', null, 'Where GitHub webhooks and DNS records point. Leave blank to use the address the server itself reports; set it when SSH reaches the server through another address or a forwarded port.');
    // Show what was detected for the connected server, as the placeholder.
    if (isActive && ctx.conn.connected) {
      api('server:address')
        .then((a) => {
          const detected = a.source === 'settings' ? null : a.ip;
          publicIp.placeholder = detected ? `${detected} (detected)` : 'Could not be detected: enter it';
        })
        .catch(() => (publicIp.placeholder = ''));
    }
    const profile = select([['auto', 'Automatic: everything on Ubuntu, basic on AlmaLinux and CentOS'], ['full', 'Everything'], ['basic', 'Basic: no GitHub deploys, auto-deploy or Vultr']], c.profile || 'auto');
    const auth = select([['key', 'Private key file'], ['agent', 'Windows OpenSSH agent'], ['password', 'Password']], c.authType || 'key');
    const keyPath = input({ value: c.keyPath || '', placeholder: 'C:\\Users\\you\\.ssh\\id_ed25519' });
    const secret = h('input', { type: 'password', autocomplete: 'off', placeholder: c.hasSecret ? '(saved — leave blank to keep)' : '' });
    const keyField = field('Private key', h('div', { class: 'row' }, h('div', { class: 'spacer' }, keyPath), button('Browse…', async () => {
      const p = await api('conn:pickKey');
      if (p) keyPath.value = p;
    })));
    const secretLabel = h('label', null, '');
    const secretField = h('div', { class: 'field' }, secretLabel, secret, h('div', { class: 'hint' }, 'Stored encrypted with Windows data protection, readable only by your Windows account.'));
    const sync = () => {
      keyField.classList.toggle('hidden', auth.value !== 'key');
      secretField.classList.toggle('hidden', auth.value === 'agent');
      secretLabel.textContent = auth.value === 'password' ? 'Password' : 'Key passphrase (if the key has one)';
    };
    auth.addEventListener('change', sync);
    sync();

    /** Save the form; resolves the server's id (a new server is added to the list). */
    const saveConn = async () => {
      const fields = { name: name.value.trim(), publicIp: publicIp.value.trim(), host: host.value.trim(), port: port.value.trim() || 22, username: user.value.trim() || 'root', authType: auth.value, keyPath: keyPath.value.trim(), profile: profile.value };
      if (!fields.host) throw new Error('Enter the server address first');
      if (secret.value) fields.secret = secret.value;
      if (isNew) return (await api('servers:add', fields)).id;
      await api('settings:save', { connection: { ...fields, id: c.id } });
      return c.id;
    };
    const email = input({ value: s.certEmail || '', placeholder: 'you@example.com' });
    const ghToken = h('input', { type: 'password', autocomplete: 'off', placeholder: s.github.hasToken ? '(saved — leave blank to keep)' : 'github_pat_…' });
    const vultrKey = h('input', { type: 'password', autocomplete: 'off', placeholder: s.vultr.hasKey ? '(saved — leave blank to keep)' : 'Vultr API key' });
    const aiKey = h('input', { type: 'password', autocomplete: 'off', placeholder: s.ai.hasKey ? '(saved — leave blank to keep)' : 'sk-ant-…' });
    const known = !isNew && s.hostKeys[`${c.host}:${c.port || 22}`];
    const label = isNew ? 'New server' : c.label;

    // App behaviour on this PC: each box saves as soon as it's ticked.
    const flag = (key, label, hint) => {
      const box = h('input', { type: 'checkbox', id: `app-${key}`, checked: s.app[key] });
      box.addEventListener('change', () => {
        sync2();
        act(null, () => api('settings:save', { app: { [key]: box.checked } }), 'Saved');
      });
      return { box, el: h('div', { class: 'app-flag' }, h('label', { class: 'check', for: `app-${key}` }, box, label), h('div', { class: 'hint muted' }, hint)) };
    };
    const startWin = flag('startWithWindows', 'Start with Windows', 'Opens VPS Manager when you sign in to Windows.');
    const startHidden = flag('startHidden', 'Start minimised to the tray', 'When started by Windows, stay in the notification area instead of opening the window. Opening the app yourself always shows it.');
    const closeTray = flag('closeToTray', 'Closing the window keeps it running in the tray', 'The deploy count on the tray icon keeps updating. Use Quit in the tray icon’s menu to exit.');
    const sync2 = () => (startHidden.box.disabled = !startWin.box.checked);
    sync2();

    return [
      serverList(s, ctx, isNew ? null : c.id),
      h(
        'div',
        { class: 'card section' },
        h(
          'div',
          { class: 'section-head' },
          h('h2', null, isNew ? 'Add a server' : `Connection: ${label}`),
          isActive && ctx.conn.connected ? badge(`Connected as ${ctx.conn.username}`, 'ok') : isActive ? badge('Not connected') : !isNew && badge('Not active')
        ),
        field('Name', name, 'Optional. Shown in the top bar instead of the address, so servers are easy to tell apart.'),
        h('div', { class: 'field-row' }, field('Server address', host, 'Your VPS IP or hostname.'), field('SSH port', port), field('User', user, 'root, or a user with passwordless sudo.')),
        field('Public IP (optional)', publicIp, publicIpHint),
        field('What to show', profile, 'A basic server keeps the assistant, Files, Docker, nginx sites and the server’s own health, and leaves out Deployments, Auto-deploy, DNS, the Vultr instance and Launch from GitHub (and the assistant’s tools for them).'),
        field('Authentication', auth),
        keyField,
        secretField,
        h(
          'div',
          { class: 'row' },
          button(
            isActive && ctx.conn.connected ? 'Save & reconnect' : isActive || isNew ? 'Save & connect' : 'Save & switch to it',
            (b) =>
              act(b, async () => {
                const id = await saveConn();
                let ok = false;
                try {
                  ok = await connectTo(isActive ? null : id);
                } finally {
                  // A new server is saved even if connecting fails: show it as saved, so it isn't added twice.
                  if (isNew && !ok) ctx.go('settings', false, { server: id });
                }
              }),
            'primary'
          ),
          !isActive && button('Save', (b) => act(b, saveConn, 'Saved').then((id) => id && ctx.go('settings', false, { server: id }))),
          isActive && ctx.conn.connected && button('Disconnect', () => api('conn:disconnect')),
          isNew && button('Cancel', () => ctx.go('settings', false, {}), 'ghost'),
          c.hasSecret && button('Forget saved passphrase/password', (b) => act(b, () => api('settings:save', { connection: { id: c.id, secret: '' } }), 'Removed').then(ctx.refresh), 'ghost'),
          known && button('Forget trusted host key', (b) => act(b, () => api('conn:forgetHostKey', { id: c.id }), 'Host key forgotten').then(ctx.refresh), 'ghost')
        ),
        known && h('div', { class: 'hint muted mono section' }, `Trusted host key: ${known}`)
      ),
      h('div', { class: 'card section appearance' }, h('div', { class: 'section-head' }, h('h2', null, 'Appearance')), themePicker(s)),
      h(
        'div',
        { class: 'card section' },
        h('div', { class: 'section-head' }, h('h2', null, "Let's Encrypt")),
        field('Email for certificates', email, "Used by certbot for expiry notices when you press “Get certificate” on a site."),
        button('Save', (b) => act(b, () => api('settings:save', { certEmail: email.value.trim() }), 'Saved'))
      ),
      h(
        'div',
        { class: 'card section' },
        h('div', { class: 'section-head' }, h('h2', null, 'GitHub'), s.github.hasToken ? badge('Token saved', 'ok') : badge('No token')),
        field(
          'GitHub token',
          ghToken,
          'Quickest: “Quick token” opens GitHub with a classic token already set up (the “repo” scope), so you only press Generate and paste it here. It can list all your repositories, private ones included, and add deploy keys and webhooks, but it has write access to every repo you own. For a tighter one use “Fine-grained token”, as described next.'
        ),
        field(
          'Fine-grained alternative',
          h('span'),
          'Lets “Add deploy key” and “Add webhook” on the Auto-deploy screen set up a repository for you. Create a fine-grained token, give it access to the repositories you deploy, and under Repository permissions set both Administration (for deploy keys) and Webhooks to “Read and write”. Stored encrypted with Windows data protection; sent only to api.github.com.'
        ),
        h(
          'div',
          { class: 'row' },
          button('Save token', (b) => act(b, () => (ghToken.value.trim() ? api('settings:save', { github: { token: ghToken.value.trim() } }) : Promise.reject(new Error('Paste a token first'))), 'GitHub token saved').then(ctx.refresh)),
          button('Quick token: all my repos ↗', () => api('open:external', 'https://github.com/settings/tokens/new?scopes=repo&description=VPS%20Manager'), 'primary'),
          button('Fine-grained token ↗', () => api('open:external', 'https://github.com/settings/personal-access-tokens/new')),
          s.github.hasToken && button('Remove saved token', (b) => act(b, () => api('settings:save', { github: { token: '' } }), 'Removed').then(ctx.refresh), 'ghost')
        )
      ),
      h(
        'div',
        { class: 'card section' },
        h('div', { class: 'section-head' }, h('h2', null, 'Vultr DNS'), s.vultr.hasKey ? badge('API key saved', 'ok') : s.vultr.fromEnv ? badge('Using VULTR_API_KEY', 'ok') : badge('No API key')),
        field(
          'Vultr API key',
          vultrKey,
          'Lets the DNS screen and “Point DNS here” manage the records of domains hosted on Vultr DNS. Create it in the Vultr portal under Account → API, and under Access Control there allow this PC’s public IP address, or Vultr rejects every request. The key can manage your whole Vultr account, not only DNS. Stored encrypted with Windows data protection; sent only to api.vultr.com.'
        ),
        h(
          'div',
          { class: 'row' },
          button('Save key', (b) => act(b, () => (vultrKey.value.trim() ? api('settings:save', { vultr: { key: vultrKey.value.trim() } }) : Promise.reject(new Error('Paste a key first'))), 'Vultr API key saved').then(ctx.refresh)),
          button('Vultr API settings ↗', () => api('open:external', 'https://my.vultr.com/settings/#settingsapi')),
          s.vultr.hasKey && button('Remove saved key', (b) => act(b, () => api('settings:save', { vultr: { key: '' } }), 'Removed').then(ctx.refresh), 'ghost')
        )
      ),
      h(
        'div',
        { class: 'card section' },
        h('div', { class: 'section-head' }, h('h2', null, 'AI assistant'), s.ai.hasKey ? badge('API key saved', 'ok') : badge('No API key')),
        field(
          'Anthropic API key',
          aiKey,
          'Used by the Assistant panel. Stored encrypted with Windows data protection. Create one at console.anthropic.com; usage is billed to that account. If left empty, the ANTHROPIC_API_KEY environment variable is used when set.'
        ),
        h(
          'div',
          { class: 'row' },
          button('Save key', (b) => act(b, () => (aiKey.value.trim() ? api('settings:save', { ai: { key: aiKey.value.trim() } }) : Promise.reject(new Error('Paste a key first'))), 'API key saved').then(ctx.refresh)),
          s.ai.hasKey && button('Remove saved key', (b) => act(b, () => api('settings:save', { ai: { key: '' } }), 'Removed').then(ctx.refresh), 'ghost')
        )
      ),
      h('div', { class: 'card section' }, h('div', { class: 'section-head' }, h('h2', null, 'Windows')), startWin.el, startHidden.el, closeTray.el),
    ];
  });
}
