import { createHash } from "crypto";

import { CONTROL_BYTES, CONTROL_ITEMS, aiContractDigest } from "@libreoj/judge-protocol";

import type { Batch, ControlScope, ControlCase } from "./controls";
import { packageCase, type PackageReview, type Member } from "./coverage";
import { unproven } from "./evidence";

import type { FileService } from "../../file/file.service";
import type { ProblemDataVersionEntity } from "../../problem/problem-data-version.entity";
import { dataVersionDigest } from "../../problem/problem-data-version.service";
import type { ProblemJudgeInfoTraditional } from "../../problem-type/types/traditional/problem-judge-info.interface";

type Store = Pick<FileService, "getContentHashes" | "getFileSizes" | "hashStoredObject" | "readObject">;
type Version = Pick<
  ProblemDataVersionEntity,
  "problemId" | "id" | "digest" | "problemType" | "judgeInfo" | "testData" | "samples"
>;
type Pin = Pick<Version, "problemId" | "id" | "digest">;
const hash = (b: Buffer) => createHash("sha256").update(b).digest("hex");

// The caller holds current read authority and passes the immutable active
// version. In particular do not call current(), which can repair a stale pin.
export async function inspectVersion(version: Version, pin: Pin, files: Store, authorize: () => Promise<unknown>) {
  await authorize();
  const info = version.judgeInfo as ProblemJudgeInfoTraditional;
  if (
    version.problemId !== pin.problemId ||
    version.id !== pin.id ||
    version.digest !== pin.digest ||
    version.problemType !== "Traditional" ||
    version.testData.length > 20000 ||
    dataVersionDigest(version) !== pin.digest ||
    !info?.subtasks?.length ||
    info.subtasks.length > 1000
  )
    throw unproven();
  const subtasks = info.selfEval?.subtaskIds?.slice() || info.subtasks.map((_, i) => i + 1);
  if (
    subtasks.length !== info.subtasks.length ||
    new Set(subtasks).size !== subtasks.length ||
    subtasks.some(id => !Number.isInteger(id) || id < 1 || id > 1000)
  )
    throw unproven();
  const byName = new Map(version.testData.map(f => [f.filename, { ...f }]));
  if (byName.size !== version.testData.length) throw unproven();
  const pairs = info.subtasks.flatMap((group, i) =>
    group.testcases.map(test => ({
      subtask: subtasks[i],
      input: byName.get(test.inputFile),
      output: byName.get(test.outputFile),
      time: test.timeLimit ?? group.timeLimit ?? info.timeLimit,
      memory: test.memoryLimit ?? group.memoryLimit ?? info.memoryLimit
    }))
  );
  if (pairs.length > 1000 || pairs.some(p => !p.input || !p.output)) throw unproven();
  const entries = pairs.flatMap(p => [p.input, p.output]);
  const uuids = [...new Set(entries.map(f => f.uuid))];
  const hashes = await files.getContentHashes(uuids, undefined, true);
  if (uuids.some(id => !Object.prototype.hasOwnProperty.call(hashes, id))) throw unproven();
  const sizes = await files.getFileSizes(uuids);
  const records = new Map<string, Member["input"]>();
  let total = 0;
  for (const [i, id] of uuids.entries()) {
    const size = sizes[i];
    total += size;
    if (!Number.isSafeInteger(size) || size < 0 || size > 256 * 1024 * 1024 || total > 8 * 1024 ** 3) throw unproven();
    let sha256 = hashes[id];
    if (!sha256) {
      // eslint-disable-next-line no-await-in-loop -- Read historical objects one at a time without backfill.
      await authorize();
      // eslint-disable-next-line no-await-in-loop -- Bounded streaming hash.
      const stored = await files.hashStoredObject(id, size);
      if (stored.size !== size) throw unproven();
      sha256 = stored.sha256;
    }
    if (!/^[a-f0-9]{64}$/.test(sha256)) throw unproven();
    records.set(id, { size, sha256 });
  }
  if (entries.some(f => f.sha256 && f.sha256 !== records.get(f.uuid).sha256)) throw unproven();
  const cases = pairs.map(({ subtask, input, output }, i) => ({
    index: i + 1,
    subtask,
    input: records.get(input.uuid),
    output: records.get(output.uuid)
  }));
  const read = async (id: string) => {
    await authorize();
    const expected = records.get(id);
    const bytes = await files.readObject(id, expected.size);
    if (bytes.length !== expected.size || hash(bytes) !== expected.sha256) throw unproven();
    return bytes;
  };
  // Authorize and load one pair at a time to keep private bytes bounded.
  async function* batches(scope: ControlScope, programs: Batch["programs"]): AsyncGenerator<Batch> {
    const budget = CONTROL_BYTES - 1024 - Buffer.byteLength(JSON.stringify(programs));
    let fixtures: ControlCase[] = [];
    let remaining = budget;
    const seen = new Set<string>();
    const batch = (): Batch => ({
      scope,
      purpose: "existing",
      fixtures,
      programs: programs.filter(p => fixtures.some(f => p.subtasks.includes(f.item.subtask)))
    });
    for (const [i, pair] of pairs.entries()) {
      const { input, output, subtask } = cases[i];
      const key = aiContractDigest([subtask, input, output]);
      const size = 4 * (Math.ceil(input.size / 3) + Math.ceil(output.size / 3)) + 128;
      // An oversized pair or incompatible per-case limits remain unknown.
      if (
        seen.has(key) ||
        size > budget ||
        !programs.some(p => p.subtasks.includes(subtask)) ||
        programs.some(
          p =>
            p.subtasks.includes(subtask) &&
            (pair.time !== scope.profiles.roles.std?.timeLimitMs ||
              pair.memory !== scope.profiles.roles.std?.memoryLimitMiB)
        )
      )
        continue;
      seen.add(key);
      if (fixtures.length >= CONTROL_ITEMS || size > remaining) {
        // eslint-disable-next-line no-await-in-loop -- Recheck before handing over a private batch.
        await authorize();
        yield batch();
        remaining = budget;
        fixtures = [];
      }
      // eslint-disable-next-line no-await-in-loop -- Bounded reads.
      const actual = await read(pair.input.uuid);
      // eslint-disable-next-line no-await-in-loop -- Bounded reads.
      const answer = await read(pair.output.uuid);
      fixtures.push(packageCase(subtask, actual, answer));
      remaining -= size;
    }
    await authorize();
    if (fixtures.length) yield batch();
  }
  await authorize();
  const members: Pick<PackageReview, "cases" | "subtasks"> = { cases, subtasks };
  return { members, batches };
}
