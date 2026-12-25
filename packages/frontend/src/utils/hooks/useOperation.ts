import { useRef } from "react";
import { v4 as uuid } from "uuid";

import { appState } from "@/appState";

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
  const operation = useRef<{ id: string; content: string } | null>(null);
  return async function run<R extends object, T extends { operationId?: string }>(
    request: R,
    send: (request: R & OperationIdentity) => Promise<T>
  ) {
    const expectedOwnerId = appState.currentUser?.id;
    const content = JSON.stringify([expectedOwnerId, request]);
    if (operation.current?.content !== content) operation.current = { id: uuid(), content };
    const current = operation.current;
    const result = await send({ ...request, operationId: current.id, expectedOwnerId });
    // An answer without the receipt, e.g. an empty one from a gateway, doesn't say that it's done
    if (result?.operationId !== current.id)
      throw new Error(
        appState.locale === "zh_CN"
          ? "服务器的回复不完整，请重试。重试不会重复执行。"
          : "The server's answer was incomplete. Try again; it won't be done twice."
      );
    if (operation.current === current) operation.current = null;
    return result;
  };
}
