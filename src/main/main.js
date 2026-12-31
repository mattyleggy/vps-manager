'use strict';
const { app, BrowserWindow, ipcMain, dialog, clipboard, shell, Menu, Tray, nativeImage } = require('electron');
const path = require('path');
const os = require('os');
const fs = require('fs');
const { StringDecoder } = require('string_decoder');

const store = require('./store');
const { theme } = require('./themes');
const { Ssh, ops, newOp, planning } = require('./ssh');
const { validate } = require('./schema');
const defineActions = require('./actions');
const createChat = require('./chat');
const createNginxAi = require('./nginx-ai');

// One copy at a time: starting the app again (Start menu, or a second login launch) brings
// the running window forward instead of opening another one.
if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

const ssh = new Ssh();
const platform = require('./remote/platform')(ssh);
const system = require('./remote/system')(ssh);
const files = require('./remote/files')(ssh);
const nginx = require('./remote/nginx')(ssh, platform);
const docker = require('./remote/docker')(ssh);
const github = require('./github')({
  token: () => store.githubToken(),
  // Without a token, the SSH key this app connects with can at least name the GitHub account.
  sshIdentity: () => {
    const c = store.connection();
    if (c.authType === 'password') return null;
    return require('./github-ssh').whoami({ authType: c.authType, keyPath: c.keyPath || defaultKeyPath(), passphrase: store.secret() });
  },
});
// The server's own public IP (for webhooks and DNS), unless the active server has one set in Settings.
const address = require('./remote/address')(ssh, { override: () => store.connection().publicIp });
const deploy = require('./remote/deploy')(ssh, nginx, github, address);
const activity = require('./remote/activity')(ssh);
const detect = require('./remote/detect')(ssh, nginx, deploy);
const vultr = require('./vultr')({ key: () => store.vultrKey() });
const security = require('./remote/security')(ssh);
const osv = require('./osv')();
const releases = require('./releases')();
const traffic = require('./remote/traffic')(ssh, nginx, platform);
const geoip = require('./geoip')({ file: () => path.join(app.getPath('userData'), 'geoip-cache.json') });

let win = null;
let tray = null;
const send = (channel, data) => {
  if (win && !win.isDestroyed()) win.webContents.send(channel, data);
};

// ---- streamed jobs: long commands whose output is shown live in the UI ----
const JOB_OUTPUT_LIMIT = 200000;
let jobSeq = 0;
async function job(title, fn) {
  // While a plan is being drawn up nothing really runs, so there is nothing to show.
  if (planning()) return { code: await fn(() => {}), output: '' };
  const id = ++jobSeq;
  let output = '';
  send('job', { id, type: 'start', title });
  const onData = (text) => {
    output = (output + text).slice(-JOB_OUTPUT_LIMIT);
    send('job', { id, type: 'data', text });
  };
  try {
    const code = await fn(onData);
    send('job', { id, type: 'end', code });
    return { code, output };
  } catch (e) {
    onData(`\n${e.message}\n`);
    send('job', { id, type: 'end', code: -1 });
    return { code: -1, output };
  }
}
const shellJob = (title, cmd, { read = false, what } = {}) =>
  job(title, async (onData) => {
    onData(`$ ${title}\n`);
    return (await ssh.exec(cmd, { sudo: true, onData, read, what: what || title })).code;
  });

// ---- actions: everything the app can do on the server (see actions.js) ----
const actions = defineActions({ ssh, store, system, nginx, docker, deploy, github, vultr, activity, detect, security, osv, releases, traffic, geoip, address, shellJob, job, platform });
const actionsById = new Map(actions.map((a) => [a.id, a]));

// ---- review before apply ----
// An action marked `change` is first run in plan mode (see ssh.js), the recorded commands are
// shown to the user, and only an explicit approval runs them. The SSH layer refuses any
// unreviewed change, so an action that forgets the flag fails safe.
let reviewSeq = 0;
let progressSeq = 0;
const reviews = new Map();
// A review requested by the assistant carries the id of the tool call that proposed it
// (`chat`), so the UI asks about it inside the assistant panel rather than in a dialog.
function askReview(plan, chatCall) {
  return new Promise((resolve) => {
    const id = ++reviewSeq;
    reviews.set(id, { resolve, chat: !!chatCall });
    send('review', { id, chat: chatCall || null, ...plan });
  });
}
ipcMain.on('review:reply', (_e, id, approved) => {
  const pending = reviews.get(id);
  reviews.delete(id);
  if (pending) pending.resolve(approved === true);
});
/** Stop / New chat: a question the assistant is still waiting on counts as "don't run". */
function cancelChatReviews(all = false) {
  for (const [id, pending] of reviews) {
    if (!pending.chat && !all) continue;
    reviews.delete(id);
    pending.resolve(false);
  }
}

async function reviewed(action, input, origin) {
  const op = newOp();
  await ops.run(op, () => action.run(input)); // plan: reads run, changes are only recorded
  // The plan was made on this connection; ssh.js refuses to apply it on any other (another server).
  op.session = ssh.session;
  if (!op.steps.length) return { ok: true, data: await action.run(input) }; // turned out to be read-only
  const meta = await action.review(input);
  const approved = await askReview({
    title: meta.title,
    detail: meta.detail || '',
    danger: !!meta.danger,
    target: `${ssh.info.username}@${ssh.info.host}`,
    user: ssh.info.username,
    steps: op.steps,
  }, origin.chat);
  if (!approved) return { ok: false, cancelled: true, error: 'Cancelled' };
  op.mode = 'apply';
  // A change the assistant proposed streams its output into the assistant panel, on the step
  // that proposed it. Chunks are batched so a chatty command doesn't flood IPC.
  let flushLog = null;
  if (origin.chat) {
    let pending = '';
    let timer = null;
    flushLog = () => {
      clearTimeout(timer);
      timer = null;
      if (pending) send('chat', { type: 'log', id: origin.chat, text: pending });
      pending = '';
    };
    op.onOutput = (text) => {
      pending += text;
      if (!timer) timer = setTimeout(flushLog, 60);
    };
  }
  try {
    return await applyReviewed(action, input, op, meta);
  } finally {
    if (flushLog) flushLog();
  }
}

async function applyReviewed(action, input, op, meta) {
  if (!action.progress) return { ok: true, data: await ops.run(op, () => action.run(input)) };

  // Multi-step actions show each approved step as it runs, finishes or fails.
  const id = ++progressSeq;
  send('progress', { id, type: 'start', title: meta.title, steps: op.steps.map((s) => ({ what: s.what || 'Run command', via: s.via || null })) });
  op.onStep = (index, state, code) => send('progress', { id, type: 'step', index, state, code });
  try {
    const data = await ops.run(op, () => action.run(input));
    // A streamed job reports failure through its exit code rather than by throwing.
    send('progress', { id, type: 'end', ok: !(data && typeof data.code === 'number' && data.code !== 0) });
    return { ok: true, data };
  } catch (e) {
    send('progress', { id, type: 'end', ok: false, error: e.message || String(e) });
    throw e;
  }
}

/**
 * The single entry point for running an action, used by both the UI and the AI chat.
 * Resolves { ok: true, data } or { ok: false, cancelled: true } (user declined the review);
 * throws on invalid input or failure.
 */
async function runAction(id, input, origin = {}) {
  const action = actionsById.get(id);
  if (!action) throw new Error(`Unknown action ${id}`);
  const data = input == null ? {} : input;
  const problem = validate(action.input, data);
  if (problem) throw new Error(`Invalid input for ${id}: ${problem}`);
  if (!ssh.connected) throw new Error('Not connected to the server');
  return action.change ? reviewed(action, data, origin) : { ok: true, data: await action.run(data) };
}

// Saved conversations (see chats.js); currentChat is the one the panel is showing, once saved.
const chats = require('./chats')(() => path.join(app.getPath('userData'), 'chats'));
let currentChat = null;

const chat = createChat({
  actions,
  runAction,
  emit: (event) => send('chat', event),
  apiKey: () => store.aiKey(),
  serverLabel: () => (ssh.info ? `${ssh.info.username}@${ssh.info.host}` : null),
  serverOs: async () => (await platform.info()).name,
  basic: () => !!(ssh.info && ssh.info.basic),
});

// The config editor's "write it with AI": produces text only, which the user then saves (and reviews) as usual.
const nginxAi = createNginxAi({
  client: createChat.client,
  describeError: createChat.describeError,
  apiKey: () => store.aiKey(),
  emit: (event) => send('nginx-gen', event),
  listSites: async () => (await nginx.list()).sites || [],
});

function defaultKeyPath() {
  for (const n of ['id_ed25519', 'id_rsa', 'id_ecdsa']) {
    const p = path.join(os.homedir(), '.ssh', n);
    if (fs.existsSync(p)) return p;
  }
  return '';
}

async function connStatus() {
  const c = store.connection();
  const server = { serverId: c.id, name: c.name || '' };
  if (!ssh.connected) return { connected: false, connecting: connecting === c.id, ...server, host: c.host, username: c.username };
  return { connected: true, ...ssh.info, sudoOk: ssh.info.sudoOk };
}

/**
 * Everything tied to the connection being left: reviews still waiting for an answer were
 * planned on that server, so they are cancelled, and the assistant's conversation is about
 * that server, so a new one starts (the old one stays in its saved chats).
 */
function leaveServer() {
  cancelChatReviews(true);
  chat.stop();
  chat.reset();
  currentChat = null;
  send('chat', { type: 'reset' });
}

/**
 * A "basic" server gets the assistant, files, Docker, nginx sites and the server's own health,
 * but none of the GitHub deploy, deploy agent or Vultr parts. Set per server in Settings; left on
 * automatic, AlmaLinux and CentOS servers are basic and Ubuntu ones are not.
 */
async function isBasic(c) {
  if (c.profile === 'basic' || c.profile === 'full') return c.profile === 'basic';
  return (await platform.info()).family === 'rhel';
}

let connecting = null; // id of the server a connect is under way to
async function connect(id, acceptFingerprint) {
  if (id && id !== store.connection().id) {
    leaveServer();
    ssh.disconnect();
    store.setActive(id);
  }
  const c = store.connection();
  if (!c.host) throw new Error('Enter the server address first');
  const cfg = { ...c, keyPath: c.keyPath || defaultKeyPath(), secret: store.secret(c.id) };
  const hostId = store.hostKeyId(c);
  connecting = c.id;
  send('conn', await connStatus());
  try {
    const info = await ssh.connect(cfg, { known: store.get().hostKeys[hostId], accept: acceptFingerprint });
    store.setHostKey(hostId, info.fingerprint);
    info.serverId = c.id;
    info.name = c.name || '';
    info.sudoOk = info.isRoot || (await ssh.exec('sudo -n true', { read: true })).code === 0;
    info.basic = await isBasic(c);
  } finally {
    if (connecting === c.id) connecting = null;
    send('conn', await connStatus());
  }
  return connStatus();
}

// ---- local handlers: things that concern this PC or the app itself, not the server ----
const handlers = {
  'settings:get': () => {
    const s = store.getPublic();
    if (!s.connection.keyPath) s.connection.keyPath = defaultKeyPath();
    return s;
  },
  'settings:save': async (patch) => {
    store.update(patch);
    if (patch && patch.app) syncLoginItem();
    if (patch && patch.theme) applyWindowTheme();
    // The connected server's own settings changed: what the app offers on it may have too.
    if (patch && patch.connection && ssh.connected && ssh.info.serverId === store.connection().id) {
      const basic = await isBasic(store.connection());
      if (ssh.info && basic !== !!ssh.info.basic) {
        ssh.info.basic = basic;
        send('conn', await connStatus());
      }
    }
  },
  // The Files screen: read-only, and not assistant tools (see remote/files.js).
  'files:list': ({ path } = {}) => files.list(path),
  'files:read': ({ path } = {}) => files.read(path),
  /** Sites pinned to the menu, per server: [{ name, kind }]. */
  'pins:get': () => store.pins(store.hostKeyId(store.connection())),
  'pins:toggle': ({ name, kind = 'site' } = {}) => store.togglePin(store.hostKeyId(store.connection()), { name, kind }),

  // ---- several servers: the list, and switching the app's one connection between them ----
  'servers:list': () => store.servers(),
  /** The connected server's public IP and where it came from (Settings, its interfaces, its outgoing address). */
  'server:address': () => address.info(),
  'servers:add': (fields) => store.addServer(fields || {}),
  'servers:clone': ({ id } = {}) => store.cloneServer(String(id || '')),
  'servers:remove': async ({ id } = {}) => {
    if (id === store.connection().id) {
      leaveServer();
      ssh.disconnect();
    }
    store.removeServer(id);
    send('conn', await connStatus());
  },
  /** Make another saved server the active one and connect to it (host key checks as for conn:connect). */
  'servers:switch': ({ id, acceptFingerprint } = {}) => connect(String(id || ''), acceptFingerprint),
  'conn:status': connStatus,
  'conn:pickKey': async () => {
    const r = await dialog.showOpenDialog(win, {
      title: 'Select SSH private key',
      defaultPath: path.join(os.homedir(), '.ssh'),
      properties: ['openFile', 'showHiddenFiles'],
    });
    return r.canceled ? null : r.filePaths[0];
  },
  'conn:connect': ({ acceptFingerprint } = {}) => connect(null, acceptFingerprint),
  'conn:disconnect': () => ssh.disconnect(),
  'conn:forgetHostKey': ({ id } = {}) => store.forgetHostKey(store.hostKeyId(store.server(id))),

  'chat:send': ({ text, mode }) => chat.send(String(text || ''), { mode: mode === 'server' ? 'server' : 'agent' }),
  'chat:stop': () => {
    chat.stop();
    cancelChatReviews();
  },
  'chat:reset': () => {
    chat.reset();
    cancelChatReviews();
    currentChat = null;
  },
  /** Saved conversations, newest first: [{ id, title, server, updatedAt }]. */
  'chat:list': () => chats.list(),
  /** Reopen a saved conversation: returns its transcript, and the model continues with its context. */
  'chat:open': ({ id } = {}) => {
    const c = chats.read(id);
    chat.load(c.messages);
    cancelChatReviews();
    currentChat = { id: c.id, createdAt: c.createdAt, title: c.title };
    return { id: c.id, title: c.title, mode: c.mode, items: Array.isArray(c.items) ? c.items : [] };
  },
  /** Called by the panel after each turn with its transcript; the model history is added here. */
  'chat:save': ({ items, mode } = {}) => {
    if (!Array.isArray(items) || !items.length || !chat.history.length) return currentChat && currentChat.id;
    const first = items.find((i) => i && i.kind === 'user');
    const title = (currentChat && currentChat.title) || (first ? String(first.text).replace(/\s+/g, ' ').trim().slice(0, 80) : 'Chat');
    const saved = chats.write({
      ...(currentChat || {}),
      title,
      server: ssh.info ? `${ssh.info.username}@${ssh.info.host}` : '',
      mode: mode === 'server' ? 'server' : 'agent',
      messages: chat.history,
      items,
    });
    currentChat = { id: saved.id, createdAt: saved.createdAt, title };
    return saved.id;
  },
  'chat:delete': ({ id } = {}) => {
    chats.remove(id);
    if (currentChat && currentChat.id === id) currentChat = null;
  },

  'nginx:generate': (input) => {
    if (!ssh.connected) throw new Error('Not connected to the server');
    return nginxAi.generate(input || {});
  },
  'nginx:generateStop': () => nginxAi.stop(),
  /** The Monaco editor's web worker script, whose file name carries a content hash. */
  'monaco:worker': () => {
    const dir = path.join(__dirname, '..', '..', 'node_modules', 'monaco-editor', 'min', 'vs', 'assets');
    const file = fs.readdirSync(dir).find((n) => /^editor\.worker-[\w-]+\.js$/.test(n));
    return file ? `vs/assets/${file}` : null;
  },

  // ---- terminal panel: an interactive shell on the server ----
  'term:open': async ({ cols, rows } = {}) => {
    const size = (n, d) => Math.min(1000, Math.max(2, Math.trunc(Number(n)) || d));
    const stream = await ssh.shell({ cols: size(cols, 80), rows: size(rows, 24) });
    const id = ++termSeq;
    terms.set(id, stream);
    const decoder = new StringDecoder('utf8');
    const out = (d) => send('term', { id, type: 'data', data: decoder.write(d) });
    stream.on('data', out);
    stream.stderr.on('data', out);
    stream.on('close', () => {
      terms.delete(id);
      send('term', { id, type: 'exit' });
    });
    return { id, target: `${ssh.info.username}@${ssh.info.host}` };
  },
  'term:resize': ({ id, cols, rows } = {}) => {
    const t = terms.get(id);
    if (t) t.setWindow(Math.max(2, Math.trunc(rows) || 24), Math.max(2, Math.trunc(cols) || 80), 0, 0);
  },
  'term:close': ({ id } = {}) => {
    const t = terms.get(id);
    if (t) t.close();
  },

  'clipboard:write': (text) => clipboard.writeText(String(text)),
  'activity:count': (n) => setActiveCount(Math.max(0, Math.trunc(Number(n)) || 0)),
  /** The count badge on the taskbar button, drawn by the page (it has a canvas; this process has none). */
  'taskbar:overlay': ({ count, png }) => {
    if (!win || win.isDestroyed() || count !== activeCount || !count) return;
    if (!/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(String(png))) throw new Error('Expected a PNG data URL');
    win.setOverlayIcon(nativeImage.createFromDataURL(png), `${count} deploying`);
  },
  'open:external': (url) => {
    if (!/^https:\/\//.test(url)) throw new Error('Only https links can be opened');
    return shell.openExternal(url);
  },
};

const terms = new Map(); // id -> ssh2 shell channel
let termSeq = 0;
ipcMain.on('term:write', (_e, id, data) => {
  const t = terms.get(id);
  if (t && typeof data === 'string') t.write(data);
});

ipcMain.handle('rpc', async (_event, channel, payload) => {
  try {
    if (actionsById.has(channel)) return await runAction(channel, payload);
    const fn = handlers[channel];
    if (!fn) return { ok: false, error: `Unknown channel ${channel}` };
    return { ok: true, data: await fn(payload) };
  } catch (e) {
    return { ok: false, error: e.message || String(e), hostKey: e.hostKey };
  }
});

ssh.on('closed', async () => {
  send('conn', await connStatus());
  setActiveCount(0);
});

// ---- deploys in progress: the menu count and the app's taskbar button ----
// Polled here rather than in the page, so it keeps going while the window is minimised or
// hidden (when the taskbar is all there is to look at). The "Deployments" screen refreshes
// faster and reports its own count, which resets this poll's clock.
const ACTIVITY_POLL_MS = 10000;
let activeCount = 0;
let countAt = 0;
function setActiveCount(n) {
  countAt = Date.now();
  if (n === activeCount) return;
  activeCount = n;
  send('activity', { count: n });
  if (!win || win.isDestroyed()) return;
  // Windows: an animated (indeterminate) progress bar across the taskbar button.
  win.setProgressBar(n ? 1 : -1, { mode: n ? 'indeterminate' : 'none' });
  win.setTitle(n ? `VPS Manager — ${n} deploying` : 'VPS Manager');
  if (tray) tray.setToolTip(win.getTitle());
  if (!n) win.setOverlayIcon(null, '');
}
(async function pollActivity() {
  // A basic server has no Deployments screen to count for.
  if (ssh.connected && !ssh.info.basic && Date.now() - countAt > ACTIVITY_POLL_MS - 1000) {
    try {
      setActiveCount((await activity.list()).active.length);
    } catch {
      // Keep the last count; the screen itself shows errors.
    }
  }
  setTimeout(pollActivity, ACTIVITY_POLL_MS);
})();

// ---- the app on this PC: start with Windows, tray icon, close to tray ----
// Launches made by Windows at sign-in carry this flag, so only those start hidden; opening
// the app yourself always shows the window.
const HIDDEN_ARG = '--hidden';
let quitting = false;

/** Register (or remove) the app in Windows' startup list to match the settings. */
function syncLoginItem() {
  const { startWithWindows, startHidden } = store.get().app;
  // Run from source (npm start), Windows has to be told which folder electron.exe should open.
  const args = [...(app.isPackaged ? [] : [app.getAppPath()]), ...(startHidden ? [HIDDEN_ARG] : [])];
  app.setLoginItemSettings({ openAtLogin: startWithWindows, path: process.execPath, args });
}

function showWindow() {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function createTray() {
  const icon = nativeImage.createFromPath(path.join(__dirname, 'tray.png'));
  tray = new Tray(icon);
  tray.setToolTip('VPS Manager');
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Open VPS Manager', click: showWindow },
      { type: 'separator' },
      {
        label: 'Quit',
        click: () => {
          quitting = true;
          app.quit();
        },
      },
    ])
  );
  tray.on('click', showWindow);
}

/** The page restyles itself; the native window buttons over its top bar have to be told. */
function applyWindowTheme() {
  if (!win || win.isDestroyed()) return;
  const t = theme(store.get().theme);
  win.setTitleBarOverlay(t.bar);
  win.setBackgroundColor(t.frame);
}

function createWindow() {
  const look = theme(store.get().theme);
  const startHidden = store.get().app.startHidden && process.argv.includes(HIDDEN_ARG);
  win = new BrowserWindow({
    show: !startHidden,
    width: 1280,
    height: 860,
    minWidth: 980,
    minHeight: 620,
    backgroundColor: look.frame,
    title: 'VPS Manager',
    icon: path.join(__dirname, '..', '..', 'build', 'icon.png'),
    // No native title bar: the app draws its own top bar (#titlebar) and Windows overlays
    // just the minimise / maximise / close buttons on its right-hand end.
    titleBarStyle: 'hidden',
    titleBarOverlay: look.bar,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  Menu.setApplicationMenu(null);
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'), { query: { theme: look.id } });
  // The UI is local-only: never navigate away or open child windows.
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  // Links in the config editor's help (the nginx documentation) open in the user's browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\/nginx\.org\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('before-input-event', (_e, input) => {
    if (input.type === 'keyDown' && input.key === 'F12') win.webContents.toggleDevTools();
  });
  // Closing the window keeps the app (and its deploy watch) running in the tray.
  win.on('close', (e) => {
    if (quitting || !store.get().app.closeToTray) return;
    e.preventDefault();
    win.hide();
  });
}

app.on('second-instance', showWindow);
app.on('before-quit', () => {
  quitting = true;
});
app.whenReady().then(() => {
  createTray();
  createWindow();
  // From source the startup entry is only written when the setting is saved, so running
  // `npm start` doesn't quietly add a development copy to Windows startup.
  if (app.isPackaged) syncLoginItem();
});
app.on('window-all-closed', () => {
  ssh.disconnect();
  app.quit();
});
