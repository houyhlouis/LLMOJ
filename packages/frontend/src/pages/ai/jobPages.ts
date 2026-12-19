import type { AiJobSummary, AiJobSummaryResponse } from "./api";

type Page = Extract<AiJobSummaryResponse, { unchanged: false }>;

/** The jobs of a section, newest first, down to where they were loaded; `nextCursor` is where the rest starts. */
export interface JobPages {
  jobs: AiJobSummary[];
  nextCursor: string | null;
}

// The server's order: newest first, then by ID among jobs created in the same microsecond
const isOlder = (job: AiJobSummary, than: AiJobSummary) =>
  job.createdAt < than.createdAt || (job.createdAt === than.createdAt && job.id < than.id);

/** The jobs below the end of a list that isn't empty. */
function below(list: AiJobSummary[], jobs: AiJobSummary[]) {
  const end = list[list.length - 1];
  return end ? jobs.filter(job => isOlder(job, end)) : [];
}

/**
 * A section whose first page changed. What was loaded below that page is read again, as far down as before, so jobs
 * that moved to another section or were deleted disappear, and jobs pushed down by new ones stay.
 */
export async function readAgain(
  head: JobPages,
  loaded: () => AiJobSummary[],
  loadPage: (cursor: string, limit: number) => Promise<Page>
): Promise<JobPages> {
  let { jobs, nextCursor } = head;
  for (;;) {
    const rest = nextCursor ? below(jobs, loaded()) : [];
    if (!rest.length) return { jobs, nextCursor };
    const page = await loadPage(nextCursor, Math.min(100, rest.length));
    jobs = [...jobs, ...page.jobs];
    nextCursor = page.nextCursor;
  }
}

/** The section as read again, with the jobs that were loaded below it meanwhile. */
export function withLoadedMeanwhile(read: JobPages, current: JobPages): JobPages {
  const rest = read.nextCursor ? below(read.jobs, current.jobs) : [];
  return rest.length ? { jobs: [...read.jobs, ...rest], nextCursor: current.nextCursor } : read;
}

/** A section with its next page. */
export function withPage(pages: JobPages, page: JobPages): JobPages {
  const known = new Set(pages.jobs.map(job => job.id));
  return { jobs: [...pages.jobs, ...page.jobs.filter(job => !known.has(job.id))], nextCursor: page.nextCursor };
}
