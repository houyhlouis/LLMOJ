import { useState } from "react";

import { appState } from "@/appState";
import { OperationKeys } from "../operationKey";

/** What identifies one deliberate action in its requests */
export interface OperationIdentity {
  operationId: string;
  /** The account the page belongs to. The server refuses if this browser has signed in as someone else since. */
  expectedOwnerId: number;
}

/**
 * For actions that create something each time, e.g. a Hack. A request keeps its random operation ID until its receipt
 * arrives: the server answers one it already has with the record it created then, so trying again after a lost reply or
 * an error can't create a second record.
 */
export function useOperation() {
  const [keys] = useState(() => new OperationKeys());
  return async function run<R extends object, T extends { operationId?: string }>(
    request: R,
    send: (request: R & OperationIdentity) => Promise<T>
  ) {
    const identity = keys.of(request) as OperationIdentity;
    const result = await send({ ...request, ...identity });
    // An answer without the receipt, e.g. an empty one from a gateway, doesn't say that it's done
    if (result?.operationId !== identity.operationId)
      throw new Error(
        appState.locale === "zh_CN"
          ? "服务器的回复不完整，请重试。重试不会重复执行。"
          : "The server's answer was incomplete. Try again; it won't be done twice."
      );
    keys.done(identity.operationId);
    return result;
  };
}
