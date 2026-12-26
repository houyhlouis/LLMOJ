import test from 'node:test';
import assert from 'node:assert/strict';
import { auditImports, auditOptions } from '../ai-import-audit.mjs';

test('older imports are inspected in a read-only snapshot without reporting any private paths or payload', async () => {
  const jobs = [1, 2, 3, 4].map(id => ({id: String(id), problemId: id, isPublic: id === 3 ? null : id === 1}));
  const files = [['original-' + 'a'.repeat(36) + '.zip','marker.in','marker.ans','marker.cpp','marker.h','marker.bin'],
    ['guide.pdf','picture.png'], [], [...Array.from({length: 402}, (_, i) => 'a' + i + '.png'), 'marker.zip']];
  const before = structuredClone({jobs,files});
  async function run(fail = false) {
    const output = [], sql = [];
    const conn = {
      connect: async () => {}, release: async () => sql.push('release'),
      async query(statement, params) {
        sql.push(statement);
        if (statement.includes('FROM ai_job')) {
          assert.match(statement, /attachmentSelection.digest/);
          return jobs.filter(j => j.id > params[0]);
        }
        if (statement.includes('FROM problem_file')) {
          assert.match(statement, /type='AdditionalFile'/);
          assert.match(statement, /filename > \? ORDER BY filename LIMIT 200/);
          return files[params[0]-1].filter(name => name > params[1]).sort().slice(0,200).map(filename=>({filename}));
        }
      }
    };
    try {
      const counts = await auditImports({createQueryRunner:()=>conn}, row => {
        if (fail) throw new Error('interrupted');
        output.push(row);
      });
      assert.deepEqual(counts,{scanned:4,flagged:2,unknown:1});
      assert.deepEqual(output[0].reasons,['HELPER_OR_HEADER','ORIGINAL_ZIP','UNCLASSIFIED','VALIDATION_DATA']);
      assert.deepEqual(output[2].reasons, ['ARCHIVE']);
      assert.deepEqual(output.map(r=>r.visibility),['public','unknown','private']);
      assert(!JSON.stringify(output).includes('marker'));
      return output;
    } finally {
      assert.deepEqual(sql.slice(0,2),['SET TRANSACTION ISOLATION LEVEL REPEATABLE READ','START TRANSACTION READ ONLY']);
      assert.deepEqual(sql.slice(-2),['ROLLBACK','release']);
      assert(sql.slice(2,-2).every(s=>s.startsWith('SELECT ')));
    }
  }
  assert.deepEqual(await run(),await run());
  await assert.rejects(run(true),/interrupted/);
  assert.deepEqual({jobs,files},before);
});

test('the inventory accepts only an optional configuration path', () => {
  assert.equal(auditOptions(['--config','fixture']).config,'fixture');
  for(const arg of ['--apply','--write','--delete','--fix','extra']) assert.throws(()=>auditOptions([arg]));
});
