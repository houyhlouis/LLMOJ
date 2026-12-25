/** An expected owner binds a request even when the client did not send a retry key. */
export function operationOwnerChanged(user: { id: number } | undefined, expectedOwnerId?: number) {
  return expectedOwnerId !== undefined && (!user || expectedOwnerId !== user.id);
}
