'use strict';
// Security screens: the git checkouts on the server with the dependencies their lockfiles pin
// (checked against OSV.dev by src/main/osv.js) and the PHP, Node.js and framework versions they use
// (checked by src/main/releases.js), and the apt or dnf updates the server is waiting on.
// Both scans are read-only.

// Finds git checkouts under the usual app folders (plus every deploy project's folder), and
// reads the lockfiles in each one. Lockfiles are parsed here so only name/version pairs travel.
const REPOS_SCRIPT = String.raw`
import base64, glob, json, os, re, subprocess

ONLY = ''  # set to one checkout's path to scan just that repository

ROOTS = ['/opt', '/srv', '/var/www', '/home', '/root', '/usr/local/src', '/app', '/apps']
REPO_DEPTH = 5
LOCK_DEPTH = 4
SKIP = {'node_modules', 'vendor', '.git', '.cache', '.npm', '.yarn', '.pnpm-store', 'venv', '.venv', 'env',
        '__pycache__', 'site-packages', 'dist', 'build', '.next', '.nuxt', 'target', 'storage', 'bower_components'}
LOCKS = {
    'package-lock.json': 'npm', 'npm-shrinkwrap.json': 'npm', 'yarn.lock': 'npm', 'pnpm-lock.yaml': 'npm',
    'composer.lock': 'Packagist', 'Pipfile.lock': 'PyPI', 'poetry.lock': 'PyPI', 'uv.lock': 'PyPI',
    'Cargo.lock': 'crates.io', 'Gemfile.lock': 'RubyGems', 'go.mod': 'Go',
}
MAX_PACKAGES = 100000

projects = {}
try:
    for p in json.load(open('/etc/deploy-agent/config.json')).get('projects', []):
        if p.get('path'):
            projects[os.path.realpath(p['path'])] = p.get('name')
except Exception:
    pass

def git(path, *args):
    try:
        # cwd rather than "git -C": CentOS 7's git (1.8.3) has no -C.
        r = subprocess.run(['git', '-c', 'safe.directory=*'] + list(args), cwd=path, stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True, timeout=15)
        return r.stdout.strip() if r.returncode == 0 else ''
    except Exception:
        return ''

def redact(url):
    # https://user:token@github.com/x -> https://github.com/x (tokens never leave the server)
    return re.sub(r'^(\w+://)[^/@]+@', r'\1', url)

def find_repos():
    found = []
    seen = set()
    roots = [r for r in ROOTS if os.path.isdir(r)] + [p for p in projects if os.path.isdir(p)]
    for root in roots:
        base = root.rstrip('/').count('/')
        for d, dirs, files in os.walk(root, followlinks=False):
            real = os.path.realpath(d)
            if '.git' in dirs or '.git' in files:
                if real not in seen:
                    seen.add(real)
                    found.append(real)
                dirs[:] = []
                continue
            if d.count('/') - base >= REPO_DEPTH:
                dirs[:] = []
                continue
            dirs[:] = [x for x in dirs if x not in SKIP and not x.startswith('.')]
    return sorted(found)

def parse_npm_lock(text):
    data = json.loads(text)
    out = set()
    if isinstance(data.get('packages'), dict):
        for key, v in data['packages'].items():
            if not key or v.get('link') or not v.get('version'):
                continue
            name = v.get('name') or key.split('node_modules/')[-1]
            out.add((name, v['version']))
    else:
        def walk(deps):
            for name, v in (deps or {}).items():
                if isinstance(v, dict):
                    if v.get('version') and not str(v['version']).startswith(('file:', 'link:', 'git')):
                        out.add((name, v['version']))
                    walk(v.get('dependencies'))
        walk(data.get('dependencies'))
    return out

def parse_yarn(text):
    out = set()
    names = []
    for line in text.splitlines():
        if not line or line.startswith('#'):
            continue
        if not line.startswith(' '):
            names = []
            if line.startswith('__metadata'):
                continue
            for spec in line.rstrip(':').split(','):
                spec = spec.strip().strip('"')
                if '@workspace:' in spec or '@link:' in spec or '@portal:' in spec or '@file:' in spec:
                    continue
                if '@' in spec[1:]:
                    names.append(spec[:spec.index('@', 1)])
            continue
        m = re.match(r'^\s+version:?\s+"?([^"\s]+)"?', line)
        if m and names:
            out.add((names[0], m.group(1)))
            names = []
    return out

def parse_pnpm(text):
    out = set()
    section = None
    for line in text.splitlines():
        if line and not line.startswith(' '):
            section = line.rstrip(':').strip()
            continue
        if section not in ('packages', 'snapshots'):
            continue
        m = re.match(r"^  ['\"]?/?([^'\"\s]+?)['\"]?:\s*$", line)
        if not m:
            continue
        key = re.sub(r'\(.*$', '', m.group(1))
        if '@' in key[1:]:
            i = key.rindex('@')
            name, ver = key[:i], key[i + 1:]
        elif '/' in key[1:]:
            name, ver = key.rsplit('/', 1)
        else:
            continue
        if re.match(r'^\d', ver):
            out.add((name, ver))
    return out

def parse_composer(text):
    data = json.loads(text)
    out = set()
    for p in (data.get('packages') or []) + (data.get('packages-dev') or []):
        v = str(p.get('version', ''))
        if p.get('name') and v and not v.startswith('dev-'):
            out.add((p['name'], v[1:] if re.match(r'^v\d', v) else v))
    return out

def parse_pipfile(text):
    data = json.loads(text)
    out = set()
    for sec in ('default', 'develop'):
        for name, v in (data.get(sec) or {}).items():
            ver = str(v.get('version', '')) if isinstance(v, dict) else ''
            if ver.startswith('=='):
                out.add((name, ver[2:]))
    return out

def parse_toml_packages(text, need_source=False):
    # [[package]] blocks with name = "..." / version = "..." (poetry.lock, uv.lock, Cargo.lock)
    out = set()
    for block in re.split(r'^\[\[package\]\]\s*$', text, flags=re.M)[1:]:
        block = re.split(r'^\[', block, maxsplit=1, flags=re.M)[0]
        n = re.search(r'^name\s*=\s*"([^"]+)"', block, re.M)
        v = re.search(r'^version\s*=\s*"([^"]+)"', block, re.M)
        if not n or not v:
            continue
        if need_source and not re.search(r'^source\s*=', block, re.M):
            continue  # a crate of this workspace, not a dependency
        if re.search(r'^source\s*=\s*\{\s*(editable|virtual|directory)', block, re.M):
            continue  # uv: the project itself
        out.add((n.group(1), v.group(1)))
    return out

def parse_requirements(text):
    out = set()
    for line in text.splitlines():
        m = re.match(r'^\s*([A-Za-z0-9][A-Za-z0-9._-]*)(\[[^\]]*\])?\s*==\s*([^\s;#]+)', line)
        if m:
            out.add((m.group(1), m.group(3)))
    return out

def parse_gemfile(text):
    out = set()
    in_gem = False
    for line in text.splitlines():
        if line and not line.startswith(' '):
            in_gem = line.strip() == 'GEM'
            continue
        m = in_gem and re.match(r'^    ([A-Za-z0-9_.-]+) \(([^)\s]+)\)\s*$', line)
        if m:
            ver = re.sub(r'-(x86|x64|aarch64|arm|universal|java|mingw|mswin|darwin|linux).*$', '', m.group(2))
            out.add((m.group(1), ver))
    return out

def parse_gomod(text):
    out = set()
    block = False
    for line in text.splitlines():
        s = line.split('//')[0].strip()
        if s.startswith('require ('):
            block = True
            continue
        if block and s == ')':
            block = False
            continue
        if s.startswith('require '):
            s = s[len('require '):].strip()
        elif not block:
            continue
        parts = s.split()
        if len(parts) >= 2 and parts[1].startswith('v'):
            out.add((parts[0], parts[1]))
    return out

def parse(name, text):
    if name in ('package-lock.json', 'npm-shrinkwrap.json'): return parse_npm_lock(text)
    if name == 'yarn.lock': return parse_yarn(text)
    if name == 'pnpm-lock.yaml': return parse_pnpm(text)
    if name == 'composer.lock': return parse_composer(text)
    if name == 'Pipfile.lock': return parse_pipfile(text)
    if name in ('poetry.lock', 'uv.lock'): return parse_toml_packages(text)
    if name == 'Cargo.lock': return parse_toml_packages(text, need_source=True)
    if name == 'Gemfile.lock': return parse_gemfile(text)
    if name == 'go.mod': return parse_gomod(text)
    if re.match(r'^requirements.*\.txt$', name): return parse_requirements(text)
    return set()

def lockfiles(repo):
    out = []
    base = repo.rstrip('/').count('/')
    for d, dirs, files in os.walk(repo, followlinks=False):
        if d.count('/') - base >= LOCK_DEPTH:
            dirs[:] = []
        dirs[:] = sorted(x for x in dirs if x not in SKIP and not x.startswith('.'))
        for f in sorted(files):
            eco = LOCKS.get(f) or ('PyPI' if re.match(r'^requirements.*\.txt$', f) else None)
            if not eco:
                continue
            p = os.path.join(d, f)
            entry = {'file': os.path.relpath(p, repo), 'ecosystem': eco, 'packages': []}
            try:
                if os.path.getsize(p) > 50 * 1024 * 1024:
                    raise ValueError('file is too large to read')
                entry['packages'] = sorted([list(x) for x in parse(f, open(p, encoding='utf-8', errors='replace').read())])
            except Exception as e:
                entry['error'] = str(e)[:200]
            out.append(entry)
    return out

# ---- what each repository runs on: PHP and Node.js versions, and the frameworks it asks for
FRAMEWORKS = {'package.json': ['next', 'nuxt', 'react', 'vue'], 'composer.json': ['laravel/framework', 'symfony/framework-bundle']}
VER = r'\d+(?:\.\d+){0,2}'

def slurp(p, cap=2 * 1024 * 1024):
    try:
        with open(p, encoding='utf-8', errors='replace') as f:
            return f.read(cap)
    except Exception:
        return ''

def run(args, timeout=30):
    try:
        r = subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True, timeout=timeout)
        return r.stdout
    except Exception:
        return ''

def runtime(product, text, kind, source, distro=False):
    # A plain version ("20", "v20.11.1", "20.x") is kept as one; anything else is a constraint.
    text = str(text).strip()
    m = re.match(r'^[v=]*(' + VER + r')(?:\.[xX*])*$', text)
    return {'product': product, 'version': m.group(1) if m else None, 'constraint': None if m else text[:80], 'kind': kind if m else 'requires', 'source': source, 'distro': distro}

def image_runtime(ref, source):
    # "node:20-alpine", "php:8.3-fpm", "dunglas/frankenphp:1-php8.3" -> a runtime; other images -> None
    ref = ref.split('@')[0]
    base, _, tag = ref.split('/')[-1].partition(':')
    if base == 'node':
        m = re.match(r'v?(' + VER + r')(?![\d.])', tag)
        return runtime('node', m.group(1) if m else base + ':' + (tag or 'latest'), 'pinned', source)
    if base == 'frankenphp' or re.match(r'^php(-(fpm|cli|apache|nginx|fpm-nginx|fpm-apache))?$', base):
        m = re.search(r'php(' + VER + r')', tag) or (base != 'frankenphp' and re.match(r'(' + VER + r')(?![\d.])', tag))
        return runtime('php', m.group(1) if m else base + ':' + (tag or 'latest'), 'pinned', source)
    return None

def parse_images(text):
    # The images a Dockerfile builds from, with ARG defaults filled in.
    args = dict(re.findall(r'^\s*ARG\s+(\w+)=["\']?([^\s"\']+)', text, re.M | re.I))
    out = []
    for ref in re.findall(r'^\s*FROM\s+(?:--\S+\s+)*(\S+)', text, re.M | re.I):
        out.append(re.sub(r'\$(?:\{(\w+)(?::?-([^}]*))?\}|(\w+))', lambda m: args.get(m.group(1) or m.group(3)) or m.group(2) or '', ref))
    return out

def declared(repo):
    # What the repository's own files say: images, version files, and the ranges its manifests allow.
    runtimes, frameworks = [], {}
    base = repo.rstrip('/').count('/')
    for d, dirs, files in os.walk(repo, followlinks=False):
        if d.count('/') - base >= LOCK_DEPTH:
            dirs[:] = []
        dirs[:] = sorted(x for x in dirs if x not in SKIP and not x.startswith('.'))
        for f in sorted(files):
            p = os.path.join(d, f)
            rel = os.path.relpath(p, repo)
            if re.match(r'^(Dockerfile|Containerfile)(\..+)?$|^.+\.Dockerfile$', f, re.I):
                runtimes += [image_runtime(x, rel) for x in parse_images(slurp(p))]
            elif re.match(r'^(docker-)?compose([.-].+)?\.ya?ml$', f):
                runtimes += [image_runtime(x, rel) for x in re.findall(r'^\s*image:\s*["\']?([^\s"\'#]+)', slurp(p), re.M)]
            elif f in ('.nvmrc', '.node-version'):
                text = slurp(p).strip()
                if text:
                    runtimes.append(runtime('node', text.splitlines()[0], 'pinned', rel))
            elif f == '.tool-versions':
                for name, v in re.findall(r'^\s*(nodejs|node|php)\s+(\S+)', slurp(p), re.M):
                    runtimes.append(runtime('php' if name == 'php' else 'node', v, 'pinned', rel))
            elif f in FRAMEWORKS:
                try:
                    data = json.loads(slurp(p))
                    deps = {}
                    for k in ('peerDependencies', 'devDependencies', 'dependencies', 'require-dev', 'require'):
                        if isinstance(data.get(k), dict):
                            deps.update(data[k])
                    want = deps.get('php') if f == 'composer.json' else (data.get('engines') or {}).get('node')
                    if want:
                        runtimes.append(runtime('php' if f == 'composer.json' else 'node', want, 'pinned', rel))
                    for name in FRAMEWORKS[f]:
                        if deps.get(name):
                            frameworks.setdefault(name, {'constraint': str(deps[name])[:80], 'file': rel})
                except Exception:
                    pass
    return [r for r in runtimes if r], frameworks

def package_version(query):
    # (version, distro) of an installed package: a "/path" it owns, or its name. distro: built by the
    # distribution, which backports security fixes without changing the version number.
    text = ''
    if os.path.exists('/usr/bin/dpkg-query'):
        name = query
        if query.startswith('/'):
            name = run(['dpkg-query', '-S', query]).split(': ')[0].split(',')[0].strip()
        if name:
            text = run(['dpkg-query', '-W', '-f', '$' '{Version}', name])
    elif os.path.exists('/usr/bin/rpm'):
        r = run(['rpm', '-qf' if query.startswith('/') else '-q', '--qf', '%{VERSION}-%{RELEASE} %{VENDOR}', query])
        text = '' if 'not installed' in r or 'not owned' in r else r
    m = re.match(r'^(?:\d+:)?(\d+\.\d+\.\d+)', text)
    return (m.group(1), not re.search(r'nodesource|sury|remi', text, re.I)) if m else (None, False)

def node_version(exe):
    # Read from files, never by running the binary: this scan is root and the binary may be a user's.
    m = re.search(r'/v?(\d+\.\d+\.\d+)/', exe)
    if m:
        return m.group(1), False
    text = slurp(os.path.join(os.path.dirname(exe), '..', 'include', 'node', 'node_version.h'))
    v = [re.search(r'#define NODE_' + k + r'_VERSION (\d+)', text) for k in ('MAJOR', 'MINOR', 'PATCH')]
    if all(v) and not exe.startswith('/usr/bin/'):
        return '.'.join(x.group(1) for x in v), False
    return package_version(exe)

def running():
    # [(folder, runtime)] for everything running now: containers, node processes, PHP-FPM sites.
    out = []
    ids = run(['docker', 'ps', '-q', '--no-trunc']).split()
    try:
        boxes = json.loads(run(['docker', 'inspect'] + ids, 60)) if ids else []
    except Exception:
        boxes = []
    for c in boxes:
        conf = c.get('Config') or {}
        labels = conf.get('Labels') or {}
        env = dict(e.split('=', 1) for e in conf.get('Env') or [] if '=' in e)
        folders = {labels.get('com.docker.compose.project.working_dir')} | {m.get('Source') for m in c.get('Mounts') or [] if m.get('Type') == 'bind'}
        for product, key in (('node', 'NODE_VERSION'), ('php', 'PHP_VERSION')):
            if re.match(r'^v?\d+\.\d+\.\d+$', env.get(key, '')):
                item = runtime(product, env[key], 'running', 'container ' + str(c.get('Name', '')).lstrip('/'))
                out += [(os.path.realpath(d), item) for d in folders if d]
    for pid in (x for x in os.listdir('/proc') if x.isdigit()) if os.path.isdir('/proc') else []:
        try:
            exe = os.readlink('/proc/' + pid + '/exe')
            if os.path.basename(exe) not in ('node', 'nodejs'):
                continue
            if re.search(r'docker[-/]|containerd|libpod|kubepods', slurp('/proc/' + pid + '/cgroup')):
                continue
            cwd = os.path.realpath(os.readlink('/proc/' + pid + '/cwd'))
        except Exception:
            continue
        v, distro = node_version(exe)
        if v:
            out.append((cwd, runtime('node', v, 'running', 'process on the server', distro)))
    for f in glob.glob('/etc/nginx/sites-enabled/*') + glob.glob('/etc/nginx/conf.d/*.conf'):
        text = re.sub(r'#.*', '', slurp(f))
        roots = re.findall(r'\broot\s+["\']?([^;"\']+)["\']?\s*;', text)
        for sock in set(re.findall(r'\bfastcgi_pass\s+unix:([^;\s]+)', text)):
            m = re.search(r'php(\d\.\d+)-fpm', os.path.realpath(sock)) or re.search(r'php(\d)(\d+)', sock)
            names = ['php' + '.'.join(m.groups()) + '-fpm', 'php' + ''.join(m.groups()).replace('.', '') + '-php-fpm'] if m else ['php-fpm']
            for name in names:
                v, distro = package_version(name)
                if v:
                    out += [(os.path.realpath(r.strip()), runtime('php', v, 'running', 'PHP-FPM on the server', distro)) for r in roots]
                    break
    return out

repos = []
total = 0
cut = False
RUNNING = running()
if ONLY:
    ONLY = os.path.realpath(ONLY)
    if not os.path.exists(os.path.join(ONLY, '.git')):
        print(json.dumps({'error': ONLY + ' is no longer a git checkout'}))
        raise SystemExit(0)
for path in ([ONLY] if ONLY else find_repos()):
    last = git(path, 'log', '-1', '--format=%H%x09%ct%x09%s').split('\t')
    locks = lockfiles(path)
    for l in locks:
        if len(l['packages']) > MAX_PACKAGES - total:
            l['packages'] = l['packages'][:max(0, MAX_PACKAGES - total)]
            l['error'] = 'not fully checked: too many packages in this scan'
            cut = True
        total += len(l['packages'])
    runtimes, frameworks = declared(path)
    runtimes = [r for d, r in RUNNING if d == path or d.startswith(path + '/')] + runtimes
    status = git(path, 'status', '--porcelain', '--untracked-files=no')
    repos.append({
        'path': path,
        'project': projects.get(path),
        'origin': redact(git(path, 'config', '--get', 'remote.origin.url')),
        'branch': git(path, 'rev-parse', '--abbrev-ref', 'HEAD'),
        'commit': last[0][:12] if last and last[0] else '',
        'committed': int(last[1]) if len(last) > 1 and last[1].isdigit() else None,
        'subject': last[2] if len(last) > 2 else '',
        'dirty': len([l for l in status.splitlines() if l.strip()]),
        'lockfiles': locks,
        'runtimes': runtimes,
        'frameworks': frameworks,
    })
print(json.dumps({'repos': repos, 'truncated': cut}))
`;

// What the package manager would upgrade (apt on Ubuntu / Debian, dnf on AlmaLinux / RHEL, yum on
// CentOS 7), which
// of those are security fixes (apt: from a -security pocket; dnf: named in a security advisory),
// whether a reboot is pending, and whether updates are being installed automatically
// (unattended-upgrades / dnf-automatic).
const UPDATES_SCRIPT = String.raw`
import glob, json, os, re, shutil, subprocess

ENV = dict(os.environ, LANG='C', LC_ALL='C')

def sh(args, timeout=60):
    try:
        r = subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True, timeout=timeout, env=ENV)
        return r.stdout
    except Exception:
        return ''

def vkey(v):
    # As rpm and dpkg order versions: a number is newer than a word (55.9.1.el10 > 55.el10).
    return [(1, int(x)) if x.isdigit() else (0, x) for x in re.split(r'[.-]', v)]

osr = {}
try:
    for l in open('/etc/os-release'):
        if '=' in l:
            k, v = l.rstrip().split('=', 1)
            osr[k] = v.strip('"')
except Exception:
    pass

DNF = None if shutil.which('apt-get') else (shutil.which('dnf') or shutil.which('yum'))
OLD = bool(DNF) and not shutil.which('dnf')  # yum 3: CentOS 7
reboot_known = False
updates, kept, held, times, reboot_pkgs = [], [], [], [], []
reboot = False

if DNF:
    # One line per package dnf would upgrade to. No escapes in the format: dnf adds the newline.
    avail = {}
    if OLD:
        # "name.arch   version   repo", wrapped over two lines when a name is long.
        text = sh([DNF, '-q', 'check-update'], 170).split('Obsoleting Packages')[0]
        for m in re.finditer(r'(?:^|\s)(\S+)\.(x86_64|noarch|i[3-6]86|aarch64|ppc64le|ppc64|s390x)\s+(\d\S*)\s+(\S+)', text):
            avail[(m.group(1), m.group(2))] = [m.group(1), m.group(2), m.group(3), m.group(4), '']
    else:
        for line in sh([DNF, '-q', 'repoquery', '--upgrades', '--latest-limit', '1', '--qf', '%{name}|%{arch}|%{evr}|%{repoid}|%{sourcerpm}'], 170).splitlines():
            p = line.strip().split('|')
            if len(p) == 5 and p[1] != 'src':
                avail[(p[0], p[1])] = p
    inst, srpm = {}, {}
    names = sorted({k[0] for k in avail})
    for i in range(0, len(names), 200):
        for line in sh(['rpm', '-q', '--qf', r'%{NAME}|%{ARCH}|%{EVR}|%{SOURCERPM}\n'] + names[i:i + 200]).splitlines():
            p = line.split('|')
            if len(p) == 4:
                inst.setdefault(p[0], {}).setdefault(p[1], []).append(p[2])
                srpm[p[0]] = p[3]
    # "ALSA-2025:7482 Important/Sec. kernel-6.12.0-55.11.1.el10_0.x86_64"
    adv = {}
    # CentOS itself publishes no advisories in its repositories, so this finds nothing there.
    for line in sh([DNF, '-q', 'updateinfo', 'list'] + (['security'] if OLD else ['--updates', '--security']), 170).splitlines():
        p = line.split()
        if len(p) < 3 or not re.match(r'^[A-Z][A-Z-]*-\d{4}[:-]\w+$', p[0]):
            continue
        m = re.match(r'^(.+)-(?:\d+:)?[^-:]+-[^-]+\.[^.-]+$', p[-1])
        if m and p[0] not in [a['id'] for a in adv.setdefault(m.group(1), [])]:
            adv[m.group(1)].append({'id': p[0], 'severity': p[1].split('/')[0]})
    for (name, arch), p in sorted(avail.items()):
        have = inst.get(name, {})
        vers = have.get(arch) or [v for vs in have.values() for v in vs]
        if not vers:
            continue  # only offered as a replacement for something else
        updates.append({
            'name': name,
            'source': re.sub(r'-[^-]+-[^-]+\.src\.rpm$', '', p[4] or srpm.get(name, '')) or name,
            'suites': [p[3]],
            'security': name in adv,
            'esm': False,
            'advisories': adv.get(name, []),
            'available': p[2],
            'arch': arch,
            'installed': sorted(vers, key=vkey)[-1],
        })
    held = [l.strip() for l in sh([DNF, '-q', 'versionlock', 'list']).splitlines() if l.strip() and ' ' not in l.strip()]
    times = [os.path.getmtime(p) for p in glob.glob('/var/cache/dnf/*/repodata/repomd.xml') + glob.glob('/var/cache/libdnf5/*/repodata/repomd.xml') + glob.glob('/var/cache/yum/*/*/*/repomd.xml')]
    try:
        # dnf: "  * kernel". yum-utils on CentOS 7 (its own program): "  kernel -> 3.10.0-1160.119.1.el7".
        r = subprocess.run(['needs-restarting', '-r'] if OLD else [DNF, '-q', 'needs-restarting', '-r'], stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True, timeout=60, env=ENV)
        pkgs = re.findall(r'^\s*\*\s+(\S+)', r.stdout, re.M) + re.findall(r'^\s+(\S+) -> ', r.stdout, re.M)
        reboot = r.returncode == 1 and bool(pkgs or 'Reboot is required' in r.stdout)
        reboot_pkgs = sorted(set(pkgs)) if reboot else []
        reboot_known = reboot or 'Reboot' in r.stdout
    except Exception:
        pass

    conf = ''
    try:
        conf = open('/etc/yum/yum-cron.conf' if OLD else '/etc/dnf/automatic.conf').read()
    except Exception:
        pass
    apply = bool(re.search(r'^\s*apply_updates\s*=\s*(yes|true|1)\b', conf, re.M | re.I))
    timers = [] if OLD else ['dnf-automatic-install.timer', 'dnf-automatic.timer']
    active = [t for t in timers if sh(['systemctl', 'is-active', t]).strip() == 'active']
    auto = {
        'tool': 'dnf-automatic',
        'installed': os.path.exists('/usr/bin/dnf-automatic') or os.path.exists('/usr/lib/systemd/system/dnf-automatic.timer'),
        'enabled': 'dnf-automatic-install.timer' in active or (apply and 'dnf-automatic.timer' in active),
        'scope': 'security' if re.search(r'^\s*upgrade_type\s*=\s*security\b', conf, re.M | re.I) else 'all',
        'lastRun': None,
    }
    if OLD:
        auto = {
            'tool': 'yum-cron',
            'installed': os.path.exists('/usr/sbin/yum-cron'),
            'enabled': apply and sh(['systemctl', 'is-active', 'yum-cron']).strip() == 'active',
            'scope': 'security' if re.search(r'^\s*update_cmd\s*=\s*(minimal-)?security', conf, re.M | re.I) else 'all',
            'lastRun': None,
        }
    for t in active:
        m = re.search(r'@(\d+)', sh(['systemctl', 'show', t, '-p', 'LastTriggerUSec', '--value', '--timestamp=unix']))
        if m and int(m.group(1)) > (auto['lastRun'] or 0):
            auto['lastRun'] = int(m.group(1))
else:
    sources = {}
    for line in sh(['dpkg-query', '-W', '-f', '$' '{Package}\t$' '{source:Package}\n']).splitlines():
        p = line.split('\t')
        if len(p) == 2:
            sources[p[0]] = p[1] or p[0]

    for line in sh(['apt', 'list', '--upgradable']).splitlines():
        m = re.match(r'^(\S+?)/(\S+)\s+(\S+)\s+(\S+)\s+\[upgradable from: ([^\]]+)\]', line)
        if not m:
            continue
        name, suites = m.group(1), m.group(2).split(',')
        updates.append({
            'name': name,
            'source': sources.get(name, name),
            'suites': suites,
            'security': any(s.endswith('-security') for s in suites),
            'esm': any('esm' in s for s in suites),
            'advisories': [],
            'available': m.group(3),
            'arch': m.group(4),
            'installed': m.group(5).strip(),
        })

    # Packages a plain "apt-get upgrade" would hold back (new dependencies, phased updates).
    sim = sh(['apt-get', '-s', '-o', 'Debug::NoLocking=1', 'upgrade'], 120)
    m = re.search(r'kept back:\n((?:  .*\n)+)', sim)
    if m:
        kept = m.group(1).split()
    held = sh(['apt-mark', 'showhold']).split()

    stamps = ['/var/lib/apt/periodic/update-success-stamp'] + glob.glob('/var/lib/apt/lists/*_InRelease') + glob.glob('/var/lib/apt/lists/*_Release')
    times = [os.path.getmtime(p) for p in stamps if os.path.exists(p)]

    reboot = os.path.exists('/var/run/reboot-required')
    try:
        reboot_pkgs = sorted(set(open('/var/run/reboot-required.pkgs').read().split()))
    except Exception:
        pass

    auto = {'tool': 'unattended-upgrades', 'installed': os.path.exists('/usr/bin/unattended-upgrade'), 'enabled': False, 'lastRun': None}
    for f in glob.glob('/etc/apt/apt.conf.d/*'):
        try:
            if re.search(r'APT::Periodic::Unattended-Upgrade\s+"(1|true)"', open(f).read()):
                auto['enabled'] = True
        except Exception:
            pass
    try:
        log = '/var/log/unattended-upgrades/unattended-upgrades.log'
        auto['lastRun'] = os.path.getmtime(log)
        tail = open(log, errors='replace').read()[-20000:]
        m = re.findall(r'^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d),\d+ INFO (All upgrades installed|No packages found that can be upgraded unattended.*|Packages that will be upgraded: .*)$', tail, re.M)
        if m:
            auto['lastResult'] = {'at': m[-1][0], 'text': m[-1][1][:300]}
    except Exception:
        pass

kernels = sorted((n for n in (os.path.basename(p)[len('vmlinuz-'):] for p in glob.glob('/boot/vmlinuz-*')) if 'rescue' not in n), key=vkey)
if DNF and not reboot_known:
    # needs-restarting is missing (yum-utils / dnf-plugins-core): go by the kernel alone.
    reboot = bool(kernels) and kernels[-1] != os.uname().release

print(json.dumps({
    'manager': 'yum' if OLD else 'dnf' if DNF else 'apt',
    'os': osr.get('PRETTY_NAME', ''),
    'osId': osr.get('ID', ''),
    'osVersion': osr.get('VERSION_ID', ''),
    'codename': osr.get('VERSION_CODENAME', ''),
    'updates': updates,
    'keptBack': kept,
    'held': held,
    'listsUpdated': max(times) if times else None,
    'rebootRequired': reboot,
    'rebootPackages': reboot_pkgs,
    'runningKernel': os.uname().release,
    'newestKernel': kernels[-1] if kernels else None,
    'unattended': auto,
}))
`;

const APT_ENV = 'export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a';
const DPKG_OPTS = "-o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold";

const { assess, stackOf, stackChecks } = require('../releases');

const SEVERITIES = ['critical', 'high', 'moderate', 'low', 'unknown'];
const rank = (s) => SEVERITIES.indexOf(s);

/**
 * Pure: joins the server scan with OSV's answers. Each repo gets its findings (worst first,
 * each with the lockfiles that pin it, or for PHP and Node.js where that version is used), counts
 * per severity, a package total, and its stack: each runtime and framework with its support status
 * and upgrades (lines: the release lines from releases.js). The raw package lists are dropped.
 */
function withFindings(scan, hits, lines = {}) {
  const repos = scan.repos.map((r) => {
    const byKey = new Map();
    let packages = 0;
    const add = (ecosystem, name, version, file) => {
      for (const f of hits.get(`${ecosystem}\0${name}\0${version}`) || []) {
        const k = `${f.id}\0${f.package}\0${f.version}`;
        if (!byKey.has(k)) byKey.set(k, { ...f, files: [] });
        const e = byKey.get(k);
        if (!e.files.includes(file)) e.files.push(file);
      }
    };
    for (const x of stackChecks(r)) add(x.ecosystem, x.name, x.version, x.source);
    const lockfiles = r.lockfiles.map((l) => {
      packages += l.packages.length;
      for (const [name, version] of l.packages) add(l.ecosystem, name, version, l.file);
      return { file: l.file, ecosystem: l.ecosystem, packages: l.packages.length, error: l.error || null };
    });
    const findings = [...byKey.values()].sort((a, b) => rank(a.severity) - rank(b.severity) || a.package.localeCompare(b.package));
    const counts = Object.fromEntries(SEVERITIES.map((s) => [s, findings.filter((f) => f.severity === s).length]));
    const stack = stackOf(r).map(({ ecosystem, package: pkg, ...i }) => ({
      ...i,
      ...assess(i.product, i.version || i.within, lines[i.product]),
      cves: i.cveChecked ? findings.filter((f) => f.ecosystem === ecosystem && f.package === pkg && f.version === i.version).length : null,
    }));
    const { lockfiles: _drop, runtimes: _runtimes, frameworks: _frameworks, ...rest } = r;
    return { ...rest, lockfiles, packages, findings, counts, stack };
  });
  return { repos, truncated: !!scan.truncated };
}

/** The repos script, limited to one checkout when path is given (passed base64 so no quoting can break out). */
function reposScript(path) {
  if (!path) return REPOS_SCRIPT;
  return REPOS_SCRIPT.replace("\nONLY = ''", `\nONLY = base64.b64decode('${Buffer.from(String(path)).toString('base64')}').decode()`);
}

module.exports = (ssh) => ({
  withFindings,
  /** path: scan only that checkout; omitted = find and scan every one. */
  repos: (path) => ssh.python(reposScript(path), { sudo: true, timeout: 180000 }),
  updates: () => ssh.python(UPDATES_SCRIPT, { sudo: true, timeout: 180000 }),
  /** pm: 'dnf' (AlmaLinux, Rocky, RHEL 8+), 'yum' (CentOS 7), otherwise apt. */
  refreshCommand: (pm) =>
    pm === 'dnf' ? 'dnf -y makecache --refresh 2>&1' : pm === 'yum' ? 'yum clean expire-cache 2>&1; yum -y makecache 2>&1' : `${APT_ENV}; apt-get update 2>&1`,
  /**
   * packages: names to upgrade (only these, and only if already installed); none = everything.
   * None of apt-get upgrade, dnf upgrade and yum upgrade replaces config files you have changed.
   */
  upgradeCommand: (packages, pm) => {
    const some = packages && packages.length;
    if (pm === 'dnf' || pm === 'yum') return some ? `${pm} -y upgrade ${packages.join(' ')} 2>&1` : `${pm} -y upgrade 2>&1`;
    return some ? `${APT_ENV}; apt-get install -y --only-upgrade ${DPKG_OPTS} ${packages.join(' ')} 2>&1` : `${APT_ENV}; apt-get upgrade -y ${DPKG_OPTS} 2>&1`;
  },
  // Detached so the command returns before the connection drops.
  rebootCommand: () => "nohup sh -c 'sleep 2; systemctl reboot' >/dev/null 2>&1 & echo 'Rebooting in 2 seconds. The app reconnects when you press Connect again.'",
});
module.exports.withFindings = withFindings;
module.exports.SEVERITIES = SEVERITIES;
module.exports.REPOS_SCRIPT = REPOS_SCRIPT;
module.exports.reposScript = reposScript;
module.exports.UPDATES_SCRIPT = UPDATES_SCRIPT;
