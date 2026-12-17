#!/usr/bin/env python3
"""Self-contained BMW MGU ID7 car-kit builder for 2.5 Zone Climate.

Runs directly from the 2-5-zone-climate repository root (Python 3.6+ and Node.js;
no external idrive7-apps clone and no Docker required):

    python3 kit/tools/make_kit.py                 # English build -> dist/mgu-custom-apps(.tar.gz)
    python3 kit/tools/make_kit.py --language ru   # Russian build -> dist/mgu-custom-apps-ru(.tar.gz)
    python3 kit/tools/make_kit.py --require-sdk   # Fail unless local oap-sdk/ is present
"""
import argparse
import gzip
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tarfile

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..'))
DEPLOY = os.path.join(ROOT, 'deploy')
DIST = os.path.join(ROOT, 'dist')
PRE_DIR = os.path.join(ROOT, 'kit', 'renderd', 'prebuilt')
PRE_BIN = os.path.join(PRE_DIR, 'mgu-renderd')
PRE_GATE = os.path.join(PRE_DIR, 'mgu-inputgate.so')

RENDERD_FILES = [
    'foreground_gate.js',
    'hmi_template.js',
    'mgu-render-hmi.sh',
    'mgu-render-hmi-guard.sh',
    'LICENSE',
    'LICENSE.mgu-renderd',
]
CAR_FILES = [
    ('car/deploy-car.sh', 'deploy-car.sh'),
    ('mgu-app-install.sh', 'mgu-app-install.sh'),
    ('mainapp-patch.js', 'mainapp-patch.js'),
    ('car/README.txt', 'README.txt'),
]

sys.path.insert(0, HERE)
from localize import languages, package_version, normalize_language  # noqa: E402


def md5(path):
    h = hashlib.md5()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()


def copy_unix(src, dst):
    data = open(src, 'rb').read().replace(b'\r\n', b'\n')
    with open(dst, 'wb') as f:
        f.write(data)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--language', type=normalize_language, choices=languages(), default='en',
                        help='UI language (default: en; also supports ru)')
    parser.add_argument('--require-sdk', action='store_true',
                        help='Require local oap-sdk/ instead of building a unit-SDK bundle')
    parser.add_argument('apps', nargs='*')
    args = parser.parse_args()

    spec = json.load(open(os.path.join(ROOT, 'app.json'), encoding='utf-8'))
    app_id = spec['id']
    ver = package_version(spec['version'], args.language)
    apps = args.apps or [app_id]

    name = 'mgu-custom-apps' + ('' if args.language == 'en' else '-' + args.language)
    out_dir = os.path.join(DIST, name)
    archive = os.path.join(DIST, name + '.tar.gz')

    shutil.rmtree(out_dir, ignore_errors=True)
    os.makedirs(os.path.join(out_dir, 'apps'))

    for app in apps:
        cmd = [sys.executable, os.path.join(HERE, 'build.py'), '--language', args.language]
        if args.require_sdk:
            cmd.append('--require-sdk')
        cmd.append(app)
        res = subprocess.run(cmd, cwd=ROOT)
        if res.returncode:
            sys.exit('build of %s failed' % app)
        mgu_name = '%s@%s.mgu' % (app_id, ver)
        shutil.copyfile(os.path.join(DIST, mgu_name), os.path.join(out_dir, 'apps', mgu_name))

    for src, dst in CAR_FILES:
        copy_unix(os.path.join(DEPLOY, src), os.path.join(out_dir, dst))
    copy_unix(os.path.join(HERE, 'extract_sdk.js'), os.path.join(out_dir, 'extract_sdk.js'))

    has_rd = os.path.isfile(PRE_BIN)
    has_gate = os.path.isfile(PRE_GATE)
    if has_rd:
        shutil.copyfile(PRE_BIN, os.path.join(out_dir, 'mgu-renderd'))
        for rf in RENDERD_FILES:
            copy_unix(os.path.join(PRE_DIR, rf), os.path.join(out_dir, rf))
    if has_gate:
        shutil.copyfile(PRE_GATE, os.path.join(out_dir, 'mgu-inputgate.so'))

    sum_files = (
        ['deploy-car.sh', 'mgu-app-install.sh', 'mainapp-patch.js', 'extract_sdk.js'] +
        ['apps/' + n for n in sorted(os.listdir(os.path.join(out_dir, 'apps')))] +
        (['mgu-renderd'] if has_rd else []) +
        (['mgu-inputgate.so'] if has_gate else []) +
        (RENDERD_FILES if has_rd else [])
    )
    with open(os.path.join(out_dir, 'KIT_SUMS'), 'w', encoding='utf-8', newline='\n') as f:
        for rel in sum_files:
            f.write('%s  %s\n' % (md5(os.path.join(out_dir, rel)), rel))

    def mode(ti):
        ti.uid = ti.gid = 0
        ti.uname = ti.gname = 'root'
        ti.mode = 0o755 if ti.isdir() or ti.name.endswith(('.sh', '/mgu-renderd', '.so')) else 0o644
        return ti

    with gzip.GzipFile(archive, 'wb', mtime=0) as gz, tarfile.open(fileobj=gz, mode='w') as tf:
        tf.add(out_dir, arcname=name, filter=mode)

    for exe in ('deploy-car.sh', 'mgu-app-install.sh', 'mgu-renderd'):
        p = os.path.join(out_dir, exe)
        if os.path.isfile(p):
            os.chmod(p, 0o755)

    shutil.copyfile(os.path.join(DEPLOY, 'push-to-car.ps1'), os.path.join(DIST, 'push-to-car.ps1'))
    print('kit: %s  (%s)' % (os.path.relpath(out_dir, ROOT), ' '.join(sorted(os.listdir(os.path.join(out_dir, 'apps'))))))
    print('     %s (%d KiB)' % (os.path.relpath(archive, ROOT), os.path.getsize(archive) // 1024))


if __name__ == '__main__':
    main()
