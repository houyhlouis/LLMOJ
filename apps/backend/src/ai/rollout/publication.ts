import type { DataSource, EntityManager } from "typeorm";

import { automaticIncident } from "./signals";

import { AiError } from "../ai.types";
import { manifestPublication } from "../ai-publication";
import { AiTestdataManifestEntity as Manifest } from "../ai-testdata-manifest.entity";
import { SettingsEntity } from "../../settings/settings.entity";

type Incident = "incorrectActivation" | "publicationCheck";
class ActivationFailure extends AiError {
  constructor(readonly reason: Incident) {
    super("CANDIDATE_DIGEST_MISMATCH");
  }
}

// Validate the written installation and its actual judging identity while
// holding the problem lock. A bad readback cannot publish even briefly.
export async function checkActivation(
  m: EntityManager,
  row: Manifest,
  read: () => Promise<{ dataVersion: string; count: number }>
) {
  if (!m.connection?.hasMetadata?.(SettingsEntity)) return;
  try {
    const stored = await m.findOneByOrFail(Manifest, { id: row.id });
    if (
      stored.digest !== row.digest ||
      stored.jobId !== row.jobId ||
      stored.problemId !== row.problemId ||
      stored.state !== "approved" ||
      !stored.installed
    )
      throw new ActivationFailure("incorrectActivation");
    if (manifestPublication(stored, await read()).publication.state !== "active")
      throw new ActivationFailure("publicationCheck");
  } catch (error) {
    if (error instanceof ActivationFailure) throw error;
    throw new ActivationFailure("publicationCheck");
  }
}

export async function guardPublication<T>(db: DataSource, operation: () => Promise<T>) {
  try {
    return await operation();
  } catch (error) {
    // The write was rolled back. The safety stop must survive independently.
    if (error instanceof ActivationFailure)
      await db.transaction("READ COMMITTED", m => automaticIncident(m, error.reason));
    throw error;
  }
}
