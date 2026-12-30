import { MILESTONES, type Milestone, type Span } from "./trace";

const roots = new Set(["job", "delivery"]);
const waits = new Set(["jobQueue", "remoteQueue", "reviewWait"]);
const local = (span: Span) =>
  (span.worker === "backend" || span.kind === "judge") &&
  !waits.has(span.kind) &&
  !MILESTONES.includes(span.kind as Milestone);
const clock = (span: Span) =>
  Number.isFinite(span.startMs) && Number.isFinite(span.endMs) && span.endMs >= span.startMs;

type PathItem = Pick<Span, "id" | "logicalId" | "kind" | "role" | "durationMs">;

/** The judge envelope is timed here. Its worker's clock is only meaningful within
 * that invocation and cannot decide which branch the backend waited for. */
export function dependencyPath(spans: Span[], expectedClaims?: number) {
  const byId = new Map<string, Span>();
  const claims = new Map<number, Span>();
  const children = new Map<string, Span[]>();
  let broken = false;
  for (const span of spans) {
    if (byId.has(span.id)) broken = true;
    byId.set(span.id, span);
    if (span.kind === "job") {
      if (claims.has(span.attempt) || !Number.isSafeInteger(span.attempt) || span.attempt < 1) broken = true;
      claims.set(span.attempt, span);
    }
    if (roots.has(span.kind)) {
      if (span.parent != null || !clock(span)) broken = true;
    } else {
      const siblings = children.get(span.parent) || [];
      siblings.push(span);
      children.set(span.parent, siblings);
    }
  }
  const expected = expectedClaims ?? Math.max(0, ...claims.keys());
  const missingClaim = claims.size !== expected || [...claims.keys()].some(n => n > expected);
  const visited = new Set<string>();
  // Also validate remote, milestone and delivery links outside the selected path.
  const todo = spans.filter(span => roots.has(span.kind));
  while (todo.length) {
    const parent = todo.pop();
    if (visited.has(parent.id)) {
      broken = true;
      continue;
    }
    visited.add(parent.id);
    for (const child of children.get(parent.id) || []) {
      if (
        local(child) &&
        (!clock(child) || !clock(parent) || child.startMs < parent.startMs || child.endMs > parent.endMs)
      )
        broken = true;
      todo.push(child);
    }
  }
  const orphaned = visited.size !== spans.length;
  broken ||= orphaned;
  const path: PathItem[] = [];
  let serviceMs: number = null;
  let wallMs: number = null;
  let unattributedMs: number = null;
  if (!broken && !missingClaim && claims.size) {
    wallMs = 0;
    unattributedMs = 0;
    const stack = [...claims.values()].sort((a, b) => b.attempt - a.attempt);
    while (stack.length) {
      const operation = stack.pop();
      const owner = operation.kind === "job";
      const elapsed = operation.endMs - operation.startMs;
      let cursor = operation.endMs;
      let own = elapsed;
      if (owner) wallMs += elapsed;
      const candidates = (children.get(operation.id) || [])
        .filter(local)
        .sort((a, b) => b.endMs - a.endMs || a.startMs - b.startMs || a.id.localeCompare(b.id));
      for (const child of candidates) {
        const duration = child.endMs - child.startMs;
        if (owner) serviceMs = (serviceMs ?? 0) + duration;
        if (child.endMs > cursor) continue;
        cursor = child.startMs;
        own -= duration;
        stack.push(child);
      }
      // Only the unmeasured gaps of a claim are unattributed. For nested operations
      // their enclosing timer measures the remaining work once.
      if (owner) unattributedMs += Math.max(0, own);
      else if (own > 0 || !candidates.length) {
        const { id, kind, role, logicalId } = operation;
        path.push({ id, kind, role, logicalId, durationMs: Math.max(0, own) });
      }
    }
  }
  const criticalPathMs = path.length ? Math.max(0, wallMs - unattributedMs) : null;
  const slowest = path.reduce<PathItem>(
    (best, item) => (!best || item.durationMs > best.durationMs ? item : best),
    null
  );
  return {
    wallMs,
    unattributedMs,
    criticalPathMs,
    slowest,
    serviceMs,
    criticalPath: path,
    broken,
    interrupted: missingClaim || orphaned
  };
}
