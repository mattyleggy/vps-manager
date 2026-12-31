'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { app, safeStorage } = require('electron');
const { check } = require('./validate');
const themes = require('./themes');

// One entry per server the app can connect to; activeServer is the one it is (or will be) connected to.
const SERVER = { id: '', name: '', host: '', port: 22, username: 'root', authType: 'key', keyPath: '', secretEnc: '', publicIp: '', profile: 'auto' };
const SERVER_FIELDS = ['name', 'host', 'port', 'username', 'authType', 'keyPath', 'publicIp', 'profile'];
// What the app offers on a server: 'full' = everything; 'basic' = no GitHub deploys, deploy agent or
// Vultr screens (and none of their assistant tools); 'auto' = basic on AlmaLinux / CentOS, full on Ubuntu.
const PROFILES = ['auto', 'full', 'basic'];
const newId = () => crypto.randomBytes(6).toString('hex');
const newServer = (fields = {}) => ({ ...SERVER, ...fields, id: newId() });

const DEFAULTS = {
  servers: [],
  activeServer: '',
  hostKeys: {},
  // Sites pinned to the menu, per server (host:port) -> [{ name, kind }].
  pins: {},
  certEmail: '',
  theme: 'original',
  ai: { keyEnc: '' },
  github: { tokenEnc: '' },
  vultr: { keyEnc: '' },
  // How the app itself behaves on this PC (see main.js).
  app: { startWithWindows: true, startHidden: true, closeToTray: true },
};
const APP_FLAGS = Object.keys(DEFAULTS.app);

let cache = null;
const file = () => path.join(app.getPath('userData'), 'settings.json');

function load() {
  if (cache) return cache;
  try {
    const raw = JSON.parse(fs.readFileSync(file(), 'utf8'));
    // Settings from before there were several servers hold a single `connection`: it becomes the first server.
    let servers = Array.isArray(raw.servers) ? raw.servers.map((x) => ({ ...SERVER, ...x, id: String((x && x.id) || newId()) })) : [];
    if (!servers.length && raw.connection && raw.connection.host) servers = [newServer(raw.connection)];
    delete raw.connection;
    const activeServer = servers.some((x) => x.id === raw.activeServer) ? raw.activeServer : servers[0] ? servers[0].id : '';
    cache = { ...DEFAULTS, ...raw, servers, activeServer, ai: { ...DEFAULTS.ai, ...(raw.ai || {}) }, github: { ...DEFAULTS.github, ...(raw.github || {}) }, vultr: { ...DEFAULTS.vultr, ...(raw.vultr || {}) }, app: { ...DEFAULTS.app, ...(raw.app || {}) }, pins: { ...(raw.pins || {}) } };
  } catch {
    cache = JSON.parse(JSON.stringify(DEFAULTS));
  }
  return cache;
}

/** The active server's record; with none saved yet, a blank one is created (and becomes active). */
function active() {
  const s = load();
  let srv = s.servers.find((x) => x.id === s.activeServer);
  if (!srv) {
    srv = s.servers[0] || newServer();
    if (!s.servers.includes(srv)) s.servers.push(srv);
    s.activeServer = srv.id;
  }
  return srv;
}

function server(id) {
  const srv = id ? load().servers.find((x) => x.id === id) : active();
  if (!srv) throw new Error('That server is no longer in the list');
  return srv;
}

/** A server as the renderer may see it: never includes the secret itself. */
function publicServer(srv) {
  const { secretEnc, ...rest } = srv;
  return { ...rest, hasSecret: !!secretEnc, label: srv.name || (srv.host ? `${srv.username}@${srv.host}` : 'New server') };
}

/** fields.secret: undefined = keep, '' = clear, string = replace. */
function applyServer(srv, fields) {
  const { secret } = fields;
  for (const k of SERVER_FIELDS) if (fields[k] !== undefined) srv[k] = String(fields[k]).trim();
  srv.port = Number(srv.port) || 22;
  if (!['key', 'agent', 'password'].includes(srv.authType)) srv.authType = 'key';
  if (!PROFILES.includes(srv.profile)) srv.profile = 'auto';
  // Optional: the server's own public IPv4, for webhooks and DNS when SSH reaches it some other way.
  if (srv.publicIp && !require('net').isIPv4(srv.publicIp)) throw new Error(`Public IP must be an IPv4 address, not "${srv.publicIp}"`);
  if (secret !== undefined) srv.secretEnc = encrypt(secret);
}

function save() {
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  fs.writeFileSync(file(), JSON.stringify(cache, null, 2));
}

/** Secrets (key passphrase / password) are encrypted with the OS keychain (DPAPI on Windows). */
function encrypt(text) {
  if (!text) return '';
  if (!safeStorage.isEncryptionAvailable()) throw new Error('OS secret storage is unavailable; cannot save the secret');
  return safeStorage.encryptString(text).toString('base64');
}

function decrypt(enc) {
  if (!enc) return '';
  try {
    return safeStorage.decryptString(Buffer.from(enc, 'base64'));
  } catch {
    return '';
  }
}

module.exports = {
  get: () => load(),
  /** The active server's connection details (secret still encrypted; see secret()). */
  connection: () => active(),
  /** Settings as the renderer may see them: never includes the secret itself. */
  getPublic() {
    const s = load();
    const conn = active();
    return { connection: publicServer(conn), servers: s.servers.map(publicServer), activeServer: conn.id, certEmail: s.certEmail, theme: themes.theme(s.theme).id, themes: themes.list(), hostKeys: s.hostKeys, ai: { hasKey: !!s.ai.keyEnc }, github: { hasToken: !!s.github.tokenEnc }, vultr: { hasKey: !!s.vultr.keyEnc, fromEnv: !s.vultr.keyEnc && !!process.env.VULTR_API_KEY }, app: { ...s.app } };
  },
  /**
   * patch.connection: fields of the active server, or of patch.connection.id when given.
   * patch.connection.secret: undefined = keep, '' = clear, string = replace.
   */
  update(patch) {
    const s = load();
    if (patch.connection) applyServer(server(patch.connection.id), patch.connection);
    if (patch.certEmail !== undefined) s.certEmail = String(patch.certEmail).trim();
    if (patch.theme !== undefined && themes.isTheme(patch.theme)) s.theme = patch.theme;
    // patch.ai.key: '' = remove the saved Anthropic API key, string = replace it.
    if (patch.ai && patch.ai.key !== undefined) s.ai.keyEnc = encrypt(String(patch.ai.key).trim());
    if (patch.github && patch.github.token !== undefined) s.github.tokenEnc = encrypt(String(patch.github.token).trim());
    if (patch.vultr && patch.vultr.key !== undefined) s.vultr.keyEnc = encrypt(String(patch.vultr.key).trim());
    if (patch.app) for (const k of APP_FLAGS) if (typeof patch.app[k] === 'boolean') s.app[k] = patch.app[k];
    save();
  },
  /** Saved servers, as the renderer may see them, plus which one is active. */
  servers: () => ({ servers: load().servers.map(publicServer), active: active().id }),
  /** Add a server (not made active). Returns its public record. */
  addServer(fields = {}) {
    const s = load();
    const srv = newServer();
    applyServer(srv, fields);
    if (!srv.host) throw new Error('Enter the server address first');
    s.servers = s.servers.filter((x) => x.host); // drop the blank placeholder a fresh install starts with
    s.servers.push(srv);
    save();
    return publicServer(srv);
  },
  /**
   * Copy a saved server with everything needed to connect: user, port, auth type, key file and
   * the saved passphrase/password (the encrypted value is copied as is), but not its public IP.
   * Not made active.
   */
  cloneServer(id) {
    const s = load();
    const src = server(id);
    const base = src.name || src.host;
    const names = new Set(s.servers.map((x) => x.name));
    let name = `${base} (copy)`;
    for (let n = 2; names.has(name); n++) name = `${base} (copy ${n})`;
    // The public IP belongs to that one instance, so the copy works its own out.
    const srv = { ...src, id: newId(), name, publicIp: '' };
    s.servers.splice(s.servers.indexOf(src) + 1, 0, srv);
    save();
    return publicServer(srv);
  },
  removeServer(id) {
    const s = load();
    const srv = server(id);
    s.servers = s.servers.filter((x) => x !== srv);
    if (s.activeServer === id) s.activeServer = s.servers[0] ? s.servers[0].id : '';
    save();
  },
  setActive(id) {
    load().activeServer = server(id).id;
    save();
  },
  secret: (id) => decrypt(server(id).secretEnc),
  /** The saved Anthropic API key, or '' (the SDK then falls back to the environment). */
  aiKey: () => decrypt(load().ai.keyEnc),
  /** The saved GitHub token, else the GITHUB_TOKEN / GH_TOKEN environment variable, else ''. */
  githubToken: () => decrypt(load().github.tokenEnc) || process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '',
  /** The saved Vultr API key, else the VULTR_API_KEY environment variable, else ''. */
  vultrKey: () => decrypt(load().vultr.keyEnc) || process.env.VULTR_API_KEY || '',
  pins: (id) => (load().pins[id] || []).map((p) => ({ ...p })),
  /** Pin a site to the menu, or unpin it if it already is. Returns the new list. */
  togglePin(id, { name, kind = 'site' }) {
    check('siteName', name);
    if (!['site', 'conf.d'].includes(kind)) throw new Error(`Unknown config kind "${kind}"`);
    const s = load();
    const list = s.pins[id] || [];
    const i = list.findIndex((p) => p.name === name && p.kind === kind);
    if (i >= 0) list.splice(i, 1);
    else list.push({ name, kind });
    if (list.length) s.pins[id] = list;
    else delete s.pins[id];
    save();
    return list.map((p) => ({ ...p }));
  },
  /** A saved server's full record (null = the active one). */
  server: (id) => server(id),
  hostKeyId: (c) => `${c.host}:${Number(c.port) || 22}`,
  setHostKey(id, fp) {
    load().hostKeys[id] = fp;
    save();
  },
  forgetHostKey(id) {
    delete load().hostKeys[id];
    save();
  },
};
