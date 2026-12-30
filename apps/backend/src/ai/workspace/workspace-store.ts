import { aiContractDigest } from "@libreoj/judge-protocol";
import type { DataSource, EntityManager } from "typeorm";

import { transactionWithRetry } from "../../database/transaction-retry";
import { AiError } from "../ai.types";
import {
  artifactRows,
  sameRef,
  toArtifact,
  visible,
  type AiArtifactStore,
  type ArtifactView
} from "../artifact/artifact-store";
import { EMPTY_HEAD, lockJob, type LockedJob } from "../operation/job-lock";
import type { Lease } from "../operation/lease";
import type { AiOperationEntity } from "../operation/operation.entity";
import { ref, type JobScope, type Ref } from "../v2/contracts";
import { check, digest, list, object, refine, string, version, type Parsed } from "../v2/schema";

const path = refine(
  string(240, /^(?:problem|src|experiments|development-cases|reports)(?:\/[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,79}){1,4}$/),
  name => !name.includes("..")
);
const entry = object({ name: path, ref });
export type WorkspaceEntry = Parsed<typeof entry>;
const manifest = refine(
  object({ version, base: digest, entries: list(entry, 256) }),
  value =>
    value.entries.every((item, i, items) => i === 0 || item.name > items[i - 1].name) &&
    new Set(value.entries.map(item => item.ref.id)).size === value.entries.length
);

export class AiWorkspaceStore {
  constructor(
    private readonly db: DataSource,
    private readonly artifacts: AiArtifactStore
  ) {}

  async prepare(lease: Lease, base: string, entries: WorkspaceEntry[]) {
    const data = manifest.parse({
      version: 1,
      base,
      entries: [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    });
    const saved = await this.artifacts.put(
      lease,
      {
        role: "workspace",
        name: "workspace",
        visibility: "author",
        origin: "system",
        parents: data.entries.map(item => item.ref),
        expiresAt: null
      },
      Buffer.from(JSON.stringify(data))
    );
    return saved.ref;
  }

  private async load(scope: JobScope, handle: Ref) {
    const { info, bytes } = await this.artifacts.read(scope, handle, "verifier");
    check(info.role === "workspace" && info.origin === "system");
    const data = manifest.parse(JSON.parse(bytes.toString("utf8")));
    check(
      data.entries.length === info.parents.length && data.entries.every((item, i) => sameRef(item.ref, info.parents[i]))
    );
    return data;
  }

  async snapshot(scope: JobScope, view: ArtifactView) {
    const { head } = await transactionWithRetry(this.db, "READ COMMITTED", manager => lockJob(manager, scope));
    if (!head) return { digest: EMPTY_HEAD, revision: 0, entries: [] as WorkspaceEntry[] };
    const { entries } = await this.load(scope, head);
    const rows = await artifactRows(
      this.db.manager,
      scope,
      entries.map(item => item.ref)
    );
    return { digest: head.digest, revision: head.revision, entries: entries.filter((_, i) => visible(rows[i], view)) };
  }

  /** Read immutable bytes before taking SQL locks, then bind this exact reference again inside the commit. */
  async candidate(scope: JobScope, handle: Ref) {
    const candidate = ref.parse(handle);
    const data = await this.load(scope, candidate);
    return { ref: candidate, base: data.base, parents: aiContractDigest(data.entries.map(item => item.ref)) };
  }
}

export type Candidate = Awaited<ReturnType<AiWorkspaceStore["candidate"]>>;

export async function checkWorkspace(
  manager: EntityManager,
  job: LockedJob,
  row: AiOperationEntity,
  candidate: Candidate
) {
  if ((job.head?.digest ?? EMPTY_HEAD) !== row.workspaceHead || candidate.base !== row.workspaceHead)
    throw new AiError("WORKSPACE_CONFLICT");
  const [saved] = await artifactRows(manager, job, [candidate.ref]);
  const info = toArtifact(saved);
  if (
    saved.operationId !== row.id ||
    info.role !== "workspace" ||
    info.origin !== "system" ||
    info.ref.revision <= (job.head?.revision || 0) ||
    aiContractDigest(info.parents) !== candidate.parents
  )
    throw new AiError("WORKSPACE_CONFLICT");
  const files = await artifactRows(manager, job, info.parents);
  check(files.every(file => file.role !== "workspace"));
}
