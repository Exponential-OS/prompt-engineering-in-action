import { describe, expect, test } from "bun:test";
import {
  describeArtifact,
  redactOutputText,
  serializeOutput,
  prepareArtifactPrompt,
  runCascade,
  appendCrossFamilyDegradationFlag,
  computeCrossFamily,
  computeFinalVerdict,
  exitCodeFor,
  extractJsonObject,
  parseVerdict,
  geminiModelRemediation,
  reportedCodexModel,
  CODEX_ACCOUNT_DEFAULT,
  EXIT_OK,
  EXIT_NOT_REVIEWED,
  type JurorResult,
  type Verdict,
} from "./jury_panel.ts";

function juror(
  family: string,
  model: string,
  verdict: Verdict,
  overrides: Partial<JurorResult> = {},
): JurorResult {
  return {
    family,
    model,
    verdict,
    confidence: verdict === "error" || verdict === "timeout" ? 0 : 90,
    flags: [],
    tokens_in: 0,
    tokens_out: 0,
    latency_ms: 0,
    raw_response: "",
    error: verdict === "error" ? `${family} failed` : null,
    ...overrides,
  };
}

describe("computeCrossFamily", () => {
  test("one lane error plus one pass is degraded with one returned family", () => {
    const health = computeCrossFamily([
      juror("google", "gemini-flash", "error", {
        error: "no JSON object in response",
      }),
      juror("openai", "gpt-5.4", "pass"),
    ]);

    expect(health.degraded).toBe(true);
    expect(health.distinct_families_returned).toBe(1);
    expect(health.down_lanes).toEqual([
      {
        family: "google",
        model: "gemini-flash",
        reason: "no JSON object in response",
      },
    ]);
  });

  test("both lanes pass across distinct families is not degraded", () => {
    const health = computeCrossFamily([
      juror("google", "gemini-flash", "pass"),
      juror("openai", "gpt-5.4", "pass"),
    ]);

    expect(health.degraded).toBe(false);
    expect(health.distinct_families_returned).toBe(2);
    expect(health.down_lanes).toEqual([]);
  });

  test("both lanes error is degraded with zero returned families", () => {
    const health = computeCrossFamily([
      juror("google", "gemini-flash", "error"),
      juror("openai", "gpt-5.4", "timeout", {
        error: "timeout after 120s",
      }),
    ]);

    expect(health.degraded).toBe(true);
    expect(health.distinct_families_returned).toBe(0);
    expect(health.down_lanes.map((lane) => lane.family)).toEqual([
      "google",
      "openai",
    ]);
  });

  test("two same-family responders are still degraded", () => {
    const health = computeCrossFamily([
      juror("openai", "gpt-5.4", "pass"),
      juror("openai", "gpt-5.4-mini", "pass"),
    ]);

    expect(health.degraded).toBe(true);
    expect(health.distinct_families_returned).toBe(1);
    expect(health.down_lanes).toEqual([]);
  });

  test("stage-1 down plus same down-family tiebreaker error stays degraded", () => {
    const health = computeCrossFamily([
      juror("google", "gemini-flash", "error", {
        error: "no JSON object in response",
      }),
      juror("openai", "gpt-5.4", "pass"),
      juror("google", "gemini-pro", "error", {
        error: "no JSON object in response",
      }),
    ]);

    expect(health.degraded).toBe(true);
    expect(health.distinct_families_returned).toBe(1);
    expect(health.down_lanes.map((lane) => lane.model)).toEqual([
      "gemini-flash",
      "gemini-pro",
    ]);
  });

  test("stage-1 down plus same returned-family tiebreaker verdict stays degraded", () => {
    const health = computeCrossFamily([
      juror("google", "gemini-flash", "error", {
        error: "no JSON object in response",
      }),
      juror("openai", "gpt-5.4", "pass"),
      juror("openai", "gpt-5.4", "pass"),
    ]);

    expect(health.degraded).toBe(true);
    expect(health.distinct_families_returned).toBe(1);
    expect(health.down_lanes).toEqual([
      {
        family: "google",
        model: "gemini-flash",
        reason: "no JSON object in response",
      },
    ]);
  });

  test("stage-1 down plus different-family tiebreaker verdict restores cross-family", () => {
    const health = computeCrossFamily([
      juror("google", "gemini-flash", "error", {
        error: "no JSON object in response",
      }),
      juror("openai", "gpt-5.4", "pass"),
      juror("google", "gemini-pro", "pass"),
    ]);

    expect(health.degraded).toBe(false);
    expect(health.distinct_families_returned).toBe(2);
    expect(health.down_lanes).toEqual([
      {
        family: "google",
        model: "gemini-flash",
        reason: "no JSON object in response",
      },
    ]);
  });

  test("empty/no-json reasoning flags on a real verdict do not mark a lane down", () => {
    const health = computeCrossFamily([
      juror("google", "gemini-flash", "pass", {
        flags: ["artifact is empty and no json is expected in the input"],
      }),
      juror("openai", "gpt-5.4", "pass"),
    ]);

    expect(health.degraded).toBe(false);
    expect(health.distinct_families_returned).toBe(2);
    expect(health.down_lanes).toEqual([]);
  });
});

describe("appendCrossFamilyDegradationFlag", () => {
  test("appends degraded line without shifting an existing index-0 flag", () => {
    const jurors = [
      juror("google", "gemini-flash", "error", {
        error: "no JSON object in response",
      }),
      juror("openai", "gpt-5.4", "pass"),
    ];
    const flags = appendCrossFamilyDegradationFlag(
      ["pre-existing flag"],
      computeCrossFamily(jurors),
      jurors,
    );

    expect(flags[0]).toBe("pre-existing flag");
    expect(
      flags.some((flag) =>
        flag.startsWith(
          "⚠ CROSS-FAMILY DEGRADED: only openai returned; google (no JSON object in response) lane(s) down",
        ),
      ),
    ).toBe(true);
  });

  test("both lanes down banner names zero verdicts and keeps per-lane reasons", () => {
    const jurors = [
      juror("google", "gemini-flash", "timeout", {
        error: "timeout after 120s",
      }),
      juror("openai", "gpt-5.4", "error", {
        error: "no JSON object in response",
      }),
    ];
    const flags = appendCrossFamilyDegradationFlag(
      [],
      computeCrossFamily(jurors),
      jurors,
    );
    const degradedFlag = flags.find((flag) =>
      flag.startsWith("⚠ CROSS-FAMILY DEGRADED:"),
    );

    expect(degradedFlag).toBe(
      "⚠ CROSS-FAMILY DEGRADED: no lane returned a verdict (google (timeout after 120s), openai (no JSON object in response))",
    );
    expect(degradedFlag).toContain("google (timeout after 120s)");
    expect(degradedFlag).toContain("openai (no JSON object in response)");
    expect(degradedFlag).not.toContain("only none returned");
  });

  test("same-family-only degraded line asks for distinct families without lane down", () => {
    const jurors = [
      juror("openai", "gpt-5.4", "pass"),
      juror("openai", "gpt-5.4-mini", "pass"),
    ];
    const flags = appendCrossFamilyDegradationFlag(
      [],
      computeCrossFamily(jurors),
      jurors,
    );
    const degradedFlag = flags.find((flag) =>
      flag.startsWith("⚠ CROSS-FAMILY DEGRADED:"),
    );

    expect(degradedFlag).toContain("need ≥2 distinct families");
    expect(degradedFlag).not.toContain("lane down");
  });
});

describe("computeFinalVerdict", () => {
  test("both-lanes-pass verdict math matches existing no-escalation behavior", () => {
    const result = computeFinalVerdict(
      [
        juror("google", "gemini-flash", "pass", { confidence: 90 }),
        juror("openai", "gpt-5.4", "pass", { confidence: 82 }),
      ],
      null,
      false,
    );

    expect(result.final_verdict).toBe("pass");
    expect(result.final_confidence).toBe(86);
  });
});

// ── XOS-335 ───────────────────────────────────────────────────────────────
// This panel is the unskippable cross-family gate in /ship-feature. Every test
// below exists because on 2026-10-26 all three lanes failed -- two stale model
// pins and a CLI that had migrated out from under one of them -- and the
// process still exited 0.
describe("a panel that did not review must not read as success", () => {
  const ok = { final_verdict: "pass" as Verdict, cross_family: { distinct_families_returned: 2 } };

  test("no family returned a verdict is NOT REVIEWED, not approval", () => {
    expect(
      exitCodeFor({ final_verdict: "error", cross_family: { distinct_families_returned: 0 } }),
    ).toBe(EXIT_NOT_REVIEWED);
  });
  test("zero families is NOT REVIEWED whatever the verdict says", () => {
    // ⭐ This case is why the family count is checked SEPARATELY from the
    // verdict. The test above passes through the verdict branch alone, so
    // deleting the count check left the suite green -- caught by mutating it.
    // An aggregate that reports `pass` while nothing answered is the exact
    // shape of the bug this whole ticket is about.
    for (const v of ["pass", "fail", "uncertain"] as Verdict[])
      expect(
        exitCodeFor({ final_verdict: v, cross_family: { distinct_families_returned: 0 } }),
      ).toBe(EXIT_NOT_REVIEWED);
  });
  test("verdict error or timeout is NOT REVIEWED even if a lane answered", () => {
    for (const v of ["error", "timeout"] as Verdict[])
      expect(
        exitCodeFor({ final_verdict: v, cross_family: { distinct_families_returned: 1 } }),
      ).toBe(EXIT_NOT_REVIEWED);
  });
  test("a real FAIL verdict stays 0 — that is the gate working", () => {
    // Deliberate. A finding that looks like a crash gets `|| true`'d, and then
    // the gate is gone entirely. Callers read the verdict; the exit code only
    // answers "did this run".
    for (const v of ["pass", "fail", "uncertain"] as Verdict[])
      expect(
        exitCodeFor({ final_verdict: v, cross_family: { distinct_families_returned: 2 } }),
      ).toBe(EXIT_OK);
  });
  test("the healthy path is still 0", () => {
    expect(exitCodeFor(ok)).toBe(EXIT_OK);
  });
});

describe("an unpinned codex lane still names its reviewer", () => {
  test("reads the model out of codex's preamble", () => {
    const preamble = [
      "--------",
      "workdir: /tmp/x",
      "model: gpt-6-astra",
      "provider: openai",
      "--------",
    ].join("\n");
    expect(reportedCodexModel(preamble)).toBe("gpt-6-astra");
  });
  test("falls back to a named placeholder, never an empty string", () => {
    expect(reportedCodexModel("no preamble here")).toBe(CODEX_ACCOUNT_DEFAULT);
    expect(reportedCodexModel("")).toBe(CODEX_ACCOUNT_DEFAULT);
  });
  test("does not match a model mentioned mid-line", () => {
    expect(reportedCodexModel("the model: gpt-9 was used")).toBe(
      CODEX_ACCOUNT_DEFAULT,
    );
  });
});

describe("a rejected model pin explains itself", () => {
  const agyStderr = [
    'error: invalid model selection (--model "Gemini 3.1 Pro (High)" --effort ""): model Gemini 3.1 Pro (High) is not recognized as a known model or custom model in settings',
    "Available models:",
    "  Gemini 4 Argon (High)",
    "  Gemini 3.8 Flash (Low)",
    "  Claude Opus 5.5 (Medium)",
  ].join("\n");

  test("turns agy's dump into the names and the file to edit", () => {
    const r = geminiModelRemediation("Gemini 3.1 Pro (High)", agyStderr);
    expect(r).toContain("Gemini 4 Argon (High)");
    expect(r).toContain("Gemini 3.8 Flash (Low)");
    expect(r).toContain("GEMINI_CLI_PREMIUM_MODEL");
    expect(r).toContain("never ran");
  });
  test("stays null for unrelated failures, so real errors are not masked", () => {
    expect(geminiModelRemediation("m", "network unreachable")).toBeNull();
    expect(geminiModelRemediation("m", "")).toBeNull();
  });
  test("still helps when the list is missing from stderr", () => {
    const r = geminiModelRemediation("m", "model m is not recognized as a known model");
    expect(r).toContain("agy --model");
    expect(r).not.toContain("Available right now");
  });
});

describe("a finding that quotes code must not cost the juror its verdict", () => {
  test("a brace INSIDE a string no longer truncates the object", () => {
    // The exact payload that came back as a down lane three times in one review.
    // The old extractor was non-greedy and stopped at the first `}` anywhere.
    const raw =
      '{"verdict":"fail","confidence":92,"flags":["`{ domain: \\"\\" }` falls back silently"]}';
    const got = extractJsonObject(raw);
    expect(got).not.toBeNull();
    expect(JSON.parse(got!).verdict).toBe("fail");
    expect(JSON.parse(got!).flags[0]).toContain("falls back silently");
  });
  test("nested objects survive", () => {
    const raw = '{"verdict":"pass","meta":{"a":{"b":1}},"flags":[]}';
    expect(JSON.parse(extractJsonObject(raw)!).meta.a.b).toBe(1);
  });
  test("prose and fences before the JSON cost a retry, not the verdict", () => {
    for (const raw of [
      'Here is my verdict (note: {} is empty):\n{"verdict":"pass","flags":[]}',
      '```json\n{"verdict":"pass","flags":[]}\n```',
      'see function foo() { return 1 } then: {"verdict":"pass","flags":[]}',
    ])
      expect(JSON.parse(extractJsonObject(raw)!).verdict).toBe("pass");
  });
  test("an ESCAPED QUOTE inside a string does not end the string early", () => {
    // The previous version of this test used `C:\\x`, which passes with escape
    // tracking DELETED -- mutating the tracker away left the suite green. The
    // discriminating case needs an escaped quote followed by a brace, still
    // inside the string: without tracking, the \" closes it and the } ends the
    // object two keys early.
    const raw =
      '{"verdict":"pass","flags":["he said \\" } and left"],"n":1}';
    const got = extractJsonObject(raw);
    expect(got).not.toBeNull();
    expect(JSON.parse(got!).n).toBe(1);
    expect(JSON.parse(got!).flags[0]).toContain("and left");
  });
  test("parseVerdict ITSELF uses the balanced scan, not just the helper", () => {
    // The first version of these tests called extractJsonObject directly, so
    // restoring the non-greedy regex at the CALL SITE left all of them green.
    // Testing a helper is not testing the thing that ships.
    const raw =
      '{"verdict":"fail","confidence":88,"flags":["`{ a: 1 }` is wrong"]}';
    const r = parseVerdict(raw, "m", "google", 0, 0, 0);
    expect(r.verdict).toBe("fail");
    expect(r.confidence).toBe(88);
    expect(r.error ?? "").not.toContain("json decode");
  });
  test("no object, or no VALID object, returns null rather than guessing", () => {
    expect(extractJsonObject("no json here")).toBeNull();
    expect(extractJsonObject("{ not json at all ")).toBeNull();
    expect(extractJsonObject("")).toBeNull();
  });
});

describe("artifact receipt (no live jurors)", () => {

  // XOS-393 forbids a literal /Users/<name>/ in any tracked file, and its exemption
  // list is asserted to stay at exactly two entries — so these redaction fixtures are
  // ASSEMBLED rather than written literally. Do not "simplify" them back to a literal
  // path: that re-breaks the XOS-393 gate. They point at nobody; they exist to prove
  // an absolute home path gets reduced to its basename on the way out.
  const FIXTURE_HOME = ["", "Users", "fixtureuser"].join("/");
  // Independently generated with Python hashlib.sha256(text.encode("utf8"));
  // literals deliberately bind encoding, line endings, and full input length.
  test("pinned UTF-8 vector includes non-Latin scripts and an emoji variation selector", () => {
    const text = "漢字 नमस्ते ✈️";
    expect(describeArtifact(text).sha256).toBe("6367f82eeb67862939387ef0b6876adcdb61e1d3616b647c26c84b7775efb549");
    expect(describeArtifact(text).bytes).toBe(32);
    expect(text.length).not.toBe(32);
  });

  test("pinned CRLF vector forbids newline normalization", () => {
    expect(describeArtifact("a\r\nb").sha256).toBe("18745f36a05e29072709042d6062ce54f1b08ff36c27ba80c39f81fb010c8ce2");
  });

  test("pinned 5120-byte vector forbids truncation", () => {
    const record = describeArtifact("0123456789abcdef".repeat(320));
    expect(record.sha256).toBe("2b4e83ac7df286013a44508fd7e6aa9d4e9c9e7820d86031a04b9d65c75ea936");
    expect(record.bytes).toBe(5120);
  });

  test.each([String.raw`C:\Users\example\secret\a.diff`, String.raw`\\server\share\a.diff`])("portable basename: %s", (path) => {
    const record = describeArtifact("x", path);
    expect(record.source).toBe("file");
    expect(record.path).toBe("a.diff");
    expect(JSON.stringify(record)).not.toMatch(/Users|secret/);
    expect(record.path).not.toMatch(/[\\/]/);
  });

  test.each(["", "   "])("absent path: %j", (path) => {
    expect(describeArtifact("x", path).source).toBe("inline");
    expect(describeArtifact("x", path).path).toBeNull();
  });

  test.each(["/", "C:\\", "\\\\server\\share\\"])("no final segment: %s", (path) => {
    expect(describeArtifact("x", path).path).toBeNull();
  });

  test("output boundary redacts this machine's home, and nothing else", () => {
    const home = process.env.HOME ?? "/nonexistent-home";
    const emitted = JSON.parse(serializeOutput({
      error: `ENOENT '${home}/secret/a.diff'`,
      jurors: [{
        raw_response: `failed at ${home}/secret/a.diff`,
        // These must survive: real juror prose, HTML, a URL route, a docs URL, and
        // somebody else's fictional path — none of them are this user's secret.
        flags: [
          "hooks/hooks.json:19 selects startup only",
          "</div> was unbalanced",
          "GET /api/users returned 500",
          "see https://code.claude.com/docs/en/hooks",
          "valid finding",
        ],
      }],
      confidence: 78,
    }));
    expect(JSON.stringify(emitted)).not.toContain(home);
    expect(emitted.error).toBe("ENOENT '~/secret/a.diff'");
    expect(emitted.jurors[0].flags).toEqual([
      "hooks/hooks.json:19 selects startup only",
      "</div> was unbalanced",
      "GET /api/users returned 500",
      "see https://code.claude.com/docs/en/hooks",
      "valid finding",
    ]);
    expect(emitted.confidence).toBe(78);
  });

  test.each([
    ["--rubric", "hallucination", "--artifact-file", "/no-such-directory/secret/a.diff"],
    ["--rubric", `${FIXTURE_HOME}/secret`],
    [String.raw`C:\Users\example\secret\a.diff`],
    [String.raw`\\server\share\a.diff`],
    ["--help"],
  ])("CLI failure/usage keeps paths private: %j", (args) => {
    const proc = Bun.spawnSync([process.execPath, import.meta.dir + "/jury_panel.ts", ...args], {
      stdout: "pipe", stderr: "pipe",
    });
    expect(proc.exitCode).toBe(2);
    const output = proc.stdout.toString() + proc.stderr.toString();
    expect(output).not.toMatch(/Users|secret|server|no-such-directory/);
    // XOS-474: a blanket no-slash rule is the WRONG policy — it fails on our own
    // usage text ("--artifact-file <path>"). What must never appear is an ABSOLUTE
    // path; relative paths and URLs are legitimate output.
    expect(output).not.toMatch(/(?:^|[\s"'`([<=])(?:\/[A-Za-z]|[A-Za-z]:[\\/]|\\\\)/);
  });

  test.each([false, true])("CLI receipt sanitizes captured lane failures (silent=%j)", (silent) => {
    const proc = Bun.spawnSync([
      process.execPath, import.meta.dir + "/jury_panel.ts",
      "--rubric", "hallucination", "--artifact", "abc", ...(silent ? ["--silent"] : []),
    ], {
      env: { ...process.env, PATH: "", CO_DIALECTIC_ENV: "/nonexistent-config",
        JUDGE_PANEL_CODEX_BIN: "/no-such-directory/secret/codex" },
      stdout: "pipe", stderr: "pipe",
    });
    expect(proc.exitCode).toBe(EXIT_NOT_REVIEWED);
    const output = proc.stdout.toString() + proc.stderr.toString();
    // The privacy property is that THIS machine's home never appears. Fixture
    // names like "no-such-directory" are not anybody's secret.
    if (process.env.HOME && process.env.HOME.length > 1) expect(output).not.toContain(process.env.HOME);
    const emitted = JSON.parse(proc.stdout.toString(), (_key, value) => {
        if (typeof value === "string" && process.env.HOME && process.env.HOME.length > 1)
          expect(value).not.toContain(process.env.HOME);
      return value;
    });
    expect(emitted.cascade.confidence_tier).toBe("n/a");
    expect(emitted.artifact.sha256).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(emitted.cross_family.degraded).toBe(true);
  });

  // XOS-474 regression: an earlier cut suppressed every line containing "/" or "\\",
  // which replaced 3 of these 5 real flags (captured from four live jury runs) with a
  // placeholder. A code-review jury that cannot name a file is not a code-review jury.
  test("redaction preserves relative paths, line refs and URLs in juror prose", () => {
    const realFlags = [
      "handler.ts:53-57 executes() accepts 'sh rules/x/handler.ts'",
      "hooks/hooks.json:19 selects startup only, excluding resume",
      "supported by https://code.claude.com/docs/en/hooks#pretooluse-decision-control",
      "CHANGELOG.md:8-9 overclaims that every gate was inert",
      "rules/gate-wire-coverage/handler.ts:54-63 accepts an unqualified path",
    ];
    for (const flag of realFlags) expect(redactOutputText(flag)).toBe(flag);
  });

  test("redaction replaces this machine's home by literal value", () => {
    // Assembled, never literal: XOS-393 forbids a literal home path in a tracked file.
    const H = ["", "Users", "fixtureuser"].join("/");
    const env = { HOME: H, USER: "fixtureuser" } as NodeJS.ProcessEnv;
    expect(redactOutputText(`read ${H}/secret/a.diff: ENOENT`, env))
      .toBe("read ~/secret/a.diff: ENOENT");
    // A path after ':' or inside a file:// URL escaped every pattern-based version.
    expect(redactOutputText(`path:${H}/p/a.diff`, env)).toBe("path:~/p/a.diff");
    expect(redactOutputText(`file://${H}/p/a.diff`, env)).toBe("file://~/p/a.diff");
    // The space-bearing path that the pattern version leaked in full.
    expect(redactOutputText(`${H}/My Folder/a.diff`, env)).toBe("~/My Folder/a.diff");
  });

  test("redaction leaves HTML, URL routes and other people's paths untouched", () => {
    const env = { HOME: ["", "Users", "fixtureuser"].join("/"), USER: "fixtureuser" } as NodeJS.ProcessEnv;
    for (const keep of [
      "handler.ts:53-57 accepts 'sh rules/x/handler.ts'",
      "hooks/hooks.json:19 selects startup only",
      "</div> was unbalanced",
      "GET /api/users returned 500",
      "see https://code.claude.com/docs/en/hooks#pretooluse-decision-control",
      ["", "Users", "someoneelse", "private", "a.diff"].join("/"),
    ]) expect(redactOutputText(keep, env)).toBe(keep);
  });


  test("stable: repeated artifact text yields the same SHA-256", () => {
    expect(describeArtifact("abc").sha256).toBe(describeArtifact("abc").sha256);
    expect(describeArtifact("abc").sha256).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  test("sensitive: a one-character change changes SHA-256", () => {
    expect(describeArtifact("abc").sha256).not.toBe(describeArtifact("abd").sha256);
  });

  test("same digest for file and inline input modes; exact whitespace and Unicode preserved", () => {
    const text = "  café 🐟\r\n\n";
    const file = prepareArtifactPrompt("rubric", text, null, "/Users/<user>/reviews/artifact.txt");
    const inline = prepareArtifactPrompt("rubric", text, null, null);
    expect(file.prompt).toBe(inline.prompt);
    expect(file.prompt).toContain(`ARTIFACT:\n\`\`\`\n${text}\n\`\`\``);
    expect(file.artifact.sha256).toBe(inline.artifact.sha256);
    expect(file.artifact.bytes).toBe(15);
    expect(file.artifact.source).toBe("file");
    expect(inline.artifact.source).toBe("inline");
    expect(inline.artifact.path).toBeNull();
    expect(file.artifact.path).toBe("artifact.txt");
    expect(file.artifact.path).not.toContain("/");
    expect(JSON.stringify(file.artifact)).not.toContain("Users");
    expect(describeArtifact(text.trim()).sha256).not.toBe(file.artifact.sha256);
  });

  test("empty input has zero UTF-8 bytes", () => {
    expect(describeArtifact("").bytes).toBe(0);
    expect(describeArtifact("").sha256).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  });

  test("emitted result preserves all ten existing keys, types and order", async () => {
    const text = "  exact\r\n🐟  ";
    const prompts: string[] = [];
    const result = await runCascade("custom", text, "review", null, null,
      "/Users/<user>/reviews/artifact.txt", {
        small: async (prompt) => {
          prompts.push(prompt);
          return [juror("google", "fake-google", "uncertain"), juror("openai", "fake-openai", "pass")];
        },
        tiebreaker: async (prompt) => {
          prompts.push(prompt);
          return juror("google", "fake-tiebreaker", "pass");
        },
      });
    const emitted = JSON.parse(JSON.stringify(result));
    expect(Object.keys(emitted)).toEqual([
      "version", "rubric", "persona", "cascade", "final_verdict", "final_confidence",
      "cross_family", "all_flags", "cost_usd_estimate", "cost_vs_naive_parallel_jury_ratio", "artifact",
    ]);
    for (const key of ["version", "rubric", "final_verdict"]) expect(typeof emitted[key]).toBe("string");
    expect(emitted.persona).toBeNull();
    for (const key of ["cascade", "cross_family"]) {
      expect(typeof emitted[key]).toBe("object");
      expect(emitted[key]).not.toBeNull();
      expect(Array.isArray(emitted[key])).toBe(false);
    }
    expect(Array.isArray(emitted.all_flags)).toBe(true);
    for (const key of ["final_confidence", "cost_usd_estimate", "cost_vs_naive_parallel_jury_ratio"]) expect(typeof emitted[key]).toBe("number");
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toBe(prompts[1]);
    expect(prompts[0]).toContain(`ARTIFACT:\n\`\`\`\n${text}\n\`\`\``);
    expect(emitted.artifact).toEqual({
      sha256: "86daee355a0f2a3b7e8fa47949068a93431dd13e4245895799c0a2bf364d7e62",
      bytes: 15, source: "file", path: "artifact.txt",
    });
    expect(JSON.stringify(emitted)).not.toContain("/Users/");
  });
});

// XOS-474 regression — the own-goal. An earlier cut replaced the literal $USER in every
// emitted string, so a 4-hex-char username altered artifact.sha256, USER=pass rewrote
// final_verdict to "<user>", and USER=user mangled "GET /api/users". The digest this
// feature exists to provide was corrupted by its own redactor. Contract values must emit
// byte-exact regardless of who is logged in; only free-text keys are redacted.
describe("XOS-474: emission never corrupts contract values", () => {
  const ABC_SHA = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
  const payload = (home: string) => ({
    artifact: { sha256: ABC_SHA, source: "file", path: "a.diff" },
    final_verdict: "pass",
    rubric: "custom",
    error: `ENOENT '${home}/secret/a.diff'`,
    all_flags: ["hooks/hooks.json:19 selects startup only", "</div> unbalanced", "GET /api/users 500"],
  });

  for (const user of ["ba78", "pass", "user", "mark", "root", "a"]) {
    test(`contract survives USER=${user}`, () => {
      const home = ["", "Users", user].join("/");
      const e = JSON.parse(serializeOutput(payload(home), false, { HOME: home, USER: user } as NodeJS.ProcessEnv));
      expect(e.artifact.sha256).toBe(ABC_SHA);
      expect(e.final_verdict).toBe("pass");
      expect(e.rubric).toBe("custom");
      expect(e.artifact.source).toBe("file");
      // free text IS redacted, and only there
      expect(e.error).toBe("ENOENT '~/secret/a.diff'");
      expect(e.all_flags).toEqual(payload(home).all_flags);
    });
  }

  test("an unusable HOME disables redaction rather than mangling output", () => {
    for (const home of ["", "/", "C:\\"]) {
      const text = "GET /api/users 500";
      expect(redactOutputText(text, { HOME: home, USER: "x" } as NodeJS.ProcessEnv)).toBe(text);
    }
  });

  test("an empty HOME falls through to USERPROFILE", () => {
    const home = ["", "Users", "winuser"].join("/");
    expect(redactOutputText(`read ${home}/a.diff`, { HOME: "", USERPROFILE: home } as NodeJS.ProcessEnv))
      .toBe("read ~/a.diff");
  });
});
