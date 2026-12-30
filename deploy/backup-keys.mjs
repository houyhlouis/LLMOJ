#!/usr/bin/env node
// Checks that a backup's key files decrypt the encrypted values saved in its database: users' AI settings
// (data/ai/master.key) and authenticator secrets (data/ai/two-factor.key). Neither a key nor a value is printed.
// Used by verify-backup.py. Input on stdin, as JSON:
//   { "aiKey": path, "twoFactorKey": path, "ai": [value], "twoFactor": [{ "userId": number, "value": string }] }
// Output on stdout, as JSON: { "ai": { "key", "checked", "failed" }, "twoFactor": { ... } } where "key" is
// "ok", "missing" or "invalid".
import fs from 'node:fs';
import { createDecipheriv, createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';

/** The 32-byte key in `file`, or the reason it can't be used. */
export function readKey(file) {
  let key;
  try {
    const info = fs.lstatSync(file);
    if (!info.isFile() || info.nlink !== 1 || info.size !== 32) return 'invalid';
    key = fs.readFileSync(file);
  } catch (error) {
    return error.code === 'ENOENT' ? 'missing' : 'invalid';
  }
  return key.length === 32 ? key : 'invalid';
}

function decrypts(key, iv, tag, ciphertext, aad) {
  try {
    if (iv.length !== 12 || tag.length !== 16 || !ciphertext.length) return false;
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    if (aad) decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    Buffer.concat([decipher.update(ciphertext), decipher.final()]).fill(0);
    return true;
  } catch {
    return false;
  }
}

/** As `decryptAiConfiguration` in apps/backend/src/ai/ai-crypto.ts: iv.tag.ciphertext in base64. */
export function decryptsAiConfiguration(key, value) {
  const parts = String(value).replace(/^models1:/, '').split('.');
  if (parts.length !== 3) return false;
  const [iv, tag, ciphertext] = parts.map(part => Buffer.from(part, 'base64'));
  // The backend refuses anything but canonical base64
  if ([iv, tag, ciphertext].some((decoded, index) => decoded.toString('base64') !== parts[index])) return false;
  return decrypts(key, iv, tag, ciphertext);
}

/** As `decryptSecret` in apps/backend/src/auth/two-factor/two-factor.service.ts: v1.iv.tag.ciphertext in base64url. */
export function decryptsTwoFactorSecret(key, userId, value) {
  const [version, ...parts] = String(value).split('.');
  if (version !== 'v1' || parts.length !== 3) return false;
  const [iv, tag, ciphertext] = parts.map(part => Buffer.from(part, 'base64url'));
  return decrypts(key, iv, tag, ciphertext, Buffer.from(`user_two_factor:${userId}`));
}

export function decryptsDataset(key, row) {
  if (row.policyVersion !== 1 || row.keyVersion !== 1 || !/^[0-9a-f]{120}$/i.test(row.value)) return false;
  const bytes = Buffer.from(row.value, 'hex');
  const aad = Buffer.concat(['llmoj.root', row.keyVersion, row.ownerId, row.jobId, row.datasetRevision, row.id, row.policyVersion]
    .map(value => {
      const part = Buffer.from(String(value));
      const length = Buffer.alloc(4);
      length.writeUInt32BE(part.length);
      return Buffer.concat([length, part]);
    }));
  return decrypts(key, bytes.subarray(0, 12), bytes.subarray(12, 28), bytes.subarray(28), aad);
}

// Authenticate the original associated data, including goal, mode and reasoning,
// and compare the durable side of that binding to the owning session.
export function decryptsContinuation(master, row) {
  try {
    const bytes = Buffer.from(row.value, 'base64');
    if (!bytes.subarray(0,8).equals(Buffer.from('LLMOJ-C1'))) return false;
    const end = 12 + bytes.readUInt32BE(8);
    const aad = bytes.subarray(12,end);
    const data = JSON.parse(aad.toString());
    if (data.length !== 11 || data[0] !== 1 || data[1] !== row.ownerId || data[2] !== row.jobId ||
        data[3] !== row.sessionId || data[4] !== row.binding || data[5] !== row.model ||
        data[7] !== row.role || data[10] !== row.expiresAt || bytes.length > end + 4194304 + 28) return false;
    const key = createHmac('sha256',master).update('llmoj/model-continuation/v1').digest();
    try {
      return decrypts(key,bytes.subarray(end,end+12),bytes.subarray(end+12,end+28),bytes.subarray(end+28),aad);
    } finally { key.fill(0); }
  } catch { return false; }
}

export function checkKeys(request) {
  const result = {};
  for (const [name, file, values, check] of [
    ...(request.continuation ? [['continuation', request.aiKey, request.continuation, decryptsContinuation]] : []),
    ...(request.dataset ? [['dataset', request.datasetKey, request.dataset, decryptsDataset]] : []),
    ['ai', request.aiKey, request.ai ?? [], (key, value) => decryptsAiConfiguration(key, value)],
    ['twoFactor', request.twoFactorKey, request.twoFactor ?? [], (key, item) => decryptsTwoFactorSecret(key, item.userId, item.value)]
  ]) {
    const key = readKey(file);
    if (typeof key === 'string') {
      result[name] = { key, checked: values.length, failed: values.length };
      continue;
    }
    const failed = values.filter(value => !check(key, value)).length;
    key.fill(0);
    result[name] = { key: 'ok', checked: values.length, failed };
  }
  return result;
}

// The restore utility can run without a built backend. Keep this wire digest
// compatible with publicationDigest, including numeric testcase filename order.
function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object')
    return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
  return JSON.stringify(value);
}
const digest = value => createHash('sha256').update(canonical(value)).digest('hex');
function compare(a, b) {
  const left = a.match(/[0-9]+/g) || [], right = b.match(/[0-9]+/g) || [];
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    const x = BigInt(left[i]), y = BigInt(right[i]);
    if (x !== y) return x < y ? -1 : 1;
  }
  return left.length - right.length || (a < b ? -1 : Number(a > b));
}
export function validManifest({ base, type, judgeInfo, files, expected }) {
  if (!files.length || files.some(f => !['TestData','AdditionalFile'].includes(f.type) ||
      !Number.isSafeInteger(f.size) || f.size < 0 || !/^[0-9a-f]{64}$/.test(f.sha256))) return false;
  const testData = files.filter(f => f.type === 'TestData')
    .map(({filename,size,sha256}) => ({filename,size,sha256})).sort((a,b) => compare(a.filename,b.filename));
  const headers = files.filter(f => f.type === 'AdditionalFile')
    .map(f => [f.filename,f.size,f.sha256]).sort((a,b) => compare(a[0],b[0]));
  return digest({version:1,base,data:digest({type,judgeInfo,testData}),headers}) === expected;
}

// Validate a pending import without returning the token, filename or key.
export function attachmentIdentity(key, {token, owner, admitted}) {
  const [payload, signature, ...rest] = token.split('.');
  if (rest.length || !signature || !payload || token.length > 4096) return null;
  const expected = createHmac('sha256', key).update('hyhoj-ai-attachment-v1:' + payload).digest();
  const actual = Buffer.from(signature,'base64url');
  if (expected.length !== actual.length || !timingSafeEqual(expected,actual)) return null;
  const value = JSON.parse(Buffer.from(payload,'base64url').toString());
  if (value.ownerId !== owner || !Number.isSafeInteger(value.expires) || value.expires < admitted ||
      !Number.isSafeInteger(value.size) || value.size < 22 || value.size > 67108864) return null;
  return {uuid:value.uuid,size:value.size};
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const input = JSON.parse(fs.readFileSync(0, 'utf8'));
    if (input.attachment) {
      const key = readKey(input.aiKey);
      try {
        console.log(JSON.stringify({identity: typeof key === 'string' ? null : attachmentIdentity(key,input.attachment)}));
      } finally {
        if (typeof key !== 'string') key.fill(0);
      }
    } else console.log(JSON.stringify(input.manifests ? { valid: input.manifests.map(validManifest) } : checkKeys(input)));
  } catch {
    console.error(JSON.stringify({ error: 'KEY_CHECK_FAILED' }));
    process.exit(1);
  }
}
