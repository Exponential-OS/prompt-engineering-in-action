import { describe, expect, test } from "bun:test";
import { checkRevision, runFixLoop, type RequiredFix } from "./autofix.ts";
import { buildPrompt, runCascade, type JurorResult } from "./jury_panel.ts";
import { applyXLengthGuard, rubricHasXLimit, xWeightedLength } from "./x_length.ts";

const X1 = "I opened letta.com and thought: this is literally xOS.\n\nTwo differences matter to me.\n\nThe cyborg difference: Letta envisions \"digital people.\" xOS is a cyborg operating system that augments a human operator, who keeps the judgment.\n\n1/2\n";
const X1R = "Letta is a research lab. xOS is an actual working implementation, running my real operator workflows.\n\nFellow Berkeley alum here. Go Bears!\n";
const X1R_TAGGED = "Letta is a research lab. xOS is an actual working implementation, running my real operator workflows.\n\nFellow Berkeley alum here. Go Bears!\n\n@emollick @JeffDean\n";
const YUV = "Happy to connect, Yuv. Send me a DM. Most of the 60–80% drop came from turning Andrew's evals framework into hard acceptance gates before shipping rather than hoping prompts would hold. Evals as the moat: https://www.thewhyman.blog/p/the-startup-moat-moved-what-every";
const X1_REVISED = "I opened letta.com and thought: this is literally xOS.\n\nTwo differences matter to me.\n\nThe cyborg difference: Letta envisions \"digital people.\" xOS is a cyborg operating system that augments a human operator, who retains judgment.\n\n\nDRAFT>>>";
const YUV_REVISED = "happy to connect, Yuv. Send me a DM. Most of the 60-80% drop came from turning Andrew's evals framework into hard acceptance gates before shipping rather than hoping prompts would hold. evals as the moat, a new startup strategy";

describe("xWeightedLength", () => {
  test("Dec 23 drafts are all within 280", () => {
    expect(xWeightedLength(X1.trim())).toBe(251);
    expect(xWeightedLength(X1R.trim())).toBe(139);
    expect(xWeightedLength(X1R_TAGGED.trim())).toBe(160);
    expect(xWeightedLength(YUV.trim())).toBe(228);
  });
  test("URLs count 23", () => {
    expect(xWeightedLength("see https://www.thewhyman.blog/p/the-startup-moat-moved-what-every")).toBe(4 + 23);
  });
  test("rubric detection", () => {
    expect(rubricHasXLimit("Format: X reply at most 280 characters.")).toBe(true);
    expect(rubricHasXLimit("LinkedIn comment at most 1,250 characters")).toBe(false);
  });
  test("shared Dec 18 rubric listing both LinkedIn 1,250 and X 280 limits: platform comes from the opening sentence", () => {
    const shared = "(5) Format: LinkedIn comment at most 1,250 characters, at most 2 @mentions, no links in the comment body. X reply at most 280 characters.";
    const linkedIn = "You are judging a draft LinkedIn comment on a post by J.A. Consulting by Anand Vallamsetla (The Why Man). The artifact is the exact draft text.\n\n" + shared;
    const xReply = "You are judging a draft X reply to a reply by @YuvBindal by Anand Vallamsetla (The Why Man). The artifact is the exact draft text.\n\n" + shared;
    // D18_04 case: LinkedIn item, shared rubric mentions 280 -> NOT an X rubric.
    expect(rubricHasXLimit(linkedIn)).toBe(false);
    // Same shared format line on an X reply -> IS an X rubric.
    expect(rubricHasXLimit(xReply)).toBe(true);
    expect(rubricHasXLimit("You are judging a draft Substack Note (thewhyman.blog) by Anand.\n\n" + shared)).toBe(false);
    // The opening sentence alone decides, even when the shared "X reply at most 280" line falls inside the first 220 chars.
    expect(rubricHasXLimit("You are judging a draft LinkedIn comment by Anand. " + shared)).toBe(false);
  });
});

const juror = (verdict: JurorResult["verdict"], flags: string[], family: string, fixes?: RequiredFix[]): JurorResult => ({
  model: family, family, verdict, confidence: 80, flags, tokens_in: 1, tokens_out: 1, latency_ms: 1,
  raw_response: "", error: null, ...(fixes ? { required_fixes: fixes } : {}),
});

describe("fabricated >280 guard", () => {
  const rubric = "Judge this X reply. Format: X reply at most 280 characters.";
  test("a fail whose only objection is a false >280 claim becomes a pass; other objections keep the fail", () => {
    const only = juror("fail", ["exceeds 280 character limit"], "llama");
    const mixed = juror("fail", ["exceeds 280 character limit", "missing strong hook"], "llama2");
    const rec = applyXLengthGuard([only, mixed], X1R, rubric)!;
    expect(rec.weighted_length).toBe(139);
    expect(only.verdict).toBe("pass");
    expect(mixed.verdict).toBe("fail");
    expect(mixed.flags).toEqual(["missing strong hook"]);
    expect(rec.discarded).toHaveLength(2);
  });
  test("real over-length drafts are not guarded", () => {
    const j = juror("fail", ["exceeds 280 character limit"], "llama");
    const rec = applyXLengthGuard([j], "word ".repeat(80), rubric)!;
    expect(rec.within_limit).toBe(false);
    expect(j.verdict).toBe("fail");
  });
  test("prompt carries the deterministic count for X rubrics only", () => {
    expect(buildPrompt(rubric, X1R)).toContain("this artifact is 139 weighted X characters");
    expect(buildPrompt("LinkedIn comment rubric", X1R)).not.toContain("DETERMINISTIC X LENGTH");
  });
  test("D18_04: X-length guard does not misfire on a LinkedIn item whose shared rubric also lists the X 280 limit", () => {
    const linkedIn = "You are judging a draft LinkedIn comment on a post by J.A. Consulting by Anand Vallamsetla (The Why Man). The artifact is the exact draft text.\n\n(5) Format: LinkedIn comment at most 1,250 characters, at most 2 @mentions, no links in the comment body. X reply at most 280 characters.";
    const d1804 = "CNIL's PANAME tests whether an AI model has memorised personal data and can be made to leak it. " + "word ".repeat(70);
    expect(d1804.length).toBeGreaterThan(280);
    expect(buildPrompt(linkedIn, d1804)).not.toContain("DETERMINISTIC X LENGTH");
    const j = juror("pass", [], "llama");
    expect(applyXLengthGuard([j], d1804, linkedIn)).toBeNull();
    expect(j.verdict).toBe("pass");
  });
  test("cascade: Llama false >280 fail no longer escalates when the other judge passes", async () => {
    const seen: string[] = [];
    const res = await runCascade("custom", X1R, rubric, null, null, null, {
      small: async (p) => { seen.push(p); return [juror("fail", ["exceeds 280 character limit"], "meta-llama"), juror("pass", [], "mistralai")]; },
      tiebreaker: async () => juror("pass", [], "qwen"),
    });
    expect(seen[0]).toContain("139 weighted X characters");
    expect(res.cascade.stage_1_small_fish[0]!.verdict).toBe("pass");
    expect(res.cascade.escalated).toBe(false);
    expect(res.final_verdict).toBe("pass");
    expect(res.x_length_guard?.discarded.length).toBe(1);
  });
});

describe("deterministic auto-fix revision guard (Dec 23 corruption)", () => {
  test("Letta X1 junk revision is rejected with reasons", () => {
    const c = checkRevision(X1, X1_REVISED, ["Change 'who keeps the judgment' to 'who retains judgment'", "Remove '1/2'"]);
    expect(c.ok).toBe(false);
    if (!c.ok) expect(c.reasons.join(" | ")).toContain("prompt marker");
  });
  test("synonym swap and dropped thread marker are rejected even if the fix names them", () => {
    const swapped = X1.replace("keeps the judgment", "retains judgment");
    expect(checkRevision(X1, swapped, ["Change 'who keeps the judgment' to 'who retains judgment'"]).ok).toBe(false);
    const noMarker = X1.replace("\n1/2\n", "\n");
    const c = checkRevision(X1, noMarker, ["Remove '1/2'"]);
    expect(c.ok).toBe(false);
    if (!c.ok) expect(c.reasons.join(" ")).toContain("thread marker");
  });
  test("Yuv revision that lowercases and replaces the URL is rejected", () => {
    const c = checkRevision(YUV, YUV_REVISED, ["Unnecessary capitalization"]);
    expect(c.ok).toBe(false);
    if (!c.ok) expect(c.reasons.join(" ")).toContain("URL");
  });
  test("legitimate mechanical fixes pass: typo, punctuation, spacing", () => {
    expect(checkRevision("draft with a tpyo", "draft with a typo", ["fix tpyo"]).ok).toBe(true);
    expect(checkRevision("Hello Yuv — send a DM.", "Hello Yuv. Send a DM.", ["replace the em dash"]).ok).toBe(true);
    expect(checkRevision("draft v0", "draft, v0", ["fix comma"]).ok).toBe(true);
  });
  test("loop does not apply a rejected revision and reports why", async () => {
    const cascade = (verdict: string, fixes: RequiredFix[] = []) => ({
      final_verdict: verdict, cross_family: { distinct_families_returned: 2 },
      cascade: { stage_1_small_fish: [juror(verdict as never, [], "a", fixes), juror(verdict as never, [], "b", fixes)], stage_2_tiebreaker: null },
    });
    const out = await runFixLoop(YUV, {
      maxRounds: 2,
      judge: async () => cascade("fail", [{ fix: "Unnecessary capitalization", changes_meaning: false }]),
      fixer: async () => YUV_REVISED,
    });
    expect(out.report.status).toBe("revision_rejected");
    expect(out.report.revised_artifact).toBe(YUV);
    expect(out.report.rejected_revisions?.[0]?.reasons.join(" ")).toContain("URL");
  });
});
