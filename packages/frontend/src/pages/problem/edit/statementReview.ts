/**
 * Someone else, or an AI task, saved the statement while it was being edited. The version that was opened tells who
 * changed what: changes of one side are kept without asking, and only what both sides changed needs a choice.
 */
import { sampleHeading } from "@judge-protocol/statement-template";

import type { Locale } from "@/interfaces/Locale";

import {
  Content,
  contentOf,
  editStatement,
  followSamples,
  keptLocales,
  sampleOrigins,
  savedForm,
  SavedStatement,
  Statement,
  withoutPlaceholders
} from "./statement";

type Localized = ApiTypes.ProblemLocalizedContentDto;
type Samples = SavedStatement["samples"];

const dataOf = ({ inputData, outputData }: Samples[number]) => JSON.stringify([inputData, outputData]);

/** The places of every value in a list */
function placesOf(values: string[]): Map<string, number[]> {
  const places = new Map<string, number[]>();
  values.forEach((value, i) => (places.has(value) ? places.get(value).push(i) : places.set(value, [i])));
  return places;
}

/** Goes through the places of each value, every time on to the next one that `accepts` takes. Null: there is none. */
function placeFinder(values: string[]) {
  const places = new Map([...placesOf(values)].map(([value, list]) => [value, list.values()]));
  return (value: string, accepts: (place: number) => boolean): number | null => {
    const list = places.get(value);
    for (let place = list?.next(); place && !place.done; place = list.next())
      if (accepts(place.value)) return place.value;
    return null;
  };
}

/** Which sample of the opened version each of these is, or something of its own for a new one */
type Identities = (string | null)[];

/** In the editor a sample stays the same wherever it is moved to and whatever is done to its data */
export function ownIdentities(opened: Samples, statement: Statement): Identities {
  if (!statement.opened) return sampleIdentities(opened, statement.samples);
  const before = opened.map(dataOf),
    now = statement.samples.map(dataOf);
  if (JSON.stringify(before) === JSON.stringify(now)) return now.map((_, i) => String(i));

  const left = new Set(before.keys());
  const identities: Identities = sampleOrigins(statement).map(origin => (left.delete(origin) ? String(origin) : null));
  // One that was deleted and entered again is the same too
  const next = placeFinder(before);
  const times = new Map<string, number>();
  return identities.map((id, i) => {
    const place = id == null ? next(now[i], old => left.delete(old)) : Number(id);
    if (place != null) return String(place);
    times.set(now[i], (times.get(now[i]) ?? 0) + 1);
    return `new ${now[i]}${times.get(now[i]) > 1 ? ` ${times.get(now[i])}` : ""}`;
  });
}

/**
 * In a list that someone else saved, a sample is known by its data wherever it was moved to, and a single one with other
 * data by its place. A new one is known by its data. Null: it could be more than one of them.
 */
export function sampleIdentities(opened: Samples, samples: Samples): Identities {
  const before = opened.map(dataOf),
    now = samples.map(dataOf);
  const was = placesOf(before),
    is = placesOf(now);
  const found = now.map((): string | null => undefined);
  for (const [data, places] of is) {
    const old = was.get(data) ?? [];
    const unmoved = old.length === places.length && old.every((place, i) => place === places[i]);
    for (const i of places)
      if (unmoved) found[i] = String(i);
      else if (old.length > 1 || places.length > 1) found[i] = null;
      else if (old.length) found[i] = String(old[0]);
  }
  const unknown = found.flatMap((id, i) => (id === undefined ? [i] : []));
  let missing = 0;
  for (const [data, places] of was) missing += Math.max(0, places.length - (is.get(data)?.length ?? 0));
  const [first] = unknown;
  const inPlace = unknown.length === 1 && missing === 1 && first < before.length && !is.has(before[first]);
  for (const i of unknown) found[i] = inPlace ? String(i) : missing ? null : `new ${now[i]}`;
  return found;
}

export interface KnownSection {
  /** The same in every version that has the section */
  key: string;
  /** What it is among the others. The sections that the template gives to the samples follow the samples' order. */
  frame: string;
}

/** What the sections of a language are, whatever their numbers. Null: it can't be told for all of them. */
export function knownSections(
  {
    locale,
    contentSections
  }: Pick<Localized, "locale"> & {
    contentSections: Pick<Localized["contentSections"][number], "type" | "sectionTitle" | "sampleId">[];
  },
  identities: Identities
): KnownSection[] | null {
  const seen = new Map<string, number>();
  const known = contentSections.map(({ type, sectionTitle, sampleId }) => {
    if (type !== "Sample") {
      const times = seen.get(sectionTitle) ?? 0;
      seen.set(sectionTitle, times + 1);
      return { key: JSON.stringify([sectionTitle, times]), frame: JSON.stringify([sectionTitle]) };
    }
    const key = identities[sampleId] == null ? null : `sample ${identities[sampleId]}`;
    const isNumber = sectionTitle === sampleHeading(locale as Locale, sampleId, identities.length);
    return { key, frame: isNumber ? "sample" : JSON.stringify([sectionTitle, key]) };
  });
  const keys = new Set(known.map(({ key }) => key));
  return keys.size === known.length && !keys.has(null) ? known : null;
}

interface PartValue {
  /** A language of the statement as a whole. Undefined: this version doesn't have it. */
  language: Localized | undefined;
  title: string;
  /** The text of one section, where all versions have the same sections */
  text: string;
  sections: Localized;
  samples: SavedStatement["samples"];
  tags: number[];
  difficulty: number | null;
  originalProblem: string;
  defaultLocale: Locale;
}

export type Difference = {
  [Part in keyof PartValue]: {
    id: string;
    part: Part;
    locale?: Locale;
    /** The section's place and its heading in mine */
    section?: number;
    heading?: string;
    mine: PartValue[Part];
    theirs: PartValue[Part];
    /** I didn't change it, so taking theirs loses nothing of mine */
    onlyTheirs: boolean;
  };
}[keyof PartValue];

const normalizedSection = ({ type, sectionTitle, sampleId, text }: Localized["contentSections"][number]) => [
  type,
  sectionTitle,
  type === "Sample" ? sampleId : null,
  text ?? ""
];
/** The same for values that mean the same, whatever else is in them */
const normalized: { [Part in keyof PartValue]?: (value: PartValue[Part]) => unknown } = {
  language: content => content && [content.title, content.contentSections.map(normalizedSection)],
  sections: content => content.contentSections.map(normalizedSection),
  samples: samples => samples.map(({ inputData, outputData }) => [inputData, outputData]),
  tags: ids => [...ids].sort((a, b) => a - b)
};

const form = <Part extends keyof PartValue>(part: Part, value: PartValue[Part] | undefined) =>
  JSON.stringify(value === undefined ? null : (normalized[part]?.(value) ?? value));

/** Whether both versions say the same, whatever their revisions are */
export function sameStatement(a: SavedStatement, b: SavedStatement): boolean {
  const all = ({ localizedContents, samples, problemTagIds, difficulty, originalProblem }: SavedStatement) =>
    JSON.stringify([
      localizedContents.map(content => [content.locale, form("language", content)]),
      form("samples", samples),
      form("tags", problemTagIds),
      difficulty,
      originalProblem
    ]);
  return all(a) === all(b);
}

/** The samples of my statement and of the one they saved, seen from the version that was opened */
const knownSamples = (base: SavedStatement, mine: Statement, theirs: SavedStatement): [KnownSamples, KnownSamples] => [
  { samples: mine.samples, identities: ownIdentities(base.samples, mine) },
  { samples: theirs.samples, identities: sampleIdentities(base.samples, theirs.samples) }
];

/** What they saved that differs from mine. My own changes, which they didn't touch, aren't listed: they stay. */
export function compareStatements(base: SavedStatement, statement: Statement, theirs: SavedStatement): Difference[] {
  const mine = savedForm(statement);
  const differences: Difference[] = [];
  function compare<Part extends keyof PartValue>(
    part: Part,
    [baseValue, mineValue, theirsValue]: (PartValue[Part] | undefined)[],
    where: Partial<Difference> = {}
  ) {
    const [baseForm, mineForm, theirsForm] = [baseValue, mineValue, theirsValue].map(value => form(part, value));
    if (theirsForm === mineForm || theirsForm === baseForm) return;
    differences.push({
      id: [part, where.locale, where.section].filter(value => value != null).join(":"),
      part,
      ...where,
      mine: mineValue,
      theirs: theirsValue,
      onlyTheirs: mineForm === baseForm
    } as Difference);
  }

  const versions = [base, mine, theirs];
  const [mineSamples, theirSamples] = knownSamples(base, withoutPlaceholders(statement), theirs);
  const identities = [base.samples.map((_, i) => String(i)), mineSamples.identities, theirSamples.identities];
  // An explanation belongs to its sample, whose number may be another one in each version
  const outline = (sections: KnownSection[]) =>
    JSON.stringify([sections.map(({ frame }) => frame), sections.map(({ key }) => key).sort()]);
  const locales = new Set(versions.flatMap(version => version.localizedContents.map(content => content.locale)));
  for (const locale of locales as Set<Locale>) {
    const contents = versions.map(version => version.localizedContents.find(content => content.locale === locale));
    const [baseContent, mineContent, theirsContent] = contents;
    if (!mineContent || !theirsContent) {
      compare("language", contents, { locale });
      continue;
    }
    compare(
      "title",
      contents.map(content => content?.title),
      { locale }
    );
    const known = contents.map((content, i) => content && knownSections(content, identities[i]));
    const [, mineKnown] = known;
    if (baseContent && known.every(Boolean) && new Set(known.map(outline)).size === 1) {
      const texts = contents.map(
        ({ contentSections }, i) => new Map(known[i].map(({ key }, n) => [key, contentSections[n].text ?? ""]))
      );
      mineContent.contentSections.forEach(({ sectionTitle }, section) =>
        compare(
          "text",
          texts.map(text => text.get(mineKnown[section].key)),
          { locale, section, heading: sectionTitle }
        )
      );
    } else compare("sections", contents, { locale });
  }
  compare(
    "samples",
    versions.map(version => version.samples)
  );
  compare(
    "tags",
    versions.map(version => version.problemTagIds)
  );
  compare(
    "difficulty",
    versions.map(version => version.difficulty)
  );
  compare(
    "originalProblem",
    versions.map(version => version.originalProblem)
  );
  compare(
    "defaultLocale",
    versions.map(version => version.localizedContents[0]?.locale as Locale)
  );
  return differences;
}

/** The samples of a version, and which ones they are */
interface KnownSamples {
  samples: Samples;
  identities: Identities;
}

/**
 * Where the samples of one version are in the other's list, each at a place of its own. `moved` is null for one that
 * the other version doesn't have, and for one that can't be told: its explanation must not end up at another sample.
 * A section without an explanation may show a sample that is `likely`: one of those that are left, in their order.
 */
function matchSamples(from: KnownSamples, to: KnownSamples) {
  const unclear = [from, to].some(({ identities }) => identities.includes(null));
  const moved = from.samples.map((): number | null => null);
  const left = new Set(to.samples.keys());
  const match = (sampleId: number, place: number) => {
    if (moved[sampleId] == null && left.delete(place)) moved[sampleId] = place;
  };
  const places = new Map(to.identities.map((id, place) => [id, place]));
  from.identities.forEach((id, sampleId) => id != null && match(sampleId, places.get(id)));
  if (unclear) {
    // Of samples with the same data any one is right, at best the one with the same number
    const data = from.samples.map(dataOf),
      others = to.samples.map(dataOf);
    data.forEach((value, i) => value === others[i] && match(i, i));
    const next = placeFinder(others);
    data.forEach(
      (value, i) =>
        moved[i] == null &&
        match(
          i,
          next(value, place => left.has(place))
        )
    );
  }
  const spare = (unclear ? left : new Set<number>()).values();
  return { moved, likely: moved.map(place => place ?? spare.next().value ?? null) };
}

/**
 * My statement on top of the version they saved: `taken` names the differences where their version replaces mine. The
 * next save then has nothing to object to, unless the statement has changed once more.
 */
export function mergeStatements(
  base: SavedStatement,
  statement: Statement,
  theirs: SavedStatement,
  differences: Difference[],
  taken: ReadonlySet<string>
): Statement {
  // Sections are counted as in the version that was compared
  const mine = withoutPlaceholders(statement);
  const theirStatement = editStatement(theirs);
  const chosen = differences.filter(({ id }) => taken.has(id));
  const takes = (part: Difference["part"]) => chosen.some(difference => difference.part === part);
  const { samples } = takes("samples") ? theirStatement : mine;
  const [mineSamples, theirSamples] = knownSamples(base, mine, theirs);
  const chosenSamples = takes("samples") ? theirSamples : mineSamples;
  const unclear = [mineSamples, theirSamples].some(({ identities }) => identities.includes(null));
  const fromMine = matchSamples(mineSamples, chosenSamples),
    fromTheirs = matchSamples(theirSamples, chosenSamples);
  const follow = (content: Content, { moved, likely }: ReturnType<typeof matchSamples>) =>
    followSamples(
      content,
      id => moved[id],
      moved.length,
      samples.length,
      id => likely[id]
    );
  const kept = keptLocales(mine);

  const locales = new Set([...mine.contents, ...theirStatement.contents].map(content => content.locale));
  const contents = [...locales].flatMap((locale): Content[] => {
    const own = contentOf(mine, locale),
      other = contentOf(theirStatement, locale),
      changes = chosen.filter(difference => difference.locale === locale);
    if (changes.some(({ part }) => part === "language")) return other ? [follow(other, fromTheirs)] : [];
    if (!kept.includes(locale)) {
      // They have a language that mine is without: the next save removes it, unless I change my mind
      if (other) return [{ ...follow(other, fromTheirs), removed: true }];
      return own && !own.removed ? [follow(own, fromMine)] : [];
    }
    // The same in both versions: its links belong to the samples that are taken, even if those can't be told apart
    if (other && takes("samples") && unclear && form("language", own) === form("language", other)) return [other];
    // It is saved if they have it: one that they removed and I keep is new again
    const merged = { ...own, saved: !!other, contentSections: [...own.contentSections] };
    for (const change of changes) {
      if (change.part === "title") merged.title = change.theirs;
      if (change.part === "text")
        merged.contentSections[change.section] = { ...merged.contentSections[change.section], text: change.theirs };
    }
    if (changes.some(({ part }) => part === "sections"))
      return [{ ...merged, contentSections: follow(other, fromTheirs).contentSections }];
    return [follow(merged, fromMine)];
  });

  const { defaultLocale } = takes("defaultLocale") ? theirStatement : mine;
  return {
    contents,
    samples,
    // From here on theirs is the version that was opened
    opened: theirStatement.samples.map(({ uuid }, i) => samples[fromTheirs.moved[i]]?.uuid ?? uuid),
    defaultLocale: contents.some(content => content.locale === defaultLocale) ? defaultLocale : contents[0]?.locale,
    tagIds: takes("tags") ? theirs.problemTagIds : mine.tagIds,
    difficulty: takes("difficulty") ? theirStatement.difficulty : mine.difficulty,
    originalProblem: takes("originalProblem") ? theirs.originalProblem : mine.originalProblem
  };
}

export interface DiffLine {
  /** Which version has the line */
  in: "both" | "mine" | "theirs";
  text: string;
}

/** More lines than this on both sides aren't matched one by one */
const MAX_COMPARED = 1500;

/** The lines of both versions in one list, common ones only once */
export function compareLines(mine: string, theirs: string): DiffLine[] {
  const split = (text: string) => (text === "" ? [] : text.replace(/\r\n/g, "\n").split("\n"));
  const a = split(mine),
    b = split(theirs);
  let start = 0,
    end = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const left = a.slice(start, a.length - end),
    right = b.slice(start, b.length - end);
  const lines = (list: string[], where: DiffLine["in"]) => list.map((text): DiffLine => ({ in: where, text }));

  const middle: DiffLine[] = [];
  if (left.length > MAX_COMPARED || right.length > MAX_COMPARED)
    middle.push(...lines(left, "mine"), ...lines(right, "theirs"));
  else {
    // common[i][j]: how many lines left.slice(i) and right.slice(j) have in common, in order
    const common = Array.from({ length: left.length + 1 }, () => new Uint16Array(right.length + 1));
    for (let i = left.length - 1; i >= 0; i--)
      for (let j = right.length - 1; j >= 0; j--)
        common[i][j] = left[i] === right[j] ? common[i + 1][j + 1] + 1 : Math.max(common[i + 1][j], common[i][j + 1]);
    let i = 0,
      j = 0;
    while (i < left.length || j < right.length) {
      if (i < left.length && j < right.length && left[i] === right[j]) {
        middle.push({ in: "both", text: left[i++] });
        j++;
      } else if (j >= right.length || (i < left.length && common[i + 1][j] >= common[i][j + 1]))
        middle.push({ in: "mine", text: left[i++] });
      else middle.push({ in: "theirs", text: right[j++] });
    }
  }
  return [...lines(a.slice(0, start), "both"), ...middle, ...lines(a.slice(a.length - end), "both")];
}
