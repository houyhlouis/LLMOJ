#!/usr/bin/env python3
"""Conservative upgrades of official all/web installations.

No installer, configuration generator, rootfs builder, or automatic schema sync is
run. Changed dependencies are installed from the target's lockfile into the staged
copy and switched with the code. Database migration is restricted to frozen
additive registration/community contracts. A rollback never restores a stale SQL
dump over user data.
"""
import argparse
import contextlib
from collections import Counter
import datetime
import fcntl
import hashlib
import grp
import io
import json
import os
from pathlib import Path
import platform
import pwd
import re
import secrets
import shlex
import shutil
import signal
import stat
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

REPOSITORY = 'houyhlouis/LLMOJ'
# Permit only the known branding-only values below during dependency checks;
# every script, dependency, package name and other setting still must match.
REPOSITORY_LINK_MANIFESTS = frozenset({
    'apps/backend/package.json', 'apps/judge/package.json',
    'packages/frontend/package.json', 'packages/simple-sandbox/package.json',
    'infra/frontend-cdn/package.json'
})
LEGACY_PACKAGE_REPOSITORY = 'https://github.com/LibreOJ/LibreOJ.git'
PACKAGE_REPOSITORY = 'https://github.com/'+REPOSITORY+'.git'
LEGACY_PACKAGE_DESCRIPTIONS = {
    'apps/backend/package.json': 'The backend service of LibreOJ',
    'apps/judge/package.json': 'The judge service of LibreOJ',
    'packages/frontend/package.json': 'The web frontend of LibreOJ',
    'packages/simple-sandbox/package.json': 'The native Linux process sandbox used by LibreOJ.'
}
BOOTSTRAP_SETTINGS = 'packages/bootstrap-config/settings.json'
SKIP = {'.git', 'node_modules', '__pycache__', 'dist', 'build', 'lib', '.cache', '.vite'}
PERSISTENT = {'config', 'runtime', 'data', 'logs', 'backups', 'release', 'public', 'node_modules', '.git', 'changes'}
# Of the persistent entries, the ones an upgrade replaces (and a rollback restores): the built frontend always, the
# installed dependencies when the target changes them.
SWITCHED = {'public', 'node_modules'}
# The workspace's dependency declarations. An upgrade that changes them installs the target's lockfile, frozen, into
# the staged copy and switches the installed dependencies with the code.
DEPENDENCY_FILES = ('package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', '.npmrc')
# Configuration of the type checker, linter and formatter, which a toolchain update may change in any package. The
# staged build checks what it configures.
TOOLING_CONFIGURATION = re.compile(r'(?:^|/)(?:tsconfig(?:\.[\w-]+)?\.json|eslint\.config\.m?js|\.prettierrc(?:\.json)?)$')
# Shared code that no running service imports: only the frontend build reads it (build-frontend-offline.mjs publishes
# packages/service-worker/retire-service-worker.js as /sw.js), and every upgrade rebuilds the frontend.
FRONTEND_BUILD_INPUTS = ('packages/service-worker/',)
# Projects whose dependencies an installation runs or ships: summarized in the plan.
DEPLOYED_PROJECTS = ('apps/backend', 'apps/judge', 'packages/frontend', 'packages/judge-protocol', 'packages/simple-sandbox')
GUARD = '[Service]\nEnvironment=LIBREOJ_SCHEMA_SYNC=0\n'
GUARD_NAME = '90-libreoj-schema-sync.conf'
SERVICES = ('mariadb', 'redis', 'minio', 'backend', 'nginx')
# How long a judge started again may take to connect to the backend before the upgrade (or rollback) counts as failed
JUDGE_CONNECT_SECONDS = 120
# How long a backend just started may take to answer that it's ready. Longer than the installer's minute and a half:
# a slower server that installed fine must not fail its upgrade, or worse its rollback, here.
BACKEND_READY_SECONDS = 180
GIB = 1024 ** 3
# This digest is reviewed together with the code changes, never learned from the
# target archive. Updating the contract requires updating this frozen pin too.
COMMUNITY_RUNTIME_CONTRACT_SHA256 = '65b3db3d76ca4062b88a99296553e136aac8cc9eff21e326d834a1a5ecc9379a'
COMMUNITY_RUNTIME_PATHS = frozenset({
    'packages/judge-protocol/src/index.ts',
    'apps/judge/src/task/index.ts',
    'apps/judge/src/task/hack/index.ts',
    'apps/judge/src/task/hack/hack.test.cjs',
    'apps/judge/src/task/self-eval/index.ts',
    'apps/judge/src/task/self-eval/self-eval.test.cjs'
})
# Judge runtime source an upgrade may change once the reviewed community runtime is deployed. Dependencies
# (package manifests and the lockfile), infrastructure and other shared packages stay frozen, because the
# installed node_modules and rootfs are reused. Changes are verified by the staged build, the judge regression
# tests, a native rebuild and a real sandbox run instead of a hash list.
RUNTIME_SOURCE_PREFIXES = ('apps/judge/', 'packages/judge-protocol/', 'packages/simple-sandbox/')
# The sandbox rootfs recipes (amd64's, and arm64's in arm64/). An upgrade reuses the installed rootfs, so they may
# change only while the recipe of the installed one stays the same: its rootfs ID (rootfs_recipe_id) is unchanged.
ROOTFS_RECIPES = 'infra/sandbox-rootfs/'
# The machine architectures (platform.machine()) installations run on, by the names the rootfs recipes use
ARCHITECTURES = {'x86_64': 'amd64', 'aarch64': 'arm64'}
# Native inputs of each package rebuilt with cmake-js, and the add-ons (and programs) the rebuild must produce.
NATIVE_PACKAGES = {
    'packages/simple-sandbox': {
        'name': 'simple-sandbox',
        'inputs': ('packages/simple-sandbox/native/', 'packages/simple-sandbox/CMakeLists.txt'),
        'addons': ('sandbox.node',)
    },
    'apps/judge': {
        'name': '@libreoj/judge',
        'inputs': ('apps/judge/native/', 'apps/judge/CMakeLists.txt', 'apps/judge/vendor/'),
        # builtin_checker: the program the judge starts for each built-in check
        'addons': ('builtin_checker', 'fs_native.node', 'posix.node')
    }
}
JUDGE_REGRESSIONS = ('apps/judge/src/task/hack/hack.test.cjs', 'apps/judge/src/task/self-eval/self-eval.test.cjs',
                     'apps/judge/src/rpc.test.cjs', 'apps/judge/src/executionScheduler.test.cjs',
                     'apps/judge/src/selfTestConfig.test.cjs', 'apps/judge/src/fileContent.test.cjs',
                     'apps/judge/src/task/ai-execution/ai-execution.test.cjs', 'apps/judge/src/launcher/policy.test.cjs',
                     'apps/judge/src/checkers/builtin.test.cjs', 'apps/judge/src/checkers/score.test.cjs',
                     'apps/judge/src/task/submission/submissionFile.test.cjs',
                     'apps/judge/src/task/submission/testcaseResources.test.cjs', 'apps/judge/src/architecture.test.cjs')
# A judge with the sandbox launcher runs as this account; only the launcher runs as root.
LAUNCHER = 'apps/judge/src/launcher/main.ts'
JUDGE_ACCOUNT = 'libreoj-judge'
NOLOGIN = ('/usr/sbin/nologin', '/sbin/nologin', '/bin/false', '/usr/bin/false')
# Where the staged judge appears to its self-test: the staging directory itself is in the private backups.
SELF_TEST_STAGE = '/run/libreoj-judge-self-test/stage'
# The staged backend reads the installed configuration as it would at startup. Nothing is printed: the configuration
# holds credentials.
BACKEND_CONFIGURATION_CHECK = (
    'try { const backend = require("node:module").createRequire(process.argv[1]); backend("reflect-metadata"); '
    'const { ConfigService } = backend("./dist/config/config.service.js"); new ConfigService(); } '
    'catch { process.exitCode = 1; }'
)
COMMUNITY_PERMISSIONS = (
    'ViewTeam', 'CreateTeam', 'ManageTeams', 'FakeSubmission',
    'ViewHack', 'CreateHack', 'ManageHack', 'CreateSelfEval'
)


def say(english, chinese):
    """A message for people in the entry script's language: upgrade.zh-CN.sh sets LLMOJ_LANG=zh-CN."""
    return chinese if os.environ.get('LLMOJ_LANG') == 'zh-CN' else english


class UpgradeError(RuntimeError):
    """Only deliberately non-sensitive messages may reach the terminal."""


class Cancelled(UpgradeError):
    """Ctrl+C or SIGTERM before the website was stopped"""


def fail(message):
    raise UpgradeError(message)


def digest(path):
    with Path(path).open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def compatibility_digest(relative, path):
    if relative == 'packages/judge-protocol/src/index.ts':
        # The sole wire-compatible protocol change accepted by this release:
        # append the moderation-only status after every existing enum value.
        # No task/progress payload, existing status or other source may change.
        content = Path(path).read_text()
        content = content.replace(
            '  JudgementFailed = "JudgementFailed",\n  Fake = "Fake"\n}',
            '  JudgementFailed = "JudgementFailed"\n}'
        )
        return hashlib.sha256(content.encode()).hexdigest()
    if relative not in REPOSITORY_LINK_MANIFESTS and relative not in (BOOTSTRAP_SETTINGS, 'packages/judge-protocol/package.json'):
        return digest(path)
    try:
        manifest = json.loads(Path(path).read_text())
    except (OSError, UnicodeError, ValueError):
        fail('Invalid source metadata in dependency compatibility check')
    if not isinstance(manifest, dict):
        fail('Invalid source metadata in dependency compatibility check')
    if relative == 'packages/judge-protocol/package.json':
        # This public alias points into the protocol build we already run before rebuilding backend and frontend.
        # Changes to any other entry or to the alias targets still trigger the frozen dependency installation.
        exports = manifest.get('exports')
        if isinstance(exports, dict) and exports.get('./testcase-pairing') == {
                'types': './dist/testcase-pairing.d.ts', 'default': './dist/testcase-pairing.js'}:
            del exports['./testcase-pairing']
    elif relative in REPOSITORY_LINK_MANIFESTS:
        repository = manifest.get('repository')
        if isinstance(repository, dict) and repository.get('url') in (LEGACY_PACKAGE_REPOSITORY, PACKAGE_REPOSITORY):
            repository['url'] = PACKAGE_REPOSITORY
        old_description = LEGACY_PACKAGE_DESCRIPTIONS.get(relative)
        if old_description is not None and manifest.get('description') == old_description:
            manifest['description'] = old_description.replace('LibreOJ', 'LLMOJ')
    elif isinstance(manifest.get('env'), dict) and manifest['env'].get('title') == 'LibreOJ':
        manifest['env']['title'] = 'LLMOJ'
    # Provenance/staging verification continues to use the original byte digest.
    return hashlib.sha256(json.dumps(manifest, sort_keys=True, separators=(',', ':')).encode()).hexdigest()


def community_runtime_transition(source, before, after, deployed_by_upgrade=False):
    """Accept one pinned runtime transition from older baselines; no wildcard or unreviewed hash.

    Paths already at the reviewed target are not part of the transition; later runtime changes to them
    follow the general runtime policy, but may not revert them to an older baseline. A path an earlier
    upgrade (or a newer installation) already moved past the target is likewise left to the general policy, but only
    when `deployed_by_upgrade` proves that the installed source is exactly what the installer or a completed upgrade
    deployed.
    """
    contract_path = Path(source)/'deploy/community-runtime-contract.json'
    if not contract_path.is_file() or contract_path.is_symlink() or contract_path.stat().st_size > 32768:
        fail('Shared packages changed outside the frozen runtime contract (no community runtime contract)')
    if digest(contract_path) != COMMUNITY_RUNTIME_CONTRACT_SHA256:
        fail('Community runtime contract differs from the reviewed frozen digest')
    try:
        contract = json.loads(contract_path.read_text())
        if not isinstance(contract, dict):
            fail('Invalid community runtime contract')
        entries = contract['files']
    except (OSError, UnicodeError, ValueError, KeyError):
        fail('Invalid community runtime contract')
    if not isinstance(contract, dict) or contract.get('version') != 1 or not isinstance(entries, list):
        fail('Invalid community runtime contract')
    paths = set()
    approved = set()
    for entry in entries:
        if not isinstance(entry, dict) or set(entry) != {'path', 'oldSha256', 'newSha256'}:
            fail('Invalid runtime contract entry')
        relative = entry['path']
        old_hashes, target_hash = entry['oldSha256'], entry['newSha256']
        if not isinstance(relative, str) or relative not in COMMUNITY_RUNTIME_PATHS or relative in paths:
            fail('Unreviewed runtime contract path')
        paths.add(relative)
        if not isinstance(old_hashes, list) or not old_hashes or len(old_hashes) > 3 or any(
            value is not None and (not isinstance(value, str) or not re.fullmatch(r'[0-9a-f]{64}', value))
            for value in old_hashes
        ) or not isinstance(target_hash, str) or not re.fullmatch(r'[0-9a-f]{64}', target_hash):
            fail('Invalid runtime contract digest')
        if before.get(relative) == target_hash or (deployed_by_upgrade and before.get(relative) not in old_hashes):
            if after.get(relative) != target_hash and after.get(relative) in old_hashes:
                fail('Target runtime code reverts the reviewed community runtime')
            continue
        if before.get(relative) not in old_hashes:
            fail('Deployed runtime code differs from the supported community baselines')
        if after.get(relative) != target_hash:
            fail('Target runtime code differs from the reviewed frozen contract')
        approved.add(relative)
    if paths != COMMUNITY_RUNTIME_PATHS:
        fail('Incomplete community runtime contract')
    return approved


def rootfs_recipe_id(source, architecture):
    """The rootfs ID `deploy/sandbox/build.sh plan` gives `source`'s recipe for `architecture` (its recipe_files): the
    SHA-256 of each recipe file's Git blob ID and path."""
    recipe = 'infra/sandbox-rootfs' + ('/arm64' if architecture == 'arm64' else '')
    lines = []
    for name in ('apps/judge/src/languages/compile-java.sh', 'apps/judge/src/languages/compile-python.sh',
                 f'{recipe}/Dockerfile', 'infra/sandbox-rootfs/csc', 'infra/sandbox-rootfs/fsharpc',
                 'infra/sandbox-rootfs/mono', f'{recipe}/smoke-test.sh'):
        path = Path(source)/name
        if not path.is_file() or path.is_symlink():
            return None
        data = path.read_bytes()
        lines.append(f'{hashlib.sha1(b"blob %d" % len(data) + bytes(1) + data).hexdigest()}  {name}\n')
    return hashlib.sha256(''.join(lines).encode()).hexdigest()


def runtime_source(relative):
    return relative.startswith(RUNTIME_SOURCE_PREFIXES) and Path(relative).name != 'package.json'


def dependency_file(relative):
    return relative in DEPENDENCY_FILES or relative.endswith('/package.json')


def lockfile(path):
    """The resolved packages of a pnpm lockfile, and each project's direct dependencies as {(project, name): version}."""
    import yaml
    try:
        with Path(path).open() as stream:
            data = yaml.load(stream, Loader=getattr(yaml, 'CSafeLoader', yaml.SafeLoader))
    except (OSError, UnicodeError, yaml.YAMLError):
        fail('Invalid pnpm lockfile')
    if not isinstance(data, dict) or not isinstance(data.get('packages', {}), dict) or not isinstance(data.get('importers', {}), dict):
        fail('Invalid pnpm lockfile')
    direct = {}
    for project, entry in (data.get('importers') or {}).items():
        for kind in ('dependencies', 'devDependencies', 'optionalDependencies'):
            for name, spec in ((entry or {}).get(kind) or {}).items():
                version = spec.get('version') if isinstance(spec, dict) else spec
                # Drop the peer-dependency suffix: 11.2.7(reflect-metadata@0.2.2)(rxjs@7.8.2)
                direct[(project, name)] = str(version).split('(')[0]
    return {str(key).split('(')[0] for key in data.get('packages') or {}}, direct, str(data.get('lockfileVersion'))


def allowed_builds(path):
    """Packages whose install scripts the workspace allows to run (pnpm-workspace.yaml allowBuilds)."""
    import yaml
    try:
        data = yaml.safe_load(Path(path).read_text()) if Path(path).is_file() else {}
    except (OSError, UnicodeError, yaml.YAMLError):
        fail('Invalid pnpm workspace file')
    builds = (data or {}).get('allowBuilds') or {}
    return sorted(name for name, allowed in builds.items() if allowed is True) if isinstance(builds, dict) else []


def dependency_summary(before, after):
    """What a dependency change installs, for the plan: package counts and the deployed projects' direct changes."""
    old_packages, old_direct, _ = lockfile(Path(before)/'pnpm-lock.yaml')
    new_packages, new_direct, _ = lockfile(Path(after)/'pnpm-lock.yaml')
    changes = []
    for project, name in sorted(set(old_direct) | set(new_direct)):
        if project not in DEPLOYED_PROJECTS:
            continue
        old, new = old_direct.get((project, name)), new_direct.get((project, name))
        if old != new:
            changes.append(f'{project}: {name} {old or "(new)"} -> {new or "(removed)"}')
    builds = allowed_builds(Path(after)/'pnpm-workspace.yaml')
    return {'packages': len(new_packages), 'added': len(new_packages - old_packages), 'removed': len(old_packages - new_packages),
            'directChanges': changes, 'buildScripts': builds,
            'buildScriptsChanged': builds != allowed_builds(Path(before)/'pnpm-workspace.yaml')}


def protocol_enums(text):
    """Exported enums of the shared judge protocol, as {enum: {member: value}}."""
    return {match[1]: dict(re.findall(r'^\s*(\w+)\s*=\s*("[^"]*"|-?\d+)\s*,?\s*$', match[2], re.M))
            for match in re.finditer(r'export enum (\w+)\s*\{([^}]*)\}', text)}


def source_files(root):
    root = Path(root)
    for directory, dirs, names in os.walk(root, followlinks=False):
        current = Path(directory)
        relative = current.relative_to(root)
        dirs[:] = sorted(d for d in dirs if d not in SKIP and not (not relative.parts and d in PERSISTENT) and not (relative == Path('deploy') and d == 'systemd'))
        for name in dirs:
            if (current/name).is_symlink():
                fail('Source contains a symbolic-link directory')
        for name in sorted(names):
            path = current/name
            rel = path.relative_to(root)
            if rel in (Path('packages/bootstrap-config/config.json'), Path('deploy/release-manifest.json')) or name.endswith(('.pyc', '.tsbuildinfo')) or name in ('.DS_Store', 'stats.html', '.eslintcache') or (not relative.parts and name in PERSISTENT):
                continue
            if not stat.S_ISREG(path.lstat().st_mode):
                fail('Source contains a non-regular file')
            if not relative.parts and name.startswith('.') and name not in ('.npmrc', '.nvmrc', '.gitignore', '.prettierignore', '.prettierrc', '.prettierrc.json', '.eslintrc', '.eslintrc.json', '.eslintrc.js'):
                continue
            yield rel, path


def tree_digest(root):
    result = hashlib.sha256()
    for rel, path in source_files(root):
        result.update(str(rel).encode()+b'\0'+digest(path).encode()+b'\n')
    return result.hexdigest()


def snapshot(root):
    result = {}
    for directory, dirs, files in os.walk(root, followlinks=False):
        for name in dirs + files:
            path = Path(directory)/name
            rel = str(path.relative_to(root))
            st = path.lstat()
            if stat.S_ISLNK(st.st_mode):
                fail('Configuration contains a symbolic link; manual review required')
            if stat.S_ISREG(st.st_mode):
                result[rel] = [digest(path), st.st_uid, st.st_gid, stat.S_IMODE(st.st_mode)]
            elif not stat.S_ISDIR(st.st_mode):
                fail('Configuration contains a special file')
    return result


def safe_dir(path, private=False):
    path = Path(path)
    if not path.is_absolute() or str(path) == '/' or not re.fullmatch(r'/[A-Za-z0-9_./-]+', str(path)) or '..' in path.parts:
        fail('Use a safe absolute path without spaces')
    for p in [*reversed(path.parents), path]:
        if p.is_symlink():
            fail('Symbolic-link directory is unsupported')
    st = path.stat()
    if not stat.S_ISDIR(st.st_mode) or st.st_uid != 0 or st.st_mode & (0o077 if private else 0o022):
        fail('Directory must be root-owned and not writable by other users')
    return path


def private_file(path, group_read=False):
    st = Path(path).lstat()
    forbidden = 0o037 if group_read else 0o077
    if not stat.S_ISREG(st.st_mode) or st.st_uid != 0 or st.st_mode & forbidden or st.st_nlink != 1 or (group_read and st.st_gid != grp.getgrnam('libreoj').gr_gid):
        fail('Unsafe private configuration or manifest file')


def write_json(path, value):
    fd, temporary = tempfile.mkstemp(prefix='.upgrade-', dir=Path(path).parent)
    try:
        with os.fdopen(fd, 'w') as stream:
            json.dump(value, stream, ensure_ascii=False, indent=2)
            stream.write('\n')
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
        sync_directory(Path(path).parent)
    finally:
        Path(temporary).unlink(missing_ok=True)


def sync_directory(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


@contextlib.contextmanager
def maintenance_lock(directory=Path('/run/libreoj-installer')):
    if not directory.exists():
        directory.mkdir(mode=0o700)
    safe_dir(directory, private=True)
    fd = os.open(directory/'lock', os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_uid or st.st_mode & 0o077 or st.st_nlink != 1:
            fail('Unsafe maintenance lock')
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            fail('Another install, resize or upgrade is running')
        yield
    finally:
        os.close(fd)


def maintenance_running(path=Path('/run/libreoj-installer/lock')):
    """Whether an install, upgrade, judge resize or backup holds the maintenance lock (tried, never kept)."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    except OSError:
        return False
    try:
        fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
        fcntl.flock(fd, fcntl.LOCK_UN)
        return False
    except OSError:
        return True
    finally:
        os.close(fd)


# The steps of an upgrade, in order, as the person running it sees them: (key, English, Chinese). The website keeps
# running until 'stop' and runs again from 'start-site'. A step an upgrade doesn't need is shown as not needed.
STEPS = (
    ('check', 'Checking the installation and the new version', '检查安装和新版本'),
    ('copy', 'Copying the installation to a staging area', '把安装复制到暂存区'),
    ('dependencies', 'Installing the changed dependencies', '安装有变化的依赖'),
    ('native', "Rebuilding the sandbox and the judge's native programs", '重新构建沙箱和评测机的本地程序'),
    ('judge', 'Checking the judge (types and regression tests)', '检查评测机（类型和回归测试）'),
    ('backend', 'Building the backend', '构建后端'),
    ('frontend', 'Building the website', '构建网站前端'),
    ('trial', 'Checking the configuration and trying the database changes on a copy', '检查配置，并在数据库副本上试做数据库变更'),
    ('stop', 'Stopping the website, the backend and the judge', '停止网站、后端和评测机'),
    ('sandbox', 'Testing the new judge and sandbox on this server', '在本机测试新的评测机和沙箱'),
    ('backup', 'Backing up the database', '备份数据库'),
    ('retrial', 'Trying the database changes on a copy of this backup', '在这份备份的副本上再试数据库变更'),
    ('database', 'Changing the database', '变更数据库'),
    ('switch', 'Switching to the new version', '切换到新版本'),
    ('start-backend', 'Starting the backend and waiting until it is ready', '启动后端并等待就绪'),
    ('start-judge', 'Starting the judge and waiting until it connects', '启动评测机并等待连接'),
    ('start-site', 'Starting the website', '启动网站'),
)
STEP_KEYS = tuple(key for key, _, _ in STEPS)
# Steps of a rollback, which aren't numbered
OTHER_STEPS = {
    'rollback-stop': ('Stopping the website, the backend and the judge', '停止网站、后端和评测机'),
    'restore': ('Putting the previous version back', '恢复上一个版本的文件')
}
PROGRESS_RECORD = 'progress.json'
PROGRESS_LOG = 'progress.log'


def step_title(key):
    for name, english, chinese in STEPS:
        if name == key:
            return say(english, chinese)
    return say(*OTHER_STEPS[key])


def duration(seconds):
    seconds = max(0, int(seconds))
    hours, rest = divmod(seconds, 3600)
    minutes, seconds = divmod(rest, 60)
    if hours:
        return say(f'{hours} h {minutes} min', f'{hours} 小时 {minutes} 分')
    if minutes:
        return say(f'{minutes} min {seconds} s', f'{minutes} 分 {seconds} 秒')
    return say(f'{seconds} s', f'{seconds} 秒')


def utc_now():
    return datetime.datetime.now(datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


class Progress:
    """What the upgrade is doing: printed for the person running it, and recorded in its backup directory
    (progress.json and progress.log), where `--status` and doctor read it from another terminal.

    Reporting never fails an upgrade or its rollback: a terminal that went away (a dropped SSH connection) only ends
    the printing, and a record that can't be written is skipped."""

    def __init__(self, stream=None, live=None, heartbeat=60, clock=time.monotonic):
        self.stream = stream
        try:
            self.live = stream is not None and (stream.isatty() if live is None else live)
        except (AttributeError, OSError, ValueError):
            self.live = False
        self.heartbeat = heartbeat
        self.clock = clock
        self.lock = threading.RLock()
        self.directory = None
        self.pending = []
        self.started = clock()
        self.record = {'version': 1, 'pid': os.getpid(), 'state': 'running', 'startedAt': utc_now(), 'steps': []}
        self.rollback = False
        self.running = None
        self.offline_since = None
        self.offline_seconds = None
        self.notes = []

    def _print(self, text, end='\n'):
        with self.lock:
            if self.stream is None:
                return
            try:
                try:
                    self.stream.write(text+end)
                except UnicodeEncodeError:
                    encoding = getattr(self.stream, 'encoding', None) or 'ascii'
                    self.stream.write((text+end).encode(encoding, 'replace').decode(encoding))
                self.stream.flush()
            except (OSError, ValueError):
                # The terminal went away. What couldn't be written stays buffered, and Python would fail flushing it
                # at exit, so later prints go nowhere instead.
                if self.stream is sys.stdout:
                    try:
                        sys.stdout = open(os.devnull, 'w')
                    except OSError:
                        pass
                self.stream = None

    def _log(self, text):
        line = utc_now()+' '+text+'\n'
        with self.lock:
            if self.directory is None:
                self.pending.append(line)
                return
            try:
                fd = os.open(self.directory/PROGRESS_LOG, os.O_WRONLY | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW, 0o600)
                with os.fdopen(fd, 'a') as stream:
                    stream.write(line)
            except OSError:
                pass

    def _save(self):
        with self.lock:
            if self.directory is None:
                return
            self.record['updatedAt'] = utc_now()
            try:
                write_json(self.directory/PROGRESS_RECORD, self.record)
            except OSError:
                pass

    def say(self, english, chinese):
        """A line for the person running the upgrade, also kept in the log."""
        text = say(english, chinese)
        with self.lock:
            if self.live and self.running:
                self._print('\r\x1b[K'+text+'\n'+self.running+' …', end='')
            else:
                self._print(text)
        self._log(text)

    def begin(self, target, prefix, command):
        self.record['target'] = target
        self.record['prefix'] = str(prefix)
        version = str(target.get('commit') or target.get('treeSha256') or '')[:12]
        stop = STEP_KEYS.index('stop')+1
        self.say(f'Upgrading {prefix} to {version}. The website keeps running until step {stop} of {len(STEPS)}.',
                 f'正在把 {prefix} 升级到 {version}。第 {stop}/{len(STEPS)} 步之前，网站照常运行。')
        self.say(f'To follow it from another terminal: sudo bash {command} --prefix {prefix} --status',
                 f'可在另一个终端查看进度：sudo bash {command} --prefix {prefix} --status')

    def attach(self, directory, resume=False):
        """Records progress in an upgrade's backup directory from now on, with the lines printed so far."""
        with self.lock:
            self.directory = Path(directory)
            if resume:
                try:
                    record = json.loads((self.directory/PROGRESS_RECORD).read_text())
                    if isinstance(record, dict) and isinstance(record.get('steps'), list):
                        self.record = record
                except (OSError, ValueError):
                    pass
            for line in self.pending:
                try:
                    fd = os.open(self.directory/PROGRESS_LOG, os.O_WRONLY | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW, 0o600)
                    with os.fdopen(fd, 'a') as stream:
                        stream.write(line)
                except OSError:
                    pass
            self.pending = []
        self._save()

    def label(self, key):
        if self.rollback:
            return '  ↺ '+step_title(key)
        number = STEP_KEYS.index(key)+1 if key in STEP_KEYS else None
        return (f'[{number:>2}/{len(STEPS)}] ' if number else '') + step_title(key)

    def _tick(self, stop, label, started):
        last = self.clock()
        while not stop.wait(1):
            elapsed = self.clock()-started
            if self.live:
                self._print('\r\x1b[K'+label+' … '+duration(elapsed), end='')
            elif self.clock()-last >= self.heartbeat:
                last = self.clock()
                self._print(label+say(f': still running ({duration(elapsed)})', f'：仍在进行（{duration(elapsed)}）'))

    @contextlib.contextmanager
    def step(self, key):
        label = self.label(key)
        started = self.clock()
        entry = {'key': key, 'state': 'running', 'startedAt': utc_now()}
        if self.rollback:
            entry['rollback'] = True
        with self.lock:
            self.record['steps'].append(entry)
            # For doctor, which doesn't know the steps
            self.record['current'] = {'key': key, 'title': step_title(key), 'rollback': self.rollback,
                                      **({'number': STEP_KEYS.index(key)+1, 'of': len(STEPS)}
                                         if key in STEP_KEYS and not self.rollback else {})}
            self.running = label
        self._save()
        self._log(label+' …')
        self._print(label+' …', end='' if self.live else '\n')
        stop = threading.Event()
        ticker = threading.Thread(target=self._tick, args=(stop, label, started), daemon=True)
        ticker.start()
        try:
            yield
        except BaseException:
            stop.set()
            ticker.join()
            seconds = round(self.clock()-started)
            entry.update(state='failed', seconds=seconds)
            self._finish_line(label, say(f': failed after {duration(seconds)}', f'：{duration(seconds)} 后失败'))
            raise
        else:
            stop.set()
            ticker.join()
            seconds = round(self.clock()-started)
            entry.update(state='done', seconds=seconds)
            self._finish_line(label, say(f': done ({duration(seconds)})', f'：完成（{duration(seconds)}）'))
        finally:
            with self.lock:
                self.running = None
            self._save()
            self._say_notes()

    def _finish_line(self, label, outcome):
        self._print(('\r\x1b[K' if self.live else '')+label+outcome)
        self._log(label+outcome)

    def skip(self, key):
        """A numbered step this upgrade doesn't need. Not shown in a rollback."""
        if self.rollback:
            return
        with self.lock:
            self.record['steps'].append({'key': key, 'state': 'skipped'})
        self._save()
        text = self.label(key)+say(': not needed', '：不需要')
        self._print(text)
        self._log(text)

    def offline(self):
        """The website stopped: said once the current step ends."""
        if self.offline_since is None:
            self.offline_since = self.clock()
            self.record['offlineAt'] = utc_now()
            self._save()
            self.notes.append(('The website is offline from now on.', '网站从现在起暂停访问。'))
            if self.running is None:
                self._say_notes()

    def _say_notes(self):
        notes, self.notes = self.notes, []
        for note in notes:
            self.say(*note)

    def online(self):
        if self.offline_since is not None and self.offline_seconds is None:
            self.offline_seconds = round(self.clock()-self.offline_since)
            self.record.update(onlineAt=utc_now(), offlineSeconds=self.offline_seconds)
            self._save()
            self.notes.append((f'The website is back online (it was offline for {duration(self.offline_seconds)}).',
                               f'网站已恢复访问（暂停了 {duration(self.offline_seconds)}）。'))
            if self.running is None:
                self._say_notes()

    def begin_rollback(self, reason=None):
        self.rollback = True
        if reason:
            self.record['message'] = reason
        self.record['state'] = 'rolling-back'
        self._save()
        self.say('Putting the previous version back:', '正在恢复上一个版本：')

    def finish(self, state, message=None):
        """complete, failed, cancelled, rolled-back or rollback-failed"""
        with self.lock:
            self.record['state'] = state
            self.record['seconds'] = round(self.clock()-self.started)
            self.record.pop('current', None)
            if message is not None:
                self.record['message'] = message
        self._save()


class Host:
    def run(self, args, *, check=True, input=None, output=None, error_output=None, cwd=None, env=None, timeout=300, umask=-1):
        try:
            with contextlib.ExitStack() as stack:
                options = {'stdin': stack.enter_context(input.open('rb'))} if isinstance(input, Path) else {'input': input}
                result = subprocess.run([str(x) for x in args], **options, stdout=output or subprocess.PIPE,
                                        stderr=error_output or subprocess.PIPE, cwd=cwd, env=env, timeout=timeout, umask=umask)
        except (subprocess.TimeoutExpired, OSError):
            fail('External operation failed or timed out (private output withheld)')
        if check and result.returncode:
            fail(f'{Path(args[0]).name} operation failed (exit {result.returncode}; private output withheld)')
        return result

    def prop(self, unit, prop):
        return self.run(['systemctl', 'show', unit, '-p', prop, '--value']).stdout.decode().strip()

    def active(self, unit):
        return self.run(['systemctl', 'is-active', '--quiet', unit], check=False).returncode == 0

    def service(self, action, unit):
        self.run(['systemctl', action, unit], timeout=180)


def fetch(url, maximum=256*1024*1024, accept='application/vnd.github+json'):
    request = urllib.request.Request(url, headers={'User-Agent': 'LLMOJ-safe-upgrade', 'Accept': accept})
    with urllib.request.urlopen(request, timeout=60) as response:
        if urllib.parse.urlsplit(response.url).hostname not in ('api.github.com', 'codeload.github.com', 'raw.githubusercontent.com'):
            fail('Unexpected source download redirect')
        data = response.read(maximum+1)
    if len(data) > maximum:
        fail('Source response exceeds size limit')
    return data


def resolve_commit(ref):
    if not re.fullmatch(r'[A-Za-z0-9._/-]{1,200}', ref) or '..' in ref:
        fail('Invalid source reference')
    commit = fetch(f'https://api.github.com/repos/{REPOSITORY}/commits/{urllib.parse.quote(ref, safe="")}', 1024*1024, 'application/vnd.github.sha').decode().strip()
    if not re.fullmatch(r'[0-9a-f]{40}', commit) or (re.fullmatch(r'[0-9a-f]{40}', ref) and commit != ref):
        fail('GitHub did not return an immutable commit')
    return commit


def extract_archive(data, destination):
    total = 0
    seen = set()
    with tarfile.open(fileobj=io.BytesIO(data), mode='r:gz') as archive:
        members = archive.getmembers()
        if not members or len(members) > 30000:
            fail('Source archive file count exceeds limit')
        archive_root = Path(members[0].name).parts[0]
        for member in members:
            path = Path(member.name)
            if path.is_absolute() or '..' in path.parts or not path.parts or path.parts[0] != archive_root or member.name in seen or not (member.isfile() or member.isdir()):
                fail('Unsafe source archive path or member')
            seen.add(member.name)
            total += member.size
            if total > 256*1024*1024:
                fail('Expanded source archive exceeds limit')
        destination.mkdir(mode=0o700)
        for member in members:
            relative = Path(*Path(member.name).parts[1:])
            if relative == Path('.'):
                continue
            target = destination/relative
            if member.isdir():
                target.mkdir(parents=True, exist_ok=True, mode=0o755)
            else:
                target.parent.mkdir(parents=True, exist_ok=True, mode=0o755)
                with archive.extractfile(member) as source, target.open('xb') as output:
                    shutil.copyfileobj(source, output)
                target.chmod(0o755 if member.mode & 0o111 else 0o644)
    return destination


class Upgrade:
    def __init__(self, root, host=None, units=Path('/etc/systemd/system'), progress=None):
        self.root = safe_dir(Path(root))
        self.host = host or Host()
        self.progress = progress or Progress()
        # Whether this process holds the maintenance lock
        self.locked = False
        self.units = Path(units)
        self.guard = self.units/'libreoj-backend.service.d'/GUARD_NAME
        self.backup = None
        self.manifest = None
        self.stage = None
        self.paused = False
        self.runtime_changes = []
        self.dependency_changes = []
        self.native_rebuild = []
        self.sandbox_changed = False
        self.launcher = False
        self.rootfs_recipe_changes = []

    def sql(self, query, database=None):
        args = ['mariadb', '--protocol=socket', f'--socket={self.root}/data/mariadb/mysql.sock', '--user=root', '--batch', '--skip-column-names']
        if database:
            args.append(database)
        return self.host.run(args, input=query.encode()).stdout.decode().strip()

    def preflight(self, recovery=None):
        import yaml
        for name in ('config', 'runtime', 'data', 'apps', 'packages', 'deploy', 'public'):
            path = self.root/name
            if recovery and not path.exists() and name in ('apps', 'packages', 'deploy', 'public'):
                backup, manifest = recovery
                recorded = any(entry['name'] == name and entry['hadOld'] for entry in manifest['entries'])
                if not recorded:
                    fail('Missing installation directory is not covered by this rollback manifest')
                safe_dir(backup/'previous'/name)
            else:
                safe_dir(path)
        for name in ('install-state.json', 'install-complete.json', 'backend.yaml', 'secrets.json'):
            private_file(self.root/'config'/name, group_read=name == 'backend.yaml')
        state = json.loads((self.root/'config/install-complete.json').read_text())
        initial = json.loads((self.root/'config/install-state.json').read_text())
        if state.get('version') != 3 or state.get('root') != str(self.root) or state.get('role') not in ('all', 'web') or any(initial.get(k) != state.get(k) for k in ('version', 'root', 'role')):
            fail('Only completed official version-3 all/web installations are supported')
        if state.get('sourceRepository') not in (None, REPOSITORY, 'https://github.com/'+REPOSITORY):
            fail('Installer metadata refers to another source repository')
        if (self.root/'.git').exists():
            fail('Git-managed deployments require manual upgrade')
        self.role = state['role']
        self.names = [*SERVICES, *(['judge'] if self.role == 'all' else [])]
        self.states = {}
        self.unit_fingerprint = {}
        self.dropins = {}
        for name in self.names:
            unit = 'libreoj-'+name+'.service'
            fragment = self.host.prop(unit, 'FragmentPath')
            if fragment != str(self.units/unit) or not Path(fragment).is_file() or Path(fragment).is_symlink():
                fail('Service unit is missing or belongs to an unsupported layout: '+unit)
            if str(self.root)+'/' not in Path(fragment).read_text():
                fail('Service belongs to another installation: '+unit)
            self.dropins[unit] = shlex.split(self.host.prop(unit, 'DropInPaths'))
            for path in [Path(fragment), *map(Path, self.dropins[unit])]:
                st = path.lstat()
                if not stat.S_ISREG(st.st_mode) or st.st_uid or st.st_mode & 0o022:
                    fail('Unsafe service definition')
                self.unit_fingerprint[str(path)] = digest(path)
            if name in ('backend', 'judge'):
                env = dict(x.split('=', 1) for x in shlex.split(self.host.prop(unit, 'Environment')) if '=' in x)
                key = 'LIBREOJ_CONFIG_FILE' if name == 'backend' else 'LIBREOJ_JUDGE_CONFIG_FILE'
                if self.host.prop(unit, 'WorkingDirectory') != str(self.root/'apps'/name) or env.get(key) != str(self.root/'config'/f'{name}.yaml'):
                    fail('Effective service configuration belongs to another prefix')
                if self.host.prop(unit, 'EnvironmentFiles'):
                    fail('Custom backend/judge EnvironmentFile requires manual configuration review')
                if name == 'backend':
                    for variable, suffix in {
                        'HYHOJ_AI_STATE_DIR': 'data/ai', 'HYHOJ_AI_GENERATED_DIR': 'data/ai-generated',
                        'HYHOJ_AI_SAMPLE_INPUTS_DIR': 'data/ai-sample-inputs',
                        'HYHOJ_AI_RUNNER_SOCKET': 'data/judge/ai-runner.sock',
                        'HYHOJ_ARCHIVE_WORK_DIRECTORY': 'data/backend-archives', 'TMPDIR': 'data/tmp'
                    }.items():
                        if env.get(variable) != str(self.root/suffix):
                            fail('Custom AI/archive/runtime state location requires a separate reviewed backup procedure')
            command = self.host.prop(unit, 'ExecStart')
            expected_command_path = {
                'backend': str(self.root/'runtime/node/bin/node'),
                'judge': str(self.root/'runtime/node/bin/node'),
                'nginx': str(self.root/'config/nginx.conf'),
                'mariadb': str(self.root/'config/mariadb.cnf'),
                'redis': str(self.root/'config/redis.conf'),
                'minio': str(self.root/'data/minio')
            }[name]
            if expected_command_path not in command:
                fail('Effective service command does not match the installation: '+unit)
            active = self.host.prop(unit, 'ActiveState')
            if active not in ('active', 'inactive'):
                fail('Services must be stable (active or inactive): '+unit)
            self.states[unit] = active == 'active'
        if not all(self.states['libreoj-'+x+'.service'] for x in ('mariadb', 'redis', 'minio')):
            fail('Local MariaDB, Redis and MinIO must be active for a verified upgrade')
        if self.guard.exists() or self.guard.is_symlink():
            if self.guard.is_symlink() or self.guard.read_text() != GUARD:
                fail('Schema guard name is already used by custom configuration')
        self.guard_before = self.guard.exists()
        backend = yaml.safe_load((self.root/'config/backend.yaml').read_text())
        db = backend['services']['database']
        if db.get('type') not in ('mariadb', 'mysql') or db.get('host') != '127.0.0.1' or db.get('port') != 13306 or db.get('database') != 'libreoj' or db.get('username') != 'libreoj':
            fail('Only the official local MariaDB connection is supported')
        if backend['server'].get('hostname') != '127.0.0.1' or backend['server'].get('clusters') not in (None, 1):
            fail('Only the official single local backend is supported')
        self.port = int(backend['server']['port'])
        self.site_name = backend.get('preference', {}).get('siteName', state.get('siteName', 'LLMOJ'))
        self.config_before = snapshot(self.root/'config')
        self.private_keys = self.service_key_hashes()
        self.key_before = self.private_keys.get('master.key')
        self.node = self.root/'runtime/node/bin/node'
        self.pnpm = self.root/'runtime/tooling/node_modules/.bin/pnpm'
        if not self.node.is_file() or not self.pnpm.is_file():
            fail('Installed Node/pnpm runtime is missing')
        self.node_version = self.host.run([self.node, '--version']).stdout.decode().strip()
        self.pnpm_version = self.host.run([self.node, self.pnpm, '--version']).stdout.decode().strip()
        if not self.node_version.startswith('v24.') or self.pnpm_version != '11.13.1':
            fail('This upgrader supports Node 24 and pnpm 11.13.1 only')
        tables = self.sql("SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA='libreoj' AND TABLE_TYPE <> 'BASE TABLE'")
        # Only the named invalidation triggers may reach the schema preflight.
        # It verifies each event, table, timing and exact statement before the dump.
        guards = ','.join(f"'invalidate_problem_{table}_{event}'" for table in ('judge_info', 'sample', 'file')
                          for event in ('insert', 'update', 'delete'))
        guards += ",'invalidate_problem_data_version_update'"
        extras = self.sql(f"SELECT COUNT(*) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA='libreoj' AND BINARY TRIGGER_NAME NOT IN ({guards})")+self.sql("SELECT COUNT(*) FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA='libreoj'")+self.sql("SELECT COUNT(*) FROM information_schema.EVENTS WHERE EVENT_SCHEMA='libreoj'")
        nontransactional = self.sql("SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA='libreoj' AND TABLE_TYPE='BASE TABLE' AND ENGINE <> 'InnoDB'")
        if tables or extras != '000' or nontransactional != '0':
            fail('Custom database views, triggers, routines or events require manual upgrade')
        if not recovery:
            # Physical backups include privilege tables. A logical import can leave
            # an orphan that breaks every write, even when the fast path is off.
            orphan = self.sql("SELECT COUNT(*) FROM information_schema.TRIGGERS t WHERE TRIGGER_SCHEMA='libreoj' "
                              "AND NOT EXISTS (SELECT 1 FROM mysql.global_priv p WHERE BINARY CONCAT(p.User,'@',p.Host)=BINARY t.DEFINER)")
            if orphan != '0':
                fail('Missing trigger DEFINER. Restore a portable dump (--skip-triggers) and rerun the schema upgrade.')
            restricted = self.sql("SELECT COUNT(*) FROM (SELECT 1) AS policy WHERE @@GLOBAL.log_bin=1 "
                                  "AND @@GLOBAL.log_bin_trust_function_creators=0 AND NOT EXISTS "
                                  "(SELECT 1 FROM information_schema.USER_PRIVILEGES WHERE PRIVILEGE_TYPE='SUPER' "
                                  "AND GRANTEE=CONCAT(QUOTE(SUBSTRING_INDEX(CURRENT_USER(),'@',1)),'@',QUOTE(SUBSTRING_INDEX(CURRENT_USER(),'@',-1))))")
            if restricted != '0':
                self.progress.say('MariaDB 1419 risk (log_bin_trust_function_creators=0). Skipping new judging triggers. Missing guards force full reconstruction.',
                                  '二进制日志策略可能导致 MariaDB 1419 错误。跳过新评测触发器，缺少触发器时将完整重建数据。')
        self.database_bytes = int(self.sql("SELECT COALESCE(SUM(DATA_LENGTH+INDEX_LENGTH),0) FROM information_schema.TABLES WHERE TABLE_SCHEMA='libreoj'"))
        if not recovery:
            unfinished = self.unfinished_upgrade()
            # While another process holds the maintenance lock, that may be this upgrade, still running
            if unfinished and (self.locked or not maintenance_running()):
                backup, status = unfinished
                fail(say(f'The upgrade in {backup} stopped halfway ({status}), so the installation may be partly '
                         f'switched. Roll it back first: sudo bash {self.root}/deploy/upgrade.sh --prefix {self.root} '
                         f'--rollback {backup} --drained (see "Rolling back" in the upgrade guide)',
                         f'{backup} 的升级中途停止（{status}），安装可能只切换了一部分。请先回滚：sudo bash '
                         f'{self.root}/deploy/upgrade.sh --prefix {self.root} --rollback {backup} --drained'
                         f'（见升级说明中的“回滚”）'))
        return {'role': self.role, 'prefix': str(self.root), 'node': self.node_version, 'pnpm': self.pnpm_version,
                'services': self.states, 'databaseBytes': self.database_bytes, 'scope': 'code and locked dependency changes on the pinned Node/pnpm + frozen community/contest/permission schema + reviewed Hack/SelfEval runtime + verified data migration'}

    def unfinished_upgrade(self):
        """(backup directory, status) of the latest upgrade after the last completed one that stopped while the
        website was offline, or whose rollback failed: None if there is none. Doctor reports the same."""
        base = self.root/'backups/upgrade'
        unfinished = None
        for manifest in sorted(base.glob('*/manifest.json')) if base.is_dir() else ():
            try:
                status = json.loads(manifest.read_text()).get('status')
            except (OSError, UnicodeError, ValueError, AttributeError):
                continue
            if status == 'complete':
                unfinished = None
            elif status in ('maintenance', 'rollback-failed'):
                unfinished = (manifest.parent, status)
        return unfinished

    def deployed_by_upgrade(self):
        """Whether the installed source is exactly what the installer or one of this installation's completed upgrades
        deployed: the tree digest each recorded (installers record it since arm64 support)."""
        installed = None
        try:
            installation = json.loads((self.root/'config/install-complete.json').read_text())
        except (OSError, UnicodeError, ValueError):
            installation = None
        if isinstance(installation, dict) and isinstance(installation.get('treeSha256'), str):
            installed = tree_digest(self.root)
            if installation['treeSha256'] == installed:
                return True
        for manifest in sorted((self.root/'backups/upgrade').glob('*/manifest.json')):
            try:
                record = json.loads(manifest.read_text())
            except (OSError, UnicodeError, ValueError):
                continue
            if not isinstance(record, dict) or not isinstance(record.get('provenance'), dict):
                continue
            tree = record['provenance'].get('treeSha256')
            if record.get('status') != 'complete' or not isinstance(tree, str):
                continue
            if installed is None:
                installed = tree_digest(self.root)
            if tree == installed:
                return True
        return False

    def compatibility(self, source):
        required = ('package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'deploy/upgrade-schema.mjs', 'deploy/build-frontend-offline.mjs', 'apps/backend/src/auth/registration-review.entity.ts', 'apps/backend/src/auth/registration-application.entity.ts', 'deploy/upgrade-registration.mjs')
        for name in required:
            if not (source/name).is_file():
                fail('Source is incomplete or predates the supported upgrade contract')
        source_map = {str(rel): digest(path) for rel, path in source_files(source)}
        old_map = {str(rel): digest(path) for rel, path in source_files(self.root)}
        shared = lambda name: (name.startswith(('packages/', 'apps/judge/', 'infra/')) and not name.startswith('packages/frontend/')) or name.endswith('/package.json') or name in ('package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', '.npmrc')
        source_dependencies = {name: compatibility_digest(name, source/name) for name in source_map if shared(name)}
        old_dependencies = {name: compatibility_digest(name, self.root/name) for name in old_map if shared(name)}
        changed = {name for name in set(source_dependencies) | set(old_dependencies)
                   if source_dependencies.get(name) != old_dependencies.get(name)}
        # Dependency changes are installed from the target's lockfile and verified like code: the whole staged build,
        # every native addon and the sandbox are rebuilt and tested with them.
        self.dependency_changes = sorted(name for name in changed if dependency_file(name))
        changed -= set(self.dependency_changes)
        tooling = {name for name in changed if TOOLING_CONFIGURATION.search(name)}
        changed -= tooling
        changed -= {name for name in changed if name.startswith(FRONTEND_BUILD_INPUTS)}
        # The reviewed response-only transition. Keep every other bootstrap input frozen.
        handler = 'packages/bootstrap-core/src/index.ts'
        if (old_map.get(handler) == 'a68ac615d90b4b0696464d3556b20cdc0c1d2a1f4747c6881536942b6fb57b73' and
                source_map.get(handler) == '078a0482f57b920590be2c30d20e3c16a61c8bb7f7b95871148e46b0e51eced8'):
            changed.discard(handler)
        self.rootfs_recipe_changes = sorted(name for name in changed if name.startswith(ROOTFS_RECIPES))
        if self.rootfs_recipe_changes:
            self.check_rootfs_recipe(source)
            changed -= set(self.rootfs_recipe_changes)
        approved_runtime = (community_runtime_transition(source, old_map, source_map, self.deployed_by_upgrade())
                            if changed else set())
        runtime_changes = changed - approved_runtime
        if any(not runtime_source(name) for name in runtime_changes):
            fail('Infrastructure or unsupported shared packages changed outside the frozen runtime contract')
        if approved_runtime and self.role != 'all':
            fail('The new Hack/SelfEval runtime requires an all installation; remote judges need a separately coordinated upgrade')
        if self.dependency_changes:
            self.check_dependencies(source)
        self.runtime_changes = sorted(runtime_changes | {name for name in tooling if runtime_source(name)})
        # A web installation runs no local judge or sandbox, so there is nothing native to rebuild.
        self.native_rebuild = sorted(package for package, native in NATIVE_PACKAGES.items()
                                     if self.role == 'all' and (self.dependency_changes or any(name.startswith(native['inputs']) for name in runtime_changes)))
        self.sandbox_changed = self.role == 'all' and (bool(self.dependency_changes) or any(name.startswith('packages/simple-sandbox/') for name in runtime_changes))
        self.launcher = (source/LAUNCHER).is_file()
        protocol = 'packages/judge-protocol/src/index.ts'
        if protocol in source_map and protocol in old_map:
            # Judges and the backend may run different releases (remote judges, rollback), so deployed protocol
            # values may only be added to, never removed or changed.
            before = protocol_enums((self.root/protocol).read_text())
            after = protocol_enums((source/protocol).read_text())
            if any(after.get(enum, {}).get(member) != value for enum, members in before.items() for member, value in members.items()):
                fail('Removing or changing deployed judge protocol values is unsupported; use a reviewed rollback')
        runtime_pin = re.search(r'^NODE_VERSION=([0-9.]+)$', (source/'deploy/install.sh').read_text(), re.M)
        if not runtime_pin or self.node_version != 'v'+runtime_pin[1]:
            fail('Target Node runtime differs; runtime upgrades require a separate procedure')
        if 'LIBREOJ_SCHEMA_SYNC' not in (source/'apps/backend/src/database/database.providers.ts').read_text():
            fail('Target backend cannot disable automatic schema synchronization')
        return source_map

    def check_rootfs_recipe(self, source):
        """Recipe files may change (e.g. the other architecture's) while the installed rootfs stays what the target's
        recipe for this machine builds. A web installation has no rootfs."""
        if self.role != 'all':
            return
        architecture = ARCHITECTURES.get(platform.machine())
        installed = self.root/'runtime/rootfs-id'
        installed_id = installed.read_text().strip() if installed.is_file() and not installed.is_symlink() else None
        if not architecture or not installed_id or rootfs_recipe_id(source, architecture) != installed_id:
            fail(say('The target changes the sandbox rootfs recipe of this machine; upgrades reuse the installed rootfs, '
                     'so a new one requires a separate procedure',
                     '目标版本修改了本机的沙箱 rootfs 配方；升级沿用已安装的 rootfs，更换 rootfs 需要单独的流程'))

    def check_dependencies(self, source):
        """A dependency change may update packages, but not the pinned toolchain that installs and runs them."""
        try:
            manifest = json.loads((source/'package.json').read_text())
        except (OSError, UnicodeError, ValueError):
            fail('Invalid source metadata in dependency compatibility check')
        if not isinstance(manifest, dict) or manifest.get('packageManager') != 'pnpm@'+self.pnpm_version:
            fail(say('Target pnpm version differs; toolchain upgrades require a separate procedure',
                     '目标 pnpm 版本不同；工具链升级需要单独的流程'))
        _, _, old_format = lockfile(self.root/'pnpm-lock.yaml')
        _, _, new_format = lockfile(source/'pnpm-lock.yaml')
        if new_format != old_format:
            fail(say('Target lockfile format differs from the installed pnpm\'s', '目标锁文件格式与已安装的 pnpm 不同'))

    def install_dependencies(self, env, log):
        """Install the target's lockfile, frozen, into the staged copy of the dependencies. Packages come from the
        registry (or the store) and are checked against the lockfile's integrity hashes; only the packages the
        workspace's allowBuilds lists run install scripts."""
        self.host.run([self.node, self.pnpm, 'install', '--frozen-lockfile', '--store-dir', self.root/'runtime/pnpm-store',
                       '--config.confirmModulesPurge=false'], input=b'', cwd=self.stage, env=env, output=log, error_output=log,
                      timeout=3600, umask=0o022)

    def relocate_dependencies(self):
        """pnpm writes the absolute path it installs to into its command shims (node_modules/.bin) and its workspace
        state. The staged dependencies are switched into the installation, so point those at it."""
        old, new = str(self.stage).encode(), str(self.root).encode()
        for directory, dirs, files in os.walk(self.stage, followlinks=False):
            current = Path(directory)
            if current.name == '.bin' and current.parent.name == 'node_modules':
                names = files
            elif current == self.stage/'node_modules':
                names = [name for name in files if name == '.pnpm-workspace-state-v1.json']
            else:
                continue
            for name in names:
                path = current/name
                st = path.lstat()
                if not stat.S_ISREG(st.st_mode):
                    continue
                data = path.read_bytes()
                if old not in data:
                    continue
                # A new file: never write through a hard link into the package store
                fd, temporary = tempfile.mkstemp(prefix='.relocate-', dir=current)
                try:
                    with os.fdopen(fd, 'wb') as stream:
                        stream.write(data.replace(old, new))
                    os.chmod(temporary, stat.S_IMODE(st.st_mode))
                    os.replace(temporary, path)
                finally:
                    Path(temporary).unlink(missing_ok=True)

    def check_space(self, source):
        def size(path):
            return sum(p.stat().st_size for p in path.rglob('*') if p.is_file() and not p.is_symlink())
        estimate = sum(size(self.root/name) for name in ('apps', 'packages', 'node_modules', 'public')) + sum(p.stat().st_size for _, p in source_files(source)) + self.database_bytes*4 + 2*GIB
        if self.dependency_changes:
            # New packages in the store and in the staged dependencies; the old ones stay for a rollback.
            estimate += 2*GIB
        if shutil.disk_usage(self.root).free < estimate:
            fail(f'Insufficient free space: at least {estimate//(1024**2)} MiB required for staging and backups')
        return estimate

    def save(self):
        write_json(self.backup/'manifest.json', self.manifest)

    def prepare(self, source, provenance):
        with self.progress.step('copy'):
            self.compatibility(source)
            self.check_space(source)
            base = self.root/'backups'
            if not base.exists():
                base.mkdir(mode=0o700)
            safe_dir(base)
            base = base/'upgrade'
            if not base.exists():
                base.mkdir(mode=0o700)
            safe_dir(base, private=True)
            self.backup = base/(datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%SZ')+'-'+secrets.token_hex(4))
            self.backup.mkdir(mode=0o700)
            self.progress.attach(self.backup)
            self.stage = self.backup/'staging'
            self.stage.mkdir(mode=0o755)
            # Independent copies: builds must never write through into running dependencies.
            for name in ('apps', 'packages', 'node_modules', 'public'):
                self.host.run(['cp', '-a', '--reflink=auto', self.root/name, self.stage/name], timeout=1800)
            for relative, path in source_files(source):
                target = self.stage/relative
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(path, target)
            if any(digest(self.stage/relative) != expected for relative, expected in self.compatibility(source).items()):
                fail('Source changed while preparing staging')
            if (self.root/'deploy/systemd').exists():
                shutil.copytree(self.root/'deploy/systemd', self.stage/'deploy/systemd', dirs_exist_ok=True)
            # Delete removed backend/frontend source modules; stale compiled entities are
            # erased by the backend's own prebuild before target compilation.
            for name in ('apps/backend/src', 'apps/judge/src', 'packages/frontend/src'):
                shutil.rmtree(self.stage/name)
                shutil.copytree(source/name, self.stage/name)
            if tree_digest(source) != provenance['treeSha256']:
                fail('Source changed during staging')
            self.host.run(['cp', '-a', '--reflink=auto', self.root/'config', self.backup/'config'], timeout=300)
            if self.key_before:
                shutil.copy2(self.root/'data/ai/master.key', self.backup/'ai-master.key')
                (self.backup/'ai-master.key').chmod(0o600)
            for name in self.private_keys:
                if name != 'master.key':
                    shutil.copy2(self.root/'data/ai'/name, self.backup/name)
                    (self.backup/name).chmod(0o600)
            self.manifest = {'version': 1, 'prefix': str(self.root), 'provenance': provenance,
                             'serviceKeySha256': self.private_keys, 'status': 'building', 'states': self.states,
                             'config': self.config_before, 'aiMasterKeySha256': self.key_before, 'unitHashes': self.unit_fingerprint,
                             'guardBefore': self.guard_before, 'entries': [], 'port': self.port, 'dependencyChanges': self.dependency_changes}
            self.save()
            writer = self.stage/'deploy/release-manifest.mjs'
            exact_source = writer.is_file() and tree_digest(self.stage) == provenance['treeSha256']
        self.build()
        with self.progress.step('trial'):
            if writer.is_file():
                # A published source revision describes exactly that tree. A legacy overlay may contain
                # additional source files from a previous installation; preserve its upgrade without attributing them.
                binding = provenance if exact_source and tree_digest(self.stage) == provenance['treeSha256'] else {'kind': 'unknown'}
                self.host.run([self.node, writer, 'write', self.stage, self.role, json.dumps(binding)], cwd=self.stage)
            self.make_publish_readable()
            self.check_backend_configuration()
            self.assert_preserved()
            # External databases can reference this instance; these incoming keys are
            # absent from a restored clone, so audit the live schema read-only first.
            self.schema('libreoj')
            self.dump(self.backup/'preflight.sql')
            self.schema_on_clone(self.backup/'preflight.sql')
            self.manifest['status'] = 'ready'
            self.save()

    def build(self):
        env = dict(os.environ, PATH=str(self.root/'runtime/node/bin')+':'+os.environ.get('PATH', ''), NODE_OPTIONS='--max-old-space-size=1200',
                   pnpm_config_verify_deps_before_run='false', PNPM_BINARY=str(self.pnpm), HYHOJ_PUBLIC_DIR=str(self.stage/'public'), OJ_SITE_NAME=self.site_name,
                   # Native addons build offline against the installed Node headers, as the installer does.
                   npm_config_nodedir=str(self.root/'runtime/node'))
        fd = os.open(self.backup/'build.log', os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, 'wb') as log:
            def run(commands):
                for command in commands:
                    self.host.run(command, cwd=self.stage, env=env, output=log, error_output=log, timeout=1800, umask=0o022)

            if self.dependency_changes:
                with self.progress.step('dependencies'):
                    self.install_dependencies(env, log)
            else:
                self.progress.skip('dependencies')
            native = []
            if self.role == 'all':
                if self.sandbox_changed:
                    # The sandbox's compiled TypeScript (lib) is not part of the source tree.
                    native.append([self.node, self.pnpm, '--filter', 'simple-sandbox', 'run', 'build'])
                for package in self.native_rebuild:
                    # The copied build directory belongs to the live tree; configure from scratch.
                    shutil.rmtree(self.stage/package/'build', ignore_errors=True)
                    native.append([self.node, self.pnpm, '--filter', NATIVE_PACKAGES[package]['name'], 'run', 'build:native'])
                if 'apps/judge' in self.native_rebuild:
                    native.append([self.node, self.pnpm, '--filter', '@libreoj/judge', 'run', 'test:native'])
            # The judge protocol is built first, before anything that may use it
            protocol = [self.node, self.pnpm, '--filter', '@libreoj/judge-protocol', 'run', 'build']
            if native:
                with self.progress.step('native'):
                    run([protocol, *native])
            else:
                self.progress.skip('native')
            with self.progress.step('judge'):
                run([*([] if native else [protocol]),
                     [self.node, self.pnpm, '--filter', '@libreoj/judge', 'run', 'check-types'],
                     *([self.node, '--test', self.stage/regression] for regression in JUDGE_REGRESSIONS
                       if (self.stage/regression).is_file())])
            with self.progress.step('backend'):
                run([[self.node, self.pnpm, '--filter', '@libreoj/backend', 'run', 'build']])
            with self.progress.step('frontend'):
                run([[self.node, self.pnpm, '--filter', '@libreoj/frontend', 'run', 'build'],
                     [self.node, self.stage/'deploy/build-frontend-offline.mjs']])
                if self.dependency_changes:
                    self.relocate_dependencies()
                self.check_build()

    def check_build(self):
        """Whether the build produced everything the new version runs."""
        if not (self.stage/'apps/backend/dist/main.js').is_file() or not (self.stage/'public/index.html').is_file() or not (self.stage/'public/offline-manifest.json').is_file():
            fail('Build did not produce required artifacts')
        for package in self.native_rebuild:
            if not all((self.stage/package/'build/Release'/addon).is_file() for addon in NATIVE_PACKAGES[package]['addons']):
                fail('Native rebuild did not produce the required addons')
        if 'LIBREOJ_SCHEMA_SYNC' not in (self.stage/'apps/backend/dist/database/database.providers.js').read_text():
            fail('Built backend does not support the schema guard')
        manifest = json.loads((self.stage/'public/offline-manifest.json').read_text())
        if not manifest.get('files'):
            fail('Frontend asset manifest is empty')
        for entry in manifest['files']:
            relative = Path(entry['path'].lstrip('/'))
            if relative.is_absolute() or '..' in relative.parts or not (self.stage/'public'/relative).is_file() or digest(self.stage/'public'/relative) != entry['sha256']:
                fail('Frontend asset manifest integrity check failed')
        # Runtime paths remain at the installation prefix; stage dependencies are
        # temporary copies. No generated service or private configuration is used.

    def check_backend_configuration(self):
        """Whether the new backend accepts the installed backend.yaml, which a dependency change (a stricter validator)
        could alter. Checked before the maintenance window, so a refusal leaves the site running."""
        env = {'PATH': str(self.root/'runtime/node/bin')+':/usr/bin:/bin', 'LIBREOJ_CONFIG_FILE': str(self.root/'config/backend.yaml')}
        result = self.host.run([self.node, '-e', BACKEND_CONFIGURATION_CHECK, self.stage/'apps/backend/package.json'],
                               check=False, env=env, cwd=self.stage/'apps/backend', timeout=120)
        if result.returncode:
            fail(say('The new backend refuses the installed config/backend.yaml (its contents are not shown); '
                     'check it against the new release\'s configuration reference',
                     '新版后端不接受已安装的 config/backend.yaml（不显示其内容）；请对照新版本的配置说明检查'))

    def make_publish_readable(self):
        # Match installer code permissions, never touching private backup/config.
        # Do not follow pnpm symlinks (including any administrator-local link).
        for directory, dirs, files in os.walk(self.stage, followlinks=False):
            path = Path(directory)
            path.chmod(stat.S_IMODE(path.stat().st_mode) | 0o555)
            for name in files:
                child = path/name
                if not child.is_symlink():
                    child.chmod(stat.S_IMODE(child.stat().st_mode) | 0o444)

    def dump(self, output):
        fd = os.open(output, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, 'wb') as stream:
            self.host.run(['mariadb-dump', '--protocol=socket', f'--socket={self.root}/data/mariadb/mysql.sock', '--user=root', '--single-transaction', '--quick', '--skip-lock-tables', '--hex-blob', '--skip-add-locks', '--skip-triggers', 'libreoj'], output=stream, timeout=1800)
            stream.flush()
            os.fsync(stream.fileno())
        if output.stat().st_size < 100:
            fail('Database backup is unexpectedly empty')

    def schema(self, database, action='audit'):
        result = self.host.run([self.node, self.stage/'deploy/upgrade-schema.mjs', '--root', self.stage, '--socket', self.root/'data/mariadb/mysql.sock', '--database', database, '--action', action], timeout=300, check=False)
        if result.returncode:
            match = re.fullmatch(r'UPGRADE_COMPATIBILITY: ([A-Z_]+)\n?', result.stderr.decode(errors='replace'))
            code = match[1] if match else 'DATABASE_OPERATION_FAILED'
            reasons = {
                'SCHEMA_CHANGE_UNSUPPORTED': ('the database structure change is not supported', '数据库结构变更不在支持范围'),
                'LEGACY_NONDEFAULT_PROFILE': ('an unactivated old account has a non-default or incomplete profile',
                                              '旧未激活账号有非默认资料或缺失账户记录'),
                'LEGACY_CREDENTIALS_OR_PREFERENCES': ('old credentials or preferences need a manual review', '旧凭据或偏好需要人工审查'),
                'LEGACY_REVIEW_METADATA': ('old registration review records are inconsistent', '旧审核记录不一致'),
                'LEGACY_INVALID_ACCOUNT': ('an old registration review refers to an invalid account', '旧审核引用无效账号'),
                'APPLICATION_CONFLICT': ("a registration application's username, email or account conflicts with another",
                                         '已有申请的用户名、邮箱或账号关联冲突'),
                'UNKNOWN_TABLE': ('unknown database tables may refer to old accounts', '未知数据库表可能引用旧账号'),
                'UNKNOWN_FOREIGN_KEY': ('an unknown foreign key needs a manual review', '未知外键需要人工审查'),
                'LEGACY_BUSINESS_REFERENCES': ('an unactivated old account already has content, privileges or links',
                                               '旧未激活账号已有业务内容、权限或关联'),
                'LEGACY_UNSUPPORTED_AUDIT': ('an old account has audit history the migration does not support',
                                             '旧账号有注册白名单之外的审计历史'),
                'AUDIT_COPY_VERIFICATION': ('reading back the archived audit records failed', '审计归档回读校验失败'),
                'MIGRATION_CONCURRENT_CHANGE': ('records changed during the migration', '迁移期间记录变化'),
                'MIGRATION_WRITE_VERIFICATION': ('verifying the migrated records failed', '迁移写入校验失败')
            }
            reason = reasons.get(code, ('the database operation failed (connection details are not shown)',
                                        '数据库操作失败（未输出连接信息）'))
            fail(say('Database upgrade refused ('+code+'): ', '数据库升级被拒绝（'+code+'）：')+say(*reason))
        return json.loads(result.stdout)

    def schema_on_clone(self, dump):
        database = 'libreoj_upgrade_'+secrets.token_hex(8)
        self.sql(f'CREATE DATABASE `{database}` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci')
        try:
            self.host.run(['mariadb', '--protocol=socket', f'--socket={self.root}/data/mariadb/mysql.sock', '--user=root', database], input=dump, timeout=1800)
            audit = self.schema(database)
            self.schema(database, 'apply')
            verified = self.schema(database)
            if verified['queries'] or any(verified.get('migration', {}).get(key, 0) for key in ('pending', 'rejected', 'approvedHistory')) or verified.get('solutions', {}).get('pending', 0) or verified.get('solutions', {}).get('schemaPending', False) or verified.get('teamStorage', {}).get('pending', 0) or verified.get('teamStorage', {}).get('schemaPending', False):
                fail('Restored database migration is not stable')
            self.manifest['schemaQueries'] = audit['queries']
            self.manifest['registrationMigration'] = audit.get('migration', {})
            self.manifest['solutionMigration'] = audit.get('solutions', {})
            self.manifest['teamStorageMigration'] = audit.get('teamStorage', {})
            self.save()
        finally:
            self.sql(f'DROP DATABASE `{database}`')

    def service_key_hashes(self):
        state = self.root/'data/ai'
        if state.is_symlink():
            fail('Linked service key directory is outside the managed backup')
        keys = {}
        for name in ('master.key', 'two-factor.key', 'dataset-v1.key'):
            key = state/name
            if key.is_symlink() or (key.exists() and (not key.is_file() or key.stat().st_nlink != 1)):
                fail('Unsafe service key path')
            if key.exists():
                keys[name] = digest(key)
        return keys

    def assert_preserved(self):
        if self.service_key_hashes() != self.private_keys:
            fail('Service keys changed during preparation')
        if snapshot(self.root/'config') != self.config_before:
            fail('Configuration changed during preparation; refusing cutover')
        for unit, expected in self.dropins.items():
            current = shlex.split(self.host.prop(unit, 'DropInPaths'))
            if set(current)-{str(self.guard)} != set(expected)-{str(self.guard)}:
                fail('Service drop-ins changed during preparation')
        for path, expected in self.unit_fingerprint.items():
            if not Path(path).is_file() or digest(path) != expected:
                fail('Service customization changed during preparation')

    def assert_drained(self):
        for table, condition in (('submission', "status='Pending' OR taskId IS NOT NULL"), ('ai_job', "status IN ('queued','running')")):
            count = self.sql(f'SELECT COUNT(*) FROM `{table}` WHERE {condition}', 'libreoj')
            if int(count):
                fail('Active or queued judge/AI work remains; drain it before maintenance')
        for table in ('hack', 'self_eval', 'self_eval_set'):
            exists = self.sql(f"SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA='libreoj' AND TABLE_NAME='{table}'")
            if exists == '1' and int(self.sql(f"SELECT COUNT(*) FROM `{table}` WHERE status IN ('Pending','Running') OR taskId IS NOT NULL", 'libreoj')):
                fail('Active or queued Hack/SelfEval work remains; drain it before maintenance')
        # The durable judge queue's own record of queued and running tasks
        exists = self.sql("SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA='libreoj' AND TABLE_NAME='judge_job'")
        if exists == '1' and int(self.sql("SELECT COUNT(*) FROM `judge_job` WHERE state IN ('Queued','Leased')", 'libreoj')):
            fail('Active or queued judge work remains; drain it before maintenance')
        for table, condition in (
            ('object_deletion', 'completedAt IS NULL AND leaseUntil > CURRENT_TIMESTAMP(3)'),
            # Runnable owners are already counted above. Failed owners keep their
            # ready records for a deliberate retry, even after the deadline.
            ('ai_operation', 'leaseUntil > CURRENT_TIMESTAMP(3)'),
            ('file_pin', "kind='ai-upload' AND expiresAt > CURRENT_TIMESTAMP(3)"),
            ('ai_execution', "state IN ('Queued','Running')"),
        ):
            exists = self.sql(f"SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA='libreoj' AND TABLE_NAME='{table}'")
            if exists == '1' and int(self.sql(f'SELECT COUNT(*) FROM `{table}` WHERE {condition}', 'libreoj')):
                fail(f'Active work in {table}; drain it or wait for the lease to expire')
        # A cancelled/completed AI row may still be unwinding its worker. Its
        # existing database-scoped advisory lease spans those final side effects.
        lock = 'hyhoj_ai_worker:'+hashlib.sha256(b'libreoj').hexdigest()[:48]
        for attempt in range(5):
            if self.sql(f"SELECT IS_USED_LOCK('{lock}') IS NOT NULL") == '0':
                break
            if attempt == 4:
                fail('AI worker is still releasing its lease; wait for it to finish')
            time.sleep(0.2)

    def stop_apps(self, require_drained=False):
        self.paused = True
        self.host.service('stop', 'libreoj-nginx.service')
        if self.states['libreoj-nginx.service']:
            self.progress.offline()
        if require_drained:
            try:
                self.assert_drained()
            except BaseException:
                if self.states['libreoj-nginx.service']:
                    self.host.service('start', 'libreoj-nginx.service')
                    self.progress.online()
                self.paused = False
                raise
        if self.role == 'all':
            self.host.service('stop', 'libreoj-judge.service')
        self.host.service('stop', 'libreoj-backend.service')
        for name in ('nginx', 'backend', *(['judge'] if self.role == 'all' else [])):
            if self.host.active('libreoj-'+name+'.service'):
                fail('Application service did not stop')

    def account_entry(self, name):
        try:
            return pwd.getpwnam(name)
        except KeyError:
            return None

    def judge_account(self):
        """What the target judge needs of its account: None (no local judge, or no sandbox launcher), 'exists' or
        'create'. An account of that name that isn't a system account without login is refused."""
        if self.role != 'all' or not self.launcher:
            return None
        entry = self.account_entry(JUDGE_ACCOUNT)
        if entry is None:
            return 'create'
        if entry.pw_uid == 0 or entry.pw_gid == 0 or entry.pw_shell not in NOLOGIN:
            fail(f'The account {JUDGE_ACCOUNT} exists, but not as a system account without login; review it')
        return 'exists'

    def ensure_judge_account(self):
        # Kept by a rollback: an older judge runs as root and doesn't use it
        if self.judge_account() == 'create':
            self.host.run(['useradd', '--system', '--user-group', '--no-create-home', '--home-dir', '/nonexistent',
                           '--shell', '/usr/sbin/nologin', JUDGE_ACCOUNT])
            if self.judge_account() != 'exists':
                fail(f'Could not create the account {JUDGE_ACCOUNT}')

    def self_test_needed(self):
        return self.role == 'all' and bool(self.runtime_changes or self.dependency_changes) and (self.stage/'apps/judge/self-test.mjs').is_file()

    def verify_sandbox(self):
        """Check the staged sandbox and judge on this host, while the judge is stopped."""
        if self.sandbox_changed:
            # The installer's sandbox check, with the staged sandbox
            self.host.run(['systemd-run', '--unit=libreoj-install-sandbox-check', '--wait', '--pipe', '--collect',
                           '--property=Delegate=cpu memory pids', '--property=DelegateSubgroup=supervisor',
                           '--property=LimitCORE=0', '--property=RuntimeMaxSec=120', '--property=TimeoutStopSec=15',
                           '--property=WorkingDirectory='+str(self.stage/'apps/judge'),
                           self.node, self.stage/'deploy/sandbox/verify-installed.mjs', '--root', self.root,
                           '--sandbox', self.stage/'packages/simple-sandbox'], timeout=180)
        if self.self_test_needed():
            # Every language compiled and run through the staged judge and sandbox, and the syscall filter probed.
            # The judge runs as its own account, which can't enter the private backups: the unit sees the staged
            # tree at another path.
            self.host.run(['systemd-run', '--unit=libreoj-judge-self-test', '--wait', '--pipe', '--collect',
                           '--property=Delegate=cpu memory pids', '--property=DelegateSubgroup=supervisor',
                           '--property=LimitCORE=0', '--property=RuntimeMaxSec=900', '--property=TimeoutStopSec=15',
                           f'--property=BindReadOnlyPaths={self.stage}:{SELF_TEST_STAGE}',
                           f'--property=WorkingDirectory={SELF_TEST_STAGE}/apps/judge',
                           '--setenv=UV_THREADPOOL_SIZE=16',
                           '--setenv=PATH='+str(Path(self.node).parent)+':/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
                           self.node, '-r', '@swc-node/register', 'self-test.mjs',
                           '--config', self.root/'config/judge.yaml'], timeout=960)

    def guard_install(self):
        if not self.guard.parent.exists():
            self.guard.parent.mkdir(mode=0o755)
        safe_dir(self.guard.parent)
        if not self.guard.exists():
            fd = os.open(self.guard, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644)
            with os.fdopen(fd, 'w') as stream:
                stream.write(GUARD)
        elif self.guard.read_text() != GUARD:
            fail('Schema guard changed during preparation')
        self.host.run(['systemctl', 'daemon-reload'])
        env = dict(x.split('=',1) for x in shlex.split(self.host.prop('libreoj-backend.service', 'Environment')) if '=' in x)
        if env.get('LIBREOJ_SCHEMA_SYNC') != '0':
            fail('Another service override defeats the schema synchronization guard')

    def switch(self):
        names = sorted({rel.parts[0] for rel, _ in source_files(self.stage)} - PERSISTENT)
        names = [name for name in names if not name.startswith('.')] + [name for name in names if name.startswith('.')]
        names.append('public')
        if self.dependency_changes:
            # Last: the code switched before it already refers to these dependencies.
            names.append('node_modules')
        old = self.backup/'previous'
        old.mkdir(mode=0o700)
        for name in names:
            if not re.fullmatch(r'[A-Za-z0-9_.-]+', name) or name in PERSISTENT-SWITCHED:
                fail('Unsafe deployment entry')
            record = {'name': name, 'hadOld': (self.root/name).exists(), 'oldMoved': False, 'newMoved': False}
            self.manifest['entries'].append(record)
            self.save()
            if record['hadOld']:
                os.replace(self.root/name, old/name)
                sync_directory(self.root)
                sync_directory(old)
                record['oldMoved'] = True
                self.save()
            os.replace(self.stage/name, self.root/name)
            sync_directory(self.root)
            sync_directory(self.stage)
            record['newMoved'] = True
            self.save()

    def health(self):
        """Waits until the backend reports that its database, Redis and storage answer (`/api/health/ready`). A
        backend from before the readiness check (a rollback to it) answers 404 there; its API description is checked
        instead."""
        legacy = False
        deadline = time.monotonic() + BACKEND_READY_SECONDS
        while True:
            try:
                if legacy:
                    with urllib.request.urlopen(f'http://127.0.0.1:{self.port}/docs-json', timeout=2) as response:
                        value = json.load(response)
                    if response.status == 200 and value.get('openapi') and value.get('paths'):
                        return
                else:
                    with urllib.request.urlopen(f'http://127.0.0.1:{self.port}/api/health/ready', timeout=5) as response:
                        if response.status == 200 and json.load(response).get('status') == 'ready':
                            return
            except urllib.error.HTTPError as error:
                legacy = legacy or error.code == 404
                error.close()
            except Exception:
                pass
            if time.monotonic() >= deadline:
                break
            time.sleep(1)
        fail('New backend health check failed')

    def wait_for_judge(self):
        """Waits until the judge just started has connected to the backend, as the installer does. The backend ends a
        judge's session when it stops, and connecting again takes it a few seconds (its sandbox launcher prepares its
        directories first), so a single check right after starting it fails with nothing wrong."""
        deadline = time.monotonic() + JUDGE_CONNECT_SECONDS
        while True:
            check = self.host.run([self.node, self.root/'deploy/bootstrap-services.mjs', '--root', self.root, '--phase', 'verify-judge'],
                                  check=False, timeout=60)
            if check.returncode == 0:
                return
            if time.monotonic() >= deadline:
                fail(f'The judge did not connect to the backend within {JUDGE_CONNECT_SECONDS} seconds (see journalctl -u libreoj-judge.service)')
            time.sleep(2)

    def discard_staged_dependencies(self):
        """The build's copy of the dependencies isn't used after a completed upgrade: the installed ones stay in place
        and a rollback restores only what `previous/` holds. Without this, every upgrade backup keeps about 1 GiB."""
        staged = self.stage/'node_modules'
        try:
            if staged.is_dir() and not staged.is_symlink():
                shutil.rmtree(staged)
        except OSError:
            print(say('Note: could not delete the build copy of dependencies in ', '提示：未能删除构建用的依赖副本 ')+str(staged), file=sys.stderr)

    def restore_states(self, verify=False):
        if self.states['libreoj-backend.service']:
            with self.progress.step('start-backend'):
                self.host.service('start', 'libreoj-backend.service')
                if verify:
                    self.health()
        else:
            self.progress.skip('start-backend')
        if self.role == 'all' and self.states['libreoj-judge.service']:
            with self.progress.step('start-judge'):
                self.host.service('start', 'libreoj-judge.service')
                if verify:
                    self.wait_for_judge()
        else:
            self.progress.skip('start-judge')
        # Start nginx last, so a failed migration/build health check cannot admit users.
        if self.states['libreoj-nginx.service']:
            with self.progress.step('start-site'):
                self.host.service('start', 'libreoj-nginx.service')
            self.progress.online()
        else:
            self.progress.skip('start-site')
        for unit, expected in self.states.items():
            if self.host.active(unit) != expected:
                if not expected:
                    self.host.service('stop', unit)
                else:
                    fail('Service state restoration failed: '+unit)

    def activate(self):
        with self.progress.step('stop'):
            self.assert_preserved()
            if shutil.disk_usage(self.root).free < self.database_bytes*3 + 512*1024**2:
                fail('Insufficient free space for final database snapshot; services remain running')
            self.assert_drained()
            self.stop_apps(require_drained=True)
            self.assert_drained()
            self.manifest['status'] = 'maintenance'
            self.save()
        # Before any database change: a sandbox that fails its check leaves nothing to undo but service states.
        if self.sandbox_changed or self.self_test_needed():
            with self.progress.step('sandbox'):
                self.ensure_judge_account()
                self.verify_sandbox()
        else:
            self.ensure_judge_account()
            self.progress.skip('sandbox')
        with self.progress.step('backup'):
            self.dump(self.backup/'database.sql')
        with self.progress.step('retrial'):
            self.schema_on_clone(self.backup/'database.sql')
            # Audit and apply before swapping stage paths; only additive compatible DDL.
            live_audit = self.schema('libreoj')
            # Catalog enumeration can differ after restore. Compare exact SQL strings and counts,
            # without sorting or replacing the plan each database audits and applies for itself.
            # The portable clone has no source-account DEFINER. Add back exactly
            # the validated triggers already installed on the live database.
            existing = live_audit.get('installedJudgingGuards', [])
            if Counter(live_audit['queries'] + existing) != Counter(self.manifest['schemaQueries']) or live_audit.get('migration', {}) != self.manifest['registrationMigration'] or live_audit.get('solutions', {}) != self.manifest.get('solutionMigration', {}) or live_audit.get('teamStorage', {}) != self.manifest.get('teamStorageMigration', {}):
                fail('Database schema changed since the restored-copy audit')
        with self.progress.step('database'):
            # MariaDB DDL can commit before a later statement fails. Install and
            # record the guard before the first mutation so rollback cannot let an
            # older backend synchronize away a partially applied schema.
            self.manifest['communitySchemaApplied'] = bool(existing) or any(
                re.search(r'CREATE TRIGGER invalidate_problem_|`(?:team(?:_[a-z]+)*|file|discussion|submission|hack(?:_[a-z]+)*|self_eval(?:_[a-z]+)*|contest|user_privilege|user_permission_rule|user_two_factor|user_passkey|judge_job(?:_attempt)?|judge_client|problem_active_data|problem_data_version(?:_keep)?|deferred_file_deletion|submission_result_history|statistics_outbox|ai_reservation|ai_observation)`', query)
                for query in self.manifest['schemaQueries']
            )
            self.save()
            self.guard_install()
            self.manifest['registrationMigrationApplied'] = True
            self.save()
            applied = self.schema('libreoj', 'apply')
            self.manifest['teamStorageMigrationResult'] = applied.get('teamStorage', {})
            self.save()
        with self.progress.step('switch'):
            self.switch()
            self.assert_preserved()
        self.restore_states(verify=True)
        self.manifest['status'] = 'complete'
        self.save()
        self.paused = False
        self.discard_staged_dependencies()

    def assert_safe_downgrade(self):
        # Old backends only read YAML and would silently ignore a saved website
        # registration policy. Check before stopping and again after draining.
        previous_backend = self.backup/'previous/apps/backend'
        # Old code has no team access floor and cannot honor moderation or the
        # separate solution category. Never expose private resources by restoring
        # it once these features have data, even if all registrations are approved.
        candidate = previous_backend if previous_backend.exists() else self.root/'apps/backend'
        for table, column, condition, capability in (
            ('team', None, '1=1', 'dist/team/team.service.js'),
            ('submission', 'status', "status='Fake'", 'dist/submission/dto/fake-submission-request.dto.js'),
            ('discussion', 'type', "type='Solution'", 'dist/discussion/discussion-type.enum.js')
        ):
            if (candidate/capability).is_file():
                continue
            table_exists = self.sql(f"SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA='libreoj' AND TABLE_NAME='{table}'")
            if table_exists != '1':
                continue
            if column and self.sql(f"SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA='libreoj' AND TABLE_NAME='{table}' AND COLUMN_NAME='{column}'") != '1':
                continue
            if int(self.sql(f'SELECT COUNT(*) FROM `{table}` WHERE {condition}', 'libreoj')):
                fail('Rollback refused: team, solution or Fake data requires the current access and moderation rules; repair this release without importing a stale SQL backup')
        def supports(capability, token=None):
            path = candidate/capability
            return path.is_file() and (token is None or token in path.read_text())

        def requires(table, condition='1=1', column=None):
            exists = self.sql(f"SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA='libreoj' AND TABLE_NAME='{table}'")
            if exists != '1':
                return False
            if column and self.sql(f"SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA='libreoj' AND TABLE_NAME='{table}' AND COLUMN_NAME='{column}'") != '1':
                return False
            return int(self.sql(f'SELECT COUNT(*) FROM `{table}` WHERE {condition}', 'libreoj')) > 0

        capabilities = candidate/'dist/database/backend-capabilities.json'
        features = {}
        if capabilities.exists():
            try:
                metadata = json.loads(capabilities.read_text())
                features = metadata['features']
                if type(metadata['version']) is not int or metadata['version'] != 1 or not isinstance(features, dict) or any(
                    type(version) is not int or version < 0 for version in features.values()
                ):
                    raise ValueError()
            except (ValueError, KeyError, TypeError, OSError):
                fail('Rollback refused: unrecognized backend feature capabilities')

        # An earlier backend would accept a session awaiting revocation and
        # could admit a second operator while the first still holds a reservation.
        if not supports('dist/problem/problem-lifecycle.service.js') and requires('problem', 'isArchived=1', 'isArchived'):
            fail('Rollback refused: archived problems require a backend that enforces their submission and visibility rules')
        if not supports('dist/problem/problem-cleanup.service.js') and requires('problem_cleanup'):
            fail('Rollback refused: wait for problem cleanup to finish')
        if not supports('dist/file/object-deletion.js'):
            if requires('object_deletion', 'completedAt IS NULL'):
                fail('Rollback refused: wait for pending object deletion to finish, including unconfirmed attempts')
            if requires('file_pin'):
                fail('Rollback refused: the target cannot honor file pins, including those pending review')
        # Keep the additive rows in place. Terminal receipts and accounting
        # are history. A writer for a recoverable attempt still needs its reader.
        def recoverable(job):
            return (f"EXISTS (SELECT 1 FROM ai_job j WHERE j.id={job} AND "
                    "j.status IN ('queued','running','failed') AND "
                    "COALESCE(JSON_VALUE(j.state,'$.graphRetired'),'false') NOT IN ('true','1'))")
        unsettled = ("NOT (JSON_VALUE(ledger,'$.version') <=> 1) OR "
                     "NOT (JSON_TYPE(JSON_EXTRACT(ledger,'$.entries')) <=> 'ARRAY') OR "
                     "EXISTS (SELECT 1 FROM JSON_TABLE(ledger, '$.entries[*]' COLUMNS("
                     "ix FOR ORDINALITY)) b WHERE NOT (JSON_EXTRACT(ledger, "
                     "CONCAT('$.entries[',b.ix-1,'].confirmed')) <=> 'true'))")
        for table, reader, condition in (
            ('ai_operation', 'dist/ai/graph/admission.js', "leaseUntil>CURRENT_TIMESTAMP(3) OR " + recoverable("ai_operation.jobId")),
            ('ai_artifact', 'dist/ai/graph/admission.js', '1=1'),
            ('ai_session', 'dist/ai/model/continuation.js', "continuationArtifactId IS NOT NULL OR " + recoverable("ai_session.jobId")),
            ('ai_operation_dependency', 'dist/ai/operation/operation-store.js',
             "EXISTS (SELECT 1 FROM ai_operation o WHERE o.id=ai_operation_dependency.operationId AND " + recoverable("o.jobId") + ")"),
            ('ai_verification_receipt', 'dist/ai/ai-execution-receipts.js', recoverable("ai_verification_receipt.jobId")),
            ('ai_execution', 'dist/ai/ai-bundle.js', "JSON_EXTRACT(result, '$.bundle') IS NOT NULL OR JSON_EXTRACT(result, '$.payload') IS NOT NULL"),
            ('ai_dataset_seed', 'dist/ai/ai-dataset.js', 'retiredAt IS NULL'),
            ('ai_model_budget', 'dist/ai/model/budget.js', unsettled),
            ('ai_reservation', 'dist/ai/model/budget.js', 'settledAt IS NULL'),
        ):
            if not supports(reader) and requires(table, condition):
                fail(f'Rollback refused: {table} contains recoverable work or protected state. Keep the compatible reader.')
        if not supports('dist/ai/configuration/site.js') and requires(
            'ai_job', "status IN ('queued','running','failed') AND JSON_EXTRACT(input,'$.settings') IS NOT NULL "
                      "AND COALESCE(JSON_EXTRACT(state,'$.graphRetired'),'false') NOT IN ('true','1')"
        ):
            fail('Rollback refused: admitted AI job settings need the current reader. Finish or cancel these jobs first.')
        for field, reader in (('verification', 'dist/ai/verification/package-proof.js'),
                              ('protocol', 'dist/ai/protocol/job.js')):
            if supports(reader):
                continue
            # A completed job can still have a candidate awaiting the locked proof check.
            selected = f"JSON_EXTRACT(input,'$.{field}') IS NOT NULL"
            if requires('ai_job', selected + " AND status IN ('queued','running','failed') "
                        "AND COALESCE(JSON_EXTRACT(state,'$.graphRetired'),'false') NOT IN ('true','1')") or requires(
                    'ai_testdata_manifest', "(state IN ('staging','sealed','pending') OR invalidate=1) AND EXISTS "
                    f"(SELECT 1 FROM ai_job WHERE id=ai_testdata_manifest.jobId AND {selected})"):
                fail(f'Rollback refused: finish or cancel AI {field} work and resolve pending candidates first.')
        if not supports('dist/ai/rollout/policy.js') and requires(
            'settings', "`key`='ai-rollout' AND (JSON_LENGTH(JSON_EXTRACT(value,'$.stops'))>0 OR "
                        "JSON_CONTAINS(JSON_EXTRACT(value,'$.rules[*].enabled'),'true')=1)"
        ):
            fail('Rollback refused: AI rollout rules or safety stops would be ignored. Review these controls first.')
        if not supports('dist/ai/model/continuation.js','LLMOJ-C1') and requires(
            'ai_session', 'continuationArtifactId IS NOT NULL'
        ):
            fail('Rollback refused: sealed model continuations still need their session reader.')
        if not supports('dist/ai/model/budget.js') and requires(
            'ai_response_checkpoint', "lifecycle IN ('dispatching','pending') OR cancellation IN ('requested','failed')", 'lifecycle'
        ):
            fail('Rollback refused: reconcile pending AI provider requests and cancellations.')
        if not supports('dist/common/create-operation.js') and requires(
            'site_operation', 'acceptedAt > CURRENT_TIMESTAMP(3) - INTERVAL 30 DAY'
        ):
            fail('Rollback refused: active creation receipts require a backend that can recover these operations.')
        if not supports('dist/submission/operation-receipt.js') and requires(
            'submission_operation', 'acceptedAt > CURRENT_TIMESTAMP(3) - INTERVAL 30 DAY'
        ):
            fail('Rollback refused: active submission receipts (including Hack and Self Eval) require '
                 'a backend with shared operation receipts. Keep this version or wait for the last receipt to expire (30 days).')
        if not supports('dist/problem/problem-statement-revision.entity.js') and requires(
            'submission_operation', "resource='problem-create' AND acceptedAt > CURRENT_TIMESTAMP(3) - INTERVAL 30 DAY"
        ):
            fail('Rollback refused: active problem creation receipts require a backend that can recover those creates.')
        if not supports('dist/auth/session-revocation.entity.js') and requires('session_revocation'):
            fail('Rollback refused: wait for pending session revocations to finish')
        if not supports('dist/ai/ai-job-action.entity.js') and requires('ai_job_action', 'expiresAt > CURRENT_TIMESTAMP(3)'):
            fail('Rollback refused: finish pending AI job actions or wait for their reservations to expire')
        # An old worker publishes every archive member. A failed import can be
        # retried long after upload, but both workers skip an installed archive.
        if not supports('dist/ai/ai-attachment-review.js') and requires(
            'ai_job', "action='import' AND status IN ('queued','running','failed') "
            "AND JSON_EXTRACT(`input`, '$.attachmentToken') NOT IN ('null', '\"\"') "
            "AND COALESCE(JSON_EXTRACT(`state`, '$.attachmentInstalled'), 'false') <> 'true'"
        ):
            fail('Rollback refused: finish or cancel queued, running or failed AI imports with attachments '
                 'on this release before rolling back. Retry failed imports here or cancel them.')
        if not features.get('aiTestdataManifest') and (
            requires('ai_testdata_manifest', "state IN ('staging','sealed','pending') OR invalidate=1") or
            requires('ai_candidate_score', 'active=1')
        ):
            fail('Rollback refused: finish or discard AI data manifests, drain comparisons and finish cache invalidation')
        if not supports('dist/contest/contest-publication.js') and requires('contest_grade_release'):
            fail('Rollback refused: wait for contest grade publication to finish copying reviewed results')
        if not features.get('contestCandidateRejudge') and requires(
            'contest_rejudge_candidate', "phase='pending' OR EXISTS (SELECT 1 FROM contest_rejudge_item i "
            "WHERE i.batchId=contest_rejudge_candidate.batchId AND i.status IN ('queued','failed','dispatched'))"
        ):
            fail('Rollback refused: finish or discard candidate rejudges and drain their outstanding work')
        if features.get('contestCandidateRejudge', 0) < 2 and requires(
            'contest_rejudge_candidate', "(phase='pending' AND baseline LIKE 'v2:%') "
            "OR (phase='applied' AND published LIKE 'v2:%')"
        ):
            fail('Rollback refused: the target cannot verify revision-bearing candidate rejudges. '
                 'Discard pending candidates and revert applied candidates on this release first, '
                 'or retain a backend with contestCandidateRejudge version 2 or newer.')
        if not features.get('nativeProblemPackage') and (
            requires('problem_archive_upload', 'problemId=0') or
            requires('problem_archive_plan', 'problemId=0 AND receipt IS NULL AND expiresAt > CURRENT_TIMESTAMP(3)')
        ):
            fail('Rollback refused: finish or cancel package uploads, discard pending plans and wait for cleanup')
        if not supports('dist/contest/contest-rejudge.service.js') and (
            requires('contest_rejudge_batch', "state='running'") or
            requires('contest_rejudge_item', "status='dispatched'")
        ):
            fail('Rollback refused: finish or cancel contest rejudge batches and wait for dispatched judging to finish')
        if not supports('dist/problem/problem-archive-upload.service.js') and requires(
            'problem_archive_upload'
        ):
            fail('Rollback refused: finish or cancel problem archive uploads, discard outstanding plans and wait for staged object cleanup')
        if not supports('dist/problem/problem-archive-plan.service.js') and requires(
            'problem_archive_plan', 'receipt IS NULL AND expiresAt > CURRENT_TIMESTAMP(3)'
        ):
            fail('Rollback refused: apply or discard live problem archive plans before downgrading')
        # Reverting backend code while retaining a newer judge protocol can still
        # ignore zero scores, quotas or explicit permission denies. Capabilities
        # are checked independently; no migration SQL is replayed backwards.
        judge = candidate.parent/'judge/src/task'
        hack_supported = supports('dist/hack/hack.service.js') and (self.role != 'all' or (judge/'hack/index.ts').is_file())
        self_eval_supported = supports('dist/self-eval/self-eval.service.js') and (self.role != 'all' or (judge/'self-eval/index.ts').is_file())
        extensions = (
            ('hack', hack_supported), ('hack_problem', hack_supported),
            ('self_eval', self_eval_supported), ('self_eval_set', self_eval_supported), ('self_eval_quota', self_eval_supported)
        )
        if any(not supported and requires(table) for table, supported in extensions):
            fail('Rollback refused: Hack or SelfEval data requires the current backend and judge; repair this release without replaying stale SQL')
        if requires('team') and not supports('dist/team/team.service.js', 'joinPreview'):
            fail('Rollback refused: private teams require ID-based admission and personal-only listings')
        if (requires('team', 'quotaLimit=10737418240', 'quotaLimit') or requires('team_file_upload')) and not supports('dist/team/team.service.js', 'cancelFileUpload'):
            fail('Rollback refused: 10 GiB team storage and upload reservations require the current upload backend')
        if requires('file', 'size>2147483647', 'size') and not supports('dist/file/file.entity.js', 'bigint'):
            fail('Rollback refused: large stored files require the current bigint file metadata')
        if requires('hack_problem', 'standardContent IS NOT NULL', 'standardContent') and not (
            features.get('hackStandardSource', 0) if capabilities.exists() else supports('dist/hack/hack.service.js', 'standardContent')
        ):
            fail('Rollback refused: saved STD source requires code-based Hack references')
        hack_io_supported = supports('dist/hack/hack.service.js', 'referenceFileIo') and (
            self.role != 'all' or ((judge/'hack/index.ts').is_file() and 'referenceFileIo' in (judge/'hack/index.ts').read_text()))
        if not hack_io_supported and (
            requires('hack_problem', "JSON_CONTAINS_PATH(standardContent, 'one', '$.fileIo') = 1", 'standardContent') or
            requires('hack', "JSON_CONTAINS_PATH(snapshot, 'one', '$.referenceFileIo') = 1", 'snapshot')):
            fail('Rollback refused: saved STD input/output settings require the corrected Hack backend')
        if any(requires(table) for table in ('self_eval', 'self_eval_set', 'self_eval_quota')) and not supports(
                'dist/self-eval/self-eval.service.js', 'Self evaluation is available only in enabled NOI contests'):
            fail('Rollback refused: Self Eval records require the enabled-NOI-only access boundary')
        if not supports('dist/submission/submission.service.js', 'Hacked') and requires('submission', "status='Hacked'", 'status'):
            fail('Rollback refused: Hacked submissions require the current effective-zero scoring rules')
        if not supports('dist/contest/contest-rules.js', 'strictioi') and requires('contest', "rule='strictioi'", 'rule'):
            fail('Rollback refused: Strict IOI contests require the current per-subtask scoring rules')
        feature_options = "ruleOptions IS NOT NULL AND JSON_CONTAINS_PATH(ruleOptions, 'one', '$.hackEnabled', '$.hackStartTime', '$.hackEndTime', '$.selfEvalEnabled', '$.selfEvalMaxAttempts')"
        if not (supports('dist/contest/contest-rules.js', 'selfEvalEnabled') and supports('dist/contest/contest-rules.js', 'hackEnabled')) and requires('contest', feature_options, 'ruleOptions'):
            fail('Rollback refused: saved contest Hack/SelfEval settings require this release')
        # An older backend would sign these accounts in with the password alone.
        if not supports('dist/auth/two-factor/two-factor.service.js') and (
            requires('user_two_factor', 'totpSecret IS NOT NULL', 'totpSecret') or requires('user_passkey')):
            fail('Rollback refused: accounts with two-factor sign-in would be signed in by password alone; an administrator can turn it off for those accounts first, or repair this release')
        permission_catalog = candidate/'dist/access/permission-catalog.js'
        understands_permissions = permission_catalog.is_file() and all(value in permission_catalog.read_text() for value in COMMUNITY_PERMISSIONS)
        permissions = ','.join("'"+value+"'" for value in COMMUNITY_PERMISSIONS)
        if not understands_permissions and (
            requires('user_privilege', 'privilegeType IN ('+permissions+')', 'privilegeType') or
            requires('user_permission_rule', 'permission IN ('+permissions+')', 'permission')
        ):
            fail('Rollback refused: new community permission grants or explicit denies require the current permission catalog')
        if previous_backend.exists() and not (previous_backend/'dist/settings/registration-settings.service.js').is_file():
            overrides = self.sql("SELECT COUNT(*) FROM `settings` WHERE `key`='registration-policy' AND (COALESCE(JSON_TYPE(`value`), '') <> 'OBJECT' OR COALESCE(JSON_TYPE(JSON_EXTRACT(`value`, '$.registrationMode')), 'MISSING') <> 'NULL')", 'libreoj')
            if int(overrides):
                fail('Rollback refused: the saved website registration policy requires this release; restore server configuration in Website Management before downgrading, or recover the new release')
        # The marker is outside the encrypted payload. Never read credentials in a rollback check.
        if not (supports('dist/ai/ai-configuration.service.js', 'models1:') and
                supports('dist/ai/model/retention.js', 'requireRetention')) and requires(
                'ai_configuration', "encrypted LIKE 'models1:%'", 'encrypted'):
            fail(say('Rollback refused: the older backend cannot preserve the saved AI model preferences or enforce provider retention',
                     '拒绝回滚：旧版后端无法保留已保存的 AI 模型偏好或执行服务商留存限制'))
        # An older backend ignores the AI pause and budgets: AI would resume, unlimited, after the downgrade.
        if previous_backend.exists() and not (previous_backend/'dist/settings/ai-policy.service.js').is_file():
            limited = self.sql("SELECT COUNT(*) FROM `settings` WHERE `key`='ai-policy' AND (COALESCE(JSON_TYPE(`value`), '') <> 'OBJECT' OR COALESCE(JSON_EXTRACT(`value`, '$.paused'), 'false') <> 'false' OR COALESCE(JSON_EXTRACT(`value`, '$.userDailyTokens'), '0') <> '0' OR COALESCE(JSON_EXTRACT(`value`, '$.userDailyRequests'), '0') <> '0')", 'libreoj')
            if int(limited):
                fail(say('Rollback refused: the older release would ignore the AI pause and budgets saved in Site management; turn them off there before downgrading, or repair this release',
                         '拒绝回滚：旧版本会忽略在网站管理中保存的 AI 暂停和预算；请先在网站管理中关闭它们再回滚，或修复当前版本'))
        # An older backend ignores the approved AI addresses: accounts could use any public address again.
        if previous_backend.exists() and not (previous_backend/'dist/settings/ai-endpoint-policy.service.js').is_file():
            restricted = self.sql("SELECT COUNT(*) FROM `settings` WHERE `key`='ai-endpoints' AND (COALESCE(JSON_TYPE(`value`), '') <> 'OBJECT' OR COALESCE(JSON_UNQUOTE(JSON_EXTRACT(`value`, '$.customEndpoints')), '') <> 'public')", 'libreoj')
            if int(restricted):
                fail(say('Rollback refused: the older release would ignore the "only approved AI addresses" setting in Site management; allow public addresses there before downgrading, or repair this release',
                         '拒绝回滚：旧版本会忽略网站管理中“只允许已批准的 AI 地址”的设置；请先在网站管理中允许公网地址再回滚，或修复当前版本'))
        for table in ('registration_review', 'registration_application'):
            exists = self.sql(f"SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA='libreoj' AND TABLE_NAME='{table}'")
            if exists == '1' and int(self.sql(f"SELECT COUNT(*) FROM `{table}` WHERE status <> 'approved'", 'libreoj')):
                fail('Rollback refused: unapproved accounts/applications require the new approval gate; recover the new release without replaying stale SQL')
        # Even all-approved migrated history must not be silently orphaned by a
        # later downgrade to a version that does not understand applications.
        if self.manifest.get('registrationMigrationApplied') and (self.manifest.get('registrationMigration', {}).get('pending', 0) or self.manifest.get('registrationMigration', {}).get('rejected', 0)):
            fail('Rollback refused: this upgrade moved legacy account records; use a separately reviewed recovery procedure')

    def rollback(self, manual=False):
        self.progress.begin_rollback()
        # Refuse a downgrade that could turn pending/rejected accounts into active
        # users under the older authentication code. This check runs before stop.
        if manual:
            self.assert_safe_downgrade()
            self.assert_drained()
        # Tables added by this release are intentionally retained. No stale backup
        # is imported, and no account, submission or AI state is discarded.
        with self.progress.step('rollback-stop'):
            self.stop_apps()
        with self.progress.step('restore'):
            self.restore_previous()
        self.restore_states(verify=True)
        self.manifest['status'] = 'rolled-back'
        self.save()
        self.paused = False

    def restore_previous(self):
        # Recheck only after nginx and backend (including in-flight requests) are
        # stopped. This also closes the automatic rollback race after reopening.
        self.assert_safe_downgrade()
        previous = self.backup/'previous'
        retired = self.backup/'retired'
        retired.mkdir(mode=0o700, exist_ok=True)
        for record in reversed(self.manifest['entries']):
            name = record['name']
            if not re.fullmatch(r'[A-Za-z0-9_.-]+', name) or name in ('.', '..') or name in PERSISTENT-SWITCHED:
                fail('Unsafe rollback manifest entry')
            # Presence detects a crash between rename and manifest fsync.
            if (previous/name).exists():
                if (self.root/name).exists():
                    os.replace(self.root/name, retired/(name+'-'+secrets.token_hex(4)))
                os.replace(previous/name, self.root/name)
            elif not record['hadOld'] and (self.root/name).exists() and (record['newMoved'] or not (self.stage/name).exists()):
                os.replace(self.root/name, retired/(name+'-'+secrets.token_hex(4)))
        if not self.manifest['guardBefore'] and not self.manifest.get('communitySchemaApplied') and self.guard.exists():
            if self.guard.is_symlink() or self.guard.read_text() != GUARD:
                fail('Cannot safely remove a changed schema guard')
            self.guard.unlink()
            self.unit_fingerprint.pop(str(self.guard), None)
            self.host.run(['systemctl', 'daemon-reload'])
        self.assert_preserved()


def validate_manifest(manifest):
    entries = manifest.get('entries')
    if not isinstance(entries, list) or not isinstance(manifest.get('guardBefore'), bool):
        fail('Invalid rollback manifest')
    seen = set()
    for entry in entries:
        if not isinstance(entry, dict):
            fail('Invalid rollback manifest entry')
        name = entry.get('name', '')
        if not isinstance(name, str) or not re.fullmatch(r'[A-Za-z0-9_.-]+', name) or name in ('.', '..') or name in PERSISTENT-SWITCHED or name in seen:
            fail('Unsafe rollback manifest entry')
        if any(not isinstance(entry.get(key), bool) for key in ('hadOld', 'oldMoved', 'newMoved')):
            fail('Invalid rollback manifest progress')
        seen.add(name)


def parse_time(value):
    try:
        return datetime.datetime.strptime(value, '%Y-%m-%dT%H:%M:%SZ').replace(tzinfo=datetime.timezone.utc)
    except (TypeError, ValueError):
        return None


def show_time(value):
    moment = parse_time(value)
    return moment.strftime('%Y-%m-%d %H:%M UTC') if moment else '?'


def process_alive(pid):
    if not isinstance(pid, int) or pid <= 0:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def status_report(prefix, running, now=None):
    """The latest upgrade's progress, from the record in its backup directory: lines for --status. Read-only."""
    now = now or datetime.datetime.now(datetime.timezone.utc)
    base = Path(prefix)/'backups/upgrade'
    records = sorted(base.glob('*/'+PROGRESS_RECORD)) if base.is_dir() else []
    lock_line = say('An install, upgrade, judge resize or backup holds the maintenance lock now.',
                    '安装、升级、评测扩缩容或备份正持有维护锁。')
    if not records:
        lines = [say('No upgrade has recorded its progress here yet; upgraders record it from this version on.',
                     '这里还没有记录过升级进度；从这个版本起，升级程序会记录进度。')]
        return lines + ([lock_line] if running else [])
    directory = records[-1].parent
    try:
        record = json.loads(records[-1].read_text())
        steps = [entry for entry in record['steps'] if isinstance(entry, dict)]
    except (OSError, ValueError, KeyError, TypeError):
        return [say(f'The progress record in {directory} is unreadable.', f'{directory} 中的进度记录无法读取。')]
    try:
        status = json.loads((directory/'manifest.json').read_text()).get('status')
    except (OSError, ValueError, AttributeError):
        status = None
    state = record.get('state')
    alive = running and process_alive(record.get('pid'))
    target = record.get('target') or {}
    version = str(target.get('commit') or target.get('treeSha256') or '?')[:12]
    started = parse_time(record.get('startedAt'))
    lines = [say(f'Upgrade {directory.name} to {version}, started {show_time(record.get("startedAt"))}',
                 f'升级 {directory.name}，目标 {version}，开始于 {show_time(record.get("startedAt"))}')]
    numbered = [entry for entry in steps if not entry.get('rollback') and entry.get('key') in STEP_KEYS]
    failed = next((entry for entry in reversed(numbered) if entry.get('state') == 'failed'), None)
    last = numbered[-1] if numbered else None
    where = failed or last
    at = (say(f' at step {STEP_KEYS.index(where["key"])+1} ({step_title(where["key"])})',
              f'，第 {STEP_KEYS.index(where["key"])+1} 步（{step_title(where["key"])}）') if where else '')
    message = record.get('message')
    reason = (': '+message if message else '')
    went_offline = bool(record.get('offlineAt'))
    rollback_command = (f'sudo bash {prefix}/deploy/upgrade.sh --prefix {prefix} --rollback {directory} --drained')
    if state in ('running', 'rolling-back') and alive:
        current = next((entry for entry in reversed(steps) if entry.get('state') == 'running'), None)
        if state == 'rolling-back':
            lines.append(say(f'State: putting the previous version back after a failure{at}{reason}',
                             f'状态：失败{at}后正在恢复上一个版本{reason}'))
        elif current:
            since = parse_time(current.get('startedAt'))
            elapsed = duration((now-since).total_seconds()) if since else '?'
            lines.append(say(f'State: running, step {STEP_KEYS.index(current["key"])+1} of {len(STEPS)}: '
                             f'{step_title(current["key"])} ({elapsed} so far)',
                             f'状态：进行中，第 {STEP_KEYS.index(current["key"])+1}/{len(STEPS)} 步：'
                             f'{step_title(current["key"])}（已 {elapsed}）'))
        else:
            lines.append(say('State: running', '状态：进行中'))
        if not went_offline:
            lines.append(say(f'The website is online; it goes offline at step {STEP_KEYS.index("stop")+1}.',
                             f'网站正常访问；第 {STEP_KEYS.index("stop")+1} 步起暂停访问。'))
        elif not record.get('onlineAt'):
            since = parse_time(record.get('offlineAt'))
            lines.append(say(f'The website is offline since {show_time(record.get("offlineAt"))}'
                             + (f' ({duration((now-since).total_seconds())}).' if since else '.'),
                             f'网站自 {show_time(record.get("offlineAt"))} 起暂停访问'
                             + (f'（{duration((now-since).total_seconds())}）。' if since else '。')))
    elif state in ('running', 'rolling-back') or (state is None and status not in ('complete', 'rolled-back')):
        # The upgrader stopped without recording an outcome: killed, or the server restarted
        if status == 'complete':
            lines.append(say('State: complete', '状态：已完成'))
        elif status in ('maintenance', 'rollback-failed'):
            lines.append(say(f'State: stopped{at} while the website was offline, without finishing (the upgrader '
                             f'was stopped, or the server restarted). Roll it back: {rollback_command}',
                             f'状态：在网站暂停访问期间{at}中途停止（升级程序被终止，或服务器重启）。请回滚：{rollback_command}'))
        elif status == 'rolled-back':
            lines.append(say('State: rolled back; the previous version runs.', '状态：已回滚，运行上一个版本。'))
        else:
            lines.append(say(f'State: stopped{at} during preparation, without finishing (the upgrader was stopped, or '
                             'the server restarted). Nothing was changed; the website kept running. You can run the '
                             'upgrade again.',
                             f'状态：准备阶段{at}中途停止（升级程序被终止，或服务器重启）。没有任何改动，网站一直正常运行；'
                             '可以重新运行升级。'))
    elif state == 'complete':
        offline = record.get('offlineSeconds')
        lines.append(say(f'State: complete in {duration(record.get("seconds", 0))}'
                         + (f'; the website was offline for {duration(offline)}.' if offline is not None else '.'),
                         f'状态：已完成，用时 {duration(record.get("seconds", 0))}'
                         + (f'；网站暂停访问 {duration(offline)}。' if offline is not None else '。')))
    elif state == 'rolled-back':
        lines.append(say(f'State: failed{at}{reason}. The previous version was put back and runs again.',
                         f'状态：失败{at}{reason}。已恢复并运行上一个版本。'))
    elif state == 'rollback-failed':
        lines.append(say(f'State: failed{at}{reason}, and putting the previous version back failed too: the website '
                         f'stays stopped. See "If the upgrade fails" in the upgrade guide; the backup is {directory}.',
                         f'状态：失败{at}{reason}，恢复上一个版本也失败了：网站保持停止。见升级说明中的“升级失败时”；'
                         f'备份在 {directory}。'))
    elif state == 'cancelled':
        lines.append(say(f'State: cancelled{at}. Nothing was changed; the website kept running.',
                         f'状态：已取消{at}。没有任何改动，网站一直正常运行。'))
    else:
        lines.append(say(f'State: failed{at}{reason}.', f'状态：失败{at}{reason}。')
                     + (say(' Nothing was changed; the website kept running.', '没有任何改动，网站一直正常运行。')
                        if not went_offline else ''))
    if running and not alive:
        lines.append(lock_line)
    lines.append('')
    latest = {}
    for entry in numbered:
        latest[entry['key']] = entry
    for number, key in enumerate(STEP_KEYS, 1):
        entry = latest.get(key)
        if entry is None:
            mark, time_text = '', ''
        elif entry.get('state') == 'running' and not alive:
            mark, time_text = say('stopped', '中止'), ''
        elif entry.get('state') == 'running':
            since = parse_time(entry.get('startedAt'))
            mark, time_text = say('running', '进行中'), duration((now-since).total_seconds()) if since else ''
        else:
            mark = {'done': say('done', '完成'), 'skipped': say('not needed', '不需要'),
                    'failed': say('failed', '失败')}.get(entry.get('state'), str(entry.get('state')))
            time_text = duration(entry['seconds']) if 'seconds' in entry and entry.get('state') != 'skipped' else ''
        lines.append(f'  {number:>2}  {mark:<10} {time_text:>12}  {step_title(key)}')
    for entry in steps:
        if entry.get('rollback') and entry.get('key') in (*STEP_KEYS, *OTHER_STEPS):
            mark = {'done': say('done', '完成'), 'failed': say('failed', '失败'),
                    'running': say('running', '进行中') if alive else say('stopped', '中止')}.get(entry.get('state'), '')
            time_text = duration(entry['seconds']) if 'seconds' in entry else ''
            lines.append(f'   ↺  {mark:<10} {time_text:>12}  {step_title(entry["key"])}')
    lines.append('')
    lines.append(say(f'What happened, step by step: {directory/PROGRESS_LOG}', f'逐步记录：{directory/PROGRESS_LOG}'))
    if (directory/'build.log').exists():
        lines.append(say(f'Output of the build and its tests: {directory/"build.log"}', f'构建和测试的输出：{directory/"build.log"}'))
    return lines


def status_command(prefix):
    """The command that shows an upgrade's progress, for the line printed when it starts: the downloaded upgrade script
    it was started with, else the installed upgrader once it has --status, else this upgrader's own script."""
    script = os.environ.get('LLMOJ_UPGRADE_SCRIPT', '')
    if script.startswith('/') and not any(c.isspace() for c in script) and Path(script).is_file():
        return script
    try:
        if "'--status'" in (Path(prefix)/'deploy/upgrade.py').read_text():
            return str(Path(prefix)/'deploy/upgrade.sh')
    except OSError:
        pass
    own = Path(__file__).resolve().parent/'upgrade.sh' if __file__ and not __file__.startswith('<') else None
    return str(own) if own and own.is_file() else str(Path(prefix)/'deploy/upgrade.sh')


def parser():
    result = argparse.ArgumentParser(allow_abbrev=False, description=say(
        'Upgrade an official all/web installation, keeping its configuration, judge capacity and data. '
        'Only the supported upgrade paths are accepted.',
        '官方 all/web 保守升级：保留配置、评测容量和数据；不支持任意历史版本。'))
    result.add_argument('--prefix', type=Path, default=Path('/opt/LLMOJ'))
    result.add_argument('--ref', default='main')
    result.add_argument('--source', type=Path)
    result.add_argument('--source-sha256')
    result.add_argument('--verified-commit', help=argparse.SUPPRESS)
    result.add_argument('--source-digest', action='store_true', help=say('Print the SHA-256 of a local source tree, read-only',
                                                                          '只读输出本地完整源码树 SHA256'))
    result.add_argument('--plan', action='store_true')
    result.add_argument('--apply', action='store_true')
    result.add_argument('--drained', action='store_true')
    result.add_argument('--rollback', type=Path)
    result.add_argument('--status', action='store_true', help=say("Show the latest upgrade's progress or outcome, read-only",
                                                                   '只读显示最近一次升级的进度或结果'))
    return result


def main(argv=None):
    args = parser().parse_args(argv)
    if args.source_digest:
        if not args.source:
            fail('--source-digest requires --source')
        print(tree_digest(args.source.resolve()))
        return
    if os.geteuid() != 0:
        fail(say('Run with sudo: root is required to read the private installation metadata',
                 '请使用 sudo 运行：需要 root 权限读取私有安装信息'))
    if args.status:
        print('\n'.join(status_report(args.prefix, maintenance_running())))
        return
    if args.plan and (args.apply or args.rollback):
        fail('--plan cannot be combined with --apply or --rollback')
    progress = Progress(sys.stdout)
    upgrade = Upgrade(args.prefix, progress=progress)
    if args.rollback:
        if not args.drained:
            fail('--rollback requires --drained after pausing submissions, remote judges and AI jobs')
        backup = safe_dir(args.rollback, private=True)
        if backup.parent != args.prefix/'backups/upgrade':
            fail('Rollback path does not belong to this installation')
        private_file(backup/'manifest.json')
        manifest = json.loads((backup/'manifest.json').read_text())
        if manifest.get('version') != 1 or manifest.get('prefix') != str(args.prefix) or manifest.get('status') not in ('complete', 'maintenance', 'rollback-failed'):
            fail('Unsupported rollback manifest or state')
        validate_manifest(manifest)
        upgrade.preflight(recovery=(backup, manifest))
        upgrade.backup, upgrade.stage, upgrade.manifest = backup, backup/'staging', manifest
        if manifest['status'] != 'complete':
            saved_states = manifest.get('states')
            if not isinstance(saved_states, dict) or set(saved_states) != set(upgrade.states) or any(not isinstance(value, bool) for value in saved_states.values()):
                fail('Invalid recovery service-state manifest')
            upgrade.states = saved_states
        # Manual rollback preserves current config, key, unit customizations and
        # current service activity; only our own guard and recorded code are reverted.
        with maintenance_lock():
            upgrade.locked = True
            progress.attach(backup, resume=True)
            try:
                upgrade.rollback(manual=True)
            except BaseException as error:
                progress.finish('rollback-failed', str(error) if isinstance(error, UpgradeError) else None)
                raise
            progress.finish('rolled-back')
        progress.say('Code rollback complete; the database, including tables added since, is kept.',
                     '代码回滚完成；数据库及新增兼容审核表保留。')
        return
    info = upgrade.preflight()
    source = args.source.resolve() if args.source else None
    provenance = {'repository': REPOSITORY}
    if source:
        source_hash = tree_digest(source)
        provenance.update(kind='local', treeSha256=source_hash)
        if args.verified_commit:
            if not re.fullmatch(r'[0-9a-f]{40}', args.verified_commit):
                fail('Invalid verified commit')
            provenance.update(kind='github-bootstrap', commit=args.verified_commit)
            archive = os.environ.get('LLMOJ_UPGRADE_ARCHIVE_SHA256')
            if archive is not None:
                if not re.fullmatch(r'[0-9a-f]{64}', archive):
                    fail('Invalid release archive digest')
                provenance['archiveSha256'] = archive
        if args.source_sha256 and args.source_sha256 != source_hash:
            fail('Local source digest differs from the supplied trusted release digest')
        upgrade.compatibility(source)
        info['runtimeChanges'] = len(upgrade.runtime_changes)
        if upgrade.dependency_changes:
            info['dependencies'] = {'changedFiles': upgrade.dependency_changes, **dependency_summary(upgrade.root, source),
                                    'install': say('from the npm registry into the staged copy; the installed dependencies are kept for a rollback',
                                                   '从 npm 仓库安装到暂存副本；已安装的依赖保留以便回滚')}
        info['nativeRebuild'] = upgrade.native_rebuild
        if upgrade.rootfs_recipe_changes:
            info['rootfsRecipe'] = {'changedFiles': upgrade.rootfs_recipe_changes,
                                    'installedRootfs': say("unchanged: the recipe of this machine's architecture is the same",
                                                           '不变：本机架构的配方未改变')}
        if upgrade.judge_account():
            info['judgeAccount'] = {'exists': JUDGE_ACCOUNT, 'create': f'{JUDGE_ACCOUNT} (created by the upgrade)'}[upgrade.judge_account()]
        if upgrade.runtime_changes and upgrade.role == 'web':
            info['remoteJudges'] = 'Judge runtime changed: update remote judges separately (wiki/Remote-Judge.md)'
        info['sourceSha256'] = source_hash
        info['requiredFreeBytes'] = upgrade.check_space(source)
    else:
        provenance.update(kind='github', commit=resolve_commit(args.ref))
        info['sourceCommit'] = provenance['commit']
    if args.plan:
        info['pendingChecks'] = [*(['target source compatibility and disk budget'] if not source else []), 'isolated build', 'restored database schema audit', 'fresh maintenance-window database backup', 'health and original service states']
        print(json.dumps(info, ensure_ascii=False, indent=2))
        return
    if source and not re.fullmatch(r'[0-9a-f]{64}', args.source_sha256 or ''):
        fail('Local apply requires --source-sha256 from a trusted release; --source-digest or --plan displays the local digest')
    if args.apply:
        if not args.drained:
            fail('--apply requires --drained; pause new requests and drain all local/remote judge and AI jobs first')
    else:
        if not sys.stdin.isatty():
            fail('Non-interactive use requires --apply --drained')
        print(say('Pause new submissions and imports, and wait until judging (local and remote) and AI jobs have '
                  'finished. The upgrade stops the website briefly and keeps all configuration and data.',
                  '请先暂停新提交/导入，排空本机及远程评测、AI 作业。升级将短暂停止网站并保留全部配置与数据。'))
        if input(say('Type UPGRADE to confirm that everything has finished and start: ',
                     '确认已排空并开始升级？输入 UPGRADE：')).strip() != 'UPGRADE':
            fail('Upgrade cancelled before modification')
    # From here the upgrade goes on when the terminal goes away (a dropped SSH connection); --status follows it.
    signal.signal(signal.SIGHUP, signal.SIG_IGN)
    with maintenance_lock():
        upgrade.locked = True
        temporary = None

        def cancelled(signum, frame):
            raise Cancelled(say('Cancelled during preparation', '在准备阶段被取消'))

        def interrupted(signum, frame):
            raise UpgradeError('Upgrade interrupted; restoring original code and service state')

        old_handlers = {s: signal.signal(s, cancelled) for s in (signal.SIGINT, signal.SIGTERM)}
        try:
            progress.begin({key: provenance[key] for key in ('commit', 'treeSha256') if key in provenance},
                           args.prefix, status_command(args.prefix))
            try:
                with progress.step('check'):
                    # Refresh after lock acquisition; another maintenance may have completed.
                    upgrade.preflight()
                    if not source:
                        temporary = Path(tempfile.mkdtemp(prefix='libreoj-upgrade-', dir='/var/tmp'))
                        data = fetch(f'https://codeload.github.com/{REPOSITORY}/tar.gz/{provenance["commit"]}')
                        provenance['archiveSha256'] = hashlib.sha256(data).hexdigest()
                        source = extract_archive(data, temporary/'source')
                        provenance['treeSha256'] = tree_digest(source)
                    elif tree_digest(source) != provenance['treeSha256']:
                        fail('Local source changed after verification')
                    upgrade.assert_drained()
                    upgrade.compatibility(source)
                    upgrade.check_space(source)
                upgrade.prepare(source, provenance)
            except BaseException as error:
                message = str(error) if isinstance(error, UpgradeError) else say(
                    'an unexpected error (private details are not shown)', '意外错误（不显示私有细节）')
                progress.finish('cancelled' if isinstance(error, Cancelled) else 'failed', message)
                progress.say('Nothing was changed; the website runs as before.', '没有任何改动，网站照常运行。')
                if upgrade.backup:
                    progress.say(f'What happened: {upgrade.backup/PROGRESS_LOG}'
                                 + (f'; the output of the build and its tests: {upgrade.backup/"build.log"}'
                                    if (upgrade.backup/'build.log').exists() else ''),
                                 f'经过：{upgrade.backup/PROGRESS_LOG}'
                                 + (f'；构建和测试的输出：{upgrade.backup/"build.log"}' if (upgrade.backup/'build.log').exists() else ''))
                    if isinstance(error, UpgradeError):
                        fail(str(error)+'; private preparation evidence: '+str(upgrade.backup))
                raise
            for s in old_handlers:
                signal.signal(s, interrupted)
            try:
                upgrade.activate()
            except BaseException as error:
                message = str(error) if isinstance(error, UpgradeError) else say(
                    'an unexpected error (private details are not shown)', '意外错误（不显示私有细节）')
                if upgrade.paused:
                    for s in old_handlers:
                        signal.signal(s, signal.SIG_IGN)
                    progress.record['message'] = message
                    progress.say(f'The upgrade failed: {message}', f'升级失败：{message}')
                    try:
                        upgrade.rollback()
                    except BaseException:
                        upgrade.manifest['status'] = 'rollback-failed'
                        upgrade.save()
                        # Do not claim recovery or admit requests on a broken release.
                        for unit in ('libreoj-nginx.service', 'libreoj-judge.service', 'libreoj-backend.service'):
                            upgrade.host.run(['systemctl', 'stop', unit], check=False)
                        progress.finish('rollback-failed', message)
                        fail('Automatic rollback failed; application services remain stopped. Private recovery backup: '+str(upgrade.backup))
                    progress.finish('rolled-back', message)
                    progress.say('The previous version runs again. Database changes already made stay; the previous '
                                 'version ignores them.',
                                 '上一个版本已恢复运行。已做的数据库变更保留，上一个版本会忽略它们。')
                else:
                    progress.finish('failed', message)
                    progress.say('Nothing was changed; the website runs as before.', '没有任何改动，网站照常运行。')
                raise
            progress.finish('complete')
            offline = progress.offline_seconds
            progress.say(f'Upgrade complete in {duration(progress.record["seconds"])}'
                         + (f'; the website was offline for {duration(offline)}.' if offline is not None else '.'),
                         f'升级完成，用时 {duration(progress.record["seconds"])}'
                         + (f'；网站暂停访问 {duration(offline)}。' if offline is not None else '。'))
            progress.say('Configuration and data kept. Private backup: '+str(upgrade.backup),
                         '配置和数据保留。私有备份：'+str(upgrade.backup))
            progress.say('Automatic schema synchronization stays disabled by '+str(upgrade.guard),
                         '数据库结构自动同步保持关闭：'+str(upgrade.guard))
        finally:
            for s, handler in old_handlers.items():
                signal.signal(s, handler)
            if temporary:
                shutil.rmtree(temporary)


if __name__ == '__main__':
    try:
        main()
    except UpgradeError as error:
        print(say('Upgrade not completed: ', '升级未完成：')+str(error), file=sys.stderr)
        sys.exit(1)
    except Exception:
        print(say('Upgrade not completed (private configuration and command output are not shown).',
                  '升级未完成（未输出私有配置和命令输出）。'), file=sys.stderr)
        sys.exit(1)
