import assert from 'node:assert/strict';
import test from 'node:test';
import { exerciseSite } from '../rehearse-site.mjs';

function disposable() {
  const submissions = new Map(), calls = [];
  const generated = { count: 6, sampleValidation: { samplesPassed: 1 }, execution: { origin: 'judge', judgeRuntimeId: 8 } };
  const owner = { ownerId: 2, isPublic: 0, isAdmin: 0, state: { generated } };
  const options = {
    state: { users: { ai_fixture: 2 }, release: { problemId: 1, password: 'disposable' } }, remote: true,
    db: { async query(sql, values) {
      if (sql.includes('FROM problem p')) return [owner];
      if (sql.includes('FROM problem_sample')) return [{ data: [{ inputData: '1 2\n', outputData: '3\n' }] }];
      assert.match(sql, /problem_data_version/);
      assert.deepEqual(values.slice(1), [1, 2]);
      return [submissions.get(values[0])];
    } },
    async api(route, body, auth) {
      calls.push(route);
      if (route === 'proofOfWork/issueChallenge') {
        assert.equal(body.action, auth.token ? 'submit_problem' : 'login');
        return { id: 'single-use', randomData: 'test', difficulty: 1, expiresAt: Date.now() + 5000 };
      }
      if (route === 'auth/login') return { token: 'session' };
      assert.equal(auth.token, 'session');
      if (route === 'auth/getSessionInfo') return { userMeta: { id: 2, username: 'ai_fixture' } };
      if (route === 'auth/logout') return {};
      assert.equal(route, 'submission/submit');
      assert.equal(auth.proof.id, 'single-use');
      assert.equal(body.problemId, 1);
      const id = submissions.size + 1;
      submissions.set(id, { status: 'Accepted', score: 100, problemDataVersionId: 3, digest: 'a'.repeat(64),
        judgeRuntimeId: 8, result: { id } });
      return { submissionId: id };
    }
  };
  return { options, submissions, calls, owner };
}

test('fresh logins bracket the restored pin, preserved official result and new judge verdict', async () => {
  const { options, submissions, calls } = disposable();
  const previous = await exerciseSite(options);
  const next = await exerciseSite({ ...options, previous });
  assert.deepEqual([previous.submissionId, next.submissionId, next.pin], [1, 2, 3]);
  assert.equal(calls.filter(route => route === 'auth/login').length, 2);
  submissions.get(1).result.id++;
  await assert.rejects(exerciseSite({ ...options, previous }));
  assert.equal(submissions.size, 2);
  assert.equal(calls.at(-1), 'auth/logout');
});

test('public or non-fixture problems, administrators and local AI fail before login or submission', async () => {
  for (const edit of [o => o.isPublic = 1, o => o.isAdmin = 1, o => o.ownerId++, o => o.state.generated.execution.origin = 'local']) {
    const { options, calls, owner } = disposable();
    edit(owner);
    await assert.rejects(exerciseSite(options));
    assert.deepEqual(calls, []);
  }
});
