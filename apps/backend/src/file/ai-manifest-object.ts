import { randomUUID } from "crypto";

// Staged AI objects have no writable upload form. Their namespace also lets a disabled installation
// retain pending bytes without consulting the optional manifest ledger.
export function aiManifestObjectUuid(): string {
  const value = randomUUID();
  return `a1f1${value.slice(4, 14)}8${value.slice(15)}`;
}

export const isAiManifestObject = (uuid: string) =>
  /^a1f1[0-9a-f]{4}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(uuid);
