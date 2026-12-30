/**
 * A statement being edited, kept in this browser until it is saved, so that a reload, a closed tab or a lost session
 * doesn't lose it. It is stored with the code for contest problems, whose rules tell when a draft is deleted
 * (utils/contestDrafts.ts). There is one per account and problem, and one for a new problem.
 */
import { appState } from "@/appState";
import {
  createDraftWriter,
  currentDraftSession,
  DraftOwner,
  DraftSaveResult,
  loadDraft,
  removeDraft
} from "@/utils/contestDrafts";

import type { Locale } from "@/interfaces/Locale";
import type { SavedStatement, Statement } from "./statement";

/** In the place of the code's language */
const KEY = "statement";
/** Of the stored form: a draft of another one can't be read */
const VERSION = 1;

/** A request to create the problem that hasn't been answered. The same one again finds the problem if it exists. */
export interface CreationAttempt {
  operationId: string;
  type: string;
  statement: SavedStatement;
}

export interface StatementDraft {
  /** The version that was edited */
  base: SavedStatement;
  statement: Statement;
  activeLocale: Locale;
  /** Of a new problem */
  type?: string;
  attempt?: CreationAttempt;
}
type StoredDraft = StatementDraft & { savedAt: number };

/** The last draft of this page, for a browser that can't store it: a change of the site's language shows the page anew */
let last: { owner: DraftOwner; draft: StoredDraft } | null = null;

export function statementDraftOwner(problemId = 0): DraftOwner | null {
  const userId = appState.currentUser?.id;
  return userId ? { userId, contestId: 0, problemId, session: currentDraftSession() } : null;
}

function parseDraft(code: string): StatementDraft | null {
  try {
    const { version, ...draft } = JSON.parse(code);
    const { base, statement } = draft;
    const lists = [base?.localizedContents, base?.samples, statement?.contents, statement?.samples, statement?.tagIds];
    return version === VERSION && lists.every(Array.isArray) ? draft : null;
  } catch {
    return null;
  }
}

export function loadStatementDraft(owner: DraftOwner | null): StoredDraft | null {
  if (!owner) return null;
  const stored = loadDraft(owner, KEY);
  const parsed = stored && parseDraft(stored.code);
  if (stored && !parsed) removeDraft(owner, KEY);
  const same = last && (["userId", "problemId", "session"] as const).every(key => last.owner[key] === owner[key]);
  if (same && last.draft.savedAt >= (parsed ? stored.savedAt : 0)) return last.draft;
  return parsed && { ...parsed, savedAt: stored.savedAt };
}

/** Like createDraftWriter: after a pause in typing, and at once when the page is hidden or closed */
export function createStatementDraftWriter(owner: DraftOwner | null, onResult: (result: DraftSaveResult) => void) {
  const writer = createDraftWriter(owner, onResult);
  return {
    keep(draft: StatementDraft) {
      last = owner && { owner, draft: { ...draft, savedAt: Date.now() } };
      writer.keep(KEY, JSON.stringify({ version: VERSION, ...draft }), {});
    },
    discard() {
      last = null;
      writer.discard(KEY);
    },
    close: writer.close
  };
}
