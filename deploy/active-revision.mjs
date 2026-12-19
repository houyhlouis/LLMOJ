#!/usr/bin/env node
// Run on the web server (role web or all). Source provenance stays in this local operator command.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { isIP } from 'node:net';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { artifactIdentity, frontendBuildIdentity } from '../apps/backend/src/health/artifact-identity.ts';
import { readReleaseManifest, releaseManifestBinding, verifyArtifact } from '../apps/backend/src/health/release-provenance.ts';
import { judgeProgramDigest } from '../apps/judge/src/judge-program.ts';
import { treeDigest } from './release-manifest.mjs';

async function runningIdentity(root) {
  const load = createRequire(path.join(root, 'apps/backend/package.json'));
  const { server } = load('js-yaml').load(fs.readFileSync(path.join(root, 'config/backend.yaml'), 'utf8'));
  const host = { '0.0.0.0': '127.0.0.1', '::': '::1' }[server.hostname] || server.hostname;
  if (!isIP(host) || !Number.isInteger(server.port)) throw new Error('server address unavailable');
  const address = isIP(host) === 6 ? '[' + host + ']' : host;
  const response = await fetch('http://' + address + ':' + server.port + '/api/health/identity',
    { redirect: 'error', signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error('identity unavailable');
  return response.json();
}

const unknown = reason => ({ status: 'unknown', reason, commit: null, treeSha256: null, backendSha256: null,
  judgeProgramSha256: null });

async function checkPublishedFiles(directory) {
  const { files } = JSON.parse(fs.readFileSync(path.join(directory, 'offline-manifest.json'), 'utf8'));
  if (!Array.isArray(files) || !files.length) return false;
  for (const entry of files) {
    const file = path.resolve(directory, entry.path);
    if (!file.startsWith(directory + path.sep) || fs.realpathSync(file) !== file) return false;
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size !== entry.size) return false;
    const hash = createHash('sha256');
    for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
    if (hash.digest('hex') !== entry.sha256) return false;
  }
  return true;
}

export async function activeRevision(root, identity = runningIdentity) {
  const { manifest, reason } = readReleaseManifest(root);
  if (!manifest) return unknown(reason);
  if (manifest.source.kind === 'dirty') return unknown('locally_modified');
  if (!manifest.source.commit) return unknown('unverifiable_source');
  try {
    if (treeDigest(root) !== manifest.source.treeSha256) return unknown('locally_modified');
    const backend = artifactIdentity(path.join(root, 'apps/backend/dist'));
    const directory = fs.realpathSync(path.join(root, 'public'));
    const frontend = frontendBuildIdentity(directory);
    if (!backend.sha256 || !frontend.sha256) return unknown('unverifiable_artifacts');
    const matches = (value, expected) => verifyArtifact(value, expected, manifest.source).status === 'verified';
    if (!matches(backend.sha256, manifest.artifacts.backend) || !matches(frontend.sha256, manifest.artifacts.frontend)
        || (manifest.artifacts.judgeProgram && judgeProgramDigest(root) !== manifest.artifacts.judgeProgram)
        || !await checkPublishedFiles(directory))
      return unknown('manifest_mismatch');
    const live = await identity(root);
    if (!live?.backend?.sha256 || !live?.frontend?.sha256 || !live.backend.releaseBindingSha256)
      return unknown('unverifiable_running_backend');
    if (live.backend.sha256 !== backend.sha256 || live.frontend.sha256 !== frontend.sha256
        || live.backend.releaseBindingSha256 !== releaseManifestBinding(manifest))
      return unknown('running_release_mismatch');
    if (JSON.stringify(readReleaseManifest(root).manifest) !== JSON.stringify(manifest))
      return unknown('release_changed_during_verification');
    return { status: 'verified', reason: null, commit: manifest.source.commit, treeSha256: manifest.source.treeSha256,
      backendSha256: backend.sha256, judgeProgramSha256: manifest.artifacts.judgeProgram };
  } catch {
    return unknown('unverifiable');
  }
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: { json: { type: 'boolean' }, prefix: { type: 'string' } } });
    const root = path.resolve(values.prefix || fileURLToPath(new URL('..', import.meta.url)));
    const result = await activeRevision(root);
    console.log(values.json ? JSON.stringify(result) : result.status === 'verified'
      ? 'commit ' + result.commit + '\nsource tree SHA-256 ' + result.treeSha256 + '\nbackend SHA-256 ' + result.backendSha256
      : 'unknown (' + result.reason + ')');
    process.exitCode = result.status === 'verified' ? 0 : 1;
  } catch {
    console.error('Usage: node deploy/active-revision.mjs [--prefix DIRECTORY] [--json]');
    process.exitCode = 2;
  }
}
