import { createHash } from "crypto";

import { sourceIdentity } from "./ai-source";
import type { SourceSearchDocument, SourceSearchTrace } from "./ai-source-search";

export const DEFAULT_REVIEW_BYTES = 48 * 1024;

function clip(text: string, bytes: number) {
  if (Buffer.byteLength(text) <= bytes) return text;
  // Stream mode discards an incomplete final UTF-8 sequence.
  return new TextDecoder().decode(Buffer.from(text).subarray(0, Math.max(0, bytes)), { stream: true });
}

function tokens(text: string) {
  const terms = new Set<string>(
    text
      .toLowerCase()
      .normalize("NFKC")
      .match(/[a-z]{3,}|\d+/g) || []
  );
  for (const run of text.match(/[\p{Script=Han}]+/gu) || [])
    for (let index = 0; index + 1 < run.length; index++) terms.add(run.slice(index, index + 2));
  return terms;
}

/** A title alone cannot justify another search. Require independent words/numbers
 * from candidate text; author-supplied links have a separate explicit authorization. */
export function nearSourceMatch(content: string, context: string) {
  const local = tokens(context);
  let agreements = 0;
  for (const word of tokens(content)) {
    if (local.has(word) && !/^(the|and|from|that|with|input|output|problem|text|title|section|json)$/.test(word))
      agreements++;
    if (agreements >= 2) return true;
  }
  return false;
}

function projectPassages(content: string, context: Set<string>) {
  const seen = new Set<string>();
  const ranked = (content.match(/[^。.!?！？\n]{1,240}(?:[。.!?！？]+|$)?/gu) || [])
    .map((passage, index) => {
      const words = [...tokens(passage)];
      const matches = words.filter(word => context.has(word));
      const numbers = words.filter(word => /^\d/.test(word));
      const conflict =
        /instead|before|after|except|contradict|不同|除外|之前|之后/iu.test(passage) ||
        (numbers.length && matches.length && numbers.some(word => !context.has(word)));
      return { passage: passage.trim(), matches, conflict, index };
    })
    .filter(item => item.passage)
    .sort((a, b) => b.matches.length - a.matches.length || a.index - b.index);
  const selected = ranked.slice(0, 1);
  selected.forEach(item => item.matches.forEach(match => seen.add(match)));
  const conflict = ranked.find(item => item.conflict && !selected.includes(item));
  if (conflict) selected.push(conflict);
  for (const item of ranked) {
    if (selected.length === 3) break;
    if (selected.includes(item) || !item.matches.some(match => !seen.has(match))) continue;
    item.matches.forEach(match => seen.add(match));
    selected.push(item);
  }
  return {
    score: seen.size,
    conflict: selected.some(item => item.conflict),
    text: selected
      .sort((a, b) => a.index - b.index)
      .map(item => item.passage)
      .join(" … ")
  };
}

/** A negative result applies only to the candidate evidence the verifier could see then. */
export function candidateEvidenceDigest(url: string, trace: SourceSearchTrace) {
  const identity = sourceIdentity(url);
  const excerpts = new Set<string>();
  for (const search of trace.searches)
    for (const document of search.documents)
      if (!document.citation && sourceIdentity(document.url) === identity) excerpts.add(document.content);
  return createHash("sha256")
    .update(JSON.stringify([...excerpts].sort()))
    .digest("hex");
}

export function boundedSourceReview(instruction: string, context: string, trace: SourceSearchTrace, limit: number) {
  const local = tokens(context);
  const byUrl = new Map<string, { document: SourceSearchDocument; score: number; fresh: boolean; conflict: boolean }>();
  for (const [index, search] of trace.searches.entries())
    for (const doc of search.documents) {
      const identity = sourceIdentity(doc.url);
      if (!identity) continue;
      const old = byUrl.get(identity);
      const passages = projectPassages(doc.content, local);
      const score = passages.score + [...tokens(doc.title)].filter(term => local.has(term)).length;
      const fresh = index >= (trace.reviewedSearchCount || 0) || !!old?.fresh;
      if (old && !old.document.citation && (doc.citation || old.score >= score)) {
        old.fresh = fresh;
        if (!doc.citation && passages.text && !old.document.content.includes(passages.text)) {
          old.conflict = true;
          old.document.content = `${clip(old.document.content, 950)} … ${clip(passages.text, 650)}`;
        }
      } else {
        const differing = old && !old.document.citation && old.document.content !== passages.text;
        byUrl.set(identity, {
          document: {
            ...doc,
            content: differing ? `${passages.text} … ${clip(old.document.content, 650)}` : passages.text
          },
          score,
          fresh,
          conflict: !!(passages.conflict || differing)
        });
      }
    }
  const rejected = new Set(
    trace.rejected
      .filter(candidate => candidate.digest === candidateEvidenceDigest(candidate.url, trace))
      .map(candidate => sourceIdentity(candidate.url))
  );
  const ranked = [...byUrl]
    .filter(([id]) => !rejected.has(id))
    .map(([, item]) => item)
    .sort((a, b) => b.score - a.score);
  const history = clip(JSON.stringify(trace.searches.map(item => item.query)), Math.floor(limit / 12));
  const rejectedSummary = clip(
    JSON.stringify(
      trace.rejected.filter(item => rejected.has(sourceIdentity(item.url))).map(({ url, reason }) => [url, reason])
    ),
    Math.floor(limit / 16)
  );
  const prefix = `${instruction}\nLocal problem: ${clip(context, Math.floor(limit / 4))}\nSearch result evidence: `;
  const suffix = `\nAlready searched: ${history}\nRejected candidates: ${rejectedSummary}`;
  const budget = limit - Buffer.byteLength(`${prefix}${suffix}[]`);
  const selected = new Set<SourceSearchDocument>();
  let used = 0;
  const add = (items: typeof ranked, ceiling: number) => {
    for (const { document } of items) {
      if (selected.has(document)) continue;
      const bytes = Buffer.byteLength(JSON.stringify(document)) + (selected.size ? 1 : 0);
      if (used + bytes > ceiling) continue;
      selected.add(document);
      used += bytes;
    }
  };
  add(
    ranked.filter(item => item.fresh),
    budget * 0.35
  );
  add(
    ranked.filter(item => item.conflict),
    used + budget * 0.25
  );
  add(ranked, budget);
  return prefix + JSON.stringify([...selected]) + suffix;
}
