#!/usr/bin/env python3
"""Check that a backup made by deploy/backup.sh can be restored, without touching the running site.

The archive is checked against its .sha256 file, decrypted if backup.sh encrypted it (with the private key in the
GnuPG keyring), and unpacked into a private temporary directory. A separate MariaDB is started on that copy of the
database (no network, its own socket) to check every table, then the stored files are compared with the database,
and a temporary MinIO on the copy of the storage reads every file whose content hash is recorded to compare it.
The key files are tried on the encrypted values they protect. Finally the temporary servers are stopped and the copy
deleted. Nothing secret is printed.
"""
import argparse
from contextlib import closing, contextmanager
import datetime
from dataclasses import asdict, dataclass, field
import hashlib
import hmac
import http.client
import json
import os
import socket
import urllib.parse
from pathlib import Path
import pwd
import re
import runpy
import shutil
import signal
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
from typing import Literal
from xml.etree import ElementTree

OK, INFO, WARN, FAIL = 'ok', 'info', 'warn', 'fail'
GIB = 1024 ** 3
# Free space kept while unpacking
RESERVE = GIB
TOP_LEVEL = {'config', 'data', 'deploy'}
Inventory = runpy.run_path(str(Path(__file__).with_name('backup_inventory.py')))['Inventory']
CORE_TABLES = ('user', 'problem', 'submission', 'file')
STORAGE_READ_TIMEOUT = 300
STORAGE_READ_RETRY_SECONDS = 30


def say(english, chinese):
    """A message in the entry script's language: verify-backup.zh-CN.sh sets LLMOJ_LANG=zh-CN."""
    return chinese if os.environ.get('LLMOJ_LANG') == 'zh-CN' else english


def size_text(value):
    for unit, factor in (('GiB', GIB), ('MiB', 1024 ** 2), ('KiB', 1024)):
        if value >= factor:
            return f'{value / factor:.1f} {unit}'
    return f'{value} B'


class Refused(Exception):
    """The backup failed a check that the following checks depend on."""


class CannotRun(Exception):
    """The host cannot perform the verification."""


class StorageInitializing(Exception):
    """MinIO has explicitly reported that its object layer is not ready."""


@dataclass
class ObjectCoverage:
    seen: int | None = None
    hashed: int = 0
    hashless: int | None = None

    def report(self):
        return {**asdict(self), 'unchecked': None if self.seen is None else self.seen - self.hashed}


@dataclass
class KeyCoverage:
    total: int | None = None
    checked: int = 0
    failed: int = 0


@dataclass
class VerificationResult:
    status: Literal['complete', 'partial', 'failed'] = 'failed'
    objects: ObjectCoverage = field(default_factory=ObjectCoverage)
    keys: dict[str, KeyCoverage] = field(default_factory=lambda: {'ai': KeyCoverage(), 'twoFactor': KeyCoverage()})
    inventory: dict = field(default_factory=dict)
    cannot_run: bool = False

    def exit_code(self, strict):
        if self.cannot_run:
            return 2
        return int(self.status == 'failed' or (strict and self.status == 'partial'))

    def report(self, checks):
        return {'status': self.status, 'inventory': self.inventory, 'objects': self.objects.report(), 'keys': {k: asdict(v) for k, v in self.keys.items()},
                'checks': [{'level': level, 'message': message} for level, message in checks]}


def free_port():
    with socket.socket() as probe:
        probe.bind(('127.0.0.1', 0))
        return probe.getsockname()[1]


class Storage:
    """Reads objects from a MinIO server with S3 signature version 4 (path style, region us-east-1)."""

    def __init__(self, port, access_key, secret_key):
        self.host = f'127.0.0.1:{port}'
        self.access_key = access_key
        self.secret_key = secret_key

    def signed_headers(self, path, method='GET', body=b''):
        now = datetime.datetime.now(datetime.timezone.utc)
        stamp, day = now.strftime('%Y%m%dT%H%M%SZ'), now.strftime('%Y%m%d')
        empty = hashlib.sha256(body).hexdigest()
        names = 'host;x-amz-content-sha256;x-amz-date'
        canonical = f'{method}\n{path}\n\nhost:{self.host}\nx-amz-content-sha256:{empty}\nx-amz-date:{stamp}\n\n{names}\n{empty}'
        scope = f'{day}/us-east-1/s3/aws4_request'
        to_sign = f'AWS4-HMAC-SHA256\n{stamp}\n{scope}\n{hashlib.sha256(canonical.encode()).hexdigest()}'
        key = ('AWS4' + self.secret_key).encode()
        for part in (day, 'us-east-1', 's3', 'aws4_request'):
            key = hmac.new(key, part.encode(), hashlib.sha256).digest()
        signature = hmac.new(key, to_sign.encode(), hashlib.sha256).hexdigest()
        return {'Host': self.host, 'x-amz-content-sha256': empty, 'x-amz-date': stamp,
                'Authorization': f'AWS4-HMAC-SHA256 Credential={self.access_key}/{scope}, SignedHeaders={names}, Signature={signature}'}

    @staticmethod
    def initializing(response):
        if response.status != 503:
            return False
        code = response.getheader('X-Minio-Error-Code')
        if not code:
            try:
                code = ElementTree.fromstring(response.read(16384)).findtext('{*}Code')
            except (ElementTree.ParseError, ValueError, LookupError):
                return False
        return code == 'XMinioServerNotInitialized'

    @contextmanager
    def get(self, path, timeout, *, signed=True):
        with closing(http.client.HTTPConnection(self.host, timeout=timeout)) as connection:
            connection.request('GET', path, headers=self.signed_headers(path) if signed else {})
            with connection.getresponse() as response:
                if self.initializing(response):
                    raise StorageInitializing
                # A successful retry can still have a large object to stream.
                if response.status == 200 and connection.sock is not None:
                    connection.sock.settimeout(STORAGE_READ_TIMEOUT)
                yield response

    def wait_ready(self, bucket, server, timeout):
        # The health route can answer before the object layer. A signed bucket
        # GET also has an S3 error body, unlike HEAD. A missing bucket is a
        # valid response here, especially before the fixture creates it.
        deadline = time.monotonic() + timeout
        healthy = False
        while server.poll() is None and (remaining := deadline - time.monotonic()) > 0:
            try:
                if healthy:
                    with self.get(f'/{bucket}', min(5, remaining)):
                        return time.monotonic() <= deadline
                with self.get('/minio/health/ready', min(5, remaining), signed=False) as response:
                    healthy = response.status == 200
                    if healthy:
                        continue
            except (StorageInitializing, OSError, http.client.HTTPException):
                pass
            time.sleep(max(0, min(0.5, deadline - time.monotonic())))
        return False

    def digest(self, bucket, key, capture=None):
        """Return the hash and size, None for a read failure, or raise StorageInitializing on retry expiry."""
        path = f'/{bucket}/{urllib.parse.quote(key, safe="/")}'
        deadline = None
        while True:
            remaining = STORAGE_READ_TIMEOUT if deadline is None else deadline - time.monotonic()
            if remaining <= 0:
                raise StorageInitializing
            try:
                with self.get(path, remaining) as response:
                    if response.status != 200:
                        return None
                    digest, size = hashlib.sha256(), 0
                    for block in iter(lambda: response.read(1024 * 1024), b''):
                        digest.update(block)
                        size += len(block)
                        if capture is not None:
                            if size > 48 * 1024 * 1024:
                                return None
                            capture.extend(block)
                    return digest.hexdigest(), size
            except StorageInitializing:
                if deadline is None:
                    deadline = time.monotonic() + STORAGE_READ_RETRY_SECONDS
                time.sleep(max(0, min(0.5, deadline - time.monotonic())))
            except (OSError, http.client.HTTPException):
                return None


class Verifier:
    def __init__(self, backup, prefix, work_dir, keep=False, mysql_user='mysql', out=print, contents=True,
                 storage_user='nobody', strict=False):
        self.backup = Path(backup)
        self.prefix = Path(prefix)
        self.work_dir = Path(work_dir)
        self.keep = keep
        self.mysql_user = mysql_user
        self.storage_user = storage_user
        self.check_contents = contents
        self.strict = strict
        self.result = VerificationResult()
        self.key_members = {}
        self.key_directory = None
        self.out = out
        self.items = []
        self.directory = None
        self.server = None
        self.minio = None

    def add(self, level, message):
        self.items.append((level, message))
        labels = {OK: say('OK', '正常'), INFO: say('INFO', '信息'), WARN: say('WARN', '警告'), FAIL: say('FAIL', '失败')}
        self.out(f'  {labels[level]:<4}  {message}')

    def failures(self):
        return sum(level == FAIL for level, _ in self.items)

    # 1. The archive

    def checksum(self):
        if not self.backup.is_file():
            raise CannotRun(say(f'{self.backup} isn\'t a file', f'{self.backup} 不是文件'))
        summed = Path(str(self.backup) + '.sha256')
        digest = hashlib.sha256()
        with self.backup.open('rb') as stream:
            for block in iter(lambda: stream.read(1024 * 1024), b''):
                digest.update(block)
        if not summed.is_file():
            self.add(WARN, say(f'{summed.name} is missing: the archive can\'t be checked for damage',
                               f'缺少 {summed.name}：无法检查归档是否损坏'))
            return
        expected = summed.read_text().split()[:1]
        if expected != [digest.hexdigest()]:
            raise Refused(say('The archive doesn\'t match its .sha256 checksum: it\'s damaged or incomplete',
                              '归档与其 .sha256 校验值不符：已损坏或不完整'))
        self.add(OK, say(f'The archive matches its checksum ({size_text(self.backup.stat().st_size)})',
                         f'归档与校验值一致（{size_text(self.backup.stat().st_size)}）'))

    def member_filter(self, member, destination):
        """Unpack only what backup.sh writes, never outside the temporary directory, and never device files."""
        parts = Path(member.name).parts
        if not parts or parts[0] not in TOP_LEVEL or member.name.startswith('/') or '..' in parts:
            raise Refused(say(f'The archive contains an unexpected entry: {member.name[:80]}',
                              f'归档包含意外条目：{member.name[:80]}'))
        if not (member.isreg() or member.isdir() or member.issym() or member.islnk()):
            raise Refused(say(f'The archive contains a device or special file: {member.name[:80]}',
                              f'归档包含设备或特殊文件：{member.name[:80]}'))
        if parts[:2] == ('data', 'ai') and (len(parts) == 2 or member.name.endswith('.key')):
            # Current Python versions filter a directory again after its contents: the same entry, not a second one
            repeated = parts in self.key_members and member is not self.key_directory
            if repeated or (len(parts) == 2 and not member.isdir()) or (len(parts) > 2 and not member.isreg()):
                raise Refused(say('Invalid key directory or linked key in backup', '备份中的密钥目录无效或密钥为链接'))
            if len(parts) == 2:
                self.key_directory = member
            self.key_members[parts] = (member.uid, member.gid, member.mode)
        if parts == ('data','minio'):
            self.storage_owner = (member.uid, member.gid)
        if parts[:2] == ('data','minio') and (member.issym() or member.islnk()):
            raise Refused(say('Linked storage entry in backup', '备份中的存储条目为链接'))
        try:
            # Also refuses links to absolute paths or outside the directory; owners aren't restored.
            member = tarfile.data_filter(member, destination)
        except tarfile.FilterError:
            raise Refused(say(f'The archive contains a link that leaves it: {member.name[:80]}',
                              f'归档包含指向外部的链接：{member.name[:80]}'))
        if member.isreg():
            info = os.statvfs(destination)
            if info.f_bavail * info.f_frsize < member.size + RESERVE:
                raise Refused(say(f'Not enough free space in {self.work_dir} to unpack the backup (use --work-dir)',
                                  f'{self.work_dir} 空间不足，无法解开备份（可用 --work-dir 指定其他目录）'))
            self.unpacked += member.size
        self.files += member.isreg()
        return member

    def decrypt(self):
        """An encrypted backup (.gpg) is decrypted into the private directory, with the keyring's private key."""
        gpg = shutil.which('gpg')
        if not gpg:
            raise CannotRun(say('The backup is encrypted, and gpg isn\'t installed here', '备份已加密，但本机未安装 gpg'))
        decrypted = self.directory/'.archive.tar.gz'
        result = subprocess.run([gpg, '--batch', '--quiet', '--yes', '--decrypt', '--output', str(decrypted), str(self.backup)],
                                stdin=subprocess.DEVNULL, capture_output=True, timeout=3600)
        if result.returncode or not decrypted.is_file():
            decrypted.unlink(missing_ok=True)
            raise Refused(say('The encrypted backup can\'t be decrypted: import the private key it was encrypted for '
                              '(gpg --import) on this machine first', '无法解密已加密的备份：请先在本机导入其加密所用的私钥（gpg --import）'))
        self.add(OK, say('The encrypted backup was decrypted with the private key', '已用私钥解密加密的备份'))
        return decrypted

    def unpack(self):
        self.directory = Path(tempfile.mkdtemp(prefix='llmoj-verify-', dir=self.work_dir))
        # The temporary MariaDB (as its own user) must be able to reach its copy of the database inside.
        os.chmod(self.directory, 0o711)
        self.unpacked, self.files = 0, 0
        archive_file = self.decrypt() if self.backup.name.endswith('.gpg') else self.backup
        try:
            with tarfile.open(archive_file, 'r:gz') as archive:
                archive.extractall(self.directory, numeric_owner=True, filter=self.member_filter)
        except (tarfile.TarError, EOFError, OSError, ValueError) as error:
            raise Refused(say(f'The archive can\'t be unpacked ({type(error).__name__})', f'无法解开归档（{type(error).__name__}）'))
        finally:
            if archive_file != self.backup:
                archive_file.unlink(missing_ok=True)
        for required in ('config/backend.yaml', 'data/mariadb'):
            if not (self.directory/required).exists():
                raise Refused(say(f'The backup has no {required}', f'备份中没有 {required}'))
        os.chmod(self.directory/'data', 0o711)
        self.add(OK, say(f'Unpacked {self.files} files ({size_text(self.unpacked)}) into a temporary directory',
                         f'已将 {self.files} 个文件（{size_text(self.unpacked)}）解到临时目录'))

    def configuration(self):
        import yaml
        try:
            config = yaml.safe_load((self.directory/'config/backend.yaml').read_text()) or {}
        except (OSError, yaml.YAMLError):
            raise Refused(say('config/backend.yaml in the backup can\'t be read', '备份中的 config/backend.yaml 无法读取'))
        self.database_name = str(((config.get('services') or {}).get('database') or {}).get('database') or '')
        self.bucket = str(((config.get('services') or {}).get('minio') or {}).get('bucket') or '')
        if not re.fullmatch(r'[A-Za-z0-9_]+', self.database_name) or not re.fullmatch(r'[a-z0-9][a-z0-9.-]{1,62}', self.bucket):
            raise Refused(say('config/backend.yaml in the backup names no database or bucket',
                              '备份中的 config/backend.yaml 没有数据库名或存储桶名'))
        missing = [name for name in ('config/minio.env', 'config/secrets.json') if not (self.directory/name).is_file()]
        if not ((config.get('security') or {}).get('sessionSecret')) or missing:
            self.add(WARN, say('The backup\'s configuration is incomplete: ' + ', '.join(missing or ['security.sessionSecret']),
                               '备份中的配置不完整：' + '、'.join(missing or ['security.sessionSecret'])))
        else:
            self.add(OK, say('The configuration is complete', '配置完整'))
        try:
            state = json.loads((self.directory/'config/install-complete.json').read_text())
            commit = str(state.get('sourceCommit') or '')[:12]
            self.add(INFO, say(f'Made on a {state.get("role")} installation at {state.get("root")}, installed from {commit or "?"}',
                               f'来自 {state.get("root")} 的 {state.get("role")} 安装，安装版本 {commit or "?"}'))
        except (OSError, ValueError):
            pass
        redis = self.directory/'data/redis'
        if redis.is_dir() and any(redis.iterdir()):
            self.add(OK, say('Redis data is included: sessions and queued work as of the backup',
                             '包含 Redis 数据：备份时的会话和排队的工作'))
        else:
            self.add(WARN, say('No Redis data: everyone has to sign in again after a restore', '没有 Redis 数据：恢复后所有人需要重新登录'))

    # 2. The database, in a temporary MariaDB

    def start_database(self):
        mariadbd = shutil.which('mariadbd') or '/usr/sbin/mariadbd'
        if not os.access(mariadbd, os.X_OK):
            raise CannotRun(say('MariaDB (mariadbd) isn\'t installed on this machine', '本机未安装 MariaDB（mariadbd）'))
        account = pwd.getpwnam(self.mysql_user)
        datadir = self.directory/'data/mariadb'
        run = self.directory/'mariadb-run'
        run.mkdir(mode=0o700)
        # The copy may come from another machine, where the database user has another ID.
        for path in [run, datadir, *datadir.rglob('*')]:
            if not path.is_symlink():
                os.chown(path, account.pw_uid, account.pw_gid)
        self.socket = run/'mysql.sock'
        arguments = [mariadbd, '--no-defaults', f'--datadir={datadir}', f'--socket={self.socket}', f'--pid-file={run}/mysql.pid',
                     f'--log-error={run}/error.log', '--skip-networking', '--skip-grant-tables', '--innodb-buffer-pool-size=64M',
                     '--max-connections=10']
        # Started as the database user: AppArmor doesn't let MariaDB use root's override of file permissions.
        account_options = {'user': account.pw_uid, 'group': account.pw_gid, 'extra_groups': []} if os.geteuid() == 0 else {}
        self.server = subprocess.Popen(arguments, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                       start_new_session=True, **account_options)
        deadline = time.monotonic() + 180
        while time.monotonic() < deadline:
            if self.server.poll() is not None:
                break
            if self.socket.exists() and self.sql('SELECT 1', database=None, check=False).returncode == 0:
                self.add(OK, say('A temporary MariaDB started on the copy of the database', '已在数据库副本上启动临时 MariaDB'))
                return
            time.sleep(0.5)
        log = run/'error.log'
        tail = log.read_text(errors='replace').splitlines()[-5:] if log.exists() else []
        raise Refused(say('MariaDB can\'t start on the backup\'s database', '无法在备份的数据库上启动 MariaDB')
                      + ''.join('\n        ' + line[:200] for line in tail))

    def sql(self, query, database='', check=True):
        args = ['mariadb', '--protocol=socket', f'--socket={self.socket}', '--user=root', '--batch', '--skip-column-names',
                '-e', query]
        if database is not None:
            args.append(database or self.database_name)
        result = subprocess.run(args, capture_output=True, text=True, timeout=1800)
        if check and result.returncode:
            raise Refused(say('A query on the copy of the database failed', '在数据库副本上查询失败'))
        return result

    def rows(self, query):
        return [line.split('\t') for line in self.sql(query).stdout.splitlines()]

    def tables(self):
        databases = self.sql('SHOW DATABASES', database=None).stdout.split()
        if self.database_name not in databases:
            raise Refused(say(f'The backup has no database {self.database_name}', f'备份中没有数据库 {self.database_name}'))
        self.table_names = {row[0] for row in self.rows('SHOW TABLES')}
        if any(not re.fullmatch('[a-zA-Z0-9_]+', name) for name in self.table_names):
            raise Refused(say('Unexpected table name', '数据表名称异常'))
        missing = [name for name in CORE_TABLES if name not in self.table_names]
        if missing:
            raise Refused(say(f'The database lacks the tables {", ".join(missing)}', f'数据库缺少数据表 {"、".join(missing)}'))
        orphan = self.rows("SELECT COUNT(*) FROM information_schema.TRIGGERS t WHERE TRIGGER_SCHEMA=DATABASE() "
                           "AND NOT EXISTS (SELECT 1 FROM mysql.global_priv p WHERE BINARY CONCAT(p.User,'@',p.Host)=BINARY t.DEFINER)")
        if orphan != [['0']]:
            raise Refused(say('Missing database trigger DEFINER in the backup', '备份缺少数据库触发器的定义者账号'))
        counts = self.rows('SELECT (SELECT COUNT(*) FROM `user`), (SELECT COUNT(*) FROM problem), '
                           '(SELECT COUNT(*) FROM submission), (SELECT COUNT(*) FROM `file`)')[0]
        users, problems, submissions, files = map(int, counts)
        self.add(OK, say(f'{len(self.table_names)} tables: {users} users, {problems} problems, {submissions} submissions, {files} files',
                         f'{len(self.table_names)} 张数据表：{users} 个用户、{problems} 道题目、{submissions} 个提交、{files} 个文件'))
        damaged = set()
        names = sorted(self.table_names)
        for start in range(0, len(names), 50):
            listed = ', '.join(f'`{name}`' for name in names[start:start + 50])
            for row in self.rows(f'CHECK TABLE {listed}'):
                # Table, Op, Msg_type, Msg_text
                if len(row) >= 4 and (row[2].lower() == 'error' or (row[2].lower() == 'status' and row[3] != 'OK')):
                    damaged.add(row[0].split('.', 1)[-1])
        if damaged:
            self.add(FAIL, say(f'Damaged tables: {", ".join(sorted(damaged))}', f'已损坏的数据表：{"、".join(sorted(damaged))}'))
        else:
            self.add(OK, say('Every table passes CHECK TABLE', '所有数据表均通过 CHECK TABLE'))

    # 3. Stored files

    def objects(self):
        bucket = self.directory/'data/minio'/self.bucket
        uuids = [row[0] for row in self.rows('SELECT uuid FROM `file`')]
        if any(not re.fullmatch('[A-Za-z0-9_-]{1,36}', name) for name in uuids) or len(uuids) != len(set(uuids)):
            raise Refused(say('Invalid or duplicate file identifier', '文件标识无效或重复'))
        self.inventory = Inventory(self, set(uuids), say)
        self.extras = self.inventory.collect()
        keys = uuids + list(self.extras)
        self.result.objects.seen = len(keys)
        self.missing_files = set()
        if not bucket.is_dir():
            if keys:
                self.add(FAIL, say(f'The backup has no stored files, but the database lists {len(keys)}',
                                   f'备份中没有存储的文件，但数据库列出了 {len(keys)} 个'))
            return
        for key in keys:
            path = bucket/key
            if path.is_symlink() or not (path.is_file() or (path/'xl.meta').is_file()):
                self.missing_files.add(key)
                self.inventory.coverage[self.inventory.owners.get(key,'registered')]['failed'] += 1
        if self.missing_files:
            self.object_errors(self.missing_files, 'missing from storage', '存储中缺失')
        else:
            self.add(OK, say(f'All {len(keys)} files the database lists are in storage', f'数据库列出的 {len(keys)} 个文件都在存储中'))
        present = {entry.name for entry in os.scandir(bucket)
                   if (entry.is_dir(follow_symlinks=False) and os.path.isfile(os.path.join(entry.path, 'xl.meta')))
                   or entry.is_file(follow_symlinks=False)}
        unused = len(present - set(keys))
        if unused:
            self.add(INFO, say(f'{unused} stored objects belong to no file or live candidate',
                               f'{unused} 个存储对象未关联已登记文件或有效候选'))

    def object_errors(self, names, reason, chinese):
        public = sorted(name for name in names if name not in self.inventory.owners)
        if public:
            count = len(public)
            listed = ', '.join(public)
            if reason == 'missing from storage':
                message = f'{count} of {self.result.objects.seen} files are missing from storage'
            elif reason.startswith('differs'):
                message = f'{count} files differ from their recorded content hash or size'
            else:
                message = f'{count} files {reason}'
            self.add(FAIL, say(f'{message}, e.g. {listed}', f'{count} 个文件{chinese}，例如 {listed}'))
        for name in sorted(set(names).intersection(self.inventory.owners)):
            owner = self.inventory.owners[name]
            ref = hashlib.sha256(name.encode()).hexdigest()
            self.add(FAIL, say(f'{owner} object {reason} (key SHA-256 {ref})', f'{owner} 对象{chinese}（键 SHA-256 {ref}）'))

    # 4. The stored files' contents, read from a temporary MinIO on the copy

    def start_storage(self):
        minio = self.prefix/'runtime/minio'
        if not os.access(minio, os.X_OK):
            return say(f'MinIO isn\'t installed at {minio}', f'{minio} 没有安装 MinIO')
        environment = {}
        try:
            for line in (self.directory/'config/minio.env').read_text().splitlines():
                key, separator, value = line.partition('=')
                if separator and key.strip().startswith('MINIO_'):
                    environment[key.strip()] = value.strip()
        except OSError:
            pass
        if not environment.get('MINIO_ROOT_USER') or not environment.get('MINIO_ROOT_PASSWORD'):
            return say('config/minio.env has no storage credentials', 'config/minio.env 中没有存储凭据')
        data = self.directory/'data/minio'
        account = pwd.getpwnam(self.storage_user)
        if os.geteuid() == 0:
            for path in [data, *data.rglob('*')]:
                if not path.is_symlink():
                    os.chown(path, account.pw_uid, account.pw_gid)
        port, console = free_port(), free_port()
        account_options = {'user': account.pw_uid, 'group': account.pw_gid, 'extra_groups': []} if os.geteuid() == 0 else {}
        self.minio = subprocess.Popen(
            [str(minio), 'server', '--quiet', '--address', f'127.0.0.1:{port}', '--console-address', f'127.0.0.1:{console}', str(data)],
            env={'PATH': '/usr/bin:/bin', 'HOME': str(data), 'MINIO_BROWSER': 'off', **environment},
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True, **account_options)
        storage = Storage(port, environment['MINIO_ROOT_USER'], environment['MINIO_ROOT_PASSWORD'])
        if storage.wait_ready(self.bucket, self.minio, 120):
            self.storage = storage
            return None
        return say('MinIO can\'t start on the copy of the storage', '无法在存储副本上启动 MinIO')

    def contents(self):
        coverage = self.result.objects
        if coverage.seen == 0:
            coverage.hashless = 0
            return
        has_hashes = bool(self.rows("SHOW COLUMNS FROM `file` LIKE 'sha256'"))
        registered = coverage.seen - len(self.extras)
        coverage.hashless = int(self.rows('SELECT COUNT(*) FROM `file` WHERE sha256 IS NULL')[0][0]) if has_hashes else registered
        coverage.hashless += sum(sha is None for sha, _ in self.extras.values())
        if coverage.hashless:
            self.add(INFO, say(f'{coverage.hashless} files have no recorded content hash yet; their contents were not compared',
                               f'{coverage.hashless} 个文件尚未记录内容哈希，未比较其内容'))
        if not self.check_contents:
            self.add(INFO, say('The files\' contents weren\'t read (--no-contents)', '未读取文件内容（--no-contents）'))
            return
        if not (self.directory/'data/minio'/self.bucket).is_dir():
            return
        # A file already reported missing isn't reported again
        rows = self.rows('SELECT uuid, sha256, size FROM `file` WHERE sha256 IS NOT NULL') if has_hashes else []
        rows.extend((key, sha, size) for key, (sha, size) in self.extras.items() if sha is not None)
        rows = [row for row in rows if row[0] not in self.missing_files]
        if not rows:
            return
        try:
            problem = self.start_storage()
        except (OSError, KeyError):
            problem = say('MinIO could not be launched', '无法启动 MinIO')
        if problem:
            self.add(WARN, problem + say(': the files\' contents weren\'t read', '：未读取文件内容'))
            return
        total = sum(int(size) for _, _, size in rows)
        self.out(say(f'        Reading {len(rows)} files ({size_text(total)})…', f'        正在读取 {len(rows)} 个文件（{size_text(total)}）…'))
        unreadable, different = [], []
        for uuid, recorded, size in rows:
            try:
                if uuid in self.inventory.inspect:
                    capture = bytearray()
                    result = self.storage.digest(self.bucket, uuid, capture)
                    if result is not None:
                        self.inventory.inspect[uuid](capture)
                    del capture
                else:
                    result = self.storage.digest(self.bucket, uuid)
            except StorageInitializing:
                self.add(WARN, say("MinIO did not finish initializing: the remaining files' contents weren't read",
                                   'MinIO 未完成初始化，未读取剩余文件的内容'))
                break
            if result is None:
                unreadable.append(uuid)
            else:
                coverage.hashed += 1
                if not self.inventory.matches(uuid, result, recorded, size):
                    different.append(uuid)
        for name in unreadable + different:
            self.inventory.coverage[self.inventory.owners.get(name, 'registered')]['failed'] += 1
        self.object_errors(unreadable, "can't be read from the copy of the storage", '无法从存储副本读取')
        self.object_errors(different, 'differs from the recorded content hash or size', '与记录的内容哈希或大小不符')
        if not unreadable and not different and coverage.hashed == len(rows):
            self.add(OK, say(f'The contents of all {len(rows)} files match their recorded hashes ({size_text(total)} read)',
                             f'全部 {len(rows)} 个文件的内容与记录的哈希一致（读取了 {size_text(total)}）'))

    def stop_storage(self):
        if not self.minio or self.minio.poll() is not None:
            return
        self.minio.send_signal(signal.SIGTERM)
        try:
            self.minio.wait(timeout=60)
        except subprocess.TimeoutExpired:
            self.minio.kill()
            self.minio.wait()

    # 5. Keys

    def node(self):
        node = self.prefix/'runtime/node/bin/node'
        return str(node) if os.access(node, os.X_OK) else shutil.which('node')

    def keys(self):
        if self.strict and self.key_members:
            root = self.key_members.get(('data', 'ai'))
            if not root or root[2] != 0o700 or root[:2] != getattr(self, 'storage_owner', root[:2]) or any(
                    len(parts) != 3 or info[:2] != root[:2] or info[2] != 0o600
                    for parts, info in self.key_members.items() if len(parts) > 2):
                self.add(FAIL, say('Private service keys must share their directory owner and use modes 0700/0600',
                                   '私有密钥必须与目录属主一致，目录及密钥权限应为 0700/0600'))
        node = self.node()
        helper = Path(__file__).resolve().parent/'backup-keys.mjs'
        key_files = {'aiKey': str(self.directory/'data/ai/master.key'),
                     'datasetKey': str(self.directory/'data/ai/dataset-v1.key'),
                     'twoFactorKey': str(self.directory/'data/ai/two-factor.key')}
        for name, table, column, label, file in (
            ('dataset', 'ai_dataset_seed', 'ciphertext', say('private datasets', '私有数据集'), 'dataset-v1.key'),
            ('ai', 'ai_configuration', 'encrypted', say('saved AI settings', '保存的 AI 设置'), 'master.key'),
            ('twoFactor', 'user_two_factor', 'totpSecret', say('authenticator secrets', '验证器密钥'), 'two-factor.key')
        ):
            if name == 'dataset':
                if table not in self.table_names:
                    continue
                self.result.keys[name] = KeyCoverage()
                invalid = self.rows('SELECT COUNT(*) FROM ai_dataset_seed WHERE (ciphertext IS NULL) <> (retiredAt IS NOT NULL)')
                if int(invalid[0][0]):
                    self.add(FAIL, say('Inconsistent private dataset records', '私有数据集记录不一致'))
            coverage = self.result.keys[name]
            selection = f'FROM {table} WHERE {column} IS NOT NULL'
            coverage.total = int(self.rows(f'SELECT COUNT(*) {selection}')[0][0]) if table in self.table_names else 0
            if not coverage.total:
                self.add(INFO, say(f'No {label} to decrypt', f'没有需要解密的{label}'))
                continue
            if not node or not helper.is_file():
                self.add(WARN, say(f'The Node.js key checker is unavailable: {label} were not checked',
                                   f'无法使用 Node.js 密钥检查工具：未检查{label}'))
                continue
            # The private snapshot is static. Strict verification visits every row in bounded batches.
            limit = coverage.total if self.strict else min(20, coverage.total)
            after = None
            key_status = 'ok'
            while coverage.checked < limit:
                size = min(100, limit - coverage.checked)
                if name == 'dataset':
                    where = '' if after is None else f" AND id > '{after}'"
                    rows = self.rows('SELECT id, jobId, ownerId, datasetRevision, policyVersion, keyVersion, '
                                     f'HEX(ciphertext) {selection}{where} ORDER BY id LIMIT {size}')
                else:
                    where = '' if after is None else f' AND userId > {after}'
                    rows = self.rows(f'SELECT userId, {column} {selection}{where} ORDER BY userId LIMIT {size}')
                if len(rows) != size:
                    raise Refused(say('The key-check row count changed', '密钥检查的记录数发生变化'))
                if name == 'dataset':
                    after = rows[-1][0]
                    if not re.fullmatch(r'[a-fA-F0-9-]{36}', after):
                        raise Refused(say('Invalid dataset identifier', '数据集标识符无效'))
                    values = [dict(id=r[0], jobId=r[1], ownerId=int(r[2]), datasetRevision=int(r[3]),
                                   policyVersion=int(r[4]), keyVersion=int(r[5]), value=r[6]) for r in rows]
                else:
                    after = int(rows[-1][0])
                    values = [row[1] for row in rows] if name == 'ai' else [
                        {'userId': int(row[0]), 'value': row[1]} for row in rows]
                result = subprocess.run([node, str(helper)], input=json.dumps({**key_files, name: values}),
                                        capture_output=True, text=True, timeout=120)
                try:
                    outcome = json.loads(result.stdout)[name]
                    if (result.returncode or outcome['checked'] != size or outcome['key'] not in ('ok', 'invalid', 'missing')
                            or not isinstance(outcome['failed'], int) or not 0 <= outcome['failed'] <= size):
                        raise ValueError
                except (TypeError, KeyError, ValueError):
                    raise Refused(say('The keys could not be checked', '无法检查密钥'))
                coverage.checked += size
                coverage.failed += outcome['failed']
                key_status = outcome['key']
                if key_status != 'ok':
                    break
            if key_status != 'ok':
                self.add(FAIL, say(f'data/ai/{file} is {key_status}: the {label} in this backup cannot be decrypted',
                                   f'data/ai/{file} {"缺失" if key_status == "missing" else "无效"}：此备份中的{label}无法解密'))
            elif coverage.failed:
                self.add(FAIL, say(f"data/ai/{file} doesn't decrypt {coverage.failed} of {coverage.checked} {label}: "
                                   'it belongs to another database', f'data/ai/{file} 无法解密 {coverage.checked} 项{label}中的 '
                                   f'{coverage.failed} 项：它属于另一个数据库'))
            else:
                self.add(OK, say(f'data/ai/{file} decrypts the {label} ({coverage.checked} checked)',
                                 f'data/ai/{file} 能解密{label}（检查了 {coverage.checked} 项）'))

    def stop_database(self):
        if not self.server or self.server.poll() is not None:
            return
        self.server.send_signal(signal.SIGTERM)
        try:
            self.server.wait(timeout=120)
        except subprocess.TimeoutExpired:
            self.server.kill()
            self.server.wait()

    def cleanup(self):
        self.stop_storage()
        self.stop_database()
        if self.directory and self.directory.exists():
            if self.keep:
                self.out(say(f'\nThe unpacked copy is kept in {self.directory}; delete it when done (it holds secrets).',
                             f'\n解开的副本保留在 {self.directory}；用完请删除（其中含有密钥）。'))
            else:
                shutil.rmtree(self.directory)

    def run(self) -> VerificationResult:
        self.out(say(f'Checking {self.backup}', f'检查 {self.backup}'))
        try:
            for step in (self.checksum, self.unpack, self.configuration, self.start_database, self.tables, self.objects,
                         self.contents, self.keys):
                step()
        except Refused as refusal:
            self.add(FAIL, str(refusal))
        except (TypeError, ValueError, IndexError, AttributeError, KeyError) as error:
            self.add(FAIL, say(f'The backup contains invalid metadata ({type(error).__name__})',
                               f'备份包含无效的元数据（{type(error).__name__}）'))
        except (CannotRun, OSError, ImportError, subprocess.TimeoutExpired) as error:
            self.result.cannot_run = True
            self.add(FAIL, str(error) if isinstance(error, CannotRun) else
                     say(f'The verifier could not run a required step ({type(error).__name__})',
                         f'无法运行必需的验证步骤（{type(error).__name__}）'))
        finally:
            try:
                self.cleanup()
            except (OSError, subprocess.TimeoutExpired) as error:
                self.result.cannot_run = True
                self.add(FAIL, say(f'The temporary verification environment could not be removed ({type(error).__name__})',
                                   f'无法清理临时验证环境（{type(error).__name__}）'))
        result = self.result
        objects = result.objects.report()
        failures = self.failures()
        if failures:
            result.status = 'failed'
            self.out(say(f"The backup can't be restored as it is: {failures} problems", f'此备份无法直接恢复：{failures} 个问题'))
        elif (any(level == WARN for level, _ in self.items) or objects['unchecked'] != 0
              or any(key.checked != key.total for key in result.keys.values())):
            result.status = 'partial'
            self.out(say('Backup verification is partial', '备份仅通过部分验证'))
        else:
            result.status = 'complete'
            self.out(say('The backup can be restored: database, files and keys are complete', '此备份可以恢复：数据库、文件和密钥完整'))
        counts = ' '.join(f'{k}={v if v is not None else "?"}' for k, v in objects.items())
        keys = ', '.join(f'{name}={k.checked}/{k.total if k.total is not None else "?"} ({k.failed} failed)'
                         for name, k in result.keys.items())
        self.out(f'{result.status} | {counts} | {keys}')
        return result


def main(argv=None):
    parser = argparse.ArgumentParser(description=say('Check that a backup made by deploy/backup.sh can be restored',
                                                     '检查 deploy/backup.sh 生成的备份能否恢复'))
    parser.add_argument('backup', help=say('the .tar.gz (or encrypted .tar.gz.gpg) file', '.tar.gz（或加密的 .tar.gz.gpg）文件'))
    here = Path(__file__).resolve().parents[1]
    parser.add_argument('--prefix', default=os.environ.get('HYHOJ_ROOT') or (str(here) if (here/'runtime').is_dir() else '/opt/LLMOJ'),
                        help=say('the installation whose MariaDB and Node.js are used', '使用其 MariaDB 和 Node.js 的安装目录'))
    # AppArmor lets the system MariaDB use its own files and those under /var/tmp and /tmp only.
    parser.add_argument('--work-dir', default='/var/tmp', help=say('where the temporary copy goes (default /var/tmp)',
                                                                  '临时副本的位置（默认 /var/tmp）'))
    parser.add_argument('--keep', action='store_true', help=say('keep the unpacked copy for inspection', '保留解开的副本以便检查'))
    parser.add_argument('--no-contents', action='store_true', help=say('don\'t read the stored files to compare their contents',
                                                                       '不读取存储的文件来比较其内容'))
    parser.add_argument('--strict', action='store_true', help=say('require complete object and key coverage',
                                                                   '要求完整的对象和密钥验证覆盖率'))
    parser.add_argument('--json', action='store_true', help=say('print the verification result as JSON', '以 JSON 输出验证结果'))
    args = parser.parse_args(argv)
    verifier = Verifier(args.backup, args.prefix, args.work_dir, keep=args.keep, contents=not args.no_contents,
                        strict=args.strict, out=(lambda _: None) if args.json else print)
    if os.geteuid() != 0:
        message = say('Run as root: the backup is private, and the temporary database runs as the mysql user.',
                      '请以 root 运行：备份是私有的，临时数据库以 mysql 用户运行。')
        if args.json:
            print(json.dumps(verifier.result.report([(FAIL, message)])))
        else:
            print(message, file=sys.stderr)
        return 2
    os.umask(0o077)

    def interrupted(signum, frame):
        raise KeyboardInterrupt
    signal.signal(signal.SIGTERM, interrupted)
    try:
        result = verifier.run()
        if args.json:
            print(json.dumps(result.report(verifier.items), ensure_ascii=False))
        return result.exit_code(args.strict)
    except KeyboardInterrupt:
        verifier.cleanup()
        return 130


if __name__ == '__main__':
    sys.exit(main())
