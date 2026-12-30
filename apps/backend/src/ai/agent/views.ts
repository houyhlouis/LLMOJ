import { choice, digest, flag, integer, list, nullable, object, optional, string } from "../v2/schema";

import { protocolView } from "../protocol/schema";

const count = nullable(integer());
const verdict = choice("passed", "counterexample", "rejected", "review");
const assurance = choice("samples", "independent-small", "none", "protocol");
const kind = choice(
  "compile",
  "run_samples",
  "validate_cases",
  "differential_test",
  "minimize_failure",
  "replay_failure"
);
const text = nullable(string(4096));
export const progressView = object({
  sessions: integer(),
  turns: integer(),
  tools: integer(),
  operations: integer(),
  maxOperations: integer(),
  checks: integer(),
  repairs: integer(),
  plannedCases: integer(),
  compiled: flag,
  samples: integer(),
  differential: integer(),
  error: nullable(string(96)),
  result: nullable(object({ verdict, assurance }))
});
export const resultView = object({
  protocol: optional(protocolView),
  verdict,
  assurance,
  decision: nullable(object({ question: string(1024), alternatives: list(string(512), 4, 1) })),
  reading: nullable(string(512)),
  reason: nullable(
    choice("request", "repeat", "limit", "attribution", "unstable", "inconclusive", "similar", "coverage")
  ),
  digest: nullable(digest),
  explanation: text,
  complexity: nullable(string(512)),
  explanationCurrent: flag,
  samples: integer(),
  confirmations: integer(),
  differential: nullable(object({ checked: integer(), distinct: integer(), compared: integer() })),
  checks: list(
    object({
      phase: choice("admission", "preflight", "final", "replay"),
      kind,
      subject: choice("solution", "oracle", "validator", "generator", "small-generator"),
      current: flag,
      requested: integer(),
      passed: integer(),
      cases: integer(),
      comparisons: integer(),
      outcome: choice("pass", "fail", "inconclusive"),
      failure: nullable(
        object({
          verdict: choice("compile", "invalid", "generator", "oracle", "mismatch", "runtime", "time", "memory"),
          input: text,
          expected: text,
          actual: text,
          diagnostic: text,
          truncated: flag,
          withheld: flag
        })
      )
    }),
    150
  ),
  repairs: list(
    object({
      before: digest,
      after: digest,
      check: integer(),
      diff: nullable(string(65536)),
      added: integer(),
      removed: integer(),
      truncated: flag
    }),
    3
  )
});
export const resourceView = object({
  costMicros: count,
  currency: nullable(string(3, /^[A-Z]{3}$/)),
  wallMs: count,
  assignments: integer(),
  cpuMs: count,
  cases: count,
  bytes: count,
  comparisons: count,
  launches: count,
  storedBytes: count,
  artifacts: count
});
