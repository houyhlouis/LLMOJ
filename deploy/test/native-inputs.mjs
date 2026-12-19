// git diff --name-status -z. Only a proven documentation-only diff can skip the matrix.
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

function documentation(file) {
  return file?.endsWith('.md') && (file.startsWith('wiki/') || /^README(?:[.-][\w.-]+)?\.md$/.test(file) ||
    file === 'THIRD_PARTY_NOTICES.md' || /^deploy\/[^/]+\.md$/.test(file) ||
    file === 'deploy/sandbox/README.md' || file === 'apps/backend/src/ai/README.md');
}

export function needsNative(diff) {
  const fields = diff.split('\0');
  if (fields.pop() !== '' || !fields.length) return true;
  for (let i = 0; i < fields.length;) {
    const status = fields[i++];
    const twoPaths = /^[RC](?:0\d\d|100)$/.test(status);
    if (!twoPaths && !['A', 'M', 'D'].includes(status)) return true;
    if (!documentation(fields[i++])) return true;
    if (twoPaths && !documentation(fields[i++])) return true;
  }
  return false;
}

// The selector runs before actions/setup-node, using the runner's preinstalled Node.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  console.log(needsNative(fs.readFileSync(0, 'utf8')));
