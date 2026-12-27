// deploy/backup-keys.mjs recognizes values encrypted by the backend's own code (AI settings with master.key,
// authenticator secrets with two-factor.key) and prints neither keys nor values.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { attachmentIdentity, validManifest, checkKeys, decryptsAiConfiguration, decryptsTwoFactorSecret } from '../backup-keys.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const require = createRequire(path.join(root, 'apps/backend/package.json'));
const ts = require('typescript');
require('reflect-metadata');
require.extensions['.ts'] = (module, filename) =>
  module._compile(
    ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
      compilerOptions: { target: ts.ScriptTarget.ES2019, module: ts.ModuleKind.CommonJS, esModuleInterop: true,
        experimentalDecorators: true, emitDecoratorMetadata: true }
    }).outputText,
    filename
  );
const { encryptAiConfiguration } = require(path.join(root, 'apps/backend/src/ai/ai-crypto.ts'));
const { TwoFactorService } = require(path.join(root, 'apps/backend/src/auth/two-factor/two-factor.service.ts'));
const encryptTwoFactor = (key, userId, secret) =>
  TwoFactorService.prototype.encryptSecret.call({ encryptionKey: async () => key }, userId, secret);

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-keys-test-'));
test.after(() => fs.rmSync(directory, { recursive: true, force: true }));
const keyFile = (name, bytes) => {
  const file = path.join(directory, name);
  fs.writeFileSync(file, bytes);
  return file;
};

test('values the backend encrypted are recognized with their key only', async () => {
  const aiKey = randomBytes(32), twoFactorKey = randomBytes(32), other = randomBytes(32);
  const ai = [encryptAiConfiguration(aiKey, { apiKey: 'sk-secret' }), encryptAiConfiguration(aiKey, { searchKey: 'x' })];
  const secret = await encryptTwoFactor(twoFactorKey, 7, Buffer.from('totp secret'));
  assert(decryptsAiConfiguration(aiKey, ai[0]));
  const preferences = 'models1:' + encryptAiConfiguration(aiKey,{modelSettings:{preferences:{budgets:{}}}});
  assert(decryptsAiConfiguration(aiKey, preferences));
  assert(!decryptsAiConfiguration(other, preferences));
  assert(!decryptsAiConfiguration(aiKey, 'models2:' + ai[0]));
  assert(!decryptsAiConfiguration(other, ai[0]));
  const [iv, tag, ciphertext] = ai[0].split('.');
  const flipped = tag[0] === 'A' ? 'B' + tag.slice(1) : 'A' + tag.slice(1);
  assert(!decryptsAiConfiguration(aiKey, [iv, flipped, ciphertext].join('.')));
  // The same bytes in non-canonical base64 (a padding bit of the 16-byte tag set), which the backend refuses too
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const padded = tag.slice(0, 21) + alphabet[alphabet.indexOf(tag[21]) ^ 1] + tag.slice(22);
  assert.deepEqual(Buffer.from(padded, 'base64'), Buffer.from(tag, 'base64'));
  assert(!decryptsAiConfiguration(aiKey, [iv, padded, ciphertext].join('.')));
  assert(decryptsTwoFactorSecret(twoFactorKey, 7, secret));
  // The user ID is part of what's authenticated
  assert(!decryptsTwoFactorSecret(twoFactorKey, 8, secret));
  assert(!decryptsTwoFactorSecret(aiKey, 7, secret));
  assert(!decryptsAiConfiguration(aiKey, 'not.encrypted'));

  assert.deepEqual(checkKeys({
    aiKey: keyFile('master.key', aiKey), twoFactorKey: keyFile('two-factor.key', twoFactorKey),
    ai, twoFactor: [{ userId: 7, value: secret }]
  }), { ai: { key: 'ok', checked: 2, failed: 0 }, twoFactor: { key: 'ok', checked: 1, failed: 0 } });
  assert.deepEqual(checkKeys({
    aiKey: keyFile('other.key', other), twoFactorKey: path.join(directory, 'missing.key'), ai, twoFactor: [{ userId: 7, value: secret }]
  }), { ai: { key: 'ok', checked: 2, failed: 2 }, twoFactor: { key: 'missing', checked: 1, failed: 1 } });
  assert.equal(checkKeys({ aiKey: keyFile('short.key', aiKey.subarray(1)), ai }).ai.key, 'invalid');
  assert.deepEqual(checkKeys({ aiKey: keyFile('master.key', aiKey) }).ai, { key: 'ok', checked: 0, failed: 0 });
});

test('the command prints counts only', () => {
  const key = randomBytes(32);
  const value = encryptAiConfiguration(key, { apiKey: 'sk-printed-never' });
  // Exercise the real stdin/stdout CLI with regular descriptors. A blocked synchronous
  // stdin pipe can otherwise strand the child waiting for EOF on restricted CI hosts.
  function run(input) {
    const request = path.join(directory, 'request.json');
    const output = path.join(directory, 'stdout.json'), diagnostic = path.join(directory, 'stderr.json');
    fs.writeFileSync(request, input, { mode: 0o600 });
    const stdio = [fs.openSync(request, 'r'), fs.openSync(output, 'w', 0o600), fs.openSync(diagnostic, 'w', 0o600)];
    try {
      const result = spawnSync(process.execPath, [path.join(root, 'deploy/backup-keys.mjs')], { stdio, timeout: 10000 });
      if (result.error) throw result.error;
      return { status: result.status, stdout: fs.readFileSync(output, 'utf8'), stderr: fs.readFileSync(diagnostic, 'utf8') };
    } finally {
      for (const fd of stdio) fs.closeSync(fd);
    }
  }
  const result = run(JSON.stringify({ aiKey: keyFile('cli.key', key),
    twoFactorKey: path.join(directory, 'none'), ai: [value], twoFactor: [] }));
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    ai: { key: 'ok', checked: 1, failed: 0 }, twoFactor: { key: 'missing', checked: 0, failed: 0 }
  });
  assert(!result.stdout.includes(value) && !result.stdout.includes(key.toString('base64')));
  const invalid = run('not json');
  assert.equal(invalid.status, 1);
  assert.equal(invalid.stdout, '');
});

test('restore authenticates the worker continuation against the owning session and expiry', () => {
  const {sealContinuation,openContinuation} = require(path.join(root,'apps/backend/src/ai/model/continuation.ts'));
  const key=randomBytes(32), aiKey=keyFile('restore.key',key);
  const op={ownerId:7,jobId:'job',sessionId:'session'};
  const turn={role:'solver',goal:'solve',mode:'native',reasoningBudget:'low',model:'test',
    binding:randomBytes(32).toString('hex'),retention:{continuationMs:60000}};
  const sealed=sealContinuation(key,turn,op,{history:[],pending:[]});
  assert.deepEqual(openContinuation(key,turn,op,sealed).pending,[]);
  const row={...op,...turn,expiresAt:sealed.expiresAt,value:sealed.ciphertext.toString('base64')};
  const changed=['ownerId','jobId','sessionId','binding','model','role','expiresAt'].map(k=>({...row,[k]:'different'}));
  const check=checkKeys({aiKey,continuation:[row,...changed]});
  assert.deepEqual(check.continuation,{key:'ok',checked:8,failed:7});
  for (const field of ['goal','mode','reasoningBudget'])
    assert.throws(()=>openContinuation(key,{...turn,[field]:'different'},op,sealed));
});

test('a private dataset backup authenticates its owner and revision with its separate service key', async t => {
  const {admitDataset}=require(path.join(root,'apps/backend/src/ai/ai-dataset.ts'));
  const original=process.env.HYHOJ_AI_STATE_DIR;
  const state=fs.mkdtempSync(path.join(os.tmpdir(),'synthetic-data-'));
  process.env.HYHOJ_AI_STATE_DIR=state;
  t.after(()=>{
    if(original===undefined)delete process.env.HYHOJ_AI_STATE_DIR;
    else process.env.HYHOJ_AI_STATE_DIR=original;
    fs.rmSync(state,{recursive:true,force:true});
  });
  const job={id:randomBytes(16).toString("hex"),ownerId:7,runToken:randomBytes(16).toString("hex"),
    input:{features:{datasetSeeds:1}},state:{workflow:{contract:{available:[{datasetSeeds:1}]}}}};
  let row;
  const manager={findOneBy:async()=>null,update:async()=>({affected:1}),exists:async()=>false,
    insert:async(_,record)=>{row=record;}};
  await admitDataset({transaction:(_,work)=>work(manager)},job,async()=>({id:7}));
  const item={...row,value:row.ciphertext.toString("hex")};
  const datasetKey=path.join(state,'dataset-v1.key');
  const result=checkKeys({datasetKey,dataset:[item,{...item,ownerId:9},{...item,datasetRevision:3}]});
  assert.deepEqual(result.dataset,{key:'ok',checked:3,failed:2});
  assert.equal(checkKeys({datasetKey:keyFile('wrong-service.key',randomBytes(32)),dataset:[item]}).dataset.failed,1);
  assert.equal(checkKeys({datasetKey:path.join(state,'absent'),dataset:[item]}).dataset.key,'missing');
});

test('backup verifier accepts the published digest including all data and public headers', () => {
  const {publicationDigest} = require(path.join(root, 'apps/backend/src/ai/ai-testdata-plan.ts'));
  const base = 'a'.repeat(64), type = 'Traditional', judgeInfo = {timeLimit: 10, subtasks:[{points:100}]};
  const files = ['11.in','1.in','2.in','x.hpp'].map((filename,i)=>({filename,size:i+1,
    sha256:randomBytes(32).toString('hex'),type:i===3?'AdditionalFile':'TestData'}));
  const expected = publicationDigest(base,type,judgeInfo,files);
  assert.ok(validManifest({base,type,judgeInfo,files:[...files].reverse(),expected}));
  for (const file of files)
    assert.equal(validManifest({base,type,judgeInfo,files:files.filter(item => item!==file),expected}),false);
});

test('reviewed uploads require the site key, owner and original admission instant', () => {
  const {signAiAttachment} = require(path.join(root,'apps/backend/src/ai/ai-attachment.ts'));
  const key = randomBytes(32), uuid = 'a'.repeat(36);
  const token = signAiAttachment(key,{ownerId:8,uuid,filename:'attachment.zip',size:22,expires:123});
  const request = {owner:8,admitted:123,token};
  assert.deepEqual(attachmentIdentity(key,request),{uuid,size:22});
  assert.equal(attachmentIdentity(randomBytes(32),request),null);
  assert.equal(attachmentIdentity(key,{...request,owner:1}),null);
  assert.equal(attachmentIdentity(key,{...request,admitted:124}),null);
});
