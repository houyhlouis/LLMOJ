import { AsyncLocalStorage } from "async_hooks";

import { detailsOf, NotStarted } from "./aiFailure";

export function inParallelGroup() {
  return !!current.getStore()?.parallel;
}
function needsIsolation(error: { qualityVerdict?: string }) {
  return ["TLE", "MLE"].includes(error?.qualityVerdict || detailsOf(error)?.verdict);
}

const current = new AsyncLocalStorage<{ failed: boolean; parallel: boolean; isolated?: boolean }>();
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
  if (current.getStore()?.failed || concurrent.getStore()?.failed)
    throw new NotStarted("A sibling run failed before this launch");
}

async function settle<T>(work: (() => Promise<T>)[], runs = false) {
  const state = { failed: false, parallel: runs && work.length > 1 };
  const results = await current.run(state, () =>
    Promise.allSettled(
      work.map(async run => {
        try {
          return await run();
        } catch (error) {
          if (!state.parallel || !needsIsolation(error)) state.failed = true;
          throw error;
        }
      })
    )
  );
  const values: T[] = [];
  let skipped: NotStarted;
  for (const [index, result] of results.entries()) {
    if (result.status === "rejected") {
      if (result.reason instanceof NotStarted) {
        skipped = result.reason;
        continue;
      }
      if (!state.failed && state.parallel && needsIsolation(result.reason)) {
        // All siblings settled. Only the isolated retry decides this check.
        // eslint-disable-next-line no-await-in-loop -- No compiler may overlap an isolated run.
        await waitForPreparation();
        // eslint-disable-next-line no-await-in-loop -- Resource confirmations never overlap.
        values.push(await current.run({ failed: false, parallel: false, isolated: true }, work[index]));
        continue;
      }
      if (state.parallel && needsIsolation(result.reason)) continue;
      throw result.reason;
    }
    values.push(result.value);
  }
  if (skipped) throw skipped;
  return values;
}

type Compare = () => Promise<void>;
export type DevelopmentCheck = () => Promise<Compare>;

/** Independent inputs within the same bounded wave. */
export async function developmentRuns<T>(work: (() => Promise<T>)[], capacity = 1) {
  if (work.length > Math.min(capacity, 4)) throw new Error("Too many concurrent differential inputs");
  return await settle(work, true);
}

/** Independent roles or inputs. Start the comparisons together, after
 * the run barrier. No later group can start after an infrastructure failure. */
export async function developmentChecks(work: DevelopmentCheck[], capacity = 1) {
  const width = Math.max(1, Math.min(capacity, 4));
  for (let offset = 0; offset < work.length; offset += width) {
    // eslint-disable-next-line no-await-in-loop -- The assignment holds at most width results at a time.
    const compare = await settle(work.slice(offset, offset + width), true);
    // eslint-disable-next-line no-await-in-loop -- Stop before opening the next group on any failure.
    await settle(compare);
  }
}
