// End-to-end test of the real app (main process, IPC, UI) with two things faked:
//   - the SSH server: records every command it is asked to run and answers reads with canned data
//   - the Anthropic client: a scripted model that asks for specific tool calls
//   - the GitHub and Vultr APIs: fetch() is replaced and records the requests it receives
// It clicks real buttons and checks that nothing changes the "server" without an approved review.
//
//   npm run test:e2e
const { app, BrowserWindow } = require('electron');
const { EventEmitter } = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');

app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'vpsm-e2e-')));
const src = (p) => path.join(__dirname, '..', '..', 'src', 'main', p);

// ---------------------------------------------------------------- fake server
const AGENT_VERSION = /^VERSION = "([^"]+)"/m.exec(fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'agent', 'deploy-agent.py'), 'utf8'))[1];
const READS = {
  system: { hostname: 'test-host', os: 'Ubuntu 24.04 LTS', kernel: '6.8', uptime: 5000, load: [0.1, 0.1, 0.1], cpus: 2, mem: { total: 4e9, available: 2e9 }, disk: { total: 1e11, used: 5e10, free: 5e10 }, rebootRequired: false, services: { nginx: 'active', docker: 'active', 'deploy-agent': 'inactive', ufw: 'active' }, versions: { nginx: 'nginx/1.24', docker: 'Docker 27', certbot: '' }, ips: ['203.0.113.5'] },
  nginx: { installed: true, sites: [{ name: 'example.com', path: '/etc/nginx/sites-available/example.com', kind: 'site', enabled: true, content: 'server { listen 80; server_name example.com; location / { proxy_pass http://127.0.0.1:3000; } }', certExpiry: {} }] },
  deploy: { installed: true, version: AGENT_VERSION, active: 'active', history: [], serverKey: null, repoKeys: {}, https: true, python: 'Python 3.12', config: { secret: 's3cret', port: 9321, listen: '127.0.0.1', public_host: 'deploy.example.com', projects: [{ name: 'app', repo: 'me/app', branch: 'master', path: '/opt/apps/app', command: '', auto: true, cloned: true, env: { exists: false, example: true, port: null } }] } },
};
const AGENT_CONFIG = { secret: 's3cret', port: 9321, listen: '127.0.0.1', public_host: 'deploy.example.com', projects: [{ name: 'app', repo: 'me/app', branch: 'master', path: '/opt/apps/app', command: '', auto: true }] };
const stdins = []; // stdin of each command, same index as ran
// What the "Deployments" scan finds: nothing, until a test turns the deploy on.
const ACTIVITY = { deploying: false };
// The whole history.jsonl: two repositories, one project since removed.
const HISTORY = {
  total: 4,
  projects: { app: { repo: 'me/app', branch: 'master' }, blog: { repo: 'me/blog', branch: 'main' } },
  entries: [
    { project: 'app', trigger: 'push', commit: 'aaaa1111', message: 'first app deploy', started: 100, finished: 130, code: 0, log: '/var/log/deploy-agent/app/1.log' },
    { project: 'blog', trigger: 'manual', commit: 'bbbb2222', message: 'blog went wrong', started: 200, finished: 210, code: 1, log: '/var/log/deploy-agent/blog/2.log' },
    { project: 'old', trigger: 'push', commit: null, message: null, started: 50, finished: 60, code: 0, log: '/var/log/deploy-agent/old/0.log' },
    { project: 'app', trigger: 'push', commit: 'cccc3333', message: 'second app deploy', started: 300, finished: 320, code: 0, log: '/var/log/deploy-agent/app/3.log' },
  ],
  logs: ['/var/log/deploy-agent/app/3.log', '/var/log/deploy-agent/blog/2.log'],
};
const activityScan = () => ({
  now: 1000,
  parents: { 10: 1, 11: 10 },
  procs: ACTIVITY.deploying
    ? [
        { pid: 10, ppid: 1, elapsed: 30, args: 'bash -c git pull --ff-only origin master && docker compose up -d --build', cwd: '/opt/apps/app', project: 'app' },
        { pid: 11, ppid: 10, elapsed: 20, args: 'docker compose up -d --build --remove-orphans', cwd: '/opt/apps/app', project: 'app' },
      ]
    : [],
  deploys: ACTIVITY.deploying ? { app: { log: '/var/log/deploy-agent/app/20260101-000000.log', started: 960, trigger: 'push', commit: 'abcdef12', branch: 'master' } } : {},
  containers: [],
  history: [],
});

// ---------------------------------------------------------------- fake GitHub
process.env.GITHUB_TOKEN = 'test-token';
const ghCalls = [];
const ghHooks = []; // webhooks the fake repo already has
process.env.VULTR_API_KEY = 'vultr-test';
const vultrCalls = [];
const VULTR_RECORDS = [{ id: 'r9', type: 'CNAME', name: 'www', data: 'example.com', priority: -1, ttl: 300 }];
// Versions and advisories for the Repositories screen: Node 20 is past support, 26 is current.
const REPO_SCAN = {
  truncated: false,
  repos: [
    {
      path: '/opt/apps/app', project: 'app', origin: 'git@github.com:me/app.git', branch: 'master', commit: 'abcdef123456', committed: 1000, subject: 'x', dirty: 0,
      lockfiles: [{ file: 'package-lock.json', ecosystem: 'npm', packages: [['next', '16.5.3']] }],
      runtimes: [
        { product: 'node', version: '20.11.1', constraint: null, kind: 'running', source: 'container app-web-1', distro: false },
        { product: 'php', version: '8.6.0', constraint: null, kind: 'running', source: 'PHP-FPM on the server', distro: true },
      ],
      frameworks: { next: { constraint: '^16', file: 'package.json' } },
    },
  ],
};
const line = (name, eolFrom, latest) => ({ name, isLts: true, isEol: false, isEoas: false, eolFrom, latest: { name: latest } });
const FEEDS = [
  ['endoflife.date/api/v1/products/nodejs', { result: { releases: [line('26', '2099-04-30', '26.15.0'), line('20', '2020-04-30', '20.20.0')] } }],
  ['endoflife.date/api/v1/products/nextjs', { result: { releases: [line('16', '2099-10-22', '16.5.3')] } }],
  ['endoflife.date/api/v1/products/php', { result: { releases: [line('8.6', '2099-12-31', '8.6.1')] } }],
  ['nodejs.org/dist', [{ version: 'v26.15.1' }]],
  ['php.net/releases', { 8: { 8.6: { version: '8.6.1' } } }],
  ['registry.npmjs.org/next', { 'dist-tags': { latest: '16.5.3' }, versions: { '16.5.3': {} } }],
  ['api.osv.dev/v1/vulns/', { id: 'BIT-node-1', summary: 'Node flaw', aliases: ['CVE-2026-1'], database_specific: { severity: 'High' } }],
];
global.fetch = async (url, opts = {}) => {
  if (String(url).endsWith('/querybatch')) return new Response(JSON.stringify({ results: JSON.parse(opts.body).queries.map((q) => (q.package.name === 'node' || q.package.name === 'php' ? { vulns: [{ id: 'BIT-node-1', modified: 'm' }] } : {})) }));
  const feed = FEEDS.find(([part]) => String(url).includes(part));
  if (feed) return new Response(JSON.stringify(feed[1]));
  if (String(url).startsWith('https://api.vultr.com/')) {
    vultrCalls.push({ url: String(url), method: opts.method || 'GET', auth: opts.headers && opts.headers.Authorization, body: opts.body ? JSON.parse(opts.body) : null });
    if ((opts.method || 'GET') !== 'GET') return new Response(JSON.stringify({ record: { id: 'r10' } }), { status: 201 });
    const meta = { links: { next: '', prev: '' } };
    return new Response(JSON.stringify(String(url).includes('/records') ? { records: VULTR_RECORDS, meta } : { domains: [{ domain: 'example.com', date_created: '2026-01-01T00:00:00+00:00' }], meta }), { status: 200 });
  }
  ghCalls.push({ url: String(url), method: opts.method || 'GET', auth: opts.headers && opts.headers.Authorization, body: opts.body ? JSON.parse(opts.body) : null });
  if (String(url).includes('/user/repos')) {
    return new Response(JSON.stringify([
      { full_name: 'me/shop-frontend', private: true, default_branch: 'main', pushed_at: new Date(Date.now() - 3600e3).toISOString() },
      { full_name: 'me/blog', private: false, default_branch: 'master', pushed_at: new Date(Date.now() - 86400e3 * 3).toISOString() },
    ]), { status: 200 });
  }
  if (opts.method === 'POST') return new Response(JSON.stringify({ id: 77 }), { status: 201 });
  if (opts.method === 'PATCH') return new Response(JSON.stringify({ id: 77 }), { status: 200 });
  return new Response(JSON.stringify(ghHooks.length && String(url).includes('/hooks') ? ghHooks : []), { status: 200 });
};
const ran = []; // every command line the "server" received
// The instance's own public IP, as its interfaces report it: not the SSH address (test-host), as
// when SSH goes through a forwarded port elsewhere. Webhooks and DNS records must use this one.
const INSTANCE_IP = '198.51.100.20';
function answer(line, stdin) {
  if (line.includes('ip -4 -o addr show')) return [0, `10.0.0.5
${INSTANCE_IP}
`];
  if (line.includes('api.ipify.org')) return [0, '192.0.2.99'];
  if (/python3 -/.test(line)) {
    // the Files screen: one script lists a folder or reads a file, as its (base64) input says
    if (stdin.includes("IN['op'] == 'list'")) {
      const input = JSON.parse(Buffer.from(/b64decode\('([^']+)'\)/.exec(stdin)[1], 'base64').toString());
      const entry = (name, kind, size) => ({ name, kind, size, mtime: Date.now() / 1000 - 3600, mode: kind === 'dir' ? 'drwxr-xr-x' : '-rw-r--r--', owner: 'apache:apache' });
      if (input.op === 'read') return [0, JSON.stringify({ path: input.path, size: 19, mtime: 1, mode: '-rw-r--r--', owner: 'apache:apache', truncated: false, content: '<?php echo "hi";\n' })];
      return [0, JSON.stringify({ path: input.path, entries: [entry('wp-content', 'dir', 4096), entry('index.php', 'file', 19)], total: 2, truncated: false })];
    }
    if (stdin.includes('def lockfiles(')) return [0, JSON.stringify(REPO_SCAN)];
    // the activity scan also reads history.jsonl, so it is matched before the deploy status
    if (stdin.includes("b'DEPLOY_PROJECT='")) return [0, JSON.stringify(activityScan())];
    // the full deploy history (Deployments screen) also reads history.jsonl
    if (stdin.includes("'logs': logs")) return [0, JSON.stringify(HISTORY)];
    if (stdin.includes('/proc/meminfo')) return [0, JSON.stringify(READS.system)];
    // the deploy status script also mentions sites-available, so it is matched first
    if (stdin.includes('history.jsonl')) return [0, JSON.stringify(READS.deploy)];
    if (stdin.includes('sites-available')) return [0, JSON.stringify(READS.nginx)];
  }
  if (line.includes('ss -ltnH')) return [0, '22\n80\n3000\n8000\n']; // ports already taken on the "server"
  if (/docker ps/.test(line)) return [0, '{"ID":"abc123abc123abc","Names":"web","Image":"nginx","State":"running","Status":"Up 2 hours","Ports":"","Labels":""}\n@@VPSM@@\n'];
  if (/docker compose ls/.test(line)) return [0, '[]'];
  if (/test -e/.test(line)) return [1, '']; // "that site does not exist yet"
  if (line.includes('cat /etc/deploy-agent/config.json') || line.includes("config.json'") && !line.includes('.tmp')) return [0, JSON.stringify(AGENT_CONFIG)];
  if (line.includes('ssh-keygen')) return [0, 'ssh-ed25519 AAAATESTKEY deploy-app\n'];
  if (line.includes('.pub') && line.includes('2>/dev/null')) return [1, '']; // "no key for this project yet"
  if (line.includes('journalctl -u php8.3-fpm')) return [0, 'php8.3-fpm.service: Failed with result exit-code.\n'];
  return [0, ''];
}
const isRead = (l) =>
  /python3 -|ip -4 -o addr show|api\.ipify\.org|docker ps|docker compose ls|test -e|sudo -n true|nginx -t 2>&1'$|ss -ltnH|fpm\.sock/.test(l) ||
  (l.includes('config.json') && !l.includes('.tmp')) || // reading the agent config
  l.includes('config --get remote.origin.url') || // does the checkout pull over HTTPS?
  (l.includes('.pub') && l.includes('2>/dev/null') && !l.includes('ssh-keygen')); // "is there a key yet?"
const changes = () => ran.filter((l) => !isRead(l));

const shell = { opened: [], typed: '', sizes: [] };
const { Ssh } = require(src('ssh.js'));
Ssh.prototype.connect = async function (cfg = {}) {
  this.disconnect();
  this.session++;
  this.client = {
    exec(line, cb) {
      ran.push(line);
      stdins.push('');
      const at = stdins.length - 1;
      const stream = new EventEmitter();
      stream.stderr = new EventEmitter();
      stream.close = () => {};
      stream.end = (stdin) =>
        setImmediate(() => {
          stdins[at] = String(stdin || '');
          const [code, out] = answer(line, String(stdin || ''));
          if (out) stream.emit('data', Buffer.from(out));
          stream.emit('close', code);
        });
      cb(null, stream);
    },
    // The terminal panel's shell: echoes what is typed, records size changes.
    shell(opts, cb) {
      const stream = new EventEmitter();
      stream.stderr = new EventEmitter();
      stream.write = (d) => {
        shell.typed += d;
        setImmediate(() => stream.emit('data', Buffer.from(`echo:${d}`)));
      };
      stream.setWindow = (rows, cols) => shell.sizes.push([cols, rows]);
      stream.close = () => setImmediate(() => stream.emit('close'));
      shell.opened.push(opts);
      cb(null, stream);
      setImmediate(() => stream.emit('data', Buffer.from('Welcome to Ubuntu\r\ndeploy@test-host:~$ ')));
    },
    end() {},
  };
  this.info = { host: cfg.host || 'test-host', port: 22, username: cfg.username || 'deploy', isRoot: false, fingerprint: 'SHA256:test' };
  return this.info;
};

// ---------------------------------------------------------------- fake model
const modelRequests = [];
const script = [];
require(src('chat.js')).setClientFactory(() => ({
  beta: {
    messages: {
      stream(params) {
        modelRequests.push(JSON.parse(JSON.stringify(params)));
        const reply = script.shift() || { stop_reason: 'end_turn', content: [{ type: 'text', text: '(script exhausted)' }] };
        const onText = [];
        return {
          on: (ev, fn) => ev === 'text' && onText.push(fn),
          async finalMessage() {
            for (const b of reply.content) if (b.type === 'text') onText.forEach((fn) => fn(b.text));
            return reply;
          },
        };
      },
    },
  },
}));
const toolCall = (text, name, input, id) => ({ stop_reason: 'tool_use', content: [{ type: 'text', text }, { type: 'tool_use', id, name, input }] });
const reply = (text) => ({ stop_reason: 'end_turn', content: [{ type: 'text', text }] });

require(src('main.js'));

// ---------------------------------------------------------------- the test
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const expect = (name, ok, extra = '') => {
  if (!ok) failures++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `  ${String(extra).split('\n').join(' | ').slice(0, 700)}`}`);
};

app.whenReady().then(async () => {
  await wait(1500);
  const wc = BrowserWindow.getAllWindows()[0].webContents;
  const errors = [];
  wc.on('console-message', (e) => {
    if (e.level === 'error' || e.level >= 2) errors.push(e.message);
  });
  const js = (code) => wc.executeJavaScript(code);
  // Page-side helpers: find things the way a user would, by their visible text.
  await js(`
    window.t = {
      btn: (text, scope = document) => [...scope.querySelectorAll('button')].find((b) => b.textContent.trim() === text || b.getAttribute('aria-label') === text),
      nav: (text) => t.btn(text, document.getElementById('nav')).click(),
      modal: () => [...document.querySelectorAll('.modal')].pop(),
      modalText: () => (t.modal() ? t.modal().innerText : ''),
      type: (el, value) => { el.value = value; el.dispatchEvent(new Event('input', { bubbles: true })); },
      view: () => document.getElementById('view').innerText,
      chat: () => document.getElementById('assistant').innerText,
      ask: () => document.querySelector('#assistant .msg.confirm'),
      askText: () => (t.ask() ? t.ask().innerText : ''),
    }; 0`);
  const until = async (code, ms = 4000) => {
    for (const end = Date.now() + ms; Date.now() < end; await wait(100)) if (await js(code)) return true;
    return false;
  };

  await js(`window.api.invoke('settings:save', { connection: { host: 'test-host', username: 'deploy', authType: 'agent' } }).then(() => window.api.invoke('conn:connect', {}))`);
  expect('overview loads from the server', await until(`t.view().includes('test-host') && t.view().includes('Ubuntu 24.04 LTS')`), await js(`t.view()`));

  // ---- a real button: Sites -> Disable, cancel then approve
  await js(`t.nav('Sites')`);
  expect('site list renders', await until(`t.view().includes('example.com') && t.view().includes('http://127.0.0.1:3000')`), await js(`t.view()`));
  await js(`t.btn('Disable').click()`);
  expect('button opens the review dialog', await until(`t.modalText().includes('Disable site example.com')`), await js(`t.modalText()`));
  expect('dialog shows the exact command and target', (await js(`t.modalText()`)).includes(`rm -f '/etc/nginx/sites-enabled/example.com'`) && (await js(`t.modalText()`)).includes('deploy@test-host'));
  await js(`t.btn('Cancel', t.modal()).click()`);
  await wait(400);
  expect('cancel runs nothing', changes().length === 0, JSON.stringify(changes()));
  await js(`t.btn('Disable').click()`);
  await until(`!!t.modal()`);
  await js(`t.btn('Run command', t.modal()).click()`);
  expect('approve runs exactly that command as root', await until(`!t.modal()`) && changes().length === 1 && changes()[0].startsWith('sudo -n bash -c ') && changes()[0].includes('rm -f'), JSON.stringify(changes()));

  // ---- a form: New site -> two reviewed steps
  ran.length = 0;
  await until(`!!t.btn('New site')`);
  await js(`t.btn('New site').click()`);
  await js(`(() => { const m = t.modal(); t.type(m.querySelector('input[placeholder="example.com www.example.com"]'), 'new.io www.new.io'); t.type(m.querySelector('input[placeholder="3000"]'), '4000'); t.btn('Create & enable', m).click(); })()`);
  expect('form opens a 2-step review', await until(`t.modalText().includes('Create and enable site new.io') && t.modal().querySelectorAll('.step').length === 2`), await js(`t.modalText()`));
  expect('generated config is viewable before running', (await js(`t.modal().querySelector('details pre').textContent`)).includes('proxy_pass http://127.0.0.1:4000;'));
  await js(`t.btn('Run 2 commands', t.modal()).click()`);
  expect('both approved commands ran, in order', await until(`!t.modal()`) && changes().length === 2 && /cat > "\$f"/.test(changes()[0]) && /ln -sfn/.test(changes()[1]), JSON.stringify(changes()));

  // ---- app templates: Laravel on the next free port, with a certificate in the same review
  await js(`window.api.invoke('settings:save', { certEmail: 'me@example.com' })`);
  ran.length = 0;
  await until(`!!t.btn('New site')`);
  await js(`t.btn('New site').click()`);
  expect('form suggests the next free port for Next.js', await until(`t.modal().querySelector('input[placeholder="3000"]').value === '3001'`), await js(`t.modalText()`));
  await js(`(() => { const m = t.modal(); t.type(m.querySelector('input[placeholder="example.com www.example.com"]'), 'shop.io'); const sel = m.querySelector('select'); sel.value = 'laravel'; sel.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  expect('switching to Laravel suggests its next free port', await until(`(t.modal().querySelector('input[placeholder="8000"]') || {}).value === '8001'`), await js(`t.modalText()`));
  await js(`(() => { const m = t.modal(); m.querySelector('#site-https').click(); t.btn('Create & enable', m).click(); })()`);
  expect('review covers site + certificate in 3 steps', await until(`t.modalText().includes('Create and enable site shop.io with HTTPS') && t.modal().querySelectorAll('.step').length === 3`), await js(`t.modalText()`));
  const laravelDialog = await js(`t.modalText() + t.modal().querySelector('details pre').textContent`);
  expect('generated Laravel config uses the suggested port; certbot command is shown', laravelDialog.includes('proxy_pass http://127.0.0.1:8001;') && laravelDialog.includes('client_max_body_size 100m;') && laravelDialog.includes('certbot --nginx') && laravelDialog.includes("-d 'shop.io'") && laravelDialog.includes('me@example.com'), laravelDialog);
  await js(`t.btn('Run 3 commands', t.modal()).click()`);
  await until(`!t.modal()`);
  for (const end = Date.now() + 6000; Date.now() < end && changes().length < 3; ) await wait(100);
  await wait(300);
  expect('site written, enabled, then certbot run', changes().length === 3 && /cat > "\$f"/.test(changes()[0]) && /ln -sfn/.test(changes()[1]) && changes()[2].includes('certbot --nginx'), JSON.stringify(changes()).slice(0, 600));
  await js(`window.api.invoke('settings:save', { certEmail: '' })`); // later sections expect no Let's Encrypt email


  // ---- inputs are validated before anything is planned
  const bad1 = await js(`window.api.invoke('nginx:enable', 'example.com')`);
  const bad2 = await js(`window.api.invoke('nginx:enable', { name: 'x; rm -rf /' })`);
  const bad3 = await js(`window.api.invoke('docker:container', { name: 'web', action: 'rm' })`);
  expect('malformed inputs are rejected with no dialog', [bad1, bad2, bad3].every((r) => r.ok === false && !r.cancelled) && !(await js(`!!t.modal()`)), JSON.stringify([bad1, bad2, bad3]));

  // ---- launch form: the user's repositories are listed, filterable, and one click fills the form
  await js(`t.btn('Launch from GitHub').click()`);
  expect('launch form lists the repositories from GitHub', await until(`t.modalText().includes('me/shop-frontend') && t.modalText().includes('me/blog') && t.modalText().includes('2 repositories from your GitHub token')`), await js(`t.modalText()`));
  expect('private repos are marked', await js(`[...t.modal().querySelectorAll('.repo-item')].find((b) => b.textContent.includes('me/shop-frontend')).textContent.includes('private')`));
  await js(`t.type(t.modal().querySelector('input[placeholder="your-github-user/myapp"]'), 'blo')`);
  expect('typing filters the list', await js(`t.modal().querySelectorAll('.repo-item').length === 1 && t.modal().querySelector('.repo-item').textContent.includes('me/blog')`));
  await js(`t.modal().querySelector('.repo-item').click()`);
  expect(
    'choosing a repo fills the repository, project name, folder and default branch hint',
    await js(`(() => { const m = t.modal(); return m.querySelector('input[placeholder="your-github-user/myapp"]').value === 'me/blog' && m.querySelector('input[placeholder="myapp"]').value === 'blog' && m.querySelector('input[placeholder="/opt/apps/myapp"]').value === '/opt/apps/blog' && !!m.querySelector('input[placeholder^="master"]') && m.querySelector('.repo-list').classList.contains('hidden'); })()`),
    await js(`t.modalText()`)
  );
  await js(`t.btn('Cancel', t.modal()).click()`);

  // ---- launch from GitHub: project + clone/deploy + nginx site in one form and one review
  ran.length = 0;
  stdins.length = 0;
  await js(`t.btn('Launch from GitHub').click()`);
  expect('launch form opens', await until(`t.modalText().includes('Launch from GitHub') && !!t.btn('Review & launch', t.modal())`), await js(`t.modalText()`));
  expect('launch form has HTTPS ticked by default and asks for the email it still needs', await js(`t.modal().querySelector('#launch-https').checked && !t.modal().querySelector('#launch-https').disabled && t.modalText().includes('redirect HTTP to HTTPS') && !!t.modal().querySelector('input[placeholder="you@example.com"]') && !t.modal().querySelector('input[placeholder="you@example.com"]').closest('.field').classList.contains('hidden')`), await js(`t.modalText()`));
  await js(`t.btn('Review & launch', t.modal()).click()`);
  expect('HTTPS without an email is stopped in the form, before any review', (await until(`document.getElementById('toasts').innerText.includes("Enter your email for the Let's Encrypt certificate")`)) && (await js(`t.modalText().includes('Launch from GitHub') && !t.modalText().includes('Nothing has been changed yet')`)), await js(`document.getElementById('toasts').innerText`));
  expect('launch form suggests the next free port', await until(`t.modal().querySelector('input[placeholder="3000"]').value === '3001' && t.modalText().includes('3001 is the next free port')`), await js(`t.modal().querySelector('input[placeholder="3000"]').value + ' / ' + t.modalText()`));
  await js(`(() => { const m = t.modal(); const set = (ph, v) => t.type(m.querySelector('input[placeholder="' + ph + '"]'), v);
    set('your-github-user/myapp', 'https://github.com/me/site.git'); set("the repo's default branch", 'main'); set('example.com www.example.com', 'site.io'); set('3000', '4100'); m.querySelector('#launch-https').checked = false; })()`);
  expect('project name and folder follow the repo', await js(`t.modal().querySelector('input[placeholder="myapp"]').value === 'site' && t.modal().querySelector('input[placeholder="/opt/apps/myapp"]').value === '/opt/apps/site'`));
  await js(`t.btn('Review & launch', t.modal()).click()`);
  expect('launch opens one review with all 4 steps', await until(`t.modalText().includes('Launch me/site on site.io') && t.modal().querySelectorAll('.step').length === 4`), await js(`t.modalText()`));
  const launchDialog = await js(`t.modalText()`);
  expect('review names the clone, the deploy command and the nginx site', launchDialog.includes('Clone me/site (branch main) into /opt/apps/site') && launchDialog.includes('docker compose up -d --build') && launchDialog.includes('/etc/nginx/sites-available/site.io'), launchDialog);
  expect('before approval nothing has changed', changes().length === 0, JSON.stringify(changes()));
  await js(`t.btn('Run 4 commands', t.modal()).click()`);
  expect(
    'after approval a progress window lists the 4 steps and ends with all of them done',
    await until(`t.modalText().includes('All 4 steps completed') && t.modal().querySelectorAll('.progress-step[data-state="ok"]').length === 4`, 8000),
    await js(`t.modalText()`)
  );
  expect('each step shows its own output', await js(`t.modal().querySelectorAll('.progress-step')[1].innerText.includes('Cloning into /opt/apps/site and deploying')`), await js(`t.modalText()`));
  expect('the launch form is gone once the run succeeded', await js(`document.querySelectorAll('.overlay').length === 1`));
  await js(`t.btn('Close', t.modal()).click()`);
  expect(
    'approved launch runs config, deploy, site, enable in order and closes the form',
    (await until(`!t.modal()`)) && changes().length === 4 && changes()[0].includes('config.json.tmp') && changes()[1].includes('deploy-agent.py run') && /cat > "\$f"/.test(changes()[2]) && /ln -sfn/.test(changes()[3]),
    JSON.stringify(changes())
  );
  const launchCfg = JSON.parse(stdins[ran.findIndex((l) => l.includes('config.json.tmp'))] || '{}').projects || [];
  expect('launch added the project and kept the existing one', launchCfg.length === 2 && launchCfg[1].name === 'site' && launchCfg[1].repo === 'me/site' && launchCfg[1].branch === 'main' && launchCfg[1].path === '/opt/apps/site', JSON.stringify(launchCfg));
  expect('launch output is shown in the job drawer', await until(`document.getElementById('job-out').textContent.includes('me/site is live at http://site.io')`), await js(`document.getElementById('job-out').textContent`));

  // ---- launch with a GitHub token: the push webhook joins the same review, secret hidden
  ran.length = 0;
  const ghBefore = ghCalls.length;
  await js(`window.launch2 = window.api.invoke('deploy:launch', { repo: 'me/hooked', domains: 'hooked.io', upstreamPort: 4200, branch: 'main', deployKey: false, webhook: true, https: false }); 0`);
  expect('launch with a webhook reviews 5 steps', await until(`t.modalText().includes('Launch me/hooked on hooked.io') && t.modal().querySelectorAll('.step').length === 5`), await js(`t.modalText()`));
  const launchHookDialog = await js(`t.modalText()`);
  expect('review shows the webhook request without the secret', launchHookDialog.includes('POST https://api.github.com/repos/me/hooked/hooks') && launchHookDialog.includes('https://deploy.example.com/hooks/github') && !launchHookDialog.includes('s3cret'), launchHookDialog);
  await js(`t.btn('Cancel', t.modal()).click()`);
  const launch2 = await js(`window.launch2`);
  expect('cancelled launch creates no webhook and changes nothing', launch2.cancelled === true && changes().length === 0 && ghCalls.slice(ghBefore).every((c) => c.method === 'GET'), JSON.stringify([launch2, changes(), ghCalls.slice(ghBefore)]));

  // ---- per-repo deploy key: server keygen + GitHub API call + config, all in one review
  ran.length = 0;
  stdins.length = 0;
  await js(`t.nav('Auto-deploy')`);
  expect('project list renders', await until(`t.view().includes('me/app') && !!t.btn('Add deploy key')`), await js(`t.view()`));
  await js(`t.btn('Add deploy key').click()`);
  expect('deploy key review lists 3 steps', await until(`t.modalText().includes('Add a GitHub deploy key for app') && t.modal().querySelectorAll('.step').length === 3`), await js(`t.modalText()`));
  const keyDialog = await js(`t.modalText()`);
  expect('review shows the GitHub request and marks it as such', keyDialog.includes('POST https://api.github.com/repos/me/app/keys') && keyDialog.includes('"read_only": true') && keyDialog.includes('GitHub API') && keyDialog.includes('ssh-keygen'), keyDialog);
  expect('before approval: GitHub was only read, server unchanged', ghCalls.length >= 1 && ghCalls.every((c) => c.method === 'GET') && changes().length === 0, JSON.stringify([ghCalls, changes()]));
  await js(`t.btn('Run 3 commands', t.modal()).click()`);
  await until(`!t.modal()`);
  // The three steps run one after another after the dialog closes: wait for the last one.
  for (const end = Date.now() + 6000; Date.now() < end && !ran.some((l) => l.includes('config.json.tmp')); ) await wait(100);
  await wait(300);
  const posts = ghCalls.filter((c) => c.method === 'POST');
  expect(
    'key generated on the server, then its public half posted to GitHub read-only',
    changes().length === 2 && changes()[0].includes('ssh-keygen') && posts.length === 1 && posts[0].url === 'https://api.github.com/repos/me/app/keys' && posts[0].body.key === 'ssh-ed25519 AAAATESTKEY deploy-app' && posts[0].body.read_only === true && posts[0].auth === 'Bearer test-token',
    JSON.stringify([posts, changes()])
  );
  const cfgWrite = stdins[ran.findIndex((l) => l.includes('config.json.tmp'))] || '{}';
  expect('project is pointed at its own key', (JSON.parse(cfgWrite).projects || [{}])[0].ssh_key === '/root/.ssh/deploy_app_ed25519', cfgWrite);

  // ---- webhook: created through the GitHub API after review, secret never displayed
  ran.length = 0;
  stdins.length = 0;
  ghCalls.length = 0;
  await until(`!!t.btn('Add webhook')`);
  await js(`t.btn('Add webhook').click()`);
  expect('webhook review opens with 2 steps', await until(`t.modalText().includes('Set up the GitHub webhook for app') && t.modal().querySelectorAll('.step').length === 2`), await js(`t.modalText()`));
  const hookDialog = await js(`t.modalText()`);
  expect('review shows the request and the URL but not the secret', hookDialog.includes('POST https://api.github.com/repos/me/app/hooks') && hookDialog.includes('https://deploy.example.com/hooks/github') && hookDialog.includes('"push"') && !hookDialog.includes('s3cret'), hookDialog);
  expect('before approval nothing was created', ghCalls.every((c) => c.method === 'GET') && changes().length === 0, JSON.stringify(ghCalls));
  await js(`t.btn('Run 2 commands', t.modal()).click()`);
  await until(`!t.modal()`);
  for (const end = Date.now() + 6000; Date.now() < end && !ran.some((l) => l.includes('config.json.tmp')); ) await wait(100);
  await wait(300);
  const hookPost = ghCalls.find((c) => c.method === 'POST');
  expect(
    'webhook created with the real secret, json payloads, push events only',
    !!hookPost && hookPost.url === 'https://api.github.com/repos/me/app/hooks' && hookPost.body.config.url === 'https://deploy.example.com/hooks/github' && hookPost.body.config.secret === 's3cret' && hookPost.body.config.content_type === 'json' && JSON.stringify(hookPost.body.events) === '["push"]' && hookPost.body.active === true,
    JSON.stringify(hookPost)
  );
  const hookCfg = stdins[ran.findIndex((l) => l.includes('config.json.tmp'))] || '{}';
  expect('project records its webhook URL', (JSON.parse(hookCfg).projects || [{}])[0].webhook_url === 'https://deploy.example.com/hooks/github', hookCfg);

  // an existing webhook for the same URL is updated in place, not duplicated
  ghHooks.push({ id: 77, active: true, events: ['push'], config: { url: 'https://deploy.example.com/hooks/github', content_type: 'json' } });
  ghCalls.length = 0;
  const again = js(`window.api.invoke('deploy:webhook', { name: 'app' })`);
  expect('existing webhook: review proposes an update', await until(`t.modalText().includes('PATCH https://api.github.com/repos/me/app/hooks/77')`), await js(`t.modalText()`));
  await js(`[...t.modal().querySelectorAll('footer button')].find((b) => /^Run/.test(b.textContent)).click()`);
  const againResult = await again;
  expect('existing webhook is patched with the secret, none created', againResult.ok && againResult.data.updated === true && ghCalls.some((c) => c.method === 'PATCH' && c.body.config.secret === 's3cret') && !ghCalls.some((c) => c.method === 'POST'), JSON.stringify([againResult, ghCalls]));
  ghHooks.length = 0;

  // ---- the assistant: a side panel next to the current screen; reads freely, asks before changing
  ran.length = 0;
  expect('assistant is a side panel, not a screen', (await js(`!t.btn('Assistant', document.getElementById('nav')) && !document.getElementById('assistant').classList.contains('hidden')`)) && (await js(`t.view()`)).includes('example.com'));
  await js(`t.btn('Assistant', document.getElementById('titlebar')).click()`);
  expect('top bar button hides the panel', await js(`document.getElementById('assistant').classList.contains('hidden')`));
  script.push(toolCall('Let me look.', 'nginx_list', {}, 'tu_1'), toolCall("I'll enable example.com.", 'nginx_enable', { name: 'example.com' }, 'tu_2'), reply('**Enabled** `example.com`.'));
  await js(`(() => { const box = document.querySelector('.composer textarea'); box.value = 'enable example.com'; t.btn('Send').click(); })()`);
  expect('assistant asks in the panel before changing, with the exact command', await until(`t.askText().includes('Enable site example.com') && t.askText().includes('ln -sfn')`), await js(`t.chat() + t.modalText()`));
  expect('the question re-opens a hidden panel and uses no dialog', await js(`!document.getElementById('assistant').classList.contains('hidden') && !t.modal()`));
  expect('it said what it was about to do first', await until(`t.chat().includes("I'll enable example.com.")`));
  expect('assistant read ran without a dialog; change has not run yet', ran.some((l) => /python3 -/.test(l)) && changes().length === 0, JSON.stringify(changes()));
  await js(`t.btn('Run command', t.ask()).click()`);
  expect('approved assistant change runs', await until(`t.chat().includes('Enabled')`) && changes().length === 1 && /ln -sfn/.test(changes()[0]), JSON.stringify(changes()));
  await until(`!t.chat().includes('**')`); // the reply is typed out word by word
  const view1 = await js(`t.chat()`);
  expect('transcript shows the message, both steps and the reply', view1.includes('enable example.com') && view1.includes('nginx › list') && view1.includes('Enable site example.com') && view1.includes('Done') && !(await js(`!!t.ask()`)), view1);
  expect('approved step keeps a collapsed log of what ran', await until(`(() => { const s = document.querySelector('.msg.tool.has-log'); return !!s && !s.querySelector('.tool-log') && !!s.querySelector('.tool-tail'); })()`), await js(`t.chat()`));
  await js(`document.querySelector('.msg.tool.has-log .tool-row').click()`);
  expect('clicking the step expands its full log, starting with the command', await js(`(() => { const p = document.querySelector('.msg.tool.has-log.open .tool-log'); return !!p && /^\\$ Link example.com into sites-enabled/m.test(p.textContent); })()`), await js(`(document.querySelector('.tool-log') || {}).textContent`));
  await js(`document.querySelector('.msg.tool.has-log .tool-row').click()`);
  expect('reply markdown is rendered, not shown raw', (await js(`!!document.querySelector('.msg.assistant strong') && !!document.querySelector('.msg.assistant code')`)) && !view1.includes('**'));
  const listResult = modelRequests[1].messages[2].content[0].content;
  expect('model sees a summary, not raw file contents', listResult.includes('example.com') && !listResult.includes('proxy_pass'), listResult);
  expect('model request uses the registry as tools', modelRequests[0].tools.some((x) => x.name === 'nginx_create') && modelRequests[0].tools.some((x) => x.name === 'deploy_run') && modelRequests[0].model === 'claude-opus-5-5');

  ran.length = 0;
  script.push(toolCall('Disabling it.', 'nginx_disable', { name: 'example.com' }, 'tu_3'), reply('Understood, I left it enabled.'));
  await js(`(() => { const box = document.querySelector('.composer textarea'); box.value = 'now disable it'; t.btn('Send').click(); })()`);
  await until(`t.askText().includes('Disable site example.com')`);
  await js(`t.btn("Don't run", t.ask()).click()`);
  expect('declined assistant change runs nothing and the model is told', (await until(`t.chat().includes('left it enabled')`)) && changes().length === 0 && /chose not to run it/.test(modelRequests.at(-1).messages.at(-1).content[0].content), JSON.stringify(changes()));
  expect('transcript marks the step as not run', (await js(`t.chat()`)).includes('Not run'));

  // ---- Stop while a question is open withdraws it; the follow-up still has the conversation
  script.push(toolCall('Reloading nginx.', 'nginx_reload', {}, 'tu_4'), reply('Still here.'));
  await js(`(() => { const box = document.querySelector('.composer textarea'); box.value = 'reload nginx'; t.btn('Send').click(); })()`);
  await until(`t.askText().includes('Reload nginx')`);
  await js(`t.btn('Stop').click()`);
  expect('Stop withdraws the open question and runs nothing', (await until(`!t.ask() && t.chat().includes('Stopped.') && !t.btn('Send').classList.contains('hidden')`)) && changes().length === 0, await js(`t.chat()`));
  await js(`(() => { const box = document.querySelector('.composer textarea'); box.value = 'what did I ask first?'; t.btn('Send').click(); })()`);
  expect('later messages carry the earlier conversation', (await until(`t.chat().includes('Still here.')`)) && modelRequests.at(-1).messages[0].content === 'enable example.com' && modelRequests.at(-1).messages.length > 5, JSON.stringify(modelRequests.at(-1).messages.map((m) => m.role)));

  // ---- Server mode: the assistant writes its own shell commands, each one asked about first
  expect('Agent is the default mode, and the model is told', modelRequests.every((r) => /Mode: Agent/.test(r.system)) && (await js(`document.querySelector('.composer .mode-btn').dataset.mode`)) === 'agent');
  ran.length = 0;
  await js(`(() => { document.querySelector('.composer .mode-btn').click(); document.querySelector('.mode-menu [data-mode=server]').click(); })()`);
  script.push(toolCall('Checking the service log.', 'server_command', { command: 'journalctl -u php8.3-fpm -n 50 --no-pager', purpose: 'Read the php8.3-fpm log', asRoot: true }, 'tu_5'), reply('It failed to start.'));
  await js(`(() => { const box = document.querySelector('.composer textarea'); box.value = 'why is php down?'; t.btn('Send').click(); })()`);
  expect('the mode menu closes after picking, and the pill shows Server', await js(`document.querySelector('.mode-menu').classList.contains('hidden') && document.querySelector('.mode-btn').innerText.trim() === 'Server' && document.querySelector('.composer').classList.contains('server')`));
  await js(`document.head.append(Object.assign(document.createElement('style'), { textContent: '*{animation:none!important;transition:none!important}' })); document.querySelector('.composer .mode-btn').click(); 0`);
  await js(`document.querySelector('.composer .mode-btn').click(); 0`);
  expect('a server command is shown in the panel before it runs', await until(`t.askText().includes('Read the php8.3-fpm log') && t.askText().includes('journalctl -u php8.3-fpm -n 50 --no-pager')`), await js(`t.chat()`));
  expect('nothing ran before Run', !ran.some((l) => l.includes('journalctl')), JSON.stringify(ran));
  await js(`t.btn('Run command', t.ask()).click()`);
  expect('approved: it runs as root and the model gets the output', (await until(`t.chat().includes('It failed to start.')`)) && ran.some((l) => l.startsWith('sudo -n bash -c ') && l.includes('journalctl -u php8.3-fpm')) && /Failed with result/.test(modelRequests.at(-1).messages.at(-1).content[0].content), JSON.stringify([ran, modelRequests.at(-1).messages.at(-1)]));
  expect('the request was made in Server mode', /Mode: Server/.test(modelRequests.at(-1).system));
  await js(`(() => { document.querySelector('.composer .mode-btn').click(); document.querySelector('.mode-menu [data-mode=agent]').click(); })()`);

  // ---- saved chats: New chat starts empty; the old one is in Recent chats and reopens with its context
  await js(`t.btn('New chat').click()`);
  expect('New chat clears the transcript', await until(`!t.chat().includes('enable example.com')`));
  await js(`t.btn('Recent chats').click()`);
  expect('the previous chat is listed under its first message', await until(`!!document.querySelector('.chat-history .history-item') && document.querySelector('.chat-history .history-title').textContent === 'enable example.com'`), await js(`document.querySelector('.chat-history').innerText`));
  await js(`document.querySelector('.chat-history .history-open').click()`);
  expect('reopening restores the transcript, with step logs and the mode it was in', (await until(`t.chat().includes('It failed to start.') && t.chat().includes('enable example.com')`)) && (await js(`!!document.querySelector('.msg.tool.has-log') && document.querySelector('.chat-history').classList.contains('hidden') && document.querySelector('.composer .mode-btn').dataset.mode === 'server'`)), await js(`t.chat()`));
  await js(`(() => { document.querySelector('.composer .mode-btn').click(); document.querySelector('.mode-menu [data-mode=agent]').click(); })()`);
  const before = modelRequests.length;
  script.push(reply('Yes, I remember.'));
  await js(`(() => { const box = document.querySelector('.composer textarea'); box.value = 'remember me?'; t.btn('Send').click(); })()`);
  expect('a reopened chat continues with its earlier context', (await until(`t.chat().includes('Yes, I remember.')`)) && modelRequests.length === before + 1 && modelRequests.at(-1).messages[0].content === 'enable example.com', JSON.stringify(modelRequests.at(-1).messages.map((m) => m.role)));
  await js(`t.btn('Recent chats').click()`);
  expect('continuing a chat updates it rather than adding another', await until(`document.querySelectorAll('.chat-history .history-item').length === 1 && document.querySelector('.chat-history .history-item.current')`), await js(`document.querySelector('.chat-history').innerText`));
  await js(`t.btn('Recent chats').click()`);

  // ---- terminal panel: Ctrl+` opens a shell on the server, hides it again and keeps the session
  const ctrlBacktick = async () => {
    wc.focus();
    wc.sendInputEvent({ type: 'keyDown', keyCode: '`', modifiers: ['control'] });
    wc.sendInputEvent({ type: 'keyUp', keyCode: '`', modifiers: ['control'] });
  };
  await ctrlBacktick();
  expect('Ctrl+` opens the terminal with a shell on the server', (await until(`(async () => !document.getElementById('terminal').classList.contains('hidden') && (await import('./views/terminal.js')).bufferText().includes('deploy@test-host:~$'))()`, 8000)) && shell.opened.length === 1 && shell.opened[0].term === 'xterm-256color', await js(`import('./views/terminal.js').then((m) => m.bufferText())`));
  expect('the header names the server', (await js(`document.querySelector('#terminal .term-title').textContent`)) === 'deploy@test-host');
  wc.sendInputEvent({ type: 'char', keyCode: 'l' });
  wc.sendInputEvent({ type: 'char', keyCode: 's' });
  wc.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
  expect('keystrokes go to the shell and its output shows', (await until(`(async () => (await import('./views/terminal.js')).bufferText().includes('echo:s'))()`)) && shell.typed.startsWith('ls'), JSON.stringify(shell.typed));
  expect('the shell is sized to the panel', shell.opened[0].cols > 40 && shell.opened[0].rows > 4, JSON.stringify(shell.opened));
  await ctrlBacktick();
  expect('Ctrl+` hides it again', await until(`document.getElementById('terminal').classList.contains('hidden')`));
  await js(`document.getElementById('terminal-toggle').click()`);
  expect('reopening keeps the same session', (await until(`!document.getElementById('terminal').classList.contains('hidden')`)) && shell.opened.length === 1);
  await js(`t.btn('Close', document.getElementById('terminal')).click()`);
  expect('Close ends the session and hides the panel', (await until(`document.getElementById('terminal').classList.contains('hidden')`)) && shell.opened.length === 1);

  // ---- transcript survives leaving the screen; settings has the key card
  await js(`t.nav('Settings')`);
  expect('settings shows the AI key card', await until(`t.view().includes('Anthropic API key')`));
  expect('the panel and its transcript stay put when switching screens', await until(`t.chat().includes('left it enabled') && t.chat().includes('enable example.com')`));

  // ---- .env: a cloned project without one gets it in one reviewed click, on a port chosen for it
  ran.length = 0;
  stdins.length = 0;
  await js(`t.nav('Auto-deploy')`);
  expect('a cloned project without .env says so and offers to set it up', await until(`t.view().includes('No .env') && !!t.btn('Set up .env')`, 8000), await js(`t.view()`));
  await js(`t.btn('Set up .env').click()`);
  expect('.env review: save the chosen port, then create .env with it', await until(`t.modalText().includes('Set up .env for app') && t.modal().querySelectorAll('.step').length === 2 && t.modalText().includes('create .env from .env.example and set APP_PORT=3001')`, 8000), await js(`t.modalText()`));
  expect('before approval nothing has changed', changes().length === 0, JSON.stringify(changes()));
  await js(`t.btn('Run 2 commands', t.modal()).click()`);
  for (const end = Date.now() + 6000; Date.now() < end && !ran.some((l) => l.includes('deploy-agent.py env')); ) await wait(100);
  const envCfg = stdins[ran.findIndex((l) => l.includes('config.json.tmp'))] || '{}';
  expect('approved: the port is saved on the project and the agent sets up .env', changes().length === 2 && (JSON.parse(envCfg).projects || [{}])[0].app_port === 3001 && changes()[1].includes('deploy-agent.py env'), JSON.stringify([changes(), envCfg]));
  await wait(400);

  // ---- DNS: zones and records come from the Vultr API; pointing a site at the server is reviewed first
  ran.length = 0;
  await js(`t.nav('DNS')`);
  expect('DNS screen lists the zones, not their records', (await until(`!!document.querySelector('#view tr.clickable')`, 8000)) && !(await js(`t.view().includes('www.example.com') || !!document.querySelector('#view .crumbs')`)), await js(`t.view()`));
  await js(`document.querySelector('#view tr.clickable').click()`);
  expect('clicking a zone replaces the list with its records under a breadcrumb', await until(`!!document.querySelector('#view .crumbs') && document.querySelector('#view .crumbs').innerText.replace(/\\s+/g, ' ').includes('DNS › example.com') && t.view().includes('www.example.com') && !document.querySelector('#view tr.clickable')`, 8000), await js(`t.view()`));
  await js(`t.btn('Refresh').click()`);
  expect('refresh stays on the zone page', (await until(`t.view().includes('www.example.com')`, 8000)) && (await js(`!!document.querySelector('#view .crumbs')`)));
  await js(`t.btn('DNS', document.querySelector('#view .crumbs')).click()`);
  expect('the DNS breadcrumb goes back to the list', await until(`!!document.querySelector('#view tr.clickable') && !document.querySelector('#view .crumbs')`, 8000), await js(`t.view()`));
  // a site whose deploy project has no webhook says so and offers to add it
  READS.deploy.config.projects[0].app_port = 3000; // the port example.com forwards to
  await js(`t.nav('Sites')`);
  expect('a site without its webhook is flagged, with a button to add it', await until(`t.view().includes('No webhook') && !!t.btn('Add webhook')`, 8000), await js(`t.view()`));
  await js(`t.btn('Add webhook').click()`);
  expect('the button opens the webhook review for the project behind that site', await until(`t.modalText().includes('Set up the GitHub webhook for app')`, 8000), await js(`t.modalText()`));
  await js(`t.btn('Cancel', t.modal()).click()`);
  await until(`!t.modal()`);
  await until(`!!t.btn('Point DNS here')`);
  vultrCalls.length = 0;
  await js(`t.btn('Point DNS here').click()`);
  expect('pointing DNS opens a review with one step', await until(`t.modalText().includes('Point example.com at ${INSTANCE_IP}') && t.modal().querySelectorAll('.step').length === 1`, 8000), await js(`t.modalText()`));
  const dnsDialog = await js(`t.modalText()`);
  expect('review shows the exact Vultr request', dnsDialog.includes('POST https://api.vultr.com/v2/domains/example.com/records') && dnsDialog.includes(`"data": "${INSTANCE_IP}"`) && dnsDialog.includes(`Point example.com at ${INSTANCE_IP}`) && dnsDialog.includes('Vultr API') && !dnsDialog.includes('vultr-test'), dnsDialog);
  expect('before approval Vultr was only read', vultrCalls.length > 0 && vultrCalls.every((c) => c.method === 'GET'), JSON.stringify(vultrCalls));
  await js(`t.btn('Run command', t.modal()).click()`);
  for (const end = Date.now() + 6000; Date.now() < end && !vultrCalls.some((c) => c.method === 'POST'); ) await wait(100);
  const dnsPost = vultrCalls.find((c) => c.method === 'POST');
  expect(
    'approved: the A record is created with the saved key, and the server is untouched',
    !!dnsPost && dnsPost.url === 'https://api.vultr.com/v2/domains/example.com/records' && JSON.stringify(dnsPost.body) === `{"name":"","type":"A","data":"${INSTANCE_IP}","ttl":300}` && dnsPost.auth === 'Bearer vultr-test' && changes().length === 0,
    JSON.stringify([vultrCalls, changes()])
  );

  // ---- config editor: its own page under Sites; AI writes into it live; saving is reviewed
  ran.length = 0;
  stdins.length = 0;
  await js(`t.nav('Sites')`);
  await until(`!!document.querySelector('#view button.link')`, 8000);
  await js(`document.querySelector('#view button.link').click()`);
  const edModel = `monaco.editor.getEditors()[0].getModel()`;
  expect(
    'Edit opens a page (not a dialog) with breadcrumbs and the Monaco editor holding the file',
    (await until(`window.monaco && monaco.editor.getEditors().length === 1 && !!document.querySelector('#view .monaco-editor .view-lines')`, 10000)) &&
      (await js(`document.querySelector('#view .crumbs').innerText.replace(/\\s+/g, ' ').trim() === 'Sites › example.com' && !t.modal() && ${edModel}.getValue() === ${JSON.stringify(READS.nginx.sites[0].content)} && ${edModel}.getLanguageId() === 'nginx' && document.querySelector('#nav button.active').innerText.includes('Sites')`)),
    await js(`t.view()`)
  );
  const tokens = await js(`monaco.editor.tokenize('server { listen 80; proxy_pass http://127.0.0.1:3000; set $a "x$host"; } # c', 'nginx')[0].map((t) => t.type)`);
  expect('nginx syntax is highlighted', ['keyword.nginx', 'type.nginx', 'number.nginx', 'string.link.nginx', 'variable.nginx', 'comment.nginx'].every((t) => tokens.includes(t)), JSON.stringify(tokens));
  // The full editor is loaded (suggestions, hover, formatting), not just Monaco's core API.
  await js(`(() => { const e = monaco.editor.getEditors()[0]; e.getModel().setValue('server {\\nlisten 80;\\n location / {\\nreturn 200;\\n}\\n}\\n'); return e.getAction('editor.action.formatDocument').run(); })()`);
  expect(
    'the editor has suggestions and hover, and formats nginx',
    (await js(`(() => { const e = monaco.editor.getEditors()[0]; return !!e.getContribution('editor.contrib.suggestController') && !!e.getContribution('editor.contrib.contentHover'); })()`)) &&
      (await until(`${edModel}.getValue() === 'server {\\n    listen 80;\\n    location / {\\n        return 200;\\n    }\\n}\\n'`)),
    await js(`${edModel}.getValue()`)
  );
  await js(`${edModel}.setValue('server {\\n    listen 80\\n    server_name example.com;\\n}\\n')`);
  expect('the editor flags a missing semicolon', await until(`document.querySelector('#view .problems').innerText.includes('1 warning') && t.view().includes('Unsaved changes')`), await js(`document.querySelector('#view .editor-status').innerText`));

  const generated = 'server {\n    listen 80;\n    server_name example.com;\n    gzip on;\n}\n';
  script.push(reply('```nginx\n' + generated + '```'));
  await js(`(() => { const p = document.querySelector('#view .ai-prompt'); p.value = 'turn on gzip'; t.btn('Generate').click(); })()`);
  expect('AI output lands in the editor without its fences, then the diff opens', await until(`${edModel}.getValue() === ${JSON.stringify(generated)} && !!document.querySelector('#view .monaco-diff-editor') && t.view().includes('Showing what changed')`, 8000), await js(`[${edModel}.getValue(), t.view()]`));
  const genReq = modelRequests[modelRequests.length - 1];
  expect('the AI is given the current text and the request, and nothing ran on the server', genReq.system.includes('nginx configuration') && genReq.messages[0].content.includes('listen 80\n    server_name') && genReq.messages[0].content.includes('turn on gzip') && changes().length === 0, JSON.stringify([genReq.messages, changes()]).slice(0, 800));

  await js(`t.btn('Sites', document.querySelector('#view .crumbs')).click()`);
  expect('leaving keeps the edits as a draft, shown in the Sites table', await until(`t.view().includes('Unsaved edits')`, 8000), await js(`t.view()`));
  await js(`document.querySelector('#view button.link').click()`);
  expect('coming back restores the draft', await until(`window.monaco && monaco.editor.getEditors().length === 1 && ${edModel}.getValue() === ${JSON.stringify(generated)} && t.view().includes('unsaved edits from earlier')`, 8000), await js(`t.view()`));

  await js(`t.btn('Save & reload nginx').click()`);
  expect('save opens the review for this file', await until(`t.modalText().includes('Save example.com and reload nginx')`, 8000), await js(`t.modalText()`));
  await js(`t.btn('Run command', t.modal()).click()`);
  expect('approved: the generated config is written and the page shows it saved', await until(`t.view().includes('Saved on the server')`, 8000), await js(`t.view()`));
  const written = stdins[ran.findIndex((l) => /cat > "\$f"/.test(l))];
  expect('the file content written is exactly the editor text', written === generated, JSON.stringify([written, changes()]));

  // ---- a deploy in progress shows on the screen, in the menu and on the taskbar button
  const win = BrowserWindow.getAllWindows()[0];
  const taskbar = { progress: [], overlay: [] };
  const setProgressBar = win.setProgressBar.bind(win);
  const setOverlayIcon = win.setOverlayIcon.bind(win);
  win.setProgressBar = (v, o) => (taskbar.progress.push([v, o && o.mode]), setProgressBar(v, o));
  win.setOverlayIcon = (img, d) => (taskbar.overlay.push(img ? [img.getSize().width, d] : null), setOverlayIcon(img, d));
  ACTIVITY.deploying = true;
  await js(`t.nav('Deployments')`);
  expect('the deploy is listed with its current step', await until(`t.view().includes('app') && t.view().includes('pushed to GitHub') && t.view().includes('docker compose up -d --build --remove-orphans')`, 8000), await js(`t.view()`));
  expect('the history lists every deploy across repositories, newest first', await until(`t.view().includes('4 deploys') && t.view().indexOf('second app deploy') < t.view().indexOf('blog went wrong') && t.view().includes('old (removed project)')`, 8000), await js(`t.view()`));
  await js(`[...document.querySelectorAll('#view tr.clickable')].find((r) => r.textContent.includes('me/app')).click()`);
  expect('picking a repository shows only its deploys', await until(`t.view().includes('2 deploys of me/app') && t.view().includes('first app deploy') && !t.view().includes('blog went wrong')`, 8000), await js(`t.view()`));
  expect('a pruned log is marked as removed', await until(`t.view().includes('Log removed')`, 2000), await js(`t.view()`));
  await js(`[...document.querySelectorAll('#view tr.clickable')].find((r) => r.textContent.includes('me/app')).click()`);
  expect('clicking it again shows all repositories', await until(`t.view().includes('4 deploys') && t.view().includes('blog went wrong')`, 8000), await js(`t.view()`));
  expect('the menu shows the count', await until(`document.querySelector('#nav .nav-count:not(.hidden)')?.textContent === '1'`, 4000), await js(`document.getElementById('nav').innerText`));
  const busy = Date.now() + 4000;
  while (Date.now() < busy && !(taskbar.overlay.some(Boolean) && win.getTitle().includes('1 deploying'))) await wait(100);
  expect('the taskbar button gets a moving progress bar, a count badge and a title', JSON.stringify(taskbar.progress[0]) === '[1,"indeterminate"]' && JSON.stringify(taskbar.overlay.find(Boolean)) === '[32,"1 deploying"]' && win.getTitle() === 'VPS Manager — 1 deploying', JSON.stringify([taskbar, win.getTitle()]));
  ACTIVITY.deploying = false;
  const idle = Date.now() + 8000;
  while (Date.now() < idle && win.getTitle() !== 'VPS Manager') await wait(100);
  expect('when it finishes, the taskbar button and the menu go back to normal', JSON.stringify(taskbar.progress[taskbar.progress.length - 1]) === '[-1,"none"]' && taskbar.overlay[taskbar.overlay.length - 1] === null && win.getTitle() === 'VPS Manager' && (await until(`!!document.querySelector('#nav .nav-count.hidden')`, 2000)), JSON.stringify([taskbar, win.getTitle()]));

  // ---- several servers: switch from the top bar; a review left open for the old one is cancelled
  await js(`window.api.invoke('servers:add', { name: 'Staging', host: 'stage-host', username: 'deploy', authType: 'agent' })`);
  await js(`t.nav('Sites')`);
  await until(`!!t.btn('Disable')`, 8000);
  await js(`t.btn('Disable').click()`);
  expect('a review is open on the first server', await until(`t.modalText().includes('deploy@test-host')`), await js(`t.modalText()`));
  ran.length = 0;
  await js(`document.getElementById('conn-pill').click()`);
  expect('the server pill lists both servers', await until(`(document.querySelector('.server-menu:not(.hidden)')?.innerText || '').includes('Staging') && document.querySelector('.server-menu').innerText.includes('deploy@test-host')`), await js(`document.querySelector('.server-menu')?.innerText`));
  await js(`[...document.querySelectorAll('.server-option')].find((b) => b.innerText.includes('Staging')).click()`);
  expect('picking one connects to it and the pill shows it', await until(`document.getElementById('conn-pill').innerText.includes('Staging') && document.getElementById('conn-pill').classList.contains('online')`, 8000), await js(`document.getElementById('conn-pill').innerText`));
  expect('the pill shows the name and address and nothing else', /^\s*Staging\s*deploy@stage-host\s*$/.test(await js(`document.getElementById('conn-pill').textContent`)), await js(`document.getElementById('conn-pill').textContent`));
  expect('the open review for the old server is closed and nothing ran', (await until(`!t.modal()`)) && changes().length === 0, JSON.stringify([await js(`t.modalText()`), changes()]));
  expect('the screen reloads from the new server', await until(`t.view().includes('example.com')`, 8000), await js(`t.view()`));
  await js(`t.btn('Disable').click()`);
  expect('reviews now target the new server', await until(`t.modalText().includes('deploy@stage-host')`), await js(`t.modalText()`));
  await js(`t.btn('Cancel', t.modal()).click()`);
  const list = await js(`window.api.invoke('servers:list')`);
  expect('both servers are saved, the new one active', list.ok && list.data.servers.length === 2 && list.data.servers.find((x) => x.id === list.data.active).name === 'Staging', JSON.stringify(list));

  // ---- duplicating a server keeps how to connect (user, key, saved secret) under a new name
  await js(`window.api.invoke('settings:save', { connection: { id: ${JSON.stringify(list.data.active)}, authType: 'password', secret: 'pw-123' } })`);
  await js(`t.nav('Settings')`);
  await until(`!!t.btn('Duplicate')`, 8000);
  await js(`t.btn('Duplicate', [...document.querySelectorAll('#view .server-row')].find((r) => r.innerText.includes('Staging'))).click()`);
  expect('duplicate opens the copy for editing', await until(`t.view().includes('Connection: Staging (copy)')`, 8000), await js(`t.view()`));
  const after = (await js(`window.api.invoke('servers:list')`)).data;
  const copy = after.servers.find((x) => x.name === 'Staging (copy)');
  const orig = after.servers.find((x) => x.name === 'Staging');
  expect('the copy has the same user, auth and saved password, and the original stays active', copy && copy.id !== orig.id && copy.host === 'stage-host' && copy.username === 'deploy' && copy.authType === 'password' && copy.hasSecret && after.active === orig.id, JSON.stringify(after));

  // ---- Files: a read-only look at the web root
  // The Deployments button also holds its count badge, so match on how a label starts.
  const inNav = `((x) => [...document.querySelectorAll('#nav button')].some((b) => b.textContent.trim().startsWith(x)))`;
  await js(`t.nav('Files')`);
  expect('Files opens in /var/www/html, folders first', await until(`t.view().includes('wp-content') && t.view().includes('index.php') && document.querySelector('#view .crumbs').innerText.replace(/\\s+/g, ' ').trim() === '/ › var › www › html'`, 8000), await js(`t.view()`));
  await js(`t.btn('index.php', document.getElementById('view')).click()`);
  expect('a file opens as text, with the way back up', await until(`t.view().includes('<?php echo "hi";') && !!t.btn('Back to folder')`, 8000), await js(`t.view()`));
  await js(`t.btn('www', document.querySelector('#view .crumbs')).click()`);
  expect('the breadcrumbs go back up', await until(`!!document.querySelector('#view .crumbs') && document.querySelector('#view .crumbs').innerText.replace(/\\s+/g, ' ').trim() === '/ › var › www'`, 8000), await js(`t.view()`));

  // ---- Repositories: runtime and framework versions, their support status and CVEs
  await js(`t.nav('Repositories')`);
  expect('a repository shows the versions it runs', await until(`t.view().includes('Node.js 20.11.1') && t.view().includes('Next.js 16.5.3')`, 8000), await js(`t.view()`));
  await js(`document.querySelector('.repo-toggle').click()`);
  const stack = await js(`t.view()`);
  expect('its details give support status, the upgrade and the CVEs', /End of life/.test(stack) && stack.includes('26.15.1') && stack.includes('CVE-2026-1') && stack.includes('container app-web-1'), stack);
  expect('PHP from the distribution is not matched against CVEs', stack.includes('not checked') && (await js(`document.querySelectorAll('.repo-detail .table-wrap')[1].querySelectorAll(':scope tbody tr').length`)) === 1, stack);

  // ---- a basic server: no GitHub deploys, auto-deploy or Vultr
  expect('a full server has every screen', await js(`['Deployments', 'Auto-deploy', 'DNS', 'Instance', 'Files', 'Docker'].every(${inNav})`), await js(`document.getElementById('nav').innerText`));
  await js(`window.api.invoke('settings:save', { connection: { id: ${JSON.stringify(orig.id)}, profile: 'basic' } })`);
  expect(
    'a basic server keeps Files, Docker and Sites and drops Deployments, Auto-deploy, DNS and Instance',
    await until(`!['Deployments', 'Auto-deploy', 'DNS', 'Instance'].some(${inNav}) && ['Overview', 'Sites', 'Docker', 'Files', 'Server patches', 'Settings'].every(${inNav})`, 8000),
    await js(`document.getElementById('nav').innerText`)
  );
  await js(`t.nav('Sites')`);
  expect('its Sites screen has no GitHub, auto-deploy or DNS buttons', (await until(`t.view().includes('example.com') && !!t.btn('Edit')`, 8000)) && (await js(`!t.btn('Launch from GitHub') && !t.btn('Auto-deploy', document.getElementById('view')) && !t.btn('Point DNS here')`)), await js(`t.view()`));
  modelRequests.length = 0;
  script.push(reply('Nothing to do.'));
  await js(`window.api.invoke('chat:send', { text: 'hello' })`);
  await until(`t.chat().includes('Nothing to do.')`, 8000);
  const basicTools = modelRequests.length ? modelRequests[0].tools.map((x) => x.name) : [];
  expect('the assistant has no deploy, GitHub or Vultr tools there', basicTools.includes('docker_list') && !basicTools.some((n) => /^(deploy|github|vultr|activity)_/.test(n)) && /basic server/.test(modelRequests[0].system), JSON.stringify(basicTools));

  // ---- themes: picked in Settings, applied at once (page, window buttons), saved, and used from the first paint
  const bars = [];
  const setBar = win.setTitleBarOverlay.bind(win);
  win.setTitleBarOverlay = (o) => (bars.push(o), setBar(o));
  const pickTheme = (id) => js(`document.querySelector('.theme-option input[value="${id}"]').click()`);
  const bg = () => js(`getComputedStyle(document.documentElement).getPropertyValue('--bg').trim()`);
  await js(`t.nav('Settings')`);
  expect('Settings offers the six themes, with the current one ticked', await until(`document.querySelectorAll('.theme-option').length === 6 && document.querySelector('.theme-option :checked').value === 'original'`, 8000), await js(`t.view()`));
  const looks = new Set([await bg()]);
  for (const id of ['daylight', 'aurora', 'console', 'hardware', 'blocks']) {
    await pickTheme(id);
    await until(`document.documentElement.dataset.theme === '${id}'`);
    looks.add(await bg());
  }
  await wait(300);
  expect('each theme restyles the page', looks.size === 6, [...looks].join(' '));
  expect('and the native window buttons', bars.length === 5 && new Set(bars.map((b) => `${b.color}/${b.height}`)).size === 5, JSON.stringify(bars));
  const themed = await js(`window.api.invoke('settings:get')`);
  expect('the choice is saved', themed.data.theme === 'blocks', JSON.stringify(themed.data.theme));
  await js(`window.api.invoke('settings:save', { theme: 'no-such-theme' })`);
  expect('an unknown theme is ignored', (await js(`window.api.invoke('settings:get')`)).data.theme === 'blocks');
  expect('every screen is still in the menu, by name', await js(`['Overview', 'Sites', 'Docker', 'Files', 'Server patches', 'Settings'].every(${inNav})`));

  // ---- pinned sites: in the menu itself down the side, behind an arrow on Sites along the top
  const seen = (sel) => `!!document.querySelector('#nav ${sel}')?.checkVisibility()`;
  const press = (key) => js(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: '${key}', bubbles: true }))`);
  await js(`t.nav('Sites')`);
  await until(`!!t.btn('Traffic', document.getElementById('view'))`);
  await js(`t.btn('Traffic', document.getElementById('view')).click()`);
  await until(`!!t.btn('Pin to menu')`);
  await js(`t.btn('Pin to menu').click()`);
  expect('a pinned site is listed in a side menu', (await until(seen('.nav-pin.active'))) && !(await js(seen('.nav-more'))));
  await js(`t.nav('Settings')`);
  await until(`document.querySelectorAll('.theme-option').length === 6`);
  await pickTheme('blocks');
  expect('blocks: a pinned site shows its letter, not an icon', await until(`((p) => getComputedStyle(p, '::before').content.startsWith('"E"') && !p.querySelector('.icon').checkVisibility())(document.querySelector('.nav-pin'))`), await js(`getComputedStyle(document.querySelector('.nav-pin'), '::before').content`));
  for (const id of ['aurora', 'console']) {
    await pickTheme(id);
    expect(`${id}: pinned sites stay out of the top menu`, (await until(seen('.nav-more'))) && !(await js(seen('.nav-pin'))));
  }
  await js(`document.querySelector('.nav-more').click()`);
  expect('the arrow on Sites lists them', (await js(seen('.nav-pin'))) && (await js(`document.activeElement.className.includes('nav-pin') && document.querySelector('.nav-more').getAttribute('aria-expanded') === 'true'`)));
  await press('Escape');
  expect('Escape closes the list', !(await js(seen('.nav-pin'))) && (await js(`document.activeElement.className === 'nav-more'`)));
  await js(`document.querySelector('.nav-more').click(); document.getElementById('view').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))`);
  expect('and so does a click elsewhere', !(await js(seen('.nav-pin'))));
  await js(`document.querySelector('.nav-more').click(); document.querySelector('.nav-pin').click()`);
  expect('picking one opens its traffic and closes the list', (await until(`!!t.btn('Unpin from menu') && t.view().includes('example.com')`)) && !(await js(seen('.nav-pin'))) && (await js(`!!document.querySelector('.nav-sites .active')`)));
  await js(`t.btn('Unpin from menu').click()`);
  expect('with nothing pinned the arrow is gone', await until(`!document.querySelector('.nav-more')`));
  await js(`t.nav('Settings')`);
  await until(`document.querySelectorAll('.theme-option').length === 6`);
  await pickTheme('original');
  expect('and Original comes back', await until(`document.documentElement.dataset.theme === 'original'`) && (await bg()) === '#07080c', await bg());

  expect('no console errors', errors.length === 0, JSON.stringify(errors));
  console.log(failures ? `${failures} FAILED` : 'ALL PASSED');
  app.exit(failures ? 1 : 0);
});
