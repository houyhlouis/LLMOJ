import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { requiredDatabaseConfigs } from './setup-community-ci.mjs';

// Each Native runner requires every case below by name. Only the descriptor-limit fixture can skip.
export const NATIVE_SUITES = [
  { file: 'packages/simple-sandbox/test/cgroup-events.test.mjs',
    requiredCases: ['required native: the cgroup waiter closes its poll descriptor on success and on a malformed event file'] },
  { file: 'packages/simple-sandbox/test/io-redirection.test.mjs',
    requiredCases: ['closing stdio delivers pipe EOF before process exit while extra FDs survive'] },
  { file: 'apps/judge/native/builtin_checkers/smoke-test.mjs', minimumCases: 21, requiredCases: [
    'integers: matching output receives full credit', 'integers: a different number receives wrong answer',
    'invalid checker arguments receive a usage error',
    'tokens: missing terminal newline', 'tokens: trailing spaces', 'tokens: multiple separators', 'tokens: wrapped lines',
    'tokens: leading blank lines', 'tokens: empty output', 'tokens: case folded', 'tokens: case sensitive',
    'tokens: wrong value', 'tokens: missing token', 'tokens: extra token', 'tokens: token order',
    'tokens: numeric text kept exact', 'tokens: no implicit float epsilon', 'tokens: unicode exact',
    'lines: wrapped lines differ', 'floats: explicit tolerance', 'floats: outside tolerance'
  ] },
  { file: 'apps/judge/src/checkers/builtin.test.cjs',
    requiredCases: [
      "a checker's message is what it wrote to standard error, whatever its exit status",
      "a checker that runs too long, writes too much or crashes fails the check and is reaped",
      "a process the checker left behind holding standard error doesn't keep the check waiting",
      "a checker that can't be started rejects, and nothing is signalled",
      'a batch which runs out of time mid-comparison defers exactly once to isolation',
      'checker arguments', 'required native: the checker program judges as testlib reports',
      'required native: checks leave no descriptors or processes behind',
      "required native: regeneration preserves the ordinary judge's comparison and verdicts",
      'required native: bounded comparison batches equal the isolated checker, including messages and scores'
    ],
    optionalCases: ['optional (prlimit): a check without descriptors rejects and cleans up'] },
  { file: 'apps/judge/src/checkers/score.test.cjs', requiredCases: [
    ...['domjudge', 'qduoj', 'hustoj', 'testlib', 'lemon', 'legacy'].map(name => 'custom checker process outcomes for ' + name),
    'custom checker verdicts through Traditional and SubmitAnswer submissions'
  ] },
  { file: 'apps/judge/src/task/submission/testcaseResources.test.cjs', requiredCases: [
    ...['012', '021', '102', '120', '201', '210'].map(order =>
      'cached fractional checker scores finishing in order ' + order + ' give exactly 52.5 and round to 53'),
    'seeded Interaction and Communication preserve ordinary verdicts, scores and exact messages',
    'random completion orders and cache hits agree with an independent fixed-point decimal calculation',
    'automatic shares and weighted products distinguish both sides of a half without epsilon',
    'a positive product below binary64 range still runs later cases and unlocks dependents'
  ] },
  { file: 'apps/judge/src/architecture.test.cjs', requiredCases: [
    'x64 judges build C and C++ for 64 and 32 bits', 'x64 judges pass their architecture to GCC and Clang',
    'arm64 judges build C and C++ for 64 bits', 'arm64 judges pass their architecture to GCC and Clang',
    'arm64 judges refuse 32-bit programs with a message for the submitter'
  ] },
  { file: 'packages/simple-sandbox/demo/demo.js', delegatedDirectory: '.',
    requiredCases: ['the delegated cgroup v2 sandbox demo completes and releases its cgroups'] },
  { file: 'apps/judge/test/launcher-server.root.cjs', delegatedDirectory: 'apps/judge', preload: '@swc-node/register',
    requiredCases: [
      'a program runs as the sandbox user; what it made in writable directories is given back to the judge',
      'read-only directories are made readable, not given away', "passed descriptors arrive at the judge's numbers",
      "a program's links, pipes and unreadable files: never followed, and the judge can remove everything",
      "mounts outside the judge's directories, writable read-only ones, links and paths are refused",
      'stopping and the time limit end a program', 'a sample file of a local AI job opens read-only, through no link'
    ] }
];

// These files have test names or live under a test directory. Keep their other entry point or purpose visible.
export const SUITE_EXCLUSIONS = {
  'apps/backend/src/ai/ai-browser.test.mjs': 'Host acceptance with Playwright, a disposable backend, a fixture user and a mock provider.',
  'apps/backend/src/ai/ai-integration.test.mjs': 'Host acceptance with a disposable backend, database, sandbox runner and mock provider.',
  'apps/backend/src/ai/ai-lifecycle.test.mjs': 'Host acceptance using the disposable AI integration fixture and its completed job.',
  'apps/backend/src/ai/ai-job-faults.fixture.cjs': 'The job that the fault matrix stops at each durable step, in a process of its own.',
  'apps/backend/src/ai/ai-import-benchmark.fixture.cjs': 'Shared offline import and complete authoring probes used by the workflow and benchmark suites.',
  'apps/backend/src/ai/ai-job-graph.fixture.cjs': 'A scripted provider, judge and site for the suites of the AI job engine.',
  'apps/backend/src/ai/ai-job-sql.fixture.cjs': 'The job tables on SQLite, for runs without a disposable MariaDB.',
  'apps/backend/src/ai/ai-completion.fixture.cjs': 'Nest context for local and cross-process completion tests.',
  'apps/backend/src/ai/ai-runner-contract.fixture.cjs': 'Runner with isolated native adapters for contract and physical invocation tests.',
  'apps/backend/src/ai/ai-solution.fixture.cjs': 'Solution workflow, scripted turns and isolated stores shared by the solution and T2 tests.',
  'apps/backend/src/ai/ai-goals.fixture.cjs': 'Shared admission, session and execution fixtures for verification and protocol goals.',
  'apps/backend/src/ai/ai-url-authoring.fixture.cjs': 'Shared server, reader and problem stand-ins for importing a problem by its link.',
  'apps/backend/src/ai/ai-protocol-native.fixture.cjs': 'Isolated compiler and process adapters used by the protocol suites.',
  'apps/backend/src/ai/ai-prompt-replay.fixture.cjs': 'Versioned offline workflow recorder shared by the prompt and retry suites.',
  'apps/backend/src/ai/ai-attachment.fixture.cjs': 'Signed upload and storage fixture for attachment review and registration tests.',
  'apps/backend/src/file/deletion-fixture.cjs': 'Shared SQL and object storage doubles for file and lease recovery checks.',
  'apps/backend/src/archive/zip.fixture.cjs': 'Local ZIP writer for safe archive extraction, import and package tests.',
  'apps/backend/src/ai/ai-commit.fixture.cjs': 'In-memory dependencies imported by the AI commit suites.',
  'apps/backend/src/ai/ai-fixture-utils.mjs': 'Shared fixture configuration for the AI host acceptance scripts.',
  'apps/backend/src/ai/ai-quality.fixture.cjs': 'Synthetic receipts for the AI quality suites.',
  'apps/backend/src/ai/ai-transfer-validation.fixture.cjs': 'Shared validation, evidence and repair checks for team copies and portable problem packages.',
  'apps/backend/src/ai/ai-transfer.fixture.cjs': 'Measured storage fixture shared by promotion tests and the transfer benchmark.',
  'apps/backend/src/ai/ai-quality-integration.fixture.mjs': 'Shared sample programs and model responses tested by ai-quality-integration.fixture.test.cjs.',
  'apps/backend/test/ai-calibration-evaluation.cjs': 'Offline dated calibration evaluation, also exercised by the rating suite.',
  'apps/backend/test/integration-client.mjs': 'Disposable backend client for the AI host acceptance scripts.',
  'apps/backend/test/archive-upload-fixture.cjs': 'Archive storage and session fixtures shared by the upload and MinIO suites.',
  'apps/backend/test/temporary-redis.cjs': 'Redis fixture started and stopped by its consuming suites.',
  'apps/judge/src/task/ai-execution/ai-execution-worker.fixture.cjs': 'Worker dependencies supplied by the AI execution tests.',
  'apps/judge/native/builtin_checkers/smoke-test.mjs': 'The Native CI job runs this entry point against the compiled checker on both architectures.',
  'apps/judge/native/builtin_checkers/tokens.test.mjs': 'Imported by the native checker smoke test after the checker is built.',
  'apps/judge/test/launcher-server.root.cjs': 'The Native CI job runs this launcher test as root with delegated cgroups.',
  'apps/judge/test/launcher-fixture.c': 'Helper executable compiled by launcher-server.root.cjs.',
  'apps/judge/self-test.mjs': 'Judge host acceptance using the installed launcher, language toolchains and judge configuration.',
  'deploy/sandbox/self-test.sh': 'Starts the installed judge self-test in a root systemd unit with delegated cgroups.',
  'deploy/sandbox/smoke-test-host.sh': 'Probes installed rootfs toolchains during build and staging.',
  'deploy/test/fixtures/legacy-service-worker.js': 'Browser fixture served by service-worker-retirement.test.mjs.',
  'deploy/test/run-tests.mjs': 'Repository test runner.',
  'deploy/test/native-inputs.mjs': 'Selects the Native matrix from the NUL-delimited Git change list.',
  'deploy/test/build-minio.sh': 'Builds the installer MinIO executable for the Code job.',
  'deploy/test/with-service-fixture.py': 'Runs a command on a new disposable MariaDB socket.',
  'deploy/test/upgrade-audited.mjs': 'Audited historical metadata and clone checks used by upgrade-migration.integration.mjs.',
  'deploy/test/setup-community-ci.mjs': 'Provisions the disposable MariaDB service for CI.',
  'deploy/test/suite-inventory.mjs': 'Suite registration and CI service checks used by the runner.',
  'deploy/test/suite-report.mjs': 'Collects case counts and skip reasons for the runner summary.',
  'deploy/test/suite-process.mjs': 'Owns suite timeouts and cancellation before the runner collects evidence.',
  'deploy/test/suite-process.py': 'Linux child subreaper for a single test command and its descendants.',
  'deploy/test/node-test-report.mjs': 'Secondary reporter entry point for previously recorded commands.',
  'deploy/test/node-test-preload.cjs': 'Observes the owning Node TestsStream without changing reporter options or script arguments.',
  'deploy/test/node-test-worker.mjs': 'File-worker import entry point for previously recorded commands.',
  'deploy/test/unittest-report.py': 'Emits unittest method, subtest and fixture outcomes for the runner.',
  'infra/sandbox-rootfs/arm64/smoke-test.sh': 'Build and staging acceptance inside the arm64 rootfs.',
  'infra/sandbox-rootfs/smoke-test.sh': 'Build and staging acceptance inside the amd64 rootfs.',
  'packages/frontend/test/helpers/chrome.cjs': 'Headless Chrome driver shared by the frontend browser suites.',
  'packages/frontend/test/helpers/phone-site.cjs': 'Phone-sized pages and stubbed API used by the phone layout browser suite.',
  'packages/frontend/test/helpers/site-tab.cjs': 'A browser tab of the built site: layout measurements, touch, mouse and typing, shared by the browser suites.',
  'packages/frontend/test/helpers/statement-modules.cjs': "The statement editor's modules without their page, loaded for the suites of their rules.",
  'packages/frontend/test/helpers/statement-server.cjs': 'Model of the statement routes used by the statement editor browser suite.',
  'packages/frontend/test/helpers/component-harness.cjs': 'Component loader shared by the frontend suites.',
  'packages/frontend/test/helpers/transport.cjs': 'The API clients over a mocked HTTP client, shared by the frontend suites.',
  'packages/simple-sandbox/demo/demo.js': 'The Native CI job runs the sandbox demo as root with delegated cgroups.',
  'packages/simple-sandbox/demo/fixture.c': 'Helper executable compiled by the sandbox demo.',
  'packages/simple-sandbox/test/cgroup-events.cc': 'C++ probe compiled and run by cgroup-events.test.mjs.',
  'packages/simple-sandbox/test/io-redirection.cc': 'C++ probe compiled and run by io-redirection.test.mjs.',
  'packages/simple-sandbox/test/io-redirection.test.mjs': 'The Native CI job supplies g++ and libfmt for this compiled probe.'
};

// Installed packages, compiler output and caches can contain their own suites or copies of ours.
const generatedDirectories = new Set(['node_modules', '.pnpm-store', 'dist', 'build', 'lib', 'coverage', '__pycache__', '.cache', '.git']);
// Local installation, account and tool state, exports, and the bundled testlib sources are outside the inventory.
const localDirectories = new Set(['runtime', 'data', 'backups', 'logs', 'cache', 'public', 'release', 'config', '.dev-stack',
  '.aws', '.gnupg', '.ssh', '.codex', '.agents', 'deploy/verification', 'deploy/noi', 'deploy/september20', 'deploy/rootfs',
  'apps/judge/vendor']);

function isSuiteCandidate(relative) {
  const name = path.posix.basename(relative);
  if (/\.(?:test|spec|root|integration)\.[^.]+$/.test(name)) return true;
  if (/^test_.+\.py$|_test\.py$/.test(name)) return true;
  if (!/\.(?:[cm]?[jt]sx?|py|sh|c|cc|cpp)$/.test(name)) return false;
  return relative === 'packages/simple-sandbox/demo/demo.js' || /(?:^|\/)(?:tests?|__tests__)\//.test(relative) ||
    /(?:^|[.-])(?:self-test|smoke-test|fixture)(?:[.-]|$)/.test(name);
}

function discoverSuites(root) {
  const files = [];
  function directoryIgnored(name) {
    return generatedDirectories.has(name) || name.startsWith('dist-');
  }
  // In a checkout use Git's tracked and untracked source inventory. This includes new suites under hidden
  // source directories while respecting local ignore rules for private working files and release evidence.
  if (fs.existsSync(path.join(root, '.git'))) {
    const listing = execFileSync('git', ['-C', root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--',
      ...Array.from(localDirectories, directory => ':(top,exclude)' + directory)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    for (const file of listing.split('\0')) {
      if (!isSuiteCandidate(file) || file.split('/').slice(0, -1).some(directoryIgnored)) continue;
      // A locally deleted tracked file is absent from the working tree and must not satisfy a selector.
      const stat = fs.lstatSync(path.join(root, file), { throwIfNoEntry: false });
      if (stat?.isSymbolicLink()) throw new Error(`Test file must be a regular file: ${file}`);
      if (stat?.isFile()) files.push(file);
    }
    return files.sort();
  }
  // An extracted source archive has no Git metadata. Walk the same source paths directly.
  function visit(directory) {
    for (const entry of fs.readdirSync(path.join(root, directory), { withFileTypes: true })) {
      const relative = path.posix.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (directoryIgnored(entry.name) || localDirectories.has(relative)) continue;
        visit(relative);
      } else if (isSuiteCandidate(relative)) {
        if (entry.isSymbolicLink()) throw new Error(`Test file must be a regular file: ${relative}`);
        if (entry.isFile()) files.push(relative);
      }
    }
  }
  visit('');
  return files.sort();
}

// Resolve the same selectors that supply the actual execution plan. Count every match, even within a group.
export function validateSuiteInventory(root, groups, exclusions = SUITE_EXCLUSIONS) {
  const files = discoverSuites(root);
  const owners = new Map(files.map(file => [file, []]));
  const expanded = {};
  const errors = [];
  for (const [group, selectors] of Object.entries(groups)) {
    const selected = [];
    for (const selector of selectors) {
      const matches = files.filter(file => path.posix.matchesGlob(file, selector));
      if (!matches.length) errors.push(`${group} selector matches no suite: ${selector}`);
      for (const file of matches) {
        owners.get(file).push(group);
        selected.push(file);
      }
    }
    expanded[group] = selected.sort();
  }
  for (const [file, reason] of Object.entries(exclusions)) {
    if (typeof reason !== 'string' || !reason.trim()) errors.push(`Exclusion needs a reason: ${file}`);
    if (!owners.has(file)) errors.push(`Excluded file not found in the inventory: ${file}`);
    else owners.get(file).push('excluded');
  }
  for (const [file, matches] of owners) {
    if (!matches.length) errors.push(`Unregistered test file: ${file}`);
    if (matches.length > 1) errors.push(`Multiple registrations for ${file}: ${matches.join(', ')}`);
  }
  if (errors.length) throw new Error(errors.join('\n'));
  return expanded;
}

export function missingRequiredServices(groups, env = process.env) {
  const missing = requiredDatabaseConfigs(groups).filter(name => !env[name]?.trim());
  if (groups.includes('backend') && spawnSync('redis-server', ['--version'], { env, stdio: 'ignore' }).status !== 0)
    missing.push('redis-server');
  if (groups.includes('backend') && !env.LLMOJ_REGISTRATION_TEST_DATABASE?.trim())
    missing.push('LLMOJ_REGISTRATION_TEST_DATABASE');
  if (groups.includes('deploy') && !env.LIBREOJ_ADMIN_TEST_SOCKET?.trim()) missing.push('LIBREOJ_ADMIN_TEST_SOCKET');
  if (groups.some(group => group === 'backend' || group === 'deploy')) {
    try {
      const binary = env.LLMOJ_MINIO_BINARY;
      if (!path.isAbsolute(binary) || !fs.statSync(binary).isFile()) throw new Error();
      fs.accessSync(binary, fs.constants.X_OK);
    } catch { missing.push('LLMOJ_MINIO_BINARY'); }
  }
  return missing;
}
