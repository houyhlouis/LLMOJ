import { authorAs } from "./engine";

type Work = () => Promise<void>;
type Target = { index: number; author: Work; qualify: Work };

export interface Programs {
  generator: Work;
  checker: Work;
  validator: Work;
  protocol: Work;
  reference: (helpers?: Promise<void>) => Promise<void>;
  independent?: { prepare: () => void; basics: Work[]; alternative: Work; targets: Target[]; group?: Work };
}

/** Drain siblings even on failure. Releasing a job while a paid author is still running loses its result. */
export async function drain(tasks: Promise<unknown>[]) {
  const settled = await Promise.allSettled(tasks);
  for (const item of settled) if (item.status === "rejected") throw item.reason;
}

export async function legacyPrograms(nodes: Programs) {
  await nodes.generator();
  await nodes.checker();
  await nodes.validator();
  await nodes.protocol();
  await nodes.reference();
  const { independent } = nodes;
  if (!independent) return;
  independent.prepare();
  await drain(independent.basics.map(start => start()));
  await independent.alternative();
  for (const target of independent.targets) {
    // eslint-disable-next-line no-await-in-loop -- Preserve the captured serial order.
    await target.author();
    // eslint-disable-next-line no-await-in-loop -- Each target precedes its own check.
    if (!independent.group) await target.qualify();
  }
  await independent.group?.();
}

export function startAuthors(nodes: Programs) {
  const helpers = drain([nodes.checker(), nodes.validator()]);
  const reference = nodes.reference(helpers);
  const pending = drain([helpers, reference]);
  // Preparation has its own bounded checks. Observe a rejection now, then join it with the other authors.
  pending.catch(() => undefined);
  return pending;
}

export async function graphPrograms(nodes: Programs, authors: Promise<void>) {
  const { independent } = nodes;
  independent.prepare();
  const common = drain([
    authors,
    nodes.generator(),
    ...independent.basics.map(start => start()),
    independent.alternative()
  ]);
  await drain([
    common,
    ...independent.targets.map(async target => {
      await authorAs(`quality-challenge-${target.index}`, target.author);
      await common;
      if (!independent.group) await target.qualify();
    })
  ]);
  await independent.group?.();
}
