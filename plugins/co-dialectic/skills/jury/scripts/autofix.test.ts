import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  classifyFixes, runFixLoop, parseRequiredFixes, extractRevised, buildFixerPrompt, sha256, type RequiredFix,
} from "./autofix.ts";
import { buildPrompt, parseVerdict, runCascade, defaultFixer, resolveAutoFix, type JurorResult } from "./jury_panel.ts";
import { readFileSync } from "node:fs";

const juror = (verdict: JurorResult["verdict"], fixes?: RequiredFix[], family = "openai"): JurorResult => ({
  model: "m", family, verdict, confidence: 90, flags: [], tokens_in: 1, tokens_out: 1, latency_ms: 1,
  raw_response: "", error: null, ...(fixes ? { required_fixes: fixes } : {}),
});
const safe = (fix: string): RequiredFix => ({ fix, changes_meaning: false });
const meaning = (fix: string): RequiredFix => ({ fix, changes_meaning: true });

/** A fake cascade result: two small-fish jurors share `fixes`, final verdict as given. */
function cascade(verdict: string, fixes: RequiredFix[] = [], families = 2) {
  const verdictOf = verdict === "pass" ? "pass" : "fail";
  return {
    final_verdict: verdict,
    cross_family: { distinct_families_returned: families },
    cascade: {
      stage_1_small_fish: [juror(verdictOf, fixes, "openai"), juror(verdictOf, fixes, "qwen")],
      stage_2_tiebreaker: null,
    },
  };
}

describe("classifyFixes: the meaning boundary fails closed", () => {
  test("only an explicit boolean false is applied", () => {
    const { apply, held } = classifyFixes([juror("fail", [
      safe("fix typo in line 2"), meaning("soften the thesis"),
      { fix: "unclassified edit", changes_meaning: null },
    ])]);
    expect(apply).toEqual(["fix typo in line 2"]);
    expect(held.map((h) => [h.fix, h.reason])).toEqual([
      ["soften the thesis", "judge-flagged-meaning-change"], ["unclassified edit", "unclassified"],
    ]);
  });
  test("one judge saying meaning-change holds it, even when another says safe", () => {
    const { apply, held } = classifyFixes([
      juror("fail", [safe("Reword the opening claim")], "openai"),
      juror("fail", [meaning("reword the opening  claim")], "google"),
    ]);
    expect(apply).toEqual([]);
    expect(held[0]!.reason).toBe("judge-flagged-meaning-change");
  });
  test("a fix only one judge classified is held as disagreement", () => {
    const { apply, held } = classifyFixes([
      juror("fail", [safe("fix date")], "openai"),
      juror("fail", [{ fix: "fix date", changes_meaning: null }], "google"),
    ]);
    expect(apply).toEqual([]);
    expect(held[0]!.reason).toBe("judges-disagree");
  });
  test("fixes from judges who passed the draft are ignored", () => {
    expect(classifyFixes([juror("pass", [safe("optional polish")])])).toEqual({ apply: [], held: [] });
  });
  test("string fixes and string 'false' are unclassified, never applied", () => {
    const parsed = parseRequiredFixes(["bare string", { fix: "x", changes_meaning: "false" }, { fix: "y", changes_meaning: false }, 7, null]);
    expect(parsed).toEqual([
      { fix: "bare string", changes_meaning: null }, { fix: "x", changes_meaning: null }, { fix: "y", changes_meaning: false },
    ]);
  });
});

describe("judge prompt and parsing", () => {
  test("default prompt is unchanged: no required_fixes asked", () => {
    expect(buildPrompt("rubric", "art")).not.toContain("required_fixes");
  });
  test("fix mode asks for required_fixes and defaults ambiguity to meaning-changing", () => {
    const prompt = buildPrompt("rubric", "art", null, true);
    expect(prompt).toContain("required_fixes");
    expect(prompt).toContain("If unsure, true");
  });
  test("parseVerdict carries required_fixes only when the judge sent them", () => {
    const withFixes = parseVerdict('{"verdict":"fail","confidence":80,"flags":[],"required_fixes":[{"fix":"a","changes_meaning":false}]}', "m", "f", 1, 1, 1);
    expect(withFixes.required_fixes).toEqual([{ fix: "a", changes_meaning: false }]);
    expect("required_fixes" in parseVerdict('{"verdict":"pass","confidence":80,"flags":[]}', "m", "f", 1, 1, 1)).toBe(false);
  });
  test("runCascade sends the fix-mode prompt to the judges only when requested", async () => {
    const seen: string[] = [];
    const judges = {
      small: async (prompt: string) => { seen.push(prompt); return [juror("pass", undefined, "openai"), juror("pass", undefined, "qwen")]; },
      tiebreaker: async () => juror("pass"),
    };
    const opts = { qualityLogPath: join(mkdtempSync(join(tmpdir(), "afx-")), "q.jsonl"), shadowCompareRate: 0, env: {} };
    await runCascade("custom", "draft", "rubric", null, null, null, judges, { ...opts, requestFixes: true });
    await runCascade("custom", "draft", "rubric", null, null, null, judges, opts);
    expect(seen[0]).toContain("required_fixes");
    expect(seen[1]).not.toContain("required_fixes");
  });
});

describe("runFixLoop", () => {
  test("safe fix is applied and the re-judge passes", async () => {
    const calls: string[] = [];
    const out = await runFixLoop("draft with a tpyo", {
      maxRounds: 2,
      judge: async (text) => { calls.push(text); return text.includes("tpyo") ? cascade("fail", [safe("fix tpyo")]) : cascade("pass"); },
      fixer: async (text) => text.replace("tpyo", "typo"),
    });
    expect(out.report.status).toBe("passed");
    expect(out.report.revised_artifact).toBe("draft with a typo");
    expect(out.report.rounds.map((r) => r.verdict)).toEqual(["fail", "pass"]);
    expect(out.report.rounds[0]!.applied).toEqual(["fix tpyo"]);
    expect(out.report.original_artifact_sha256).toBe(sha256("draft with a tpyo"));
  });

  test("a meaning-changing fix is NEVER sent to the fixer; the loop stops and holds it", async () => {
    const sent: string[][] = [];
    const out = await runFixLoop("thesis: X is good", {
      maxRounds: 3,
      judge: async () => cascade("fail", [meaning("argue that X is bad instead")]),
      fixer: async (t, fixes) => { sent.push([...fixes]); return t + "!"; },
    });
    expect(sent).toEqual([]);
    expect(out.report.status).toBe("held_for_owner");
    expect(out.report.held_for_owner).toEqual([{ fix: "argue that X is bad instead", reason: "judge-flagged-meaning-change" }]);
    expect(out.report.revised_artifact).toBe("thesis: X is good");
    expect(out.report.rounds).toHaveLength(1);
  });

  test("mixed: only the safe fix reaches the fixer, then the held flag is reported", async () => {
    const sent: string[][] = [];
    const out = await runFixLoop("draft v0", {
      maxRounds: 3,
      judge: async (text) => text === "draft v0"
        ? cascade("fail", [safe("fix comma"), meaning("reframe the ask")])
        : cascade("fail", [meaning("reframe the ask")]),
      fixer: async (t, fixes) => { sent.push([...fixes]); return "draft, v0"; },
    });
    expect(sent).toEqual([["fix comma"]]);
    expect(out.report.status).toBe("held_for_owner");
    expect(out.report.held_for_owner.map((h) => h.fix)).toEqual(["reframe the ask"]);
    expect(out.report.revised_artifact).toBe("draft, v0");
  });

  test("bounded: maxRounds fix rounds, maxRounds+1 judgings, never more", async () => {
    let judged = 0, fixed = 0;
    const out = await runFixLoop("a realistic length draft ".repeat(10), {
      maxRounds: 2,
      judge: async () => { judged++; return cascade("fail", [safe(`fix ${judged}`)]); },
      fixer: async (t) => { fixed++; return t + "!"; },
    });
    expect(out.report.status).toBe("max_rounds");
    expect([judged, fixed]).toEqual([3, 2]);
  });

  test("maxRounds is clamped to 1..5", async () => {
    let judged = 0;
    await runFixLoop("a realistic length draft ".repeat(10), {
      maxRounds: 99,
      judge: async () => { judged++; return cascade("fail", [safe(`fix ${judged}`)]); },
      fixer: async (t) => t + "!",
    });
    expect(judged).toBe(6);
  });

  test("fixer returning null, nothing, or a wildly different draft stops the loop", async () => {
    const run = (fixer: (t: string) => Promise<string | null>) =>
      runFixLoop("0123456789".repeat(10), { maxRounds: 3, judge: async () => cascade("fail", [safe("f")]), fixer });
    expect((await run(async () => null)).report.status).toBe("fixer_failed");
    expect((await run(async (t) => t)).report.status).toBe("fixer_failed");
    const drift = await run(async () => "short");
    expect(drift.report.status).toBe("fixer_failed");
    expect(drift.report.stopped_reason).toContain("drifted");
    expect(drift.report.revised_artifact).toBe("0123456789".repeat(10));
  });

  test("a broken gate is not a pass and never loops", async () => {
    let fixed = 0;
    const out = await runFixLoop("v0", {
      maxRounds: 3, judge: async () => cascade("error", [], 0), fixer: async () => { fixed++; return "x"; },
    });
    expect(out.report.status).toBe("not_reviewed");
    expect(fixed).toBe(0);
  });

  test("a fail with no applicable fixes reports no_fixes_offered", async () => {
    const out = await runFixLoop("v0", { maxRounds: 2, judge: async () => cascade("fail"), fixer: async () => "x" });
    expect(out.report.status).toBe("no_fixes_offered");
  });
});

describe("default fixer", () => {
  test("extractRevised needs the markers and non-empty text", () => {
    expect(extractRevised("noise <<<REVISED\nnew text\nREVISED>>> tail")).toBe("new text");
    expect(extractRevised("no markers")).toBeNull();
    expect(extractRevised("<<<REVISED\n\nREVISED>>>")).toBeNull();
  });
  test("the fixer prompt carries the meaning guard and only the listed fixes", () => {
    const prompt = buildFixerPrompt("body", ["fix one"]);
    expect(prompt).toContain("Do NOT change the author's meaning");
    expect(prompt).toContain("1. fix one");
  });
  test("defaultFixer uses a lane's raw text and skips lanes that return none", async () => {
    const calls: string[] = [];
    const lane = (id: string, raw: string) => async (): Promise<JurorResult> => {
      calls.push(id); return { ...juror("error"), raw_response: raw, error: "no JSON object in response" };
    };
    const revised = await defaultFixer("body", ["fix"], {
      key: "k", env: {}, fileEnv: {},
      discover: async () => ({ reachable: true, excluded: [], byFamily: { a: [{ id: "a/m1" }], b: [{ id: "b/m2" }] } }),
      runOpenRouterFn: (async (model: { id: string }) => {
        if (model.id === "a/m1") return lane("a", "garbage")();
        return lane("b", "<<<REVISED\nfixed body\nREVISED>>>")();
      }) as never,
      router: { env: { CYBORG_WORKSPACE_ENV: "/nonexistent/.env" }, fileEnv: {} },
    });
    expect(revised).toBe("fixed body");
    expect(calls).toEqual(["a", "b"]);
  });
});

describe("auto-fix is ON by default", () => {
  test("default on; JURY_AUTOFIX=0 or --no-auto-fix opts out; last flag wins", () => {
    expect(resolveAutoFix({}, [])).toBe(true);
    expect(resolveAutoFix({ JURY_AUTOFIX: "1" }, [])).toBe(true);
    expect(resolveAutoFix({ JURY_AUTOFIX: "0" }, [])).toBe(false);
    expect(resolveAutoFix({}, ["--no-auto-fix"])).toBe(false);
    expect(resolveAutoFix({ JURY_AUTOFIX: "0" }, ["--auto-fix"])).toBe(true);
    expect(resolveAutoFix({}, ["--no-auto-fix", "--auto-fix"])).toBe(true);
    expect(resolveAutoFix({}, ["--auto-fix", "--no-auto-fix"])).toBe(false);
  });
  test("top-level result is the verdict on the draft AS SUBMITTED; the revised outcome is in the report", async () => {
    const out = await runFixLoop("a realistic length draft ".repeat(10), {
      maxRounds: 2,
      judge: async (t) => t.endsWith("!") ? cascade("pass") : cascade("fail", [safe("f")]),
      fixer: async (t) => t + "!",
    });
    expect(out.result.final_verdict).toBe("fail");
    expect(out.report.original_verdict).toBe("fail");
    expect(out.report.revised_verdict).toBe("pass");
    expect(out.report.status).toBe("passed");
  });
  test("a gate reading final_verdict cannot be told pass about a rewritten draft", async () => {
    const out = await runFixLoop("a realistic length draft ".repeat(10), {
      maxRounds: 1,
      judge: async (t) => t.endsWith("!") ? cascade("pass") : cascade("fail", [safe("f")]),
      fixer: async (t) => t + "!",
    });
    expect(out.result.final_verdict).not.toBe("pass");
  });
  test("the judge gate opts out, so it still judges the artifact as submitted", () => {
    const gate = readFileSync(join(import.meta.dir, "../../../hooks/task-completed-judge-gate.ts"), "utf-8");
    expect(gate).toContain('"--no-auto-fix"');
  });
});
