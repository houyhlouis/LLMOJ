import { createHash } from "crypto";

import { aiContractDigest } from "@libreoj/judge-protocol";
import type { EntityManager } from "typeorm";

import { sourceBlind, type Author } from "./policy";
import { unproven } from "./evidence";

import { AiJobEntity } from "../ai.entity";
import { AiArtifactEntity } from "../artifact/artifact.entity";
import { AiOperationEntity, AiSessionEntity } from "../operation/operation.entity";

export const sourceDigest = (source: string) => createHash("sha256").update(source).digest("hex");
export interface Origin {
  author: Author;
  source: string;
  session: string | null;
  artifactId: string;
  retained?: { jobId: string; artifactId: string };
  algorithm: string;
  invariants: string;
  // Derived from the authorized input artifacts of every turn in this context.
  reads: { author: Author; digest: string }[];
}
const keywords = new Set(
  "for while if else switch return int long void double float char bool const auto struct class vector map set continue break do unsigned static".split(
    " "
  )
);
function tokens(code: string) {
  if (Buffer.byteLength(code) > 262144) throw unproven();
  const plain = code.replace(/\/\*[\s\S]*?(?:\*\/|(?![\s\S]))|\/\/[^\r\n]*|^[ \t]*#include[^\n]*/gm, " ");
  return (plain.match(/[a-zA-Z_]\w*|\d+|\S/g) || []).map(word =>
    /^[a-zA-Z_]/.test(word) && !keywords.has(word) ? "_" : word
  );
}

// Compare structure even after renaming and reformatting. This is a review
// signal only. No textual distance proves algorithmic independence.
export function similarSolutions(sources: string[]) {
  if (sources.length > 5) throw unproven();
  const prints = sources.map(source => {
    const t = tokens(source);
    const shingles = new Set<string>();
    for (let i = 0; i + 8 <= t.length; i++) shingles.add(t.slice(i, i + 8).join(" "));
    return { exact: sourceDigest(t.join(" ")), shingles };
  });
  return prints.some((p, i) =>
    prints.slice(i + 1).some(q => {
      if (p.exact === q.exact) return true;
      const total = p.shingles.size + q.shingles.size;
      if (total < 32) return false;
      let same = 0;
      for (const s of p.shingles) if (q.shingles.has(s)) same++;
      return 2 * same >= 0.85 * total;
    })
  );
}

export function authorship(sources: { author: Author; code: string }[], origins: Origin[]) {
  if (origins.length > 5) throw unproven();
  const complete =
    origins.length === sources.length && new Set(origins.map(row => row.session)).size === origins.length;
  const bound = sources.map(({ author, code }) => ({ author, source: sourceDigest(code) }));
  const matched = bound.map(({ author, source }) => origins.find(o => o.author === author && o.source === source));
  const isolated =
    complete &&
    matched.every(
      o =>
        o &&
        (o.session || (o.author === "solution" && o.session === null)) &&
        o.algorithm?.trim() &&
        o.invariants?.trim() &&
        Array.isArray(o.reads) &&
        o.reads.length <= 4096 &&
        !o.reads.some(
          r =>
            sourceBlind(o.author).includes(r.author) ||
            r.author !== o.author ||
            bound.some(s => s.author !== o.author && s.source === r.digest)
        )
    );
  return { isolated, context: aiContractDigest(origins) };
}

// The source digest alone cannot attest who wrote a program. Resolve each
// immutable draft and the specific session and completed operation that made it.
export async function authoredSources(db: EntityManager, jobId: string, origins: Origin[]) {
  if (!origins.length || origins.length > 5 || new Set(origins.map(o => o.artifactId)).size !== origins.length)
    throw unproven();
  const authors = await Promise.all(
    origins.map(async origin => {
      let file = await db.findOneBy(AiArtifactEntity, { jobId, id: origin.artifactId });
      if (origin.retained) {
        const job = await db.findOneBy(AiJobEntity, { id: jobId });
        const pin = job?.input.verification?.repairedFrom;
        if (
          !pin ||
          pin.id !== origin.retained.jobId ||
          file?.origin !== "snapshot" ||
          file.visibility !== "holdout" ||
          file.ownerId !== job.ownerId ||
          file.digest !== origin.source ||
          file.role !== origin.author ||
          pin.artifact === origin.author ||
          (file.expiresAt && +file.expiresAt <= Date.now())
        )
          throw unproven();
        const prior = await db.findOneBy(AiJobEntity, { id: pin.id, ownerId: job.ownerId, problemId: job.problemId });
        if (
          !prior ||
          prior.revision !== pin.revision ||
          prior.status !== "failed" ||
          prior.input.verification?.baseline !== job.input.verification.baseline
        )
          throw unproven();
        file = await db.findOneBy(AiArtifactEntity, {
          jobId: pin.id,
          id: origin.retained.artifactId,
          ownerId: job.ownerId
        });
      }
      if (
        !file ||
        file.role !== origin.author ||
        file.digest !== origin.source ||
        file.sessionId !== origin.session ||
        (file.expiresAt && +file.expiresAt <= Date.now())
      )
        throw unproven();
      if (
        origin.author === "solution" &&
        !origin.session &&
        file.origin === "snapshot" &&
        file.visibility === "holdout"
      )
        return file.ownerId;
      if (
        !origin.session ||
        !file.operationId ||
        file.origin !== "model" ||
        file.visibility !== (origin.author === "solution" ? "development" : "independent")
      )
        throw unproven();
      const scope = { jobId: origin.retained?.jobId ?? jobId, ownerId: file.ownerId };
      const [session, operation] = await Promise.all([
        db.findOneBy(AiSessionEntity, { ...scope, id: origin.session }),
        db.findOneBy(AiOperationEntity, { ...scope, id: file.operationId, sessionId: origin.session })
      ]);
      if (
        !session ||
        session.status === "cancelled" ||
        (session.expiresAt && +session.expiresAt <= Date.now()) ||
        !(
          [origin.author, ...(origin.author === "solution" ? ["solver"] : [])].includes(session.role) ||
          (session.role === "verifier" &&
            ((["oracle", "challenge"].includes(origin.author) && session.ordinal === 1) ||
              (origin.author === "alternative" && session.ordinal === 2)))
        ) ||
        operation?.status !== "completed"
      )
        throw unproven();
      return file.ownerId;
    })
  );
  if (new Set(authors).size !== 1) throw unproven();
}
