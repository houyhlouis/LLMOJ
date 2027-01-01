// Portable submissions for the real judge. No account, hosted problem or storage service is involved.
// The self-test and these tasks deliberately share their language programs and compile options.
import { languagePrograms } from '../apps/judge/src/languagePrograms.ts';

const accepted = { verdict: 'Accepted', score: 100 };
const wrong = { verdict: 'WrongAnswer', score: 0 };
const failed = { verdict: 'JudgementFailed', score: 0 };
const compilationError = { verdict: 'CompilationError', score: 0 };
const c = { compiler: 'gcc', std: 'c11', m: '64', O: '2' };
const cpp = { compiler: 'g++', std: 'c++17', m: '64', O: '0' };
const limits = { timeLimit: 10000, memoryLimit: 1024 };
const input = { inputFile: 'sum.in' };
const pair = { ...input, outputFile: 'sum.ans' };
const sum = { scoringType: 'Sum', testcases: [pair] };
const data = { 'sum.in': '20 22\n', 'sum.ans': '42\n' };
const integers = { type: 'integers' };
const correct = languagePrograms.find(row => row.options.compiler === 'gcc' && row.options.m === '64').code;
const constant = value => `#include <stdio.h>
int main(void) { puts("${value}"); return 0; }
`;

function submission(id, code, expected, { files = data, problemType = 'Traditional', language = 'c', options = c,
  architecture = 'portable', answer, judgeInfo = {} } = {}) {
  const defaults = problemType === 'Traditional' ? { ...limits, subtasks: [sum], checker: integers } : {};
  return {
    id, architecture, expected, files, answer,
    problemType, judgeInfo: { ...defaults, ...judgeInfo },
    submissionContent: answer ? {} : { language, compileAndRunOptions: options, code }
  };
}

const testlib = `#include "testlib.h"
int main(int argc, char **argv) {
  registerTestlibCmd(argc, argv);
  int a = inf.readInt(), b = inf.readInt();
  int expected = ans.readInt(), actual = ouf.readInt();
  if (expected != a + b) quitf(_fail, "invalid answer");
  if (actual == expected) quitf(_ok, "correct");
  if (abs(expected - actual) == 1) quitp(37.5);
  if (abs(expected - actual) == 2) quitp(0.25);
  quitf(_wa, "incorrect");
}
`;

// Check the adapters' actual argument order, standard input, working files and exit conventions.
// A contradictory jury answer (or a negative input for QDUOJ) deliberately exercises checker failure.
function checkerSource(protocol) {
  if (protocol === 'testlib') return testlib;
  const [inputFile, outputFile, answerFile, failure, result] = {
    domjudge: ['argv[1]', null, 'argv[2]', 'return 91;', 'return ok ? 42 : 43;'],
    hustoj: ['argv[1]', 'argv[3]', 'argv[2]', 'abort();', 'return ok ? 0 : 7;'],
    qduoj: [null, 'argv[2]', null, 'return 255;', 'return ok ? 0 : 1;'],
    legacy: ['"input"', '"user_out"', '"answer"', 'return 2;', 'printf("%d\\n", ok ? 100 : 0);'],
    lemon: ['argv[1]', 'argv[2]', 'argv[3]', 'return 2;', 'fprintf(fopen(argv[5],"w"), "%d\\n", ok ? 100 : 0);']
  }[protocol];
  const read = file => file ? `fopen(${file}, "r")` : 'stdin';
  return `#include <stdlib.h>
#include <stdio.h>
int main(int argc, char **argv) {
  int a, b, expected, actual;
  if (fscanf(${read(inputFile)}, "%d%d", &a, &b) != 2) abort();
  if (fscanf(${read(outputFile)}, "%d", &actual) != 1) abort();
  ${answerFile ? `if (fscanf(${read(answerFile)}, "%d", &expected) != 1) abort();` : 'expected = a+b;'}
  if (expected != a+b || a < 0) { ${failure} }
  int ok = expected == actual;
  ${result}
  return 0;
}
`;
}

function custom(protocol, files = data, subtasks = [sum]) {
  const bundled = protocol === 'testlib';
  const filename = bundled ? 'checker.cpp' : 'checker.c';
  return {
    files: { ...files, [filename]: checkerSource(protocol) },
    judgeInfo: { subtasks, checker: { type: 'custom', filename, interface: protocol,
      language: bundled ? 'cpp' : 'c', compileAndRunOptions: bundled ? cpp : c } }
  };
}

function checkerCases() {
  const rows = [];
  for (const protocol of ['testlib', 'domjudge', 'hustoj', 'qduoj', 'lemon', 'legacy']) {
    rows.push(
      submission(protocol + '-accepted', correct, accepted, custom(protocol)),
      submission(protocol + '-wrong', constant(38), wrong, custom(protocol)),
      submission(protocol + '-failure', correct, failed, custom(protocol, { ...data, 'sum.in': '-5 1\n' }))
    );
  }
  const echo = '#include <stdio.h>\nint main(void) { int c; while ((c=getchar()) != EOF) putchar(c); return 0; }';
  for (const [checker, answer, match, mismatch] of [
    [integers, '42\n', '42 \n', '41\n'],
    [{ type: 'floats', precision: 6 }, '0.5\n', '0.5000001\n', '0.51\n'],
    [{ type: 'tokens', caseSensitive: false }, 'yes no', 'YES\nNO\n', 'yes yes\n'],
    [{ type: 'lines', caseSensitive: true }, 'a b\nc\n', 'a b  \nc\n', 'a\nb c\n'],
    [{ type: 'binary' }, '\0\x01\n', '\0\x01\n', '\0\x02\n']
  ]) {
    const builtin = (suffix, output, expected, jury = answer) => submission(checker.type + suffix, echo, expected, {
      files: { 'sum.in': output, 'sum.ans': jury }, judgeInfo: { checker }
    });
    rows.push(builtin('-accepted', match, accepted), builtin('-wrong', mismatch, wrong));
    // Unlike the text and byte comparators, the numeric checkers can reject an invalid jury answer.
    if (['integers', 'floats'].includes(checker.type))
      rows.push(builtin('-failure', match, failed, 'not-a-number\n'));
  }
  return rows;
}

function scoringCases() {
  const files = {};
  const [full, partial, partialAgain, tiny, zero] = [42, 43, 41, 44, 50].map(value => {
    files[value + '.in'] = `20 ${value - 20}\n`;
    files[value + '.ans'] = value + '\n';
    return { inputFile: value + '.in', outputFile: value + '.ans' };
  });
  const one = (id, scoringType, testcases, score, intermediate) =>
    submission(id, constant(42), { verdict: 'PartiallyCorrect', score, subtasks: [intermediate] },
      custom('testlib', files, [{ scoringType, testcases }]));
  const dependency = first => custom('testlib', files, [
    { scoringType: 'Sum', points: 20, testcases: [first] },
    { scoringType: 'GroupMin', dependencies: [0], testcases: [full] }
  ]);
  return [
    one('weighted-sum', 'Sum', [{ ...partial, points: 20 }, full], 88, 87.5),
    one('group-min', 'GroupMin', [partial, full], 38, 37.5),
    one('group-mul', 'GroupMul', [partial, partialAgain], 14, 14.0625),
    submission('positive-unlocks', constant(42), { verdict: 'PartiallyCorrect', score: 80, subtasks: [0.05, 80] },
      dependency(tiny)),
    submission('zero-skips', constant(42), { ...wrong, subtasks: [0, 0] }, dependency(zero)),
    submission('underallocated-sum', correct, { verdict: 'ConfigurationError', score: 0 }, {
      judgeInfo: { subtasks: [{ ...sum, testcases: [{ ...pair, points: 80 }] }] }
    })
  ];
}

// Both interaction and communication use this interactor. A second run reads only the manager's state.
// Waiting for EOF before reporting avoids cutting short a correct contestant while it is exiting.
const partner = `#include <stdio.h>
#include <stdlib.h>
int main(int argc, char **argv) {
  int stage = argc == 5 ? atoi(argv[4]) : 0;
  FILE *input = fopen(stage == 2 ? argv[3] : argv[1], "r");
  int x, y; char extra;
  if (!input || fscanf(input, "%d", &x) != 1 || x != (stage == 2 ? 42 : 21)) abort();
  printf("%d\\n", x); fflush(stdout);
  if (scanf("%d %c", &y, &extra) != 1 || y != 2*x) {
    fprintf(stderr, "wrong answer\\n"); return 1;
  }
  if (stage == 1) {
    FILE *state = fopen(argv[3], "w");
    if (!state) abort();
    fprintf(state, "%d\\n", y); fclose(state);
  }
  fprintf(stderr, "ok\\n"); return 0;
}
`;
const driver = `#include <cstdio>
int twice(int);
int main() { int x; if (scanf("%d", &x) != 1) return 1; printf("%d\\n", twice(x)); return 0; }
`;

function partnerCase(id, { communication = false, grader = false, reject = false } = {}) {
  const helper = { filename: 'partner.c', language: 'c', compileAndRunOptions: c,
    timeLimit: 10000, memoryLimit: 128, interface: communication ? 'run-twice' : 'stdio' };
  const files = { 'sum.in': '21\n', 'partner.c': partner };
  const judgeInfo = { ...limits, subtasks: [{ scoringType: 'Sum', testcases: [input] }],
    [communication ? 'manager' : 'interactor']: helper };
  if (grader) {
    files['grader.cpp'] = driver;
    judgeInfo.grader = { filename: 'grader.cpp' };
  }
  const code = (grader ? '' : driver) + `int twice(int x) { return ${reject ? (communication ? 'x == 42 ? 0 : ' : '0 * ') : ''}2*x; }\n`;
  const expected = { ...(reject ? wrong : accepted) };
  if (communication) expected.runs = ['Accepted', expected.verdict];
  return submission(id, code, expected, {
    files, judgeInfo, problemType: communication ? 'Communication' : 'Interaction', language: 'cpp', options: cpp
  });
}

// These use the submission ABI. In particular, neither linked contestant has a main
// function or access to the interactor input, and headers have separate stored names.
function conversionCases() {
  const settings = custom('testlib');
  settings.files['checker.cpp'] = `#include "testlib.h"
int main(int argc, char **argv) {
  registerTestlibCmd(argc, argv);
  int a = inf.readInt(), b = inf.readInt(), x = ouf.readInt(), y = ouf.readInt();
  if (!ouf.seekEof() || x < 0 || y < 0 || (long long)x + y != a + b) quitf(_wa, "invalid pair");
  quitf(_ok, "valid pair");
}
`;
  settings.files['sum.ans'] = '20 22\n';
  const linked = (id, two, fail) => {
    const row = partnerCase(id, { communication: two, grader: true, reject: fail });
    row.judgeInfo.extraSourceFiles = { cpp: { 'api.h': 'published-header.h' } };
    row.files['published-header.h'] = two ? 'int first(int); int second(int);\n' : 'int query(); int solve();\n';
    row.files['grader.cpp'] = `#include "api.h"
#include <cstdio>
int query() { int n; return scanf("%d",&n) == 1 ? n : -1; }
int main() {
  ${two ? 'int n=query(); int ans=n==21 ? first(n) : second(n);' : 'int ans=solve();'}
  printf("%d\\n",ans);
}
`;
    row.submissionContent.code = '#include "api.h"\n' + (two
      ? `int first(int n){return n*2;} int second(int n){return n*${fail ? 1 : 2};}`
      : `int solve(){return query()*${fail ? 1 : 2};}`);
    return row;
  };
  return [
    submission('constructive-answer', constant('20 22'), accepted, settings),
    submission('constructive-alternative', constant('1 41'), accepted, settings),
    submission('constructive-infeasible', constant('-1 43'), wrong, settings),
    submission('constructive-excess', constant('21 21 0'), wrong, settings),
    linked('linked-interaction', false, false),
    linked('linked-wrong', false, true),
    linked('two-entry', true, false),
    linked('two-entry-wrong', true, true),
    partnerCase('run-twice-wrong', { communication: true, reject: true }),
    partnerCase('interactive-wrong', { reject: true })
  ];
}

// One stored ZIP entry sum.txt with bytes "42\n". A data URI exercises the judge's regular download,
// SHA-256 check and archive extraction without a listener, a presigned URL, or credentials.
const answerZip = Buffer.from('UEsDBBQAAAAAAAAAIQAxKYbRAwAAAAMAAAAHAAAAc3VtLnR4dDQyClBLAQIUAxQAAAAAAAAAIQAxKYbRAwAAAAMAAAAHAAAAAAAAAAAAAACAAQAAAABzdW0udHh0UEsFBgAAAAABAAEANQAAACgAAAAAAA==', 'base64');

function specialCases() {
  const answer = { problemType: 'SubmitAnswer', answer: answerZip, judgeInfo: { checker: integers,
    subtasks: [{ scoringType: 'Sum', testcases: [{ ...pair, userOutputFilename: 'sum.txt' }] }] } };
  return [
    submission('signed-char', '#include <stdio.h>\nint main(void){if ((char)-1 < 0) puts("42");}', accepted),
    submission('file-io', `#include <stdio.h>
int main(void) {
  int a, b;
  if (fscanf(fopen("numbers.in","r"), "%d%d", &a, &b) != 2) return 1;
  fprintf(fopen("total.out","w"), "%d\\n", a+b); return 0;
}`, accepted, { judgeInfo: { fileIo: { inputFilename: 'numbers.in', outputFilename: 'total.out' } } }),
    submission('answer-zip', null, accepted, answer),
    submission('answer-zip-wrong', null, wrong, { ...answer, files: { 'sum.in': '21 22\n', 'sum.ans': '43\n' } }),
    partnerCase('interactive'),
    partnerCase('run-twice', { communication: true }),
    partnerCase('grader', { communication: true, grader: true }),
    partnerCase('grader-stage-two-wrong', { communication: true, grader: true, reject: true }),
    submission('time-limit', 'int main(void) { volatile unsigned n=0; for (;;) ++n; }',
      { verdict: 'TimeLimitExceeded', score: 0 }, { judgeInfo: { timeLimit: 500 } }),
    submission('memory-limit', `#include <stdlib.h>
int main(void) {
  volatile char *p=malloc(256u*1024*1024);
  if (!p) return 1;
  for (unsigned i=0; i<256u*1024*1024; i+=4096) p[i]=1;
  return 0;
}`, { verdict: 'MemoryLimitExceeded', score: 0 }, { judgeInfo: { memoryLimit: 32 } }),
    submission('output-limit', `#include <stdio.h>
int main(void) {
  static char buf[4096];
  for (int i=0; i<1024; ++i) fwrite(buf,1,sizeof(buf),stdout);
  return 0;
}`, { verdict: 'OutputLimitExceeded', score: 0 }),
    submission('compile-error', '#error intentional qualification error\n', compilationError)
  ];
}

export const outputBytes = 1024 ** 2;

export function qualificationCases(architecture) {
  if (!['amd64', 'arm64'].includes(architecture)) throw new Error('Unsupported judge architecture');
  return [
    ...languagePrograms.map(({ name, language, code, options }) => {
      const x86 = options.m === '32';
      const refused = x86 && architecture === 'arm64';
      const program = x86 ? '#ifndef __i386__\n#error expected i386\n#endif\n' + code : code;
      return submission((refused ? 'unsupported-' : '') + name, program,
        refused ? { ...compilationError, requiresX86: true } : accepted,
        { language, options, architecture: x86 ? architecture : 'portable' });
    }),
    ...checkerCases(),
    ...scoringCases(),
    ...conversionCases(),
    ...specialCases()
  ];
}
