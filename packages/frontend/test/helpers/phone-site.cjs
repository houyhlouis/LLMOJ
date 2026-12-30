// The built frontend with a mock API, for browser tests of its layout: long names, samples and file names, in pages of
// each kind a phone user needs.
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const frontend = path.join(__dirname, "../..");
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".json": "application/json",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".png": "image/png"
};

const AT = "2026-11-20T10:00:00.000Z";
// The longest valid username, in wide letters
const LONG_NAME = "WWWWWWWWWWWW_MMMMMMMMMMM";
const SAMPLE = "0123456789".repeat(16);

const user = {
  id: 7,
  username: LONG_NAME,
  email: "contestant@example.com",
  nickname: "",
  bio: "",
  avatar: { type: "gravatar", key: "x" },
  isAdmin: true,
  acceptedProblemCount: 3,
  submissionCount: 10,
  rating: 1500,
  registrationTime: AT
};

const serverPreference = {
  siteName: "LLMOJ",
  copyrightNotice: "",
  security: {
    registrationMode: "open",
    captchaEnabled: false,
    requireEmailVerification: true,
    allowUserChangeUsername: true,
    allowEveryoneCreateProblem: true,
    allowNonPrivilegedUserEditPublicProblem: true,
    allowOwnerManageProblemPermission: true,
    allowOwnerDeleteProblem: true,
    discussionDefaultPublic: true,
    discussionReplyDefaultPublic: true,
    allowEveryoneCreateDiscussion: true
  },
  pagination: {
    homepageUserList: 10,
    homepageProblemList: 10,
    problemSet: 50,
    searchProblemsPreview: 7,
    submissions: 10,
    submissionStatistics: 10,
    userList: 30,
    userAuditLogs: 15,
    discussions: 10,
    searchDiscussionsPreview: 7,
    discussionReplies: 40,
    discussionRepliesHead: 20,
    discussionRepliesMore: 20
  },
  misc: {
    appLogo: "",
    appLogoForTheme: {},
    googleAnalyticsId: "",
    plausibleApiEndpoint: "",
    gravatarCdn: "/no-avatar/",
    redirectLegacyUrls: false,
    legacyContestsEntryUrl: false,
    homepageUserListOnMainView: true,
    aiSolutions: true,
    aiUrlImportJudges: ["atcoder", "luogu"],
    sortUserByRating: false,
    renderMarkdownInUserBio: false,
    discussionReactionEmojis: [],
    discussionReactionAllowCustomEmojis: false
  }
};

const session = signedIn => ({
  userMeta: signedIn ? user : undefined,
  joinedGroupsCount: 0,
  userPrivileges: [],
  userPreference: {},
  serverPreference,
  serverVersion: { hash: "0".repeat(40), date: AT },
  judgeArchitectures: ["x86_64"]
});

const problemMeta = {
  id: 1,
  displayId: 1001,
  type: "Traditional",
  isPublic: true,
  publicTime: AT,
  ownerId: 7,
  locales: ["en_US", "zh_CN"],
  difficulty: 1500,
  originalProblem: "",
  submissionCount: 10,
  acceptedSubmissionCount: 3
};
const problemTitle = "A problem with a rather long title, as statements from elsewhere often have";
const file = filename => ({ uuid: filename, filename, size: 123456, sha256: "0".repeat(64) });
const testData = ["1.in", "1.out", "a-test-case-with-an-unusually-long-file-name-01.in"].map(file);

const problem = {
  meta: problemMeta,
  owner: user,
  localizedContentsOfLocale: {
    locale: "en_US",
    title: problemTitle,
    contentSections: [
      {
        sectionTitle: "Description",
        type: "Text",
        text: "Add $a$ and $b$. `an_identifier_that_does_not_wrap_by_itself_at_all`"
      },
      { sectionTitle: "Sample", type: "Sample", sampleId: 0, text: "" }
    ]
  },
  tagsOfLocale: [],
  samples: [{ inputData: SAMPLE, outputData: `${SAMPLE}\n1 2 3` }],
  judgeInfo: {
    timeLimit: 1000,
    memoryLimit: 256,
    fileIo: { inputFilename: "a-rather-long-input-name.in", outputFilename: "a-rather-long-output-name.out" },
    subtasks: [
      { scoringType: "Sum", points: 40, testcases: [{ inputFile: "1.in", outputFile: "1.out" }] },
      {
        scoringType: "GroupMin",
        points: 60,
        dependencies: [0],
        testcases: [{ inputFile: "1.in", outputFile: "1.out" }]
      }
    ],
    checker: { type: "lines", caseSensitive: true }
  },
  submittable: true,
  testData,
  additionalFiles: testData,
  discussionCount: 3,
  solutionCount: 0,
  permissionOfCurrentUser: ["View", "Modify", "ManagePermission", "ManagePublicness", "Delete"],
  permissions: { userPermissions: [], groupPermissions: [] },
  lastSubmission: {}
};

const submission = (id, values = {}) => ({
  id,
  isPublic: true,
  codeLanguage: "cpp",
  answerSize: 12345,
  score: 100,
  status: "Accepted",
  submitTime: AT,
  timeUsed: 123,
  memoryUsed: 4567,
  problem: problemMeta,
  problemTitle,
  submitter: user,
  ...values
});

const contest = {
  id: 3,
  title: "A contest with a title that takes more than one line on a phone",
  description: "Good luck.",
  rule: "IOI",
  startTime: AT,
  endTime: "2036-11-20T10:00:00.000Z",
  freezeTime: null,
  languages: ["cpp", "python"],
  isPublic: true
};
const contestProblems = Array.from({ length: 12 }, (_, i) => ({
  id: i + 1,
  title: `${problemTitle} ${i + 1}`,
  points: 100,
  score: 100,
  type: "Traditional"
}));
const contestDetail = {
  contest,
  started: true,
  ended: false,
  registered: true,
  canRank: true,
  manager: false,
  canManage: false,
  problems: contestProblems,
  serverTime: AT
};
const contestProblem = {
  contest,
  problem: {
    id: 1,
    problemId: 1,
    inputFilename: "a-rather-long-input-name.in",
    outputFilename: "a-rather-long-output-name.out",
    attachments: [{ uuid: "a", filename: "an-attachment-with-an-unusually-long-file-name.zip" }]
  },
  title: problemTitle,
  type: "Traditional",
  locale: "en_US",
  locales: ["en_US", "zh_CN"],
  limits: { timeLimit: 1000, memoryLimit: 256 },
  content: problem.localizedContentsOfLocale.contentSections,
  samples: problem.samples,
  submittable: true,
  manager: false
};
const judgeClient = {
  id: 1,
  name: "a-judge-client-with-a-long-name.example.com",
  key: "",
  allowedHosts: ["203.0.113.10"],
  online: true,
  draining: false,
  runningTasks: 3,
  systemInfo: {
    os: "Debian GNU/Linux 13 (trixie)",
    kernel: "7.0.0-44-generic",
    arch: "x86_64",
    cpu: { model: "A processor with a long model name, 3.90 GHz", flags: "fpu vme de", cache: { L1: 32768 } },
    memory: { size: 16777216, description: "DDR5" }
  }
};
const failedJob = {
  id: "11111111-2222-4333-8444-555555555555",
  problem: { id: 1, displayId: 1001, title: problemTitle },
  action: "testcases",
  state: "failed",
  stage: { kind: "validation", step: "validation", startedAt: AT, elapsedMs: 123456 },
  attention: { kind: "failed", code: "CANDIDATE_VALIDATION_FAILED", since: AT },
  relevantAction: { kind: "retry", jobId: "11111111-2222-4333-8444-555555555555" },
  createdAt: AT,
  updatedAt: AT,
  revision: 1
};
// Advanced AI settings: a verified default model, one role with a model of its own, and prices
const modelLimits = values => ({
  softTurns: 4,
  turns: 12,
  toolCalls: 40,
  sessions: 2,
  wallSeconds: 900,
  tokens: 400000,
  outputTokens: 32000,
  reasoningTokens: 16000,
  cost: null,
  ...values
});
const CAPABILITIES =
  "text stream single parallel arguments roundTrip structured continuation background retrieval cancellation usage cacheRead cacheWrite cacheControl outputLimit context image reasoning";
const modelRole = (role, values = {}) => ({
  role,
  configured: false,
  provider: "chat",
  endpoint: "https://api.a-provider-with-a-long-name.example.org/v1",
  model: "a-model-with-a-rather-long-name-2026-12-01",
  reasoning: "high",
  prices: {
    date: "2026-12-24",
    currency: "USD",
    input: 3,
    read: 0.3,
    write: 3.75,
    output: 15,
    reasoning: null,
    searchCredit: 0.008
  },
  status: "unchecked",
  check: null,
  ...values
});
const modelSettings = (values = {}) => ({
  revision: UUID(9),
  adapterRevision: 1,
  preferences: { roles: { verifier: { model: "another-model", reasoning: "low" } } },
  siteRetention: "background",
  retention: "background",
  fallback: "action",
  runningUntil: null,
  roles: [
    modelRole("default", {
      status: "current",
      check: {
        revision: 1,
        checkedAt: AT,
        expiresAt: "2027-01-02T03:04:05.000Z",
        retention: "background",
        results: Object.fromEntries(
          CAPABILITIES.split(" ").map((name, i) => [name, ["passed", "passed", "failed", "untested", "blocked"][i % 5]])
        )
      }
    }),
    ...[
      "solver",
      "generator",
      "validator",
      "checker",
      "tutorial",
      "extraction",
      "metadata",
      "difficulty",
      "repair"
    ].map(role => modelRole(role)),
    modelRole("verifier", { configured: true, model: "another-model", reasoning: "low" })
  ],
  budgets: ["solve", "data", "complete", "verify", "repair", "extraction", "metadata", "difficulty", "tutorial"].map(
    task => ({ task, site: modelLimits(), effective: modelLimits() })
  ),
  ...values
});

const aiConfiguration = {
  llm: {
    type: "responses",
    baseUrl: "https://provider.example.com/v1",
    model: "a-model",
    hasKey: true,
    reasoning: "high",
    maxTokens: 16384
  },
  search: { type: "none", baseUrl: "", tool: "" },
  sourcePolicy: "optional",
  modelPolicies: {},
  presets: [],
  searchPresets: [],
  parallelism: { max: 8 },
  maxConcurrentJobs: 3
};

const api = {
  "auth/getSessionInfo": ({ signedIn }) => session(signedIn),
  "user/getUserMeta": () => ({ meta: user, privileges: ["ManageContest"] }),
  "user/getUserPreference": () => ({ meta: user, preference: {} }),
  // An entry's details come only when they're asked for
  "user/queryAuditLogs": (_state, { detailId }) => ({
    results: [1, 2]
      .filter(id => detailId === undefined || id === detailId)
      .map(id => ({
        id,
        user,
        ip: "2001:db8:1234:5678:9abc:def0:1234:5678",
        ipLocation: "A place with a long name",
        action: "problem.update_judge_info",
        time: AT,
        firstObjectType: "Problem",
        firstObjectId: 1,
        firstObject: [problemMeta, problemTitle],
        canViewDetails: true,
        ...(detailId === undefined ? {} : { details: { oldStatement: SAMPLE, newStatement: SAMPLE, step: "a step" } })
      })),
    count: 2,
    nextCursor: null
  }),
  "capacity/hint": () => ({ state: "waiting", queued: 3, message: "3 tasks are waiting before yours." }),
  "capacity/status": () => ({
    status: "ok",
    checkedAt: AT,
    onlineJudges: 1,
    rows: ["Submission", "Hack", "SelfEvalPrepare", "SelfEval", "AiExecution"].flatMap(role =>
      ["64", "32"].map(architecture => ({
        role,
        architecture,
        requiredProtocol: 9,
        compatibleJudges: architecture === "32" ? 0 : 1,
        slots: architecture === "32" ? 0 : 2,
        protocols: [9],
        hosts: architecture === "32" ? [] : ["arm64"],
        queued: role === "AiExecution" ? 3 : 0,
        oldestEligibleAt: role === "AiExecution" ? AT : null,
        ageSeconds: role === "AiExecution" ? 45 : null
      }))
    )
  }),
  "homepage/getHomepageSettings": () => ({
    settings: {
      notice: { enabled: true, contents: { en_US: SAMPLE, zh_CN: SAMPLE } },
      annnouncements: { items: { en_US: [], zh_CN: [] } },
      hitokoto: { enabled: true, apiUrl: "https://quotes.example.com/", customTitle: "" },
      countdown: { enabled: true, items: { "A contest far from now": AT } },
      friendLinks: { enabled: true, links: { en_US: { "Another site": "https://example.com/" } } }
    },
    annnouncementDiscussions: []
  }),
  "homepage/getHomepage": () => ({
    notice: "Welcome",
    noticeLocale: "en_US",
    annnouncements: [],
    annnouncementsLocale: "en_US",
    topUsers: [user],
    latestUpdatedProblems: [{ meta: problemMeta, title: problemTitle, submission: submission(12) }]
  }),
  "judgeClient/listJudgeClients": () => ({ judgeClients: [judgeClient], hasManagePermission: true }),
  "ai/getConfiguration": () => aiConfiguration,
  "ai/modelSettings": () => modelSettings(),
  "ai/jobsSummary": (state, { section }) => {
    const jobs = section === "attention" ? [failedJob] : [];
    return { unchanged: false, version: "1", section, total: jobs.length, paused: false, nextCursor: null, jobs };
  },
  "ai/deploymentIdentity": () => null,
  "judgeClient/getJudgeQueueStatus": () => ({ status: { queued: 3, leased: 1, failedRecently: 0, jobs: [] } }),
  "problem/queryProblemSet": (state, { archived }) => ({
    result: [
      {
        meta: { ...problemMeta, isArchived: !!archived, isPublic: !archived },
        title: problemTitle,
        tags: [],
        submission: submission(12)
      }
    ],
    count: 1,
    permissions: {
      createProblem: true,
      manageTags: true,
      filterByOwner: true,
      filterNonpublic: true,
      filterArchived: true
    }
  }),
  "problem/getProblemDeletionSummary": () => ({
    summary: {
      isArchived: false,
      canDelete: true,
      contests: 0,
      retainedGrades: 0,
      pendingWork: 0,
      practiceSubmissions: 1284,
      hacks: 3,
      selfEvals: 12,
      selfEvalSets: 1,
      keptVersions: 0,
      aiJobs: 5,
      teams: 1,
      studyLists: 2,
      discussions: 3,
      files: 48
    }
  }),
  "user/getUserList": () => ({ userMetas: [user, user], count: 2 }),
  "contest/list": () => ({ contests: [contest], total: 1, canCreate: true }),
  "contest/problem": () => contestProblem,
  "problem/getProblem": ({ problemType }, { localizedContentsOfAllLocales }) => {
    // A test can have it be of another type
    const shown = problemType ? { ...problem, meta: { ...problem.meta, type: problemType } } : problem;
    return localizedContentsOfAllLocales
      ? {
          ...shown,
          statementRevision: "1",
          localizedContentsOfAllLocales: ["en_US", "zh_CN"].map(locale => ({
            ...problem.localizedContentsOfLocale,
            locale
          }))
        }
      : shown;
  },
  "problem/getAllProblemTags": () => ({ tags: [{ id: 1, name: "Dynamic programming on trees", color: "blue" }] }),
  "submission/querySubmission": () => ({
    submissions: [submission(12), submission(11, { status: "PartiallyCorrect", score: 40 }), submission(10)],
    hasSmallerId: true,
    hasLargerId: false
  }),
  "contest/detail": () => contestDetail,
  "contest/ranklist": () => ({
    problems: contestProblems,
    rows: [1, 2, 3].map(rank => ({
      rank,
      userId: rank,
      username: LONG_NAME,
      score: 1200 - rank,
      penalty: 12345,
      virtual: rank === 2,
      virtualStartTime: rank === 2 ? AT : null,
      problems: Object.fromEntries(contestProblems.map(p => [p.id, { score: 100, status: "Accepted", versions: 2 }]))
    })),
    total: 3,
    pageSize: 50
  })
};

const UUID = n => `${String(n).padStart(8, "0")}-2222-4222-8222-222222222222`;
const jobSpan = (n, values) => ({
  id: UUID(n),
  logicalId: UUID(n),
  jobId: UUID(1),
  parent: null,
  after: null,
  attempt: 1,
  attemptId: UUID(n + 100),
  worker: "judge",
  runtime: null,
  startedAt: Date.parse(AT) + n * 1000,
  endedAt: Date.parse(AT) + n * 1000 + 900,
  startMs: null,
  endMs: null,
  outcome: "ok",
  ...values
});
const operations = [
  jobSpan(11, { kind: "judge", role: "compile.quality-small-make", durationMs: 1210 }),
  jobSpan(12, { kind: "judge", role: "validate-reference", durationMs: 88400, reuse: "receipt" }),
  jobSpan(13, { kind: "judge", role: "qualify", durationMs: 125900, outcome: "error" })
];
/** A finished test data job with every measurement; its lists come only when they're asked for. */
const jobDetail = includeSpans => ({
  unchanged: false,
  id: UUID(1),
  revision: 42,
  job: null,
  blockingReason: null,
  warnings: [],
  errorCode: null,
  requestFailures: [],
  planIssues: [],
  allocationReview: null,
  ioProfile: null,
  provenance: "not_attempted",
  summary: {
    id: UUID(1),
    problem: { id: 1, displayId: 1001, title: "A problem with a rather long title about intervals" },
    action: "testdata",
    state: "completed",
    stage: { kind: "done", step: "completed", startedAt: null, elapsedMs: null },
    attention: null,
    relevantAction: { kind: "details", jobId: UUID(1) },
    createdAt: AT,
    updatedAt: AT,
    revision: 42
  },
  technical: { profiles: null, searchDiagnostics: [], executionMode: "judges" },
  timeline: { entries: [], omitted: 0, legacyHistoryUnavailable: false },
  runs: { entries: [], limit: 0, complete: true },
  retry: { options: [], roles: [], reuses: [], invalidates: [], newProviderGeneration: false },
  counters: {
    cases: { requested: 20, planned: 20, generated: 20, qualified: 20, activated: 20 },
    logicalGenerations: 7,
    legacyGenerationRequests: 0,
    responsePolls: 12,
    failedProviderRequests: 1,
    rejectedPlans: 0,
    invalidCandidates: 0,
    failedQualifications: 0
  },
  usage: { reported: null, complete: true, legacyUnlinkedRequests: 0, limitations: [] },
  providerCancellation: { localCancelled: false, generations: [], truncated: false },
  metrics: {
    roles: [
      {
        role: "testdata",
        purpose: "testdata.quality-plan",
        model: "a-provider/a-model-with-a-long-name",
        generations: 2,
        resumptions: 0,
        searches: 0,
        polls: 12,
        retries: 1,
        tokens: { input: 123456, cachedInput: 100000, output: 23456 },
        reportedTokens: { input: 123456, cachedInput: 100000, output: 23456 }
      }
    ],
    phases: {
      queueWaitMs: 1200,
      providerMs: 184000,
      compilations: { fresh: 9, reused: 11 },
      seedRuns: { fresh: 3, reused: 1 },
      objectBytes: 5242880,
      firstDraftMs: null,
      activationMs: 420000,
      unmeasuredRuns: 0
    },
    priceTableVersion: "2026-11-01"
  },
  measurements: {
    version: 1,
    complete: false,
    retentionDays: 7,
    omitted: 3,
    interrupted: false,
    broken: false,
    wallMs: 421000,
    unattributedMs: 18655,
    criticalPathMs: 402345,
    serviceMs: 913000,
    slowest: { id: UUID(13), logicalId: UUID(13), kind: "judge", role: "qualify", durationMs: 125900 },
    ...(includeSpans ? { criticalPath: operations } : {}),
    pathOmitted: includeSpans ? 0 : 3,
    counters: {
      logicalGenerations: 7,
      generation: 8,
      poll: 12,
      retries: 1,
      compile: 20,
      freshBuild: 9,
      reusedBuild: 11,
      sandboxStart: 231,
      checker: 88,
      validation: 140,
      differential: 128,
      distinctInput: 71,
      cpuMs: 74321,
      peakMemoryBytes: 268435456,
      checkpoint: 96,
      stateBytes: 1083840,
      statements: 412,
      upload: 40,
      uploadBytes: 5242880
    },
    durationsMs: { generation: 184000, providerAdmission: 900, compile: 41000, jobQueue: 1200, upload: 2100 },
    milestones: {
      compiledSolution: AT,
      sampleTested: AT,
      independentlyVerified: AT,
      sealed: AT,
      review: null,
      active: AT
    },
    accounting: {
      requests: 7,
      covered: 7,
      complete: true,
      truncated: false,
      input: 123456,
      uncached: 20000,
      read: 100000,
      write: 3456,
      output: 23456,
      reasoning: 18000,
      searchCredits: null,
      cost: 0.482913,
      currency: "USD",
      priceTableVersion: "2026-11-01"
    },
    reviewWaitMs: null,
    pendingInvalidations: 0,
    firstTokenMs: null,
    firstToolCallMs: null,
    decodeMs: null,
    ...(includeSpans ? { operations: operations } : {}),
    operationsOmitted: includeSpans ? 0 : 3,
    ...(includeSpans ? { spans: operations } : {}),
    spansOmitted: includeSpans ? 0 : 3
  }
});
/** The same job as its author follows it */
const jobStatus = (fields = {}) => ({
  ...{ version: 1, id: UUID(1), unchanged: false, revision: 42, cursor: "100", action: "testdata", goal: "data" },
  ...{ engine: "graph", problemId: 1, attempt: 1, status: "completed", phase: "completed", obligation: null },
  ...{ blocker: null, paused: false, cancellation: null, canCancel: false, resume: [], createdAt: AT, updatedAt: AT },
  milestones: ["admitted", "prepare", "develop", "verify", "qualify", "activate"].map(phase => ({ phase, at: AT })),
  publication: { state: "active", activated: 20 },
  counters: { planned: 20, generated: 20, qualified: 20, models: 0, judges: 0 },
  budget: {
    ...{ generations: 7, polls: 12, inputTokens: 123456, outputTokens: 23456, unreported: 0 },
    ...{ heldTokens: 0, outstanding: 0, maxTurns: 24, maxWallMs: 2700000 }
  },
  ...fields
});
const jobRoute = (part = "") => `ai/v2/jobs/${UUID(1)}${part}`;
const EXPIRES = "2026-12-31T00:00:00.000Z";
Object.assign(api, {
  [jobRoute()]: () => jobStatus(),
  [jobRoute("/verification")]: () => ({
    ...{ version: 1, id: UUID(1), revision: 42, obligations: ["plan", "solution", "qualification", "publication"] },
    publication: { state: "active", activated: 20 },
    coverage: { planned: 20, generated: 20, qualified: 20, differential: 128, targets: 3, detected: 3 },
    agreement: "passed",
    receipts: [
      { kind: "build", passed: 8, failed: 1, inconclusive: 0, fresh: 8 },
      { kind: "qualification", passed: 140, failed: 0, inconclusive: 2, fresh: 12 }
    ],
    ...{ evidence: { retained: 0, expired: 0 }, expired: false }
  }),
  [jobRoute("/artifacts")]: () => ({
    ...{ version: 1, id: UUID(1), revision: 42, expired: false, truncated: true },
    artifacts: ["solution", "small-generator", "comparison", "alternative"].map((role, i) => ({
      role,
      ref: i ? { id: UUID(20 + i), revision: i, digest: "0".repeat(64) } : null,
      bytes: i ? 123456 * i : null,
      availability: ["legacy", "retained", "expired", "missing"][i],
      expiresAt: i === 1 ? EXPIRES : null
    }))
  }),
  "ai/jobDetail": (state, { ifRevision, includeSpans }) =>
    ifRevision === 42 ? { unchanged: true, id: UUID(1), revision: 42 } : jobDetail(!!includeSpans),
  "ai/candidate": () => ({ candidate: null })
});

let built;
/** The frontend, built once for the tests of a file, or the build that LLMOJ_TEST_FRONTEND_DIST names. */
function builtFrontend() {
  if (process.env.LLMOJ_TEST_FRONTEND_DIST) return process.env.LLMOJ_TEST_FRONTEND_DIST;
  if (!built) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llmoj-phone-site-"));
    process.once("exit", () => fs.rmSync(directory, { recursive: true, force: true }));
    execFileSync(
      process.execPath,
      [path.join(frontend, "node_modules/vite/bin/vite.js"), "build", "--outDir", directory, "--logLevel", "error"],
      { cwd: frontend, env: { ...process.env, NODE_ENV: "production" }, stdio: ["ignore", "ignore", "inherit"] }
    );
    built = directory;
  }
  return built;
}

/** An answer that never reaches the page: the connection breaks instead */
const LOST = Symbol("lost");
const STATUS = Symbol("status");
/** An answer with this HTTP status, and nothing else unless `body` says so */
const refused = (status, body = {}) => ({ ...body, [STATUS]: status });

/** Serves the built frontend with the API above (and the test's own answers). */
async function startPhoneSite(t, answers = {}) {
  const dist = builtFrontend();
  const requests = [],
    unanswered = new Set();
  const state = { signedIn: true, locale: "en_US" };
  const server = http.createServer((request, response) => {
    const { pathname, searchParams } = new URL(request.url, "http://site");
    const send = (status, type, body) => {
      response.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store" });
      response.end(body);
    };
    if (pathname.startsWith("/api/")) {
      let text = "";
      request.on("data", chunk => (text += chunk));
      request.on("end", async () => {
        const name = pathname.slice("/api/".length);
        const body = text ? JSON.parse(text) : undefined;
        const received = { name, body, headers: request.headers, givenUp: false };
        requests.push(received);
        // The page aborted it, or was left, before there was an answer
        response.on("close", () => (received.givenUp = !response.writableFinished));
        const answer = answers[name] || api[name];
        if (!answer) unanswered.add(name);
        const reply = answer ? await answer(state, body, searchParams) : {};
        if (reply === LOST) request.socket.destroy();
        // An answer that the test writes itself, e.g. piece by piece
        else if (typeof reply === "function") reply(response);
        else if (!received.givenUp)
          send(answer ? (reply?.[STATUS] ?? 200) : 404, "application/json", JSON.stringify(reply));
      });
      return;
    }
    const asset = path.join(dist, decodeURIComponent(pathname));
    if (asset.startsWith(dist + path.sep) && path.extname(asset) && fs.existsSync(asset))
      send(200, TYPES[path.extname(asset)] || "application/octet-stream", fs.readFileSync(asset));
    else if (path.extname(pathname)) send(404, "text/plain", "");
    else send(200, "text/html; charset=utf-8", fs.readFileSync(path.join(dist, "index.html")));
  });
  t.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return { origin: `http://127.0.0.1:${server.address().port}`, requests, unanswered, state };
}

module.exports = {
  aiConfiguration,
  ...{ AT, LONG_NAME, LOST, SAMPLE, JOB_ID: UUID(1) },
  ...{ jobDetail, jobRoute, jobStatus, modelLimits, modelRole, modelSettings, refused, startPhoneSite }
};
