// A missing occurrence in a complete event stream proves zero. Explicit null
// and missing measurements on an operation that ran still carry no value.
export function tracedCount(measurements, name) {
  const counts = measurements?.counters;
  if (!measurements?.complete || !counts) return null;
  if (Object.hasOwn(counts, name)) return Number.isSafeInteger(counts[name]) && counts[name] >= 0 ? counts[name] : null;
  if (name.endsWith("Bytes")) {
    const leg = name === "stateBytes" ? "checkpoint" : name.slice(0, -5);
    if (tracedCount(measurements, leg) !== 0) return null;
  }
  if (name === "logicalGenerations" && tracedCount(measurements, "post") !== 0) return null;
  return 0;
}

// Older reports can contain a numeric total for the winner despite a
// disagreement with the physical lease ledger. Withhold those totals too.
export function judgeWorkKnown(row) {
  const unknown = row.reconciliation?.unknown;
  if (
    row.measurements?.complete === false ||
    row.measurements?.counters?.missingTelemetry ||
    unknown?.attemptIdentity?.unmatched ||
    unknown?.judgeAttempts?.difference
  )
    return false;
  if (row.judgeOperations?.some(task => task.attempts?.length > 1))
    return row.measurements?.complete === true && row.reconciliation?.measured?.attemptIdentity > 0;
  return true;
}

// Compare independent observations, keeping both values even when a detector has only partial coverage.
export function reconcile(result) {
  const { measurements, providerLog, judgeOperations, usageRows, storage, observedCheckpoints } = result;
  const counts = measurements?.counters;
  const measured = {};
  const unknown = {};
  const comparable = (name, values, cause) => {
    const numbers = Object.values(values);
    if (!numbers.every(Number.isFinite)) unknown[name] = { values, cause };
    else if (numbers.every(n => Math.abs(n - numbers[0]) < 1e-9)) measured[name] = numbers[0];
    else unknown[name] = { values, cause: "observations differ", difference: numbers.at(-1) - numbers[0] };
  };
  const count = name => tracedCount(measurements, name);
  for (const [logName, rowName, span] of [
    ["generate", "posts", "post"],
    ["poll", "polls", "poll"],
    ["search", "searches", "searchCall"]
  ]) {
    comparable(
      rowName,
      {
        provider: providerLog?.filter(row => row.operation === logName).length ?? null,
        ledger: usageRows?.[rowName] ?? null,
        spans: count(span)
      },
      !providerLog ? "no independent provider log" : "missing usage ledger or trace"
    );
  }
  if (providerLog?.some(row => row.operation === "poll" && row.status >= 400)) {
    const retried = providerLog.filter(
      (row, index) =>
        row.operation === "poll" &&
        row.status >= 400 &&
        providerLog.slice(index + 1).some(later => later.operation === "poll" && later.generation === row.generation)
    );
    comparable("pollRetries", { provider: retried.length, traced: count("pollRetries") }, "missing retry waits");
  }
  const account = measurements?.accounting;
  comparable(
    "tokens",
    {
      provider: result.tokens,
      ledger:
        account?.complete && account.input != null && account.output != null ? account.input + account.output : null
    },
    "missing or incomplete reported usage"
  );
  comparable("cost", { provider: result.cost, ledger: account?.cost }, "missing usage or dated prices");
  if (result.provider === "live") {
    for (const key of ["tokens", "cost"]) {
      unknown[key] = { cause: "no independent provider log" };
      delete measured[key];
    }
  }
  const operations = measurements?.operations;
  const physical = operations?.filter(s => !s.missingTelemetry && s.reuse !== "collected-again");
  const attempts = judgeOperations?.flatMap(row => row.attempts.filter(a => a.outcome !== "NotPrepared"));
  const tracedIds = new Set(physical?.map(row => row.leaseId ?? row.attemptId));
  comparable(
    "judgeAttempts",
    {
      recorded: attempts?.length ?? null,
      traced: operations && !measurements.operationsOmitted ? tracedIds.size : null
    },
    "missing judge ledger or physical spans"
  );
  if (operations && judgeOperations) {
    let unmatched = 0;
    for (const row of judgeOperations) {
      const leases = row.attempts.filter(a => a.outcome !== "NotPrepared");
      for (const attempt of leases) {
        const matched = physical.some(
          span =>
            (!row.operationKey || span.logicalId === row.operationKey) &&
            (!row.leaseTask || span.leaseTask === row.leaseTask) &&
            (attempt.leaseId && span.leaseId
              ? span.leaseId === attempt.leaseId &&
                (attempt.outcome !== "Finished" || !row.attemptId || span.attemptId === row.attemptId)
              : leases.length === 1 && row.attemptId && span.attemptId === row.attemptId)
        );
        if (!matched) unmatched++;
      }
    }
    if (
      unmatched ||
      measurements.operationsOmitted ||
      counts?.missingTelemetry ||
      !measurements.complete ||
      tracedIds.size !== attempts.length
    ) {
      unknown.attemptIdentity = { cause: "worker attempt unavailable, unacknowledged, or unmatched", unmatched };
    } else measured.attemptIdentity = attempts.length;
  } else unknown.attemptIdentity = { cause: "no attempt identities from this build" };
  for (const [leg, plural] of [
    ["upload", "uploads"],
    ["download", "downloads"],
    ["copy", "copies"],
    ["readback", "readbacks"]
  ]) {
    for (const [key, label] of [
      [leg, plural],
      [leg + "Bytes", leg + "Bytes"]
    ]) {
      comparable(
        label,
        { observed: storage?.[label] ?? null, traced: count(key) },
        key === "copyBytes" && storage?.copies
          ? "server-side copy length unavailable over HTTP"
          : "storage observer or trace unavailable"
      );
    }
  }
  for (const [name, field] of [
    ["checkpoint", "count"],
    ["stateBytes", "stateBytes"]
  ])
    comparable(
      name,
      { observed: observedCheckpoints?.[field] ?? null, traced: count(name) },
      "SQL observer or trace unavailable"
    );
  if (
    measurements?.criticalPathMs != null &&
    measurements.slowest &&
    measurements.complete &&
    measurements.criticalPath
  ) {
    measured.criticalPathMs = measurements.criticalPathMs;
    measured.slowest = measurements.slowest;
    measured.path = measurements.criticalPath.map(item => (item.role ? item.kind + "/" + item.role : item.kind));
  } else unknown.criticalPath = { cause: measurements ? "incomplete dependency chain" : "build has no event traces" };
  return { measured, unknown, complete: Object.keys(unknown).length === 0 };
}
