import { AsyncLocalStorage } from "async_hooks";

import { storageCounts, type AiStorage } from "@libreoj/judge-protocol";

const active = new AsyncLocalStorage<AiStorage>();
export const withTransfers = <T>(work: () => T) => active.run(storageCounts(), work);
export const transfers = () => active.getStore();

export function startTransfer(kind: "upload" | "download") {
  const leg = active.getStore()?.[kind];
  if (leg) leg.requests++;
  return (bytes: number) => {
    if (leg) leg.bytes += bytes;
  };
}
