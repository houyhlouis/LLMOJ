import { EntityManager } from "typeorm";

import { ScoringSubmission, scoreContest, rankContest } from "./contest-scoring";

export type ContestScores = ReturnType<typeof scoreContest>;
export type VirtualScores = (ContestScores[number] & { virtual?: true; virtualStartTime?: Date })[];
export type ScoreProblems = { id: number; weight: number }[];
interface Prefix {
  through: number;
  includeVirtual: boolean;
  rows: VirtualScores;
  bytes: number;
}
export interface ContestTimeline {
  submissions: ScoringSubmission[];
  virtualStarts: Map<number, Date>;
  snapshots: Map<string, Prefix>;
  previous?: Prefix & { changed: Set<number> };
}

export interface ScoreEntry<T> {
  key: string;
  revision: string;
  lastChange?: string;
  at: number;
  scores: Promise<T>;
  value?: T;
  baseBytes?: number;
  bytes: number;
}
export type ScoreCache<T> = Map<number | string, ScoreEntry<T>>;

export function boundCache<T>(cache: ScoreCache<T>, virtual: boolean) {
  const limit = (virtual ? 32 : 16) * 1024 * 1024;
  let used = 0;
  for (const entry of cache.values()) used += entry.bytes;
  while (cache.size > (virtual ? 8 : 50) || used > limit) {
    const first = cache.keys().next().value;
    used -= cache.get(first).bytes;
    cache.delete(first);
  }
}

export function scoreBytes(rows: VirtualScores) {
  let bytes = rows.length * 192;
  for (const row of rows)
    for (const problem of Object.values(row.problems)) bytes += 256 + 96 * (problem.subtasks?.length ?? 0);
  return bytes;
}

export function timelineBytes(timeline: ContestTimeline) {
  let bytes = timeline.virtualStarts.size * 96;
  for (const row of timeline.submissions) {
    bytes += 256 + (row.subtasks?.length ?? 0) * 96;
    if (row.scoring) bytes += 2 * JSON.stringify(row.scoring).length + row.scoring.subtasks.length * 256;
  }
  return bytes;
}

// A sequence number alone cannot detect an earlier insert committing late. The exact
// count difference must match all the visible new rows, independently in each scope.
// Compaction, late commits, unknown owners and bulk changes fall back to full scoring.
export async function changedOwners<T>(
  db: EntityManager,
  contestId: number,
  previous: ScoreEntry<T>,
  revision: string
): Promise<Set<number> | undefined> {
  const before = previous.revision.split(":");
  const counts = revision.split(":").map((n, i) => Number(BigInt(n) - BigInt(before[i])));
  if (counts.some(n => n < 0) || counts.reduce((a, b) => a + b, 0) > 256) return undefined;
  const changes: { submitterId: number; isVirtual: number }[] = await db.query(
    `SELECT submitterId,isVirtual FROM contest_score_change WHERE contestId=? AND id>?${
      counts.length === 1 ? " AND isVirtual=0" : ""
    } LIMIT 257`,
    [contestId, previous.lastChange]
  );
  const affected = new Set<number>();
  for (const row of changes) {
    if (!row.submitterId || --counts[Number(row.isVirtual)] < 0) return undefined;
    affected.add(row.submitterId);
  }
  return counts.every(n => n === 0) ? affected : undefined;
}

export function updateRanks<T extends ContestScores[number]>(prior: T[], changed: Set<number>, rows: T[]): T[] {
  return rankContest(prior.filter(row => !changed.has(row.userId)).concat(rows));
}

function prefixEnd(rows: ScoringSubmission[], cutoff: number) {
  let low = 0;
  let high = rows.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (+rows[middle].submitTime <= cutoff) low = middle + 1;
    else high = middle;
  }
  return low;
}

export function scorePrefix(
  timeline: ContestTimeline,
  score: (input: ScoringSubmission[], end: number) => ContestScores,
  through: number,
  includeVirtual: boolean
) {
  const { submissions, snapshots, virtualStarts } = timeline;
  const end = prefixEnd(submissions, through);
  const key = `${includeVirtual}:${end}`;
  const cached = snapshots.get(key);
  if (cached) return cached.rows;
  const prior =
    timeline.previous?.includeVirtual === includeVirtual
      ? timeline.previous
      : [...snapshots.values()].reverse().find(p => p.includeVirtual === includeVirtual);
  let changed: Set<number>;
  if (prior) {
    const boundary = prefixEnd(submissions, prior.through);
    if (Math.abs(boundary - end) < 1024) {
      changed = new Set(prior === timeline.previous ? timeline.previous.changed : []);
      for (let i = Math.min(boundary, end); i < Math.max(boundary, end); i++) changed.add(submissions[i].submitterId);
    }
  }
  let input = submissions;
  if (changed || !includeVirtual) {
    input = [];
    for (let i = 0; i < end; i++) {
      const s = submissions[i];
      if ((!changed || changed.has(s.submitterId)) && (includeVirtual || !virtualStarts.has(s.submitterId)))
        input.push(s);
    }
  }
  const fresh: VirtualScores = score(input, Math.min(input.length, end)).map(row => {
    const start = virtualStarts.get(row.userId);
    return start ? { ...row, virtual: true, virtualStartTime: start } : row;
  });
  const rows = changed ? updateRanks(prior.rows, changed, fresh) : fresh;
  timeline.previous = undefined;
  snapshots.set(key, { through, includeVirtual, rows, bytes: scoreBytes(rows) });
  if (snapshots.size > 8) snapshots.delete(snapshots.keys().next().value);
  return rows;
}
