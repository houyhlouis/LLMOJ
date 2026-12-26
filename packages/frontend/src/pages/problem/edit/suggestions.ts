/**
 * Other wording that a translation task proposes for text the statement already has. The task doesn't change that text:
 * someone who may edit the statement takes over what they like, and submits it like any other change.
 */
import type { AiTranslationReview } from "@/pages/ai/api";

import { changeSection, changeTitle, Content, contentOf, SavedStatement, Section, Statement } from "./statement";
import { KnownSection, knownSections, ownIdentities } from "./statementReview";

export interface Suggestion {
  /** Its place in the task's list */
  id: string;
  field: AiTranslationReview["changes"][number]["field"];
  /** The section in the editor, which may have moved since */
  section?: string;
  /** The section's number, from 0, and its heading in the saved statement */
  index?: number;
  heading?: string;
  /** What the editor has there now. Edited since: it isn't what the suggestion was written for. */
  mine: string;
  edited: boolean;
  proposed: string;
}

type SavedContent = SavedStatement["localizedContents"][number];
type SavedSection = SavedContent["contentSections"][number];

/** Each saved section as it is in the editor now, where it can still be told. An explanation goes with its sample. */
function sectionsNow(
  saved: SavedContent,
  { contentSections: sections, ...content }: Content,
  base: SavedStatement,
  statement: Statement
): (Section | undefined)[] {
  const before = knownSections(
      saved,
      base.samples.map((_, i) => String(i))
    ),
    now = knownSections({ ...content, contentSections: sections }, ownIdentities(base.samples, statement));
  if (!before || !now) return saved.contentSections.map(() => undefined);
  const frames = (known: typeof now) => JSON.stringify(known.map(({ frame }) => frame));
  if (frames(before) === frames(now)) {
    const places = new Map(now.map(({ key }, i) => [key, i]));
    return before.map(({ key }) => sections[places.get(key)]);
  }
  // Sections were added, moved, deleted or renamed: only one that is otherwise unchanged is certain to be the same
  const looks = ({ type, text }: Pick<Section, "type" | "text">, { frame, key }: KnownSection) =>
    JSON.stringify([frame, type === "Text" ? null : key, text ?? ""]);
  const same = new Map<string, Section[]>();
  sections.forEach((section, i) => {
    const look = looks(section, now[i]);
    if (same.has(look)) same.get(look).push(section);
    else same.set(look, [section]);
  });
  const left = new Map([...same].map(([look, list]) => [look, list.values()]));
  return saved.contentSections.map((section, i) => left.get(looks(section as Section, before[i]))?.next().value);
}

/**
 * The suggestions for the statement that is being edited, or null if they were written for another version of it.
 * Those for something that isn't in the editor any more are left out.
 */
export function suggestionsFor(
  statement: Statement,
  base: SavedStatement,
  { revision, locale, changes }: AiTranslationReview
): Suggestion[] | null {
  if (base.revision !== revision) return null;
  const saved = base.localizedContents.find(content => content.locale === locale);
  const content = contentOf(statement, locale as Statement["defaultLocale"]);
  if (!saved || !content || content.removed) return [];
  const sections = sectionsNow(saved, content, base, statement);
  return changes.flatMap(({ field, sectionIndex: index, current, proposed }, i): Suggestion[] => {
    const of = (value: { title?: string } | Partial<SavedSection>) => (value as Record<string, string>)[field] ?? "";
    const before = field === "title" ? saved : saved.contentSections[index];
    const now = field === "title" ? content : sections[index];
    if (!before || !now || of(before) !== current || of(now) === proposed) return [];
    return [
      {
        id: String(i),
        field,
        ...(field === "title"
          ? {}
          : { section: (now as Section).uuid, index, heading: saved.contentSections[index].sectionTitle }),
        mine: of(now),
        edited: of(now) !== current,
        proposed
      }
    ];
  });
}

export const applySuggestions = (statement: Statement, locale: string, suggestions: Suggestion[]): Statement =>
  suggestions.reduce((next, { field, section, proposed }) => {
    const language = locale as Statement["defaultLocale"];
    if (field === "title") return changeTitle(next, language, proposed);
    const index = contentOf(next, language).contentSections.findIndex(({ uuid }) => uuid === section);
    return index < 0 ? next : changeSection(next, language, index, { [field]: proposed });
  }, statement);
