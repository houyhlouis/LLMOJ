"""Trusted inventory for a restored, offline database. Never execute code from the archive."""
import base64
from decimal import Decimal
import hashlib
import json
from pathlib import Path
import re
import subprocess
import time

INVENTORY = json.loads(Path(__file__).with_name('backup-inventory.json').read_text())
ROOTS = {entry['name']: entry for entry in INVENTORY['roots']}
UUID = re.compile('[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}', re.I)
HASH = re.compile('[0-9a-f]{64}')


def decoded(value):
    return None if value == 'NULL' else json.loads(bytes.fromhex(value))


def canonical_json(value):
    """Match aiContractDigest, including UTF-16 key order and JSON.stringify numbers."""
    if isinstance(value, dict):
        keys = sorted(value, key=lambda k: k.encode('utf-16be'))
        return '{' + ','.join(canonical_json(k) + ':' + canonical_json(value[k]) for k in keys) + '}'
    if isinstance(value, list):
        return '[' + ','.join(map(canonical_json, value)) + ']'
    if isinstance(value, float) or (isinstance(value, int) and abs(value) > 2**53):
        n = float(value)
        if not n:
            return '0'
        if 1e-6 <= abs(n) < 1e21:
            return format(Decimal(repr(n)), 'f').removesuffix('.0')
        return json.dumps(n, allow_nan=False).replace('e-0', 'e-')
    return json.dumps(value, ensure_ascii=False, separators=(',', ':'))


class Inventory:
    def __init__(self, verifier, registered, say):
        self.db = verifier
        self.rows = verifier.rows
        self.tables = verifier.table_names
        self.files = registered
        self.inspect = {}
        self.extra = {}
        self.owners = {}
        self.imports = {}
        self.say = say
        self.coverage = verifier.result.inventory
        for name, item in ROOTS.items():
            self.coverage[name] = {'policy': item['policy'], 'required': 0, 'failed': 0}
        self.coverage['registered']['required'] = len(registered)

    def problem(self, root, reason, chinese, count=1, level='fail'):
        self.coverage[root]['failed'] += count
        self.db.add(level, self.say(f'{root}: {reason} ({count})', f'{root}：{chinese}（{count}）'))

    def check(self, root, statement):
        count = int(self.rows('SELECT COUNT(*) ' + statement)[0][0])
        if count:
            self.problem(root, 'invalid ownership or missing reference', '所属关系有误或引用缺失', count)

    def require(self, root, key, sha256, size):
        if key in self.files or key in self.extra:
            self.problem(root, 'object claimed more than once', '对象被重复认领')
            return
        if sha256 is not None and (not HASH.fullmatch(sha256) or int(size) < 0):
            self.problem(root, 'invalid content identity', '内容标识无效')
            return
        self.extra[key] = (sha256, int(size) if size is not None else None)
        self.owners[key] = root
        self.coverage[root]['required'] += 1

    def schema(self):
        release = self.db.directory/'deploy/release-manifest.json'
        inventory = self.db.directory/'deploy/backup-inventory.json'
        binding = json.loads(release.read_text()).get('backupInventorySha256') if release.is_file() else None
        if binding and (not inventory.is_file() or hashlib.sha256(inventory.read_bytes()).hexdigest() != binding):
            self.problem('release', 'storage inventory does not match this build', '存储清单与此版本不符')
        expected = set()
        if inventory.is_file():
            # The local verifier, never the archive, decides which readers to run.
            recorded = json.loads(inventory.read_text())
            if recorded.get('version') != INVENTORY['version']:
                self.problem('release', 'unknown inventory version', '无法识别清单版本')
            expected.update(name for group in recorded['tables'].values() for name in group)
            if recorded.get('roots') != INVENTORY['roots'] or recorded.get('keys') != INVENTORY['keys']:
                self.problem('release', 'use a verifier compatible with these storage roots', '请使用支持这些存储路径的验证工具', level='warn')
        for group in [INVENTORY['tables']['receipts'], INVENTORY['tables']['workspace'], ['object_deletion','file_pin'],
                      ['ai_testdata_manifest', 'ai_manifest_file']]:
            if self.tables.intersection(group):
                expected.update(group)
        if 'ai_candidate_score' in self.tables:
            expected.update(['ai_testdata_manifest','ai_manifest_file'])
        missing = sorted(expected - self.tables)
        if missing:
            self.problem('database', 'missing required tables', '缺少必需的数据表', len(missing))
        if 'object_deletion' in self.tables:
            requested, confirmed = self.rows("SELECT COUNT(*),COUNT(completedAt) FROM object_deletion")[0]
            self.coverage['database'].update(removalRecords=int(requested), confirmed=int(confirmed),
                                             outstanding=int(requested)-int(confirmed))
        if 'ai_dataset_seed' in self.tables:
            self.check('keys', 'FROM ai_dataset_seed s LEFT JOIN ai_job j ON j.id=s.jobId '
                       'WHERE (s.retiredAt IS NULL AND (s.ciphertext IS NULL OR j.id IS NULL OR s.ownerId<>j.ownerId OR s.keyVersion<>1)) '
                       'OR (s.retiredAt IS NOT NULL AND s.ciphertext IS NOT NULL)')
            live = int(self.rows('SELECT COUNT(*) FROM ai_dataset_seed WHERE retiredAt IS NULL')[0][0])
            if live:
                self.need_key('dataset-v1.key', live)
        if 'ai_session' in self.tables:
            live = int(self.rows('SELECT COUNT(*) FROM ai_session WHERE continuationArtifactId IS NOT NULL')[0][0])
            if live:
                self.need_key('master.key', live)

    def need_key(self, name, count):
        path = self.db.directory/'data/ai'/name
        if path.is_symlink() or not path.is_file() or path.stat().st_size != 32 or path.stat().st_nlink != 1:
            self.problem('keys', f'{name} missing or invalid', f'{name} 缺失或无效', count)


    def ownership(self):
        if 'user' in self.tables:
            for table in ('ai_configuration','user_two_factor'):
                if table in self.tables:
                    self.check('keys', f'FROM {table} c LEFT JOIN user u ON u.id=c.userId WHERE u.id IS NULL')
        for table, column, predicate in (
            ('problem_file', 'uuid', '1'), ('team_file', 'uuid', '1'),
            ('submission_detail', 'fileUuid', 'r.fileUuid IS NOT NULL'),
            ('file_pin', 'uuid', "r.kind<>'ai-upload'"), ('deferred_file_deletion', 'uuid', '1'),
            ('problem_archive_upload', 'sealedUuid', "r.state='sealed'"),
            ('problem_archive_plan', 'archiveUuid', 'r.receipt IS NULL AND r.expiresAt>NOW()')
        ):
            if table in self.tables:
                self.check('registered', f'FROM {table} r LEFT JOIN `file` f ON f.uuid=BINARY r.{column} '
                           f'WHERE {predicate} AND f.uuid IS NULL')
        if 'contest_problem' in self.tables:
            self.check('registered', "FROM contest_problem p JOIN JSON_TABLE(p.attachments, '$[*]' "
                       "COLUMNS(uuid char(36) PATH '$.uuid')) a ON 1 LEFT JOIN `file` f ON f.uuid=BINARY a.uuid WHERE f.uuid IS NULL")
        if 'active_task_file' in self.tables:
            for table in ('hack', 'self_eval', 'self_eval_set'):
                if table in self.tables:
                    self.check('registered', f'FROM active_task_file a JOIN {table} t ON BINARY t.taskId=a.taskId '
                               'LEFT JOIN `file` f ON f.uuid=BINARY a.uuid WHERE f.uuid IS NULL')
        if 'problem_archive_plan' in self.tables:
            self.check('registered', 'FROM problem_archive_plan p JOIN `file` f ON f.uuid=p.archiveUuid WHERE '
                       'p.receipt IS NULL AND p.expiresAt>NOW() AND NOT (p.archiveSha256 <=> f.sha256)')
        for table in ('ai_operation', 'ai_session', 'ai_verification_receipt'):
            if table in self.tables:
                mismatch = ' OR j.ownerId<>r.ownerId' if table != 'ai_verification_receipt' else ''
                self.check('database', f'FROM {table} r LEFT JOIN ai_job j ON j.id=r.jobId WHERE j.id IS NULL{mismatch}')
        if 'ai_verification_receipt' in self.tables:
            self.receipts()
        if 'ai_model_budget' in self.tables:
            self.check('database', "FROM ai_model_budget b LEFT JOIN ai_job j ON j.id=b.jobId WHERE j.id IS NULL "
                       "OR j.ownerId<>b.ownerId OR NOT (JSON_VALUE(b.ledger,'$.version') <=> 1) "
                       "OR NOT (JSON_TYPE(JSON_EXTRACT(b.ledger,'$.entries')) <=> 'ARRAY')")
        if 'ai_artifact' in self.tables:
            self.check('workspace', 'FROM ai_artifact a LEFT JOIN `file` f ON f.uuid=BINARY a.objectUuid '
                       'LEFT JOIN ai_job j ON j.id=a.jobId WHERE j.id IS NULL OR j.ownerId<>a.ownerId OR f.uuid IS NULL '
                       'OR NOT (a.digest <=> f.sha256) OR a.size<>f.size')
            # A terminal standalone job can discard private bytes before its
            # operation journal and receipts. Missing bytes are allowed only
            # for that explicit retirement, never for an active job or a
            # mismatched surviving artifact.
            missing = 'a.id IS NULL'
            if self.rows("SHOW COLUMNS FROM ai_job LIKE 'state'"):
                missing = ("(a.id IS NULL AND NOT (j.action IN ('solve','verify') "
                           "AND j.status IN ('completed','cancelled','failed') AND "
                           "CAST(COALESCE(JSON_VALUE(j.state,'$.graphRetired'),'false') AS CHAR) IN ('1','true')))")
            self.graph()
            if self.rows("SHOW COLUMNS FROM ai_operation LIKE 'budget'"):
                # The first input and the expected number of input edges are
                # on the operation itself. Losing every edge must also fail.
                self.check('workspace', "FROM ai_operation o WHERE "
                           "NOT (JSON_VALUE(o.budget,'$.inputs') <=> (SELECT COUNT(*) FROM ai_operation_dependency d "
                           "WHERE d.operationId=o.id AND d.purpose='input')) OR "
                           "NOT (o.inputArtifactId <=> (SELECT d.artifactId FROM ai_operation_dependency d "
                           "WHERE d.operationId=o.id AND d.ordinal=0 AND d.purpose='input'))")
            self.coverage['workspace']['required'] = int(self.rows('SELECT COUNT(*) FROM ai_artifact')[0][0])
            for table, field in [('ai_session','continuationArtifactId'), ('ai_session','contextArtifactId'),
                                 ('ai_operation','inputArtifactId'), ('ai_operation','outputArtifactId')]:
                if table in self.tables:
                    absent = "a.id IS NULL" if field == 'continuationArtifactId' else missing
                    self.check('workspace', f'FROM {table} r JOIN ai_job j ON j.id=r.jobId LEFT JOIN ai_artifact a ON a.id=r.{field} '
                               f'WHERE r.{field} IS NOT NULL AND ({absent} OR r.jobId<>a.jobId OR r.ownerId<>a.ownerId)')
            if self.rows("SHOW COLUMNS FROM ai_job LIKE 'state'"):
                self.check('workspace', "FROM ai_job j LEFT JOIN ai_artifact a ON a.id=JSON_VALUE(j.state,'$.workspace.id') "
                           "WHERE JSON_VALUE(j.state,'$.workspace.id') IS NOT NULL AND (a.id IS NULL OR j.id<>a.jobId "
                           "OR j.ownerId<>a.ownerId OR NOT (a.digest <=> JSON_VALUE(j.state,'$.workspace.digest')) "
                           "OR NOT (a.revision <=> JSON_VALUE(j.state,'$.workspace.revision')))")
            if 'ai_verification_receipt' in self.tables and self.rows(
                    "SHOW COLUMNS FROM ai_verification_receipt LIKE 'evidenceArtifactId'"):
                self.check('workspace', 'FROM ai_verification_receipt r JOIN ai_job j ON j.id=r.jobId LEFT JOIN ai_artifact a ON a.id=r.evidenceArtifactId '
                           f'WHERE r.evidenceArtifactId IS NOT NULL AND ({missing} OR a.jobId<>r.jobId)')
                self.check('workspace', "FROM ai_verification_receipt r JOIN ai_job j ON j.id=r.jobId "
                           "LEFT JOIN ai_operation o ON o.id=r.operationId "
                           "LEFT JOIN ai_artifact a ON a.id=JSON_VALUE(r.summary,'$.receipt.subject.id') "
                           "WHERE r.kind LIKE 'proof.%' AND (o.id IS NULL OR o.jobId<>j.id OR "
                           f"{missing} OR a.jobId<>j.id OR a.digest<>r.subjectDigest OR "
                           "a.revision<>JSON_VALUE(r.summary,'$.receipt.subject.revision') OR "
                           "NOT (r.subjectDigest <=> JSON_VALUE(r.summary,'$.receipt.subject.digest')))")
            if 'ai_operation_dependency' in self.tables and 'ai_operation' in self.tables:
                self.check('workspace', 'FROM ai_operation_dependency d LEFT JOIN ai_operation o ON o.id=d.operationId '
                           'LEFT JOIN ai_job j ON j.id=o.jobId LEFT JOIN ai_artifact a ON a.id=d.artifactId WHERE d.artifactId IS NOT NULL AND '
                           f'(o.id IS NULL OR {missing} OR o.jobId<>a.jobId OR o.ownerId<>a.ownerId OR d.requiredDigest<>a.digest)')

    def receipts(self):
        for rid, job, operation, kind, subject, attempt, basis, raw in self.rows(
                "SELECT id,jobId,operationId,kind,subjectDigest,attemptId,basisDigest,HEX(summary) "
                "FROM ai_verification_receipt WHERE kind NOT LIKE 'proof.%'"):
            summary = decoded(raw)
            key = summary.get('operationKey')
            def digest(data):
                return hashlib.sha256(json.dumps(data, sort_keys=True, separators=(',',':')).encode()).hexdigest()
            h = digest(dict(jobId=job, operationKey=key))
            expected = f'{h[:8]}-{h[8:12]}-8{h[13:16]}-a{h[17:20]}-{h[20:32]}'
            if not key or operation != expected or (kind == 'storage' and (
                    summary.get('kind') != 'storage' or subject != key or basis != digest(dict(id=rid,attemptId=attempt))
                    or any(not isinstance(summary.get('counts',{}).get(leg,{}).get(field),int)
                           or summary['counts'][leg][field] < 0 for leg in ('upload','download','copy','readback')
                           for field in ('requests','bytes')))):
                self.problem('database','invalid execution receipt','执行凭据无效')

    def pinned_receipts(self, job, pins, clock):
        if clock != 'datetime':
            return False
        if ('ai_verification_receipt' not in self.tables or not isinstance(pins, list)
                or not 0 < len(pins) <= 4096):
            return False
        columns = ('id,jobId,operationId,kind,subjectDigest,basisDigest,policyHash,runtimeHash,'
                   'profileHash,attemptId,fresh,outcome,evidenceArtifactId')
        pending = {p['id']: p['digest'] for p in pins if isinstance(p, dict) and isinstance(p.get('id'), str)
                   and isinstance(p.get('digest'), str) and HASH.fullmatch(p['digest'])}
        if len(pending) != len(pins):
            return False
        # Read only the candidate's operation rows. Expiry is checked separately
        # because retention may be extended without changing the pinned content.
        # TypeORM stores local DATETIME components without an offset.
        created_ms = "TIMESTAMPDIFF(MICROSECOND,'1970-01-01 00:00:00',createdAt) DIV 1000"
        query = (f"SELECT {columns},HEX(summary),{created_ms},"
                 "IF(expiresAt IS NULL,'',CAST(UNIX_TIMESTAMP(expiresAt)*1000 AS SIGNED)) "
                 f"FROM ai_verification_receipt WHERE jobId=UNHEX('{job.encode().hex()}') "
                 "AND kind='operation' AND outcome='pass'")
        for *fields, summary, created, expires in self.rows(query):
            row = dict(zip(columns.split(','), fields))
            if row['id'] not in pending:
                continue
            if row['jobId'] != job or row['kind'] != 'operation' or row['outcome'] != 'pass':
                return False
            try:
                if expires != '' and int(expires) <= time.time_ns() // 1000000:
                    return False
                row.update(summary=decoded(summary), createdAt=int(created), expiresAt=None, fresh=int(row['fresh']))
                if row['evidenceArtifactId'] == 'NULL':
                    row['evidenceArtifactId'] = None
                actual = hashlib.sha256(canonical_json(row).encode()).hexdigest()
            except (ValueError, OverflowError, RecursionError):
                return False
            if pending.pop(row['id']) != actual:
                return False
        return not pending

    def graph(self):
        self.check('workspace', 'FROM ai_operation_dependency d LEFT JOIN ai_operation o ON o.id=d.operationId '
                   'LEFT JOIN ai_operation u ON u.id=d.upstreamId WHERE o.id IS NULL OR (d.upstreamId IS NOT NULL '
                   'AND (u.id IS NULL OR u.jobId<>o.jobId OR u.ownerId<>o.ownerId))')
        for table,ref,field in [('ai_artifact','ai_session','sessionId'), ('ai_artifact','ai_operation','operationId'),
                                ('ai_operation','ai_session','sessionId')]:
            self.check('workspace', f'FROM {table} a LEFT JOIN {ref} r ON r.id=a.{field} WHERE a.{field} IS NOT NULL '
                       'AND (r.id IS NULL OR r.jobId<>a.jobId OR r.ownerId<>a.ownerId)')
        artifacts = {}
        links = []
        for aid, job, owner, revision, digest, parents in self.rows(
                'SELECT id,jobId,ownerId,revision,digest,HEX(parentIds) FROM ai_artifact'):
            artifacts[aid] = (job, owner, int(revision), digest)
            links.append((job, owner, decoded(parents)['refs']))
        if self.rows("SHOW COLUMNS FROM ai_job LIKE 'input'"):
            operations = {op:(job,owner) for op,job,owner in self.rows("SELECT id,jobId,ownerId FROM ai_operation")}
            for job, owner, request, state, status, action in self.rows(
                    "SELECT id,ownerId,HEX(input),HEX(state),status,action FROM ai_job WHERE JSON_VALUE(input,'$.engine')='graph'"):
                state = decoded(state) or {}
                if state.get('graphRetired') is True and (status in ('completed','cancelled') or
                        (status=='failed' and action in ('solve','verify'))):
                    continue
                request = decoded(request)
                task = request.get('task') or {}
                if (state.get('graphRetired') or task.get('id') != job or task.get('ownerId') != int(owner) or
                        any(not isinstance(task.get(root),dict) or not {'id','revision','digest'} <= task[root].keys()
                            for root in ('source','settings'))):
                    self.problem('workspace','invalid live graph root','任务图根引用无效')
                for link in [*(state.get('graphLinks') or {}).values(),state.get('graphSealed')]:
                    if link and link.get('operationId') and operations.get(link['operationId']) != (job,owner):
                        self.problem('workspace','missing graph operation','缺少任务图操作')
                proof = state.get('verificationProof')
                if proof or (request.get('verification') and state.get('testdataManifestId') and not state.get('retiredManifest')):
                    graph = state.get('graphLinks') or {}
                    if (not proof or not proof.get('pins') or not proof.get('output') or
                            proof['output'] != graph.get('verified') or
                            proof.get('final') != graph.get('final',{}).get('ref',{}).get('digest') or
                            proof.get('settings') != task.get('settings',{}).get('digest') or
                            proof.get('policy') != task.get('policy',{}).get('verifier') or
                            not self.pinned_receipts(job, proof['pins'], proof.get('clock'))):
                        self.problem('workspace','missing verification evidence','缺少验证凭据')
                links.append((job, owner, [task,state.get('workspace'),state.get('graphLinks'),state.get('graphSealed'),
                                           state.get('verificationInputs'),state.get('verificationReport'),
                                           state.get('solutionResult'),proof]))
        for job, owner, values in links:
            stack = list(values)
            while stack:
                item = stack.pop()
                if isinstance(item,list):
                    stack.extend(item)
                elif isinstance(item,dict):
                    if {'id','revision','digest'} <= item.keys() and artifacts.get(item['id']) != (
                            job,owner,item['revision'],item['digest']):
                        self.problem('workspace','invalid artifact revision','产物版本不符')
                    stack.extend(item.values())
        for key, owner, job, session, binding, model, role, expiry, valid in self.rows(
                "SELECT a.objectUuid,s.ownerId,s.jobId,s.id,s.bindingHash,HEX(s.model),s.role,"
                "DATE_FORMAT(a.expiresAt,'%Y-%m-%dT%H:%i:%s.%f'),"
                "a.sessionId=s.id AND a.role='context' AND a.visibility='holdout' AND a.origin='system' "
                "FROM ai_session s JOIN ai_artifact a ON a.id=s.continuationArtifactId"):
            if valid != '1' or expiry == 'NULL':
                self.problem('workspace','invalid continuation owner','续接状态所属关系有误')
                continue
            row = dict(ownerId=int(owner),jobId=job,sessionId=session,binding=binding,
                       model=bytes.fromhex(model).decode(),role=role,expiresAt=expiry[:-3]+'Z')
            self.inspect[key] = lambda data, r=row: self.continuation(data,r)

    def continuation(self, data, row):
        node = self.db.node()
        if not node or not data.startswith(b'LLMOJ-C1'):
            self.problem('keys','continuation needs original reader','续接状态需要原版本读取工具',level='warn')
            return
        request = dict(aiKey=str(self.db.directory/'data/ai/master.key'),
                       continuation=[dict(**row, value=base64.b64encode(data).decode())])
        check = subprocess.run([node,str(Path(__file__).with_name('backup-keys.mjs'))],
                               input=json.dumps(request),capture_output=True,text=True,timeout=60)
        if check.returncode or json.loads(check.stdout)['continuation']['failed']:
            self.problem('keys','continuation authentication failed','续接状态认证失败')
        else:
            self.coverage['keys']['continuations'] = self.coverage['keys'].get('continuations',0)+1

    def candidates(self):
        if 'ai_job' in self.tables and self.rows("SHOW COLUMNS FROM ai_job LIKE 'state'"):
            # Check in the other direction too. A missing manifest and all
            # its members cannot be detected by scanning the remaining rows.
            if 'ai_dataset_seed' in self.tables:
                self.check('keys', "FROM ai_job j LEFT JOIN ai_dataset_seed s ON s.id=JSON_VALUE(j.state,'$.dataset.id') "
                           "WHERE JSON_VALUE(j.state,'$.dataset.id') IS NOT NULL AND (s.id IS NULL OR s.jobId<>j.id OR "
                           "s.ownerId<>j.ownerId OR s.retiredAt IS NOT NULL OR "
                           "s.datasetRevision<>COALESCE(JSON_VALUE(j.state,'$.datasetRevision'),1))")
                if 'ai_testdata_manifest' in self.tables and self.rows("SHOW COLUMNS FROM ai_testdata_manifest LIKE 'evidence'"):
                    self.check('keys', "FROM ai_testdata_manifest m LEFT JOIN ai_dataset_seed s ON "
                               "s.id=JSON_VALUE(m.evidence,'$.dataset.id') WHERE JSON_VALUE(m.evidence,'$.dataset.id') "
                               "IS NOT NULL AND (s.id IS NULL OR s.jobId<>m.jobId OR s.retiredAt IS NOT NULL)")
            manifests = {}
            if 'ai_testdata_manifest' in self.tables:
                manifests = {mid:(job,pid,digest,base) for mid,job,pid,digest,base in self.rows(
                    "SELECT id,jobId,problemId,digest,base FROM ai_testdata_manifest")}
            for job, pid, raw in self.rows(
                    "SELECT id,problemId,HEX(state) FROM ai_job WHERE JSON_VALUE(state,'$.testdataManifestId') IS NOT NULL "
                    "OR JSON_VALUE(state,'$.graphSealed.id') IS NOT NULL"):
                state = decoded(raw)
                seal = state.get('graphSealed') or {}
                mid = state.get('testdataManifestId') or seal.get('id')
                retired = state.get('retiredManifest') or {}
                digest = state.get('testdataManifestDigest') or seal.get('digest')
                row = manifests.get(mid)
                if not row and retired.get('id') == mid and retired.get('digest') == digest and digest and not seal:
                    continue
                if (not row or row[:2] != (job,pid) or (digest and row[2] != digest) or
                        (seal and (seal.get('id')!=mid or seal.get('digest')!=row[2] or seal.get('base')!=row[3]))):
                    self.problem('candidate','missing or mismatched job manifest','任务清单缺失或不符')
        if not {'ai_manifest_file','ai_testdata_manifest'} <= self.tables:
            return
        self.check('candidate', 'FROM ai_manifest_file f LEFT JOIN ai_testdata_manifest m ON m.id=f.manifestId WHERE m.id IS NULL')
        self.check('installed', 'FROM ai_testdata_manifest m WHERE m.installed=1 AND NOT EXISTS '
                   '(SELECT 1 FROM ai_manifest_file f WHERE f.manifestId=m.id)')
        if 'problem_file' in self.tables:
            self.check('installed', 'FROM ai_manifest_file a JOIN ai_testdata_manifest m ON m.id=a.manifestId '
                       'LEFT JOIN problem_file p ON p.problemId=m.problemId AND p.type=a.type AND p.filename=BINARY a.filename '
                       'AND p.uuid=BINARY a.uuid WHERE m.installed=1 AND p.uuid IS NULL')
        self.check('installed', 'FROM ai_manifest_file a JOIN ai_testdata_manifest m ON m.id=a.manifestId '
                   "LEFT JOIN `file` f ON f.uuid=BINARY a.uuid WHERE m.installed=1 AND (f.uuid IS NULL OR "
                   "NOT (f.sha256 <=> a.sha256) OR f.size<>a.size OR m.state<>'approved')")
        self.coverage['installed']['required'] = int(self.rows('SELECT COUNT(*) FROM ai_manifest_file a JOIN '
            'ai_testdata_manifest m ON m.id=a.manifestId WHERE m.installed=1')[0][0])
        if 'ai_candidate_score' in self.tables:
            self.check('candidate', 'FROM ai_candidate_score s LEFT JOIN ai_testdata_manifest m ON m.id=s.manifestId '
                       "WHERE s.active=1 AND (m.id IS NULL OR m.state NOT IN ('sealed','pending'))")
        rows = self.rows('SELECT m.id,m.state,m.base,m.digest,HEX(m.judgeInfo),p.type,m.problemId,j.problemId,u.id,m.installed '
                         'FROM ai_testdata_manifest m LEFT JOIN problem p ON p.id=m.problemId '
                         'LEFT JOIN ai_job j ON j.id=m.jobId LEFT JOIN user u ON u.id=j.ownerId '
                         "WHERE m.state NOT IN ('approved','expired','stale','discarded')")
        for mid, state, base, digest, info, kind, problem, job_problem, user, installed in rows:
            if (not UUID.fullmatch(mid) or state not in ROOTS['candidate']['states'] or installed != '0' or
                    user == 'NULL' or problem != job_problem or kind == 'NULL' or not HASH.fullmatch(base)):
                self.problem('candidate', 'invalid job, problem or owner', '任务、题目或所有者无效')
                continue
            data = self.rows("SELECT uuid,type,HEX(filename),size,sha256 FROM ai_manifest_file WHERE manifestId='" + mid + "'")
            entries = []
            for key, file_type, filename, size, sha in data:
                if not UUID.fullmatch(key):
                    self.problem('candidate', 'invalid object identifier', '对象编号无效')
                    continue
                self.require('candidate', key, sha, size)
                entries.append(dict(filename=bytes.fromhex(filename).decode(), type=file_type, size=int(size), sha256=sha))
            if not entries:
                self.problem('candidate', 'required manifest has no objects', '待恢复清单缺少文件')
                continue
            node = self.db.node()
            if not node:
                self.problem('candidate', 'cannot verify manifest identity', '无法验证清单标识', level='warn')
                continue
            manifest = dict(type=kind, base=base, judgeInfo=decoded(info), files=entries, expected=digest)
            check = subprocess.run([node, str(Path(__file__).with_name('backup-keys.mjs'))],
                                   input=json.dumps({'manifests':[manifest]}), capture_output=True, text=True, timeout=120)
            if check.returncode or json.loads(check.stdout).get('valid') != [True]:
                self.problem('candidate', 'manifest digest mismatch', '清单摘要不符')

    def attachments(self):
        if 'ai_job' not in self.tables or not self.rows("SHOW COLUMNS FROM ai_job LIKE 'input'"):
            return
        rows = self.rows("SELECT j.ownerId,UNIX_TIMESTAMP(j.createdAt)*1000,JSON_VALUE(j.input,'$.attachmentToken'),"
                         "COALESCE(JSON_VALUE(j.state,'$.attachmentDigest'),JSON_VALUE(j.input,'$.attachmentSelection.digest')),"
                         "JSON_VALUE(j.input,'$.problemType'),u.id,JSON_VALUE(j.input,'$.attachmentArchive') "
                         "FROM ai_job j LEFT JOIN user u ON u.id=j.ownerId "
                         "WHERE j.action='import' AND j.status IN ('queued','running','failed') "
                         "AND COALESCE(JSON_VALUE(j.state,'$.attachmentInstalled'),'false') NOT IN ('true','1') "
                         "AND JSON_VALUE(j.input,'$.attachmentToken') IS NOT NULL")
        for owner, admitted, token, expected, kind, actor, archive in rows:
            node = self.db.node()
            if not node:
                self.problem('import','attachment reader unavailable','无法检查导入附件',level='warn')
                continue
            request = dict(aiKey=str(self.db.directory/'data/ai/master.key'),
                           attachment=dict(owner=int(owner),admitted=int(float(admitted)),token=token))
            check = subprocess.run([node,str(Path(__file__).with_name('backup-keys.mjs'))], input=json.dumps(request),
                                   capture_output=True,text=True,timeout=120)
            item = None if check.returncode else json.loads(check.stdout).get('identity')
            if not item or actor != owner or not UUID.fullmatch(item['uuid']):
                self.problem('import','unreadable attachment key or invalid owner','附件密钥不可读或所有者无效')
                continue
            if archive != 'NULL':
                if not UUID.fullmatch(archive) or archive not in self.files:
                    self.problem('import','missing sealed archive','缺少已封存的压缩包')
                    continue
                sha, size = self.rows(f"SELECT sha256,size FROM `file` WHERE uuid='{archive}'")[0]
                registered = (sha,int(size))
                if not self.matches_attachment((int(owner),item['uuid'],item['size'],kind),registered,expected):
                    self.problem('import','sealed archive does not match the review','压缩包与审查记录不符')
                continue
            key = 'staging/' + item['uuid']
            if key not in self.imports:
                self.require('import', key, None if expected == 'NULL' else expected, item['size'])
                self.imports[key] = (int(owner),item['uuid'],item['size'],kind)
            elif self.extra[key] != (None if expected == 'NULL' else expected, item['size']):
                self.problem('import','conflicting reviews','审查记录不一致')

    def matches(self, key, result, sha, size):
        if key in self.inspect and key.endswith('/results-v1.bundle'):
            return result[1] == int(size)
        if key not in self.imports:
            return result == (sha, int(size))
        return self.matches_attachment(self.imports[key],result,sha)

    def matches_attachment(self, identity, result, sha):
        owner, uuid, length, kind = identity
        types = [kind] if kind != 'NULL' else ['Traditional','Communication','Interaction']
        for name in types:
            identity = ['attachment-v2', owner, uuid, length, result[0], name]
            if length == result[1] and sha == hashlib.sha256(json.dumps(identity,separators=(',',':')).encode()).hexdigest():
                return True
        return False

    def evidence(self):
        if 'ai_observation' not in self.tables:
            return
        for oid, job, owner, size, data in self.rows(
                'SELECT o.id,j.id,u.id,o.bytes,HEX(o.observation) FROM ai_observation o LEFT JOIN ai_job j ON j.id=o.jobId '
                "LEFT JOIN user u ON u.id=j.ownerId WHERE o.evidence IN ('stored','partial')"):
            if not UUID.fullmatch(oid) or 'NULL' in (job, owner):
                self.problem('evidence', 'missing job or owner', '缺少任务或所有者')
                continue
            artifacts = [a for a in decoded(data)['artifacts'] if a['stored']]
            if not artifacts or sum(a['size'] for a in artifacts) != int(size):
                self.problem('evidence', 'retained byte count mismatch', '保留字节数不符')
            for item in artifacts:
                role = item['role']
                if not re.fullmatch('[a-zA-Z0-9_-]+', role):
                    self.problem('evidence', 'invalid role', '角色无效')
                    continue
                self.require('evidence', f'temporary/ai-evidence/{oid}/{role}', item['sha256'], item['size'])

    def executions(self):
        if 'ai_execution' not in self.tables:
            return
        for task, state, job, owner, operation, result, uploads, samples, key in self.rows(
                'SELECT e.taskId,e.state,j.id,u.id,e.operation,HEX(e.result),HEX(e.uploads),HEX(e.sampleFiles),e.operationKey '
                'FROM ai_execution e LEFT JOIN ai_job j ON j.id=e.jobId LEFT JOIN user u ON u.id=j.ownerId '
                "WHERE e.state IN ('Queued','Running','Complete') OR (e.state='Failed' AND e.collectedAt IS NULL)"):
            if not UUID.fullmatch(task) or 'NULL' in (job, owner):
                self.problem('execution', 'missing task, job or owner', '缺少任务或所有者')
                continue
            prefix = f'temporary/ai-execution/{task}/'
            if state in ('Queued','Running'):
                # Older signed requests have no trusted byte hash. A live, unverified request blocks strict restore.
                self.require('execution', prefix+'request.json', None, None)
                if operation == 'replay':
                    self.require('execution', prefix+'transfers.json', None, None)
                if any(item['uuid'] not in self.files for item in decoded(samples)):
                    self.problem('execution', 'missing input', '缺少输入')
                continue
            value = decoded(result)
            if state == "Failed" and not value:
                continue
            if not isinstance(value, dict):
                self.problem('execution', 'missing completed output', '缺少已完成的输出')
                continue
            self.outputs(task, job, key, value, decoded(uploads) or [], prefix, state)

    def outputs(self, task, job, key, result, uploads, prefix, state):
        def invalid():
            self.problem('execution', 'invalid result or bundle', '结果文件或结果包有误')
        allowed = {f['name']: f['size'] for f in uploads}
        bundle = result.get('bundle')
        name = 'results-v1.bundle'
        files = result.get('files') or []
        if len(allowed) != len(uploads) or len({item['name'] for item in files}) != len(files):
            return invalid()
        payload = result.get('payload')
        attempt = (result.get('telemetry') or {}).get('attemptId')
        if payload:
            digest = payload['sha256']
            if not HASH.fullmatch(digest) or not 4194304 < payload['size'] <= 50331648:
                return invalid()
            path = prefix+'proof-'+digest
            self.require('execution',path,digest,payload['size'])
            def proof(data):
                try:
                    obj = json.loads(data)
                    if bundle and obj['execution']['attemptId'] != attempt:
                        invalid()
                except (ValueError,KeyError,TypeError):
                    invalid()
            self.inspect[path] = proof
        if state == 'Failed':
            return
        if not bundle and (name in allowed or result.get('resultBundle')):
            return invalid()
        if bundle and (not attempt or not HASH.fullmatch(key) or
                       (not payload and (result.get('result') or {}).get('execution',{}).get('attemptId') != attempt)):
            return invalid()
        packed, members, offset = [], [], 0
        for item in files:
            filename, size, digest = item['name'], item['size'], item['sha256']
            if (filename == name or not re.fullmatch('[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}',filename)
                    or not isinstance(size,int) or size < 0 or not HASH.fullmatch(digest)):
                return invalid()
            included = bool(bundle and size <= 1048576 and offset+size <= 12582912 and len(packed)<10000)
            role = 'input' if re.fullmatch('[0-9]+[.]in',filename) else 'output' if re.fullmatch('[0-9]+[.]out',filename) else 'source'
            members.append(dict(name=filename,size=size,sha256=digest,role=role,packed=included))
            if included:
                if filename in allowed:
                    return invalid()
                packed.append((offset,size,digest))
                offset += size
            elif allowed.get(filename) != size:
                return invalid()
            else:
                self.require('execution',prefix+'files/'+filename,digest,size)
        if not bundle:
            return
        identity = dict(version=1,jobId=job,operationKey=key,taskId=task,attemptId=attempt)
        trailer = json.dumps(dict(**identity,members=members), separators=(',',':')).encode()
        size = offset+len(trailer)
        if (bundle != dict(**identity,size=size) or size>16777216 or allowed.get(name)!=size or
                len([f for f in allowed if not f.startswith('evidence/')]) != len(files)-len(packed)+1):
            return invalid()
        # The protocol authenticates every byte through ordered member hashes
        # and the exact reconstructed trailer. There is no whole-object digest.
        path = prefix+'files/'+name
        self.require('execution',path,hashlib.sha256(trailer).hexdigest(),size)
        def verify(data):
            if data[offset:] != trailer or any(hashlib.sha256(data[pos:pos+n]).hexdigest()!=sha for pos,n,sha in packed):
                invalid()
        self.inspect[path] = verify

    def collect(self):
        self.schema()
        self.ownership()
        self.candidates()
        self.attachments()
        self.evidence()
        self.executions()
        return self.extra
