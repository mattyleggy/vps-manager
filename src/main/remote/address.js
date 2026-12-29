'use strict';
// The connected server's own public IPv4 address: what GitHub webhooks and DNS records must
// point at. It is not always the address the app connects to: SSH may go through a forwarded
// port on another machine (a NAT, a bastion, a provider's port forward), so it is worked out on
// the server itself. A server saved with a public IP in Settings uses that instead.
const net = require('net');

const PRIVATE_IP = /^(0\.|10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/;
const isPublic = (ip) => net.isIPv4(ip) && !PRIVATE_IP.test(ip);

// The instance's global IPv4 addresses, then (only when those don't settle it) the address it
// reaches the internet from, as seen by api.ipify.org.
const INTERFACES = `ip -4 -o addr show scope global 2>/dev/null | awk '{print $4}' | cut -d/ -f1`;
const EGRESS = `(curl -s4 --max-time 5 https://api.ipify.org || wget -qO- -T 5 https://api.ipify.org) 2>/dev/null`;

/**
 * Pick the public address from what the server reports. Exported for tests.
 * own: global addresses on its interfaces; egress: its outgoing address (or ''); sshHost: what the app connects to.
 */
function pick({ own = [], egress = '', sshHost = '' }) {
  const pub = own.filter(isPublic);
  if (isPublic(egress) && pub.includes(egress)) return { ip: egress, source: 'interface' };
  if (pub.length === 1) return { ip: pub[0], source: 'interface' };
  if (isPublic(egress)) return { ip: egress, source: 'egress' };
  if (pub.length) return { ip: pub[0], source: 'interface' };
  if (isPublic(sshHost)) return { ip: sshHost, source: 'ssh' };
  return { ip: null, source: null };
}

/** override(): the IP saved for this server in Settings, or ''. */
module.exports = function address(ssh, { override = () => '' } = {}) {
  let cached = null; // { session, result } - detected once per connection

  async function detect() {
    const lines = (await ssh.run(INTERFACES, { read: true }).catch(() => '')).split(/\s+/).filter(Boolean);
    let egress = '';
    if (lines.filter(isPublic).length !== 1) egress = (await ssh.run(EGRESS, { read: true, timeout: 12000 }).catch(() => '')).trim();
    return pick({ own: lines, egress, sshHost: ssh.info && ssh.info.host });
  }

  const api = {
    /** { ip, source: 'settings' | 'interface' | 'egress' | 'ssh' | null, sshHost } */
    async info() {
      const sshHost = ssh.info ? ssh.info.host : '';
      const set = String(override() || '').trim();
      if (set) return { ip: set, source: 'settings', sshHost };
      if (!ssh.connected) return { ip: null, source: null, sshHost };
      if (!cached || cached.session !== ssh.session) cached = { session: ssh.session, result: detect() };
      try {
        return { ...(await cached.result), sshHost };
      } catch (e) {
        cached = null;
        throw e;
      }
    },
    /** The public IPv4 address, or null when it cannot be worked out. */
    async publicIp() {
      return (await api.info()).ip;
    },
  };
  return api;
};
module.exports.pick = pick;
module.exports.isPublic = isPublic;
