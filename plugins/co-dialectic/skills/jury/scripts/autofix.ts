// Fix-and-rejudge loop for the jury (XOS-521, owner requirement 2026-12-22).
//
// When the panel fails a draft and its judges list required fixes, the loop applies the fixes that
// do NOT change the owner's meaning, thesis or framing, then re-runs the jury, up to a bounded
// number of rounds. Any fix that WOULD change meaning is never applied: it is held for the owner
// ("Don't change my meaning").
//
// The meaning boundary is fail-closed. A fix is applied only if a judge said, in structured JSON,
// `changes_meaning: false` (boolean false, nothing else) AND no other judge said otherwise about
// the same fix. Missing, null, "false" the string, a bare-string fix: all HELD. Ambiguity is the
// owner's call, never the plugin's.
//
// Pure module: the judge and the fixer are injected, so the loop is testable with no network.
// Type-only imports keep it free of a runtime cycle with jury_panel.ts.

import { createHash } from "node:crypto";
import type { JurorResult } from "./jury_panel.ts";

export interface RequiredFix {
  fix: string;
  /** true = alters meaning/thesis/framing; false = wording, typos, formatting, factual slips that
   * leave the owner's claim intact; null = judge did not classify (treated as meaning-changing). */
  changes_meaning: boolean | null;
}

export interface HeldFlag {
  fix: string;
  reason: "judge-flagged-meaning-change" | "unclassified" | "judges-disagree" | "revision-rejected-by-guard";
}

export interface RoundRecord {
  round: number;
  verdict: string;
  artifact_sha256: string;
  applied: string[];
  held: HeldFlag[];
}

export type FixLoopStatus =
  | "passed"            // a round returned pass
  | "held_for_owner"    // remaining failures need a meaning-changing fix: owner decides
  | "no_fixes_offered"  // judges failed it but listed nothing applicable
  | "max_rounds"        // bound reached, still failing on fixable items
  | "fixer_failed"      // no lane produced a usable revision, or the guard rejected it
  | "revision_rejected" // the fixer's revision failed the deterministic guard (URL/marker/wording change); not applied
  | "not_reviewed"      // the jury itself could not return a verdict
  | "not_failing";      // verdict was neither pass nor fail (uncertain): nothing to loop on

export interface FixLoopReport {
  enabled: true;
  max_rounds: number;
  status: FixLoopStatus;
  /** Verdict on the draft EXACTLY as submitted (round 1). The top-level `final_verdict` is this same verdict:
   * a caller that reads it can never be told "pass" about a draft that was rewritten behind its back. */
  original_verdict: string;
  /** Verdict and confidence on `revised_artifact` (the last round judged). Equals the original when nothing was applied. */
  revised_verdict: string;
  revised_confidence: number;
  rounds: RoundRecord[];
  /** Flags the plugin refused to apply. Never empty when status is held_for_owner. */
  held_for_owner: HeldFlag[];
  original_artifact_sha256: string;
  final_artifact_sha256: string;
  /** The last revised draft (equals the original text when nothing was applied). */
  revised_artifact: string;
  stopped_reason: string;
  /** Revisions the deterministic guard refused, with the reasons. Never applied. */
  rejected_revisions?: { round: number; reasons: string[]; rejected_text: string }[];
}

interface CascadeLike {
  final_verdict: string;
  cross_family: { distinct_families_returned: number };
  cascade: { stage_1_small_fish: JurorResult[]; stage_2_tiebreaker: JurorResult | null };
}

export interface FixLoopDeps<R extends CascadeLike> {
  /** Run the full jury on this artifact text, asking judges for `required_fixes`. */
  judge: (artifact: string) => Promise<R>;
  /** Apply ONLY these fixes; return the full revised artifact, or null on failure. */
  fixer: (artifact: string, fixes: string[]) => Promise<string | null>;
  maxRounds: number;
  /** Reject revisions whose length drifts more than this fraction from the input (default 0.35). */
  maxLengthDrift?: number;
}

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Parse the judge's optional `required_fixes` array. Strings and malformed rows stay unclassified. */
export function parseRequiredFixes(raw: unknown): RequiredFix[] {
  if (!Array.isArray(raw)) return [];
  const out: RequiredFix[] = [];
  for (const row of raw) {
    if (typeof row === "string") {
      if (row.trim()) out.push({ fix: row.trim(), changes_meaning: null });
    } else if (row && typeof row === "object") {
      const { fix, changes_meaning } = row as { fix?: unknown; changes_meaning?: unknown };
      if (typeof fix === "string" && fix.trim()) {
        out.push({ fix: fix.trim(), changes_meaning: typeof changes_meaning === "boolean" ? changes_meaning : null });
      }
    }
  }
  return out;
}

const norm = (text: string): string => text.toLowerCase().replace(/\s+/g, " ").trim();

/** Split every failing judge's fixes into apply-now vs hold. Union rule: if any judge says a fix
 * changes meaning, or one judge classifies it and another does not, it is held. */
export function classifyFixes(jurors: readonly JurorResult[]): { apply: string[]; held: HeldFlag[] } {
  const byKey = new Map<string, { fix: string; votes: (boolean | null)[] }>();
  for (const juror of jurors) {
    if (juror.verdict !== "fail" && juror.verdict !== "uncertain") continue;
    for (const row of juror.required_fixes ?? []) {
      const key = norm(row.fix);
      const entry = byKey.get(key) ?? { fix: row.fix, votes: [] };
      entry.votes.push(row.changes_meaning);
      byKey.set(key, entry);
    }
  }
  const apply: string[] = [];
  const held: HeldFlag[] = [];
  for (const { fix, votes } of byKey.values()) {
    if (votes.includes(true)) held.push({ fix, reason: "judge-flagged-meaning-change" });
    else if (votes.every((v) => v === false)) apply.push(fix);
    else if (votes.includes(false)) held.push({ fix, reason: "judges-disagree" });
    else held.push({ fix, reason: "unclassified" });
  }
  return { apply, held };
}

function jurorsOf(result: CascadeLike): JurorResult[] {
  return [...result.cascade.stage_1_small_fish, ...(result.cascade.stage_2_tiebreaker ? [result.cascade.stage_2_tiebreaker] : [])];
}

/** The fixer prompt. The meaning guard is stated twice on purpose: it is the one rule that matters. */
export function buildFixerPrompt(artifact: string, fixes: readonly string[]): string {
  return `You are a copy editor applying a fixed list of corrections to the owner's draft.

HARD RULES
- Apply ONLY the numbered fixes below. Make no other change.
- Do NOT change the author's meaning, thesis, claims, framing, tone or voice. Do not add or remove arguments.
- If a fix cannot be applied without changing meaning, skip it.
- Keep everything not mentioned in a fix byte-for-byte identical.
- Keep every URL exactly as written: never drop, shorten, rewrite, or replace a URL with words.
- Keep every quoted phrase, thread marker (such as 1/2), @mention and #hashtag exactly as written.
- Do not swap the author's words for synonyms and do not change capitalization unless a fix says so.
- Never copy the DRAFT or REVISED markers, or any <<< or >>> delimiter, into the revised draft.

FIXES
${fixes.map((fix, i) => `${i + 1}. ${fix}`).join("\n")}

DRAFT
<<<DRAFT
${artifact}
DRAFT>>>

Return the COMPLETE revised draft between the markers, nothing else:
<<<REVISED
...full revised draft...
REVISED>>>`;
}

export function extractRevised(raw: string): string | null {
  const match = raw.match(/<<<REVISED\n?([\s\S]*?)\n?REVISED>>>/);
  const text = match?.[1];
  return text && text.trim() ? text : null;
}

export async function runFixLoop<R extends CascadeLike>(
  artifact: string,
  deps: FixLoopDeps<R>,
): Promise<{ result: R; report: FixLoopReport }> {
  const maxRounds = Math.max(1, Math.min(5, Math.floor(deps.maxRounds)));
  const drift = deps.maxLengthDrift ?? 0.35;
  const rounds: RoundRecord[] = [];
  const originalSha = sha256(artifact);
  let current = artifact;
  let held: HeldFlag[] = [];
  const rejected: { round: number; reasons: string[]; rejected_text: string }[] = [];

  let first: R | undefined;
  const finish = (result: R, status: FixLoopStatus, stopped_reason: string) => ({
    // The top-level result is ALWAYS the judgment of the draft as submitted; the revised outcome lives in the report.
    result: first ?? result,
    report: {
      enabled: true as const, max_rounds: maxRounds, status, original_verdict: rounds[0]?.verdict ?? "error",
      revised_verdict: result.final_verdict, revised_confidence: Number((result as { final_confidence?: number }).final_confidence ?? 0), rounds, held_for_owner: held,
      original_artifact_sha256: originalSha, final_artifact_sha256: sha256(current),
      revised_artifact: current, stopped_reason,
      ...(rejected.length ? { rejected_revisions: rejected } : {}),
    },
  });

  // maxRounds fix rounds means up to maxRounds + 1 judgings: the last one verifies the final fix.
  for (let round = 1; ; round++) {
    const result = await deps.judge(current);
    first ??= result;
    const record: RoundRecord = { round, verdict: result.final_verdict, artifact_sha256: sha256(current), applied: [], held: [] };
    rounds.push(record);

    if (result.cross_family.distinct_families_returned === 0 || result.final_verdict === "error" || result.final_verdict === "timeout") {
      return finish(result, "not_reviewed", "the jury could not return a verdict; a broken gate is not a pass");
    }
    if (result.final_verdict === "pass") {
      return finish(result, "passed", "jury passed the draft");
    }
    if (result.final_verdict !== "fail") return finish(result, "not_failing", `final verdict was ${result.final_verdict}; nothing to fix automatically`);

    const classified = classifyFixes(jurorsOf(result));
    record.held = classified.held;
    held = classified.held;
    if (classified.apply.length === 0) {
      return classified.held.length > 0
        ? finish(result, "held_for_owner", "every remaining fix would change meaning or is unclassified; owner decides")
        : finish(result, "no_fixes_offered", "the judges failed the draft but listed no applicable required_fixes");
    }
    if (round > maxRounds) return finish(result, "max_rounds", `still failing after ${maxRounds} fix round(s)`);

    const revised = await deps.fixer(current, classified.apply);
    const lengthOk = revised !== null && Math.abs(revised.length - current.length) <= current.length * drift;
    if (revised === null || revised === current || !lengthOk) {
      return finish(result, "fixer_failed",
        revised === null ? "no lane returned a usable revision"
          : revised === current ? "the fixer changed nothing"
          : `the revision drifted more than ${Math.round(drift * 100)}% in length, which is out of scope for a non-meaning fix`);
    }
    const check = checkRevision(current, revised, classified.apply);
    if (!check.ok) {
      rejected.push({ round, reasons: check.reasons, rejected_text: revised });
      for (const fix of classified.apply) held = [...held, { fix, reason: "revision-rejected-by-guard" }];
      record.held = held;
      return finish(result, "revision_rejected",
        "the fixer's revision was rejected by the deterministic guard and NOT applied: " + check.reasons.join("; "));
    }
    record.applied = classified.apply;
    current = revised;
  }
}

// ─── Deterministic revision guard (Dec 23, 2026 auto-fix corruption bug) ───────
//
// On Dec 23, 2026 the --auto-fix loop accepted revisions that changed the owner's wording
// ("keeps the judgment" -> "retains judgment"), dropped a thread marker ("1/2"), appended the
// prompt's own "DRAFT>>>" marker, lowercased words, and replaced a URL with a plain phrase, all on
// fixes a judge had labelled changes_meaning: false. Judges mislabel; code does not have to trust them.
// A revision is now applied only if every change it makes is traceable to an applied fix AND it
// breaks none of the invariants below. Otherwise it is rejected with a clear reason and held for the owner.

export interface RevisionRejection {
  ok: false;
  reasons: string[];
}
export interface RevisionAccepted {
  ok: true;
}
export type RevisionCheck = RevisionRejection | RevisionAccepted;

const MARKER_RE = /(<<<\s*(DRAFT|REVISED))|((DRAFT|REVISED)\s*>>>)|<<<|>>>/g;
const URL_FIND_RE = /(?:https?:\/\/)?(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}(?:\/[^\s)\]"']*)?/gi;
const QUOTED_RE = /"([^"\n]{2,})"|\u201c([^\u201d\n]{2,})\u201d/g;
const THREAD_MARKER_RE = /(^|\s)(\d{1,2}\/\d{1,2})(?=\s|$)/g;
const HASHTAG_MENTION_RE = /[@#][A-Za-z0-9_]+/g;

const count = (text: string, re: RegExp, pick: (m: RegExpMatchArray) => string = (m) => m[0]): Map<string, number> => {
  const out = new Map<string, number>();
  for (const m of text.matchAll(re)) {
    const k = pick(m);
    out.set(k, (out.get(k) ?? 0) + 1);
  }
  return out;
};

const words = (text: string): string[] => text.match(/[\p{L}\p{N}][\p{L}\p{N}'\u2019-]*/gu) ?? [];

/** Word-level diff ops between two word sequences (LCS). Returns removed and added words. */
export function wordDiff(a: readonly string[], b: readonly string[]): { removed: string[]; added: string[] } {
  const n = a.length, m = b.length;
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }
  const removed: string[] = [], added: string[] = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { i++; j++; }
    else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) removed.push(a[i++]!);
    else added.push(b[j++]!);
  }
  while (i < n) removed.push(a[i++]!);
  while (j < m) added.push(b[j++]!);
  return { removed, added };
}

function missingFrom(before: Map<string, number>, after: Map<string, number>): string[] {
  const out: string[] = [];
  for (const [k, v] of before) if ((after.get(k) ?? 0) < v) out.push(k);
  return out;
}
function extraIn(before: Map<string, number>, after: Map<string, number>): string[] {
  const out: string[] = [];
  for (const [k, v] of after) if ((before.get(k) ?? 0) < v) out.push(k);
  return out;
}

/** Deterministic check of a fixer revision against the draft it edited and the fixes it was told to apply. */
export function checkRevision(original: string, revised: string, fixes: readonly string[]): RevisionCheck {
  const reasons: string[] = [];

  // 1. Prompt/sentinel markers must never leak into the draft.
  const markers = [...revised.matchAll(MARKER_RE)].map((m) => m[0]).filter((m) => !original.includes(m));
  if (markers.length) reasons.push("revision contains prompt marker(s): " + [...new Set(markers)].join(", "));

  // 2. URLs are preserved exactly (never dropped, mutated, or replaced by a phrase).
  const urlsBefore = count(original, URL_FIND_RE);
  const urlsAfter = count(revised, URL_FIND_RE);
  const lostUrls = missingFrom(urlsBefore, urlsAfter);
  const newUrls = extraIn(urlsBefore, urlsAfter);
  if (lostUrls.length) reasons.push("revision drops or mutates URL(s): " + lostUrls.join(", "));
  if (newUrls.length) reasons.push("revision introduces URL(s) not in the draft: " + newUrls.join(", "));

  // 3. Quoted phrases (the owner's verbatim wording) are preserved.
  const q = (m: RegExpMatchArray) => m[1] ?? m[2] ?? "";
  const lostQuotes = missingFrom(count(original, QUOTED_RE, q), count(revised, QUOTED_RE, q));
  if (lostQuotes.length) reasons.push("revision alters quoted phrase(s): " + lostQuotes.map((s) => '"' + s + '"').join(", "));

  // 4. Thread markers (1/2) and @mentions/#hashtags are preserved.
  const lostThreads = missingFrom(count(original, THREAD_MARKER_RE, (m) => m[2]!), count(revised, THREAD_MARKER_RE, (m) => m[2]!));
  if (lostThreads.length) reasons.push("revision drops thread marker(s): " + lostThreads.join(", "));
  const lostTags = missingFrom(count(original, HASHTAG_MENTION_RE), count(revised, HASHTAG_MENTION_RE));
  if (lostTags.length) reasons.push("revision drops or alters mention/hashtag(s): " + lostTags.join(", "));

  // 5. Every changed word must be traceable to an applied fix. A word the fixes never mention is the
  //    owner's wording; changing, dropping, recasing, or adding it is a wording change ("Don't change my meaning").
  const fixText = fixes.join(" \n ");
  const fixWords = new Set(words(fixText));
  const stripUrls = (t: string) => t.replace(URL_FIND_RE, " ");
  const { removed, added } = wordDiff(words(stripUrls(original)), words(stripUrls(revised)));
  // Pair removed words with added words: a near-identical replacement (edit distance <= 2, same case
  // pattern) is a typo correction and allowed. Anything else must be named by an applied fix.
  const lev = (x: string, y: string): number => {
    const d = Array.from({ length: x.length + 1 }, (_, i) => [i, ...Array(y.length).fill(0)] as number[]);
    for (let j = 1; j <= y.length; j++) d[0]![j] = j;
    for (let i = 1; i <= x.length; i++) for (let j = 1; j <= y.length; j++) {
      d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + (x[i - 1] === y[j - 1] ? 0 : 1));
    }
    return d[x.length]![y.length]!;
  };
  const pool = [...added];
  const unexplainedRemoved: string[] = [];
  const isTypoFix = (w: string, x: string) =>
    x !== w && x.toLowerCase() !== w.toLowerCase() && lev(w, x) <= 2 && Math.max(w.length, x.length) >= 4;
  // Capitalizing a word is mechanical only when it now opens a sentence (the em dash -> period case).
  const opensSentence = (w: string): boolean => {
    const cap = w[0]!.toUpperCase() + w.slice(1);
    const i = revised.indexOf(cap);
    if (i < 0 || cap === w) return false;
    const before = revised.slice(0, i).trimEnd();
    return before === "" || /[.!?:]$/.test(before);
  };
  for (const w of removed) {
    let k = pool.findIndex((x) => isTypoFix(w, x));
    if (k < 0 && w[0] === w[0]!.toLowerCase() && pool.includes(w[0]!.toUpperCase() + w.slice(1)) && opensSentence(w)) {
      k = pool.indexOf(w[0]!.toUpperCase() + w.slice(1));
    }
    if (k >= 0) { pool.splice(k, 1); continue; }
    unexplainedRemoved.push(w);
    if (fixWords.has(w) && pool.length > 0) pool.splice(0, 1);
  }
  const unexplainedAdded = pool.filter((w) => !fixWords.has(w));
  if (unexplainedRemoved.length) {
    const recased = unexplainedRemoved.filter((w) => added.some((x) => x !== w && x.toLowerCase() === w.toLowerCase()));
    reasons.push("revision changes or drops wording no applied fix names: " +
      [...new Set(unexplainedRemoved)].map((w) => '"' + w + '"').join(", ") +
      (recased.length ? " (includes capitalization change)" : ""));
  }
  if (unexplainedAdded.length) {
    reasons.push("revision adds wording no applied fix names: " + [...new Set(unexplainedAdded)].map((w) => '"' + w + '"').join(", "));
  }

  return reasons.length ? { ok: false, reasons } : { ok: true };
}
