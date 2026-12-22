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
  reason: "judge-flagged-meaning-change" | "unclassified" | "judges-disagree";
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

  let first: R | undefined;
  const finish = (result: R, status: FixLoopStatus, stopped_reason: string) => ({
    // The top-level result is ALWAYS the judgment of the draft as submitted; the revised outcome lives in the report.
    result: first ?? result,
    report: {
      enabled: true as const, max_rounds: maxRounds, status, original_verdict: rounds[0]?.verdict ?? "error",
      revised_verdict: result.final_verdict, revised_confidence: Number((result as { final_confidence?: number }).final_confidence ?? 0), rounds, held_for_owner: held,
      original_artifact_sha256: originalSha, final_artifact_sha256: sha256(current),
      revised_artifact: current, stopped_reason,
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
    record.applied = classified.apply;
    current = revised;
  }
}
