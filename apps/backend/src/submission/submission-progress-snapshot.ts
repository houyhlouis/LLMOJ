import type { Redis } from "ioredis";
import type { DataSource } from "typeorm";

import { SubmissionProgress, SubmissionProgressType } from "./submission-progress.interface";
import type { SubmissionEventType } from "./submission-progress.service";

export interface ProgressAttempt {
  taskId: string;
  fence: number;
  sequence: number;
}

interface Packet {
  submissionId: number;
  type: SubmissionEventType;
  progress?: SubmissionProgress;
  attempt?: ProgressAttempt;
  expiresAt?: number;
}

export const pendingKey = (id: number) => `submission-progress:v2:${id}`;
export const PENDING_SECONDS = 120;

export function parsePacket(message: string): Packet | null {
  try {
    const packet: Packet = JSON.parse(message);
    if (!Number.isSafeInteger(packet?.submissionId)) return null;
    if (packet.progress && packet.progress.progressType !== SubmissionProgressType.Finished) {
      const { attempt, expiresAt } = packet;
      if (
        !attempt?.taskId ||
        !Number.isSafeInteger(attempt.fence) ||
        attempt.fence <= 0 ||
        !Number.isSafeInteger(attempt.sequence) ||
        attempt.sequence <= 0 ||
        !(expiresAt > Date.now())
      )
        return null;
    }
    return packet;
  } catch {
    return null;
  }
}

export async function pendingSnapshots(
  redis: Redis,
  db: DataSource,
  ids: number[]
): Promise<Map<number, SubmissionProgress>> {
  const unique = [...new Set(ids)];
  const pending = new Map<number, SubmissionProgress>();
  /* eslint-disable no-await-in-loop -- Bound both Redis responses and SQL parameters for a list. */
  for (let i = 0; i < unique.length; i += 100) {
    const group = unique.slice(i, i + 100);
    const packets = (await redis.mget(...group.map(pendingKey))).map(parsePacket);
    const candidates = new Map<number, Packet>();
    packets.forEach((packet, index) => {
      if (packet?.attempt && packet.submissionId === group[index]) candidates.set(group[index], packet);
    });
    if (!candidates.size) continue;
    const rows = await db.query(
      "SELECT s.id,s.taskId,j.fence FROM submission s JOIN judge_job j ON j.taskId=BINARY s.taskId " +
        "WHERE s.status='Pending' AND j.state='Leased' AND j.leaseUntil>NOW(3) AND s.id IN (?)",
      [[...candidates.keys()]]
    );
    for (const row of rows) {
      const packet = candidates.get(row.id);
      if (
        packet?.attempt.taskId === row.taskId &&
        packet.attempt.fence === Number(row.fence) &&
        packet.expiresAt > Date.now()
      )
        pending.set(row.id, packet.progress);
    }
  }
  /* eslint-enable no-await-in-loop */
  return pending;
}
