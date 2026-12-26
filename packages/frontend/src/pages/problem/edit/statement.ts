/**
 * The statement in the editor: its languages, the samples they share, and what happens to them. Everything here takes a
 * statement and returns the changed one, so that every language and every link to a sample changes together.
 */
import { v4 as uuid } from "uuid";

import {
  sampleHeading,
  standardSectionId,
  statementTemplate,
  TemplateSection
} from "@judge-protocol/statement-template";

import type { Locale } from "@/interfaces/Locale";

/** A statement as the server keeps it */
export interface SavedStatement {
  /** Changes with every change of the statement. Saving names the one that was edited. */
  revision?: string;
  /** The default language first */
  localizedContents: ApiTypes.ProblemLocalizedContentDto[];
  samples: ApiTypes.ProblemSampleDataMemberDto[];
  problemTagIds: number[];
  difficulty: number | null;
  originalProblem: string;
}

export interface Section {
  /** For React only: it stays with the section when others move, and is never saved */
  uuid: string;
  sectionTitle: string;
  type: "Text" | "Sample";
  sampleId?: number;
  text?: string;
  /** It explained a sample that is gone, or that it couldn't be matched to. Never saved. */
  unlinked?: boolean;
}

export interface Sample {
  uuid: string;
  inputData: string;
  outputData: string;
  /** The problem has this sample already. A new one stays out of it while it is empty. */
  saved: boolean;
}

/** The statement in one language */
export interface Content {
  locale: Locale;
  title: string;
  contentSections: Section[];
  /** The problem has this language already. A new one stays out of it while nothing is entered. */
  saved: boolean;
  /** A saved language that the next save removes from the problem */
  removed?: boolean;
  /** Someone added, moved or deleted sections. What the editor does by itself doesn't count. */
  arranged?: boolean;
}

export interface Statement {
  contents: Content[];
  samples: Sample[];
  /** The `uuid`s that the samples of the opened version got, in its order: they tell where each one went */
  opened?: string[];
  defaultLocale: Locale;
  tagIds: number[];
  /** As typed */
  difficulty: string;
  originalProblem: string;
}

const insert = <T>(list: T[], index: number, value: T) => [...list.slice(0, index), value, ...list.slice(index)];
const without = <T>(list: T[], index: number) => list.filter((_, i) => i !== index);
const replace = <T>(list: T[], index: number, change: Partial<T>) =>
  list.map((value, i) => (i === index ? { ...value, ...change } : value));

const isBlank = (section: Section) => section?.type === "Text" && !section.sectionTitle.trim() && !section.text?.trim();

function asText({ sampleId, ...section }: Section): Section {
  return { ...section, type: "Text" };
}

// Creating

const blankSample = (): Sample => ({ uuid: uuid(), inputData: "", outputData: "", saved: false });

const newSection = ({ type, sectionTitle, sampleId }: Pick<TemplateSection, "type" | "sectionTitle" | "sampleId">) =>
  ({ uuid: uuid(), sectionTitle, type, ...(type === "Sample" ? { sampleId } : {}), text: "" }) as Section;

const templateSections = (locale: Locale, sampleCount: number) =>
  statementTemplate(locale, sampleCount).map(newSection);

const newContent = (locale: Locale, sampleCount: number): Content => ({
  locale,
  title: "",
  contentSections: templateSections(locale, sampleCount),
  saved: false
});

/** A new problem starts with the standard sections and one empty sample */
export function newStatement(locale: Locale): Statement {
  return {
    contents: [newContent(locale, 1)],
    samples: [blankSample()],
    opened: [],
    defaultLocale: locale,
    tagIds: [],
    difficulty: "",
    originalProblem: ""
  };
}

function savedSections({ contentSections }: ApiTypes.ProblemLocalizedContentDto, samples: unknown[]): Section[] {
  return contentSections.map(section => {
    const known = { uuid: uuid(), ...section } as Section;
    // A link to a sample that doesn't exist can be neither shown nor saved
    return section.type === "Sample" && !samples[section.sampleId] ? asText(known) : known;
  });
}

const savedContent = (content: ApiTypes.ProblemLocalizedContentDto, samples: unknown[]): Content => ({
  locale: content.locale as Locale,
  title: content.title,
  contentSections: savedSections(content, samples),
  saved: true
});

const savedSamples = (samples: ApiTypes.ProblemSampleDataMemberDto[]): Sample[] =>
  samples.map(({ inputData, outputData }) => ({ uuid: uuid(), inputData, outputData, saved: true }));

const uuidsOf = (samples: Sample[]) => samples.map(sample => sample.uuid);

export function editStatement(saved: SavedStatement): Statement {
  const samples = savedSamples(saved.samples);
  return {
    contents: saved.localizedContents.map(content => savedContent(content, saved.samples)),
    samples,
    opened: uuidsOf(samples),
    defaultLocale: saved.localizedContents[0]?.locale as Locale,
    tagIds: saved.problemTagIds,
    difficulty: saved.difficulty?.toString() ?? "",
    originalProblem: saved.originalProblem
  };
}

// Languages

export const contentOf = (statement: Statement, locale: Locale) =>
  statement.contents.find(content => content.locale === locale);

/** A heading that the template gives to a sample, and changes with the sample's number */
const isNumbered = (locale: Locale, { type, sectionTitle, sampleId }: Section, sampleCount: number) =>
  type === "Sample" && sectionTitle === sampleHeading(locale, sampleId, sampleCount);

/** It shows a sample and says nothing about it */
const isBare = (locale: Locale, section: Section, sampleCount: number) =>
  isNumbered(locale, section, sampleCount) && !section.text?.trim();

/** Whether these are exactly the sections that the template has for so many samples */
function hasOutline({ locale, contentSections }: Content, sampleCount: number): boolean {
  const outline = (sections: Pick<Section, "type" | "sectionTitle" | "sampleId">[]) =>
    JSON.stringify(sections.map(({ type, sectionTitle, sampleId }) => [type, sectionTitle, sampleId]));
  return outline(contentSections) === outline(statementTemplate(locale, sampleCount));
}

/** Whether nothing was entered: there are only empty sections with headings of the template, as the editor put them */
function isUntouched(content: Content, sampleCount: number): boolean {
  const { locale, title, contentSections, saved, arranged } = content;
  if (saved || title.trim() || contentSections.some(section => section.text?.trim())) return false;
  // Sections that were put back into their places are the template again
  if (arranged && !hasOutline(content, sampleCount)) return false;
  const headings = ["", ...statementTemplate(locale, 1).map(section => section.sectionTitle)];
  return contentSections.every(
    section => headings.includes(section.sectionTitle.trim()) || isNumbered(locale, section, 2)
  );
}

/** Whether the language is exactly what the template puts there */
const isTemplate = (content: Content, sampleCount: number) =>
  isUntouched(content, sampleCount) && hasOutline(content, sampleCount);

/** The languages that aren't removed and in which something was entered */
const entered = ({ contents, samples }: Statement) =>
  contents.filter(content => !content.removed && !isUntouched(content, samples.length));

/** The languages that the next save keeps or adds */
export const keptLocales = (statement: Statement): Locale[] =>
  entered(withoutPlaceholders(statement)).map(({ locale }) => locale);

function changeContent(statement: Statement, locale: Locale, change: (content: Content) => Partial<Content>) {
  return {
    ...statement,
    contents: statement.contents.map(content =>
      content.locale === locale ? { ...content, ...change(content) } : content
    )
  };
}

/** Opens a language that the statement doesn't have, with the standard sections. An open one stays as it is. */
export function openLocale(statement: Statement, locale: Locale): Statement {
  if (contentOf(statement, locale)) return statement;
  return { ...statement, contents: [...statement.contents, newContent(locale, statement.samples.length)] };
}

/** A saved language goes with the next save, and can be kept until then. One that isn't saved yet goes at once. */
export function removeLocale(statement: Statement, locale: Locale): Statement {
  const contents = statement.contents
    .filter(content => content.locale !== locale || content.saved)
    .map(content => (content.locale === locale ? { ...content, removed: true } : content));
  const others = entered({ ...statement, contents });
  const next = others.find(content => content.title.trim()) ?? others[0];
  return {
    ...statement,
    contents,
    defaultLocale: statement.defaultLocale === locale && next ? next.locale : statement.defaultLocale
  };
}

/** The languages that the next save keeps, and how often each of them shows each sample */
export function sampleReferences(statement: Statement): { locale: Locale; counts: number[] }[] {
  const kept = keptLocales(statement);
  return statement.contents
    .filter(({ locale }) => kept.includes(locale))
    .map(({ locale, contentSections }) => {
      const counts = statement.samples.map(() => 0);
      for (const { sampleId } of contentSections) if (sampleId in counts) counts[sampleId]++;
      return { locale, counts };
    });
}

export const keepLocale = (statement: Statement, locale: Locale) =>
  changeContent(statement, locale, () => ({ removed: false }));

export const changeTitle = (statement: Statement, locale: Locale, title: string) =>
  changeContent(statement, locale, () => ({ title }));

// Samples

/** The number that each sample had in the opened version. Undefined: a new one, or the opened version isn't known. */
export function sampleOrigins({ samples, opened = [] }: Statement): (number | undefined)[] {
  const places = new Map(opened.map((uuid, i) => [uuid, i]));
  return samples.map(({ uuid }) => places.get(uuid));
}

/**
 * A language once its links follow the samples from one list to another. `moved` tells where a sample went, or null when
 * it is gone or can't be told. A section that says nothing about its sample may then show the one that is `likely`.
 * Headings that the template gave follow the samples' numbers. The person's own headings stay.
 */
export function followSamples(
  content: Content,
  moved: (sampleId: number) => number | null,
  countBefore: number,
  countAfter: number,
  likely: (sampleId: number) => number | null = () => null
): Content {
  const { locale, contentSections } = content;
  // An unchanged template shows every sample
  if (isTemplate(content, countBefore)) return { ...content, contentSections: templateSections(locale, countAfter) };

  const numbered: Section[] = [];
  let last = -1,
    inOrder = true;
  const sections = contentSections.flatMap((section): (Section | "numbered")[] => {
    if (section.type !== "Sample") return [section];
    const bare = isBare(locale, section, countBefore);
    const sampleId = moved(section.sampleId) ?? (bare ? likely(section.sampleId) : null);
    // Without its sample, only an explanation or a heading of one's own is worth keeping
    if (sampleId == null) return bare ? [] : [{ ...asText(section), unlinked: true }];
    if (!isNumbered(locale, section, countBefore)) return [{ ...section, sampleId }];
    if (section.sampleId < last) inOrder = false;
    last = section.sampleId;
    numbered.push({ ...section, sampleId, sectionTitle: sampleHeading(locale, sampleId, countAfter) });
    return ["numbered"];
  });
  // Samples that were shown in the order of their numbers still are, each with its explanation
  if (inOrder) numbered.sort((a, b) => a.sampleId - b.sampleId);
  return {
    ...content,
    contentSections: sections.map(section => (section === "numbered" ? numbered.shift() : section))
  };
}

/** Changes the list of samples and, in every language, the links to them */
const changeSamples = (
  statement: Statement,
  samples: Sample[],
  moved: (sampleId: number) => number | null
): Statement => ({
  ...statement,
  samples,
  contents: statement.contents.map(content => followSamples(content, moved, statement.samples.length, samples.length))
});

export const addSample = (statement: Statement, index = statement.samples.length) =>
  changeSamples(statement, insert(statement.samples, index, blankSample()), id => (id >= index ? id + 1 : id));

export const deleteSample = (statement: Statement, index: number) =>
  changeSamples(statement, without(statement.samples, index), id => (id === index ? null : id > index ? id - 1 : id));

export function moveSample(statement: Statement, index: number, offset: -1 | 1): Statement {
  const target = index + offset;
  if (!statement.samples[target]) return statement;
  const samples = insert(without(statement.samples, index), target, statement.samples[index]);
  return changeSamples(statement, samples, id => (id === index ? target : id === target ? index : id));
}

export const changeSample = (statement: Statement, index: number, change: Partial<Sample>): Statement => ({
  ...statement,
  samples: replace(statement.samples, index, change)
});

/** The first sample that this language doesn't show yet, or a new one */
function unusedSample(statement: Statement, locale: Locale): [Statement, number] {
  const used = new Set(contentOf(statement, locale).contentSections.map(section => section.sampleId));
  const sampleId = statement.samples.findIndex((_, id) => !used.has(id));
  return sampleId < 0 ? [addSample(statement), statement.samples.length] : [statement, sampleId];
}

// Sections

const changeSections = (statement: Statement, locale: Locale, change: (sections: Section[]) => Section[]) =>
  changeContent(statement, locale, content => ({ contentSections: change(content.contentSections) }));

/** Someone's own arrangement of the sections: worth keeping even before there is a text */
const arrange = (statement: Statement, locale: Locale, change: (sections: Section[]) => Section[]) =>
  changeContent(statement, locale, content => ({ contentSections: change(content.contentSections), arranged: true }));

export const changeSection = (statement: Statement, locale: Locale, index: number, change: Partial<Section>) =>
  changeSections(statement, locale, sections => replace(sections, index, change));

export const deleteSection = (statement: Statement, locale: Locale, index: number) =>
  arrange(statement, locale, sections => without(sections, index));

export const moveSection = (statement: Statement, locale: Locale, index: number, offset: -1 | 1) =>
  arrange(statement, locale, sections =>
    sections[index + offset] ? insert(without(sections, index), index + offset, sections[index]) : sections
  );

/** A null `sampleId` links a new sample */
export function linkSample(statement: Statement, locale: Locale, index: number, sampleId: number | null): Statement {
  const [next, id] = sampleId == null ? [addSample(statement), statement.samples.length] : [statement, sampleId];
  return arrange(next, locale, sections => replace(sections, index, { type: "Sample", sampleId: id, unlinked: false }));
}

export function addSection(statement: Statement, locale: Locale, index: number, type: Section["type"]): Statement {
  const [next, sampleId] = type === "Sample" ? unusedSample(statement, locale) : [statement, undefined];
  const section = newSection({ type, sectionTitle: "", sampleId });
  return arrange(next, locale, sections => insert(sections, index, section));
}

export function changeSectionType(
  statement: Statement,
  locale: Locale,
  index: number,
  type: Section["type"]
): Statement {
  if (contentOf(statement, locale).contentSections[index].type === type) return statement;
  if (type === "Text")
    return arrange(statement, locale, sections => sections.map((s, i) => (i === index ? asText(s) : s)));
  const [next, sampleId] = unusedSample(statement, locale);
  return linkSample(next, locale, index, sampleId);
}

// The template

const fills = (section: Section, standard: TemplateSection) =>
  section.type === standard.type &&
  (standard.type === "Sample"
    ? section.sampleId === standard.sampleId
    : standardSectionId(section.sectionTitle) === standard.id);

/** The standard sections that this language doesn't have */
export function missingSections(statement: Statement, locale: Locale): TemplateSection[] {
  const { contentSections } = contentOf(statement, locale);
  return statementTemplate(locale, statement.samples.length).filter(
    standard => !contentSections.some(section => fills(section, standard))
  );
}

/**
 * Adds the standard sections that this language doesn't have, by default all of them, each at its place among the others.
 * What is there stays as it is and in its order, except that a section without heading and text is used first.
 */
export function fillTemplate(
  statement: Statement,
  locale: Locale,
  missing = missingSections(statement, locale)
): Statement {
  const template = statementTemplate(locale, statement.samples.length);
  return changeSections(statement, locale, current => {
    const sections = [...current];
    for (const standard of missing) {
      const place = template.findIndex(({ sectionTitle }) => sectionTitle === standard.sectionTitle);
      const places = (some: TemplateSection[]) =>
        some.flatMap(other => sections.flatMap((section, i) => (fills(section, other) ? [i] : [])));
      const before = places(template.slice(0, place)),
        after = places(template.slice(place + 1)),
        blank = sections.findIndex(isBlank);
      const index = before.length
        ? Math.max(...before) + 1
        : after.length
          ? Math.min(...after)
          : blank < 0
            ? sections.length
            : blank;
      if (standard.type === "Text" && isBlank(sections[index]))
        sections[index] = { ...sections[index], sectionTitle: standard.sectionTitle };
      else sections.splice(index, 0, newSection(standard));
    }
    return sections;
  });
}

// Saving

/** A new sample without data that no language of the next save explains or has a heading of its own for */
function isPlaceholder(statement: Statement, sampleId: number): boolean {
  const { samples } = statement;
  const { saved, inputData, outputData } = samples[sampleId];
  if (saved || inputData || outputData) return false;
  return entered(statement).every(({ locale, contentSections }) =>
    contentSections.every(section => section.sampleId !== sampleId || isBare(locale, section, samples.length))
  );
}

export const withoutPlaceholders = (statement: Statement) =>
  statement.samples.reduceRight(
    (next, _, sampleId) => (isPlaceholder(statement, sampleId) ? deleteSample(next, sampleId) : next),
    statement
  );

const sectionToSave = ({ uuid: _, unlinked: __, type, sampleId, ...section }: Section) =>
  ({ ...section, type, ...(type === "Sample" ? { sampleId } : {}) }) as ApiTypes.ProblemContentSectionDto;

/** The statement as the server would keep it: without languages and samples that are still empty, the default first */
export function savedForm(statement: Statement): SavedStatement {
  const filled = withoutPlaceholders(statement);
  const kept = entered(filled);
  const first =
    kept.find(content => content.locale === statement.defaultLocale) ??
    kept.find(content => content.title.trim()) ??
    kept[0];
  return {
    localizedContents: [first, ...kept.filter(content => content !== first)]
      .filter(content => content)
      .map(({ locale, title, contentSections }) => ({
        locale,
        title,
        contentSections: contentSections.map(sectionToSave)
      })),
    samples: filled.samples.map(({ inputData, outputData }) => ({ inputData, outputData })),
    problemTagIds: statement.tagIds,
    difficulty: statement.difficulty.trim() === "" ? null : Number(statement.difficulty),
    originalProblem: statement.originalProblem
  };
}

/**
 * The statement after the server has saved this form of it: that of `sent`, if it is known. The person may have gone on
 * editing meanwhile.
 */
export const markSaved = (
  statement: Statement,
  { localizedContents }: SavedStatement,
  sent?: Statement
): Statement => ({
  ...statement,
  opened: sent && uuidsOf(withoutPlaceholders(sent).samples),
  contents: statement.contents
    .map(content => ({
      ...content,
      contentSections: content.contentSections.map(section => ({ ...section, unlinked: false })),
      saved: localizedContents.some(({ locale }) => locale === content.locale)
    }))
    .filter(content => content.saved || !content.removed),
  samples: statement.samples.map((sample, i) => ({ ...sample, saved: !isPlaceholder(statement, i) }))
});

export const removedLocales = (statement: Statement) =>
  statement.contents.filter(content => content.removed).map(content => content.locale);

/** What keeps a statement from being saved. "untitled-default": `titled` could be the default language instead. */
export type StatementProblem = { kind: "difficulty" | "untitled" } | { kind: "untitled-default"; titled: Locale };

export function problemOf({ localizedContents, difficulty }: SavedStatement): StatementProblem | null {
  if (difficulty !== null && !(Number.isInteger(difficulty) && difficulty >= 0 && difficulty <= 4000))
    return { kind: "difficulty" };
  const titled = localizedContents.find(content => content.title.trim());
  if (!titled) return { kind: "untitled" };
  return titled === localizedContents[0] ? null : { kind: "untitled-default", titled: titled.locale as Locale };
}
