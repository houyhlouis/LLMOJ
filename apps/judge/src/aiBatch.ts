import { AsyncLocalStorage } from "async_hooks";

import { detailsOf, NotStarted } from "./aiFailure";

export function inParallelGroup() {
  return !!current.getStore()?.parallel;
}
function needsIsolation(error: { qualityVerdict?: string }) {
  return ["TLE", "MLE"].includes(error?.qualityVerdict || detailsOf(error)?.verdict);
}

const current = new AsyncLocalStorage<{ stopped?: () => boolean; parallel: boolean; isolated?: boolean }>();
export function isolatedRetry() {
  return !!current.getStore()?.isolated;
}

const concurrent = new AsyncLocalStorage<{ failed: boolean; preparation?: Promise<void> }>();

/** Keep the publication probe independent of differential checks. Neither
 * branch can leave a live sandbox behind or launch after its sibling fails. */
export async function duringPreparation(prepare: () => Promise<void>, work: () => Promise<void>) {
  const state: { failed: boolean; preparation?: Promise<void> } = { failed: false };
  await concurrent.run(state, async () => {
    const guard = async (run: () => Promise<void>) => {
      try {
        await run();
      } catch (error) {
        state.failed = true;
        throw error;
      }
    };
    state.preparation = guard(prepare);
    const results = await Promise.allSettled([state.preparation, guard(work)]);
    for (const result of results)
      if (result.status === "rejected" && !(result.reason instanceof NotStarted)) throw result.reason;
    for (const result of results) if (result.status === "rejected") throw result.reason;
  });
}

export async function waitForPreparation() {
  const preparation = concurrent.getStore()?.preparation;
  if (preparation) await preparation;
}

/** A sibling may have failed while this run waited for memory or a directory. */
export function checkBatch() {
  if (current.getStore()?.stopped?.() || concurrent.getStore()?.failed)
    throw new NotStarted("A sibling run failed before this launch");
}

type Failure = (index: number, error: unknown) => void;
const propagate: Failure = (_, error) => {
  throw error;
};

/** A failed sibling may only suppress later launches. Earlier work must
 * finish, including an isolated resource retry, to decide the first error. */
async function settle<T>(work: (() => Promise<T>)[], runs: boolean, reject: Failure) {
  const parallel = runs && work.length > 1;
  let stop = work.length;
  const results = await Promise.allSettled(
    work.map((run, index) =>
      current.run({ parallel, stopped: () => index > stop }, async () => {
        try {
          return await run();
        } catch (error) {
          if (!parallel || !needsIsolation(error)) stop = Math.min(stop, index);
          throw error;
        }
      })
    )
  );
  const values: T[] = [];
  for (const [index, result] of results.entries()) {
    if (result.status === "fulfilled") {
      values.push(result.value);
      continue;
    }
    let error = result.reason;
    if (parallel && needsIsolation(error)) {
      try {
        // eslint-disable-next-line no-await-in-loop -- No compiler may overlap an isolated run.
        await waitForPreparation();
        // eslint-disable-next-line no-await-in-loop -- Resource confirmations never overlap.
        values.push(await current.run({ parallel: false, isolated: true }, work[index]));
        continue;
      } catch (retry) {
        error = retry;
      }
    }
    reject(index, error);
    break;
  }
  return values;
}

type Compare = () => Promise<void>;
export type DevelopmentCheck = () => Promise<Compare>;

/** Return the successful prefix when a caller must settle its remaining checks first. */
export async function developmentRuns<T>(work: (() => Promise<T>)[], capacity = 1, reject = propagate) {
  if (work.length > Math.min(capacity, 4)) throw new Error("Too many concurrent differential inputs");
  return await settle(work, true, reject);
}

export async function developmentChecks(work: DevelopmentCheck[], capacity = 1, reject = propagate) {
  const width = Math.max(1, Math.min(capacity, 4));
  for (let offset = 0; offset < work.length; offset += width) {
    let failure: { index: number; error: unknown };
    const failed: Failure = (index, error) => {
      failure = { index, error };
    };
    // A comparison in the successful prefix precedes a later launch failure.
    // eslint-disable-next-line no-await-in-loop -- Hold at most width outputs.
    const compare = await settle(work.slice(offset, offset + width), true, failed);
    // eslint-disable-next-line no-await-in-loop -- Finish comparisons before opening the next group.
    await settle(compare, false, failed);
    if (failure) {
      reject(offset + failure.index, failure.error);
      break;
    }
  }
}
