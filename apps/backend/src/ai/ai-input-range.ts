import { AI_INPUT_BYTES, AI_OUTPUT_BYTES } from "@libreoj/judge-protocol";

/** A lower bound on a possible input, never a claim that every case will be this large.
 * Count the decimal expansion and its newline. Leave unknown encodings to review. */
export function decimalInputSize(text: string) {
  const source = text
    .normalize("NFKC")
    .replace(/\\(?:,|!|;| )/g, "")
    .replace(/(?<=\d)[,_](?=\d{3}(?:[,_]|\b))/g, "");
  let largest = 0;
  for (const m of source.matchAll(/\b10\s*(?:\^|\*\*)\s*\{?\s*(\d{7,})\b/g))
    largest = Math.max(largest, Number(m[1]) + 2);
  for (const m of source.matchAll(/(\d{7,})\s*(?:[- ]?(?:decimal )?digits?\b|位(?:十进制)?(?:数字?|整数))/gi))
    largest = Math.max(largest, Number(m[1]) + 1);
  if (largest <= AI_OUTPUT_BYTES) return undefined;
  return {
    bytes: Math.min(largest, Number.MAX_SAFE_INTEGER),
    limit: AI_INPUT_BYTES,
    possible: largest <= AI_INPUT_BYTES
  };
}
