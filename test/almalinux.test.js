'use strict';
// AlmaLinux (and the rest of the RHEL family, back to CentOS 7): what the app does differently from Ubuntu.
const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('child_process');
const { Ssh, ops, newOp } = require('../src/main/ssh');
const createPlatform = require('../src/main/remote/platform');
const createNginx = require('../src/main/remote/nginx');
const createTraffic = require('../src/main/remote/traffic');
const createSecurity = require('../src/main/remote/security');
const { classify } = require('../src/main/remote/activity');
const defineActions = require('../src/main/actions');

const PY = ['python3', 'python'].find((p) => spawnSync(p, ['-c', 'import sys; sys.exit(0 if sys.version_info[0] == 3 else 1)']).status === 0);
const ALMA = { family: 'rhel', pm: 'dnf', id: 'almalinux', name: 'AlmaLinux 10.0 (Purple Lion)', version: '10.0', selinux: true };

/** An Ssh whose reads answer from `reads` ([substring, stdout, exit code]); changes are only planned. */
function fakeSsh(reads = []) {
  const ssh = new Ssh();
  ssh.info = { host: '203.0.113.5', username: 'root', isRoot: true };
  ssh.session = 1;
  ssh.asked = [];
  ssh.client = {};
  ssh.exec = async function (cmd, opts = {}) {
    if (!opts.read) return Ssh.prototype.exec.call(this, cmd, opts);
    ssh.asked.push(cmd);
    const hit = reads.find(([k]) => `${cmd}\n${opts.input || ''}`.includes(k));
    return { code: hit ? hit[2] || 0 : 0, stdout: hit ? hit[1] : '', stderr: '' };
  };
  return ssh;
}

async function plan(fn) {
  const op = newOp();
  await ops.run(op, fn);
  return op.steps;
}

test('the platform is read once per connection, and an unreadable one is treated as Ubuntu', async () => {
  const ssh = fakeSsh([['/etc/os-release', JSON.stringify(ALMA)]]);
  const platform = createPlatform(ssh);
  assert.strictEqual((await platform.info()).family, 'rhel');
  await platform.info();
  assert.strictEqual(ssh.asked.length, 1);
  ssh.session = 2; // reconnected, perhaps to another server
  await platform.info();
  assert.strictEqual(ssh.asked.length, 2);

  const broken = createPlatform(fakeSsh([['/etc/os-release', 'not json']]));
  assert.deepStrictEqual([(await broken.info()).family, (await broken.info()).selinux], ['debian', false]);
});

test('the probe sorts os-release into a family', { skip: !PY && 'python not installed' }, () => {
  const run = (osr) => {
    const code = createPlatform.PROBE.replace("open('/etc/os-release')", `${JSON.stringify(osr)}.splitlines()`);
    return JSON.parse(spawnSync(PY, ['-I', '-c', code]).stdout);
  };
  assert.strictEqual(run('ID="almalinux"\nID_LIKE="rhel centos fedora"\nVERSION_ID="10.0"\nPRETTY_NAME="AlmaLinux 10.0 (Purple Lion)"').family, 'rhel');
  assert.strictEqual(run('ID="rocky"\nID_LIKE="rhel centos fedora"').family, 'rhel');
  const ubuntu = run('ID=ubuntu\nID_LIKE=debian\nVERSION_ID="24.04"\nPRETTY_NAME="Ubuntu 24.04 LTS"');
  assert.deepStrictEqual([ubuntu.family, ubuntu.name, ubuntu.version], ['debian', 'Ubuntu 24.04 LTS', '24.04']);
});

test('on AlmaLinux a new proxy site gets the sites-enabled include and the SELinux switch; Ubuntu gets neither', async () => {
  const reads = [['test -e', '', 1]];
  const input = { name: 'a.com', type: 'proxy', domains: 'a.com', upstreamPort: 3000 };

  const alma = await plan(() => createNginx(fakeSsh(reads), createPlatform.fixed(ALMA)).create(input));
  assert.strictEqual(alma.length, 2);
  assert.match(alma[0].cmd, /mkdir -p "\$b" "\$\(dirname "\$f"\)"/, 'sites-available does not exist there yet');
  assert.match(alma[0].cmd, /setsebool -P httpd_can_network_connect 1/);
  assert.match(alma[0].what, /httpd_can_network_connect/);
  assert.match(alma[1].cmd, /sed -i -E .*sites-enabled/);
  assert.match(alma[1].cmd, /cp -a "\$confbak" "\$conf"/, 'nginx.conf is put back if the test fails');
  assert.match(alma[1].what, /include \/etc\/nginx\/sites-enabled\/\*;/);
  assert.ok(alma[1].cmd.indexOf('sed -i') < alma[1].cmd.indexOf('ln -sfn'));

  const ubuntu = await plan(() => createNginx(fakeSsh(reads)).create(input));
  assert.strictEqual(ubuntu.length, 2);
  assert.ok(!ubuntu.some((s) => /setsebool|sed -i|dirname/.test(s.cmd)), 'nothing new is shown to Ubuntu users');
});

test('on AlmaLinux a static site outside /var/www is labelled for nginx, and PHP-FPM is found at its socket', async () => {
  const alma = () => createNginx(fakeSsh([['test -e', '', 1], ['fpm', '/run/php-fpm/www.sock\n']]), createPlatform.fixed(ALMA));
  const steps = await plan(() => alma().create({ name: 'docs.io', type: 'static', domains: 'docs.io', root: '/opt/apps/docs' }));
  assert.deepStrictEqual(steps.map((s) => s.what.split(/[ :]/)[0]), ['Back', 'SELinux', 'Link']);
  assert.match(steps[1].cmd, /semanage fcontext -a -t httpd_sys_content_t "\$d\(\/\.\*\)\?"/);
  assert.ok(!/setsebool/.test(steps[0].cmd), 'a static site does not connect anywhere');

  const inWww = await plan(() => alma().create({ name: 'w.io', type: 'static', domains: 'w.io', root: '/var/www/w' }));
  assert.strictEqual(inWww.length, 2, '/var/www already has the right label');

  const fpm = await plan(() => alma().create({ name: 'shop.io', type: 'laravel-fpm', domains: 'shop.io', root: '/opt/apps/shop' }));
  assert.match(fpm[0].input, /fastcgi_pass unix:\/run\/php-fpm\/www\.sock;/);
  assert.match(fpm[1].cmd, /httpd_sys_rw_content_t "\$d\(\/\.\*\)\?"[^]*\/opt\/apps\/shop\/bootstrap\/cache/);

  const none = createNginx(fakeSsh([['test -e', '', 1]]), createPlatform.fixed(ALMA));
  await assert.rejects(plan(() => none.create({ name: 'x.io', type: 'laravel-fpm', domains: 'x.io', root: '/opt/x/y' })), /dnf install php-fpm/);
  const centos = createNginx(fakeSsh([['test -e', '', 1]]), createPlatform.fixed({ ...ALMA, pm: 'yum' }));
  await assert.rejects(plan(() => centos.create({ name: 'x.io', type: 'laravel-fpm', domains: 'x.io', root: '/opt/x/y' })), /yum install php-fpm/);
});

test('certbot and sysstat install with dnf where there is no apt', () => {
  const cmd = createNginx(fakeSsh()).certbotCommand({ domains: ['a.com'], email: 'me@example.com' });
  assert.match(cmd, /if command -v apt-get[^]*apt-get install[^]*else[^]*pm=\$\(command -v dnf \|\| command -v yum\)\n\s+"\$pm" install -y -q epel-release\n\s+"\$pm" install -y -q certbot python3-certbot-nginx \|\| "\$pm" install -y -q certbot python2-certbot-nginx/);
  const history = require('../src/main/remote/system')({}).ENABLE_HISTORY;
  assert.match(history, /else\n\s+"\$\(command -v dnf \|\| command -v yum\)" install -y -q sysstat/);
  assert.ok(!/enable --now/.test(history + cmd), 'systemd 219 on CentOS 7 has no "enable --now"');
  assert.match(history, /sed -i -E .*\/etc\/cron\.d\/sysstat/, 'CentOS 7 samples from cron, not a timer');
});

test('package commands follow the platform', async () => {
  const s = createSecurity({});
  assert.strictEqual(s.refreshCommand('dnf'), 'dnf -y makecache --refresh 2>&1');
  assert.strictEqual(s.upgradeCommand(['kernel', 'openssl-libs'], 'dnf'), 'dnf -y upgrade kernel openssl-libs 2>&1');
  assert.strictEqual(s.upgradeCommand([], 'dnf'), 'dnf -y upgrade 2>&1');
  assert.strictEqual(s.refreshCommand('yum'), 'yum clean expire-cache 2>&1; yum -y makecache 2>&1');
  assert.strictEqual(s.upgradeCommand(['openssl'], 'yum'), 'yum -y upgrade openssl 2>&1');
  assert.match(s.upgradeCommand(['nginx']), /apt-get install -y --only-upgrade .* nginx 2>&1$/);
  assert.match(s.refreshCommand('apt'), /apt-get update/);

  const ran = [];
  const actions = defineActions({ ssh: {}, store: {}, security: s, platform: createPlatform.fixed(ALMA), shellJob: async (title, cmd) => ran.push([title, cmd]) });
  await actions.find((a) => a.id === 'system:upgrade').run({ packages: ['NetworkManager', 'libstdc++'] });
  await actions.find((a) => a.id === 'system:aptRefresh').run();
  assert.deepStrictEqual(ran, [['Upgrade 2 packages', 'dnf -y upgrade NetworkManager libstdc++ 2>&1'], ['dnf makecache', 'dnf -y makecache --refresh 2>&1']]);
  await assert.rejects(async () => actions.find((a) => a.id === 'system:upgrade').run({ packages: ['x; reboot'] }), /Not a valid package name/);
});

test('the updates scan reads dnf: upgrades, security advisories, reboot and dnf-automatic', { skip: !PY && 'python not installed' }, () => {
  const fake = {
    'repoquery --upgrades': [
      ['kernel|x86_64|6.12.0-55.12.1.el10_0|baseos|kernel-6.12.0-55.12.1.el10_0.src.rpm', 'openssl-libs|x86_64|1:3.2.2-16.el10_0.4|baseos|openssl-3.2.2-16.el10_0.4.src.rpm', 'tzdata|noarch|2025b-1.el10|baseos|tzdata-2025b-1.el10.src.rpm', 'newdep|x86_64|1.0-1.el10|appstream|newdep-1.0-1.el10.src.rpm', ''].join('\n'),
      0,
    ],
    'rpm -q': ['kernel|x86_64|6.12.0-55.el10|kernel-6.12.0-55.el10.src.rpm\nkernel|x86_64|6.12.0-55.9.1.el10_0|kernel-6.12.0-55.9.1.el10_0.src.rpm\nopenssl-libs|x86_64|1:3.2.2-16.el10|openssl-3.2.2-16.el10.src.rpm\ntzdata|noarch|2025a-1.el10|tzdata-2025a-1.el10.src.rpm\npackage newdep is not installed\n', 1],
    'updateinfo list': ['ALSA-2025:7482 Important/Sec. kernel-6.12.0-55.12.1.el10_0.x86_64\nALSA-2025:7482 Important/Sec. kernel-core-6.12.0-55.12.1.el10_0.x86_64\nALSA-2025:9001 Moderate/Sec.  openssl-libs-1:3.2.2-16.el10_0.4.x86_64\n', 0],
    'versionlock list': ['nginx-2:1.26.3-1.el10.*\n', 0],
    'needs-restarting': ['Core libraries or services have been updated since boot-up:\n  * kernel\n  * glibc\n\nReboot is required to fully utilize these updates.\n', 1],
    'is-active dnf-automatic-install.timer': ['inactive\n', 3],
    'is-active dnf-automatic.timer': ['active\n', 0],
    LastTriggerUSec: ['@1765300000\n', 0],
  };
  const prelude = `
import json, os, shutil, subprocess, sys, types, builtins
FAKE = json.loads(sys.stdin.read())
shutil.which = lambda n: '/usr/bin/dnf' if n == 'dnf' else None
os.uname = lambda: types.SimpleNamespace(release='6.12.0-55.9.1.el10_0.x86_64')
def run(args, **kw):
    line = ' '.join(args)
    for k, (out, code) in FAKE.items():
        if k in line:
            return types.SimpleNamespace(stdout=out, stderr='', returncode=code)
    return types.SimpleNamespace(stdout='', stderr='', returncode=127)
subprocess.run = run
_open = builtins.open
def fake_open(p, *a, **kw):
    if p == '/etc/os-release':
        return iter(['ID="almalinux"\\n', 'VERSION_ID="10.0"\\n', 'PRETTY_NAME="AlmaLinux 10.0 (Purple Lion)"\\n'])
    if p == '/etc/dnf/automatic.conf':
        import io
        return io.StringIO('[commands]\\nupgrade_type = security\\napply_updates = yes\\n')
    return _open(p, *a, **kw)
builtins.open = fake_open
`;
  const r = spawnSync(PY, ['-I', '-c', prelude + createSecurity.UPDATES_SCRIPT], { input: JSON.stringify(fake) });
  assert.strictEqual(r.status, 0, String(r.stderr));
  const d = JSON.parse(r.stdout);
  assert.deepStrictEqual([d.manager, d.osId, d.osVersion], ['dnf', 'almalinux', '10.0']);
  assert.deepStrictEqual(d.updates.map((u) => u.name), ['kernel', 'openssl-libs', 'tzdata'], 'a package that is not installed is not an update');
  const [kernel, openssl, tzdata] = d.updates;
  assert.deepStrictEqual([kernel.installed, kernel.available, kernel.security, kernel.suites], ['6.12.0-55.9.1.el10_0', '6.12.0-55.12.1.el10_0', true, ['baseos']]);
  assert.deepStrictEqual(kernel.advisories, [{ id: 'ALSA-2025:7482', severity: 'Important' }]);
  assert.deepStrictEqual([openssl.source, openssl.installed, openssl.advisories[0].id], ['openssl', '1:3.2.2-16.el10', 'ALSA-2025:9001']);
  assert.deepStrictEqual([tzdata.security, tzdata.advisories], [false, []]);
  assert.deepStrictEqual(d.held, ['nginx-2:1.26.3-1.el10.*']);
  assert.deepStrictEqual([d.rebootRequired, d.rebootPackages, d.keptBack], [true, ['glibc', 'kernel'], []]);
  assert.deepStrictEqual(d.unattended, { tool: 'dnf-automatic', installed: false, enabled: true, scope: 'security', lastRun: 1765300000 });
});

test('a site log on AlmaLinux belongs to nginx, and cron is installed if the server has none', async () => {
  assert.match(createTraffic.rotateConfig('/x.log', { maxSizeMb: 5, keep: 1 }), /create 0640 www-data adm/);
  const site = { name: 'a.com', kind: 'site', path: '/etc/nginx/sites-available/a.com', content: 'server {\n    server_name a.com;\n}\n', summary: { domains: ['a.com'] } };
  const nginx = { list: async () => ({ sites: [site] }), save: async () => {} };
  const steps = await plan(() => createTraffic(fakeSsh(), nginx, createPlatform.fixed(ALMA)).addSiteLog({ name: 'a.com', maxSizeMb: 20 }));
  assert.match(steps.find((s) => s.cmd.includes('logrotate.d')).input, /create 0640 nginx root/);
  const cron = steps.find((s) => s.cmd.includes('/etc/cron.d/vps-manager-log-a_com'));
  assert.match(cron.cmd, /command -v crond >\/dev\/null; then "\$\(command -v dnf \|\| command -v yum\)" install -y -q cronie/);
  assert.match(cron.input, /logrotate -s/);
});

test('dnf, yum and rpm runs show as system packages; reads do not', () => {
  const kind = (a) => (classify(a) || {}).kind || null;
  assert.strictEqual(kind('/usr/bin/python3 /usr/bin/dnf -y upgrade'), 'apt');
  assert.strictEqual(kind('/usr/bin/python3 /usr/bin/dnf install -y nginx'), 'apt');
  assert.strictEqual(kind('/usr/bin/python3 /usr/bin/dnf-automatic /etc/dnf/automatic.conf --timer'), 'apt');
  assert.strictEqual(kind('rpm -Uvh foo.rpm'), 'apt');
  assert.strictEqual(kind('/usr/bin/python3 /usr/bin/dnf -q repoquery --upgrades --latest-limit 1'), null);
  assert.strictEqual(kind('/usr/bin/python3 /usr/bin/dnf check-update'), null);
  assert.strictEqual(kind('/usr/bin/python3 /usr/bin/dnf -q updateinfo list --updates --security'), null);
  assert.strictEqual(kind('rpm -qi nginx'), null);
});

test('server commands that remove packages or drop the guards are flagged on AlmaLinux too', () => {
  const actions = defineActions({ ssh: {}, store: {} });
  const cmd = actions.find((a) => a.id === 'server:command');
  for (const c of ['dnf remove -y nginx', 'dnf -y autoremove', 'setenforce 0', 'firewall-cmd --permanent --remove-service=ssh']) {
    assert.strictEqual(cmd.review({ command: c, purpose: 'x' }).danger, true, c);
  }
  for (const c of ['dnf -q check-update', 'firewall-cmd --list-all', 'getenforce']) {
    assert.ok(!cmd.review({ command: c, purpose: 'x' }).danger, c);
  }
});

// ---------------------------------------------------------------- CentOS 7
// yum 3, Python 3.6 (once installed), systemd 219, git 1.8.3, OpenSSH 7.4.

const UPDATES_PRELUDE = (which, uname) => `
import json, os, shutil, subprocess, sys, types, builtins, io
FAKE = json.loads(sys.stdin.read())
shutil.which = lambda n: '/usr/bin/' + n if n in ${JSON.stringify(which)} else None
os.uname = lambda: types.SimpleNamespace(release=${JSON.stringify(uname)})
def run(args, **kw):
    assert 'capture_output' not in kw and 'text' not in kw, 'Python 3.6 has neither'
    line = ' '.join(args)
    for k, (out, code) in FAKE['run'].items():
        if k in line:
            return types.SimpleNamespace(stdout=out, stderr='', returncode=code)
    return types.SimpleNamespace(stdout='', stderr='', returncode=127)
subprocess.run = run
_open = builtins.open
def fake_open(p, *a, **kw):
    if p in FAKE['files']:
        return io.StringIO(FAKE['files'][p])
    return _open(p, *a, **kw)
builtins.open = fake_open
`;

test('the updates scan reads yum on CentOS 7: wrapped lines, no advisories, yum-cron', { skip: !PY && 'python not installed' }, () => {
  const fake = {
    files: {
      '/etc/os-release': 'ID="centos"\nID_LIKE="rhel fedora"\nVERSION_ID="7"\nPRETTY_NAME="CentOS Linux 7 (Core)"\n',
      '/etc/yum/yum-cron.conf': '[commands]\nupdate_cmd = default\napply_updates = no\n',
    },
    run: {
      'yum -q check-update': [
        [
          '',
          'kernel.x86_64                     3.10.0-1160.119.1.el7              updates',
          'openssl-libs.x86_64               1:1.0.2k-26.el7_9                  updates',
          'python-perf.x86_64                3.10.0-1160.119.1.el7              updates',
          'a-very-long-package-name-that-wraps.noarch',
          '                                  2.0-3.el7                          epel',
          'Obsoleting Packages',
          'grub2.x86_64                      1:2.02-0.87.el7                    updates',
          '    grub2.x86_64                  1:2.02-0.86.el7                    @base',
          '',
        ].join('\n'),
        100,
      ],
      'rpm -q': ['a-very-long-package-name-that-wraps|noarch|2.0-1.el7|a-very-long-2.0-1.el7.src.rpm\nkernel|x86_64|3.10.0-1160.el7|kernel-3.10.0-1160.el7.src.rpm\nopenssl-libs|x86_64|1:1.0.2k-25.el7_9|openssl-1.0.2k-25.el7_9.src.rpm\npython-perf|x86_64|3.10.0-1160.el7|kernel-3.10.0-1160.el7.src.rpm\n', 0],
      'updateinfo list security': ['', 0],
      'needs-restarting -r': ['Core libraries or services have been updated:\n  kernel -> 3.10.0-1160.119.1.el7\n  glibc -> 2.17-326.el7_9\n\nReboot is required to ensure that your system benefits from these updates.\n', 1],
      'is-active yum-cron': ['active\n', 0],
    },
  };
  const r = spawnSync(PY, ['-I', '-c', UPDATES_PRELUDE(['yum', 'rpm'], '3.10.0-1160.el7.x86_64') + createSecurity.UPDATES_SCRIPT], { input: JSON.stringify(fake) });
  assert.strictEqual(r.status, 0, String(r.stderr));
  const d = JSON.parse(r.stdout);
  assert.deepStrictEqual([d.manager, d.osId, d.osVersion, d.os], ['yum', 'centos', '7', 'CentOS Linux 7 (Core)']);
  assert.deepStrictEqual(d.updates.map((u) => [u.name, u.installed, u.available, u.suites[0]]), [
    ['a-very-long-package-name-that-wraps', '2.0-1.el7', '2.0-3.el7', 'epel'],
    ['kernel', '3.10.0-1160.el7', '3.10.0-1160.119.1.el7', 'updates'],
    ['openssl-libs', '1:1.0.2k-25.el7_9', '1:1.0.2k-26.el7_9', 'updates'],
    ['python-perf', '3.10.0-1160.el7', '3.10.0-1160.119.1.el7', 'updates'],
  ]);
  assert.deepStrictEqual(d.updates.map((u) => u.source), ['a-very-long', 'kernel', 'openssl', 'kernel'], 'the source package comes from what is installed');
  assert.ok(d.updates.every((u) => !u.security), 'CentOS publishes no advisories');
  assert.deepStrictEqual([d.rebootRequired, d.rebootPackages], [true, ['glibc', 'kernel']]);
  assert.deepStrictEqual(d.unattended, { tool: 'yum-cron', installed: false, enabled: false, scope: 'all', lastRun: null });
});

test('without needs-restarting, a reboot is judged by the kernel alone', { skip: !PY && 'python not installed' }, () => {
  const fake = { files: { '/etc/os-release': 'ID="centos"\n' }, run: { 'yum -q check-update': ['', 0] } };
  // No /boot on the machine running the tests: no kernels are found, so nothing is claimed.
  const r = spawnSync(PY, ['-I', '-c', UPDATES_PRELUDE(['yum'], '3.10.0-1160.el7.x86_64') + createSecurity.UPDATES_SCRIPT.replace("glob.glob('/boot/vmlinuz-*')", "['/boot/vmlinuz-3.10.0-1160.el7.x86_64', '/boot/vmlinuz-3.10.0-1160.119.1.el7.x86_64', '/boot/vmlinuz-0-rescue-abc']")], { input: JSON.stringify(fake) });
  assert.strictEqual(r.status, 0, String(r.stderr));
  const d = JSON.parse(r.stdout);
  assert.deepStrictEqual([d.rebootRequired, d.newestKernel, d.updates], [true, '3.10.0-1160.119.1.el7.x86_64', []]);
});

test('every script sent to the server keeps to what Python 3.6 has', { skip: !PY && 'python not installed' }, async () => {
  const scripts = {};
  const ssh = fakeSsh();
  ssh.python = async (script) => {
    scripts[Object.keys(scripts).length] = script;
    throw new Error('captured');
  };
  const nginx = createNginx(ssh);
  const deploy = require('../src/main/remote/deploy')(ssh, nginx, {});
  const calls = [
    () => createPlatform(ssh).info(),
    () => nginx.list(),
    () => deploy.status(),
    () => createSecurity(ssh).repos(),
    () => createSecurity(ssh).updates(),
    () => require('../src/main/remote/system')(ssh).info(),
    () => require('../src/main/remote/system')(ssh).sample(),
    () => require('../src/main/remote/system')(ssh).history(),
    () => require('../src/main/remote/activity')(ssh).list(),
    () => require('../src/main/remote/activity')(ssh).history(),
    () => require('../src/main/remote/detect')(ssh, { list: async () => ({ sites: [{ name: 'a.com', kind: 'site', enabled: true, content: '', summary: { domains: ['a.com'], targets: ['http://127.0.0.1:3000'], roots: [] } }] }) }, { status: async () => ({ config: { projects: [] } }) }).detect({ name: 'a.com' }),
    () => createTraffic(ssh, { list: async () => ({ sites: [{ name: 'a.com', kind: 'site', path: '/x', content: '', summary: { domains: ['a.com'] } }] }) }).read({ name: 'a.com' }),
  ];
  for (const c of calls) await Promise.resolve().then(c).catch(() => {});
  const all = Object.values(scripts);
  assert.ok(all.length >= 11, `only ${all.length} scripts were captured`);
  all.push(require('fs').readFileSync(require('path').join(__dirname, '..', 'src', 'agent', 'deploy-agent.py'), 'utf8'));
  for (const src of all) {
    assert.ok(!/capture_output|text=True|:=|removeprefix|removesuffix|shlex\.join|fromisoformat/.test(src), `a Python 3.7+ feature in:\n${src.slice(0, 300)}`);
    assert.ok(!/['"]git['"], ['"]-C['"]|git -C /.test(src), 'git 1.8.3 has no -C');
    const r = spawnSync(PY, ['-I', '-c', 'import ast, sys; ast.parse(sys.stdin.read(), feature_version=(3, 6))'], { input: src });
    assert.strictEqual(r.status, 0, `${String(r.stderr).slice(-400)}\n${src.slice(0, 200)}`);
  }
});

test('the deploy agent falls back to GIT_SSH and known_hosts with old git and ssh', { skip: !PY && 'python not installed' }, () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-'));
  try {
    fs.copyFileSync(path.join(__dirname, '..', 'src', 'agent', 'deploy-agent.py'), path.join(dir, 'agent.py'));
    fs.writeFileSync(path.join(dir, 'key'), 'k');
    const code = `
import json, os, sys, types
sys.modules.setdefault('fcntl', types.ModuleType('fcntl'))  # not on Windows; unused here
sys.path.insert(0, sys.argv[1])
import agent
ran = []
def run(args, **kw):
    ran.append(args[0])
    out = {'ssh-keyscan': 'github.com ssh-ed25519 AAAAC3\\n'}.get(args[0], '')
    return types.SimpleNamespace(stdout=out, stderr='', returncode=1 if args[0] == 'ssh-keygen' else 0)
agent.subprocess.run = run
os.environ['HOME'] = sys.argv[1]
key = os.path.join(sys.argv[1], 'key')
project = {'name': 'p', 'ssh_key': key}
agent._tool_versions.update({'git': (1, 8), 'ssh': (7, 4)})
old = agent.deploy_env(project)
agent.deploy_env(project)
known = open(os.path.join(sys.argv[1], '.ssh', 'known_hosts')).read()
agent._tool_versions.update({'git': (2, 43), 'ssh': (9, 6)})
new = agent.deploy_env(project)
print(json.dumps({'old': [old['GIT_SSH_COMMAND'], old.get('GIT_SSH'), old.get('DEPLOY_SSH_KEY') == key, open(old['GIT_SSH']).read()],
                  'known': known, 'scans': ran.count('ssh-keyscan'), 'new': [new['GIT_SSH_COMMAND'].endswith('-o StrictHostKeyChecking=accept-new'), 'GIT_SSH' in new]}))
`;
    const r = spawnSync(PY, ['-I', '-c', code, dir]);
    assert.strictEqual(r.status, 0, String(r.stderr));
    const d = JSON.parse(r.stdout);
    assert.ok(!d.old[0].includes('accept-new'), 'OpenSSH 7.4 rejects accept-new');
    assert.strictEqual(d.old[1], path.join(dir, 'git-ssh.sh'));
    assert.strictEqual(d.old[2], true);
    assert.match(d.old[3], /^#!\/bin\/sh\nexec ssh -i "\$DEPLOY_SSH_KEY" -o IdentitiesOnly=yes "\$@"\n$/);
    assert.deepStrictEqual([d.known, d.scans], ['github.com ssh-ed25519 AAAAC3\n', 1], "github.com's key is recorded once");
    assert.deepStrictEqual(d.new, [true, false], 'newer servers are unchanged');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a server without python3 gets a message that says how to fix it', async () => {
  const ssh = new Ssh();
  ssh.info = { isRoot: true };
  ssh.client = {};
  ssh.exec = async () => ({ code: 127, stdout: '', stderr: 'bash: python3: command not found\n' });
  await assert.rejects(ssh.python('print(1)'), /python3 is not installed on this server[^]*yum install -y python3/);
});

test('the server key setup avoids accept-new where ssh does not know it', async () => {
  const deploy = require('../src/main/remote/deploy')(fakeSsh(), {}, {});
  const [step] = await plan(() => deploy.serverKey());
  assert.match(step.cmd, /if ! ssh -G -o StrictHostKeyChecking=accept-new github\.com[^]*strict=\n[^]*ssh-keyscan[^]*%b' "\$k" "\$strict" >> \/root\/\.ssh\/config/);
});
