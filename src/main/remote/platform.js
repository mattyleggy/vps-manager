'use strict';
// Which kind of Linux the connected server runs, worked out once per connection. The app was
// written for Ubuntu; AlmaLinux (and the rest of the RHEL family) differs in its package manager
// (dnf, or yum on CentOS 7), firewall (firewalld), nginx packaging (conf.d only, workers run as "nginx") and SELinux.
// Read-only scripts detect the difference themselves on the server; this is for the commands the
// app builds here.

const DEBIAN = Object.freeze({ family: 'debian', pm: 'apt', id: '', name: '', version: '', selinux: false });

const PROBE = String.raw`
import json, os, shutil
osr = {}
try:
    for l in open('/etc/os-release'):
        if '=' in l:
            k, v = l.rstrip().split('=', 1)
            osr[k] = v.strip('"')
except Exception:
    pass
ids = set([osr.get('ID', '')] + osr.get('ID_LIKE', '').split())
print(json.dumps({
    'family': 'rhel' if ids & {'rhel', 'fedora', 'centos'} else 'debian',
    # CentOS 7 only has yum; AlmaLinux and its generation have dnf.
    'pm': 'apt' if shutil.which('apt-get') else 'dnf' if shutil.which('dnf') else 'yum' if shutil.which('yum') else 'apt',
    'id': osr.get('ID', ''),
    'name': osr.get('PRETTY_NAME', ''),
    'version': osr.get('VERSION_ID', ''),
    'selinux': os.path.exists('/sys/fs/selinux/enforce'),
}))
`;

module.exports = function platform(ssh) {
  let cached = null; // { session, result }
  return {
    /** { family: 'debian' | 'rhel', pm: 'apt' | 'dnf' | 'yum', id, name, version, selinux } */
    async info() {
      if (!ssh.connected) return DEBIAN;
      if (!cached || cached.session !== ssh.session) {
        cached = { session: ssh.session, result: ssh.python(PROBE).then((r) => ({ ...DEBIAN, ...r, family: r.family === 'rhel' ? 'rhel' : 'debian', pm: ['dnf', 'yum'].includes(r.pm) ? r.pm : 'apt' })) };
      }
      try {
        return await cached.result;
      } catch {
        // Could not tell (no python3, a dropped connection): behave as before, and ask again next time.
        cached = null;
        return DEBIAN;
      }
    },
  };
};
/** For callers given no platform (tests): an Ubuntu server. */
module.exports.fixed = (info = DEBIAN) => ({ info: async () => ({ ...DEBIAN, ...info }) });
module.exports.PROBE = PROBE;
