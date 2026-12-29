'use strict';
// The server's own public IP, for webhooks and DNS: worked out on the server, since the address
// the app connects to may be a forwarded port on another machine.
const test = require('node:test');
const assert = require('node:assert');
const address = require('../src/main/remote/address');
const { pick } = address;

test('an instance with one public interface address uses it, whatever the SSH address', () => {
  assert.deepStrictEqual(pick({ own: ['10.0.0.5', '45.32.1.9'], sshHost: '108.61.96.144' }), { ip: '45.32.1.9', source: 'interface' });
});

test('behind NAT (only private interfaces) the outgoing address is used', () => {
  assert.deepStrictEqual(pick({ own: ['10.0.0.5'], egress: '198.51.100.7', sshHost: '108.61.96.144' }), { ip: '198.51.100.7', source: 'egress' });
});

test('with several public addresses, the outgoing one wins if it is among them', () => {
  assert.deepStrictEqual(pick({ own: ['45.32.1.9', '45.32.1.10'], egress: '45.32.1.10' }), { ip: '45.32.1.10', source: 'interface' });
});

test('nothing usable falls back to a public SSH address, else nothing', () => {
  assert.deepStrictEqual(pick({ own: ['10.0.0.5'], egress: 'garbage', sshHost: '108.61.96.144' }), { ip: '108.61.96.144', source: 'ssh' });
  assert.deepStrictEqual(pick({ own: [], sshHost: '192.168.1.4' }), { ip: null, source: null });
});

function fakeSsh(out) {
  const ran = [];
  return {
    ran,
    connected: true,
    session: 1,
    info: { host: '108.61.96.144' },
    run: async (cmd, opts) => {
      assert.strictEqual(opts.read, true, 'detection only reads');
      ran.push(cmd);
      return cmd.includes('ipify') ? out.egress : out.own;
    },
  };
}

test('detection runs once per connection, asks ipify only when the interfaces do not settle it, and a saved IP wins', async () => {
  const ssh = fakeSsh({ own: '10.0.0.5\n45.32.1.9\n', egress: '' });
  let saved = '';
  const a = address(ssh, { override: () => saved });
  assert.deepStrictEqual(await a.info(), { ip: '45.32.1.9', source: 'interface', sshHost: '108.61.96.144' });
  await a.publicIp();
  assert.strictEqual(ssh.ran.length, 1, 'cached, and no outgoing lookup was needed');
  ssh.session = 2; // a new connection (maybe another server) works it out again
  await a.publicIp();
  assert.strictEqual(ssh.ran.length, 2);
  saved = '203.0.113.9';
  assert.deepStrictEqual(await a.info(), { ip: '203.0.113.9', source: 'settings', sshHost: '108.61.96.144' });

  const nat = fakeSsh({ own: '10.0.0.5\n', egress: '198.51.100.7\n' });
  assert.strictEqual(await address(nat).publicIp(), '198.51.100.7');
  assert.strictEqual(nat.ran.filter((c) => c.includes('ipify')).length, 1);
});

test('the webhook URL uses the instance IP, not the SSH address', async () => {
  const { Ssh } = require('../src/main/ssh');
  const ssh = new Ssh();
  ssh.info = { host: '108.61.96.144', port: 8365, username: 'root', isRoot: true };
  ssh.python = async () => ({ installed: true, https: false, config: { port: 9321, public_host: '', projects: [] } });
  const deploy = require('../src/main/remote/deploy')(ssh, {}, {}, { info: async () => ({ ip: '45.32.1.9', source: 'interface', sshHost: '108.61.96.144' }), publicIp: async () => '45.32.1.9' });
  const s = await deploy.status();
  assert.strictEqual(s.webhookUrl, 'http://45.32.1.9:9321/hooks/github');
  // A webhook hostname is used as is.
  ssh.python = async () => ({ installed: true, https: true, config: { port: 9321, public_host: 'deploy.example.com', projects: [] } });
  assert.strictEqual((await deploy.status()).webhookUrl, 'https://deploy.example.com/hooks/github');
});
