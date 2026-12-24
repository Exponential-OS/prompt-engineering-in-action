// Deterministic X (Twitter) weighted length + fabricated >280 guard (Dec 23, 2026 bug:
// llama-3.3-70b falsely flagged "exceeds 280 character limit" on X posts of 140-238 weighted chars).
//
// Models cannot count characters reliably. When the rubric states an X limit (mentions 280 together
// with X / tweet / reply / thread), the jury computes the weighted length itself, puts the exact
// number in the judge prompt, and afterwards discards any judge claim that the draft exceeds 280
// when the deterministic count is <= 280. A fail whose ONLY objection was that false length claim
// becomes a pass; a fail with any other objection stays a fail. The raw verdict is kept for audit.

import type { JurorResult } from "./jury_panel.ts";

export const X_LIMIT = 280;

// twitter-text v3 default config: these code-point ranges weigh 1, everything else weighs 2.
const WEIGHT_ONE: ReadonlyArray<readonly [number, number]> = [[0, 4351], [8192, 8205], [8208, 8223], [8242, 8247]];
const URL_WEIGHT = 23;
const URL_RE = /(?:https?:\/\/)?(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}(?:\/[^\s]*)?/gi;

function cpWeight(cp: number): number {
  return WEIGHT_ONE.some(([a, b]) => cp >= a && cp <= b) ? 1 : 2;
}

/** Weighted X length: URLs count 23, Latin/common punctuation 1, CJK/emoji 2. NFC-normalized. */
export function xWeightedLength(text: string): number {
  const t = text.normalize("NFC");
  let total = 0;
  let last = 0;
  for (const m of t.matchAll(URL_RE)) {
    const start = m.index ?? 0;
    for (const ch of t.slice(last, start)) total += cpWeight(ch.codePointAt(0)!);
    total += URL_WEIGHT;
    last = start + m[0].length;
  }
  for (const ch of t.slice(last)) total += cpWeight(ch.codePointAt(0)!);
  return total;
}

/** The rubric states an X character limit for an artifact judged AS an X post/reply. */
export function rubricHasXLimit(rubricText: string): boolean {
  if (!/\b280\b/.test(rubricText)) return false;
  // Shared rubrics list both the LinkedIn and the X limits, so decide by the platform named in the opening sentence.
  // Only the opening sentence counts: the shared format line itself says "X reply at most 280 characters".
  const head = rubricText.slice(0, 220).split(/(?<=\.)\s/)[0]!;
  const xArtifact = /\bdraft X\b|\bX (reply|post|thread|self-reply|quote)/.test(head);
  if (/\b(LinkedIn|Substack)\b/.test(head) && !xArtifact) return false;
  return /\b(X|tweet|tweets|reply|replies|thread)\b/.test(rubricText);
}

export function xLengthPromptNote(weighted: number): string {
  return "DETERMINISTIC X LENGTH (computed by code, authoritative): this artifact is " + weighted +
    " weighted X characters (X counts every URL as 23). The limit is " + X_LIMIT + ". " +
    (weighted <= X_LIMIT
      ? "It is WITHIN the limit. Do NOT claim it exceeds " + X_LIMIT + " characters and do NOT fail it for length."
      : "It EXCEEDS the limit by " + (weighted - X_LIMIT) + ".");
}

const LENGTH_CLAIM = new RegExp(
  "(exceed|over|beyond|above|longer than|more than|too long|surpass|violat)[\\s\\S]{0,60}?(280|character|char\\b|length|limit)" +
  "|(character|char|length) limit" +
  "|\\b280\\b[\\s\\S]{0,40}?(exceed|limit|over|character)",
  "i",
);

export function isLengthClaim(text: string): boolean {
  return LENGTH_CLAIM.test(text);
}

export interface XLengthGuardRecord {
  weighted_length: number;
  limit: number;
  within_limit: boolean;
  discarded: { model: string; kind: "flag" | "required_fix"; text: string; verdict_before: string; verdict_after: string }[];
}

const NONE_FIX = /^\s*(none|n\/a)\.?\s*$/i;

type GuardedJuror = JurorResult & { raw_verdict_before_guard?: string };

/** Mutates jurors in place: drops fabricated >280 claims when the deterministic count is within limit. */
export function applyXLengthGuard(jurors: JurorResult[], artifact: string, rubricText: string): XLengthGuardRecord | null {
  if (!rubricHasXLimit(rubricText)) return null;
  const weighted = xWeightedLength(artifact.trim());
  const rec: XLengthGuardRecord = { weighted_length: weighted, limit: X_LIMIT, within_limit: weighted <= X_LIMIT, discarded: [] };
  if (!rec.within_limit) return rec;
  for (const j of jurors as GuardedJuror[]) {
    const before = j.verdict;
    const fixes = j.required_fixes ?? [];
    const badFlags = j.flags.filter(isLengthClaim);
    const badFixes = fixes.filter((f) => isLengthClaim(f.fix));
    if (badFlags.length === 0 && badFixes.length === 0) continue;
    j.flags = j.flags.filter((f) => !isLengthClaim(f));
    if (j.required_fixes) j.required_fixes = fixes.filter((f) => !isLengthClaim(f.fix));
    const otherFixes = (j.required_fixes ?? []).filter((f) => !NONE_FIX.test(f.fix));
    if (j.verdict === "fail" && j.flags.length === 0 && otherFixes.length === 0) {
      j.verdict = "pass";
      j.flags = ["X_LENGTH_GUARD: fail discarded; its only objection was a false >" + X_LIMIT +
        " claim (deterministic weighted length " + weighted + ")"];
    }
    for (const f of badFlags) rec.discarded.push({ model: j.model, kind: "flag", text: f, verdict_before: before, verdict_after: j.verdict });
    for (const f of badFixes) rec.discarded.push({ model: j.model, kind: "required_fix", text: f.fix, verdict_before: before, verdict_after: j.verdict });
    j.raw_verdict_before_guard ??= before;
  }
  return rec;
}
