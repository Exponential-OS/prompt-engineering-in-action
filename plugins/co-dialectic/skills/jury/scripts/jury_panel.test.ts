process.env.JURY_OPENROUTER_RETRY_DELAY_MS = "1"; // keep 429-retry tests fast
process.env.JURY_ROUTER_ORDER = "none"; // hermetic: tests must never reach the real router lanes configured on this machine
import { describe, expect, test, spyOn } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  describeArtifact,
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
  openRouterFamily,
  isFreeOpenRouterModel,
  groupFreeOpenRouterModels,
  groupPaidOpenRouterModels,
  createOpenRouterDiscovery,
  resolveOpenRouterKey,
  runOpenRouter,
  createSmallPanelRunner,
  createTiebreakerRunner,
  selectTiebreakerCandidate,
  pickSmallPanelCandidates,
  TIEBREAKER_FREE_PREFERENCES,
  TIEBREAKER_PAID_PREFERENCES,
  shouldRunShadowCompare,
  getShadowCompareRate,
  type OpenRouterCandidate,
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

function freeModel(id: string, extra: Partial<OpenRouterCandidate> = {}): OpenRouterCandidate {
  return { id, pricing: { prompt: "0", completion: "0" }, ...extra };
}

function zdrEndpoint(model_id: string, tag = "host/us", safety_retention: unknown = false) {
  return { model_id, tag, safety_retention };
}

const modelsUrl = "https://openrouter.ai/api/v1/models?zdr=true";
const endpointsUrl = "https://openrouter.ai/api/v1/endpoints/zdr";

describe("OpenRouter discovery and policy boundary", () => {
  test("explicit family, then author, outrank the slug prefix; family names normalize", () => {
    expect(openRouterFamily(freeModel("host/model", { family: " Lab-A ", author: "lab-b" }))).toBe("lab-a");
    expect(openRouterFamily(freeModel("host/model", { author: "lab-b" }))).toBe("lab-b");
    expect(openRouterFamily(freeModel("NVIDIA/model:free"))).toBe("nvidia");
    expect(openRouterFamily(freeModel("model", { family: "lab-a" }))).toBe("lab-a");
    expect(openRouterFamily(freeModel("lab/model", { family: " ", author: null }))).toBe("lab");
  });

  test("unknown family and router aliases cannot become a second juror family", () => {
    for (const id of ["orphan:free", "/orphan:free", "lab/", "openrouter/free"]) {
      const result = groupFreeOpenRouterModels([freeModel("lab/one"), freeModel(id)], [zdrEndpoint("lab/one")]);
      expect(result.reachable).toBe(false);
      expect(result.excluded).toContainEqual({ model: id, reason: "unknown_family" });
      expect(result.down_lane?.reason).toContain("need 2");
    }
  });

  test("same-family variants never satisfy two-family discovery; grouping is pure", () => {
    const input = [freeModel("lab/one"), freeModel("lab/two")];
    const before = structuredClone(input);
    const result = groupFreeOpenRouterModels(input, input.map(({ id }) => zdrEndpoint(id)));
    expect(Object.keys(result.byFamily)).toEqual(["lab"]);
    expect(result.byFamily.lab).toHaveLength(2);
    expect(result.reachable).toBe(false);
    expect(input).toEqual(before);
    const threeModels = [...input, freeModel("other/three")];
    const healthy = groupFreeOpenRouterModels(threeModels, threeModels.map(({ id }) => zdrEndpoint(id)));
    expect(healthy.reachable).toBe(true);
    expect(healthy.down_lane).toBeNull();
  });

  test("free suffix or verified zero cost, never missing/malformed rates or request fees", () => {
    expect(isFreeOpenRouterModel({ id: "lab/one:free" })).toBe(true);
    expect(isFreeOpenRouterModel(freeModel("lab/one"))).toBe(true);
    for (const pricing of [undefined, {}, { prompt: "", completion: "0" },
      { prompt: null, completion: "0" }, { prompt: "0", completion: "0.1" },
      { prompt: "0", completion: "0", request: "1" }]) {
      expect(isFreeOpenRouterModel({ id: "lab/one", pricing })).toBe(false);
    }
  });

  test("Safety Retention, unknown policy, and unmatched model variants fail closed", () => {
    const models = ["lab/one", "other/two", "other/three", "other/four", "other/five:free"].map((id) => freeModel(id));
    const result = groupFreeOpenRouterModels(models, [
      zdrEndpoint("lab/one"),
      zdrEndpoint("other/two", "host/us", true),
      zdrEndpoint("other/three", "host/us", "false"),
      { model_id: "other/four", tag: "host/us" },
      zdrEndpoint("other/five"),
    ]);
    expect(result.reachable).toBe(false);
    expect(Object.keys(result.byFamily)).toEqual(["lab"]);
    expect(result.excluded).toEqual(models.slice(1).map(({ id }) => ({ model: id, reason: "privacy_exclusion" })));
    expect(result.down_lane?.reason).toContain("privacy exclusion");
  });

  test("live model rows without policy fields are eligible when strict ZDR endpoints corroborate them", async () => {
    const discover = createOpenRouterDiscovery({ fetch: async (url) => {
      if (url === modelsUrl) return Response.json({ data: [
        freeModel("scaledown/chat:free"), freeModel("z-ai/glm-5.3:free"), freeModel("nvidia/nemotron-3.5-lightning:free"),
        { id: "qwen/paid", pricing: { prompt: "0.1", completion: "0.2" } },
      ], links: { next: null }, total_count: 4 });
      expect(url).toBe(endpointsUrl);
      return Response.json({ data: [
        zdrEndpoint("scaledown/chat:free", "scaledown/us"),
        zdrEndpoint("z-ai/glm-5.3:free", "decart/fp4"),
        zdrEndpoint("qwen/paid"),
      ] });
    } });
    const result = await discover();
    expect(result.reachable).toBe(true);
    expect(result.byFamily.scaledown?.[0]?.id).toBe("scaledown/chat:free");
    expect(result.byFamily["z-ai"]?.[0]?.id).toBe("z-ai/glm-5.3:free");
    expect(result.excluded).toEqual([{ model: "nvidia/nemotron-3.5-lightning:free", reason: "privacy_exclusion" }]);
  });
});

describe("OpenRouter per-process discovery cache", () => {
  test("coalesces concurrent discovery and expires exactly at the configured TTL", async () => {
    let now = 0;
    let calls = 0;
    const discover = createOpenRouterDiscovery({ now: () => now,
      env: { JURY_OPENROUTER_DISCOVERY_TTL_S: "2" },
      fetch: async (url) => {
        if (url === modelsUrl) {
          calls++;
          return Response.json({ data: [freeModel("one/model"), freeModel("two/model")] });
        }
        expect(url).toBe(endpointsUrl);
        return Response.json({ data: [zdrEndpoint("one/model"), zdrEndpoint("two/model")] });
      },
    });
    const [a, b] = await Promise.all([discover(), discover()]);
    expect(calls).toBe(1);
    expect(a).toEqual(b);
    expect(a.reachable).toBe(true);
    a.byFamily = {}; // Callers cannot corrupt the stored catalog.
    now = 1999;
    expect((await discover()).reachable).toBe(true);
    expect(Object.keys((await discover()).byFamily)).toHaveLength(2);
    expect(calls).toBe(1);
    now = 2000;
    await discover();
    expect(calls).toBe(2);
  });

  test.each([undefined, "bad", "-1", "Infinity"])("default 300-second TTL also bounds cached failures (%s)", async (ttl) => {
    let now = 0;
    let calls = 0;
    const discover = createOpenRouterDiscovery({ now: () => now,
      env: { JURY_OPENROUTER_DISCOVERY_TTL_S: ttl },
      fetch: async (url) => { if (url === modelsUrl) calls++; return new Response("unavailable", { status: 503 }); },
    });
    expect((await discover()).down_lane?.reason).toContain("503");
    now = 299999;
    await discover();
    expect(calls).toBe(1);
    now = 300000;
    await discover();
    expect(calls).toBe(2);
  });

  test("zero TTL disables reuse, malformed responses report failure", async () => {
    let calls = 0;
    const discover = createOpenRouterDiscovery({ env: { JURY_OPENROUTER_DISCOVERY_TTL_S: "0" },
      fetch: async (url) => { if (url === modelsUrl) calls++; return Response.json({ models: [] }); },
    });
    expect((await discover()).down_lane?.reason).toContain("data array");
    await discover();
    expect(calls).toBe(2);
  });
});

describe("OpenRouter credentials and juror contract", () => {
  test("key precedence and optional workspace file (including missing file)", () => {
    const directory = mkdtempSync(join(tmpdir(), "jury-openrouter-env-"));
    const path = join(directory, ".env");
    try {
      writeFileSync(path, 'OPENROUTER_API_KEY="workspace-key"\n');
      const env = { OPENROUTER_API_KEY: "process-key", CYBORG_WORKSPACE_ENV: path };
      expect(resolveOpenRouterKey(env, { OPENROUTER_API_KEY: "plugin-key" })).toBe("process-key");
      expect(resolveOpenRouterKey({ ...env, OPENROUTER_API_KEY: undefined }, { OPENROUTER_API_KEY: "plugin-key" })).toBe("plugin-key");
      expect(resolveOpenRouterKey({ CYBORG_WORKSPACE_ENV: path }, {})).toBe("workspace-key");
      expect(resolveOpenRouterKey({ CYBORG_WORKSPACE_ENV: join(directory, "absent") }, {})).toBeUndefined();
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  test("authenticated completion preserves explicit family and actual token usage; policy cannot be overridden", async () => {
    const result = await runOpenRouter(freeModel("host/model", { author: "lab" }), "review", {
      key: "fixture-key",
      fetch: async (url, init) => {
        if (url === endpointsUrl) return Response.json({ data: [
          zdrEndpoint("host/model", "host"),
          zdrEndpoint("host/model", "host/us"),
          zdrEndpoint("host/model", "host/us/priority", true),
          zdrEndpoint("host/model", "host/eu"),
          zdrEndpoint("host/model", "different/us", true),
        ] });
        expect(url).toBe("https://openrouter.ai/api/v1/chat/completions");
        expect(init.method).toBe("POST");
        expect(new Headers(init.headers).get("Authorization")).toBe("Bearer fixture-key");
        expect(JSON.parse(String(init.body))).toEqual({ model: "host/model",
          messages: [{ role: "user", content: "review" }], stream: false,
          provider: { zdr: true, only: ["host/eu"], allow_fallbacks: false } });
        return Response.json({ choices: [{ message: { content: '{"verdict":"pass","confidence":91,"flags":[]}' } }],
          usage: { prompt_tokens: 12, completion_tokens: 9 } });
      },
    });
    expect(result).toMatchObject({ model: "host/model", family: "lab", verdict: "pass", confidence: 91,
      tokens_in: 12, tokens_out: 9, error: null, flags: [] });
    expect(result.latency_ms).toBeGreaterThanOrEqual(0);
    expect(result.raw_response).toContain('"verdict":"pass"');
  });

  test.each([false, true])("rejects missing strict ZDR evidence before transmitting a prompt (string: %s)", async (asString) => {
    let posts = 0;
    const id = "lab/paid-model";
    const result = await runOpenRouter(asString ? id : { id }, "private", {
      key: "fixture-key", fetch: async (url, init) => {
        if (init.method === "POST") posts++;
        expect(url).toBe(endpointsUrl);
        expect(init.body).toBeUndefined();
        return Response.json({ data: [zdrEndpoint(id, "host/us", true), zdrEndpoint(id, "host/us")] });
      },
    });
    expect(posts).toBe(0);
    expect(result.flags).toContain("OPENROUTER_PRIVACY_EXCLUSION");
  });

  test("malformed endpoint catalog blocks the prompt", async () => {
    let posts = 0;
    const result = await runOpenRouter("lab/model", "private", {
      key: "fixture-key", fetch: async (_url, init) => {
        if (init.method === "POST") posts++;
        return Response.json({ data: [zdrEndpoint("lab/model"), { model_id: "lab/model", safety_retention: true }] });
      },
    });
    expect(posts).toBe(0);
    expect(result.error).toContain("invalid endpoint");
  });

  test.each([401, 429, 503])("HTTP %i is an unreachable juror without leaking the error body", async (status) => {
    const result = await runOpenRouter("lab/model:free", "private", { key: "fixture-key",
      fetch: async (url) => url === endpointsUrl
        ? Response.json({ data: [zdrEndpoint("lab/model:free")] })
        : new Response("secret echoed body", { status }),
    });
    expect(result.verdict).toBe("error");
    expect(result.error).toContain(String(status));
    expect(result.family).toBe("lab");
    expect(JSON.stringify(result)).not.toContain("secret echoed body");
  });

  test("missing credentials and unknown family make no network call", async () => {
    let calls = 0;
    const fetch = async () => { calls++; return Response.json({}); };
    expect((await runOpenRouter("lab/model", "review", { key: "", fetch })).flags).toContain("OPENROUTER_NOT_CONFIGURED");
    expect((await runOpenRouter("orphan", "review", { key: "fixture-key", fetch })).flags).toContain("OPENROUTER_UNKNOWN_FAMILY");
    expect(calls).toBe(0);
  });

  test("network failure, invalid JSON, API error and missing completion all return error jurors", async () => {
    for (const fetch of [
      async (): Promise<Response> => { throw new Error("private transport detail"); },
      async () => new Response("invalid json"),
      async () => Response.json({ error: { message: "private provider detail" } }),
      async () => Response.json({ choices: [] }),
    ]) {
      const result = await runOpenRouter("lab/model", "review", { key: "fixture-key",
        fetch: (url) => url === endpointsUrl ? Promise.resolve(Response.json({ data: [zdrEndpoint("lab/model")] })) : fetch(),
      });
      expect(result.verdict).toBe("error");
      expect(result.confidence).toBe(0);
      expect(result.error).not.toBeNull();
      expect(JSON.stringify(result)).not.toContain("private");
    }
  });

  test.each([
    ["catalog", "fetch"], ["catalog", "body"], ["completion", "fetch"], ["completion", "body"],
  ])("slow %s %s aborts within the shared lane timeout", async (stage, phase) => {
    const realSetTimeout = globalThis.setTimeout;
    const delays: number[] = [];
    let now = 0;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    const timer = spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void, delay: number) => {
      delays.push(delay);
      return realSetTimeout(callback, 5);
    }) as typeof setTimeout);
    let signal: AbortSignal | null | undefined;
    let completionCalls = 0;
    try {
      const result = await runOpenRouter("lab/model:free", "review", { key: "fixture-key",
        fetch: async (url, init) => {
          if (url === endpointsUrl && stage === "completion") {
            now += 25;
            return Response.json({ data: [zdrEndpoint("lab/model:free")] });
          }
          if (url !== endpointsUrl) completionCalls++;
          signal = init.signal;
          if (phase === "fetch") return new Promise<Response>(() => {});
          return new Response(new ReadableStream({ start() {} }));
        },
      });
      expect(result.verdict).toBe("timeout");
      expect(result.flags).toContain("OPENROUTER_TIMEOUT");
      expect(result.confidence).toBe(0);
      expect(signal?.aborted).toBe(true);
      const budget = Number(result.error?.match(/after (\d+)s/)?.[1]) * 1000;
      expect(budget).toBeGreaterThan(25);
      expect(delays).toEqual(stage === "completion" ? [budget, budget - 25] : [budget]);
      expect(completionCalls).toBe(stage === "completion" ? 1 : 0);
    } finally {
      timer.mockRestore();
      clock.mockRestore();
    }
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
    const tmp = mkdtempSync(join(tmpdir(), "jury-cli-san-"));
    try {
      const proc = Bun.spawnSync([
        process.execPath, import.meta.dir + "/jury_panel.ts",
        "--rubric", "hallucination", "--artifact", "abc", ...(silent ? ["--silent"] : []),
      ], {
        env: { ...process.env, PATH: "", CO_DIALECTIC_ENV: "/nonexistent-config",
          CYBORG_WORKSPACE_ENV: "/nonexistent-workspace-env",
          OPENROUTER_API_KEY: "",
          JURY_QUALITY_LOG: join(tmp, "quality.jsonl"),
          JURY_SHADOW_COMPARE_RATE: "0",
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
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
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
    const tmp = mkdtempSync(join(tmpdir(), "jury-keys-"));
    try {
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
        }, { qualityLogPath: join(tmp, "quality.jsonl"), shadowCompareRate: 0 });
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
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// XOS-474 regression — the own-goal. An earlier cut replaced the literal $USER in every
// emitted string, so a 4-hex-char username altered artifact.sha256, USER=pass rewrote
// final_verdict to "<user>", and USER=user mangled "GET /api/users". The digest this
// feature exists to provide was corrupted by its own redactor. Contract values must emit
// byte-exact regardless of who is logged in; only free-text keys are redacted.
// XOS-474: the generic string redactor was PULLED after a cross-family jury found a
// distinct defect in each of four rounds (see serializeOutput's comment). What remains
// is structural: a known path is reduced where we control the emission, and no
// arbitrary string is ever rewritten. These assert that, not a scrubbing policy.
describe("XOS-474: privacy is structural, emission is byte-exact", () => {
  const ABC_SHA = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

  test("serializeOutput never rewrites any string", () => {
    const payload = {
      artifact: { sha256: ABC_SHA, source: "file", path: "a.diff" },
      final_verdict: "pass",
      rubric: "custom",
      all_flags: ["hooks/hooks.json:19 selects startup only", "</div> unbalanced", "GET /api/users 500"],
      error: "ENOENT reading a.diff",
    };
    expect(JSON.parse(serializeOutput(payload))).toEqual(payload);
  });

  test("the artifact path field carries a basename, never a directory", () => {
    const deep = ["", "a", "b", "c", "secret.diff"].join("/");
    const rec = describeArtifact("x", deep);
    expect(rec.path).toBe("secret.diff");
    expect(rec.path).not.toContain("/");
  });

  test("a --artifact-file read error reports a basename and an error code", () => {
    const missing = join(tmpdir(), "xos474-absent-dir", "secret", "a.diff");
    const proc = Bun.spawnSync([
      process.execPath, import.meta.dir + "/jury_panel.ts",
      "--rubric", "hallucination", "--artifact-file", missing,
    ], { stdout: "pipe", stderr: "pipe" });
    expect(proc.exitCode).toBe(2);
    const out = proc.stdout.toString() + proc.stderr.toString();
    // The OS message embeds the full absolute path; we must not echo it.
    expect(out).not.toContain(missing);
    expect(out).not.toContain("xos474-absent-dir");
    expect(out).toContain("a.diff");
    expect(out).toContain("ENOENT");
  });
});

// ── XOS-521 Stage B: OpenRouter default lane, tiered tiebreaker, telemetry, shadow compare ──

describe("XOS-521 Stage B: OpenRouter default cascade", () => {
  test("AC1: OPENROUTER_API_KEY unset uses agy+codex and never touches OpenRouter", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "jury-ac1-"));
    try {
      let discoverCalls = 0;
      let openRouterCalls = 0;
      let googleCalls = 0;
      let codexCalls = 0;
      const small = createSmallPanelRunner({
        key: "",
        discover: async () => { discoverCalls++; return { reachable: false, byFamily: {}, excluded: [], down_lane: null }; },
        runOpenRouterFn: async () => { openRouterCalls++; return juror("scaledown", "m", "pass"); },
        runGoogleFn: async () => { googleCalls++; return juror("google", "gemini-flash", "pass"); },
        runCodexFn: async () => { codexCalls++; return juror("openai", "gpt-5.4", "pass"); },
      });
      const tiebreaker = createTiebreakerRunner({ key: "" });
      const res = await runCascade("hallucination", "test", null, null, null, null,
        { small, tiebreaker }, { qualityLogPath: join(tmp, "q.jsonl"), shadowCompareRate: 0 });
      expect(discoverCalls).toBe(0);
      expect(openRouterCalls).toBe(0);
      expect(googleCalls).toBe(1);
      expect(codexCalls).toBe(1);
      expect(res.cascade.panel_source).toBe("agy-codex-fallback");
      expect(res.cross_family.distinct_families_returned).toBe(2);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("AC2 & AC4: OPENROUTER_API_KEY set with 2 reachable free families skips agy/codex and reports real families at $0", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "jury-ac2-"));
    try {
      let googleCalls = 0;
      let codexCalls = 0;
      const discover = async () => ({
        reachable: true,
        byFamily: {
          scaledown: [freeModel("scaledown/toolcall-fast:free")],
          "z-ai": [freeModel("z-ai/glm-5.3:free")],
        },
        paidByFamily: {},
        excluded: [],
        down_lane: null,
      });
      const small = createSmallPanelRunner({
        key: "or-key",
        discover,
        runOpenRouterFn: async (m) => {
          const id = typeof m === "string" ? m : m.id;
          const fam = id.split("/")[0]!;
          return juror(fam, id, "pass", { confidence: 92, tokens_in: 500, tokens_out: 40 });
        },
        runGoogleFn: async () => { googleCalls++; return juror("google", "gemini-flash", "pass"); },
        runCodexFn: async () => { codexCalls++; return juror("openai", "gpt-5.4", "pass"); },
      });
      const tiebreaker = createTiebreakerRunner({ key: "or-key", discover });
      const res = await runCascade("hallucination", "test", null, null, null, null,
        { small, tiebreaker }, { qualityLogPath: join(tmp, "q.jsonl"), shadowCompareRate: 0 });
      expect(googleCalls).toBe(0);
      expect(codexCalls).toBe(0);
      expect(res.cascade.panel_source).toBe("openrouter-default");
      expect(res.cascade.stage_1_small_fish.map((j) => j.family)).toEqual(["scaledown", "z-ai"]);
      expect(res.cross_family.distinct_families_returned).toBe(2);
      expect(res.cost_usd_estimate).toBe(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("AC5 & AC11: OpenRouter unreachable or privacy exclusion (<2 families) falls back to agy+codex with down_lane reason", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "jury-ac5-"));
    try {
      const privacyDiscovery = groupFreeOpenRouterModels(
        [freeModel("scaledown/toolcall-fast:free"), freeModel("z-ai/glm-5.3:free")],
        [zdrEndpoint("scaledown/toolcall-fast:free"), zdrEndpoint("z-ai/glm-5.3:free", "host/us", true)],
      );
      expect(privacyDiscovery.reachable).toBe(false);
      expect(privacyDiscovery.down_lane?.reason).toContain("privacy exclusion");

      const small = createSmallPanelRunner({
        key: "bad-key",
        discover: async () => privacyDiscovery,
        runGoogleFn: async () => juror("google", "gemini-flash", "pass"),
        runCodexFn: async () => juror("openai", "gpt-5.4", "pass"),
      });
      const tiebreaker = createTiebreakerRunner({ key: "bad-key" });
      const res = await runCascade("hallucination", "test", null, null, null, null,
        { small, tiebreaker }, { qualityLogPath: join(tmp, "q.jsonl"), shadowCompareRate: 0 });
      expect(res.cascade.panel_source).toBe("agy-codex-fallback");
      expect(res.cross_family.distinct_families_returned).toBe(2);
      expect(res.cross_family.degraded).toBe(false);
      expect(res.cross_family.down_lanes.some((d) => d.family === "openrouter" && d.reason.includes("privacy exclusion"))).toBe(true);
      expect(res.all_flags.some((f) => f.startsWith("OPENROUTER_FALLBACK:") && f.includes("privacy exclusion"))).toBe(true);

      // Invocation-time failure (e.g. HTTP 401 invalid key) also falls back to agy+codex
      const smallInvFail = createSmallPanelRunner({
        key: "invalid-key",
        discover: async () => ({
          reachable: true,
          byFamily: { scaledown: [freeModel("scaledown/toolcall-fast:free")], "z-ai": [freeModel("z-ai/glm-5.3:free")] },
          excluded: [],
          down_lane: null,
        }),
        runOpenRouterFn: async (m) => juror("scaledown", typeof m === "string" ? m : m.id, "error", { error: "OpenRouter HTTP 401" }),
        runGoogleFn: async () => juror("google", "gemini-flash", "pass"),
        runCodexFn: async () => juror("openai", "gpt-5.4", "pass"),
      });
      const res2 = await runCascade("hallucination", "test", null, null, null, null,
        { small: smallInvFail, tiebreaker }, { qualityLogPath: join(tmp, "q.jsonl"), shadowCompareRate: 0 });
      expect(res2.cascade.panel_source).toBe("agy-codex-fallback");
      expect(res2.all_flags.some((f) => f.includes("401"))).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("AC6: Tiebreaker prefers free family-distinct model and reports $0", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "jury-ac6-"));
    try {
      const discover = async () => ({
        reachable: true,
        byFamily: {
          scaledown: [freeModel("scaledown/toolcall-fast:free")],
          "z-ai": [freeModel("z-ai/glm-5.3:free")],
          nvidia: [freeModel("nvidia/nemotron-fast:free")],
        },
        paidByFamily: {
          anthropic: [{ id: "anthropic/claude-haiku-5.5", pricing: { prompt: "0.0000001", completion: "0.0000005" } }],
        },
        excluded: [],
        down_lane: null,
      });
      const small = createSmallPanelRunner({
        key: "or-key",
        discover,
        runOpenRouterFn: async (m) => {
          const id = typeof m === "string" ? m : m.id;
          return juror(id.split("/")[0]!, id, id.startsWith("scaledown") ? "pass" : "fail", { confidence: 90 });
        },
      });
      const tiebreaker = createTiebreakerRunner({
        key: "or-key",
        discover,
        runOpenRouterFn: async (m) => {
          const id = typeof m === "string" ? m : m.id;
          return juror(id.split("/")[0]!, id, "pass", { confidence: 88 });
        },
      });
      const res = await runCascade("hallucination", "test", null, null, null, null,
        { small, tiebreaker }, { qualityLogPath: join(tmp, "q.jsonl"), shadowCompareRate: 0 });
      expect(res.cascade.escalated).toBe(true);
      expect(res.cascade.stage_2_tiebreaker?.family).toBe("nvidia");
      expect(res.cascade.tiebreaker_tier).toBe("openrouter-free");
      expect(res.cost_usd_estimate).toBe(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("AC7: When no free model is family-distinct, tiebreaker falls through to paid OpenRouter model with non-zero cost", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "jury-ac7-"));
    try {
      const discover = async () => ({
        reachable: true,
        byFamily: {
          scaledown: [freeModel("scaledown/toolcall-fast:free")],
          "z-ai": [freeModel("z-ai/glm-5.3:free")],
        },
        paidByFamily: {
          anthropic: [{ id: "anthropic/claude-haiku-5.5", pricing: { prompt: "0.0001", completion: "0.0005" } }],
        },
        excluded: [],
        down_lane: null,
      });
      const small = createSmallPanelRunner({
        key: "or-key",
        discover,
        runOpenRouterFn: async (m) => {
          const id = typeof m === "string" ? m : m.id;
          return juror(id.split("/")[0]!, id, id.startsWith("scaledown") ? "pass" : "fail", { confidence: 90 });
        },
      });
      const tiebreaker = createTiebreakerRunner({
        key: "or-key",
        discover,
        runOpenRouterFn: async (m) => {
          const id = typeof m === "string" ? m : m.id;
          return juror(id.split("/")[0]!, id, "fail", { confidence: 92, tokens_in: 1000, tokens_out: 100 });
        },
      });
      const res = await runCascade("hallucination", "test", null, null, null, null,
        { small, tiebreaker }, { qualityLogPath: join(tmp, "q.jsonl"), shadowCompareRate: 0 });
      expect(res.cascade.tiebreaker_tier).toBe("openrouter-paid");
      expect(res.cascade.stage_2_tiebreaker?.model).toBe("anthropic/claude-haiku-5.5");
      expect(["scaledown", "z-ai"]).not.toContain(res.cascade.stage_2_tiebreaker?.family);
      expect(res.cost_usd_estimate).toBeGreaterThan(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("AC8 & AC12: Paid tiebreaker enforces strict ZDR; when no family-distinct ZDR candidate exists, falls through to agy/codex", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "jury-ac8-"));
    try {
      // Only paid family-distinct candidate has safety_retention: true -> excluded by groupPaidOpenRouterModels
      const paidByFamily = groupPaidOpenRouterModels(
        [{ id: "anthropic/claude-haiku-5.5", pricing: { prompt: "0.0001", completion: "0.0005" } }],
        [zdrEndpoint("anthropic/claude-haiku-5.5", "anthropic/us", true)],
      );
      expect(Object.keys(paidByFamily)).toEqual([]);

      const discover = async () => ({
        reachable: true,
        byFamily: {
          scaledown: [freeModel("scaledown/toolcall-fast:free")],
          "z-ai": [freeModel("z-ai/glm-5.3:free")],
        },
        paidByFamily,
        excluded: [],
        down_lane: null,
      });
      const small = createSmallPanelRunner({
        key: "or-key",
        discover,
        runOpenRouterFn: async (m) => {
          const id = typeof m === "string" ? m : m.id;
          return juror(id.split("/")[0]!, id, id.startsWith("scaledown") ? "pass" : "fail", { confidence: 90 });
        },
      });
      const tiebreaker = createTiebreakerRunner({
        key: "or-key",
        discover,
        runGoogleFn: async () => juror("google", "gemini-pro", "pass", { confidence: 91 }),
      });
      const res = await runCascade("hallucination", "test", null, null, null, null,
        { small, tiebreaker }, { qualityLogPath: join(tmp, "q.jsonl"), shadowCompareRate: 0 });
      expect(res.cascade.tiebreaker_tier).toBe("agy-codex-fallback");
      expect(res.cascade.stage_2_tiebreaker?.family).toBe("google");
      expect(res.all_flags).toContain("TIEBREAKER_TIER:agy-codex-fallback");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("a CLI lane the detector reports down is skipped, not spawned, and the failure names why", async () => {
    let codexCalls = 0;
    let googleCalls = 0;
    const tiebreaker = createTiebreakerRunner({
      key: "",
      runGoogleFn: async () => { googleCalls++; return juror("google", "gemini-pro", "pass"); },
      runCodexFn: async () => { codexCalls++; return juror("openai", "gpt", "pass"); },
      cliReachable: async (family) => family === "openai"
        ? { reachable: false, reason: "Not logged in. Run `codex login`" }
        : { reachable: true },
    });
    // google already judged stage 1; codex is down, so it is never spawned. Only one family is left, so
    // the last tier (cascading escalation) re-asks google with its most capable model.
    const res = await tiebreaker("review", undefined, { excludeFamilies: ["google"] });
    expect(codexCalls).toBe(0);
    expect(googleCalls).toBe(1);
    expect(res.verdict).toBe("pass");
    // If even the escalation fails, nothing is hidden: the down lane is named in the error.
    const failing = createTiebreakerRunner({
      key: "",
      runGoogleFn: async () => juror("google", "gemini-pro", "error"),
      runCodexFn: async () => { codexCalls++; return juror("openai", "gpt", "pass"); },
      cliReachable: async (family) => family === "openai"
        ? { reachable: false, reason: "Not logged in. Run `codex login`" } : { reachable: true },
    });
    const dead = await failing("review", undefined, { excludeFamilies: ["google"] });
    expect(codexCalls).toBe(0);
    expect(dead.verdict).toBe("error");
    expect(dead.error ?? "").toContain("openai: Not logged in");
    googleCalls = 0;
    // With nothing excluded, the live lane still runs ahead of the down one.
    const live = await tiebreaker("review");
    expect(live.verdict).toBe("pass");
    expect(live.family).toBe("google");
    expect(codexCalls).toBe(0);
  });

  test("AC9: Preference-list selection favors latency-first curated order over context window or discovery order", () => {
    const byFamily: Record<string, OpenRouterCandidate[]> = {
      slowbig: [{ id: "slowbig/giant-1m-ctx", pricing: { prompt: "0.00001", completion: "0.00002" } }],
      anthropic: [{ id: "anthropic/claude-haiku-5.5", pricing: { prompt: "0.0000001", completion: "0.0000005" } }],
      openai: [{ id: "openai/gpt-6-luna", pricing: { prompt: "0.0000001", completion: "0.0000005" } }],
    };
    const pick = selectTiebreakerCandidate(byFamily, ["scaledown", "z-ai"], TIEBREAKER_PAID_PREFERENCES);
    expect(pick?.candidate.id).toBe("anthropic/claude-haiku-5.5");
    expect(pick?.curatedMiss).toBe(false);
  });

  test("AC13: Stale curated tiebreaker list degrades within its own tier (free -> free), never skips to paid or agy/codex", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "jury-ac13-"));
    try {
      const discover = async () => ({
        reachable: true,
        byFamily: {
          scaledown: [freeModel("scaledown/toolcall-fast:free")],
          "z-ai": [freeModel("z-ai/glm-5.3:free")],
          newlab: [freeModel("newlab/unlisted-fast:free")],
        },
        paidByFamily: {
          anthropic: [{ id: "anthropic/claude-haiku-5.5", pricing: { prompt: "0.0001", completion: "0.0005" } }],
        },
        excluded: [],
        down_lane: null,
      });
      const small = createSmallPanelRunner({
        key: "or-key",
        discover,
        runOpenRouterFn: async (m) => {
          const id = typeof m === "string" ? m : m.id;
          return juror(id.split("/")[0]!, id, id.startsWith("scaledown") ? "pass" : "fail", { confidence: 90 });
        },
      });
      const tiebreaker = createTiebreakerRunner({
        key: "or-key",
        discover,
        runOpenRouterFn: async (m) => {
          const id = typeof m === "string" ? m : m.id;
          return juror(id.split("/")[0]!, id, "pass", { confidence: 88 });
        },
      });
      const res = await runCascade("hallucination", "test", null, null, null, null,
        { small, tiebreaker }, { qualityLogPath: join(tmp, "q.jsonl"), shadowCompareRate: 0 });
      expect(res.cascade.tiebreaker_tier).toBe("openrouter-free");
      expect(res.cascade.stage_2_tiebreaker?.model).toBe("newlab/unlisted-fast:free");
      expect(res.all_flags).toContain("TIEBREAKER_CURATED_LIST_MISSED:free");
      expect(res.cost_usd_estimate).toBe(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("AC14: Aggregation and computeFinalVerdict behave identically for OpenRouter-default and agy/codex-fallback", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "jury-ac14-"));
    try {
      const orRes = await runCascade("hallucination", "x", null, null, null, null, {
        small: async () => [juror("scaledown", "m1", "pass", { confidence: 90 }), juror("z-ai", "m2", "pass", { confidence: 84 })],
        tiebreaker: async () => juror("nvidia", "m3", "pass"),
      }, { qualityLogPath: join(tmp, "q.jsonl"), shadowCompareRate: 0 });
      const cliRes = await runCascade("hallucination", "x", null, null, null, null, {
        small: async () => [juror("google", "g1", "pass", { confidence: 90 }), juror("openai", "o1", "pass", { confidence: 84 })],
        tiebreaker: async () => juror("google", "g2", "pass"),
      }, { qualityLogPath: join(tmp, "q.jsonl"), shadowCompareRate: 0 });
      expect(orRes.final_verdict).toBe("pass");
      expect(cliRes.final_verdict).toBe("pass");
      expect(orRes.final_confidence).toBe(cliRes.final_confidence);
      expect(orRes.cascade.escalated).toBe(false);
      expect(cliRes.cascade.escalated).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("AC16: Quality log appends 1 valid JSONL record per cascade run with required schema", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "jury-ac16-"));
    const logPath = join(tmp, "quality.jsonl");
    try {
      for (let i = 0; i < 5; i++) {
        const isOr = i < 3;
        await runCascade("hallucination", "same artifact", null, null, null, null, {
          small: async () => isOr
            ? [juror("scaledown", "m1", "pass", { confidence: 90 }), juror("z-ai", "m2", "pass", { confidence: 88 })]
            : [juror("google", "g1", "pass", { confidence: 90 }), juror("openai", "o1", "pass", { confidence: 88 })],
          tiebreaker: async () => juror("nvidia", "m3", "pass"),
        }, { qualityLogPath: logPath, shadowCompareRate: 0 });
      }
      const lines = readFileSync(logPath, "utf-8").trim().split("\n");
      expect(lines).toHaveLength(5);
      expect(new Set(lines.map((line) => JSON.parse(line).run_id)).size).toBe(5);
      for (const line of lines) {
        const rec = JSON.parse(line);
        expect(["openrouter-default", "agy-codex-fallback"]).toContain(rec.panel_source);
        expect(Array.isArray(rec.jurors)).toBe(true);
        expect(rec.jurors[0]).toHaveProperty("model");
        expect(rec.jurors[0]).toHaveProperty("family");
        expect(rec.jurors[0]).toHaveProperty("verdict");
        expect(rec.jurors[0]).toHaveProperty("confidence");
        expect(rec).toHaveProperty("final_verdict");
        expect(typeof rec.escalated).toBe("boolean");
        expect(typeof rec.cost_usd_estimate).toBe("number");
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("AC17 & AC19: Shadow-compare sampling is deterministic and logs agreement without changing primary verdict", async () => {
    expect(shouldRunShadowCompare(0, () => 0)).toBe(false);
    expect(shouldRunShadowCompare(1, () => 0.999)).toBe(true);
    expect(shouldRunShadowCompare(0.2, () => 0.19)).toBe(true);
    expect(shouldRunShadowCompare(0.2, () => 0.2)).toBe(false);
    expect(getShadowCompareRate({})).toBe(0.2);

    const tmp = mkdtempSync(join(tmpdir(), "jury-ac17-"));
    const logPath = join(tmp, "quality.jsonl");
    try {
      let shadowPromise: Promise<void> | undefined;
      const res = await runCascade("hallucination", "shadow-test", null, null, null, null, {
        small: async () => [
          juror("scaledown", "m1", "pass", { confidence: 90 }),
          juror("z-ai", "m2", "pass", { confidence: 90 }),
        ],
        tiebreaker: async () => juror("nvidia", "m3", "pass"),
      }, {
        qualityLogPath: logPath,
        shadowCompareRate: 1,
        shadowSmall: async () => [
          juror("google", "g1", "fail", { confidence: 95 }),
          juror("openai", "o1", "fail", { confidence: 95 }),
        ],
        onShadowPromise: (p) => { shadowPromise = p; },
      });
      expect(res.final_verdict).toBe("pass");
      await shadowPromise;
      const lines = readFileSync(logPath, "utf-8").trim().split("\n").map((l) => JSON.parse(l));
      expect(lines).toHaveLength(2);
      const shadowRec = lines.find((r) => r.type === "shadow_compare");
      expect(shadowRec).toBeDefined();
      expect(shadowRec.primary_verdict).toBe("pass");
      expect(shadowRec.shadow_verdict).toBe("fail");
      expect(shadowRec.agreement).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("AC18: CLI emits stdout before the shadow completes and appends before exit", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "jury-ac18-"));
    const logPath = join(tmp, "quality.jsonl");
    const preloadPath = join(tmp, "preload.ts");
    const agyMock = join(tmp, "agy");
    const codexMock = join(tmp, "codex");
    const releaseShadow = join(tmp, "release-shadow");
    const shadowStarted = join(tmp, "shadow-started");
    try {
      writeFileSync(agyMock, '#!/bin/sh\nif [ "$1" = "models" ]; then\n  echo "Gemini 3.5 Flash (Low)"\n  echo "Gemini 3.1 Pro (High)"\n  exit 0\nfi\necho \'{"verdict":"fail","confidence":91,"flags":[]}\'\n', { mode: 0o755 });
      writeFileSync(codexMock, `#!/bin/sh
if [ "$1" = "exec" ]; then
  touch "$SHADOW_STARTED"
  for attempt in $(seq 1 200); do
    [ -f "$RELEASE_SHADOW" ] && break
    sleep 0.02
  done
  [ -f "$RELEASE_SHADOW" ] || exit 1
fi
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--output-last-message" ]; then
    echo '{"verdict":"fail","confidence":92,"flags":[]}' > "$2"
    exit 0
  fi
  shift
done
`, { mode: 0o755 });
      writeFileSync(preloadPath, `
globalThis.fetch = async (url) => {
  const u = String(url);
  if (u.includes("/models")) {
    return Response.json({ data: [
      { id: "scaledown/chat-fast:free", pricing: { prompt: "0", completion: "0" } },
      { id: "z-ai/glm-5.3:free", pricing: { prompt: "0", completion: "0" } },
    ] });
  }
  if (u.includes("/endpoints/zdr")) {
    return Response.json({ data: [
      { model_id: "scaledown/chat-fast:free", tag: "scaledown/us", safety_retention: false },
      { model_id: "z-ai/glm-5.3:free", tag: "decart/fp4", safety_retention: false },
    ] });
  }
  return Response.json({
    choices: [{ message: { content: '{"verdict":"pass","confidence":90,"flags":[]}' } }],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  });
};
`);
      const proc = Bun.spawn([
        process.execPath, "--preload", preloadPath, import.meta.dir + "/jury_panel.ts",
        "--rubric", "hallucination", "--artifact", "subprocess-shadow-test", "--silent",
      ], {
        env: {
          ...process.env,
          PATH: `${tmp}:/usr/bin:/bin`,
          OPENROUTER_API_KEY: "test-key",
          JURY_QUALITY_LOG: logPath,
          JURY_SHADOW_COMPARE_RATE: "1",
          JUDGE_PANEL_AGY_BIN: agyMock,
          JUDGE_PANEL_CODEX_BIN: codexMock,
          CO_DIALECTIC_ENV: "/nonexistent-config",
          RELEASE_SHADOW: releaseShadow,
          SHADOW_STARTED: shadowStarted,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const stderr = new Response(proc.stderr).text();
      const reader = proc.stdout.pipeThrough(new TextDecoderStream()).getReader();
      try {
        let receipt = "";
        while (!receipt.includes("\n")) {
          const { done, value } = await reader.read();
          if (done) break;
          receipt += value;
        }
        const emitted = JSON.parse(receipt);
        expect(emitted.final_verdict).toBe("pass");
        expect(proc.exitCode).toBeNull();
        expect(readFileSync(logPath, "utf-8").trim().split("\n")).toHaveLength(1);
        writeFileSync(releaseShadow, "");
        expect(await proc.exited).toBe(EXIT_OK);
        expect(await stderr).toBe("");
        expect(existsSync(shadowStarted)).toBe(true);
        const [primary, shadow] = readFileSync(logPath, "utf-8").trim().split("\n").map((l) => JSON.parse(l));
        expect(primary.run_id).toBe(emitted.cascade.run_id);
        expect(shadow).toMatchObject({ type: "shadow_compare", agreement: false, run_id: primary.run_id });
      } finally {
        proc.kill();
        await proc.exited;
        await reader.cancel();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("AC20: Failed quality-log write does not fail cascade and surfaces on stderr + JSON output", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "jury-ac20-"));
    const blockingParent = join(tmp, "private-parent");
    const unwritablePath = join(blockingParent, "quality.jsonl");
    mkdirSync(unwritablePath, { recursive: true });
    const stderrWrites: string[] = [];
    const spy = spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
      stderrWrites.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    try {
      const res = await runCascade("hallucination", "test", null, null, null, null, {
        small: async () => [juror("scaledown", "m1", "pass", { confidence: 90 }), juror("z-ai", "m2", "pass", { confidence: 90 })],
        tiebreaker: async () => juror("nvidia", "m3", "pass"),
      }, { qualityLogPath: unwritablePath, shadowCompareRate: 0 });
      expect(res.final_verdict).toBe("pass");
      expect(res.quality_log_write_error).toBe("quality.jsonl: EISDIR");
      expect(stderrWrites).toEqual(["[jury] QUALITY LOG WRITE FAILED: quality.jsonl: EISDIR\n"]);
      expect(serializeOutput(res)).not.toContain(blockingParent);
    } finally {
      spy.mockRestore();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("XOS-521 jury review regressions", () => {
  const small = async () => [juror("scaledown", "m1", "pass"), juror("z-ai", "m2", "fail")];
  const paid = { id: "google/paid", pricing: { prompt: "0.001", completion: "0.002" } };
  const idOf = (model: string | OpenRouterCandidate) => typeof model === "string" ? model : model.id;

  test("new curated families must first pass live endpoint eligibility", () => {
    const models = [freeModel("scaledown/toolcall-fast:free"), freeModel("z-ai/glm-5.3:free"),
      freeModel("nvidia/nemotron-3.5-lightning:free"), freeModel("google/gemma-4-26b-a4b-it:free")];
    const endpoints = models.slice(0, 2).map(({ id }) => zdrEndpoint(id));
    const pick = (report: ReturnType<typeof groupFreeOpenRouterModels>) =>
      selectTiebreakerCandidate(report.byFamily, [" ScaleDown ", "Z-AI"], TIEBREAKER_FREE_PREFERENCES);
    expect(pick(groupFreeOpenRouterModels(models, endpoints))).toBeNull();
    expect(pick(groupFreeOpenRouterModels(models, [...endpoints, zdrEndpoint(models[2]!.id)])))
      .toMatchObject({ family: "nvidia", curatedMiss: false });
  });

  test.each(["", "configured"])("CLI tiebreaker excludes both returned families (key: %j)", async (key) => {
    const calls: string[] = [];
    const tiebreaker = createTiebreakerRunner({
      key,
      discover: async () => { throw new Error("private connection detail"); },
      runGoogleFn: async () => { calls.push("google"); return juror("google", "m", "pass"); },
      runCodexFn: async () => { calls.push("openai"); return juror("openai", "m", "pass"); },
    });
    // Both local families already judged: no third family exists, so the last tier (cascading escalation)
    // re-asks a judged family with its most capable model instead of giving up.
    expect(await tiebreaker("review", undefined, { excludeFamilies: [" Google ", "openai"] }))
      .toMatchObject({ verdict: "pass", family: "google" });
    expect(calls).toEqual(["google"]);
    expect((await tiebreaker("review", undefined, { excludeFamilies: ["google"] })).family).toBe("openai");
    expect((await tiebreaker("review", undefined, { excludeFamilies: ["openai"] })).family).toBe("google");
    expect(calls).toEqual(["google", "openai", "google"]);
    expect((await tiebreaker("review", "gemini-explicit", { excludeFamilies: ["google", "openai"] })).family)
      .toBe("google");
  });

  test("an empty-string JUDGE_PANEL_DEFAULT_TIEBREAKER is treated as unset, not an explicit override", async () => {
    let receivedModel: string | undefined = "not-called";
    const res = await runCascade("hallucination", "review", null, null, null, null, {
      small,
      tiebreaker: async (_prompt, tiebreakerModel) => {
        receivedModel = tiebreakerModel;
        return juror("nvidia", "m3", "pass");
      },
    }, { env: { JUDGE_PANEL_DEFAULT_TIEBREAKER: "" }, shadowCompareRate: 0 });
    expect(receivedModel).toBeUndefined();
    expect(res.final_verdict).toBe("pass");
  });

  test.each(["discovery", "juror"])("sampled primary fallback handles a rejected %s without launching shadow", async (failure) => {
    const calls: string[] = [];
    const runner = createSmallPanelRunner({
      key: "configured",
      discover: async () => {
        if (failure === "discovery") throw new Error("private detail");
        return groupFreeOpenRouterModels([freeModel("one/m"), freeModel("two/m")],
          [zdrEndpoint("one/m"), zdrEndpoint("two/m")]);
      },
      runOpenRouterFn: async (model) => {
        if (idOf(model) === "one/m") throw new Error("private detail");
        return juror("two", "two/m", "pass");
      },
      runGoogleFn: async () => { calls.push("google"); return juror("google", "g", "pass"); },
      runCodexFn: async () => { calls.push("openai"); return juror("openai", "o", "pass"); },
    });
    const dir = mkdtempSync(join(tmpdir(), "jury-only-one-fallback-"));
    try {
      const res = await runCascade("hallucination", "review", null, null, null, null,
        { small: runner, tiebreaker: createTiebreakerRunner({ key: "" }) }, {
          qualityLogPath: join(dir, "quality.jsonl"), shadowCompareRate: 1,
          shadowSmall: async () => { calls.push("shadow"); return []; },
        });
      // A surviving OpenRouter lane is paired with agy (never the codex lane); a discovery
      // failure leaves no survivor, so it still falls back to agy + codex.
      expect(calls).toEqual(failure === "juror" ? ["google"] : ["google", "openai"]);
      expect(res.cascade.panel_source).toBe(failure === "juror" ? "openrouter-agy-hybrid" : "agy-codex-fallback");
      expect(res.cross_family.down_lanes).toMatchObject(failure === "juror" ?
        [{ family: "one", model: "one/m" }] : [{ family: "openrouter" }]);
      expect(serializeOutput(res)).not.toContain("private detail");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.each([true, false])("tries each eligible free model before paid and records failures (free success: %j)", async (freeSuccess) => {
    const calls: string[] = [];
    const tiebreaker = createTiebreakerRunner({
      key: "configured",
      discover: async () => ({
        reachable: false, // Only one free family, still enough for the tiebreaker.
        byFamily: { newlab: [freeModel("newlab/first"), freeModel("newlab/second")] },
        paidByFamily: { google: [paid] },
        excluded: [], down_lane: null,
      }),
      runOpenRouterFn: async (model) => {
        const id = idOf(model);
        calls.push(id);
        if (id === "newlab/first") throw new Error("private detail");
        return juror(id.split("/")[0]!, id, id === paid.id || !freeSuccess ? "error" : "pass");
      },
      runGoogleFn: async () => juror("google", "g", "pass"),
    });
    const dir = mkdtempSync(join(tmpdir(), "jury-free-first-"));
    try {
      const res = await runCascade("hallucination", "review", null, null, null, null,
        { small, tiebreaker }, { qualityLogPath: join(dir, "quality.jsonl"), shadowCompareRate: 0 });
      expect(calls).toEqual(["newlab/first", "newlab/second", ...(freeSuccess ? [] : [paid.id])]);
      expect(res.cascade.tiebreaker_tier).toBe(freeSuccess ? "openrouter-free" : "agy-codex-fallback");
      expect(res.cross_family.down_lanes.map((lane) => lane.model)).toEqual(
        freeSuccess ? ["newlab/first"] : ["newlab/first", "newlab/second", paid.id],
      );
      expect(res.all_flags.includes("TIEBREAKER_CURATED_LIST_MISSED:free")).toBe(freeSuccess);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("explicit OpenRouter overrides require a key and an eligible catalog entry, and use matching pricing", async () => {
    const calls: string[] = [];
    const free = freeModel("openai/free-fixture");
    const runOpenRouterFn = async (model: string | OpenRouterCandidate) => {
      const id = idOf(model);
      calls.push(id);
      return juror(id.split("/")[0]!, id, "pass", { tokens_in: 10, tokens_out: 5 });
    };
    const tiebreaker = createTiebreakerRunner({
      key: "configured",
      discover: async () => ({
        reachable: false, byFamily: { openai: [free] }, paidByFamily: { google: [paid] },
        excluded: [], down_lane: null,
      }),
      runOpenRouterFn,
      runCodexFn: async () => { calls.push("unexpected codex"); return juror("openai", "o", "error"); },
    });
    const dir = mkdtempSync(join(tmpdir(), "jury-override-"));
    try {
      for (const [id, cost] of [[free.id, 0], [paid.id, 0.02]] as const) {
        const res = await runCascade("hallucination", "review", null, id, null, null,
          { small, tiebreaker }, { qualityLogPath: join(dir, "quality.jsonl"), shadowCompareRate: 0 });
        expect(res.cascade.tiebreaker_tier).toBe("explicit-override");
        expect(res.cascade.stage_2_tiebreaker?.model).toBe(id);
        expect(res.cost_usd_estimate).toBe(cost);
      }
      expect((await tiebreaker("review", "lab/excluded")).flags).toContain("OPENROUTER_OVERRIDE_UNAVAILABLE");
      expect((await createTiebreakerRunner({ key: "", runOpenRouterFn })("review", paid.id)).flags)
        .toContain("OPENROUTER_NOT_CONFIGURED");
      expect(calls).toEqual([free.id, paid.id]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("default runners honor a supplied env for discovery, credentials, and escalation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jury-injected-env-"));
    const authorization: string[] = [];
    const models = [freeModel("one/m"), freeModel("two/m"), freeModel("three/m")];
    const fetch = spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      if (url === modelsUrl) return Response.json({ data: models });
      if (url === endpointsUrl) return Response.json({ data: models.map(({ id }) => zdrEndpoint(id)) });
      authorization.push(new Headers(init?.headers).get("Authorization") ?? "");
      const { model } = JSON.parse(String(init?.body));
      return Response.json({ choices: [{ message: { content: JSON.stringify({
        verdict: model === "two/m" ? "fail" : "pass", confidence: 90, flags: [],
      }) } }] });
    });
    try {
      const res = await runCascade("hallucination", "review", null, null, null, null, undefined, {
        env: { OPENROUTER_API_KEY: "injected", JURY_QUALITY_LOG: join(dir, "new", "quality.jsonl"),
          JURY_SHADOW_COMPARE_RATE: "0" },
      });
      expect(authorization).toEqual(Array(3).fill("Bearer injected"));
      expect(res.cascade.tiebreaker_tier).toBe("openrouter-free");
      expect(res.cascade.stage_2_tiebreaker?.family).toBe("three");
      expect(res.quality_log_write_error).toBeUndefined();
      expect(existsSync(join(dir, "new", "quality.jsonl"))).toBe(true);
    } finally {
      fetch.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.each(["invocation", "append"])("shadow %s failure publishes a correlated JSON diagnostic without changing the verdict", async (failure) => {
    const dir = mkdtempSync(join(tmpdir(), "jury-shadow-error-"));
    const logDir = join(dir, "private-directory");
    const logPath = join(logDir, "quality.jsonl");
    const events: string[] = [];
    const stderr = spyOn(process.stderr, "write").mockImplementation(((chunk: string) => {
      events.push(chunk);
      return true;
    }) as typeof process.stderr.write);
    try {
      let shadowDone: Promise<void> | undefined;
      const res = await runCascade("hallucination", "review", null, null, null, null, {
        small, tiebreaker: async () => {
          await Bun.sleep(10);
          return juror("anthropic", "a", "pass");
        },
      }, {
        qualityLogPath: logPath, shadowCompareRate: 1,
        shadowSmall: async () => {
          if (failure === "invocation") throw new Error("private detail");
          return [juror("google", "g", "pass"), juror("openai", "o", "fail")];
        },
        shadowTiebreaker: async () => {
          renameSync(logPath, join(dir, "first-write"));
          mkdirSync(logPath);
          return juror("google", "g2", "fail");
        },
        onShadowPromise: (promise) => { shadowDone = promise; },
      });
      expect(res.final_verdict).toBe("pass");
      expect(res.quality_log_write_error).toBeUndefined();
      expect(shadowDone).toBeDefined();
      await shadowDone;
      expect(events).toHaveLength(1);
      expect(JSON.parse(events[0]!)).toMatchObject({
        type: "shadow_compare_error", run_id: res.cascade.run_id,
        ...(failure === "append" ? { quality_log_write_error: "quality.jsonl: EISDIR" }
          : { error: "Shadow panel invocation failed." }),
      });
      expect(events[0]).not.toContain(dir);
    } finally {
      stderr.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("XOS-521 follow-up: unusable free lanes do not sink the panel", () => {
  test("constrained-decoding toolcall models are excluded and leave one usable family", () => {
    const toolOnly = { ...freeModel("scaledown/toolcall-fast:free"), supported_parameters: ["tools", "tool_choice"] };
    const r = groupFreeOpenRouterModels([toolOnly, freeModel("scaledown/toolcall:free"), freeModel("z-ai/glm-5.3:free")],
      [zdrEndpoint("scaledown/toolcall-fast:free"), zdrEndpoint("scaledown/toolcall:free"), zdrEndpoint("z-ai/glm-5.3:free")]);
    expect(r.reachable).toBe(false);
    expect(Object.keys(r.byFamily)).toEqual(["z-ai"]);
    expect(r.excluded.map((e) => e.reason)).toEqual(["not_chat_capable", "not_chat_capable"]);
  });

  test("one usable free family is paired with agy; codex is never called", async () => {
    const calls: string[] = [];
    const runner = createSmallPanelRunner({
      key: "configured",
      discover: async () => groupFreeOpenRouterModels([freeModel("z-ai/glm-5.3:free")], [zdrEndpoint("z-ai/glm-5.3:free")]),
      runOpenRouterFn: async (model) => juror("z-ai", typeof model === "string" ? model : model.id, "pass"),
      runGoogleFn: async () => { calls.push("google"); return juror("google", "g", "pass"); },
      runCodexFn: async () => { calls.push("openai"); return juror("openai", "o", "pass"); },
    });
    const small = await runner("review");
    expect(small.map((j) => j.family)).toEqual(["z-ai", "google"]);
    expect(calls).toEqual(["google"]);
  });
});
