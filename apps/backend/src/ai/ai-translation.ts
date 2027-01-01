import { headingKey, standardSectionId, statementTemplate, StandardSectionId } from "@libreoj/judge-protocol";

import { hackDirections } from "./adapters/linked-statement";
import { contestPoints, localizedContestPoints, sourceScoreHeading } from "./ai-contest-points";
import { normalizeAiMarkdown } from "./ai-content";
import { AiError } from "./ai.types";

import { Locale } from "../common/locale.type";
import type { ProblemLocalizedContentDto as Content, ProblemContentSectionDto as Section } from "../problem/dto";
import { ProblemContentSectionType as Kind } from "../problem/problem-content.interface";

type TranslationState = "absent" | "untouched" | "partial" | "complete";
type Change = { field: "title" | "sectionTitle" | "text"; sectionIndex?: number; current: string; proposed: string };
export type TranslationReview = { locale: Locale; revision: string; state: TranslationState; changes: Change[] };
type Key = Exclude<StandardSectionId, "sample"> | `sample:${number}`;
type Plan = {
  source: Content;
  target?: Content;
  locale: Locale;
  state: TranslationState;
  fields: Key[];
  fragments: Map<Key, number[]>;
  title: boolean;
  review: boolean;
  sampleCount: number;
};

function key(section: Section): Key | undefined {
  if (section.type === Kind.Sample) return `sample:${section.sampleId}`;
  const id = standardSectionId(section.sectionTitle);
  return id === "sample" ? undefined : id;
}

function slots(content: Content) {
  const result = new Map<Key, number>();
  content?.contentSections.forEach((section, index) => {
    const id = key(section);
    if (id) result.set(id, result.has(id) ? -1 : index);
  });
  return result;
}

// Source adapters may preserve several labelled sections for a single editor field.
// Keep their source positions so the prompt cannot silently skip a second limits table.
function sourceFragments(source: Content, count: number) {
  const existing = slots(source);
  const map = new Map<Key, number[]>();
  source.contentSections.forEach((section, i) => {
    if (!section.text?.trim()) return;
    let id = key(section);
    if (!id && section.type === Kind.Text) {
      // Some adapters place required submission instructions in the background.
      // Retain both parts in source order even when a description is already present.
      if (
        /^(?:problembackground|background|题目背景|背景|implementationdetails|实现细节|提交说明|submissioninstructions)$/.test(
          headingKey(section.sectionTitle || "")
        )
      )
        id = "description";
      const explanation = /^(?:sample\s+explanation|explanation\s+(?:of\s+)?sample|样例解释|样例说明)\s*#?(\d+)$/i.exec(
        section.sectionTitle?.normalize("NFKC").trim()
      );
      if (explanation) {
        const index = Number(explanation[1]) - 1;
        const link = `sample:${index}` as const;
        // Free-standing prose may only attach to a unique, real sample.
        if (index >= 0 && index < count && existing.get(link) >= 0) id = link;
      }
    }
    if (!id || (id !== "limitsAndHints" && existing.get(id) === -1)) return;
    map.set(id, [...(map.get(id) || []), i]);
  });
  return map;
}

function outline(content: Content, count: number) {
  if (content.title.trim() || content.contentSections.some(section => section.text?.trim())) return false;
  if (!content.contentSections.length) return true;
  const template = statementTemplate(content.locale, count);
  return (
    content.contentSections.length === template.length &&
    content.contentSections.every(
      (section, i) =>
        section.type === template[i].type &&
        section.sectionTitle === template[i].sectionTitle &&
        section.sampleId === template[i].sampleId
    )
  );
}

/** Match editable fragments by meaning, never by the position of a free-form section. */
export function translationPlan(
  contents: Content[],
  sampleCount: number,
  requested?: Locale,
  review = false
): Plan | undefined {
  const candidates = contents.filter(content => content.locale !== requested);
  const score = (content: Content) =>
    Number(!!content.title.trim()) * 1000 + content.contentSections.filter(section => !!section.text?.trim()).length;
  const source = candidates.sort((a, b) => score(b) - score(a))[0];
  if (!source || !score(source)) return undefined;
  const locale = source.locale === Locale.zh_CN ? Locale.en_US : Locale.zh_CN;
  const target = contents.find(content => content.locale === locale);
  const existing = slots(target);
  const fragments = sourceFragments(source, sampleCount);
  const available = [...fragments.keys()].filter(id => existing.get(id) !== -1);
  // A new outline has a description slot for free-form rules. Never guess
  // which authored custom section on the other side would correspond to them.
  if (
    (!target || outline(target, sampleCount)) &&
    !available.includes("description") &&
    source.contentSections.some(section => section.type === Kind.Text && !key(section) && section.text?.trim())
  )
    available.push("description");
  // A standalone numbered explanation also fills its sample in the reverse direction.
  // Looking only at the inline slot would duplicate it on the next translation.
  const filled = target && sourceFragments(target, sampleCount);
  const missing = available.filter(id =>
    id.startsWith("sample:") ? !filled?.has(id) : !target?.contentSections[existing.get(id)]?.text?.trim()
  );
  const needsTitle = !!source.title.trim() && !target?.title.trim();
  const state = !target
    ? "absent"
    : outline(target, sampleCount)
      ? "untouched"
      : needsTitle || missing.length
        ? "partial"
        : "complete";
  if (!review && state === "complete") return undefined;
  const fields = review ? available : missing;
  const title = review ? !!source.title.trim() : needsTitle;
  if (!fields.length && !title) return undefined;
  return { source, target, locale, state, fields, fragments, title, review, sampleCount };
}

export function translationPrompt(plan: Plan, data: string) {
  const requested = [...(plan.title ? ["title"] : []), ...plan.fields];
  const mapping = Object.fromEntries(
    plan.fields.filter(id => plan.fragments.has(id)).map(id => [id, plan.fragments.get(id)])
  );
  return `Translate the statement into ${plan.locale}, preserving all real rules, math, constraints and sample meaning. Translate only these fields: ${JSON.stringify(requested)}. Return JSON {"locale":"${plan.locale}","title":"...","description":"...","input":"...","output":"...","limitsAndHints":"...","sampleExplanations":[{"sampleId":0,"text":"..."}]}. Omit unrequested fields. The following zero-based contentSections indices belong to each requested field: ${JSON.stringify(mapping)}. Translate all nonempty fragments in each list in their original order, preserving every constraint, note, score table and sample explanation. Keep distinct notes separated by paragraphs. If description is requested, include the task rules from custom sections there. Use zero-based sampleId and put each requested sample explanation only in sampleExplanations.${plan.source.contentSections.some(c => c.sectionTitle === sourceScoreHeading) ? " The AtCoder contest score is rendered separately. Do not repeat it." : ""} Do not repeat sample data. Never invent headings, contentSections, metadata or missing rules.\n${data}`;
}

function invalid(): never {
  throw new AiError("INVALID_AI_TRANSLATION");
}
function fragment(value: unknown, limit = 500000) {
  if (value === undefined) return "";
  if (typeof value !== "string" || value.length > limit) invalid();
  const text = normalizeAiMarkdown(value).trim();
  if (text.length > limit) invalid();
  return text;
}

function decode(plan: Plan, value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  const reply = value as Record<string, unknown>;
  if (
    reply.locale !== plan.locale ||
    Object.keys(reply).some(
      field =>
        !["locale", "title", "description", "input", "output", "limitsAndHints", "sampleExplanations"].includes(field)
    )
  )
    invalid();
  const texts = new Map<Key, string>();
  for (const field of ["description", "input", "output", "limitsAndHints"] as const)
    texts.set(field, fragment(reply[field]));
  if (reply.sampleExplanations !== undefined) {
    if (!Array.isArray(reply.sampleExplanations) || reply.sampleExplanations.length > 100) invalid();
    for (const item of reply.sampleExplanations) {
      if (
        !Number.isInteger(item?.sampleId) ||
        Object.keys(item).some(name => name !== "sampleId" && name !== "text") ||
        item.sampleId < 0 ||
        item.sampleId >= plan.sampleCount ||
        (item.text === undefined && !plan.fields.includes(`sample:${item.sampleId}`)) ||
        texts.has(`sample:${item.sampleId}`)
      )
        invalid();
      texts.set(`sample:${item.sampleId}`, fragment(item.text));
    }
  }
  const title = fragment(reply.title, 120);
  // Check the response before merging. A saved draft or a suggestion for a
  // different field cannot satisfy a missing translation.
  if ((plan.title && !title) || plan.fields.some(field => !texts.get(field)))
    throw new AiError("MODEL_OUTPUT_INCOMPLETE");
  return { title, texts };
}

export function translateFragments(plan: Plan, value: unknown) {
  const { title, texts } = decode(plan, value);
  const { target, locale, review } = plan;
  const content: Content = {
    locale,
    title: target?.title ?? "",
    contentSections: target?.contentSections.map(section => ({ ...section })) ?? []
  };
  const changes: Change[] = [];
  // Render our own linked-grader instructions exactly. Never replace an authored field.
  if (!review) {
    for (const id of ["input", "output"] as const) {
      const indices = plan.fragments.get(id);
      if (
        plan.fields.includes(id) &&
        indices?.length === 1 &&
        plan.source.contentSections[indices[0]].text === hackDirections[plan.source.locale][id]
      )
        texts.set(id, hackDirections[locale][id]);
    }
  }
  // Only seed a new translation or an empty outline. Retain authored score labels.
  if (
    (!target || plan.state === "untouched") &&
    !review &&
    locale === Locale.zh_CN &&
    plan.source.contentSections.some(s => s.sectionTitle === sourceScoreHeading)
  ) {
    const points = contestPoints(plan.source.contentSections);
    if (points) {
      const label = localizedContestPoints(points, locale);
      if (target && plan.fields.includes("limitsAndHints"))
        texts.set("limitsAndHints", `${label.text}\n\n${texts.get("limitsAndHints")}`);
      else if (!target) content.contentSections.push(label);
    }
  }
  if (title && title !== content.title) {
    if (plan.title && !review && !content.title.trim()) content.title = title;
    else if (review || content.title.trim()) changes.push({ field: "title", current: content.title, proposed: title });
  }
  if (!target && !review && !content.title.trim()) invalid();
  const template = statementTemplate(locale, plan.sampleCount);
  const ordered = template.map(item => (item.id === "sample" ? (`sample:${item.sampleId}` as const) : item.id));
  const originalSlots = slots(content);
  for (const [position, item] of template.entries()) {
    const id = ordered[position];
    if (originalSlots.has(id) || review) continue;
    if (target && (!plan.fields.includes(id) || !texts.get(id))) continue;
    const section: Section =
      item.id === "sample"
        ? { type: Kind.Sample, sampleId: item.sampleId, sectionTitle: item.sectionTitle, text: "" }
        : { type: Kind.Text, sectionTitle: item.sectionTitle, text: "" };
    const next = content.contentSections.findIndex(saved => ordered.indexOf(key(saved)) > position);
    content.contentSections.splice(next < 0 ? content.contentSections.length : next, 0, section);
  }
  const indices = slots(content);
  for (const [id, proposed] of texts) {
    const sectionIndex = indices.get(id);
    if (!(sectionIndex >= 0) || !proposed) continue;
    const section = content.contentSections[sectionIndex];
    const current = section.text ?? "";
    if (proposed === current) continue;
    if (!review && plan.fields.includes(id) && !current.trim()) section.text = proposed;
    else if (originalSlots.has(id) && (current.trim() || review))
      changes.push({ field: "text", sectionIndex, current, proposed });
  }
  if (
    content.contentSections.filter(x => x.type === Kind.Text).length > 20 ||
    content.contentSections.filter(x => x.type === Kind.Sample).length > 100
  )
    invalid();
  const changed = !review && JSON.stringify(content) !== JSON.stringify(target);
  return { content, changes, changed };
}

/** Only allow inserts and fills of empty slots. Existing headings, sample links and ordering stay authoritative. */
export function preservesAuthoredContent(previous: Content | undefined, next: Content): boolean {
  if (!previous) return true;
  if (previous.locale !== next.locale || (previous.title.trim() && previous.title !== next.title)) return false;
  const existing = slots(previous);
  let index = 0;
  for (const section of next.contentSections) {
    const prior = previous.contentSections[index];
    if (
      prior &&
      prior.type === section.type &&
      prior.sectionTitle === section.sectionTitle &&
      prior.sampleId === section.sampleId &&
      (!prior.text?.trim() || prior.text === section.text)
    ) {
      index++;
    } else if (!key(section) || existing.has(key(section))) return false;
  }
  return index === previous.contentSections.length;
}
