#!/usr/bin/env python3
"""deploy/verify-backup.py on synthetic backups; never on a real site's data.

The archive checks run anywhere. The full check (run with sudo, needs MariaDB's mariadbd and mariadb-install-db)
builds a small database in a temporary directory under /var/tmp, archives it the way backup.sh does, and verifies
the archive and damaged copies of it. The site's own MariaDB is never contacted.
"""
import base64
import contextlib
import hashlib
from http.server import BaseHTTPRequestHandler, HTTPServer
import importlib.util
import io
import json
import os
from pathlib import Path
import pwd
import re
import shutil
import sqlite3
import subprocess
import tarfile
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

MODULE = Path(__file__).resolve().parents[1]/'verify-backup.py'
spec = importlib.util.spec_from_file_location('verify_backup', MODULE)
v = importlib.util.module_from_spec(spec)
spec.loader.exec_module(v)

NODE = shutil.which('node') or next((str(path) for path in (Path('/opt/LLMOJ/runtime/node/bin/node'),) if os.access(path, os.X_OK)), None)
SECRETS = ('session-secret-5e1d', 'database-password-0a7b', 'minio-secret-9f22')
# A real MinIO makes the fixture's storage readable, so the files' contents are compared; without it the storage is
# only a directory layout. It runs on the test's own temporary copy.
MINIO = os.environ.get('LLMOJ_MINIO_BINARY') or next(
    (path for path in ('/opt/LLMOJ/runtime/minio',) if os.access(path, os.X_OK)), None)


def checksum(path):
    Path(str(path) + '.sha256').write_text(hashlib.sha256(Path(path).read_bytes()).hexdigest() + f'  {path}\n')


def archive(path, entries):
    """A .tar.gz of (name, content or None for a directory, extra TarInfo fields)."""
    with tarfile.open(path, 'w:gz') as tar:
        for name, content, fields in entries:
            info = tarfile.TarInfo(name)
            for key, value in fields.items():
                setattr(info, key, value)
            if content is None and info.type == tarfile.REGTYPE:
                info.type = tarfile.DIRTYPE
            data = content.encode() if isinstance(content, str) else content
            if data is not None:
                info.size = len(data)
            tar.addfile(info, io.BytesIO(data) if data is not None else None)
    checksum(path)


class ArchiveTests(unittest.TestCase):
    """What's refused before anything is unpacked outside the temporary directory."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='verify-backup-test-')
        self.addCleanup(self.tmp.cleanup)
        self.base = Path(self.tmp.name)
        (self.base/'work').mkdir()

    def verify(self, path):
        lines = []
        verifier = v.Verifier(path, '/nonexistent', self.base/'work', out=lines.append)
        # Only the archive steps: the database steps need root
        try:
            verifier.checksum()
            verifier.unpack()
        except v.Refused as refusal:
            verifier.add(v.FAIL, str(refusal))
        finally:
            verifier.cleanup()
        return verifier, '\n'.join(lines)

    def test_damaged_or_incomplete_archives(self):
        path = self.base/'libreoj-1.tar.gz'
        archive(path, [('config', None, {}), ('config/backend.yaml', 'x: 1\n', {}), ('data', None, {}), ('data/mariadb', None, {})])
        verifier, text = self.verify(path)
        self.assertEqual(verifier.failures(), 0, text)
        self.assertIn('matches its checksum', text)
        # Damaged: the checksum no longer matches
        with path.open('r+b') as stream:
            stream.seek(20)
            stream.write(b'\0\0\0\0')
        verifier, text = self.verify(path)
        self.assertIn("doesn't match its .sha256 checksum", text)
        # Without the database
        archive(path, [('config/backend.yaml', 'x: 1\n', {})])
        verifier, text = self.verify(path)
        self.assertIn('The backup has no data/mariadb', text)
        # Missing checksum file: a warning, then checked anyway
        os.unlink(str(path) + '.sha256')
        verifier, text = self.verify(path)
        self.assertIn('.sha256 is missing', text)

    def test_unsafe_entries_are_refused_and_nothing_leaves_the_directory(self):
        outside = self.base/'outside'
        for entries, message in [
            ([('../outside', 'x', {})], 'unexpected entry'),
            ([('/etc/evil', 'x', {})], 'unexpected entry'),
            ([('other/file', 'x', {})], 'unexpected entry'),
            ([('data/x', None, {'type': tarfile.SYMTYPE, 'linkname': '../../outside'})], 'link that leaves it'),
            ([('data/x', None, {'type': tarfile.SYMTYPE, 'linkname': '/etc/shadow'})], 'link that leaves it'),
            ([('data/dev', None, {'type': tarfile.CHRTYPE, 'devmajor': 1, 'devminor': 3})], 'device or special file'),
            ([('data/fifo', None, {'type': tarfile.FIFOTYPE})], 'device or special file'),
        ]:
            path = self.base/'unsafe.tar.gz'
            archive(path, entries)
            verifier, text = self.verify(path)
            self.assertIn(message, text, entries)
            self.assertEqual(verifier.failures(), 1)
            self.assertFalse(outside.exists())
        self.assertEqual(list((self.base/'work').iterdir()), [], 'the temporary directory is removed')

    def test_service_keys_are_unpacked_once_and_never_through_a_link(self):
        path = self.base/'libreoj-keys.tar.gz'
        folder = ('data/ai', None, {'uid': 7, 'gid': 8, 'mode': 0o700})
        key = ('data/ai/master.key', 'k' * 32, {'uid': 7, 'gid': 8, 'mode': 0o600})
        whole = [('config/backend.yaml', 'x: 1\n', {}), ('data', None, {}), folder, key, ('data/mariadb', None, {})]
        archive(path, whole)
        verifier, text = self.verify(path)
        self.assertEqual(verifier.failures(), 0, text)
        self.assertEqual(verifier.key_members, {('data', 'ai'): (7, 8, 0o700), ('data', 'ai', 'master.key'): (7, 8, 0o600)})
        for entries in (whole + [folder], whole + [key], [('data/ai', 'x', {})],
                        [folder, ('data/ai/master.key', None, {'type': tarfile.SYMTYPE, 'linkname': '../mariadb/x'})],
                        [folder, ('data/ai/master.key', None, {'type': tarfile.LNKTYPE, 'linkname': 'data/mariadb/x'})]):
            archive(path, entries)
            verifier, text = self.verify(path)
            self.assertIn('Invalid key directory or linked key in backup', text, entries)
            self.assertEqual(verifier.failures(), 1)

    def test_not_enough_space(self):
        path = self.base/'libreoj-2.tar.gz'
        archive(path, [('config/backend.yaml', 'x: 1\n', {}), ('data/mariadb/ibdata1', 'rows', {})])
        with patch.object(v, 'RESERVE', 10 ** 18):
            verifier, text = self.verify(path)
        self.assertIn('Not enough free space', text)

    def test_entry_scripts_differ_only_in_language(self):
        english = (MODULE.parent/'verify-backup.sh').read_text().splitlines()
        chinese = (MODULE.parent/'verify-backup.zh-CN.sh').read_text().splitlines()
        differing = [b for a, b in zip(english, chinese) if a != b and not b.startswith('#')]
        self.assertEqual(len(english), len(chinese))
        self.assertEqual(differing, ['export LLMOJ_LANG=zh-CN'])


class VerificationFixture(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.base = Path(self.tmp.name)
        self.path = self.base/'libreoj-test.tar.gz'
        self.objects = []
        self.legacy = False
        self.ai = 0
        self.datasets = 0
        self.batches = []
        self.wrong = False
        self.storage_env = 'fixture'

    def run_cli(self, *options, storage=False, helper=True, corrupt=False, root=True):
        config = 'services: {database: {database: oj}, minio: {bucket: oj-files}}\nsecurity: {sessionSecret: fixture}'
        entries = [('config/backend.yaml', config, {}), ('config/minio.env', self.storage_env, {}),
                   ('config/secrets.json', '{}', {}), ('data/mariadb', None, {}),
                   ('data/redis/data', 'fixture', {})]
        for uuid, _, _ in self.objects:
            entries.append((f'data/minio/oj-files/{uuid}/xl.meta', 'fixture', {}))
        archive(self.path, entries)
        if corrupt:
            Path(str(self.path) + '.sha256').write_text('0' * 64)
        def rows(query):
            if query == 'SELECT uuid FROM `file`':
                return [[row[0]] for row in self.objects]
            if query.startswith('SHOW COLUMNS'):
                return [] if self.legacy else [['sha256']]
            if query.startswith('SELECT COUNT(*) FROM `file`'):
                return [[str(sum(row[1] is None for row in self.objects))]]
            if query.startswith('SELECT uuid, sha256'):
                return [row for row in self.objects if row[1] is not None]
            if 'FROM ai_dataset_seed s LEFT JOIN' in query:
                return [['0']]
            if 'FROM ai_verification_receipt' in query:
                return [['0']] if 'COUNT(*)' in query else []
            if query.startswith('SELECT COUNT(*) FROM ai_dataset_seed'):
                return [['0' if 'retiredAt' in query else str(self.datasets)]]
            if query.startswith('SELECT id, jobId, ownerId, datasetRevision'):
                start = re.search(r"id > '(\d+)'", query)
                last = int(start[1]) if start else 0
                return [[str(n).zfill(36), 'job', '12', '3', '1', '1', 'FA'*60]
                        for n in range(last + 1, last + 1 + int(query.split()[-1]))]
            if query.startswith('SELECT COUNT(*) FROM ai_configuration'):
                return [[str(self.ai)]]
            if query.startswith('SELECT userId, encrypted'):
                start = re.search(r'userId > (\d+)', query)
                last = int(start[1]) if start else 0
                return [[str(n), f'encrypted-{n}'] for n in range(last + 1, last + 1 + int(query.split()[-1]))]
            self.fail(f'Unexpected query: {query}')
        def start_storage(verifier):
            class Store:
                def digest(inner, bucket, uuid):
                    return next((('different' if self.wrong else sha, size) for name, sha, size in self.objects if name == uuid))
            verifier.storage = Store()
        def node(args, input, **kwargs):
            request = json.loads(input)
            purpose = 'dataset' if 'dataset' in request else 'ai'
            values = request[purpose]
            self.batches.append(values)
            return subprocess.CompletedProcess(args, 0, json.dumps({purpose: {'key': 'ok', 'checked': len(values), 'failed': 0}}))
        output = io.StringIO()
        tables = {'file', 'ai_configuration'}
        if self.datasets:
            tables.update(['ai_dataset_seed','ai_verification_receipt'])
        with contextlib.ExitStack() as stack:
            for item in (patch.object(v.os, 'geteuid', return_value=0 if root else 1000), patch.object(v.os, 'umask'),
                         patch.object(v.signal, 'signal'), patch.object(v.Verifier, 'start_database'),
                         patch.object(v.Verifier, 'tables', lambda verifier: setattr(verifier, 'table_names', tables)),
                         patch.object(v.Verifier, 'rows', side_effect=rows), patch.object(v.subprocess, 'run', side_effect=node),
                         patch.object(v.shutil, 'which', return_value='/test/node' if helper else None)):
                stack.enter_context(item)
            if storage:
                stack.enter_context(patch.object(v.Verifier, 'start_storage', start_storage))
            with contextlib.redirect_stdout(output):
                code = v.main([str(self.path), '--json', '--prefix', str(self.base), '--work-dir', str(self.base), *options])
        return code, json.loads(output.getvalue())


class CoverageTests(VerificationFixture):
    def test_empty_dataset_needs_no_object_reader_or_key_checker(self):
        code, result = self.run_cli('--strict', helper=False)
        self.assertEqual((code, result['status']), (0, 'complete'))
        self.assertEqual(result['objects'], {'seen': 0, 'hashed': 0, 'hashless': 0, 'unchecked': 0})
        self.assertEqual(result['keys'], {name: {'total': 0, 'checked': 0, 'failed': 0} for name in ('ai', 'twoFactor')})

    def test_dataset_key_covers_every_encrypted_row_in_strict_mode(self):
        self.datasets = 102
        code, result = self.run_cli('--strict')
        self.assertEqual((code, result['status']), (0, 'complete'))
        self.assertEqual(result['keys']['dataset'], dict(total=102, checked=102, failed=0))
        self.assertEqual([len(batch) for batch in self.batches], [100, 2])
        self.assertEqual(self.batches[-1][-1], dict(id='102'.zfill(36), jobId='job', ownerId=12,
                                                  datasetRevision=3, keyVersion=1, policyVersion=1, value='FA'*60))
        self.assertNotIn('FA'*60, json.dumps(result))

    def test_unavailable_minio_and_explicit_shallow_checks_report_partial(self):
        self.objects = [('one', 'hash', 9)]
        for options, expected in (((), 0), (('--strict',), 1), (('--strict', '--no-contents'), 1)):
            code, result = self.run_cli(*options)
            self.assertEqual((code, result['status']), (expected, 'partial'))
            self.assertEqual(result['objects'], {'seen': 1, 'hashed': 0, 'hashless': 0, 'unchecked': 1})
        code, result = self.run_cli('--strict', storage=True)
        self.assertEqual((code, result['status'], result['objects']['hashed']), (0, 'complete', 1))

    def test_legacy_hashless_files_in_both_database_generations(self):
        self.objects = [('one', None, 9), ('two', 'hash', 2)]
        for legacy, hashed, hashless in ((False, 1, 1), (True, 0, 2)):
            self.legacy = legacy
            code, result = self.run_cli('--strict', storage=True)
            self.assertEqual((code, result['status']), (1, 'partial'))
            self.assertEqual(result['objects'], {'seen': 2, 'hashed': hashed, 'hashless': hashless, 'unchecked': hashless})

    def test_bad_archive_and_wrong_content_fail_in_both_modes(self):
        self.objects = [('one', 'hash', 9)]
        self.wrong = True
        for options in ((), ('--strict',)):
            code, result = self.run_cli(*options, corrupt=True)
            self.assertEqual((code, result['status'], result['objects']['seen']), (1, 'failed', None))
            code, result = self.run_cli(*options, storage=True)
            self.assertEqual((code, result['status'], result['objects']['hashed']), (1, 'failed', 1))
        code, result = self.run_cli('--strict', root=False)
        self.assertEqual((code, result['status'], result['keys']['ai']['total']), (2, 'failed', None))

    def test_shallow_key_sample_strict_batches_and_missing_key_helper(self):
        self.ai = 123
        code, result = self.run_cli()
        self.assertEqual((code, result['status']), (0, 'partial'))
        self.assertEqual(result['keys']['ai'], {'total': 123, 'checked': 20, 'failed': 0})
        self.batches.clear()
        code, result = self.run_cli('--strict')
        self.assertEqual((code, result['status']), (0, 'complete'))
        self.assertEqual(result['keys']['ai'], {'total': 123, 'checked': 123, 'failed': 0})
        self.assertEqual([v for batch in self.batches for v in batch], [f'encrypted-{i}' for i in range(1, 124)])
        code, result = self.run_cli('--strict', helper=False)
        self.assertEqual((code, result['status']), (1, 'partial'))
        self.assertEqual(result['keys']['ai'], {'total': 123, 'checked': 0, 'failed': 0})


def candidate_digest(data):
    def digest(obj):
        return hashlib.sha256(json.dumps(obj, sort_keys=True, separators=(',', ':')).encode()).hexdigest()
    item = {'filename':'1.in', 'size':len(data), 'sha256':hashlib.sha256(data).hexdigest()}
    return digest({'version':1, 'base':'a'*64, 'data':digest({'type':'Traditional', 'judgeInfo':{}, 'testData':[item]}),
                   'headers':[]})


class InventoryTests(VerificationFixture):
    def setUp(self):
        super().setUp()
        self.candidate = 'a1f10001-0000-8000-8000-000000000000'
        self.mid = '10000001-0000-4000-8000-000000000000'
        self.stored = {self.candidate: b'test-case'}
        self.sql = sqlite3.connect(':memory:')
        self.addCleanup(self.sql.close)
        self.sql.executescript("""
        CREATE TABLE user (id); INSERT INTO user VALUES(1);
        CREATE TABLE problem (id, type); INSERT INTO problem VALUES (5,'Traditional');
        CREATE TABLE file (uuid,sha256,size);
        CREATE TABLE ai_job (id, ownerId, problemId); INSERT INTO ai_job VALUES(3,1,5);
        CREATE TABLE ai_manifest_file (uuid,type,filename,size,sha256,manifestId);
        CREATE TABLE ai_testdata_manifest(id,jobId,problemId,state,installed,base,digest,judgeInfo);
        """)
        data = self.stored[self.candidate]
        self.sql.execute('INSERT INTO ai_testdata_manifest VALUES (?,3,5,?,0,?,?,?)',
                         (self.mid,'pending','a'*64,candidate_digest(data),'{}'))
        self.sql.execute('INSERT INTO ai_manifest_file VALUES (?,?,?,?,?,?)',
                         (self.candidate,'TestData','1.in',len(data),hashlib.sha256(data).hexdigest(),self.mid))

    def restore(self):
        class Store:
            def digest(inner, bucket, name, capture=None):
                data = self.stored[name]
                if capture is not None: capture.extend(data)
                return hashlib.sha256(data).hexdigest(), len(data)
        verifier = v.Verifier(self.path, self.base, self.base, strict=True, out=lambda *_: None)
        verifier.directory, verifier.bucket, verifier.storage = self.base, 'objects', Store()
        verifier.table_names = {row[0] for row in self.sql.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        self.sql.create_function("DATE_FORMAT",2,lambda value,pattern:value)
        def rows(query):
            if query.startswith('SHOW COLUMNS FROM ai_'):
                table=query.split()[3]
                return [[c[1]] for c in self.sql.execute(f'PRAGMA table_info({table})') if "'"+c[1]+"'" in query]
            if query.startswith('SHOW COLUMNS'):
                return [['sha256']]
            stmt = query.replace('BINARY ', '').replace('<=>', ' IS ').replace('JSON_VALUE(', 'json_extract(')
            return [[str(col) if col is not None else 'NULL' for col in row] for row in self.sql.execute(stmt)]
        verifier.rows = rows
        bucket = self.base/'data/minio/objects'
        if bucket.exists():
            shutil.rmtree(bucket)
        bucket.mkdir(parents=True)
        for key,data in self.stored.items():
            (bucket/key).parent.mkdir(parents=True,exist_ok=True)
            (bucket/key).write_bytes(data)
        for method in ('checksum','unpack','configuration','start_database','tables','cleanup','start_storage'):
            setattr(verifier,method,lambda: None)
        result = verifier.run()
        self.assertNotIn('test-case', str(verifier.items))
        return result

    def test_pending_and_sealed_recovery_requires_bytes_owner_and_exact_manifest(self):
        for state in ('pending','sealed','staging'):
            self.sql.execute('UPDATE ai_testdata_manifest SET state=?',(state,))
            report = self.restore()
            self.assertEqual(report.status, 'complete')
            self.assertEqual(report.objects.hashed,1)
            self.assertEqual(report.inventory['candidate']['required'],1)
            original = self.stored.pop(self.candidate)
            self.assertEqual(self.restore().status,'failed')
            self.stored[self.candidate] = b'bad bytes'
            self.assertEqual(self.restore().status,'failed')
            self.stored[self.candidate] = original
        for stmt in ('DELETE FROM user', 'UPDATE ai_job SET problemId=9', 'DELETE FROM ai_manifest_file',
                     "UPDATE ai_manifest_file SET filename='changed'", "UPDATE ai_manifest_file SET manifestId='elsewhere'"):
            self.sql.execute('SAVEPOINT original')
            self.sql.execute(stmt)
            self.assertEqual(self.restore().status, 'failed')
            self.sql.execute('ROLLBACK TO original')
        self.sql.execute("UPDATE ai_testdata_manifest SET state='discarded'")
        self.stored.clear()
        self.assertEqual(self.restore().status,'complete')

    def test_missing_whole_manifest_and_wrong_seal_fail_even_without_members(self):
        self.sql.execute("ALTER TABLE ai_job ADD COLUMN state")
        digest=candidate_digest(self.stored[self.candidate])
        seal=dict(id=self.mid,base='a'*64,digest=digest)
        def save(**fields):
            self.sql.execute("UPDATE ai_job SET state=?",(json.dumps(dict(testdataManifestId=self.mid,**fields)),))
        save(graphSealed=seal)
        self.assertEqual(self.restore().status,'complete')
        for field in ('id','base','digest'):
            save(graphSealed={**seal,field:'bad'})
            self.assertEqual(self.restore().status,'failed')
        save(graphSealed=seal)
        self.sql.execute("DELETE FROM ai_manifest_file")
        self.sql.execute("DELETE FROM ai_testdata_manifest")
        self.assertEqual(self.restore().status,'failed')
        save(testdataManifestDigest=digest)
        self.assertEqual(self.restore().status,'failed')
        save(testdataManifestDigest=digest,retiredManifest=dict(id=self.mid,digest=digest))
        self.assertEqual(self.restore().status,'complete')

    def test_retired_standalone_references_are_history_only(self):
        self.sql.executescript("""
          ALTER TABLE ai_job ADD COLUMN state;
          ALTER TABLE ai_job ADD COLUMN action;
          ALTER TABLE ai_job ADD COLUMN status;
          UPDATE ai_job SET action='solve', status='completed', state='{}';
          CREATE TABLE ai_artifact(id,jobId,ownerId,objectUuid,digest,size,revision,parentIds,sessionId,operationId,role,origin,visibility,expiresAt);
          CREATE TABLE ai_session(jobId,ownerId,continuationArtifactId,contextArtifactId,id,role,bindingHash,model);
          CREATE TABLE ai_operation(id,jobId,ownerId,inputArtifactId,outputArtifactId,sessionId);
          CREATE TABLE ai_operation_dependency(operationId,artifactId,requiredDigest,upstreamId);
          INSERT INTO ai_operation VALUES(4,3,1,5,6,NULL);
          INSERT INTO ai_operation_dependency VALUES(4,5,'gone',NULL);
          INSERT INTO ai_session VALUES(3,1,NULL,5,'past','solver','h','m');
          CREATE TABLE ai_dataset_seed(jobId,ownerId,keyVersion,ciphertext,retiredAt,id,datasetRevision);
          CREATE TABLE ai_verification_receipt(id,jobId,operationId,kind,subjectDigest,attemptId,basisDigest,summary,evidenceArtifactId);
          INSERT INTO ai_verification_receipt VALUES('r',3,4,'proof.compile','gone',1,'d','{"receipt":{"subject":{"id":5,"digest":"gone","revision":1}}}',6);
        """)
        self.assertEqual(self.restore().status,'failed')
        self.sql.execute('UPDATE ai_job SET state=?',(json.dumps(dict(graphRetired=True)),))
        self.assertEqual(self.restore().status,'complete')
        self.sql.execute("UPDATE ai_job SET status='running'")
        self.assertEqual(self.restore().status,'failed')
        self.sql.execute("UPDATE ai_job SET status='completed', action='testdata'")
        self.assertEqual(self.restore().status,'failed')

    def test_required_evidence_and_execution_output_cannot_be_omitted(self):
        self.sql.execute('CREATE TABLE ai_observation(id,jobId,evidence,bytes,observation)')
        self.sql.execute('CREATE TABLE ai_execution(taskId,jobId,state,operation,result,uploads,sampleFiles,operationKey,collectedAt)')
        digest = hashlib.sha256(b'file').hexdigest()
        artifact = dict(size=4,sha256=digest,role='input',stored=True)
        self.sql.execute('INSERT INTO ai_observation VALUES(?,3,?,?,?)',
                         (self.mid,'stored',4,json.dumps({'artifacts':[artifact]})))
        files = [dict(name='2.in',sha256=digest,size=4)]
        self.sql.execute('INSERT INTO ai_execution VALUES(?,3,?,?,?,?,?,NULL,NULL)',
                         (self.mid,'Complete','generate',json.dumps(dict(files=files)),json.dumps(files),'[]'))
        names = [f'temporary/ai-evidence/{self.mid}/input', f'temporary/ai-execution/{self.mid}/files/2.in']
        self.stored.update({name:b'file' for name in names})
        self.assertEqual(self.restore().status,'complete')
        for name in names:
            self.stored.pop(name)
            self.assertEqual(self.restore().status,'failed')
            self.stored[name]=b'file'
        self.sql.execute("UPDATE ai_execution SET state='Queued'")
        self.stored[f'temporary/ai-execution/{self.mid}/request.json'] = b'{}'
        self.assertEqual(self.restore().status,'partial')

    def test_bundle_binds_its_attempt_members_and_separate_objects(self):
        self.sql.execute('CREATE TABLE ai_execution(taskId,jobId,state,operation,result,uploads,sampleFiles,operationKey,collectedAt)')
        data = [b'ab',bytes(1048577)]
        files = [dict(name=name,size=len(raw),sha256=hashlib.sha256(raw).hexdigest()) for name,raw in zip(['1.in','1.out'],data)]
        identity = dict(version=1,jobId='3',operationKey='d'*64,taskId=self.mid,attemptId=self.candidate)
        members = [dict(**item,role=role,packed=(i==0)) for i,(item,role) in enumerate(zip(files,['input','output']))]
        packed = data[0]+json.dumps(dict(**identity,members=members),separators=(',',':')).encode()
        bundle = dict(**identity,size=len(packed))
        result = dict(files=files, bundle=bundle, telemetry=dict(attemptId=self.candidate), result=dict(execution=dict(attemptId=self.candidate)))
        self.sql.execute('INSERT INTO ai_execution VALUES(?,3,?,?,?,?,?,?,NULL)',
                         (self.mid,'Complete','generate',json.dumps(result),json.dumps([files[1],dict(name='results-v1.bundle',size=len(packed))]),'[]','d'*64))
        root = f'temporary/ai-execution/{self.mid}/files/'
        name = root+'results-v1.bundle'
        self.stored.update({name:packed,root+'1.out':data[1]})
        self.assertEqual(self.restore().status,'complete')
        for changed in (b'ba'+packed[2:],packed[:-1]+b'!',packed[:-2]):
            self.stored[name] = changed
            self.assertEqual(self.restore().status,'failed')
        self.stored[name] = packed
        self.sql.execute("UPDATE ai_execution SET operationKey='wrong'")
        self.assertEqual(self.restore().status,'failed')

    def test_storage_receipt_is_bound_to_the_actual_job_attempt_and_operation(self):
        self.sql.execute('CREATE TABLE ai_dataset_seed(jobId,ownerId,keyVersion,ciphertext,retiredAt)')
        self.sql.execute('CREATE TABLE ai_verification_receipt(id,jobId,operationId,kind,subjectDigest,attemptId,basisDigest,summary)')
        def digest(obj):
            return hashlib.sha256(json.dumps(obj,sort_keys=True,separators=(',',':')).encode()).hexdigest()
        key = 'e'*64
        h = digest(dict(operationKey=key,jobId='3'))
        op = f'{h[:8]}-{h[8:12]}-8{h[13:16]}-a{h[17:20]}-{h[20:32]}'
        counts = {leg:dict(requests=1,bytes=20) for leg in ('upload','download','copy','readback')}
        record = dict(version=1,kind='storage',operationKey=key,operation='generate',phase='worker',counts=counts)
        self.sql.execute('INSERT INTO ai_verification_receipt VALUES(?,3,?,?,?,?,?,?)',(self.mid,op,'storage',key,
            self.candidate,digest(dict(id=self.mid,attemptId=self.candidate)),json.dumps(record)))
        self.assertEqual(self.restore().status,'complete')
        self.sql.execute('UPDATE ai_verification_receipt SET attemptId=?',(self.mid,))
        self.assertEqual(self.restore().status,'failed')

    def test_protocol_snapshot_and_verification_proof_keep_their_own_artifacts_and_receipts(self):
        inventory = object.__new__(v.Inventory)
        inventory.tables = {'ai_verification_receipt'}
        inventory.check = lambda *args: None
        errors = []
        inventory.problem = lambda scope, reason, text: errors.append(reason)
        def ref(name):
            return dict(id=name, revision=1, digest=hashlib.sha256(name.encode()).hexdigest())
        def encoded(value):
            return json.dumps(value).encode().hex()
        task = dict(id='job',ownerId=1,source=ref('statement'),settings=ref('settings'),policy={'verifier':'policy'})
        request = dict(engine='graph',task=task,protocol={'version':1},verification={'goal':'data'})
        graph = dict(final={'ref':ref('final')},verified={'ref':ref('gate'),'operationId':'op'})
        proof = dict(output=graph['verified'],final=ref('final')['digest'],settings=ref('settings')['digest'],
                     policy='policy',pins=[dict(id='receipt',digest='a'*64)])
        state = dict(graphLinks=graph,verificationInputs=ref('draft'),verificationProof=proof,
                     verificationReport={'helper':dict(ref=ref('helper'))})
        roots = {'statement','settings','header','draft','helper','final','gate'}
        row = dict(id='receipt',jobId='job',operationId='op',kind='operation',subjectDigest='a'*64,basisDigest='b'*64,
                   policyHash='c'*64,runtimeHash='d'*64,profileHash='e'*64,attemptId='attempt',fresh=1,outcome='pass',
                   evidenceArtifactId=None,summary={'kind':'operation','runs':[{'ms':0.000001,'role':'角色'}]},
                   createdAt=1700000000123,expiresAt=None)
        canonical = json.dumps(row,ensure_ascii=False,sort_keys=True,separators=(',',':')).replace('1e-06','0.000001')
        proof['pins'][0]['digest'] = hashlib.sha256(canonical.encode()).hexdigest()
        record = [*list(row.values())[:10],'1','pass','NULL',encoded(row['summary']),str(row['createdAt']),'']
        receipts = [record]
        def rows(query):
            if 'HEX(parentIds)' in query:
                return [(name,'job','1','1',ref(name)['digest'],encoded(dict(refs=[ref('header')] if name=='settings' else [])))
                        for name in roots]
            if query.startswith('SHOW COLUMNS'): return [['input']]
            if 'FROM ai_operation' in query: return [('op','job','1')]
            if 'HEX(input)' in query: return [('job','1',encoded(request),encoded(state),'running','testdata')]
            if 'FROM ai_verification_receipt' in query: return receipts
            return []
        inventory.rows = rows
        inventory.graph()
        self.assertEqual(errors.pop(),'missing verification evidence')
        proof['clock'] = 'epoch'
        inventory.graph()
        self.assertEqual(errors.pop(),'missing verification evidence')
        original = inventory.rows
        def restored_in_another_zone(query):
            if 'FROM ai_verification_receipt' in query:
                self.assertIn("TIMESTAMPDIFF(MICROSECOND,'1970-01-01 00:00:00',createdAt) DIV 1000",query)
                self.assertNotIn("UNIX_TIMESTAMP(createdAt)",query)
            return original(query)
        proof['clock'] = 'datetime'
        inventory.rows = restored_in_another_zone
        inventory.graph()
        self.assertEqual(errors,[])
        for name in ('header','helper','draft'):
            roots.remove(name)
            inventory.graph()
            self.assertEqual(errors.pop(),'invalid artifact revision')
            roots.add(name)
        for position, value in [(1,'another job'),(9,'changed'),(-3,encoded({'kind':'operation'})),(-2,'1'),(-1,'1')]:
            receipts[0] = record.copy()
            receipts[0][position] = value
            inventory.graph()
            self.assertEqual(errors.pop(),'missing verification evidence')
        receipts[0] = [*record[:-1],'4102444800000']
        inventory.graph()
        self.assertEqual(errors,[])
        receipts.clear()
        inventory.graph()
        self.assertEqual(errors,['missing verification evidence'])

    def test_private_artifact_requires_matching_job_content_and_file(self):
        key = 'aa000001-0000-8000-8000-000000000000'
        self.stored[key] = b'head'
        sha = hashlib.sha256(self.stored[key]).hexdigest()
        self.sql.executescript("""
        CREATE TABLE ai_artifact(id,jobId,ownerId,objectUuid,digest,size,revision,parentIds,sessionId,operationId,role,origin,visibility,expiresAt);
        CREATE TABLE ai_session(jobId,ownerId,continuationArtifactId,contextArtifactId,id,role,bindingHash,model);
        CREATE TABLE ai_operation(id,jobId,ownerId,inputArtifactId,outputArtifactId,sessionId);
        CREATE TABLE ai_operation_dependency(operationId,artifactId,requiredDigest,upstreamId);
        INSERT INTO ai_operation VALUES(4,3,1,5,NULL,NULL);
        """)
        self.sql.execute("INSERT INTO file VALUES(?,?,4)",(key,sha))
        self.sql.execute("INSERT INTO ai_artifact VALUES(5,3,1,?,?,4,1,'{\"refs\":[]}',NULL,NULL,NULL,NULL,NULL,NULL)",(key,sha))
        self.sql.execute("INSERT INTO ai_operation_dependency VALUES(4,5,?,NULL)",(sha,))
        self.assertEqual(self.restore().status,'complete')
        self.sql.execute("ALTER TABLE ai_operation ADD COLUMN budget")
        self.sql.execute("ALTER TABLE ai_operation_dependency ADD COLUMN purpose")
        self.sql.execute("ALTER TABLE ai_operation_dependency ADD COLUMN ordinal")
        self.sql.execute("UPDATE ai_operation SET budget=?",(json.dumps(dict(inputs=1)),))
        self.sql.execute("UPDATE ai_operation_dependency SET purpose='input', ordinal=0")
        self.assertEqual(self.restore().status,'complete')
        self.sql.execute("UPDATE ai_operation SET budget=?",(json.dumps(dict(inputs=2)),))
        self.assertEqual(self.restore().status,'failed')
        self.sql.execute("UPDATE ai_operation SET budget=?",(json.dumps(dict(inputs=1)),))
        self.sql.execute('UPDATE ai_artifact SET ownerId=37')
        self.assertEqual(self.restore().status,'failed')
        self.sql.execute('UPDATE ai_artifact SET ownerId=1')
        self.stored.pop(key)
        self.assertEqual(self.restore().status,'failed')
        self.sql.execute('DELETE FROM file')
        self.assertEqual(self.restore().status,'failed')

    def test_unknown_schema_and_incomplete_inventory_do_not_pass(self):
        deploy = self.base/'deploy'
        deploy.mkdir()
        inventory = deploy/'backup-inventory.json'
        inventory.write_bytes((MODULE.parent/'backup-inventory.json').read_bytes())
        (deploy/'release-manifest.json').write_text(json.dumps({
            'backupInventorySha256':hashlib.sha256(inventory.read_bytes()).hexdigest()}))
        self.assertGreater(self.restore().inventory['database']['failed'],0)
        inventory.write_text('{"version":1,"tables":{}}')
        self.assertEqual(self.restore().status,'failed')

    def test_service_key_owner_and_mode_are_checked_before_a_complete_verdict(self):
        for owner, mode, failures in ((7,0o600,0),(9,0o600,1),(7,0o644,1)):
            verifier = v.Verifier(self.path, self.base, self.base, strict=True, out=lambda *_: None)
            verifier.directory, verifier.table_names = self.base, set()
            verifier.key_members = {('data','ai'):(7,8,0o700),('data','ai','master.key'):(owner,8,mode)}
            verifier.keys()
            self.assertEqual(verifier.failures(),failures)

    def test_unsafe_keys_and_missing_ownership_tables(self):
        key = self.base/'data/ai'
        key.mkdir(parents=True)
        self.sql.execute('CREATE TABLE ai_verification_receipt(id,jobId,operationId,kind,subjectDigest,attemptId,basisDigest,summary)')
        self.assertEqual(self.restore().status,'failed')
        self.sql.execute('CREATE TABLE ai_dataset_seed(jobId,ownerId,keyVersion,ciphertext,retiredAt,id,datasetRevision,policyVersion)')
        self.sql.execute("INSERT INTO ai_dataset_seed VALUES(3,1,1,'encrypted',NULL,?,1,1)",(self.mid,))
        self.assertEqual(self.restore().status,'failed')
        (key/'dataset-v1.key').write_bytes(os.urandom(32))
        self.assertEqual(self.restore().status,'failed')
        self.sql.execute("UPDATE ai_dataset_seed SET ciphertext=NULL, retiredAt=1")
        self.assertEqual(self.restore().status,'complete')


class StorageHTTPTests(VerificationFixture):
    initializing = (503, b'<?xml version="1.0"?><Error><Code>XMinioServerNotInitialized</Code></Error>')
    missing = (404, b'<Error><Code>NoSuchKey</Code></Error>')
    good = (200, b'example')

    def setUp(self):
        super().setUp()
        self.objects = [('one', hashlib.sha256(self.good[1]).hexdigest(), len(self.good[1]))]
        self.storage_env = f'MINIO_ROOT_USER=llmojtest\nMINIO_ROOT_PASSWORD={SECRETS[2]}\n'
        (self.base/'runtime').mkdir()
        (self.base/'runtime/minio').touch(mode=0o700)
        self.requests = []
        self.replies = {'/minio/health/ready': [(200, b'')], '/oj-files': [(200, b'')], '/oj-files/one': [self.good]}
        fixture = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                signed = self.headers.get('Authorization', '').startswith('AWS4-HMAC-SHA256 ')
                fixture.requests.append((self.command, self.path, signed))
                replies = fixture.replies.get(self.path, [fixture.missing])
                status, body, *code = replies.pop(0) if len(replies) > 1 else replies[0]
                self.send_response(status)
                if code:
                    self.send_header('X-Minio-Error-Code', code[0])
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_PUT(self):
                self.rfile.read(int(self.headers['Content-Length']))
                self.do_GET()

        server = HTTPServer(('127.0.0.1', 0), Handler)
        worker = threading.Thread(target=server.serve_forever, args=(0.01,), daemon=True)
        worker.start()
        self.addCleanup(server.server_close)
        self.addCleanup(worker.join)
        self.addCleanup(server.shutdown)
        stack = contextlib.ExitStack()
        self.addCleanup(stack.close)
        stack.enter_context(patch.object(v, 'free_port', return_value=server.server_port))
        stack.enter_context(patch.object(v.os, 'chown'))
        process = stack.enter_context(patch.object(v.subprocess, 'Popen')).return_value
        process.poll.return_value = None
        # Advance only the verifier's retry clock, leaving HTTP and the test runner on real time.
        self.elapsed = 0
        clock = stack.enter_context(patch.object(v, 'time'))
        clock.monotonic.side_effect = lambda: self.elapsed
        clock.sleep.side_effect = self.advance

    def advance(self, seconds):
        self.assertGreater(seconds, 0)
        self.elapsed += seconds
        self.assertLessEqual(self.elapsed, 120)

    def test_ready_precedes_signed_bucket_and_object_reads(self):
        self.replies['/oj-files'] = [self.initializing] * 3 + [(200, b'')]
        self.replies['/oj-files/one'] = [self.initializing, (503, b'', 'XMinioServerNotInitialized'), self.good]
        code, result = self.run_cli('--strict')
        self.assertEqual((code, result['status'], result['objects']['hashed']), (0, 'complete', 1))
        self.assertEqual(self.requests, [('GET', '/minio/health/ready', False)] +
                         [('GET', '/oj-files', True)] * 4 + [('GET', '/oj-files/one', True)] * 3)

    def test_fixture_waits_for_the_bucket_before_creating_it(self):
        self.replies['/oj-files'] = [self.initializing, (404, b'<Error><Code>NoSuchBucket</Code></Error>'), (200, b'')]
        FullCheckTests.store(self.base, {'one': self.good[1]})
        self.assertEqual(self.requests, [('GET', '/minio/health/ready', False), ('GET', '/oj-files', True),
                                         ('GET', '/oj-files', True), ('PUT', '/oj-files', True),
                                         ('PUT', '/oj-files/one', True)])

    def test_startup_and_read_timeouts_are_partial(self):
        for path, limit, options in [('/oj-files', 120, ()), ('/oj-files/one', v.STORAGE_READ_RETRY_SECONDS, ()),
                                     ('/oj-files/one', v.STORAGE_READ_RETRY_SECONDS, ('--strict',))]:
            with self.subTest(path=path, options=options):
                self.elapsed = 0
                self.requests.clear()
                self.replies['/oj-files'] = [(200, b'')]
                self.replies[path] = [self.initializing]
                code, result = self.run_cli(*options)
                self.assertEqual((code, result['status'], result['objects']['unchecked']), (int(bool(options)), 'partial', 1))
                self.assertTrue(any(c['level'] == v.WARN and "contents weren't read" in c['message'] for c in result['checks']))
                self.assertFalse(any(c['level'] == v.FAIL for c in result['checks']))
                self.assertFalse(any('match their recorded hashes' in c['message'] for c in result['checks']))
                self.assertEqual(self.elapsed, limit)
                self.assertEqual(self.requests[-1], ('GET', path, True))

    def test_missing_object_other_errors_and_wrong_hash_still_fail(self):
        for reply in [self.missing, (503, b'<Error><Code>SlowDown</Code></Error>'), (503, b'invalid error'),
                      (403, self.initializing[1]), (200, b'changed')]:
            with self.subTest(status=reply[0]):
                self.replies['/oj-files/one'] = [self.initializing, reply]
                code, result = self.run_cli()
                self.assertEqual((code, result['status']), (1, 'failed'))
                self.assertTrue(any(c['level'] == v.FAIL for c in result['checks']))
                self.assertEqual(result['objects']['hashed'], int(reply[0] == 200))

    def test_read_timeout_preserves_prior_failures_and_coverage(self):
        self.objects.extend([('two', 'unused', 1), ('three', 'unused', 1)])
        self.replies['/oj-files/three'] = [self.initializing]
        code, result = self.run_cli()
        self.assertEqual((code, result['status'], result['objects']['hashed']), (1, 'failed', 1))
        self.assertTrue(any(c['level'] == v.FAIL and 'two' in c['message'] for c in result['checks']))
        self.assertTrue(any(c['level'] == v.WARN for c in result['checks']))


def encrypt_ai(key, text):
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    iv = os.urandom(12)
    sealed = AESGCM(key).encrypt(iv, text.encode(), None)
    return '.'.join(base64.b64encode(part).decode() for part in (iv, sealed[-16:], sealed[:-16]))


def encrypt_two_factor(key, user_id, secret):
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    iv = os.urandom(12)
    sealed = AESGCM(key).encrypt(iv, secret, f'user_two_factor:{user_id}'.encode())
    return 'v1.' + '.'.join(base64.urlsafe_b64encode(part).decode().rstrip('=') for part in (iv, sealed[-16:], sealed[:-16]))


def can_run_database():
    try:
        import cryptography  # noqa: F401  (only to build the fixture's encrypted values)
    except ImportError:
        return False
    return (os.geteuid() == 0 and shutil.which('mariadb-install-db') and os.access('/usr/sbin/mariadbd', os.X_OK)
            and shutil.which('mariadb') and NODE)


@unittest.skipUnless(can_run_database(), 'Run with sudo where MariaDB, Node.js and python3-cryptography are installed')
class FullCheckTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # Under /var/tmp, where AppArmor lets MariaDB use files of its own user
        cls.base = Path(tempfile.mkdtemp(prefix='llmoj-verify-test-', dir='/var/tmp'))
        cls.addClassCleanup(shutil.rmtree, cls.base, ignore_errors=True)
        os.chmod(cls.base, 0o711)
        cls.prefix = cls.base/'prefix'
        (cls.prefix/'runtime/node/bin').mkdir(parents=True)
        for directory in (cls.prefix, cls.prefix/'runtime'):
            directory.chmod(0o711)
        (cls.prefix/'runtime/node/bin/node').symlink_to(NODE)
        cls.site = cls.base/'site'
        site = cls.site
        for name in ('config', 'data/ai', 'data/redis', 'data/minio/oj-files', 'deploy'):
            (site/name).mkdir(parents=True)
        os.chmod(site/'data', 0o711)
        cls.ai_key, cls.two_factor_key = os.urandom(32), os.urandom(32)
        (site/'data/ai/master.key').write_bytes(cls.ai_key)
        (site/'data/ai/two-factor.key').write_bytes(cls.two_factor_key)
        (site/'data/redis/appendonly.aof').write_text('*1\r\n')
        (site/'config/backend.yaml').write_text(f'''services:
  database:
    type: mariadb
    database: oj_site
    password: {SECRETS[1]}
  minio:
    bucket: oj-files
    secretKey: {SECRETS[2]}
security:
  sessionSecret: {SECRETS[0]}
''')
        (site/'config/secrets.json').write_text('private\n')
        (site/'config/install-complete.json').write_text(json.dumps({'role': 'all', 'root': '/opt/LLMOJ', 'sourceCommit': 'abc123def4567'}))
        (site/'data/ai').chmod(0o700)
        for key in (site/'data/ai').glob('*.key'):
            key.chmod(0o600)
        cls.pending = 'a1f10001-0000-8000-8000-000000000000'
        cls.files = [f'0000000{i}-0000-4000-8000-000000000000' for i in range(3)]
        cls.contents = {uuid: os.urandom(1000 * (i + 1)) + b'end' for i, uuid in enumerate(cls.files)}
        cls.contents[cls.pending] = os.urandom(120)
        if MINIO:
            (site/'config/minio.env').write_text(f'MINIO_ROOT_USER=llmojtest\nMINIO_ROOT_PASSWORD={SECRETS[2]}\n')
            # The service account can execute the copy even when the runner's cache is private.
            shutil.copyfile(MINIO, cls.prefix/'runtime/minio')
            (cls.prefix/'runtime/minio').chmod(0o755)
            cls.store(site/'data/minio', {**cls.contents, 'ffffffff-0000-4000-8000-000000000000': b'unfinished upload'})
        else:
            (site/'config/minio.env').write_text('private\n')
            for uuid in cls.files + [cls.pending,'ffffffff-0000-4000-8000-000000000000']:
                (site/'data/minio/oj-files'/uuid).mkdir()
                (site/'data/minio/oj-files'/uuid/'xl.meta').write_bytes(b'XL2 ')
        datadir = site/'data/mariadb'
        run = cls.base/'build-run'
        mysql = pwd.getpwnam('mysql')
        as_mysql = {'user': mysql.pw_uid, 'group': mysql.pw_gid, 'extra_groups': []}
        for directory in (datadir, run):
            directory.mkdir()
            os.chown(directory, mysql.pw_uid, mysql.pw_gid)
        subprocess.run(['mariadb-install-db', '--no-defaults', f'--datadir={datadir}', '--skip-test-db',
                        '--auth-root-authentication-method=normal'], check=True, capture_output=True, **as_mysql)
        server = subprocess.Popen(['/usr/sbin/mariadbd', '--no-defaults', f'--datadir={datadir}',
                                   f'--socket={run}/s', f'--pid-file={run}/p', f'--log-error={run}/e', '--skip-networking',
                                   '--innodb-buffer-pool-size=32M'], **as_mysql)
        sql = lambda query: subprocess.run(['mariadb', '--protocol=socket', f'--socket={run}/s', '--user=root', '-e', query],
                                           check=True, capture_output=True, text=True)
        for _ in range(120):
            if Path(f'{run}/s').exists() and subprocess.run(['mariadb', '--protocol=socket', f'--socket={run}/s', '--user=root',
                                                             '-e', 'SELECT 1'], capture_output=True).returncode == 0:
                break
            time.sleep(0.5)
        ai = [encrypt_ai(cls.ai_key, json.dumps({'apiKey': 'sk-model-key'})) for _ in range(2)]
        totp = encrypt_two_factor(cls.two_factor_key, 1, b'totp-secret-bytes')
        files = ', '.join(f"('{uuid}', {len(cls.contents[uuid])}, '{hashlib.sha256(cls.contents[uuid]).hexdigest()}')"
                          for uuid in cls.files)
        sql(f'''CREATE DATABASE oj_site; USE oj_site;
CREATE TABLE `user` (id INT PRIMARY KEY); INSERT INTO `user` VALUES (1), (2);
CREATE TABLE problem (id INT PRIMARY KEY, type VARCHAR(20)); INSERT INTO problem VALUES (1,'Traditional');
CREATE TABLE ai_job (id INT PRIMARY KEY, ownerId INT, problemId INT); INSERT INTO ai_job VALUES (1,1,1);
CREATE TABLE ai_testdata_manifest (id CHAR(36),jobId INT,problemId INT,state VARCHAR(12),installed INT,base CHAR(64),digest CHAR(64),judgeInfo LONGTEXT);
SET @mid=UUID();
INSERT INTO ai_testdata_manifest VALUES (@mid,1,1,'pending',0,REPEAT('a',64),'{candidate_digest(cls.contents[cls.pending])}','{{}}');
CREATE TABLE ai_manifest_file(uuid CHAR(36),type VARCHAR(16),filename VARCHAR(256),size INT,sha256 CHAR(64),manifestId CHAR(36));
INSERT INTO ai_manifest_file VALUES ('{cls.pending}','TestData','1.in',120,'{hashlib.sha256(cls.contents[cls.pending]).hexdigest()}',@mid);
CREATE TRIGGER check_copy AFTER UPDATE ON problem FOR EACH ROW SET @updated = NEW.id;
CREATE TABLE submission (id INT PRIMARY KEY, problemId INT); INSERT INTO submission VALUES (1, 1), (2, 1), (3, 1);
CREATE TABLE `file` (uuid CHAR(36) PRIMARY KEY, size INT, sha256 CHAR(64)); INSERT INTO `file` VALUES {files};
CREATE TABLE ai_configuration (userId INT PRIMARY KEY, encrypted LONGTEXT);
INSERT INTO ai_configuration VALUES (1, '{ai[0]}'), (2, '{ai[1]}');
CREATE TABLE user_two_factor (userId INT PRIMARY KEY, totpSecret VARCHAR(255));
INSERT INTO user_two_factor VALUES (1, '{totp}'), (2, NULL);''')
        server.terminate()
        server.wait(timeout=120)
        shutil.rmtree(run)

    @classmethod
    def store(cls, directory, objects):
        """Puts the objects into a real MinIO's storage in `directory`, as the site's MinIO would have."""
        port = v.free_port()
        server = subprocess.Popen([MINIO, 'server', '--quiet', '--address', f'127.0.0.1:{port}', '--console-address',
                                   f'127.0.0.1:{v.free_port()}', str(directory)],
                                  env={'PATH': '/usr/bin:/bin', 'HOME': str(directory), 'MINIO_BROWSER': 'off',
                                       'MINIO_ROOT_USER': 'llmojtest', 'MINIO_ROOT_PASSWORD': SECRETS[2]},
                                  stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        storage = v.Storage(port, 'llmojtest', SECRETS[2])
        try:
            import http.client
            if not storage.wait_ready('oj-files', server, 60):
                raise AssertionError('The fixture MinIO did not finish initializing')
            for path, body in [('/oj-files', b''), *((f'/oj-files/{uuid}', content) for uuid, content in objects.items())]:
                connection = http.client.HTTPConnection(storage.host, timeout=30)
                try:
                    connection.request('PUT', path, body=body, headers=storage.signed_headers(path, 'PUT', body))
                    response = connection.getresponse()
                    # The bucket's directory may exist already
                    assert response.status == 200 or (path == '/oj-files' and response.status == 409), \
                        (path, response.status, response.read()[:200])
                    response.read()
                finally:
                    connection.close()
        finally:
            server.terminate()
            server.wait(timeout=60)

    def backup(self, name, change=None):
        """An archive of the site as backup.sh writes it, after `change(copy)` on a copy."""
        copy = self.base/('copy-' + name)
        if copy.exists():
            shutil.rmtree(copy)
        shutil.copytree(self.site, copy, symlinks=True)
        if change:
            change(copy)
        path = self.base/f'libreoj-{name}.tar.gz'
        subprocess.run(['tar', '--numeric-owner', '-czf', path, '-C', copy, 'config', 'data', 'deploy'], check=True)
        shutil.rmtree(copy)
        checksum(path)
        return path

    def verify(self, path, language='en', strict=False):
        work = self.base/'work'
        work.mkdir(exist_ok=True)
        lines = []
        with patch.dict(os.environ, {'LLMOJ_LANG': language}):
            result = v.Verifier(path, self.prefix, work, out=lines.append, strict=strict).run()
            self.recovered_objects = result.objects.hashed
            code = result.exit_code(strict=strict)
        self.assertEqual(list(work.iterdir()), [], 'the temporary copy is removed')
        text = '\n'.join(lines)
        for secret in (*SECRETS, 'sk-model-key', 'totp-secret-bytes'):
            self.assertNotIn(secret, text)
        return code, text

    def test_complete_backup(self):
        code, text = self.verify(self.backup('complete'))
        self.assertEqual(code, 0, text)
        for expected in ('matches its checksum', 'The configuration is complete', 'Redis data is included',
                         'A temporary MariaDB started', '9 tables: 2 users, 1 problems, 3 submissions, 3 files',
                         'Every table passes CHECK TABLE', 'All 4 files the database lists are in storage',
                         *(['The contents of all 4 files match their recorded hashes'] if MINIO else []),
                         '1 stored objects belong to no file', 'data/ai/master.key decrypts the saved AI settings (2 checked)',
                         'data/ai/two-factor.key decrypts the authenticator secrets (1 checked)', 'The backup can be restored' if MINIO else 'Backup verification is partial'):
            self.assertIn(expected, text)
        code, text = self.verify(self.backup('chinese'), 'zh-CN')
        self.assertEqual(code, 0, text)
        self.assertIn('此备份可以恢复' if MINIO else '备份仅通过部分验证', text)

    def test_strict_restore_missing_pending_candidate(self):
        def damage(copy):
            shutil.rmtree(copy/'data/minio/oj-files'/self.pending)
        code, text = self.verify(self.backup('missing-pending', damage), strict=True)
        self.assertEqual(code, 1)
        self.assertIn('candidate object missing from storage', text)
        self.assertNotIn(self.pending, text)
        if MINIO:
            archive = self.backup('strict-complete')
            started = time.monotonic()
            code, text = self.verify(archive, strict=True)
            self.assertEqual(code, 0, text)
            print(json.dumps(dict(restoreAndVerifyMs=round(1000*(time.monotonic()-started)),
                                  missingObjectRefused=True,lostRequiredObjects=len(self.contents)-self.recovered_objects)))
            self.assertEqual(len(self.contents),self.recovered_objects)

    def test_missing_file_and_wrong_keys(self):
        def damage(copy):
            shutil.rmtree(copy/'data/minio/oj-files'/self.files[1])
            (copy/'data/ai/master.key').write_bytes(os.urandom(32))
            (copy/'data/ai/two-factor.key').unlink()
        code, text = self.verify(self.backup('damaged', damage))
        self.assertEqual(code, 1)
        self.assertIn(f'1 of 4 files are missing from storage, e.g. {self.files[1]}', text)
        self.assertIn("data/ai/master.key doesn't decrypt 2 of 2 saved AI settings", text)
        self.assertIn('data/ai/two-factor.key is missing', text)
        self.assertIn("can't be restored as it is: 3 problems", text)

    def test_damaged_database(self):
        def damage(copy):
            # The database's system tablespace overwritten
            with (copy/'data/mariadb/ibdata1').open('r+b') as stream:
                stream.seek(0)
                stream.write(os.urandom(64 * 1024))
        code, text = self.verify(self.backup('broken', damage))
        self.assertEqual(code, 1)
        self.assertRegex(text, r"MariaDB can't start on the backup's database|Damaged tables|query on the copy")


    @unittest.skipUnless(MINIO, 'needs MinIO (LLMOJ_MINIO_BINARY) to store real objects')
    def test_a_file_whose_content_differs_from_its_recorded_hash(self):
        def damage(copy):
            # Rewritten through MinIO: the stored file no longer has the content the database recorded
            self.store(copy/'data/minio', {self.files[2]: b'replaced content'})
        code, text = self.verify(self.backup('replaced', damage))
        self.assertEqual(code, 1, text)
        self.assertIn(f'1 files differ from their recorded content hash or size, e.g. {self.files[2]}', text)

    @unittest.skipUnless(shutil.which('gpg'), 'needs gpg')
    def test_encrypted_backup_is_verified_with_the_private_key_only(self):
        plain = self.backup('to-encrypt')
        home = self.base/'gnupg'
        home.mkdir(mode=0o700, exist_ok=True)
        gpg = ['gpg', '--homedir', str(home), '--batch', '--quiet']
        subprocess.run([*gpg, '--passphrase', '', '--quick-gen-key', 'LLMOJ verify test <verify@example.invalid>',
                        'future-default', 'default', 'never'], check=True, capture_output=True)
        encrypted = Path(str(plain) + '.gpg')
        subprocess.run([*gpg, '--trust-model', 'always', '--recipient', 'verify@example.invalid', '--output', str(encrypted),
                        '--encrypt', str(plain)], check=True)
        checksum(encrypted)
        with patch.dict(os.environ, {'GNUPGHOME': str(home)}):
            code, text = self.verify(encrypted)
        self.assertEqual(code, 0, text)
        self.assertIn('The encrypted backup was decrypted with the private key', text)
        self.assertIn('The backup can be restored' if MINIO else 'Backup verification is partial', text)
        with patch.dict(os.environ, {'GNUPGHOME': str(self.base/'no-keys')}):
            (self.base/'no-keys').mkdir(mode=0o700, exist_ok=True)
            code, text = self.verify(encrypted)
        self.assertEqual(code, 1)
        self.assertIn("can't be decrypted: import the private key", text)


if __name__ == '__main__':
    unittest.main(verbosity=2)
