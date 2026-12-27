import { v7 as uuidWithTime } from "uuid";

import { appState } from "@/appState";

// The server remembers for 30 days what a key has made. After that the same key would make it once more.
const KEPT_MS = 29 * 24 * 60 * 60 * 1000;
/** Keys that were too old when they should have been sent again */
const givenUp = new Set<string>();

/**
 * Names one thing to be made, so that the server makes it once however often it's asked. The key says itself when it
 * was given (a UUID of version 7), so its age is known wherever it was kept meanwhile, e.g. in a draft.
 */
export const newOperationId = (): string => uuidWithTime();

/** Whether a key tells when it was given. Those in drafts of earlier versions of the site don't. */
export const tellsItsAge = (operationId: string) => operationId.charAt(14) === "7";

/**
 * Whether a key is too old to be sent again: nobody can tell any more whether it was used. It isn't given out again
 * either, so that somebody who has looked can send the same content as a new wish.
 */
export function isForgotten(operationId: string): boolean {
  // Another part of the site has rules of its own for its keys
  if (!tellsItsAge(operationId)) return false;
  if (!(Date.now() - parseInt(operationId.slice(0, 8) + operationId.slice(9, 13), 16) > KEPT_MS)) return false;
  givenUp.add(operationId);
  return true;
}

/**
 * Names what somebody wants to create, so that the server makes it once: the same content sent again by the same
 * account, because the answer got lost, carries the same key. Other content, another account or a second wish after
 * a success gets a new one.
 */
export class OperationKeys {
  private last: { content: string; ownerId: number; operationId: string } = null;

  of(content: unknown): { operationId?: string; expectedOwnerId?: number } {
    const ownerId = appState.currentUser?.id;
    // The server refuses the request itself
    if (!ownerId) return {};
    const text = JSON.stringify(content);
    if (this.last?.content !== text || this.last.ownerId !== ownerId || givenUp.delete(this.last.operationId))
      this.last = { content: text, ownerId, operationId: newOperationId() };
    return { operationId: this.last.operationId, expectedOwnerId: ownerId };
  }

  /** It exists now: the same content sent once more is meant to be another one. */
  done(operationId = this.last?.operationId) {
    // Something else may have been asked for meanwhile
    if (this.last?.operationId === operationId) this.last = null;
  }
}
