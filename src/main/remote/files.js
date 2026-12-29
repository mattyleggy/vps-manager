'use strict';
// A read-only look at the server's files, for the Files screen: one folder's entries, or the
// text of one file. Nothing here changes the server. It is deliberately not an assistant tool:
// it reads as root without a review, and files hold secrets (.env, keys) that must not reach
// the model unasked. In Server mode the assistant can still cat a file, which the user approves.

const START = '/var/www/html';
const MAX_ENTRIES = 2000;
const MAX_BYTES = 512 * 1024;

// Keeps to Python 3.6 (CentOS 7). The input travels base64-encoded, so no path can break out.
const SCRIPT = (input) => String.raw`
import base64, grp, json, os, pwd, stat
IN = json.loads(base64.b64decode('${Buffer.from(JSON.stringify(input)).toString('base64')}').decode())

def done(o):
    print(json.dumps(o))
    raise SystemExit(0)

def who(st):
    try:
        u = pwd.getpwuid(st.st_uid).pw_name
    except Exception:
        u = str(st.st_uid)
    try:
        g = grp.getgrgid(st.st_gid).gr_name
    except Exception:
        g = str(st.st_gid)
    return u + ':' + g

path = os.path.normpath(IN['path'])
if IN['op'] == 'list':
    if IN.get('fallback') and not os.path.isdir(path):
        # No web root here: start one level up, or at the top.
        path = next(p for p in ('/var/www', '/') if os.path.isdir(p))
    if not os.path.exists(path):
        done({'error': path + ' does not exist on this server'})
    if not os.path.isdir(path):
        done({'error': path + ' is a file, not a folder'})
    names = sorted(os.listdir(path))
    entries = []
    for n in names[:IN['max']]:
        p = os.path.join(path, n)
        try:
            st = os.lstat(p)
        except Exception:
            continue
        kind = 'link' if stat.S_ISLNK(st.st_mode) else 'dir' if stat.S_ISDIR(st.st_mode) else 'file' if stat.S_ISREG(st.st_mode) else 'other'
        e = {'name': n, 'kind': kind, 'size': st.st_size, 'mtime': st.st_mtime, 'mode': stat.filemode(st.st_mode), 'owner': who(st)}
        if kind == 'link':
            try:
                e['target'] = os.readlink(p)
            except Exception:
                e['target'] = '?'
            e['dir'] = os.path.isdir(p)
        entries.append(e)
    entries.sort(key=lambda e: (not (e['kind'] == 'dir' or e.get('dir')), e['name'].lower()))
    done({'path': path, 'entries': entries, 'total': len(names), 'truncated': len(names) > IN['max']})

if not os.path.exists(path):
    done({'error': path + ' does not exist on this server'})
if not os.path.isfile(path):
    done({'error': path + ' is not a regular file'})
st = os.stat(path)
with open(path, 'rb') as f:
    data = f.read(IN['max'] + 1)
out = {'path': path, 'size': st.st_size, 'mtime': st.st_mtime, 'mode': stat.filemode(st.st_mode), 'owner': who(st)}
if b'\0' in data[:8192]:
    out['binary'] = True
else:
    out['truncated'] = len(data) > IN['max']
    out['content'] = data[:IN['max']].decode('utf-8', 'replace')
done(out)
`;

function clean(path) {
  const p = String(path == null ? '' : path).trim();
  if (!p.startsWith('/') || p.includes('\0') || p.length > 4096) throw new Error(`Enter an absolute path, starting with "/": "${p}"`);
  return p;
}

module.exports = (ssh) => {
  async function ask(input) {
    const r = await ssh.python(SCRIPT(input), { sudo: true, timeout: 30000 });
    if (r.error) throw new Error(r.error);
    return r;
  }
  return {
    START,
    /** One folder's entries (folders first). No path = the web root, or the nearest folder above it that exists. */
    list: (path) => (path ? ask({ op: 'list', path: clean(path), max: MAX_ENTRIES }) : ask({ op: 'list', path: START, fallback: true, max: MAX_ENTRIES })),
    /** A text file's content (the first 512 KB), or { binary: true }. */
    read: (path) => ask({ op: 'read', path: clean(path), max: MAX_BYTES }),
  };
};
module.exports.SCRIPT = SCRIPT;
module.exports.START = START;
