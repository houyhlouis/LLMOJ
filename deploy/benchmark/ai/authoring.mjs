import { createRequire } from "node:module";
const { authoring } = createRequire(import.meta.url)("../../../apps/backend/src/ai/ai-import-benchmark.fixture.cjs");
export async function sample() {
  const rows = [];
  for (const track of ["T1", "T8"])
    for (const engine of ["legacy", "graph"]) {
      const cleanup = [];
      try {
        rows.push(await authoring({ after: fn => cleanup.push(fn) }, track, engine));
      } finally {
        for (const fn of cleanup.reverse()) await fn();
      }
    }
  return { fixture: "Addition, scripted responses and simulated judge, in-memory stores", rows };
}
if (import.meta.main) console.log(JSON.stringify(await sample(), null, 2));
