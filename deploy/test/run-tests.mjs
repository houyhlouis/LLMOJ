#!/usr/bin/env node
/**
 * Checks the complete source inventory before running the requested groups.
 *
 *   node deploy/test/run-tests.mjs [--ci] [GROUP...]      (groups: ai judge backend frontend deploy wiki)
 *   node deploy/test/run-tests.mjs --ci native            (built binaries and delegated systemd units)
 * JSON reports go to LLMOJ_TEST_REPORT_DIR or deploy/verification/test-runs/.
 *
 * CI requires its provisioned MariaDB fixtures, redis-server and root for the groups that use them.
 * Local runs report missing prerequisites alongside the affected cases.
 * - MariaDB: the *_TEST_DB_CONFIG variables naming disposable databases (see README-DEVELOPMENT.md);
 * - redis-server, for the judge queue and Redis suites;
 * - root (or passwordless sudo), for the deploy suites' cases that create accounts, mount or run services;
 *   set LLMOJ_TEST_NO_SUDO=1 to forbid even probing sudo in restricted test environments;
 * - Chrome or Chromium, for the service worker test: LLMOJ_TEST_CHROME, or google-chrome or chromium on PATH;
 * - MinIO (LLMOJ_MINIO_BINARY, or an installation's runtime/minio), for the upload sealing test and the backup
 *   verifier's content check.
 * Building the backend first (`pnpm build`) is needed by the schema and API contract suites.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { NATIVE_SUITES, validateSuiteInventory, missingRequiredServices } from './suite-inventory.mjs';
import { nodeOptionWords, reportContext, runSuite, writeGroupReport } from './suite-report.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const BACKEND_SUITES = [
  'apps/backend/src/access/access-permissions.test.cjs', 'apps/backend/src/config/config-privacy.test.cjs',
  'apps/backend/src/group/group-discussion-counts.mariadb.test.cjs', 'apps/backend/src/problem-type/common/checker.test.cjs',
  'apps/backend/src/problem-type/judge-info-defaults.test.cjs',
  'apps/backend/src/access/capability-cache.test.cjs', 'apps/backend/src/access/route-access.test.cjs',
  'apps/backend/src/access/page-reads.test.cjs',
  'apps/backend/src/access/permission-matrix.mariadb.test.cjs', 'apps/backend/src/discussion/*.test.cjs',
  'apps/backend/src/team/*.test.cjs', 'apps/backend/src/hack/*.test.cjs', 'apps/backend/src/self-eval/*.test.cjs',
  'apps/backend/src/submission/submission-progress.test.cjs', 'apps/backend/src/submission/submission-fake.mariadb.test.cjs',
  'apps/backend/src/submission/submission-delete.mariadb.test.cjs',
  'apps/backend/src/problem/problem-lifecycle*.test.cjs', 'apps/backend/src/submission/submission-operation*.test.cjs',
  'apps/backend/src/submission/submission-statistics-cache.mariadb.test.cjs',
  'apps/backend/src/submission/submission-data-version.mariadb.test.cjs', 'apps/backend/src/file/file-upload-security.test.cjs',
  'apps/backend/src/submission/submission-visibility.test.cjs', 'apps/backend/src/submission/submission-visibility.mariadb.test.cjs',
  'apps/backend/src/user/user-narrow-writes.test.cjs', 'apps/backend/src/user/user-narrow-writes.mariadb.test.cjs',
  'apps/backend/src/event-report/*.test.cjs', 'apps/backend/src/cluster/cluster.service.test.cjs',
  'apps/backend/src/contest/*.test.cjs', 'apps/backend/src/problem/problem-statement*.test.cjs',
  'apps/backend/src/problem/problem-batch-reads.test.cjs', 'apps/backend/src/problem/problem-boundaries.test.cjs',
  'apps/backend/src/problem/problem-package*.test.cjs',
  'apps/backend/src/problem/problem-archive-plan*.test.cjs', 'apps/backend/src/problem/problem-archive-upload*.test.cjs',
  'apps/backend/src/problem/problem-mutations.mariadb.test.cjs', 'apps/backend/src/problem/problem-judge-info-cache.mariadb.test.cjs',
  'apps/backend/src/judge/*.test.cjs',
  'apps/backend/src/submission/submission-priority.test.cjs', 'apps/backend/src/submission/submission-boundaries.test.cjs',
  'apps/backend/src/auth/*.test.cjs', 'apps/backend/src/site-management/*.test.cjs', 'apps/backend/src/database/*.test.cjs',
  'apps/backend/src/study-list/*.test.cjs', 'apps/backend/src/auth/two-factor/*.test.cjs', 'apps/backend/src/health/*.test.cjs',
  'apps/backend/src/common/*.test.cjs', 'apps/backend/src/metrics/*.test.cjs',
  'apps/backend/src/redis/generation-cache.test.cjs', 'apps/backend/src/redis/redis-connections.test.cjs',
  'apps/backend/src/redis/read-write-lock.test.cjs', 'apps/backend/src/redis/lock-lifecycle.test.cjs',
  'apps/backend/src/redis/lock-pause.test.cjs', 'apps/backend/src/redis/lock-lease.mariadb.test.cjs',
  'apps/backend/src/redis/lock-caller-recovery.test.cjs',
  'apps/backend/src/file/file-maintenance.test.cjs', 'apps/backend/src/file/file-content-hash.test.cjs',
  'apps/backend/src/file/file-sealing.minio.test.cjs',
  'apps/backend/src/archive/*.test.cjs', 'apps/backend/src/statement-export/*.test.cjs'
];

const JUDGE_SUITES = [
  'apps/judge/src/systemInfo.test.cjs', 'apps/judge/test/audit-regressions.cjs', 'apps/judge/test/submit-answer-ownership.cjs',
  'apps/judge/src/aiProtocolDiagnostics.test.cjs',
  'apps/judge/src/aiQuality.test.cjs', 'apps/judge/src/aiEvidence.test.cjs', 'apps/judge/src/aiProfile.test.cjs',
  'apps/judge/src/aiCheckpoint.test.cjs', 'apps/judge/src/aiReceipts.test.cjs', 'apps/judge/src/cancelScope.test.cjs',
  'apps/judge/src/aiSamples.test.cjs',
  'apps/judge/src/task/hack/hack.test.cjs',
  'apps/judge/src/task/self-eval/self-eval.test.cjs',
  'apps/judge/src/rpc.test.cjs', 'apps/judge/src/executionScheduler.test.cjs', 'apps/judge/src/selfTestConfig.test.cjs',
  'apps/judge/src/fileContent.test.cjs', 'apps/judge/src/task/ai-execution/ai-execution.test.cjs',
  'apps/judge/src/launcher/policy.test.cjs', 'apps/judge/src/checkers/builtin.test.cjs',
  'apps/judge/src/checkers/score.test.cjs', 'apps/judge/src/task/submission/submissionFile.test.cjs',
  'apps/judge/src/task/submission/testcaseResources.test.cjs', 'apps/judge/src/architecture.test.cjs',
  'packages/simple-sandbox/test/sandbox-process.test.cjs', 'packages/simple-sandbox/test/cgroup-events.test.mjs'
];

// CI runs each portable suite as the runner account and each ci-as-root suite on the disposable VM.
// Individual tests report missing optional prerequisites. Host acceptance requires a separately prepared fixture.
const portable = reason => ({ group: 'deploy', classification: 'portable', reason });
const asRoot = reason => ({ group: 'deploy', classification: 'ci-as-root', reason });
const wiki = reason => ({ group: 'wiki', classification: 'portable', reason });

const DEPLOYMENT_SUITES = {
  'deploy/test/admin-output.test.py': portable('Exercises Node output through a temporary file and a POSIX pseudo-terminal.'),
  'deploy/test/backup.test.py': portable('Archives a temporary tree with a substitute systemctl and a private GPG keyring.'),
  'deploy/test/community-runtime-upgrade.test.py': asRoot('Uses root-owned upgrade fixtures and a simulated service manager.'),
  'deploy/test/community-upgrade.test.py': asRoot('Checks ownership of the temporary upgrade tree and simulates SQL and services.'),
  'deploy/test/docker-support.test.py': portable('Checks package sources and daemon settings in temporary files; dockerd can validate the configuration when installed.'),
  'deploy/test/doctor.test.py': portable('Uses a simulated installation and exercises the refusal to run without root.'),
  'deploy/test/github-entry.test.py': portable('Substitutes curl and serves its commit and archive from local fixtures.'),
  'deploy/test/initialize-mariadb.test.py': portable('Simulates MariaDB bootstrap, account ownership and subprocesses; uses a private Unix socket for cleanup.'),
  'deploy/test/install-flow.test.py': portable('Exercises installer shell fragments with substitute commands.'),
  'deploy/test/install-network.test.py': asRoot('Writes temporary configuration owned by service accounts and checks it with nginx on loopback.'),
  'deploy/test/install-support.test.py': asRoot('Runs installer plan and AppArmor fixtures alongside checks on root-owned private state.'),
  'deploy/test/judge-capacity.test.py': portable('Calculates slot limits from simulated CPU and memory availability.'),
  'deploy/test/judge-config.test.py': asRoot('Creates a root-owned private judge configuration and verifies its units with systemd-analyze.'),
  'deploy/test/judge-prompt.test.py': portable('Feeds scripted answers to the installer capacity prompt.'),
  'deploy/test/redis-host.test.py': portable('Simulates the package Redis service and its state.'),
  'deploy/test/resize-judge.test.py': asRoot('Checks root-owned workspaces while simulating service and mount operations.'),
  'deploy/test/sandbox-staging.test.py': asRoot('Tests archive assembly and stages a disposable chroot in a private mount namespace when available.'),
  'deploy/test/source-package.test.py': portable('Builds a source archive from the checkout and inspects it in a temporary directory.'),
  'deploy/test/upgrade.test.py': asRoot('Exercises the schema-plan comparison and health checks alongside the root-owned installation fixtures.'),
  'deploy/test/service-fixture.test.py': portable('Checks the private MariaDB directory and server identity guards.'),
  'deploy/test/verify-backup.test.py': asRoot('Checks archives and restores a private MariaDB as the mysql user; object content checks also use MinIO when installed.'),
  'deploy/test/wiki-export.test.py': wiki('Exports and compares local Markdown trees in temporary directories.'),

  'deploy/fake-migration.test.cjs': portable('Uses the MariaDB client and the disposable fake-migration database.'),
  'deploy/test/ai-import-audit.test.mjs': portable('Checks the read-only import inventory and bounded output.'),
  'deploy/test/ai-lifecycle-schema.mariadb.test.mjs': portable('Uses the disposable schema database and its isolated upgrade namespace.'),
  'deploy/test/ai-lifecycle-schema.test.mjs': portable('Validates the AI schema contract against synthetic plans and metadata.'),
  'deploy/test/release-manifest.test.mjs': portable('Checks clean, dirty and source-less builds and the GitHub release handoff.'),
  'deploy/test/qualify.test.mjs': portable('Checks judge-only corpus cases, expected verdicts, evidence and launcher isolation.'),
  'deploy/test/rehearse-site.test.mjs': portable('Exercises the guarded restore client with synthetic sessions and submissions.'),
  'deploy/test/benchmark-compare.test.mjs': portable('Checks matched capacity comparisons and measured series.'),
  'deploy/test/benchmark-ai-writes.test.mjs': portable('Measures coalesced generation progress writes with SQLite.'),
  'deploy/test/benchmark-transfers.test.mjs': portable('Checks measured sample and generated-case transfers through activation.'),
  'deploy/test/backup-keys.test.mjs': portable('Verifies temporary key files against values encrypted by the backend.'),
  'deploy/test/benchmark-load.test.mjs': portable('Measures scheduled arrivals, page requests, errors and metrics with a simulated backend.'),
  'deploy/test/benchmark-seed.test.mjs': portable('Checks the deterministic SQL fixtures and disposable database guard.'),
  'deploy/test/benchmark-strict-ioi.test.mjs': portable('Runs both scoring projections on the seeded fixture with the built backend and an in-memory SQL database.'),
  'deploy/test/bootstrap-admin.test.mjs': portable('Uses bcrypt and simulated transactions; one case requires a dedicated local administrator-test socket.'),
  'deploy/test/community-schema.mariadb.test.mjs': portable('Applies the schema contract to the disposable community database.'),
  'deploy/test/community-schema.test.mjs': portable('Checks the community schema allowlist with recorded SQL shapes.'),
  'deploy/test/judge-inventory.test.mjs': portable('Checks read-only judge inventory findings and operator exit codes.'),
  'deploy/test/job-session-state-schema.test.mjs': portable('Checks durable job admission and logout retry DDL against the compiled entities.'),
  'deploy/test/review-publication-schema.test.mjs': portable('Checks AI publication, jury rejudge and clarification entities and incremental DDL.'),
  'deploy/test/contest-rejudge-schema.test.mjs': portable('Checks the contest-rejudge entity and additive migration.'),
  'deploy/test/contest-score-schema.test.mjs': portable('Checks resumable score and publication DDL against compiled entities.'),
  'deploy/test/problem-archive-plan-schema.test.mjs': portable('Checks the problem-archive-plan entity and additive migration.'),
  'deploy/test/submission-integrity-schema.test.mjs': portable('Checks contest revisions, problem archiving, cleanup and submission receipt DDL.'),
  'deploy/test/problem-authoring-schema.test.mjs': portable('Checks the statement revision entity and additive migration.'),
  'deploy/test/site-projection-schema.test.mjs': portable('Checks active task file reference DDL and schema drift.'),
  'deploy/test/problem-archive-upload-schema.test.mjs': portable('Checks the problem-archive-upload entity and additive migration.'),
  'deploy/test/contest-virtual-schema.test.mjs': portable('Checks the compiled virtual participation entity and resumable MariaDB DDL contract.'),
  'deploy/test/dependency-audit.test.mjs': portable('Classifies synthetic audit reports and reads the repository toolchain pins.'),
  'deploy/test/ai-operation-schema.test.mjs': portable('Checks the operation and workspace tables against compiled metadata and migration rules.'),
  'deploy/test/ai-execution-schema.test.mjs': portable('Checks execution receipt DDL and existing table identities.'),
  'deploy/test/ai-measurements-schema.test.mjs': portable('Checks additive job event and provider usage DDL against built metadata.'),
  'deploy/test/dev-judge.test.mjs': portable('Checks transient judge layout, native reuse and isolated backend orchestration.'),
  'deploy/test/connected-peer.test.mjs': portable('Checks process ownership against the connected peer before authenticated writes.'),
  'deploy/test/connected-peer.integration.mjs': portable('Swaps local listeners during connection setup and checks rejected sockets receive no credentials.'),
  'deploy/test/benchmark-judge-load.test.mjs': portable('Checks concurrent AI load, queue and judge resource metrics.'),
  'deploy/benchmark/ai/final.test.mjs': portable('Checks the scripted package matrix, blind examples, bank denominators and paired intervals.'),
  'deploy/benchmark/ai/stops.test.mjs': portable('Checks stop phases, cancellation effects and latency ranks with a simulated stack.'),
  'deploy/benchmark/ai/provider.test.mjs': portable('Checks scripted responses, billing inputs and failures.'),
  'deploy/benchmark/ai/provider-http.test.mjs': portable('Exercises the scripted provider on disposable loopback endpoints.'),
  'deploy/benchmark/ai/evaluate.test.mjs': portable('Verifies installed input legality and repeated resource witnesses.'),
  'deploy/benchmark/ai/build.test.mjs': portable('Binds disposable builds to their selected checkout and runtime.'),
  'deploy/benchmark/ai/driver.test.mjs': portable('Checks frozen fixture identities and task evaluation.'),
  'deploy/benchmark/ai/solve.test.mjs': portable('Checks matched solution runs, measurements and correctness gates with scripted answers.'),
  'deploy/benchmark/ai/offline.test.cjs': portable('Replays model requests, checkpoints and execution admissions without services.'),
  'deploy/benchmark/ai/fixtures/fixtures.test.mjs': portable('Compiles and checks original program and protocol fixtures.'),
  'deploy/benchmark/ai/compare.test.mjs': portable('Checks attempt reconciliation and paired comparison statistics.'),
  'deploy/test/dev-stack.test.mjs': portable('Checks local stack configuration, port conflicts and process ownership without starting services.'),
  'deploy/test/docs-contract.test.mjs': wiki('Checks bilingual documentation against the protocol constants and the testcase allocator.'),
  'deploy/test/initialize-schema.test.mjs': portable('Checks the initializer CLI and builds the current schema in a disposable database.'),
  'deploy/test/native-inputs.test.mjs': portable('Checks native CI selection and runs the checker probes without a binary.'),
  'deploy/test/service-worker-retirement.test.mjs': {
    ...portable('Runs a headless browser against a temporary loopback site when Chrome or Chromium is available.'),
    timeout: 420000
  },
  'deploy/test/suite-inventory.test.mjs': portable('Checks registrations, exclusions and prerequisites against synthetic fixtures and the checkout.'),
  'deploy/test/suite-report.test.mjs': portable('Checks the per-suite test counts and skip reasons.'),
  'deploy/test/team-storage.test.mjs': portable('Checks the storage migration with simulated queries.'),
  'deploy/test/upgrade-migration.integration.mjs': {
    group: 'deploy', classification: 'host-acceptance', format: 'script',
    reason: 'Run with-service-fixture.py --audited migration and --baseline DUMP migration, each on a dedicated MariaDB fixture.'
  },
  'deploy/test/upgrade-registration.test.mjs': portable('Checks registration migration with simulated database metadata and rows.'),
  'deploy/test/upgrade-schema.test.mjs': portable('Checks exact SQL plans and privilege metadata against the upgrade allowlist.')
};

// The AI suites unpack ZIP archives and need 2 GiB free in TMPDIR; /tmp is often a small tmpfs
function aiTemporaryDirectory() {
  if (process.env.TMPDIR) return process.env.TMPDIR;
  const free = directory => {
    try {
      const { bavail, bsize } = fs.statfsSync(directory);
      return bavail * bsize;
    } catch {
      return 0;
    }
  };
  return free(os.tmpdir()) < 2 * 1024 ** 3 && free('/var/tmp') >= 2 * 1024 ** 3 ? '/var/tmp' : undefined;
}

const deploymentGroup = group => Object.keys(DEPLOYMENT_SUITES).filter(file => DEPLOYMENT_SUITES[file].group === group);

export const suiteGroups = {
  ai: ['apps/backend/src/ai/*.test.cjs'],
  judge: JUDGE_SUITES,
  backend: BACKEND_SUITES,
  frontend: ['packages/frontend/test/*.test.cjs'],
  deploy: deploymentGroup('deploy'),
  wiki: deploymentGroup('wiki')
};

const requiredServiceSuites = new Set([
  'apps/backend/src/auth/registration-review.mariadb.test.cjs',
  'apps/backend/src/site-management/registration-settings.mariadb.test.cjs',
  'apps/backend/src/file/file-sealing.minio.test.cjs', 'deploy/test/bootstrap-admin.test.mjs',
  'deploy/test/verify-backup.test.py'
]);

// These predate node:test and report assertions through the process exit status.
const scripts = new Set(['apps/backend/src/access/access-permissions.test.cjs', 'apps/backend/src/contest/contest-scoring.test.cjs']);

function commandFor(file, ci, format = DEPLOYMENT_SUITES[file]?.format) {
  if (file.endsWith('.py'))
    return { program: ci ? '/usr/bin/python3' : 'python3', args: ['-B', file, '-v'], format: 'python' };
  if (scripts.has(file) || format === 'script')
    return { program: process.execPath, args: [file], format: 'script' };
  // Each suite already gets its own process. Report its individual cases directly.
  return { program: process.execPath, args: ['--test', '--test-isolation=none', '--test-reporter=tap', file], format: 'tap' };
}

function nativePlan({ file, delegatedDirectory, preload, requiredCases, optionalCases = [], minimumCases = 1 }) {
  if (!requiredCases?.length) throw new Error(`Native suite has no required case names: ${file}`);
  // --test synthesizes a passing file-level case for an empty suite. Launch each entry point directly so
  // the reporter only counts cases the harness actually registered.
  const command = { program: process.execPath, args: ['--test-reporter=tap', file], format: 'tap' };
  if (delegatedDirectory) {
    const cwd = path.resolve(root, delegatedDirectory);
    command.args = ['--wait', '--pipe', '--collect', '--property=Delegate=cpu memory pids',
      '--property=DelegateSubgroup=supervisor', '--property=OOMPolicy=continue', '--setenv=LLMOJ_REQUIRE_NATIVE=1',
      '--working-directory=' + cwd, command.program, ...(preload ? ['-r', preload] : []),
      ...command.args.slice(0, -1), path.relative(cwd, path.resolve(root, file))];
    command.program = 'systemd-run';
  }
  return { group: 'native', file, ...command, minimumCases, requiredCases, optionalCases,
    asRoot: Boolean(delegatedDirectory), delegatedDirectory };
}

export function nativeEvidenceError(suite, result, filtered = false) {
  if (!result.countsComplete || (!filtered && !(result.executed >= suite.minimumCases)))
    return `Expected complete native results for at least ${suite.minimumCases} cases, got ${result.executed} executed`;
  if (result.executedNames?.length !== result.executed) return 'Expected a named outcome for every executed native case';
  if (result.failed || result.reportedFailure || result.passedNames?.length !== result.passed)
    return 'Required native cases must have passing outcomes';
  if (result.skipped !== result.skips.length || result.skips.some(skip => !suite.optionalCases.includes(skip.name)))
    return 'Required native cases must execute without skips';
  if (filtered) return; // A local filter may legitimately omit any name or select no cases.
  const passed = new Set(result.passedNames);
  const missing = suite.requiredCases.filter(name => !passed.has(name));
  if (missing.length) return `Missing required native cases: ${missing.join(', ')}`;
}

function inheritedTestSelection(options) {
  for (const arg of nodeOptionWords(options)) {
    const flag = arg.split('=', 1)[0].replaceAll('_', '-');
    if (['--test-name-pattern', '--test-skip-pattern', '--test-only'].includes(flag)) return flag;
  }
}

export function planSuites(registered, groups, ci) {
  return groups.flatMap(group => group === 'native' ? NATIVE_SUITES.map(nativePlan) : registered[group].map(file => {
    const suite = DEPLOYMENT_SUITES[file];
    return {
      group, file, ...commandFor(file, ci), timeout: suite?.timeout,
      asRoot: suite?.classification === 'ci-as-root',
      exclusion: ci && suite?.classification === 'host-acceptance' ? suite.reason : undefined
    };
  }));
}

async function main(argv) {
  const ci = argv.includes('--ci');
  const requested = argv.filter(arg => arg !== '--ci');
  const unknown = requested.filter(group => group !== 'native' && !Object.hasOwn(suiteGroups, group));
  if (unknown.length) {
    console.error(`Unknown group ${unknown.join(', ')}; the groups are ${Object.keys(suiteGroups).join(', ')}, native`);
    return 2;
  }
  const groups = requested.length ? requested : Object.keys(suiteGroups);
  const directory = process.env.LLMOJ_TEST_REPORT_DIR || path.join(root, 'deploy/verification/test-runs');
  const context = reportContext(root);
  const results = [];
  let plan;
  const emptyGroups = new Set();
  const report = (group, error) => {
    const planned = plan?.filter(suite => suite.group === group).length ?? null;
    const finished = results.filter(result => result.group === group);
    if (ci && !error && finished.length === planned && !finished.some(suite => suite.executed > 0)) {
      error = `Required CI group ${group} did not execute any test cases`;
      emptyGroups.add(group);
      console.error(error);
    }
    writeGroupReport(directory, context, group, finished, planned, error);
  };
  const selection = inheritedTestSelection(process.env.NODE_OPTIONS);
  try {
    plan = planSuites(validateSuiteInventory(root, suiteGroups), groups, ci);
    if (ci && selection) throw new Error(`CI refuses the inherited test selection flag ${selection} in NODE_OPTIONS`);
  } catch (error) {
    for (const group of groups) report(group, error.message);
    throw error;
  }
  const missing = missingRequiredServices(groups);
  const needsRoot = plan.some(suite => suite.asRoot);
  const isRoot = process.getuid?.() === 0;
  const canSudo = needsRoot && !isRoot && process.env.LLMOJ_TEST_NO_SUDO !== '1' &&
    spawnSync('sudo', ['-n', 'true'], { stdio: 'ignore' }).status === 0;
  const missingRoot = needsRoot && !isRoot && !canSudo;
  if (missingRoot) missing.push('root or passwordless sudo');
  if ((ci && missing.length) || (groups.includes('native') && missingRoot)) {
    const message = `CI setup missing: ${missing.join(', ')}`;
    console.error(message);
    for (const group of groups) report(group, message);
    return 1;
  }

  // Leave an explicitly incomplete report if a job stops partway through the group.
  for (const group of groups) report(group);
  for (const suite of plan) {
    const { group, file, format, timeout } = suite;
    if (suite.exclusion) {
      results.push({ group, file, format, command: null, durationMs: 0, excluded: true, executed: 0, passed: 0,
        failed: 0, skipped: 1, skips: [{ name: file, reason: suite.exclusion }], reasons: [suite.exclusion] });
      report(group);
      continue;
    }
    let { program, args } = suite;
    if (suite.delegatedDirectory && canSudo) {
      args = ['-n', program, ...args];
      program = 'sudo';
    } else if (suite.asRoot && canSudo) {
      // The root-owned fixtures need the pinned Node and must leave the checkout writable by the runner.
      const storage = file === 'deploy/test/verify-backup.test.py' && process.env.LLMOJ_MINIO_BINARY
        ? [`LLMOJ_MINIO_BINARY=${process.env.LLMOJ_MINIO_BINARY}`] : [];
      args = ['-n', 'env', ...storage, `PATH=${path.dirname(process.execPath)}:${process.env.PATH}`, 'PYTHONDONTWRITEBYTECODE=1', program, ...args];
      program = 'sudo';
    }
    console.log(`\n▶ ${group === 'native' ? 'required native' : group}: ${file}`);
    const started = Date.now();
    const tmpdir = group === 'ai' && aiTemporaryDirectory();
    const env = { ...process.env };
    if (group === 'native') env.LLMOJ_REQUIRE_NATIVE = '1';
    if (tmpdir) env.TMPDIR = tmpdir;
    if (format === 'python') env.PYTHONDONTWRITEBYTECODE = '1';
    const result = await runSuite(program, args, { cwd: root, env, format, timeout });
    if (ci && result.ok && requiredServiceSuites.has(file) && (result.skipped || result.subtests?.skipped || !result.executed)) {
      result.ok = false;
      result.error = new Error('Promised service cases must execute without skips');
    }
    if (group === 'native' && result.ok) {
      const error = nativeEvidenceError(suite, result, Boolean(selection));
      if (error) {
        result.ok = false;
        result.error = new Error(error);
      }
    }
    if (!result.ok) console.error(`${file}: ${result.error?.message || `exited with ${result.status}`}`);
    results.push({ ...result, file, group, format, durationMs: Date.now() - started });
    if (result.interrupted) {
      report(group, `Runner interrupted by ${result.interrupted}`);
      return 128 + os.constants.signals[result.interrupted];
    }
    report(group);
  }

  console.log('\nSummary');
  for (const result of results) {
    const status = result.excluded ? 'excluded' : result.ok ? 'pass' : 'FAIL';
    const time = result.excluded ? '' : ` (${Math.round(result.durationMs / 1000)} s)`;
    const skipped = result.excluded ? '1 suite skipped' : `${result.skipped} skipped`;
    console.log(`  ${status}  ${result.file}  ${result.executed} executed, ${skipped}${time}`);
    if (result.subtests?.executed || result.subtests?.skipped)
      console.log(`         Subtests: ${result.subtests.passed} passed, ${result.subtests.failed} failed, ${result.subtests.skipped} skipped`);
    for (const reason of result.reasons) console.log(`         ${reason}`);
  }
  if (missing.length) console.log(`\nNot available here: ${missing.join(', ')}.`);
  const ran = results.filter(result => !result.excluded);
  const failed = ran.filter(result => !result.ok).length;
  console.log(`\n${ran.length - failed} suites passed, ${failed} failed, ${results.length - ran.length} excluded.`);
  return failed || emptyGroups.size ? 1 : 0;
}

if (import.meta.main) {
  try { process.exitCode = await main(process.argv.slice(2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
