// Private addition problem created by ai-integration.test.mjs on a disposable
// backend. Use the existing guarded integration client, never an installed site.
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { actionProof, apiClient, login } from './benchmark/load.mjs';
import { sumStdCode } from '../apps/backend/src/ai/ai-quality-integration.fixture.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const check = condition => { if (!condition) throw new Error('Disposable restore fixture did not match'); };
const id = value => Number.isSafeInteger(value) && value > 0;
const json = value => typeof value === 'string' ? JSON.parse(value) : value;
const timeout = 30000;

export async function exerciseSite({ db, api, state, previous, remote, username = 'ai_fixture' }) {
  const { problemId, password } = state.release;
  const userId = state.users[username];
  check(id(problemId) && username !== 'admin' && id(userId) && password);
  const [owner] = await db.query('SELECT p.ownerId,p.isPublic,u.isAdmin,j.state FROM problem p ' +
    'JOIN user u ON p.ownerId=u.id JOIN ai_job j ON j.problemId=p.id AND j.ownerId=p.ownerId ' +
    "WHERE p.id=? AND j.status='completed' ORDER BY j.createdAt DESC LIMIT 1", [problemId]);
  check(owner && owner.ownerId === userId && !Number(owner.isPublic) && !Number(owner.isAdmin));
  const generated = json(owner.state).generated;
  check(generated?.count === 6 && generated.sampleValidation?.samplesPassed === 1);
  if (remote) check(generated.execution?.origin === 'judge' && id(generated.execution.judgeRuntimeId));
  const token = await login(api, { username, password }, timeout);
  try {
    const session = await api('auth/getSessionInfo', {}, { method: 'GET', token });
    check(session.userMeta?.id === userId && session.userMeta.username === username);
    const [sample] = await db.query('SELECT data FROM problem_sample WHERE problemId=?', [problemId]);
    const [pair] = json(sample.data);
    check(pair.inputData === '1 2\n' && pair.outputData === '3\n');
    const official = async submissionId => {
      const [row] = await db.query('SELECT s.id,s.status,s.score,s.judgeRuntimeId,s.problemDataVersionId,v.digest,d.result ' +
        'FROM submission s JOIN submission_detail d ON s.id=d.submissionId LEFT JOIN problem_data_version v ' +
        'ON v.id=s.problemDataVersionId AND v.problemId=s.problemId WHERE s.id=? AND s.problemId=? AND s.submitterId=?',
      [submissionId, problemId, userId]);
      check(row);
      if (row.status === 'Pending') return null;
      check(row.status === 'Accepted' && row.score === 100 && id(row.problemDataVersionId) &&
        /^[0-9a-f]{64}$/.test(row.digest) && row.result && (!remote || id(row.judgeRuntimeId)));
      return { submissionId, problemId, pin: row.problemDataVersionId, digest: row.digest,
        resultSha256: hash(JSON.stringify(json(row.result))) };
    };
    if (previous) {
      check(id(previous.submissionId) && previous.problemId === problemId);
      const retained = await official(previous.submissionId);
      check(retained && Object.entries(retained).every(([key, value]) => previous[key] === value));
    }
    const proof = await actionProof(api, 'submit_problem', timeout, token);
    const content = { language: 'cpp', code: sumStdCode, compileAndRunOptions: { compiler: 'g++', std: 'c++17', O: '2', m: '64' } };
    const { submissionId } = await api('submission/submit', { problemId, content }, { token, proof });
    check(id(submissionId) && submissionId !== previous?.submissionId);
    const deadline = Date.now() + 180000;
    do {
      const next = await official(submissionId);
      if (next) {
        check(!previous || (next.pin === previous.pin && next.digest === previous.digest));
        return next;
      }
      await pause(500);
    } while (Date.now() < deadline);
    throw new Error('Timed out waiting for the fixture verdict');
  } finally { await api('auth/logout', {}, { token }); }
}

async function main() {
  const { values } = parseArgs({ options: { before: { type: 'string' }, after: { type: 'string' }, remote: { type: 'boolean' } } });
  check(Boolean(values.before) !== Boolean(values.after));
  if (values.before) check(!fs.existsSync(values.before));
  const previous = values.after ? JSON.parse(fs.readFileSync(values.after, 'utf8')) : null;
  if (values.after) check(previous && id(previous.submissionId));
  const client = await import('../apps/backend/test/integration-client.mjs');
  try {
    const result = await exerciseSite({ db: client.db, api: apiClient({ url: client.base, timeoutMs: timeout }, fetch),
      state: client.readState(), previous, remote: values.remote, username: process.env.HYHOJ_AI_FIXTURE_USER });
    if (values.before) fs.writeFileSync(values.before, JSON.stringify(result) + '\n', { flag: 'wx', mode: 0o600 });
    console.log(JSON.stringify({ login: true, retained: Boolean(previous), verdict: 'Accepted', score: 100,
      remoteVerified: Boolean(values.remote), ...result }));
  } finally { await client.close(); }
}
if (import.meta.main) main().catch(() => {
  console.error('Disposable site rehearsal failed. Check the integration fixture and --before FILE or --after FILE [--remote].');
  process.exitCode = 1;
});
