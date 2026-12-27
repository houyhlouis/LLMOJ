import { appState } from "@/appState";

const MAX_LISTS = 20;

/** What the server says about a page of a list: where the ones beside it begin, if there are any */
interface PageAnswer {
  nextCursor?: string | null;
  previousCursor?: string | null;
}

/**
 * The page that an address asks for. One without a number asks for the list from its top, as it is now, whatever has
 * been read before.
 */
export const pageOf = (query: string | undefined): number | undefined => Math.max(1, parseInt(query)) || undefined;

/** For the pagination below a list. A page without entries, e.g. behind the last one, has no neighbours to go by. */
export const pageNeighbours = (answer: PageAnswer, entries: unknown[]) =>
  entries.length && answer.nextCursor !== undefined && answer.previousCursor !== undefined
    ? { before: !!answer.previousCursor, after: !!answer.nextCursor }
    : undefined;

/**
 * Where the pages of the site's lists begin, as far as somebody has read them in this tab. Whoever goes on to the next
 * page, or back, finds the entries that follow or come before the ones just seen, although others have been added or
 * removed meanwhile. A page that's opened directly is counted from the top.
 */
class PageCursors {
  private readonly lists = new Map<string, Map<number, string>>();

  /** `list` says what is listed and in which order. Another account may see other entries. */
  private pages(list: unknown): Map<number, string> {
    const key = JSON.stringify([appState.token, appState.locale, list]);
    const pages = this.lists.get(key) ?? new Map<number, string>();
    // The list that was read last is the last one to be forgotten
    this.lists.delete(key);
    this.lists.set(key, pages);
    if (this.lists.size > MAX_LISTS) this.lists.delete(this.lists.keys().next().value);
    return pages;
  }

  /** What to add to the request for a page (`pageOf`) */
  at(list: unknown, page?: number): { cursor?: string } {
    const pages = this.pages(list);
    if (!page) pages.clear();
    const cursor = pages.get(page);
    return cursor ? { cursor } : {};
  }

  /** Remembers what an answer says about the pages beside it */
  learn(list: unknown, page = 1, answer: PageAnswer) {
    const pages = this.pages(list);
    // The ones behind the next page began where this page used to end
    for (const known of [...pages.keys()]) if (known > page) pages.delete(known);
    if (answer.nextCursor) pages.set(page + 1, answer.nextCursor);
    if (answer.previousCursor && page > 1) pages.set(page - 1, answer.previousCursor);
  }

  /** After a refusal: the next try counts from the top again */
  forget(list: unknown) {
    this.pages(list).clear();
  }
}

export const pageCursors = new PageCursors();
