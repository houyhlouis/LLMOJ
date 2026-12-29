/** Keep shared files and descriptors alive until every user has stopped,
 * including when an earlier operation failed. Preserve that first error. */
export async function waitForAll<T extends readonly unknown[] | []>(operations: T) {
  try {
    return await Promise.all(operations);
  } catch (error) {
    await Promise.allSettled(operations);
    throw error;
  }
}
