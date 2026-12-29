'use strict';
// "Basic" servers (the default for AlmaLinux and CentOS): no GitHub deploys, deploy agent or Vultr
// for the assistant; and the read-only Files screen.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const createChat = require('../src/main/chat');
const createFiles = require('../src/main/remote/files');
const defineActions = require('../src/main/actions');

const PY = ['python3', 'python'].find((p) => spawnSync(p, ['-c', 'import sys; sys.exit(0 if sys.version_info[0] == 3 else 1)']).status === 0);

function scripted(replies) {
  const requests = [];
  createChat.setClientFactory(() => ({
    beta: {
      messages: {
        stream(params) {
          requests.push(JSON.parse(JSON.stringify(params)));
          const reply = replies.shift();
          return { on: () => {}, finalMessage: async () => reply };
        },
      },
    },
  }));
  return requests;
}
const say = (text) => ({ stop_reason: 'end_turn', content: [{ type: 'text', text }] });
const call = (name) => ({ stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu_1', name, input: {} }] });

test('on a basic server the assistant has no deploy, GitHub or Vultr tools, and is told so', async () => {
  const actions = defineActions({ ssh: {}, store: {} });
  let basic = true;
  const ran = [];
  const chat = createChat({ actions, runAction: async (id) => (ran.push(id), { ok: true, data: {} }), emit: () => {}, apiKey: () => 'k', serverLabel: () => 'root@host', serverOs: async () => 'CentOS Linux 7 (Core)', basic: () => basic });

  const requests = scripted([call('deploy_status'), say('ok'), say('ok')]);
  await chat.send('hello', { mode: 'server' });
  const names = requests[0].tools.map((t) => t.name);
  assert.ok(!names.some((n) => /^(deploy|github|vultr|activity)_/.test(n)), names.join(' '));
  assert.deepStrictEqual(names.filter((n) => n.startsWith('dns_')), ['dns_check'], 'looking up where a domain points is not Vultr');
  for (const keep of ['server_command', 'docker_list', 'docker_compose', 'nginx_list', 'system_info', 'system_updates']) assert.ok(names.includes(keep), keep);
  assert.match(requests[0].system, /runs CentOS Linux 7 \(Core\)/);
  assert.match(requests[0].system, /basic server: GitHub deploys, the deploy agent and Vultr[^]*\/var\/www\/html/);
  // A tool it was not given is refused rather than run.
  assert.deepStrictEqual(ran, []);
  assert.match(JSON.stringify(requests[1].messages), /deploy_status is switched off on this server/);

  basic = false;
  chat.reset();
  await chat.send('hello');
  assert.ok(requests[2].tools.some((t) => t.name === 'deploy_status') && requests[2].tools.length === chat.tools.length);
  assert.ok(!/basic server/.test(requests[2].system));
});

test('the file reader is not an assistant tool', () => {
  const actions = defineActions({ ssh: {}, store: {} });
  assert.ok(!actions.some((a) => a.id.startsWith('files:')), 'files are read as root without a review: only the Files screen may');
});

// The script as the server runs it, with stand-ins for the two modules Windows lacks.
const run = (input) => {
  const stubs = "import sys, types\nfor n in ('pwd', 'grp'):\n    sys.modules.setdefault(n, types.ModuleType(n))\n";
  const r = spawnSync(PY, ['-I', '-c', stubs + createFiles.SCRIPT(input)]);
  assert.strictEqual(r.status, 0, String(r.stderr));
  return JSON.parse(r.stdout);
};

test('Files lists a folder (folders first) and reads text, but not binaries', { skip: !PY && 'python not installed' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "www 'html-"));
  try {
    fs.mkdirSync(path.join(dir, 'wp-content'));
    fs.writeFileSync(path.join(dir, 'index.php'), '<?php echo "héllo";\n');
    fs.writeFileSync(path.join(dir, 'Zebra.txt'), 'x'.repeat(100));
    fs.writeFileSync(path.join(dir, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 1]));

    const d = run({ op: 'list', path: dir, max: 2000 });
    assert.deepStrictEqual(d.entries.map((e) => [e.name, e.kind]), [['wp-content', 'dir'], ['index.php', 'file'], ['logo.png', 'file'], ['Zebra.txt', 'file']]);
    assert.strictEqual(d.entries[3].size, 100);
    assert.match(d.entries[1].mode, /^-[rwx-]{9}$/);
    assert.deepStrictEqual([run({ op: 'list', path: dir, max: 2 }).truncated, run({ op: 'list', path: dir, max: 2 }).total], [true, 4]);

    assert.strictEqual(run({ op: 'read', path: path.join(dir, 'index.php'), max: 1000 }).content, '<?php echo "héllo";\n');
    const cut = run({ op: 'read', path: path.join(dir, 'Zebra.txt'), max: 10 });
    assert.deepStrictEqual([cut.content, cut.truncated, cut.size], ['xxxxxxxxxx', true, 100]);
    const png = run({ op: 'read', path: path.join(dir, 'logo.png'), max: 1000 });
    assert.deepStrictEqual([png.binary, png.content], [true, undefined]);

    assert.match(run({ op: 'list', path: path.join(dir, 'nope'), max: 10 }).error, /does not exist on this server/);
    assert.match(run({ op: 'read', path: dir, max: 10 }).error, /is not a regular file/);
    assert.match(run({ op: 'list', path: path.join(dir, 'index.php'), max: 10 }).error, /is a file, not a folder/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Files starts in /var/www/html, takes only absolute paths, and keeps to Python 3.6', { skip: !PY && 'python not installed' }, async () => {
  const sent = [];
  const files = createFiles({ python: async (script, opts) => (sent.push([script, opts]), { path: '/var/www/html', entries: [] }) });
  await files.list();
  await files.list('/srv/my site');
  await files.read('/etc/hosts');
  const input = (s) => JSON.parse(Buffer.from(/b64decode\('([^']+)'\)/.exec(s)[1], 'base64').toString());
  assert.deepStrictEqual(input(sent[0][0]), { op: 'list', path: '/var/www/html', fallback: true, max: 2000 });
  assert.strictEqual(input(sent[1][0]).path, '/srv/my site', 'names with spaces are fine: the path never touches a shell');
  assert.strictEqual(input(sent[2][0]).op, 'read');
  assert.ok(sent.every(([, o]) => o.sudo === true));
  assert.throws(() => files.list('var/www'), /absolute path/);
  assert.throws(() => files.read('../etc/passwd'), /absolute path/);
  const failing = createFiles({ python: async () => ({ error: '/x does not exist on this server' }) });
  await assert.rejects(failing.list('/x'), /does not exist/);
  const r = spawnSync(PY, ['-I', '-c', 'import ast, sys; ast.parse(sys.stdin.read(), feature_version=(3, 6))'], { input: sent[0][0] });
  assert.strictEqual(r.status, 0, String(r.stderr));
});
